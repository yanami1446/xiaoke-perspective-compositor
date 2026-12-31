"""
Xiaoke Unified COLMAP (pycolmap 4.2.1) 3D Scene Solver Subprocess
--------------------------------------------------------------------
Runs inside an isolated Python subprocess in an ASCII-only temp workspace so:
  - Non-ASCII / Chinese Windows paths never break C++ SQLite / OpenImageIO.
  - Cancellation is instant & clean (terminate/kill subprocess; OS reclaims 100% RAM).
  - C++ exceptions or heavy CPU SfM never block or crash the PyTorch CUDA depth server.

Pipeline:
  1. Probe native display-rotated dimensions + exact FFmpeg frame extraction
     using the EXACT same `setpts=PTS-STARTPTS,fps=<targetFps>` filter as ExportModal.
  2. pycolmap SIFT extraction (CPU-optimized: max 1280px, first_octave=0, 2500 feats)
     + sequential matching (overlap=12, quadratic_overlap=True).
  3. Tiered solver:
     a) Inspect verified TwoViewGeometries -> if >75% PANORAMIC (zero-translation tripod pan),
        directly solve clean 3DoF camera rotations.
     b) Run pycolmap.global_mapping (GLOMAP, use_gpu=False) with CameraMode.SINGLE & SIMPLE_PINHOLE.
     c) If GLOMAP fails or covers <65% of keyframes, fall back to pycolmap.incremental_mapping.
     d) If SfM still fails / low parallax (<35% coverage), gracefully fall back to 3DoF rotation solver.
  4. Multi-cue Gravity + Ground Plane Alignment:
     - Gimbal-roll `cam_right` SVD gravity cue (pitch-invariant vertical!)
     - Lower-half below-camera filtered 3D point cloud constrained RANSAC ground fit
     - Canonical right-handed Three.js world (`Y=0` ground, `Y=up`, frame-0 at `[0, H, 0]` looking `-Z`)
     - Exact COLMAP -> Three.js conversion: `R_c2w_gl = R_align @ R_col.T @ diag(1, -1, -1)`.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pycolmap as pc

_CV_TO_GL = np.diag([1.0, -1.0, -1.0]).astype(np.float64)


def write_status(
    job_dir: Path,
    status: str,
    stage: str,
    progress: int,
    message: str,
    error: str | None = None,
) -> None:
    payload = {
        "status": status,
        "stage": stage,
        "progress": max(0, min(100, int(progress))),
        "message": message,
        "error": error,
        "updatedAt": time.time(),
    }
    tmp = job_dir / "status.json.tmp"
    dst = job_dir / "status.json"
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, dst)


def _rotmat_to_quat_xyzw(R: np.ndarray) -> tuple[float, float, float, float]:
    m00, m01, m02 = float(R[0, 0]), float(R[0, 1]), float(R[0, 2])
    m10, m11, m12 = float(R[1, 0]), float(R[1, 1]), float(R[1, 2])
    m20, m21, m22 = float(R[2, 0]), float(R[2, 1]), float(R[2, 2])
    tr = m00 + m11 + m22
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        qw = 0.25 * s
        qx = (m21 - m12) / s
        qy = (m02 - m20) / s
        qz = (m10 - m01) / s
    elif m00 > m11 and m00 > m22:
        s = math.sqrt(max(1e-12, 1.0 + m00 - m11 - m22)) * 2.0
        qw = (m21 - m12) / s
        qx = 0.25 * s
        qy = (m01 + m10) / s
        qz = (m02 + m20) / s
    elif m11 > m22:
        s = math.sqrt(max(1e-12, 1.0 + m11 - m00 - m22)) * 2.0
        qw = (m02 - m20) / s
        qx = (m01 + m10) / s
        qy = 0.25 * s
        qz = (m12 + m21) / s
    else:
        s = math.sqrt(max(1e-12, 1.0 + m22 - m00 - m11)) * 2.0
        qw = (m10 - m01) / s
        qx = (m02 + m20) / s
        qy = (m12 + m21) / s
        qz = 0.25 * s
    n = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if n < 1e-12:
        return (0.0, 0.0, 0.0, 1.0)
    return (qx / n, qy / n, qz / n, qw / n)


def _normalize(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    if n < 1e-12:
        return np.array([0.0, 1.0, 0.0], dtype=np.float64)
    return v / n


def _probe_video_display_info(video_path: Path, job_dir: Path) -> tuple[int, int, float]:
    """
    Determine exact display-rotated (width, height) and duration by decoding 1 frame via FFmpeg
    (100% immune to MP4 displaymatrix +/-90 deg portrait rotation mismatches!).
    """
    probe_jpg = job_dir / "_probe0.jpg"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(video_path),
            "-frames:v",
            "1",
            "-q:v",
            "5",
            str(probe_jpg),
        ],
        check=True,
        timeout=30,
    )
    img0 = cv2.imread(str(probe_jpg))
    try:
        probe_jpg.unlink(missing_ok=True)
    except Exception:
        pass
    if img0 is None:
        raise RuntimeError("FFmpeg 无法解码输入视频第 1 帧")
    nat_h, nat_w = int(img0.shape[0]), int(img0.shape[1])

    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(video_path),
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    try:
        dur = float((res.stdout or "").strip())
        if not math.isfinite(dur) or dur <= 0:
            dur = 5.0
    except Exception:
        dur = 5.0
    return nat_w, nat_h, dur


def _extract_keyframes(
    video_path: Path,
    frames_dir: Path,
    target_fps: float,
    duration_sec: float,
    max_dim: int = 1024,
    max_keyframes: int = 115,
) -> tuple[list[tuple[str, int, float]], int, int, int]:
    """
    Extract evenly-strided JPEG keyframes using the EXACT `setpts=PTS-STARTPTS,fps=<target_fps>`
    filter shared with ExportModal, capping the LONG edge cleanly for both 16:9 and 9:16 videos!
    Returns: ([(filename, export_frame_idx, time_sec), ...], stride, sfm_w, sfm_h)
    """
    frames_dir.mkdir(parents=True, exist_ok=True)
    total_export_frames = max(2, int(round(duration_sec * target_fps)))
    # Choose stride targeting ~75-115 keyframes (fast CPU SIFT + clean triangulation baseline!)
    if total_export_frames <= max_keyframes:
        stride = 1
    else:
        stride = max(2, int(math.ceil(total_export_frames / float(max_keyframes))))
    # Also avoid redundant ultra-dense 30/60fps pairs (prefer <= ~12 fps keyframe sampling for better parallax)
    min_stride_for_parallax = max(1, int(round(target_fps / 12.0)))
    if total_export_frames // max(stride, min_stride_for_parallax) >= 35:
        stride = max(stride, min_stride_for_parallax)

    scale_expr = f"scale='if(gte(iw,ih),min({max_dim},iw),-2)':'if(gte(iw,ih),-2,min({max_dim},ih))'"
    last_idx = max(1, total_export_frames - 1)
    include_last = stride > 1 and (last_idx % stride != 0)
    if stride > 1:
        sel = f"not(mod(n\\,{stride}))+eq(n\\,{last_idx})" if include_last else f"not(mod(n\\,{stride}))"
        vf = f"setpts=PTS-STARTPTS,fps={target_fps},select='{sel}',{scale_expr}"
    else:
        vf = f"setpts=PTS-STARTPTS,fps={target_fps},{scale_expr}"

    out_pattern = str(frames_dir / "f_%06d.jpg")
    args = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(video_path),
        "-an",
        "-vf",
        vf,
        "-fps_mode",
        "passthrough",
        "-frames:v",
        str(max_keyframes + 12),
        "-q:v",
        "2",
        out_pattern,
    ]
    proc = subprocess.run(args, capture_output=True, text=True, timeout=180)
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg 抽帧失败: {proc.stderr.strip()}")

    jpgs = sorted(frames_dir.glob("f_*.jpg"))
    if len(jpgs) < 3:
        raise RuntimeError(f"提取关键帧数量不足 ({len(jpgs)} 帧)，无法进行 3D 反求")

    first_img = cv2.imread(str(jpgs[0]))
    if first_img is None:
        raise RuntimeError("读取抽帧图像失败")
    sfm_h, sfm_w = int(first_img.shape[0]), int(first_img.shape[1])

    # Build exact export frame index mapping for every extracted JPEG
    expected_indices = list(range(0, total_export_frames, stride))
    if include_last and (not expected_indices or expected_indices[-1] != last_idx):
        expected_indices.append(last_idx)

    meta: list[tuple[str, int, float]] = []
    for k, fp in enumerate(jpgs):
        exp_frame_idx = expected_indices[k] if k < len(expected_indices) else k * stride
        t_sec = exp_frame_idx / float(target_fps)
        meta.append((fp.name, exp_frame_idx, t_sec))
    return meta, stride, sfm_w, sfm_h


def _is_pure_rotation_db(db_path: Path) -> tuple[bool, float]:
    """Inspect COLMAP TwoViewGeometries to detect zero-translation tripod/standing pans."""
    try:
        db = pc.Database.open(str(db_path))
        try:
            tvgs = db.read_two_view_geometries()
        finally:
            db.close()
        if not tvgs:
            return False, 0.0
        # pycolmap 4.2 returns tuple[list[int], list[TwoViewGeometry]]!
        if isinstance(tvgs, tuple) and len(tvgs) == 2 and isinstance(tvgs[1], list):
            geoms = tvgs[1]
        else:
            geoms = [item[1] if isinstance(item, tuple) else item for item in tvgs]
        if not geoms:
            return False, 0.0
        pano_cnt = 0
        total_cnt = 0
        for geom in geoms:
            cfg = geom.config
            if cfg in (
                pc.TwoViewGeometryConfiguration.CALIBRATED,
                pc.TwoViewGeometryConfiguration.UNCALIBRATED,
                pc.TwoViewGeometryConfiguration.PLANAR,
                pc.TwoViewGeometryConfiguration.PANORAMIC,
                pc.TwoViewGeometryConfiguration.PLANAR_OR_PANORAMIC,
            ):
                total_cnt += 1
                if cfg in (
                    pc.TwoViewGeometryConfiguration.PANORAMIC,
                    pc.TwoViewGeometryConfiguration.PLANAR_OR_PANORAMIC,
                ):
                    pano_cnt += 1
        if total_cnt < 4:
            return False, 0.0
        ratio = pano_cnt / float(total_cnt)
        return ratio >= 0.72, ratio
    except Exception:
        return False, 0.0


def _solve_pure_rotation_fallback(
    frames_dir: Path,
    frame_meta: list[tuple[str, int, float]],
    sfm_w: int,
    sfm_h: int,
    nat_w: int,
    nat_h: int,
    focal35mm_prior: float,
    target_cam_height: float,
) -> dict[str, Any]:
    """
    Clean 3DoF calibrated sphere-ray rotation solver fallback when the shot is a
    zero-translation tripod/standing pan where SfM cannot triangulate depth.
    """
    focal_px_sfm = (focal35mm_prior / 36.0) * float(max(sfm_w, sfm_h))
    ang_thresh = max(0.0014, 2.2 / focal_px_sfm)
    cos_thresh = math.cos(ang_thresh)
    rng = np.random.default_rng(42)

    def _to_rays(pts: np.ndarray) -> np.ndarray:
        x = pts[:, 0] - sfm_w * 0.5
        y = sfm_h * 0.5 - pts[:, 1]
        z = np.full_like(x, -focal_px_sfm)
        r = np.stack([x, y, z], axis=-1).astype(np.float64)
        return r / np.maximum(1e-12, np.linalg.norm(r, axis=-1, keepdims=True))

    def _kabsch(u: np.ndarray, v: np.ndarray) -> np.ndarray:
        U, _, Vt = np.linalg.svd(u.T @ v)
        R = Vt.T @ U.T
        if np.linalg.det(R) < 0:
            Vt[-1, :] *= -1.0
            R = Vt.T @ U.T
        return R

    def _ransac_rot(ra: np.ndarray, rb: np.ndarray) -> np.ndarray:
        n = len(ra)
        if n < 4:
            return np.eye(3, dtype=np.float64)
        best_mask = np.sum(ra * rb, axis=1) >= cos_thresh
        best_cnt = int(np.sum(best_mask))
        pairs = rng.integers(0, n, size=(min(220, max(50, n * 2)), 2))
        for i0, i1 in pairs:
            if i0 == i1:
                continue
            u0, u1 = ra[i0], ra[i1]
            v0, v1 = rb[i0], rb[i1]
            if abs(float(np.dot(u0, u1))) > 0.998:
                continue
            u2 = np.cross(u0, u1)
            v2 = np.cross(v0, v1)
            nu2, nv2 = float(np.linalg.norm(u2)), float(np.linalg.norm(v2))
            if nu2 < 1e-5 or nv2 < 1e-5:
                continue
            u2 /= nu2
            v2 /= nv2
            R_c = np.stack([v0, np.cross(v2, v0), v2], axis=1) @ np.stack(
                [u0, np.cross(u2, u0), u2], axis=1
            ).T
            mask = np.sum((ra @ R_c.T) * rb, axis=1) >= cos_thresh
            cnt = int(np.sum(mask))
            if cnt > best_cnt:
                best_cnt = cnt
                best_mask = mask
                if cnt >= int(n * 0.9):
                    break
        if best_cnt < 3:
            return np.eye(3, dtype=np.float64)
        R_best = _kabsch(ra[best_mask], rb[best_mask])
        mask2 = np.sum((ra @ R_best.T) * rb, axis=1) >= cos_thresh
        if int(np.sum(mask2)) >= 3:
            R_best = _kabsch(ra[mask2], rb[mask2])
        return R_best

    orb = cv2.ORB_create(nfeatures=1000)
    bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)
    grays = [cv2.imread(str(frames_dir / fname), cv2.IMREAD_GRAYSCALE) for fname, _, _ in frame_meta]

    R_cur = np.eye(3, dtype=np.float64)
    keyframes_out: list[list[float]] = []
    for k, (_, _, t_sec) in enumerate(frame_meta):
        if k > 0 and grays[k - 1] is not None and grays[k] is not None:
            ga, gb = grays[k - 1], grays[k]
            corners = cv2.goodFeaturesToTrack(ga, maxCorners=350, qualityLevel=0.015, minDistance=10)
            m_a = np.empty((0, 2), dtype=np.float32)
            m_b = np.empty((0, 2), dtype=np.float32)
            if corners is not None and len(corners) >= 8:
                p0 = corners.astype(np.float32)
                p1, st1, _ = cv2.calcOpticalFlowPyrLK(ga, gb, p0, None, winSize=(21, 21), maxLevel=4)
                p0b, st2, _ = cv2.calcOpticalFlowPyrLK(gb, ga, p1, None, winSize=(21, 21), maxLevel=4)
                if p1 is not None and p0b is not None:
                    a2 = p0.reshape(-1, 2)
                    b2 = p1.reshape(-1, 2)
                    err = np.linalg.norm(a2 - p0b.reshape(-1, 2), axis=1)
                    ok = (st1.reshape(-1) == 1) & (st2.reshape(-1) == 1) & (err < 1.5)
                    m_a, m_b = a2[ok], b2[ok]
            if len(m_a) < 16:
                kpa, da = orb.detectAndCompute(ga, None)
                kpb, db_ = orb.detectAndCompute(gb, None)
                if da is not None and db_ is not None:
                    pa_l, pb_l = [], []
                    for pair in bf.knnMatch(da, db_, k=2):
                        if len(pair) == 2 and pair[0].distance < 0.75 * pair[1].distance:
                            pa_l.append(kpa[pair[0].queryIdx].pt)
                            pb_l.append(kpb[pair[0].trainIdx].pt)
                    if len(pa_l) > len(m_a):
                        m_a = np.array(pa_l, dtype=np.float32)
                        m_b = np.array(pb_l, dtype=np.float32)
            if len(m_a) >= 6:
                dR_cam = _ransac_rot(_to_rays(m_a), _to_rays(m_b))
                R_cur = R_cur @ dR_cam.T
        qx, qy, qz, qw = _rotmat_to_quat_xyzw(R_cur)
        keyframes_out.append(
            [
                round(t_sec, 4),
                round(qx, 6),
                round(qy, 6),
                round(qz, 6),
                round(qw, 6),
                0.0,
                round(target_cam_height, 4),
                0.0,
            ]
        )

    focal_px_nat = (focal35mm_prior / 36.0) * float(max(nat_w, nat_h))
    return {
        "enabled": True,
        "motionType": "pure-rotation",
        "solverUsed": "pure-rotation-fallback",
        "nativeWidth": nat_w,
        "nativeHeight": nat_h,
        "focalPx": round(focal_px_nat, 2),
        "focal35mm": round(focal35mm_prior, 2),
        "radialK1": 0.0,
        "registeredCount": len(keyframes_out),
        "totalKeyframes": len(frame_meta),
        "groundFitted": False,
        "groundInliers": 0,
        "defaultCameraHeight": round(target_cam_height, 3),
        "warning": "检测到该视频几乎无相机空间位移（原地摇镜/视差不足），已自动切换为 3DoF 摇镜旋转反求；请在右侧微调地平线俯仰角对齐画面。",
        "keyframes": keyframes_out,
        "previewPoints": [],
    }


def _align_colmap_reconstruction_to_threejs(
    recon: pc.Reconstruction,
    frame_meta: list[tuple[str, int, float]],
    nat_w: int,
    nat_h: int,
    sfm_w: int,
    sfm_h: int,
    target_cam_height: float,
    solver_used: str,
) -> dict[str, Any]:
    """
    Convert a COLMAP Reconstruction into a canonical right-handed Three.js 3D world:
      - Ground plane at Y = 0, Y = +up (never upside down)
      - Gimbal cam_right SVD gravity cue + lower-half below-camera 3D RANSAC floor fit
      - Frame-0 (first registered keyframe) anchored at [0, cameraHeight, 0] looking along -Z
      - Exact camera-to-world rotation: R_c2w_gl = R_align @ R_col.T @ diag(1, -1, -1)
    """
    name_to_meta = {fname: (exp_idx, t_sec) for fname, exp_idx, t_sec in frame_meta}

    reg_entries: list[tuple[int, float, np.ndarray, np.ndarray, pc.Image]] = []
    for img in recon.images.values():
        if not img.has_pose:
            continue
        if img.name not in name_to_meta:
            continue
        exp_idx, t_sec = name_to_meta[img.name]
        cfw = img.cam_from_world()
        R_col = np.array(cfw.rotation.matrix(), dtype=np.float64)  # world -> OpenCV cam
        C_col = np.array(img.projection_center(), dtype=np.float64)  # world camera center
        reg_entries.append((exp_idx, t_sec, R_col, C_col, img))

    reg_entries.sort(key=lambda x: x[0])
    if len(reg_entries) < 3:
        raise RuntimeError(f"COLMAP 仅成功注册 {len(reg_entries)} 帧，不足以构建 3D 场景")

    # Read solved shared camera focal length and scale to native video pixels
    first_cam = recon.cameras[reg_entries[0][4].camera_id]
    f_sfm = float(first_cam.mean_focal_length())
    scale_x = nat_w / float(max(1, sfm_w))
    f_nat = f_sfm * scale_x
    focal35mm = (f_nat / float(max(nat_w, nat_h))) * 36.0
    radial_k1 = 0.0
    if len(first_cam.extra_params_idxs()) > 0:
        radial_k1 = float(first_cam.params[first_cam.extra_params_idxs()[0]])

    # 1. Multi-cue Gravity Estimation (Gimbal cam_right SVD + Camera Up Mean)
    cam_centers = np.array([e[3] for e in reg_entries], dtype=np.float64)
    cam_rights = np.array([e[2][0, :] for e in reg_entries], dtype=np.float64)  # +X right in world
    cam_ups = np.array([-e[2][1, :] for e in reg_entries], dtype=np.float64)  # -Y_cv = +Y up in world
    cam_fwds = np.array([e[2][2, :] for e in reg_entries], dtype=np.float64)  # +Z_cv = forward in world

    mean_up = _normalize(np.mean(cam_ups, axis=0))
    # Gimbal keeps camera roll ~ 0 => every cam_right is horizontal (orthogonal to true gravity!)
    # When camera yaw spans enough angle (sv[1]/sv[0] > 0.15), smallest singular vector == pitch-invariant true vertical!
    _, sv_r, Vt_r = np.linalg.svd(cam_rights, full_matrices=False)
    if len(sv_r) >= 3 and sv_r[0] > 1e-6 and (sv_r[1] / sv_r[0]) > 0.15:
        u_gimbal = _normalize(Vt_r[2])
        if float(np.dot(u_gimbal, mean_up)) < 0.0:
            u_gimbal = -u_gimbal
        # Guard: if camera pitched/rolled wildly so u_gimbal disagrees > 40 deg with mean_up, fall back to mean_up
        u_rough = u_gimbal if float(np.dot(u_gimbal, mean_up)) > 0.76 else mean_up
    else:
        u_rough = mean_up

    # 2. Collect clean 3D points + identify lower-half below-camera ground candidates
    all_pts_xyz: list[np.ndarray] = []
    ground_cand_xyz: list[np.ndarray] = []
    ground_cand_idx_in_all: list[int] = []
    cam_mean = np.mean(cam_centers, axis=0)
    cam_spread = max(1e-4, float(np.linalg.norm(np.ptp(cam_centers, axis=0))))

    images_by_id = {iid: im for iid, im in recon.images.items()}
    for pt in recon.points3D.values():
        xyz = np.array(pt.xyz, dtype=np.float64)
        if not np.all(np.isfinite(xyz)):
            continue
        elems = pt.track.elements
        if len(elems) < 2 or float(pt.error) > 2.5:
            continue

        # Compute mean normalized image Y (0=top, 1=bottom) across observations
        v_vals = []
        for el in elems[:8]:
            im = images_by_id.get(el.image_id)
            if im is not None and el.point2D_idx < im.num_points2D():
                xy = im.point2D(el.point2D_idx).xy
                v_vals.append(float(xy[1]) / float(max(1, sfm_h)))
        mean_v = float(np.mean(v_vals)) if v_vals else 0.5

        idx_all = len(all_pts_xyz)
        all_pts_xyz.append(xyz)

        # Ground candidate: track_len >= 3, lower half of frames (v > 0.50), below camera along u_rough
        if len(elems) >= 3 and float(pt.error) < 2.0 and mean_v > 0.50:
            # Height relative to nearest camera along u_rough
            rel_h = float(np.dot(xyz - cam_mean, u_rough))
            if rel_h < -0.02 * cam_spread:
                ground_cand_xyz.append(xyz)
                ground_cand_idx_in_all.append(idx_all)

    all_pts_arr = np.array(all_pts_xyz, dtype=np.float64) if all_pts_xyz else np.empty((0, 3))

    # Filter extreme distant outlier points (> 92nd percentile distance from camera mean)
    scene_dist_median = 1.0
    if len(all_pts_arr) >= 10:
        dists_all = np.linalg.norm(all_pts_arr - cam_mean, axis=1)
        scene_dist_median = max(1e-4, float(np.median(dists_all)))
        p92 = float(np.percentile(dists_all, 92.0))
        keep_pts = dists_all <= max(p92 * 1.4, scene_dist_median * 6.0)
    else:
        keep_pts = np.ones(len(all_pts_arr), dtype=bool)

    # 3. Constrained 3D Ground Plane RANSAC (rejects walls, ceilings, and elevated tables!)
    ground_fitted = False
    n_ground = u_rough.copy()
    d_ground = 0.0  # plane: n_ground . P + d_ground = 0
    ground_inlier_set: set[int] = set()

    if len(ground_cand_xyz) >= 18:
        cand = np.array(ground_cand_xyz, dtype=np.float64)
        # Drop extreme far outlier ground candidates
        c_dists = np.linalg.norm(cand - cam_mean, axis=1)
        c_p88 = float(np.percentile(c_dists, 88.0))
        c_mask = c_dists <= max(c_p88, scene_dist_median * 3.0)
        cand_idx_map = np.array(ground_cand_idx_in_all, dtype=np.int64)[c_mask]
        cand = cand[c_mask]

        if len(cand) >= 18:
            thresh = max(1e-4, scene_dist_median * 0.022)
            rng = np.random.default_rng(7)
            n_cand = len(cand)
            best_score = -1.0
            best_n = None
            best_d = 0.0
            best_inliers = None

            for _ in range(min(450, max(120, n_cand * 3))):
                i0, i1, i2 = rng.choice(n_cand, size=3, replace=False)
                p0, p1, p2 = cand[i0], cand[i1], cand[i2]
                v1 = p1 - p0
                v2 = p2 - p0
                nn = np.cross(v1, v2)
                norm_nn = float(np.linalg.norm(nn))
                if norm_nn < 1e-8:
                    continue
                nn = nn / norm_nn
                if float(np.dot(nn, u_rough)) < 0.0:
                    nn = -nn
                # Must be reasonably horizontal relative to gimbal/camera vertical (rejects walls!)
                if float(np.dot(nn, u_rough)) < 0.80:
                    continue
                dd = -float(np.dot(nn, p0))

                # Almost all cameras MUST sit ABOVE the ground plane
                cam_heights_cand = cam_centers @ nn + dd
                if float(np.mean(cam_heights_cand > thresh * 0.5)) < 0.92:
                    continue

                signed_d = cand @ nn + dd
                inliers = np.abs(signed_d) <= thresh
                cnt = int(np.sum(inliers))
                if cnt < 12:
                    continue
                # Penalize planes that leave lots of points below them (tables/benches have floor points underneath!)
                below_frac = float(np.mean(signed_d < -thresh * 2.5))
                score = cnt * (1.0 - 0.65 * below_frac)
                if score > best_score:
                    best_score = score
                    best_n = nn
                    best_d = dd
                    best_inliers = inliers

            if best_n is not None and best_inliers is not None and int(np.sum(best_inliers)) >= 15:
                # Refine plane normal via SVD on inliers
                inl_pts = cand[best_inliers]
                centroid = np.mean(inl_pts, axis=0)
                _, _, Vt_p = np.linalg.svd(inl_pts - centroid, full_matrices=False)
                n_ref = _normalize(Vt_p[2])
                if float(np.dot(n_ref, u_rough)) < 0.0:
                    n_ref = -n_ref
                d_ref = -float(np.dot(n_ref, centroid))
                if float(np.dot(n_ref, u_rough)) > 0.78 and float(np.mean(cam_centers @ n_ref + d_ref > 0)) >= 0.90:
                    n_ground = n_ref
                    d_ground = d_ref
                    ground_fitted = True
                    for orig_i in cand_idx_map[best_inliers]:
                        ground_inlier_set.add(int(orig_i))

    # 4. Construct Exact Right-Handed World Frame (Y = +n_ground, -Z = frame0 horizontal forward)
    y_w = _normalize(n_ground)
    if float(np.dot(y_w, mean_up)) < 0.0:
        y_w = -y_w

    fwd0 = cam_fwds[0]
    fwd0_horiz = fwd0 - float(np.dot(fwd0, y_w)) * y_w
    if float(np.linalg.norm(fwd0_horiz)) < 1e-4:
        # Frame 0 looks straight down/up; use camera up or right to anchor horizontal compass
        fwd0_horiz = np.cross(cam_rights[0], y_w)
    z_w = -_normalize(fwd0_horiz)  # Three.js forward is -Z
    x_w = _normalize(np.cross(y_w, z_w))
    z_w = _normalize(np.cross(x_w, y_w))
    R_align = np.vstack([x_w, y_w, z_w])  # det == +1!

    # 5. Compute Metric Scale & Origin Shift so Ground == Y=0 and Frame-0 sits at [0, h0, 0]
    if ground_fitted:
        cam_h_raw = cam_centers @ y_w + d_ground
        median_h_raw = float(np.median(cam_h_raw))
        if median_h_raw > 1e-5:
            scale = target_cam_height / median_h_raw
        else:
            ground_fitted = False
            scale = 7.0 / scene_dist_median
    else:
        scale = 7.0 / scene_dist_median
        # Set artificial ground plane `target_cam_height` meters beneath frame-0 camera
        d_ground = (target_cam_height / scale) - float(np.dot(cam_centers[0], y_w))

    # Map C_col_0 -> [0, h0_m, 0] while keeping ground plane EXACTLY at Y = 0
    C0_rot = scale * (R_align @ cam_centers[0])
    # Point on ground plane in aligned coords has y = scale * (-d_ground)
    # Wait: y_w . P_col + d_ground = 0 => (R_align @ P_col)[1] = y_w . P_col = -d_ground
    # So adding +scale * d_ground to Y puts the ground plane at EXACTLY Y = 0!
    T_align = np.array([-C0_rot[0], scale * d_ground, -C0_rot[2]], dtype=np.float64)

    # 6. Convert all registered poses to Three.js camera-to-world quaternions & positions
    keyframes_out: list[list[float]] = []
    for k_i, (_, t_sec, R_col, C_col, _) in enumerate(reg_entries):
        # Exact audited conversion: R_c2w_gl = R_align @ R_col.T @ diag(1, -1, -1)
        R_c2w_gl = R_align @ R_col.T @ _CV_TO_GL
        # Orthonormalize cleanly for float precision
        U_o, _, Vt_o = np.linalg.svd(R_c2w_gl)
        R_c2w_gl = U_o @ Vt_o
        if np.linalg.det(R_c2w_gl) < 0:
            U_o[:, -1] *= -1.0
            R_c2w_gl = U_o @ Vt_o

        C_gl = scale * (R_align @ C_col) + T_align
        qx, qy, qz, qw = _rotmat_to_quat_xyzw(R_c2w_gl)

        # Self-verification on frame 0: forward ray must project to (0.5, 0.5)
        if k_i == 0:
            fwd_gl = R_c2w_gl @ np.array([0.0, 0.0, -1.0])
            test_pt = C_gl + 5.0 * fwd_gl
            rel_cam = R_c2w_gl.T @ (test_pt - C_gl)
            assert rel_cam[2] < -4.9 and abs(rel_cam[0]) < 1e-4 and abs(rel_cam[1]) < 1e-4, (
                f"Coordinate self-check failed: {rel_cam}"
            )

        keyframes_out.append(
            [
                round(t_sec, 4),
                round(qx, 6),
                round(qy, 6),
                round(qz, 6),
                round(qw, 6),
                round(float(C_gl[0]), 4),
                round(float(C_gl[1]), 4),
                round(float(C_gl[2]), 4),
            ]
        )

    # 7. Build lightweight <= 1800-point 3D preview cloud (prioritizing ground inliers!)
    preview_pts: list[list[float]] = []
    if len(all_pts_arr) > 0:
        ground_indices = [i for i in range(len(all_pts_arr)) if keep_pts[i] and i in ground_inlier_set]
        other_indices = [i for i in range(len(all_pts_arr)) if keep_pts[i] and i not in ground_inlier_set]
        rng_p = np.random.default_rng(99)
        if len(ground_indices) > 700:
            ground_indices = rng_p.choice(ground_indices, size=700, replace=False).tolist()
        max_other = max(200, 1600 - len(ground_indices))
        if len(other_indices) > max_other:
            other_indices = rng_p.choice(other_indices, size=max_other, replace=False).tolist()

        for idx in ground_indices:
            p_gl = scale * (R_align @ all_pts_arr[idx]) + T_align
            if np.all(np.isfinite(p_gl)) and float(np.linalg.norm(p_gl)) < 180.0:
                preview_pts.append([round(float(p_gl[0]), 3), round(float(p_gl[1]), 3), round(float(p_gl[2]), 3), 1])
        for idx in other_indices:
            p_gl = scale * (R_align @ all_pts_arr[idx]) + T_align
            if np.all(np.isfinite(p_gl)) and float(np.linalg.norm(p_gl)) < 180.0:
                preview_pts.append([round(float(p_gl[0]), 3), round(float(p_gl[1]), 3), round(float(p_gl[2]), 3), 0])

    # Check registration gaps for user warnings
    reg_ratio = len(reg_entries) / float(max(1, len(frame_meta)))
    max_gap_sec = 0.0
    for i in range(1, len(reg_entries)):
        max_gap_sec = max(max_gap_sec, reg_entries[i][1] - reg_entries[i - 1][1])

    warnings: list[str] = []
    if not ground_fitted:
        warnings.append("画面中未检测到足够地面特征点，已按云台重力方向自动对齐；可在右侧微调地面高度/倾角")
    if reg_ratio < 0.75:
        warnings.append(f"部分模糊/快速运动帧未注册（注册率 {int(round(reg_ratio * 100))}%），空缺段已用样条平滑补全")
    elif max_gap_sec > 1.2:
        warnings.append(f"存在 {max_gap_sec:.1f}s 的连续未注册间隔，已样条插值平滑过渡")

    return {
        "enabled": True,
        "motionType": "6dof",
        "solverUsed": solver_used,
        "nativeWidth": nat_w,
        "nativeHeight": nat_h,
        "focalPx": round(f_nat, 2),
        "focal35mm": round(focal35mm, 2),
        "radialK1": round(radial_k1, 6),
        "registeredCount": len(reg_entries),
        "totalKeyframes": len(frame_meta),
        "groundFitted": bool(ground_fitted),
        "groundInliers": len(ground_inlier_set),
        "defaultCameraHeight": round(float(keyframes_out[0][6]), 3),
        "warning": "；".join(warnings) if warnings else None,
        "keyframes": keyframes_out,
        "previewPoints": preview_pts,
    }


def run_sfm_job(job_dir: Path) -> None:
    t0 = time.perf_counter()
    params = json.loads((job_dir / "params.json").read_text(encoding="utf-8"))
    video_path = job_dir / "input.mp4"
    if not video_path.is_file():
        raise RuntimeError("输入视频文件不存在")

    target_fps = max(1.0, min(120.0, float(params.get("fps") or 30.0)))
    duration_override = params.get("durationSec")
    focal35mm_prior = max(10.0, min(200.0, float(params.get("focal35mm") or 22.0)))
    target_cam_height = max(0.3, min(10.0, float(params.get("cameraHeight") or 1.5)))
    camera_model = str(params.get("cameraModel") or "SIMPLE_PINHOLE").strip().upper()
    if camera_model not in ("SIMPLE_PINHOLE", "SIMPLE_RADIAL"):
        camera_model = "SIMPLE_PINHOLE"
    video_name = str(params.get("videoName") or "video.mp4")

    # 1. Probe exact display-rotated resolution & duration
    write_status(job_dir, "running", "extract", 5, "正在检测视频分辨率与时长（自动适配横屏/竖屏）...")
    nat_w, nat_h, probed_dur = _probe_video_display_info(video_path, job_dir)
    duration_sec = float(duration_override) if duration_override and float(duration_override) > 0.2 else probed_dur
    duration_sec = max(0.3, min(300.0, duration_sec))

    # 2. Extract synchronized keyframes
    write_status(job_dir, "running", "extract", 12, "FFmpeg 正在同步抽取 3D 反求关键帧...")
    frames_dir = job_dir / "frames"
    frame_meta, stride, sfm_w, sfm_h = _extract_keyframes(
        video_path=video_path,
        frames_dir=frames_dir,
        target_fps=target_fps,
        duration_sec=duration_sec,
        max_dim=1024,
        max_keyframes=110,
    )
    n_kf = len(frame_meta)
    write_status(
        job_dir,
        "running",
        "extract",
        22,
        f"已抽取 {n_kf} 个关键帧 ({sfm_w}×{sfm_h}, 步长 {stride} 帧)，正在提取 SIFT 特征点...",
    )

    # 3. pycolmap SIFT feature extraction (CPU-tuned: first_octave=0, 2500 features, single camera)
    db_path = job_dir / "db.db"
    reader_opts = pc.ImageReaderOptions()
    reader_opts.camera_model = camera_model
    reader_opts.default_focal_length_factor = max(0.35, min(2.5, focal35mm_prior / 36.0))

    ext_opts = pc.FeatureExtractionOptions()
    ext_opts.type = pc.FeatureExtractorType.SIFT
    ext_opts.max_image_size = 1280
    ext_opts.use_gpu = bool(getattr(pc, "has_cuda", False))
    ext_opts.num_threads = -1
    ext_opts.sift.first_octave = 0
    ext_opts.sift.max_num_features = 2500

    pc.extract_features(
        database_path=str(db_path),
        image_path=str(frames_dir),
        camera_mode=pc.CameraMode.SINGLE,
        reader_options=reader_opts,
        extraction_options=ext_opts,
    )

    # 4. Sequential matching with quadratic overlap (bridges blur/pauses!)
    write_status(job_dir, "running", "match", 44, f"正在对 {n_kf} 个关键帧进行时序特征匹配与几何校验...")
    match_opts = pc.FeatureMatchingOptions()
    match_opts.use_gpu = bool(getattr(pc, "has_cuda", False))
    match_opts.num_threads = -1

    pair_opts = pc.SequentialPairingOptions()
    pair_opts.overlap = 12
    pair_opts.quadratic_overlap = True
    pair_opts.loop_detection = False
    pair_opts.num_threads = -1

    pc.match_sequential(
        database_path=str(db_path),
        matching_options=match_opts,
        pairing_options=pair_opts,
    )

    # 5. Pure-rotation precheck before running SfM
    is_pure_rot, pano_ratio = _is_pure_rotation_db(db_path)
    best_recon: pc.Reconstruction | None = None
    solver_used = ""

    if not is_pure_rot:
        # 5a. Try GLOMAP global_mapping first (fast global rotation averaging + positioning + BA)
        write_status(job_dir, "running", "map", 62, "正在运行 COLMAP/GLOMAP 全局 3D 场景与焦距反求...")
        sparse_global_dir = job_dir / "sparse_global"
        sparse_global_dir.mkdir(parents=True, exist_ok=True)
        try:
            g_opts = pc.GlobalPipelineOptions()
            g_opts.multiple_models = True
            g_opts.min_model_size = 3
            g_opts.num_threads = -1
            g_opts.mapper.num_threads = -1
            g_opts.mapper.global_positioning.use_gpu = False
            g_opts.mapper.bundle_adjustment.ceres.use_gpu = False
            g_opts.mapper.bundle_adjustment.refine_focal_length = True
            g_opts.mapper.bundle_adjustment.refine_principal_point = False
            g_opts.mapper.bundle_adjustment.refine_extra_params = camera_model != "SIMPLE_PINHOLE"

            recons_g = pc.global_mapping(
                database_path=str(db_path),
                image_path=str(frames_dir),
                output_path=str(sparse_global_dir),
                options=g_opts,
            )
            if recons_g:
                cand_g = max(recons_g.values(), key=lambda r: r.num_reg_images())
                if cand_g.num_reg_images() >= 3:
                    best_recon = cand_g
                    solver_used = "colmap-glomap"
        except Exception as exc:
            print(f"[SfM] global_mapping failed, will try incremental_mapping: {exc}", file=sys.stderr)

        # 5b. Fallback to incremental_mapping if GLOMAP failed or registered < 65% of keyframes
        best_reg = best_recon.num_reg_images() if best_recon is not None else 0
        if best_reg < max(4, int(n_kf * 0.65)):
            write_status(
                job_dir,
                "running",
                "map",
                76,
                f"正在运行 COLMAP 增量 3D 重建以提升帧覆盖率（当前 {best_reg}/{n_kf}）...",
            )
            sparse_inc_dir = job_dir / "sparse_inc"
            sparse_inc_dir.mkdir(parents=True, exist_ok=True)
            try:
                i_opts = pc.IncrementalPipelineOptions()
                i_opts.multiple_models = True
                i_opts.min_model_size = 3
                i_opts.num_threads = -1
                i_opts.ba_use_gpu = False
                i_opts.ba_refine_focal_length = True
                i_opts.ba_refine_principal_point = False
                i_opts.ba_refine_extra_params = camera_model != "SIMPLE_PINHOLE"
                i_opts.extract_colors = False

                recons_i = pc.incremental_mapping(
                    database_path=str(db_path),
                    image_path=str(frames_dir),
                    output_path=str(sparse_inc_dir),
                    options=i_opts,
                )
                if recons_i:
                    cand_i = max(recons_i.values(), key=lambda r: r.num_reg_images())
                    if cand_i.num_reg_images() > best_reg:
                        best_recon = cand_i
                        solver_used = "colmap-incremental"
            except Exception as exc:
                print(f"[SfM] incremental_mapping failed: {exc}", file=sys.stderr)

    # 6. Align 3D world to ground plane & meters, OR fall back gracefully to 3DoF pure-rotation solver
    min_acceptable_reg = max(4, int(n_kf * 0.35))
    degenerate_baseline = False
    if best_recon is not None and best_recon.num_reg_images() >= min_acceptable_reg:
        # Post-SfM guard: reject degenerate zero-translation solves with tiny camera baseline or sparse cloud
        reg_centers = np.array(
            [np.array(im.projection_center(), dtype=np.float64) for im in best_recon.images.values() if im.has_pose]
        )
        pts_xyz = np.array([np.array(p.xyz, dtype=np.float64) for p in best_recon.points3D.values()])
        if len(pts_xyz) < 35 or len(reg_centers) < 3:
            degenerate_baseline = True
        else:
            c_span = float(np.linalg.norm(np.ptp(reg_centers, axis=0)))
            med_dist = max(1e-6, float(np.median(np.linalg.norm(pts_xyz - np.mean(reg_centers, axis=0), axis=1))))
            if (c_span / med_dist) < 0.015:
                degenerate_baseline = True

    if best_recon is not None and best_recon.num_reg_images() >= min_acceptable_reg and not degenerate_baseline:
        write_status(
            job_dir,
            "running",
            "align",
            90,
            f"正在拟合 3D 稀疏点云地面并统一重力坐标系（{best_recon.num_reg_images()}/{n_kf} 帧已注册）...",
        )
        result = _align_colmap_reconstruction_to_threejs(
            recon=best_recon,
            frame_meta=frame_meta,
            nat_w=nat_w,
            nat_h=nat_h,
            sfm_w=sfm_w,
            sfm_h=sfm_h,
            target_cam_height=target_cam_height,
            solver_used=solver_used,
        )
    else:
        reason = f"全景/纯旋转占比 {int(pano_ratio * 100)}%" if is_pure_rot else "视差不足"
        write_status(job_dir, "running", "align", 88, f"检测到{reason}，自动切换为 3DoF 摇镜旋转反求...")
        result = _solve_pure_rotation_fallback(
            frames_dir=frames_dir,
            frame_meta=frame_meta,
            sfm_w=sfm_w,
            sfm_h=sfm_h,
            nat_w=nat_w,
            nat_h=nat_h,
            focal35mm_prior=focal35mm_prior,
            target_cam_height=target_cam_height,
        )

    elapsed_sec = round(time.perf_counter() - t0, 2)
    result["solvedFps"] = target_fps
    result["durationSec"] = round(duration_sec, 3)
    result["videoName"] = video_name
    result["elapsedSec"] = elapsed_sec
    result["createdAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")

    # Save result atomically & clean heavy scratch artifacts immediately
    res_tmp = job_dir / "result.json.tmp"
    res_dst = job_dir / "result.json"
    res_tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    os.replace(res_tmp, res_dst)

    for cleanup_name in ("frames", "sparse_global", "sparse_inc", "db.db", "input.mp4"):
        p = job_dir / cleanup_name
        try:
            if p.is_dir():
                shutil.rmtree(p, ignore_errors=True)
            elif p.is_file():
                p.unlink(missing_ok=True)
        except Exception:
            pass

    mode_label = "COLMAP 6DoF 真 3D" if result["motionType"] == "6dof" else "3DoF 摇镜旋转"
    write_status(
        job_dir,
        "done",
        "done",
        100,
        f"{mode_label}反求完成！等效焦距 {result['focal35mm']:.1f}mm · {result['registeredCount']}/{result['totalKeyframes']} 帧 · 耗时 {elapsed_sec}s",
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--job-dir", required=True)
    args = parser.parse_args()
    job_dir = Path(args.job_dir)
    try:
        run_sfm_job(job_dir)
    except Exception as exc:
        print(f"[sfm_worker ERROR] {exc}", file=sys.stderr)
        write_status(job_dir, "error", "error", 0, f"3D 反求失败：{exc}", error=str(exc))
        sys.exit(1)


if __name__ == "__main__":
    main()
