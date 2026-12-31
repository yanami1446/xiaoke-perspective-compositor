import type { LayerColorAdjustments } from '../types';

export const DEFAULT_CURVE_POINTS: [number, number, number, number, number] = [
  0, 0.25, 0.5, 0.75, 1,
];

export function createDefaultLayerAdjustments(): LayerColorAdjustments {
  return {
    enabled: true,
    brightness: 0,
    contrast: 0,
    exposureEV: 0,
    offset: 0,
    levelsInBlack: 0,
    levelsGamma: 1.0,
    levelsInWhite: 255,
    levelsOutBlack: 0,
    levelsOutWhite: 255,
    highlights: 0,
    shadows: 0,
    curvePoints: [...DEFAULT_CURVE_POINTS],
    hueDeg: 0,
    saturation: 0,
    vibrance: 0,
    balanceShadows: [0, 0, 0],
    balanceMidtones: [0, 0, 0],
    balanceHighlights: [0, 0, 0],
  };
}

export function normalizeLayerAdjustments(
  raw?: Partial<LayerColorAdjustments> | null
): LayerColorAdjustments {
  const def = createDefaultLayerAdjustments();
  if (!raw) return def;
  const curve =
    Array.isArray(raw.curvePoints) && raw.curvePoints.length === 5
      ? ([
          Number(raw.curvePoints[0]) || 0,
          Number(raw.curvePoints[1]) ?? 0.25,
          Number(raw.curvePoints[2]) ?? 0.5,
          Number(raw.curvePoints[3]) ?? 0.75,
          Number(raw.curvePoints[4]) ?? 1,
        ] as [number, number, number, number, number])
      : def.curvePoints;
  const normTriplet = (v?: number[]): [number, number, number] =>
    Array.isArray(v) && v.length === 3
      ? [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0]
      : [0, 0, 0];

  return {
    ...def,
    ...raw,
    curvePoints: curve,
    balanceShadows: normTriplet(raw.balanceShadows),
    balanceMidtones: normTriplet(raw.balanceMidtones),
    balanceHighlights: normTriplet(raw.balanceHighlights),
  };
}

export function hasCustomCurve(
  curve?: [number, number, number, number, number] | null
): boolean {
  if (!curve || curve.length !== 5) return false;
  for (let i = 0; i < 5; i++) {
    if (Math.abs(curve[i] - DEFAULT_CURVE_POINTS[i]) > 0.002) return true;
  }
  return false;
}

export function hasColorBalanceAdjustment(adj: LayerColorAdjustments): boolean {
  return (
    adj.balanceShadows.some((v) => Math.abs(v) > 0.5) ||
    adj.balanceMidtones.some((v) => Math.abs(v) > 0.5) ||
    adj.balanceHighlights.some((v) => Math.abs(v) > 0.5)
  );
}

export function hasLevelsAdjustment(adj: LayerColorAdjustments): boolean {
  return (
    adj.levelsInBlack > 0.5 ||
    adj.levelsInWhite < 254.5 ||
    Math.abs(adj.levelsGamma - 1.0) > 0.008 ||
    adj.levelsOutBlack > 0.5 ||
    adj.levelsOutWhite < 254.5
  );
}

export function hasHslAdjustment(adj: LayerColorAdjustments): boolean {
  return (
    Math.abs(adj.hueDeg) > 0.5 ||
    Math.abs(adj.saturation) > 0.5 ||
    Math.abs(adj.vibrance) > 0.5
  );
}

export function hasBasicToneAdjustment(adj: LayerColorAdjustments): boolean {
  return (
    Math.abs(adj.brightness) > 0.5 ||
    Math.abs(adj.contrast) > 0.5 ||
    Math.abs(adj.exposureEV) > 0.008 ||
    Math.abs(adj.offset) > 0.002 ||
    Math.abs(adj.highlights) > 0.5 ||
    Math.abs(adj.shadows) > 0.5
  );
}

/** Returns true if adjustments are enabled AND at least one parameter deviates from neutral. */
export function isLayerAdjustmentsActive(adj?: LayerColorAdjustments | null): boolean {
  if (!adj || !adj.enabled) return false;
  return (
    hasBasicToneAdjustment(adj) ||
    hasLevelsAdjustment(adj) ||
    hasCustomCurve(adj.curvePoints) ||
    hasHslAdjustment(adj) ||
    hasColorBalanceAdjustment(adj)
  );
}

/**
 * Uniform-grid 5-knot Fritsch-Carlson Monotone Cubic Hermite (PCHIP) evaluation on [0, 1].
 * Matches the GLSL curve shader 1:1 so SVG preview & GPU pixels are identical.
 */
export function evaluateCurveScalar(
  x: number,
  curve: [number, number, number, number, number]
): number {
  const cx = Math.max(0, Math.min(1, x));
  const y = curve;
  const d0 = (y[1] - y[0]) * 4;
  const d1 = (y[2] - y[1]) * 4;
  const d2 = (y[3] - y[2]) * 4;
  const d3 = (y[4] - y[3]) * 4;

  const pchipM = (a: number, b: number) => (a * b <= 0 ? 0 : (2 * a * b) / (a + b));
  const m = [d0, pchipM(d0, d1), pchipM(d1, d2), pchipM(d2, d3), d3];

  const scaled = cx * 4;
  const idx = Math.min(3, Math.max(0, Math.floor(scaled)));
  const u = Math.max(0, Math.min(1, scaled - idx));
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  const val = h00 * y[idx] + h10 * 0.25 * m[idx] + h01 * y[idx + 1] + h11 * 0.25 * m[idx + 1];
  return Math.max(0, Math.min(1, val));
}

/**
 * Computes a normalized 64-bin luminance histogram for either the Background layer or a Character layer
 * (ignoring transparent pixels for characters) to power the Photoshop-style Levels & Curves UI.
 */
export function computeLayerLuminanceHistogram(
  element: HTMLImageElement | HTMLVideoElement | null,
  ignoreTransparent: boolean
): number[] | null {
  if (!element) return null;
  const srcW =
    element instanceof HTMLVideoElement ? element.videoWidth : element.naturalWidth;
  const srcH =
    element instanceof HTMLVideoElement ? element.videoHeight : element.naturalHeight;
  if (!srcW || !srcH) return null;

  const maxDim = 160;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(12, Math.round(srcW * scale));
  const h = Math.max(12, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(element, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  const BINS = 64;
  const counts = new Float32Array(BINS);
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (ignoreTransparent && data[i + 3] < 48) continue;
    const luma = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    const b = Math.min(BINS - 1, Math.max(0, Math.floor(luma * BINS)));
    counts[b]++;
    total++;
  }
  if (total < 8) return null;

  // Use 98th percentile peak scaling so a single pure-black/white spike doesn't crush the rest of the histogram
  const sorted = Array.from(counts).sort((a, b) => a - b);
  const peak = Math.max(1, sorted[Math.floor(BINS * 0.94)], sorted[BINS - 1] * 0.6);
  return Array.from(counts, (v) => Math.min(1, v / peak));
}
