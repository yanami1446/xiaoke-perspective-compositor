import * as THREE from 'three';
import { evaluateCameraAtTime, evaluateQuatTrack, evaluateScalarTrack } from './keyframes';
import { centeredPxToNorm, computeSlopeGroundNormal, focal35mmToPx } from './perspective';
import type {
  CalibrationState,
  CameraKeyframe,
  CropSettings,
  EasingMode,
  OcclusionPolygon,
  Point2D,
  SceneSolveState,
  SolvedCamera,
  WorldAlignSettings,
} from '../types';

export function createDefaultWorldAlign(): WorldAlignSettings {
  return {
    scale: 1.0,
    offsetY: 0.0,
    pitchDeg: 0.0,
    rollDeg: 0.0,
    yawDeg: 0.0,
    lockActorOnScale: true,
  };
}

export function normalizeWorldAlign(raw?: Partial<WorldAlignSettings> | null): WorldAlignSettings {
  const def = createDefaultWorldAlign();
  if (!raw) return def;
  return {
    scale: Number.isFinite(raw.scale) ? Math.max(0.1, Math.min(20, raw.scale!)) : def.scale,
    offsetY: Number.isFinite(raw.offsetY) ? Math.max(-20, Math.min(20, raw.offsetY!)) : def.offsetY,
    pitchDeg: Number.isFinite(raw.pitchDeg) ? Math.max(-45, Math.min(45, raw.pitchDeg!)) : def.pitchDeg,
    rollDeg: Number.isFinite(raw.rollDeg) ? Math.max(-45, Math.min(45, raw.rollDeg!)) : def.rollDeg,
    yawDeg: Number.isFinite(raw.yawDeg) ? Math.max(-180, Math.min(180, raw.yawDeg!)) : def.yawDeg,
    lockActorOnScale: raw.lockActorOnScale !== false,
  };
}

/** Build the reusable Three.js rotation matrix for WorldAlignSettings (YXZ: yaw -> pitch -> roll). */
export function buildWorldAlignMatrix(align: WorldAlignSettings): THREE.Matrix4 {
  const euler = new THREE.Euler(
    THREE.MathUtils.degToRad(align.pitchDeg),
    THREE.MathUtils.degToRad(align.yawDeg),
    THREE.MathUtils.degToRad(align.rollDeg),
    'YXZ'
  );
  return new THREE.Matrix4().makeRotationFromEuler(euler);
}

// Memoize extracted arrays per SceneSolveState object identity so 60fps playback does ZERO array reallocations!
interface CachedSolveArrays {
  times: number[];
  quats: THREE.Quaternion[];
  xs: number[];
  ys: number[];
  zs: number[];
}
const solveCache = new WeakMap<SceneSolveState, CachedSolveArrays>();

function getCachedSolveArrays(solve: SceneSolveState): CachedSolveArrays {
  let hit = solveCache.get(solve);
  if (hit) return hit;
  const sorted = [...solve.keyframes].sort((a, b) => a[0] - b[0]);
  hit = {
    times: sorted.map((k) => k[0]),
    quats: sorted.map((k) => new THREE.Quaternion(k[1], k[2], k[3], k[4]).normalize()),
    xs: sorted.map((k) => k[5]),
    ys: sorted.map((k) => k[6]),
    zs: sorted.map((k) => k[7]),
  };
  solveCache.set(solve, hit);
  return hit;
}

/**
 * Single Unified Camera Evaluation Function used identically by:
 *   1. Live WebGL preview (including synchronous `requestVideoFrameCallback` frame lock!)
 *   2. Video & Premiere Pro export (`ExportModal.tsx`)
 *   3. Dynamic video relighting scanner (`envSampler.ts`)
 *
 * When `sceneSolve?.enabled` is true, COLMAP 3D scene poses + `worldAlign` take 100% ownership
 * of camera intrinsics & 6DoF extrinsics (ZERO conflict with single-frame calibration!), while
 * animated foreground `occlusionPolygons` stored in `cameraKeyframes` continue interpolating cleanly!
 */
export function evaluateSceneCameraAtTime(opts: {
  /** Media time for COLMAP 3D sceneSolve (and default time for cameraKeyframes if timelineTime is omitted) */
  time: number;
  /** Timeline time for authored cameraKeyframes & animated foreground occlusionPolygons */
  timelineTime?: number;
  sceneSolve: SceneSolveState | null | undefined;
  worldAlign: WorldAlignSettings;
  cameraKeyframes: CameraKeyframe[];
  fallbackCalibration: CalibrationState;
  fallbackOcclusion: OcclusionPolygon[];
  width: number;
  height: number;
  easing: EasingMode;
  fallbackCrop?: CropSettings;
}): {
  calibration: CalibrationState;
  solvedCamera: SolvedCamera;
  occlusionPolygons: OcclusionPolygon[];
  crop?: CropSettings;
  fromSceneSolve: boolean;
} {
  const {
    time,
    timelineTime,
    sceneSolve,
    worldAlign,
    cameraKeyframes,
    fallbackCalibration,
    fallbackOcclusion,
    width,
    height,
    easing,
    fallbackCrop,
  } = opts;

  const kfTime = timelineTime ?? time;

  // Always let `evaluateCameraAtTime` interpolate animated foreground occlusion masks cleanly
  // using timeline time (even when COLMAP 3D sceneSolve uses trimmed/retimed video media time!)
  const legacyEval = evaluateCameraAtTime(
    kfTime,
    cameraKeyframes,
    fallbackCalibration,
    fallbackOcclusion,
    width,
    height,
    easing,
    fallbackCrop
  );

  if (!sceneSolve || !sceneSolve.enabled || sceneSolve.keyframes.length < 2) {
    return {
      ...legacyEval,
      fromSceneSolve: false,
    };
  }

  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const arrays = getCachedSolveArrays(sceneSolve);

  // Smooth C1 PCHIP spline across COLMAP solved keyframes (zero overshoot, zero stutter!)
  const qRaw = evaluateQuatTrack(arrays.times, arrays.quats, time, 'spline');
  const rawX = evaluateScalarTrack(arrays.times, arrays.xs, time, 'spline');
  const rawY = evaluateScalarTrack(arrays.times, arrays.ys, time, 'spline');
  const rawZ = evaluateScalarTrack(arrays.times, arrays.zs, time, 'spline');

  // Apply real-time WorldAlign (keeps canonical ground at Y = 0!)
  const mAdj = buildWorldAlignMatrix(worldAlign);
  const mRaw = new THREE.Matrix4().makeRotationFromQuaternion(qRaw);
  const mFinal = mAdj.clone().multiply(mRaw);
  const e = mFinal.elements;
  const xCam: [number, number, number] = [e[0], e[4], e[8]];
  const yCam: [number, number, number] = [e[1], e[5], e[9]];
  const zCam: [number, number, number] = [e[2], e[6], e[10]];

  const posVec = new THREE.Vector3(rawX, rawY, rawZ).applyMatrix4(mAdj).multiplyScalar(worldAlign.scale);
  const camX = posVec.x;
  const camY = Math.max(0.08, posVec.y + worldAlign.offsetY);
  const camZ = posVec.z;
  const cameraPosition: [number, number, number] = [camX, camY, camZ];

  // Scale solved focal length cleanly to current render/export resolution via 35mm equivalent
  const focal35mm = sceneSolve.focal35mm;
  const focalPx = focal35mmToPx(focal35mm, safeW, safeH);
  const vFovDeg = (2 * Math.atan(safeH / (2 * focalPx)) * 180) / Math.PI;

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

  let vpZ: Point2D | null = null;
  if (zCam[2] > 0.08) {
    vpZ = centeredPxToNorm(
      { x: (focalPx * -zCam[0]) / zCam[2], y: (focalPx * -zCam[1]) / zCam[2] },
      safeW,
      safeH
    );
  }
  let vpX: Point2D | null = null;
  if (Math.abs(xCam[2]) > 0.08) {
    const sign = xCam[2] < 0 ? 1 : -1;
    vpX = centeredPxToNorm(
      {
        x: (focalPx * sign * xCam[0]) / (-sign * xCam[2]),
        y: (focalPx * sign * xCam[1]) / (-sign * xCam[2]),
      },
      safeW,
      safeH
    );
  }

  const groundSlopeDeg = fallbackCalibration.groundSlopeDeg ?? 0;
  const groundNormal = computeSlopeGroundNormal(
    groundSlopeDeg,
    fallbackCalibration.groundSlopeAzimuthDeg ?? 0
  );

  return {
    calibration: fallbackCalibration,
    occlusionPolygons: legacyEval.occlusionPolygons,
    crop: fallbackCrop,
    fromSceneSolve: true,
    solvedCamera: {
      valid: true,
      warning: sceneSolve.warning ?? undefined,
      focalPx,
      focal35mm,
      focalSolvedAuto: true,
      vFovDeg,
      cameraHeight: camY,
      cameraPosition,
      pitchDeg,
      rollDeg,
      xCam,
      yCam,
      zCam,
      groundNormal,
      groundOrigin: [0, 0, 0],
      groundSlopeDeg,
      horizonLine,
      vpX,
      vpZ,
      refGroundStart: null,
      refGroundEnd: null,
    },
  };
}
