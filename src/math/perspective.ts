import * as THREE from 'three';
import type { CalibrationState, LineSegment2D, Point2D, SolvedCamera } from '../types';

type Vec3 = [number, number, number];

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function len3(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function norm3(a: Vec3): Vec3 {
  const l = len3(a);
  if (l < 1e-12) return [0, 0, 1];
  return [a[0] / l, a[1] / l, a[2] / l];
}

function scale3(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

/** Normalized image coordinates [0..1] -> centered pixel coordinates (Y-up) */
export function normToCenteredPx(p: Point2D, width: number, height: number): { x: number; y: number } {
  return {
    x: (p.x - 0.5) * width,
    y: (0.5 - p.y) * height,
  };
}

/** Centered pixel coordinates (Y-up) -> normalized image coordinates [0..1] */
export function centeredPxToNorm(px: { x: number; y: number }, width: number, height: number): Point2D {
  return {
    x: px.x / width + 0.5,
    y: 0.5 - px.y / height,
  };
}

/** 35mm equivalent focal length <-> pixel focal length (36mm full-frame longer-edge convention) */
export function focal35mmToPx(f35: number, width: number, height: number): number {
  return (f35 / 36) * Math.max(width, height);
}

export function focalPxTo35mm(fPx: number, width: number, height: number): number {
  return (fPx / Math.max(width, height)) * 36;
}

/**
 * Intersect two 2D lines defined by segments in centered Y-up pixel space.
 */
function intersectLinesPx(
  l1: LineSegment2D,
  l2: LineSegment2D,
  width: number,
  height: number
): { point: { x: number; y: number } | null; dir: { x: number; y: number } } {
  const a1 = normToCenteredPx(l1.a, width, height);
  const b1 = normToCenteredPx(l1.b, width, height);
  const a2 = normToCenteredPx(l2.a, width, height);
  const b2 = normToCenteredPx(l2.b, width, height);

  const dx1 = b1.x - a1.x;
  const dy1 = b1.y - a1.y;
  const dx2 = b2.x - a2.x;
  const dy2 = b2.y - a2.y;

  const avgDirLen = Math.hypot(dx1, dy1) || 1;
  const dir = { x: dx1 / avgDirLen, y: dy1 / avgDirLen };

  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-4) {
    return { point: null, dir };
  }

  const c1 = a1.x * b1.y - a1.y * b1.x;
  const c2 = a2.x * b2.y - a2.y * b2.x;
  const ix = (c1 * (-dx2) - (-dx1) * c2) / denom;
  const iy = (c1 * (-dy2) - (-dy1) * c2) / denom;

  if (!Number.isFinite(ix) || !Number.isFinite(iy) || Math.hypot(ix, iy) > Math.max(width, height) * 500) {
    return { point: null, dir };
  }

  return { point: { x: ix, y: iy }, dir };
}

/**
 * Cast a ray from camera through normalized image point (u, v) in WORLD coordinates.
 */
export function screenRayWorld(
  p: Point2D,
  width: number,
  height: number,
  focalPx: number,
  xCam: Vec3,
  yCam: Vec3,
  zCam: Vec3
): Vec3 {
  const c = normToCenteredPx(p, width, height);
  const dCam = norm3([c.x, c.y, -focalPx]);
  return norm3([dot3(xCam, dCam), dot3(yCam, dCam), dot3(zCam, dCam)]);
}

/**
 * Computes world Y elevation of the ground/slope plane at horizontal position (x, z).
 * Returns 0 everywhere when groundSlopeDeg == 0 (flat ground).
 * On stairs/hills, rises smoothly along the slope uphill direction!
 */
export function getGroundElevationAt(
  x: number,
  z: number,
  camera: Pick<SolvedCamera, 'groundNormal' | 'groundOrigin'>
): number {
  const n = camera.groundNormal;
  const o = camera.groundOrigin;
  if (Math.abs(n[1]) < 1e-4) return 0;
  // n . (P - o) = 0  =>  y = o.y - (n.x*(x - o.x) + n.z*(z - o.z)) / n.y
  return o[1] - (n[0] * (x - o[0]) + n[2] * (z - o[2])) / n[1];
}

/**
 * Computes ground/slope plane normal from slope pitch & azimuth.
 * slopeDeg > 0 means uphill going forward (-Z when azimuth=0, e.g., climbing stairs away from camera!).
 */
export function computeSlopeGroundNormal(slopeDeg: number, slopeAzimuthDeg = 0): Vec3 {
  const clamped = Math.max(-40, Math.min(40, slopeDeg));
  if (Math.abs(clamped) < 0.05) return [0, 1, 0];
  const rad = (clamped * Math.PI) / 180;
  const az = (slopeAzimuthDeg * Math.PI) / 180;
  // Uphill horizontal direction vector u = (sin(az), 0, -cos(az))
  // Plane rises along u: y(p) = tan(rad) * dot(p - o, u) => normal ~ (-sin(rad)*ux, cos(rad), -sin(rad)*uz)
  const sr = Math.sin(rad);
  const cr = Math.cos(rad);
  return norm3([-sr * Math.sin(az), cr, sr * Math.cos(az)]);
}

/** Returns active 3D world position of the camera (defaults to [0, cameraHeight, 0]). */
export function getCameraPosition(
  camera: Pick<SolvedCamera, 'cameraHeight' | 'cameraPosition'>
): Vec3 {
  if (camera.cameraPosition) return camera.cameraPosition;
  return [0, camera.cameraHeight, 0];
}

/**
 * Intersect screen point with the ground plane (supports both flat Y=0 and tilted stairs/hill slopes!)
 * offsetY shifts the plane vertically along world Y (e.g. standing on a box or step).
 */
export function screenToGroundPlane(
  p: Point2D,
  width: number,
  height: number,
  camera: SolvedCamera,
  offsetY = 0
): Vec3 | null {
  if (!camera.valid) return null;
  const d = screenRayWorld(p, width, height, camera.focalPx, camera.xCam, camera.yCam, camera.zCam);
  const n = camera.groundNormal;
  const denom = dot3(d, n);
  if (Math.abs(denom) < 1e-5) return null;
  const camPos = getCameraPosition(camera);
  const planePt: Vec3 = [
    camera.groundOrigin[0],
    camera.groundOrigin[1] + offsetY,
    camera.groundOrigin[2],
  ];
  const t = dot3(sub3(planePt, camPos), n) / denom;
  if (t <= 0.05 || t > 500) return null;
  return [camPos[0] + t * d[0], camPos[1] + t * d[1], camPos[2] + t * d[2]];
}

/**
 * Legacy helper: Intersect screen point with horizontal plane Y = planeY in world space.
 */
export function screenToHorizontalPlane(
  p: Point2D,
  width: number,
  height: number,
  camera: SolvedCamera,
  planeY = 0
): Vec3 | null {
  if (!camera.valid) return null;
  // If scene uses a tilted slope (stairs/hill), snap onto slope + offsetY seamlessly!
  if (Math.abs(camera.groundSlopeDeg) > 0.05) {
    return screenToGroundPlane(p, width, height, camera, planeY);
  }
  const d = screenRayWorld(p, width, height, camera.focalPx, camera.xCam, camera.yCam, camera.zCam);
  if (Math.abs(d[1]) < 1e-5) return null;
  const camPos = getCameraPosition(camera);
  const t = (planeY - camPos[1]) / d[1];
  if (t <= 0.05 || t > 500) return null;
  return [camPos[0] + t * d[0], planeY, camPos[2] + t * d[2]];
}

/** Project a world 3D point into normalized image coordinates [0..1]. */
export function worldToScreen(
  worldPos: Vec3,
  width: number,
  height: number,
  camera: SolvedCamera
): Point2D | null {
  if (!camera.valid) return null;
  const camPos = getCameraPosition(camera);
  const rel: Vec3 = [worldPos[0] - camPos[0], worldPos[1] - camPos[1], worldPos[2] - camPos[2]];
  const cx = rel[0] * camera.xCam[0] + rel[1] * camera.yCam[0] + rel[2] * camera.zCam[0];
  const cy = rel[0] * camera.xCam[1] + rel[1] * camera.yCam[1] + rel[2] * camera.zCam[1];
  const cz = rel[0] * camera.xCam[2] + rel[1] * camera.yCam[2] + rel[2] * camera.zCam[2];
  if (cz >= -1e-4) return null;
  const px = (camera.focalPx * cx) / -cz;
  const py = (camera.focalPx * cy) / -cz;
  return centeredPxToNorm({ x: px, y: py }, width, height);
}

/** Transform a world 3D point into camera-local space (+X right, +Y up, -Z forward). */
export function worldToCameraLocal(worldPos: Vec3, camera: SolvedCamera): Vec3 {
  const camPos = getCameraPosition(camera);
  const rel: Vec3 = [worldPos[0] - camPos[0], worldPos[1] - camPos[1], worldPos[2] - camPos[2]];
  return [
    rel[0] * camera.xCam[0] + rel[1] * camera.yCam[0] + rel[2] * camera.zCam[0],
    rel[0] * camera.xCam[1] + rel[1] * camera.yCam[1] + rel[2] * camera.zCam[1],
    rel[0] * camera.xCam[2] + rel[1] * camera.yCam[2] + rel[2] * camera.zCam[2],
  ];
}

/** Apply solved camera parameters to a Three.js PerspectiveCamera */
export function applySolvedCameraToThree(
  threeCam: THREE.PerspectiveCamera,
  solved: SolvedCamera,
  width: number,
  height: number
): void {
  threeCam.fov = solved.vFovDeg;
  threeCam.aspect = width / height;
  threeCam.near = 0.05;
  threeCam.far = 600;
  threeCam.updateProjectionMatrix();

  const camPos = getCameraPosition(solved);
  threeCam.position.set(camPos[0], camPos[1], camPos[2]);

  const m = new THREE.Matrix4();
  m.set(
    solved.xCam[0], solved.xCam[1], solved.xCam[2], 0,
    solved.yCam[0], solved.yCam[1], solved.yCam[2], 0,
    solved.zCam[0], solved.zCam[1], solved.zCam[2], 0,
    0, 0, 0, 1
  );
  threeCam.quaternion.setFromRotationMatrix(m);
  threeCam.updateMatrixWorld(true);
}

/**
 * Main pure-geometry camera + scale + slope solver (v3.0):
 * Supports 1-Point (corridors), 2-Point (plazas/corners), AND
 * Free-Horizon + Slope (forests, hills, stairs, natural landscapes with no straight lines!).
 */
export function solveCameraCalibration(
  cal: CalibrationState,
  width: number,
  height: number
): SolvedCamera {
  const safeW = Math.max(width, 1);
  const safeH = Math.max(height, 1);

  let warning: string | undefined;
  let focalPx = focal35mmToPx(cal.focalLength35mm, safeW, safeH);
  let focalSolvedAuto = false;

  let xCam: Vec3 = [1, 0, 0];
  let yCam: Vec3 = [0, 1, 0];
  let zCam: Vec3 = [0, 0, 1];
  let vpXNorm: Point2D | null = null;
  let vpZNorm: Point2D | null = null;

  if (cal.mode === 'free-horizon') {
    // FREE-HORIZON MODE (for mountains, bamboo forests, lawns, stairs without man-made vanishing lines!)
    const ha = normToCenteredPx(cal.freeHorizonLine?.a ?? { x: 0.15, y: 0.5 }, safeW, safeH);
    const hb = normToCenteredPx(cal.freeHorizonLine?.b ?? { x: 0.85, y: 0.5 }, safeW, safeH);
    let dx = hb.x - ha.x;
    let dy = hb.y - ha.y;
    if (dx < 0) {
      dx = -dx;
      dy = -dy;
    }
    const segLen = Math.hypot(dx, dy);
    const rollRad = segLen > 1e-3 ? Math.atan2(dy, dx) : (cal.manualRollDeg * Math.PI) / 180;
    const midX = (ha.x + hb.x) / 2;
    const midY = (ha.y + hb.y) / 2;

    const sr = Math.sin(rollRad);
    const cr = Math.cos(rollRad);
    // Exact plane normal for the user's eye-level horizon line passing through (midX, midY)
    yCam = norm3([-sr * focalPx, cr * focalPx, -sr * midX + cr * midY]);
    if (yCam[1] < 0) yCam = scale3(yCam, -1);

    // Center-screen forward direction projected onto horizontal plane
    const uForward = norm3([0, midY, -focalPx]);
    zCam = scale3(uForward, -1);
    zCam = norm3(sub3(zCam, scale3(yCam, dot3(zCam, yCam))));
    xCam = norm3(cross3(yCam, zCam));
    zCam = norm3(cross3(xCam, yCam));
    vpZNorm = centeredPxToNorm({ x: 0, y: midY }, safeW, safeH);
  } else if (cal.mode === 'two-point') {
    const resX = intersectLinesPx(cal.xLines[0], cal.xLines[1], safeW, safeH);
    const resZ = intersectLinesPx(cal.zLines[0], cal.zLines[1], safeW, safeH);

    if (resX.point) vpXNorm = centeredPxToNorm(resX.point, safeW, safeH);
    if (resZ.point) vpZNorm = centeredPxToNorm(resZ.point, safeW, safeH);

    if (resX.point && resZ.point && cal.autoFocalInTwoPoint) {
      const vpDot = resX.point.x * resZ.point.x + resX.point.y * resZ.point.y;
      if (vpDot < -100) {
        const rawFocal = Math.sqrt(-vpDot);
        const minF = focal35mmToPx(10, safeW, safeH);
        const maxF = focal35mmToPx(280, safeW, safeH);
        if (rawFocal >= minF && rawFocal <= maxF) {
          focalPx = rawFocal;
          focalSolvedAuto = true;
        } else {
          focalPx = Math.min(maxF, Math.max(minF, rawFocal));
          focalSolvedAuto = true;
          warning = '自动解算的焦距接近极端广角/长焦，建议微调消失线或改用手动焦距。';
        }
      } else {
        warning = '两组消失点夹角过小（接近一点透视），已临时回退使用手动焦距。';
      }
    } else if (!resX.point || !resZ.point) {
      warning = '某组参考线近似平行，已按手动焦距处理；走廊类正面镜头推荐切到「一点透视」。';
    }

    // Normalize parallel-line fallback direction so segment draw order (a->b vs b->a) never flips axes 180°
    const dirXNorm =
      resX.dir.x < 0 || (Math.abs(resX.dir.x) < 1e-4 && resX.dir.y < 0)
        ? { x: -resX.dir.x, y: -resX.dir.y }
        : resX.dir;
    const dirZNorm =
      resZ.dir.y < 0 || (Math.abs(resZ.dir.y) < 1e-4 && resZ.dir.x < 0)
        ? { x: -resZ.dir.x, y: -resZ.dir.y }
        : resZ.dir;

    const uX: Vec3 = resX.point
      ? norm3([resX.point.x, resX.point.y, -focalPx])
      : norm3([dirXNorm.x, dirXNorm.y, 0]);
    const uZ: Vec3 = resZ.point
      ? norm3([resZ.point.x, resZ.point.y, -focalPx])
      : norm3([dirZNorm.x, dirZNorm.y, 0]);

    let yRaw = cross3(uZ, uX);
    if (len3(yRaw) < 1e-6) {
      yRaw = [0, 1, 0];
      warning = '两组参考线几乎重合，请分别对准场景中互相垂直的两个方向。';
    }
    if (yRaw[1] < 0) yRaw = scale3(yRaw, -1);
    yCam = norm3(yRaw);

    let zForward: Vec3;
    if (resZ.point) {
      zForward = uZ;
      if (zForward[2] > 0) zForward = scale3(zForward, -1);
      zForward = norm3(sub3(zForward, scale3(yCam, dot3(zForward, yCam))));
    } else {
      // When Z lines are parallel (uZ lies in XY plane), derive forward axis orthogonal to uX & yCam pointing into -Z
      let xTmp = norm3(sub3(uX, scale3(yCam, dot3(uX, yCam))));
      if (xTmp[0] < 0) xTmp = scale3(xTmp, -1);
      zForward = norm3(cross3(yCam, xTmp));
      if (zForward[2] > 0) zForward = scale3(zForward, -1);
    }

    let xRight = norm3(sub3(uX, scale3(yCam, dot3(uX, yCam))));
    const idealX = norm3(cross3(yCam, scale3(zForward, -1)));
    if (dot3(xRight, idealX) < 0) xRight = scale3(xRight, -1);
    const xAvg = norm3(add3(idealX, xRight));
    xCam = norm3(sub3(xAvg, scale3(yCam, dot3(xAvg, yCam))));
    zCam = norm3(cross3(xCam, yCam));

    if (zCam[2] < 0) {
      xCam = scale3(xCam, -1);
      zCam = scale3(zCam, -1);
    }
  } else {
    // ONE-POINT PERSPECTIVE
    const resZ = intersectLinesPx(cal.zLines[0], cal.zLines[1], safeW, safeH);
    const vpZ = resZ.point ?? { x: 0, y: 0 };
    vpZNorm = centeredPxToNorm(vpZ, safeW, safeH);
    if (!resZ.point) {
      warning = '两条纵深线完全平行，已默认主消失点在画面正中。';
    }

    let rollRad = (cal.manualRollDeg * Math.PI) / 180;
    if (cal.useRollLine) {
      const ra = normToCenteredPx(cal.rollLine.a, safeW, safeH);
      const rb = normToCenteredPx(cal.rollLine.b, safeW, safeH);
      let dx = rb.x - ra.x;
      let dy = rb.y - ra.y;
      if (dx < 0) {
        dx = -dx;
        dy = -dy;
      }
      if (Math.hypot(dx, dy) > 1e-3) {
        rollRad = Math.atan2(dy, dx);
      }
    }

    const sr = Math.sin(rollRad);
    const cr = Math.cos(rollRad);
    yCam = norm3([-sr * focalPx, cr * focalPx, -sr * vpZ.x + cr * vpZ.y]);
    if (yCam[1] < 0) yCam = scale3(yCam, -1);

    const uZ = norm3([vpZ.x, vpZ.y, -focalPx]);
    zCam = scale3(uZ, -1);
    zCam = norm3(sub3(zCam, scale3(yCam, dot3(zCam, yCam))));
    xCam = norm3(cross3(yCam, zCam));
    zCam = norm3(cross3(xCam, yCam));
  }

  const fwdWorldY = Math.max(-1, Math.min(1, -yCam[2]));
  const pitchDeg = (Math.asin(fwdWorldY) * 180) / Math.PI;
  const rollDeg = (Math.atan2(-yCam[0], yCam[1]) * 180) / Math.PI;

  let horizonLine: [Point2D, Point2D] | null = null;
  if (Math.abs(yCam[1]) > 1e-4) {
    const pxL = -safeW / 2;
    const pxR = safeW / 2;
    const pyL = (yCam[2] * focalPx - yCam[0] * pxL) / yCam[1];
    const pyR = (yCam[2] * focalPx - yCam[0] * pxR) / yCam[1];
    horizonLine = [
      centeredPxToNorm({ x: pxL, y: pyL }, safeW, safeH),
      centeredPxToNorm({ x: pxR, y: pyR }, safeW, safeH),
    ];
  }

  const groundSlopeDeg = cal.groundSlopeDeg ?? 0;
  const groundNormal = computeSlopeGroundNormal(groundSlopeDeg, cal.groundSlopeAzimuthDeg ?? 0);
  // Anchor ground/slope plane at (0, 0, 0) directly beneath the camera so `cameraHeight` is always
  // exact vertical height above the floor/slope under the camera at ANY slope angle!
  const groundOrigin: Vec3 = [0, 0, 0];

  // Solve camera height (absolute real-world scale!)
  let cameraHeight = Math.max(0.15, cal.manualCameraHeight);
  let refGroundStart: Vec3 | null = null;
  let refGroundEnd: Vec3 | null = null;
  const isSloped = Math.abs(groundSlopeDeg) >= 0.05;

  if (cal.scaleMode === 'vertical-ruler') {
    const dBase = screenRayWorld(cal.verticalRuler.a, safeW, safeH, focalPx, xCam, yCam, zCam);
    const dTop = screenRayWorld(cal.verticalRuler.b, safeW, safeH, focalPx, xCam, yCam, zCam);
    const nDotBase = dot3(dBase, groundNormal);
    if ((!isSloped && dBase[1] >= -1e-4) || (isSloped && nDotBase >= -1e-4)) {
      warning = warning ?? '竖直标尺底端必须位于地面/坡面上，当前暂用手动相机高度。';
    } else if (!isSloped) {
      // Exact flat-ground closed form
      const a = scale3(dBase, -1 / dBase[1]);
      const lhs = cross3(a, dTop);
      const rhs = cross3([0, -1, 0], dTop);
      const denom = dot3(lhs, lhs);
      if (denom > 1e-8) {
        const alpha = dot3(rhs, lhs) / denom;
        const solvedH = alpha * cal.verticalRealMeters;
        if (Number.isFinite(solvedH) && solvedH > 0.1 && solvedH < 80) {
          cameraHeight = solvedH;
          const tBase = -cameraHeight / dBase[1];
          refGroundStart = [tBase * dBase[0], 0, tBase * dBase[2]];
        } else {
          warning = warning ?? '竖直标尺两端点比例异常（请确认底端在下、顶端在上），暂用手动相机高度。';
        }
      }
    } else {
      // Exact sloped-ground closed form (ruler remains strictly vertical along world +Y!):
      // Base point P_base = (0, H, 0) + t * dBase lies on plane dot(n, P_base) = 0 (origin at [0,0,0])
      // => H * n.y + dot(n, t * dBase) = 0 => H = -dot(n, t * dBase) / n.y!
      const lhs = cross3(dBase, dTop);
      const rhs = cross3([0, -cal.verticalRealMeters, 0], dTop);
      const denom = dot3(lhs, lhs);
      if (denom > 1e-8 && Math.abs(groundNormal[1]) > 1e-4) {
        const tBase = dot3(rhs, lhs) / denom;
        if (Number.isFinite(tBase) && tBase > 0.2 && tBase < 200) {
          const baseWorldOffset: Vec3 = [tBase * dBase[0], tBase * dBase[1], tBase * dBase[2]];
          const solvedH = -dot3(groundNormal, baseWorldOffset) / groundNormal[1];
          if (Number.isFinite(solvedH) && solvedH > 0.1 && solvedH < 80) {
            cameraHeight = solvedH;
            refGroundStart = [
              baseWorldOffset[0],
              cameraHeight + baseWorldOffset[1],
              baseWorldOffset[2],
            ];
          } else {
            warning = warning ?? '斜坡竖直标尺解算高度异常，请检查坡度角与标尺位置，暂用手动机位高度。';
          }
        }
      }
    }
  } else if (cal.scaleMode === 'ground-ruler') {
    const d1 = screenRayWorld(cal.groundRuler.a, safeW, safeH, focalPx, xCam, yCam, zCam);
    const d2 = screenRayWorld(cal.groundRuler.b, safeW, safeH, focalPx, xCam, yCam, zCam);
    const nDot1 = dot3(d1, groundNormal);
    const nDot2 = dot3(d2, groundNormal);
    if (nDot1 >= -1e-4 || nDot2 >= -1e-4 || Math.abs(groundNormal[1]) < 1e-4) {
      warning = warning ?? '地面距离标尺的两端都必须落在地面/坡面上，暂用手动相机高度。';
    } else {
      // Exact unified flat & sloped ground-ruler formula:
      // P_i = (0, H, 0) + t_i * d_i with dot(n, P_i) = 0  =>  t_i = -H * n.y / dot(n, d_i)
      // Unit-height (H=1) ray displacement a_i = d_i * (-n.y / dot(n, d_i)); ||P1 - P2|| = H * ||a1 - a2||
      const a1 = scale3(d1, -groundNormal[1] / nDot1);
      const a2 = scale3(d2, -groundNormal[1] / nDot2);
      const unitDist = len3(sub3(a1, a2));
      if (unitDist > 1e-5) {
        const solvedH = cal.groundRealMeters / unitDist;
        if (Number.isFinite(solvedH) && solvedH > 0.1 && solvedH < 80) {
          cameraHeight = solvedH;
          refGroundStart = [
            cameraHeight * a1[0],
            cameraHeight + cameraHeight * a1[1],
            cameraHeight * a1[2],
          ];
          refGroundEnd = [
            cameraHeight * a2[0],
            cameraHeight + cameraHeight * a2[1],
            cameraHeight * a2[2],
          ];
        } else {
          warning = warning ?? '地面标尺长度解算超出合理范围，请检查两点位置。';
        }
      }
    }
  }

  const vFovDeg = (2 * Math.atan(safeH / (2 * focalPx)) * 180) / Math.PI;
  const focal35mm = focalPxTo35mm(focalPx, safeW, safeH);

  return {
    valid: true,
    warning,
    focalPx,
    focal35mm,
    focalSolvedAuto,
    vFovDeg,
    cameraHeight,
    cameraPosition: [0, cameraHeight, 0],
    pitchDeg,
    rollDeg,
    xCam,
    yCam,
    zCam,
    groundNormal,
    groundOrigin,
    groundSlopeDeg,
    horizonLine,
    vpX: vpXNorm,
    vpZ: vpZNorm,
    refGroundStart,
    refGroundEnd,
  };
}
