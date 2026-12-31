import { centeredPxToNorm, focal35mmToPx } from './perspective';
import type { DepthMapState, LineSegment2D } from '../types';

type Vec3 = [number, number, number];

export interface DepthPerspectiveResult {
  valid: boolean;
  warning?: string;
  /** Exact horizon line for 'free-horizon' mode */
  freeHorizonLine: LineSegment2D;
  pitchDeg: number;
  rollDeg: number;
  /** Solved camera height in meters */
  cameraHeight: number;
  /** Unified depth-map near/far range in meters (aligned 1:1 with the 3D camera world!) */
  calibratedNearMeters: number;
  calibratedFarMeters: number;
  /** Inlier ratio of fitted ground plane (0..1, higher = flatter/clearer ground) */
  inlierRatio: number;
  /** Natural suggested 3D floor position (x, z) for placing the primary actor */
  suggestedActorPos: { x: number; z: number } | null;
}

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

function norm3(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]);
  if (l < 1e-10) return [0, 1, 0];
  return [a[0] / l, a[1] / l, a[2] / l];
}

/**
 * Exact 3x3 symmetric covariance smallest-eigenvector solver via Jacobi rotations.
 * Returns the exact unit least-squares plane normal for a 3D point cloud!
 */
function smallestEigenvector3x3(
  cxx: number,
  cxy: number,
  cxz: number,
  cyy: number,
  cyz: number,
  czz: number
): Vec3 {
  const A = [
    [cxx, cxy, cxz],
    [cxy, cyy, cyz],
    [cxz, cyz, czz],
  ];
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 24; iter++) {
    // Pick largest off-diagonal element
    let p = 0;
    let q = 1;
    let maxVal = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxVal) {
      p = 0;
      q = 2;
      maxVal = Math.abs(A[0][2]);
    }
    if (Math.abs(A[1][2]) > maxVal) {
      p = 1;
      q = 2;
      maxVal = Math.abs(A[1][2]);
    }
    if (maxVal < 1e-12) break;

    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;

    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = A[r][p];
        const arq = A[r][q];
        A[r][p] = A[p][r] = c * arp - s * arq;
        A[r][q] = A[q][r] = s * arp + c * arq;
      }
      const vrp = V[r][p];
      const vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }

  let minIdx = 0;
  if (A[1][1] < A[minIdx][minIdx]) minIdx = 1;
  if (A[2][2] < A[minIdx][minIdx]) minIdx = 2;
  return norm3([V[0][minIdx], V[1][minIdx], V[2][minIdx]]);
}

interface SamplePt {
  p: Vec3;
  u: number;
  v: number;
  z: number;
}

/**
 * Pure-math core (also unit-testable in Node without DOM):
 * Fits the dominant walkable ground plane from a grayscale depth buffer [0..1]
 * using deterministic 3D RANSAC + Jacobi least-squares refinement.
 */
export function solvePerspectiveFromDepthBuffer(opts: {
  depthGray: Float32Array;
  gridW: number;
  gridH: number;
  imageW: number;
  imageH: number;
  focal35mm: number;
  whiteIsNear: boolean;
  nearMeters: number;
  farMeters: number;
  isMetricDepth: boolean;
  targetCameraHeightMeters: number;
  existingSlopeDeg?: number;
  existingSlopeAzimuthDeg?: number;
}): DepthPerspectiveResult {
  const {
    depthGray,
    gridW,
    gridH,
    imageW,
    imageH,
    focal35mm,
    whiteIsNear,
    nearMeters,
    farMeters,
    isMetricDepth,
    targetCameraHeightMeters,
    existingSlopeDeg = 0,
    existingSlopeAzimuthDeg = 0,
  } = opts;

  const focalPx = focal35mmToPx(focal35mm, imageW, imageH);
  const invNear = 1 / Math.max(0.15, nearMeters);
  const invFar = 1 / Math.max(nearMeters + 0.5, farMeters);

  // 1. Reconstruct 3D camera-space point cloud from lower-half walkable candidates
  const pts: SamplePt[] = [];
  const yStart = Math.floor(gridH * 0.46);
  const yEnd = Math.min(gridH - 1, Math.ceil(gridH * 0.96));
  const xStart = Math.floor(gridW * 0.08);
  const xEnd = Math.min(gridW - 1, Math.ceil(gridW * 0.92));

  for (let gy = yStart; gy <= yEnd; gy++) {
    const v = (gy + 0.5) / gridH;
    const py = (0.5 - v) * imageH;
    for (let gx = xStart; gx <= xEnd; gx++) {
      const raw = depthGray[gy * gridW + gx];
      const nearFrac = whiteIsNear ? raw : 1 - raw;
      // Ignore infinity sky or extreme near lens edge artifacts
      if (nearFrac < 0.035 || nearFrac > 0.992) continue;

      const z = 1 / (invFar + (invNear - invFar) * nearFrac);
      if (!Number.isFinite(z) || z < 0.2 || z > 120) continue;

      const u = (gx + 0.5) / gridW;
      const px = (u - 0.5) * imageW;
      const p: Vec3 = [(px * z) / focalPx, (py * z) / focalPx, -z];
      pts.push({ p, u, v, z });
    }
  }

  if (pts.length < 30) {
    return {
      valid: false,
      warning: '深度图下方有效地面像素过少，无法自动拟合地平线（可手动拖绿色地平线微调）。',
      freeHorizonLine: { a: { x: 0.12, y: 0.5 }, b: { x: 0.88, y: 0.5 } },
      pitchDeg: 0,
      rollDeg: 0,
      cameraHeight: targetCameraHeightMeters,
      calibratedNearMeters: nearMeters,
      calibratedFarMeters: farMeters,
      inlierRatio: 0,
      suggestedActorPos: null,
    };
  }

  // 2. Deterministic LCG RANSAC (zero randomness jitter across clicks!)
  let seed = 133791;
  const randInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };

  let bestScore = -1;
  let bestNormal: Vec3 = [0, 1, 0];
  let bestD = 1.5;

  const ITERS = 260;
  for (let it = 0; it < ITERS; it++) {
    const i1 = randInt(pts.length);
    const i2 = randInt(pts.length);
    const i3 = randInt(pts.length);
    if (i1 === i2 || i2 === i3 || i1 === i3) continue;

    const a = pts[i1];
    const b = pts[i2];
    const c = pts[i3];
    // Ensure well-spaced 2D triangle for stable plane normal
    if (
      Math.hypot(a.u - b.u, a.v - b.v) < 0.08 ||
      Math.hypot(b.u - c.u, b.v - c.v) < 0.08 ||
      Math.hypot(a.u - c.u, a.v - c.v) < 0.08
    ) {
      continue;
    }

    const ab: Vec3 = [b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]];
    const ac: Vec3 = [c.p[0] - a.p[0], c.p[1] - a.p[1], c.p[2] - a.p[2]];
    const cr = cross3(ab, ac);
    if (Math.hypot(cr[0], cr[1], cr[2]) < 1e-6) continue;
    let n = norm3(cr);
    if (n[1] < 0) n = [-n[0], -n[1], -n[2]];

    // Reject vertical walls / tree trunks: walkable ground normal must point mostly upward!
    if (n[1] < 0.62) continue;

    // Camera is at origin (0,0,0) ABOVE ground -> d = -dot(n, a.p) = camera height > 0
    const d = -dot3(n, a.p);
    if (d < 0.12 || d > 25) continue;

    let score = 0;
    for (let k = 0; k < pts.length; k++) {
      const pt = pts[k];
      const dist = Math.abs(dot3(n, pt.p) + d);
      const tol = Math.max(0.05, 0.032 * pt.z);
      if (dist <= tol) {
        // Slightly favor lower-center ground pixels over side bushes
        const centerBonus = 1.0 + Math.max(0, pt.v - 0.55) * 0.7;
        score += centerBonus * (1 - (dist / tol) * 0.35);
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestNormal = n;
      bestD = d;
    }
  }

  // 3. Collect best inliers & refine exact normal with Jacobi 3x3 SVD least-squares
  const inliers: SamplePt[] = [];
  for (let k = 0; k < pts.length; k++) {
    const pt = pts[k];
    const dist = Math.abs(dot3(bestNormal, pt.p) + bestD);
    const tol = Math.max(0.055, 0.035 * pt.z);
    if (dist <= tol) inliers.push(pt);
  }

  let finalNormal = bestNormal;
  let rawCamHeight = bestD;

  if (inliers.length >= 12) {
    let mx = 0;
    let my = 0;
    let mz = 0;
    for (const s of inliers) {
      mx += s.p[0];
      my += s.p[1];
      mz += s.p[2];
    }
    mx /= inliers.length;
    my /= inliers.length;
    mz /= inliers.length;

    let cxx = 0;
    let cxy = 0;
    let cxz = 0;
    let cyy = 0;
    let cyz = 0;
    let czz = 0;
    for (const s of inliers) {
      const dx = s.p[0] - mx;
      const dy = s.p[1] - my;
      const dz = s.p[2] - mz;
      cxx += dx * dx;
      cxy += dx * dy;
      cxz += dx * dz;
      cyy += dy * dy;
      cyz += dy * dz;
      czz += dz * dz;
    }

    let refined = smallestEigenvector3x3(cxx, cxy, cxz, cyy, cyz, czz);
    if (refined[1] < 0) refined = [-refined[0], -refined[1], -refined[2]];
    const refinedH = -(refined[0] * mx + refined[1] * my + refined[2] * mz);
    if (refined[1] >= 0.6 && refinedH > 0.1) {
      finalNormal = refined;
      rawCamHeight = refinedH;
    }
  }

  // 4. Preserve user's known slope (stairs/hill) when recovering true gravity vertical yCam!
  // Fitted `finalNormal` is the walkable surface normal N_plane in camera space.
  // If user configured a non-zero slope angle, rotate N_plane back by -slope so characters stay upright!
  let gravityNormal: Vec3 = finalNormal;
  let verticalCamHeight = rawCamHeight;
  const hasKnownSlope = Math.abs(existingSlopeDeg) >= 0.5;
  if (hasKnownSlope) {
    const slopeRad = (Math.max(-40, Math.min(40, existingSlopeDeg)) * Math.PI) / 180;
    const azRad = (existingSlopeAzimuthDeg * Math.PI) / 180;
    // Construct camera-aligned basis around finalNormal to undo the slope tilt cleanly:
    // Uphill forward component is along -Z (rotated by azRad around Y); normal of uphill slope tilts toward +Z (for az=0).
    // Rotating finalNormal by +slopeRad around the slope horizontal axis recovers gravity vertical yCam!
    const ax: Vec3 = [Math.cos(azRad), 0, Math.sin(azRad)];
    const cS = Math.cos(slopeRad);
    const sS = Math.sin(slopeRad);
    const axDotN = dot3(ax, finalNormal);
    const axCrossN = cross3(ax, finalNormal);
    // Rodrigues rotation of finalNormal around axis `ax` by -slopeRad (undoes uphill tilt toward +Z):
    const rot: Vec3 = norm3([
      finalNormal[0] * cS - axCrossN[0] * sS + ax[0] * axDotN * (1 - cS),
      finalNormal[1] * cS - axCrossN[1] * sS + ax[1] * axDotN * (1 - cS),
      finalNormal[2] * cS - axCrossN[2] * sS + ax[2] * axDotN * (1 - cS),
    ]);
    if (rot[1] > 0.55) {
      gravityNormal = rot;
      // Perpendicular distance d from camera to tilted plane relates to vertical height H by d = H * dot(N_plane, yCam)
      verticalCamHeight = rawCamHeight / Math.max(0.35, dot3(finalNormal, gravityNormal));
    }
  }

  // Convert exact gravity vertical yCam into freeHorizonLine + pitch/roll
  const [nx, ny, nz] = gravityNormal;
  const pitchDeg = (Math.asin(Math.max(-1, Math.min(1, -nz))) * 180) / Math.PI;
  const rollDeg = (Math.atan2(-nx, ny) * 180) / Math.PI;

  // Horizon equation: nx * px + ny * py - nz * focalPx = 0
  const pxL = (0.12 - 0.5) * imageW;
  const pxR = (0.88 - 0.5) * imageW;
  const pyL = (nz * focalPx - nx * pxL) / Math.max(0.1, ny);
  const pyR = (nz * focalPx - nx * pxR) / Math.max(0.1, ny);
  const ptA = centeredPxToNorm({ x: pxL, y: pyL }, imageW, imageH);
  const ptB = centeredPxToNorm({ x: pxR, y: pyR }, imageW, imageH);

  // 5. Unify 3D Camera Scale & Depth-Map Meter Range!
  let cameraHeight: number;
  let calibratedNearMeters = nearMeters;
  let calibratedFarMeters = farMeters;
  let scaleFactor = 1.0;

  if (isMetricDepth) {
    // Metric depth already holds physical meters -> directly adopt fitted vertical camera height!
    cameraHeight = Number(Math.max(0.3, Math.min(8.0, verticalCamHeight)).toFixed(2));
  } else {
    // Relative depth -> scale near/far meters so depth-map floor height == targetCameraHeightMeters!
    cameraHeight = Number(Math.max(0.3, Math.min(6.0, targetCameraHeightMeters)).toFixed(2));
    scaleFactor = cameraHeight / Math.max(0.1, verticalCamHeight);
    calibratedNearMeters = Number(Math.max(0.25, Math.min(15, nearMeters * scaleFactor)).toFixed(2));
    calibratedFarMeters = Number(
      Math.max(calibratedNearMeters + 1.5, Math.min(120, farMeters * scaleFactor)).toFixed(1)
    );
  }

  // 6. Pick a clean walkable ground point near bottom-center for optional actor landing
  let suggestedActorPos: { x: number; z: number } | null = null;
  if (inliers.length > 0) {
    let bestPt = inliers[0];
    let bestDist2D = Infinity;
    for (const s of inliers) {
      const d2 = Math.hypot(s.u - 0.5, s.v - 0.78);
      if (d2 < bestDist2D) {
        bestDist2D = d2;
        bestPt = s;
      }
    }
    // Project camera-space point into gravity-vertical world coords (xCam, yCam, zCam aligned with horizon)
    const zCamBase = norm3([
      -nz * nx,
      -nz * ny,
      1 - nz * nz,
    ]);
    const xCamBase = norm3(cross3(gravityNormal, zCamBase));
    const zCamOrtho = norm3(cross3(xCamBase, gravityNormal));
    const pScaled: Vec3 = [
      bestPt.p[0] * scaleFactor,
      bestPt.p[1] * scaleFactor,
      bestPt.p[2] * scaleFactor,
    ];
    const wx = dot3(xCamBase, pScaled);
    const wz = dot3(zCamOrtho, pScaled);
    if (Number.isFinite(wx) && Number.isFinite(wz) && wz < -0.8 && wz > -35) {
      suggestedActorPos = { x: Number(wx.toFixed(2)), z: Number(wz.toFixed(2)) };
    }
  }

  const inlierRatio = inliers.length / Math.max(1, pts.length);
  const warnings: string[] = [];
  if (inlierRatio < 0.25) {
    warnings.push('地面起伏或遮挡较多，必要时可轻拖绿色地平线微调');
  }
  if (!hasKnownSlope && Math.abs(pitchDeg) > 16) {
    warnings.push(
      `拟合平面倾角较大(${pitchDeg.toFixed(0)}°)，若是楼梯或山坡请先设置「地面坡度倾角」再重算，以免人物歪站`
    );
  }
  return {
    valid: true,
    warning: warnings.length > 0 ? warnings.join('；') : undefined,
    freeHorizonLine: {
      a: { x: 0.12, y: Number(Math.max(-0.3, Math.min(1.3, ptA.y)).toFixed(4)) },
      b: { x: 0.88, y: Number(Math.max(-0.3, Math.min(1.3, ptB.y)).toFixed(4)) },
    },
    pitchDeg: Number(pitchDeg.toFixed(2)),
    rollDeg: Number(rollDeg.toFixed(2)),
    cameraHeight,
    calibratedNearMeters,
    calibratedFarMeters,
    inlierRatio,
    suggestedActorPos,
  };
}

/**
 * Browser wrapper: extracts a 120x80 luminance buffer from HTMLImageElement depth map
 * and runs exact 3D point-cloud RANSAC ground plane fitting in < 15ms!
 */
export function solvePerspectiveFromDepthImage(
  depthElement: HTMLImageElement,
  imageW: number,
  imageH: number,
  focal35mm: number,
  depthMap: DepthMapState,
  isMetricDepth: boolean,
  targetCameraHeightMeters: number,
  existingSlopeDeg = 0,
  existingSlopeAzimuthDeg = 0
): DepthPerspectiveResult {
  const gridW = 120;
  const gridH = 80;
  const c = document.createElement('canvas');
  c.width = gridW;
  c.height = gridH;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      valid: false,
      warning: '无法读取深度图像素数据',
      freeHorizonLine: { a: { x: 0.12, y: 0.5 }, b: { x: 0.88, y: 0.5 } },
      pitchDeg: 0,
      rollDeg: 0,
      cameraHeight: targetCameraHeightMeters,
      calibratedNearMeters: depthMap.nearMeters,
      calibratedFarMeters: depthMap.farMeters,
      inlierRatio: 0,
      suggestedActorPos: null,
    };
  }
  ctx.drawImage(depthElement, 0, 0, gridW, gridH);
  const rgba = ctx.getImageData(0, 0, gridW, gridH).data;
  const gray = new Float32Array(gridW * gridH);
  for (let i = 0; i < gridW * gridH; i++) {
    gray[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / (3 * 255);
  }

  return solvePerspectiveFromDepthBuffer({
    depthGray: gray,
    gridW,
    gridH,
    imageW,
    imageH,
    focal35mm,
    whiteIsNear: depthMap.whiteIsNear,
    nearMeters: depthMap.nearMeters,
    farMeters: depthMap.farMeters,
    isMetricDepth,
    targetCameraHeightMeters,
    existingSlopeDeg,
    existingSlopeAzimuthDeg,
  });
}
