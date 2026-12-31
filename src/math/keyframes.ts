import * as THREE from 'three';
import { createDefaultLayerAdjustments } from './layerAdjustments';
import {
  centeredPxToNorm,
  computeSlopeGroundNormal,
  focal35mmToPx,
  solveCameraCalibration,
} from './perspective';
import type {
  ActorItem,
  CalibrationState,
  CameraKeyframe,
  CharacterKeyframe,
  CharacterTransform,
  CropSettings,
  EasingMode,
  LightingKeyframe,
  LineSegment2D,
  OcclusionPolygon,
  Point2D,
  RelightingSettings,
  SolvedCamera,
} from '../types';

/** Unified keyframe snapping/matching epsilon shared across TimelineBar, scrubbing, upsert & delete. */
export function getKeyframeSnapEps(fps: number): number {
  return (1 / Math.max(1, fps)) * 0.45;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngleDeg(a: number, b: number, t: number): number {
  const diff = ((b - a + 540) % 360) - 180;
  return a + diff * t;
}

function applySegmentEasing(t: number, mode: EasingMode): number {
  const c = Math.max(0, Math.min(1, t));
  if (mode === 'hold') return 0;
  if (mode === 'ease-in-out') {
    return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
  }
  return c;
}

/**
 * Monotone Cubic Hermite (Fritsch-Carlson PCHIP) scalar evaluation across arbitrary keyframes!
 * Guarantees C1 continuous velocity through multi-keyframe paths with ZERO stop-start stutter
 * and ZERO overshoot/wobble even on non-uniform keyframe timestamps!
 */
export function evaluateScalarTrack(
  times: number[],
  values: number[],
  t: number,
  mode: EasingMode
): number {
  const n = times.length;
  if (n === 0) return 0;
  if (n === 1 || t <= times[0]) return values[0];
  if (t >= times[n - 1]) return values[n - 1];

  // Find segment index i where times[i] <= t <= times[i+1]
  let i = 0;
  while (i < n - 2 && t > times[i + 1]) i++;

  const h = Math.max(1e-6, times[i + 1] - times[i]);
  const rawU = Math.max(0, Math.min(1, (t - times[i]) / h));

  if (mode === 'hold') return values[i];
  if (mode === 'linear' || mode === 'ease-in-out' || n === 2) {
    const u =
      mode === 'spline'
        ? rawU * rawU * (3 - 2 * rawU) // Smoothstep for 2-keyframe spline
        : applySegmentEasing(rawU, mode);
    return lerp(values[i], values[i + 1], u);
  }

  // Compute PCHIP monotone tangents m[i] and m[i+1]
  const delta = (k: number) => (values[k + 1] - values[k]) / Math.max(1e-6, times[k + 1] - times[k]);

  const tangentAt = (k: number): number => {
    if (k === 0) return delta(0);
    if (k === n - 1) return delta(n - 2);
    const dPrev = delta(k - 1);
    const dNext = delta(k);
    // At local extrema or opposite signs, tangent is 0 -> zero overshoot!
    if (dPrev * dNext <= 0) return 0;
    const hPrev = Math.max(1e-6, times[k] - times[k - 1]);
    const hNext = Math.max(1e-6, times[k + 1] - times[k]);
    const w1 = 2 * hNext + hPrev;
    const w2 = hNext + 2 * hPrev;
    return (w1 + w2) / (w1 / dPrev + w2 / dNext);
  };

  const m0 = tangentAt(i);
  const m1 = tangentAt(i + 1);
  const u = rawU;
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  return h00 * values[i] + h10 * h * m0 + h01 * values[i + 1] + h11 * h * m1;
}

/** Unwraps angular series in degrees so splines smoothly rotate across -180/+180 seam */
export function evaluateAngleTrack(
  times: number[],
  anglesDeg: number[],
  t: number,
  mode: EasingMode
): number {
  if (anglesDeg.length === 0) return 0;
  const unwrapped = [anglesDeg[0]];
  for (let i = 1; i < anglesDeg.length; i++) {
    const prev = unwrapped[i - 1];
    const diff = ((anglesDeg[i] - prev + 540) % 360) - 180;
    unwrapped.push(prev + diff);
  }
  const val = evaluateScalarTrack(times, unwrapped, t, mode);
  return ((val + 180) % 360 + 360) % 360 - 180;
}

function evaluatePointTrack(
  times: number[],
  pts: Point2D[],
  t: number,
  mode: EasingMode
): Point2D {
  return {
    x: evaluateScalarTrack(times, pts.map((p) => p.x), t, mode),
    y: evaluateScalarTrack(times, pts.map((p) => p.y), t, mode),
  };
}

function evaluateLineTrack(
  times: number[],
  lines: LineSegment2D[],
  t: number,
  mode: EasingMode
): LineSegment2D {
  return {
    a: evaluatePointTrack(times, lines.map((l) => l.a), t, mode),
    b: evaluatePointTrack(times, lines.map((l) => l.b), t, mode),
  };
}

function cameraToQuat(cam: SolvedCamera): THREE.Quaternion {
  const m = new THREE.Matrix4();
  m.set(
    cam.xCam[0], cam.xCam[1], cam.xCam[2], 0,
    cam.yCam[0], cam.yCam[1], cam.yCam[2], 0,
    cam.zCam[0], cam.zCam[1], cam.zCam[2], 0,
    0, 0, 0, 1
  );
  return new THREE.Quaternion().setFromRotationMatrix(m);
}

/** Smooth quaternion evaluation across N keyframes (hemisphere-aligned normalized PCHIP spline) */
export function evaluateQuatTrack(
  times: number[],
  quats: THREE.Quaternion[],
  t: number,
  mode: EasingMode
): THREE.Quaternion {
  const n = times.length;
  if (n === 0) return new THREE.Quaternion();
  if (n === 1 || t <= times[0]) return quats[0].clone();
  if (t >= times[n - 1]) return quats[n - 1].clone();

  // Align quaternion hemispheres along entire track so shortest-arc is continuous
  const aligned: THREE.Quaternion[] = [quats[0].clone()];
  for (let k = 1; k < n; k++) {
    const q = quats[k].clone();
    if (aligned[k - 1].dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
    aligned.push(q);
  }

  let i = 0;
  while (i < n - 2 && t > times[i + 1]) i++;
  const h = Math.max(1e-6, times[i + 1] - times[i]);
  const rawU = Math.max(0, Math.min(1, (t - times[i]) / h));

  if (mode === 'hold') return aligned[i].clone();
  if (mode !== 'spline' || n === 2) {
    const u = mode === 'spline' ? rawU * rawU * (3 - 2 * rawU) : applySegmentEasing(rawU, mode);
    return aligned[i].clone().slerp(aligned[i + 1], u);
  }

  // Smooth C1 spline via normalized PCHIP on hemisphere-aligned 4D quaternion components!
  const qx = evaluateScalarTrack(times, aligned.map((q) => q.x), t, 'spline');
  const qy = evaluateScalarTrack(times, aligned.map((q) => q.y), t, 'spline');
  const qz = evaluateScalarTrack(times, aligned.map((q) => q.z), t, 'spline');
  const qw = evaluateScalarTrack(times, aligned.map((q) => q.w), t, 'spline');
  return new THREE.Quaternion(qx, qy, qz, qw).normalize();
}

function findBracketIndex<T extends { time: number }>(sorted: T[], time: number): number {
  let i = 0;
  while (i < sorted.length - 2 && time > sorted[i + 1].time) i++;
  return i;
}

export function extractLightingKeyframePatch(rel: RelightingSettings): LightingKeyframe['patch'] {
  return {
    exposure: rel.exposure,
    gamma: rel.gamma,
    contrast: rel.contrast,
    highlights: rel.highlights,
    shadows: rel.shadows,
    temperature: rel.temperature,
    tint: rel.tint,
    saturation: rel.saturation,
    blackLiftStrength: rel.blackLiftStrength,
    directionalShadeStrength: rel.directionalShadeStrength,
    lightAzimuthDeg: rel.lightAzimuthDeg,
    lightElevationDeg: rel.lightElevationDeg,
    castShadowOpacity: rel.castShadowOpacity,
    castShadowSoftness: rel.castShadowSoftness,
    dofFNumber: rel.dofFNumber,
    shadowSplitA: { ...rel.shadowSplitA },
    shadowSplitB: { ...rel.shadowSplitB },
    shadowSplitStrength: rel.shadowSplitStrength,
    lensFlarePos: { ...rel.lensFlarePos },
    lensFlareStrength: rel.lensFlareStrength,
  };
}

/** Returns true only when at least one keyframeable lighting track property changed. */
export function hasLightingKeyframeFieldChanged(
  prev: RelightingSettings,
  next: RelightingSettings
): boolean {
  return (
    prev.exposure !== next.exposure ||
    prev.gamma !== next.gamma ||
    prev.contrast !== next.contrast ||
    prev.highlights !== next.highlights ||
    prev.shadows !== next.shadows ||
    prev.temperature !== next.temperature ||
    prev.tint !== next.tint ||
    prev.saturation !== next.saturation ||
    prev.blackLiftStrength !== next.blackLiftStrength ||
    prev.directionalShadeStrength !== next.directionalShadeStrength ||
    prev.lightAzimuthDeg !== next.lightAzimuthDeg ||
    prev.lightElevationDeg !== next.lightElevationDeg ||
    prev.castShadowOpacity !== next.castShadowOpacity ||
    prev.castShadowSoftness !== next.castShadowSoftness ||
    prev.dofFNumber !== next.dofFNumber ||
    prev.shadowSplitA.x !== next.shadowSplitA.x ||
    prev.shadowSplitA.y !== next.shadowSplitA.y ||
    prev.shadowSplitB.x !== next.shadowSplitB.x ||
    prev.shadowSplitB.y !== next.shadowSplitB.y ||
    prev.shadowSplitStrength !== next.shadowSplitStrength ||
    prev.lensFlarePos.x !== next.lensFlarePos.x ||
    prev.lensFlarePos.y !== next.lensFlarePos.y ||
    prev.lensFlareStrength !== next.lensFlareStrength
  );
}

/** Returns true only when at least one animatable 3D pose property (excluding opacity) changed. */
export function hasCharacterPoseFieldChanged(
  prev: CharacterTransform,
  next: CharacterTransform
): boolean {
  return (
    prev.x !== next.x ||
    prev.y !== next.y ||
    prev.z !== next.z ||
    (prev.yawDeg ?? 0) !== (next.yawDeg ?? 0) ||
    (prev.pitchDeg ?? 0) !== (next.pitchDeg ?? 0) ||
    (prev.rollDeg ?? 0) !== (next.rollDeg ?? 0)
  );
}

/** Returns true only when at least one animatable 3D pose/opacity property changed on any actor. */
export function hasCharacterKeyframeFieldChanged(
  prev: CharacterTransform,
  next: CharacterTransform
): boolean {
  return hasCharacterPoseFieldChanged(prev, next) || prev.opacity !== next.opacity;
}

export interface ActorOpacityKeyframeEntry {
  kfId: string;
  time: number;
  opacity: number;
  opacityOnly: boolean;
}

/**
 * Extracts the sorted list of keyframes that control a given actor's post-FX master opacity.
 * Shared single source of truth between spline evaluation and the Layer Adjustments panel UI!
 */
export function getActorOpacityKeyframes(
  kfs: CharacterKeyframe[],
  actorId: string,
  actorIdx: number
): ActorOpacityKeyframeEntry[] {
  if (kfs.length === 0) return [];
  const sorted = [...kfs].sort((x, y) => x.time - y.time);
  const out: ActorOpacityKeyframeEntry[] = [];
  for (const kf of sorted) {
    const snap = kf.actors?.find((a) => a.id === actorId);
    if (snap) {
      if (snap.hasOpacity !== false) {
        out.push({
          kfId: kf.id,
          time: kf.time,
          opacity: Math.max(0, Math.min(1, snap.transform.opacity)),
          opacityOnly: kf.kind === 'opacity' || snap.hasPose === false,
        });
      }
    } else if (actorIdx === 0 && !kf.actors) {
      out.push({
        kfId: kf.id,
        time: kf.time,
        opacity: Math.max(0, Math.min(1, kf.character.opacity)),
        opacityOnly: kf.kind === 'opacity',
      });
    }
  }
  return out;
}

/**
 * Evaluates the interpolated camera pose (multi-keyframe PCHIP Spline Quaternion + focal/height/slope),
 * visual calibration lines, occlusion polygons & crop frame at any timestamp `time`.
 */
export function evaluateCameraAtTime(
  time: number,
  kfs: CameraKeyframe[],
  fallbackCal: CalibrationState,
  fallbackOcclusion: OcclusionPolygon[],
  width: number,
  height: number,
  easing: EasingMode,
  fallbackCrop?: CropSettings
): {
  calibration: CalibrationState;
  solvedCamera: SolvedCamera;
  occlusionPolygons: OcclusionPolygon[];
  crop?: CropSettings;
} {
  if (kfs.length === 0) {
    return {
      calibration: fallbackCal,
      solvedCamera: solveCameraCalibration(fallbackCal, width, height),
      occlusionPolygons: fallbackOcclusion,
      crop: fallbackCrop,
    };
  }

  const sorted = [...kfs].sort((x, y) => x.time - y.time);

  // Merge live global occlusion polygons with keyframed vertex tracks so newly drawn / toggled /
  // feathered masks are NEVER wiped out by older camera keyframes!
  const evaluateOcclusion = (atTime: number): OcclusionPolygon[] => {
    if (fallbackOcclusion.length === 0) return fallbackOcclusion;
    return fallbackOcclusion.map((livePoly) => {
      const validFrames = sorted
        .map((k) => ({ time: k.time, p: k.occlusionPolygons?.find((x) => x.id === livePoly.id) }))
        .filter((item): item is { time: number; p: OcclusionPolygon } =>
          Boolean(item.p && item.p.points.length === livePoly.points.length)
        );
      if (validFrames.length === 0) return livePoly;
      if (validFrames.length === 1 || atTime <= validFrames[0].time) {
        return { ...livePoly, points: validFrames[0].p.points };
      }
      const lastValid = validFrames[validFrames.length - 1];
      if (atTime >= lastValid.time) {
        return { ...livePoly, points: lastValid.p.points };
      }
      const pTimes = validFrames.map((v) => v.time);
      return {
        ...livePoly,
        points: livePoly.points.map((_, idx) =>
          evaluatePointTrack(pTimes, validFrames.map((v) => v.p.points[idx]), atTime, easing)
        ),
      };
    });
  };

  if (sorted.length === 1 || time <= sorted[0].time) {
    const first = sorted[0];
    return {
      calibration: first.calibration,
      solvedCamera: solveCameraCalibration(first.calibration, width, height),
      occlusionPolygons: evaluateOcclusion(sorted[0].time),
      crop: fallbackCrop,
    };
  }
  const last = sorted[sorted.length - 1];
  if (time >= last.time) {
    return {
      calibration: last.calibration,
      solvedCamera: solveCameraCalibration(last.calibration, width, height),
      occlusionPolygons: evaluateOcclusion(last.time),
      crop: fallbackCrop,
    };
  }

  const times = sorted.map((k) => k.time);
  const solvedAll = sorted.map((k) => solveCameraCalibration(k.calibration, width, height));
  const quats = solvedAll.map(cameraToQuat);
  const segIdx = findBracketIndex(sorted, time);
  const segA = sorted[segIdx];

  const qInterp = evaluateQuatTrack(times, quats, time, easing);
  const m = new THREE.Matrix4().makeRotationFromQuaternion(qInterp);
  const e = m.elements;
  const xCam: [number, number, number] = [e[0], e[4], e[8]];
  const yCam: [number, number, number] = [e[1], e[5], e[9]];
  const zCam: [number, number, number] = [e[2], e[6], e[10]];

  const focal35mm = evaluateScalarTrack(times, solvedAll.map((c) => c.focal35mm), time, easing);
  const focalPx = focal35mmToPx(focal35mm, width, height);
  const vFovDeg = (2 * Math.atan(height / (2 * focalPx)) * 180) / Math.PI;
  const cameraHeight = evaluateScalarTrack(times, solvedAll.map((c) => c.cameraHeight), time, easing);
  const groundSlopeDeg = evaluateScalarTrack(
    times,
    sorted.map((k) => k.calibration.groundSlopeDeg ?? 0),
    time,
    easing
  );
  const groundSlopeAzimuthDeg = evaluateAngleTrack(
    times,
    sorted.map((k) => k.calibration.groundSlopeAzimuthDeg ?? 0),
    time,
    easing
  );
  const groundNormal = computeSlopeGroundNormal(groundSlopeDeg, groundSlopeAzimuthDeg);
  const groundOrigin: [number, number, number] = [
    evaluateScalarTrack(times, solvedAll.map((c) => c.groundOrigin[0]), time, easing),
    evaluateScalarTrack(times, solvedAll.map((c) => c.groundOrigin[1]), time, easing),
    evaluateScalarTrack(times, solvedAll.map((c) => c.groundOrigin[2]), time, easing),
  ];

  const fwdWorldY = Math.max(-1, Math.min(1, -yCam[2]));
  const pitchDeg = (Math.asin(fwdWorldY) * 180) / Math.PI;
  const rollDeg = (Math.atan2(-yCam[0], yCam[1]) * 180) / Math.PI;

  let horizonLine: [Point2D, Point2D] | null = null;
  if (Math.abs(yCam[1]) > 1e-4) {
    const pxL = -width / 2;
    const pxR = width / 2;
    const pyL = (yCam[2] * focalPx - yCam[0] * pxL) / yCam[1];
    const pyR = (yCam[2] * focalPx - yCam[0] * pxR) / yCam[1];
    horizonLine = [
      centeredPxToNorm({ x: pxL, y: pyL }, width, height),
      centeredPxToNorm({ x: pxR, y: pyR }, width, height),
    ];
  }

  const interpCal: CalibrationState = {
    ...segA.calibration,
    xLines: [
      evaluateLineTrack(times, sorted.map((k) => k.calibration.xLines[0]), time, easing),
      evaluateLineTrack(times, sorted.map((k) => k.calibration.xLines[1]), time, easing),
    ],
    zLines: [
      evaluateLineTrack(times, sorted.map((k) => k.calibration.zLines[0]), time, easing),
      evaluateLineTrack(times, sorted.map((k) => k.calibration.zLines[1]), time, easing),
    ],
    rollLine: evaluateLineTrack(times, sorted.map((k) => k.calibration.rollLine), time, easing),
    freeHorizonLine: evaluateLineTrack(
      times,
      sorted.map((k) => k.calibration.freeHorizonLine ?? { a: { x: 0.15, y: 0.5 }, b: { x: 0.85, y: 0.5 } }),
      time,
      easing
    ),
    manualRollDeg: evaluateScalarTrack(times, sorted.map((k) => k.calibration.manualRollDeg), time, easing),
    focalLength35mm: focal35mm,
    groundSlopeDeg,
    groundSlopeAzimuthDeg,
    verticalRuler: evaluateLineTrack(times, sorted.map((k) => k.calibration.verticalRuler), time, easing),
    groundRuler: evaluateLineTrack(times, sorted.map((k) => k.calibration.groundRuler), time, easing),
    manualCameraHeight: cameraHeight,
  };

  // Multi-keyframe smooth interpolation for matching occlusion polygons (preserving live global list!)
  const occlusionPolygons = evaluateOcclusion(time);

  // Crop is always global & fixed across the entire timeline (applied uniformly at the end)
  const interpCrop = fallbackCrop;

  const vpZFrames = sorted
    .map((k, idx) => ({ time: k.time, vp: solvedAll[idx].vpZ }))
    .filter((x): x is { time: number; vp: Point2D } => Boolean(x.vp));
  const vpXFrames = sorted
    .map((k, idx) => ({ time: k.time, vp: solvedAll[idx].vpX }))
    .filter((x): x is { time: number; vp: Point2D } => Boolean(x.vp));

  return {
    calibration: interpCal,
    solvedCamera: {
      valid: true,
      focalPx,
      focal35mm,
      focalSolvedAuto: solvedAll[segIdx].focalSolvedAuto,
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
      vpX:
        vpXFrames.length >= 2
          ? evaluatePointTrack(vpXFrames.map((v) => v.time), vpXFrames.map((v) => v.vp), time, easing)
          : vpXFrames[0]?.vp ?? null,
      vpZ:
        vpZFrames.length >= 2
          ? evaluatePointTrack(vpZFrames.map((v) => v.time), vpZFrames.map((v) => v.vp), time, easing)
          : vpZFrames[0]?.vp ?? null,
      refGroundStart: solvedAll[segIdx].refGroundStart,
      refGroundEnd: solvedAll[segIdx].refGroundEnd,
    },
    occlusionPolygons,
    crop: interpCrop,
  };
}

/**
 * Evaluates ALL actors' 3D transforms & post-FX master opacity via smooth multi-keyframe PCHIP Splines!
 * Pose (x, y, z, yaw, pitch, roll) and post-FX opacity are evaluated on decoupled sub-channels so
 * adding fade-in/fade-out keyframes never bends or pins 3D walking trajectories, and vice versa.
 */
export function evaluateActorsAtTime(
  time: number,
  kfs: CharacterKeyframe[],
  fallbackActors: ActorItem[],
  easing: EasingMode
): ActorItem[] {
  if (kfs.length === 0 || fallbackActors.length === 0) return fallbackActors;
  const sorted = [...kfs].sort((x, y) => x.time - y.time);

  return fallbackActors.map((actor, actorIdx) => {
    const poseFrames: { time: number; tr: CharacterTransform }[] = [];
    const opacityFrames: { time: number; opacity: number }[] = [];

    for (const kf of sorted) {
      const snap = kf.actors?.find((a) => a.id === actor.id);
      if (snap) {
        if (kf.kind !== 'opacity' && snap.hasPose !== false) {
          poseFrames.push({ time: kf.time, tr: snap.transform });
        }
        if (snap.hasOpacity !== false) {
          opacityFrames.push({
            time: kf.time,
            opacity: Math.max(0, Math.min(1, snap.transform.opacity)),
          });
        }
      } else if (actorIdx === 0 && !kf.actors) {
        // Backward compatibility with legacy single-character keyframes on primary actor (index 0)
        if (kf.kind !== 'opacity') {
          poseFrames.push({ time: kf.time, tr: kf.character });
        }
        opacityFrames.push({
          time: kf.time,
          opacity: Math.max(0, Math.min(1, kf.character.opacity)),
        });
      }
    }

    if (poseFrames.length === 0 && opacityFrames.length === 0) return actor;

    // Static / global per-actor attributes always come from live `actor`, never overwritten by keyframes:
    // heightMeters, billboardMode, flipX, showContactShadow, contactShadowOpacity, lightOffset,
    // layerAdjustments, opacityScope.
    const nextTransform: CharacterTransform = { ...actor.transform };

    if (poseFrames.length === 1 || (poseFrames.length > 1 && time <= poseFrames[0].time)) {
      const f0 = poseFrames[0].tr;
      nextTransform.x = f0.x;
      nextTransform.y = f0.y;
      nextTransform.z = f0.z;
      nextTransform.yawDeg = f0.yawDeg ?? 0;
      nextTransform.pitchDeg = f0.pitchDeg ?? 0;
      nextTransform.rollDeg = f0.rollDeg ?? 0;
    } else if (poseFrames.length > 1 && time >= poseFrames[poseFrames.length - 1].time) {
      const fl = poseFrames[poseFrames.length - 1].tr;
      nextTransform.x = fl.x;
      nextTransform.y = fl.y;
      nextTransform.z = fl.z;
      nextTransform.yawDeg = fl.yawDeg ?? 0;
      nextTransform.pitchDeg = fl.pitchDeg ?? 0;
      nextTransform.rollDeg = fl.rollDeg ?? 0;
    } else if (poseFrames.length > 1) {
      const pTimes = poseFrames.map((f) => f.time);
      nextTransform.x = evaluateScalarTrack(pTimes, poseFrames.map((f) => f.tr.x), time, easing);
      nextTransform.y = evaluateScalarTrack(pTimes, poseFrames.map((f) => f.tr.y), time, easing);
      nextTransform.z = evaluateScalarTrack(pTimes, poseFrames.map((f) => f.tr.z), time, easing);
      nextTransform.yawDeg = evaluateAngleTrack(
        pTimes,
        poseFrames.map((f) => f.tr.yawDeg ?? 0),
        time,
        easing
      );
      nextTransform.pitchDeg = evaluateScalarTrack(
        pTimes,
        poseFrames.map((f) => f.tr.pitchDeg ?? 0),
        time,
        easing
      );
      nextTransform.rollDeg = evaluateAngleTrack(
        pTimes,
        poseFrames.map((f) => f.tr.rollDeg ?? 0),
        time,
        easing
      );
    }

    if (
      opacityFrames.length === 1 ||
      (opacityFrames.length > 1 && time <= opacityFrames[0].time)
    ) {
      nextTransform.opacity = opacityFrames[0].opacity;
    } else if (
      opacityFrames.length > 1 &&
      time >= opacityFrames[opacityFrames.length - 1].time
    ) {
      nextTransform.opacity = opacityFrames[opacityFrames.length - 1].opacity;
    } else if (opacityFrames.length > 1) {
      const oTimes = opacityFrames.map((f) => f.time);
      const oVals = opacityFrames.map((f) => f.opacity);
      const rawOpacity = evaluateScalarTrack(oTimes, oVals, time, easing);
      nextTransform.opacity = Math.max(0, Math.min(1, Number(rawOpacity.toFixed(4))));
    }

    return { ...actor, transform: nextTransform };
  });
}

/**
 * Evaluates full Relighting / Color Grading / Shadow Split / Lens Flare / DoF track via PCHIP Spline!
 * Falls back cleanly to legacy characterKeyframes.relightingPatch when dedicated lightingKeyframes is empty.
 */
export function evaluateLightingAtTime(
  time: number,
  lightingKfs: LightingKeyframe[],
  legacyCharKfs: CharacterKeyframe[],
  fallbackRel: RelightingSettings,
  easing: EasingMode
): RelightingSettings {
  if (lightingKfs.length > 0) {
    const sorted = [...lightingKfs].sort((a, b) => a.time - b.time);
    if (sorted.length === 1 || time <= sorted[0].time) {
      return {
        ...fallbackRel,
        ...sorted[0].patch,
        bgBlurEnabled: fallbackRel.bgBlurEnabled,
        shadowSplitEnabled: fallbackRel.shadowSplitEnabled,
        lensFlareEnabled: fallbackRel.lensFlareEnabled,
      };
    }
    const last = sorted[sorted.length - 1];
    if (time >= last.time) {
      return {
        ...fallbackRel,
        ...last.patch,
        bgBlurEnabled: fallbackRel.bgBlurEnabled,
        shadowSplitEnabled: fallbackRel.shadowSplitEnabled,
        lensFlareEnabled: fallbackRel.lensFlareEnabled,
      };
    }

    const times = sorted.map((k) => k.time);

    return {
      ...fallbackRel,
      exposure: evaluateScalarTrack(times, sorted.map((k) => k.patch.exposure), time, easing),
      gamma: evaluateScalarTrack(times, sorted.map((k) => k.patch.gamma), time, easing),
      contrast: evaluateScalarTrack(times, sorted.map((k) => k.patch.contrast), time, easing),
      highlights: evaluateScalarTrack(times, sorted.map((k) => k.patch.highlights), time, easing),
      shadows: evaluateScalarTrack(times, sorted.map((k) => k.patch.shadows), time, easing),
      temperature: evaluateScalarTrack(times, sorted.map((k) => k.patch.temperature), time, easing),
      tint: evaluateScalarTrack(times, sorted.map((k) => k.patch.tint), time, easing),
      saturation: evaluateScalarTrack(times, sorted.map((k) => k.patch.saturation), time, easing),
      blackLiftStrength: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.blackLiftStrength),
        time,
        easing
      ),
      directionalShadeStrength: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.directionalShadeStrength),
        time,
        easing
      ),
      lightAzimuthDeg: evaluateAngleTrack(
        times,
        sorted.map((k) => k.patch.lightAzimuthDeg),
        time,
        easing
      ),
      lightElevationDeg: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.lightElevationDeg),
        time,
        easing
      ),
      castShadowOpacity: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.castShadowOpacity),
        time,
        easing
      ),
      castShadowSoftness: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.castShadowSoftness),
        time,
        easing
      ),
      bgBlurEnabled: fallbackRel.bgBlurEnabled,
      dofFNumber: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.dofFNumber ?? fallbackRel.dofFNumber),
        time,
        easing
      ),
      shadowSplitEnabled: fallbackRel.shadowSplitEnabled,
      shadowSplitA: evaluatePointTrack(times, sorted.map((k) => k.patch.shadowSplitA), time, easing),
      shadowSplitB: evaluatePointTrack(times, sorted.map((k) => k.patch.shadowSplitB), time, easing),
      shadowSplitStrength: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.shadowSplitStrength),
        time,
        easing
      ),
      lensFlareEnabled: fallbackRel.lensFlareEnabled,
      lensFlarePos: evaluatePointTrack(times, sorted.map((k) => k.patch.lensFlarePos), time, easing),
      lensFlareStrength: evaluateScalarTrack(
        times,
        sorted.map((k) => k.patch.lensFlareStrength),
        time,
        easing
      ),
    };
  }

  // Legacy fallback if project came from v1/v2 with embedded relightingPatch inside characterKeyframes
  const withPatch = [...legacyCharKfs]
    .filter((k) => Boolean(k.relightingPatch))
    .sort((a, b) => a.time - b.time);
  if (withPatch.length === 0) return fallbackRel;
  if (withPatch.length === 1 || time <= withPatch[0].time) {
    return {
      ...fallbackRel,
      ...withPatch[0].relightingPatch,
      bgBlurEnabled: fallbackRel.bgBlurEnabled,
      shadowSplitEnabled: fallbackRel.shadowSplitEnabled,
      lensFlareEnabled: fallbackRel.lensFlareEnabled,
    };
  }
  const last = withPatch[withPatch.length - 1];
  if (time >= last.time) {
    return {
      ...fallbackRel,
      ...last.relightingPatch,
      bgBlurEnabled: fallbackRel.bgBlurEnabled,
      shadowSplitEnabled: fallbackRel.shadowSplitEnabled,
      lensFlareEnabled: fallbackRel.lensFlareEnabled,
    };
  }

  const times = withPatch.map((k) => k.time);
  const segIdx = findBracketIndex(withPatch, time);
  const a = withPatch[segIdx].relightingPatch!;
  const b = withPatch[segIdx + 1].relightingPatch!;
  const h = Math.max(1e-6, times[segIdx + 1] - times[segIdx]);
  const u = applySegmentEasing((time - times[segIdx]) / h, easing);

  return {
    ...fallbackRel,
    exposure: lerp(a.exposure ?? fallbackRel.exposure, b.exposure ?? fallbackRel.exposure, u),
    lightAzimuthDeg: lerpAngleDeg(
      a.lightAzimuthDeg ?? fallbackRel.lightAzimuthDeg,
      b.lightAzimuthDeg ?? fallbackRel.lightAzimuthDeg,
      u
    ),
    lightElevationDeg: lerp(
      a.lightElevationDeg ?? fallbackRel.lightElevationDeg,
      b.lightElevationDeg ?? fallbackRel.lightElevationDeg,
      u
    ),
    castShadowOpacity: lerp(
      a.castShadowOpacity ?? fallbackRel.castShadowOpacity,
      b.castShadowOpacity ?? fallbackRel.castShadowOpacity,
      u
    ),
  };
}

/** Legacy wrapper kept for ExportModal compatibility */
export function evaluateCharacterAtTime(
  time: number,
  kfs: CharacterKeyframe[],
  fallbackChar: CharacterTransform,
  fallbackRelighting: RelightingSettings,
  easing: EasingMode,
  lightingKfs: LightingKeyframe[] = []
): { character: CharacterTransform; relighting: RelightingSettings } {
  const dummyActor: ActorItem = {
    id: 'primary',
    name: 'primary',
    visible: true,
    source: null,
    alphaBounds: null,
    transform: fallbackChar,
    lightOffset: { exposureMul: 1, tempShift: 0 },
    layerAdjustments: createDefaultLayerAdjustments(),
    opacityScope: 'all',
  };
  const evaluated = evaluateActorsAtTime(time, kfs, [dummyActor], easing)[0];
  const rel = evaluateLightingAtTime(time, lightingKfs, kfs, fallbackRelighting, easing);
  return { character: evaluated.transform, relighting: rel };
}
