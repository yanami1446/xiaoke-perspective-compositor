import type {
  ActorItem,
  CalibrationState,
  LightingKeyframe,
  Point2D,
  RelightingSettings,
  SceneSolveState,
  TimelineState,
  WorldAlignSettings,
} from '../types';
import { evaluateActorsAtTime, extractLightingKeyframePatch } from './keyframes';
import { getGroundElevationAt, worldToScreen } from './perspective';
import { createDefaultWorldAlign, evaluateSceneCameraAtTime } from './sceneCamera';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((c) => c.toString(16).padStart(2, '0'))
      .join('')
  );
}

interface PixelSample {
  r: number;
  g: number;
  b: number;
  luma: number;
  sat: number;
}

function softTintHex(list: PixelSample[], tintAmount = 0.55, fallback = '#eef5fc'): string {
  if (list.length === 0) return fallback;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const s of list) {
    r += s.r;
    g += s.g;
    b += s.b;
  }
  r /= list.length;
  g /= list.length;
  b /= list.length;
  const maxC = Math.max(r, g, b, 1);
  const nr = (r / maxC) * 255;
  const ng = (g / maxC) * 255;
  const nb = (b / maxC) * 255;
  // Blend chromaticity gently toward pure white so colored objects (trees/signs) never cause neon casts!
  const t = clamp(tintAmount, 0, 1);
  return rgbToHex(255 * (1 - t) + nr * t, 255 * (1 - t) + ng * t, 255 * (1 - t) + nb * t);
}

function meanLuma(list: PixelSample[]): number {
  if (list.length === 0) return 128;
  let sum = 0;
  for (const s of list) sum += s.luma;
  return sum / list.length;
}

function meanSat(list: PixelSample[]): number {
  if (list.length === 0) return 0.25;
  let sum = 0;
  for (const s of list) sum += s.sat;
  return sum / list.length;
}

function sampleCharStats(charElement?: HTMLImageElement | HTMLVideoElement | null): {
  p08: number;
  p50: number;
  p92: number;
  meanR: number;
  meanG: number;
  meanB: number;
  lumas: number[];
} | null {
  if (!charElement) return null;
  const cw = charElement instanceof HTMLVideoElement ? charElement.videoWidth : charElement.naturalWidth;
  const ch = charElement instanceof HTMLVideoElement ? charElement.videoHeight : charElement.naturalHeight;
  if (!cw || !ch) return null;

  const scale = Math.min(1, 128 / Math.max(cw, ch));
  const w = Math.max(12, Math.round(cw * scale));
  const h = Math.max(12, Math.round(ch * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(charElement, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  const lumas: number[] = [];
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 140) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    lumas.push(l);
    sr += r;
    sg += g;
    sb += b;
  }
  if (lumas.length < 16) return null;
  const sorted = [...lumas].sort((a, b) => a - b);
  return {
    p08: sorted[Math.floor(sorted.length * 0.08)],
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p92: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.92))],
    meanR: sr / lumas.length / 255,
    meanG: sg / lumas.length / 255,
    meanB: sb / lumas.length / 255,
    lumas,
  };
}

export interface DualHistogramData {
  bgBins: number[];
  charBins: number[];
  bgMean: number;
  charMean: number;
  bgBlackFloor: number;
  charBlackFloor: number;
}

/**
 * Computes live 48-bin Luminance Histograms comparing Real Scene (around actor) vs Current Relit Character!
 * Lets the user visually align black point, midtone, and highlight roll-off just like Lightroom/DaVinci!
 */
export function computeDualHistograms(
  bgElement: HTMLImageElement | HTMLVideoElement | null,
  charElement: HTMLImageElement | HTMLVideoElement | null,
  footNorm: Point2D,
  headNorm: Point2D,
  rel: RelightingSettings
): DualHistogramData | null {
  if (!bgElement) return null;
  const srcW = bgElement instanceof HTMLVideoElement ? bgElement.videoWidth : bgElement.naturalWidth;
  const srcH = bgElement instanceof HTMLVideoElement ? bgElement.videoHeight : bgElement.naturalHeight;
  if (!srcW || !srcH) return null;

  const BINS = 48;
  const bgCounts = new Float32Array(BINS);
  const charCounts = new Float32Array(BINS);

  const scale = Math.min(1, 180 / Math.max(srcW, srcH));
  const w = Math.max(16, Math.round(srcW * scale));
  const h = Math.max(16, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bgElement, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  const minY = clamp(Math.min(headNorm.y, footNorm.y) - 0.12, 0, 1);
  const maxY = clamp(Math.max(headNorm.y, footNorm.y) + 0.1, 0, 1);
  const spanH = Math.max(0.16, maxY - minY);
  const cx = (headNorm.x + footNorm.x) * 0.5;
  const x0 = Math.max(0, Math.floor((cx - spanH * 0.7) * w));
  const x1 = Math.min(w - 1, Math.ceil((cx + spanH * 0.7) * w));
  const y0 = Math.max(0, Math.floor(minY * h));
  const y1 = Math.min(h - 1, Math.ceil(maxY * h));

  const bgLumas: number[] = [];
  let bgSum = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * w + x) * 4;
      const l = (0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2]) / 255;
      bgLumas.push(l);
      bgSum += l;
      const b = Math.min(BINS - 1, Math.max(0, Math.floor(l * BINS)));
      bgCounts[b]++;
    }
  }
  if (bgLumas.length < 8) return null;
  bgLumas.sort((a, b) => a - b);
  const bgBlackFloor = bgLumas[Math.floor(bgLumas.length * 0.05)];
  const bgMean = bgSum / bgLumas.length;

  // Estimate current relit character luminance distribution matching shader tone curve
  const charStats = sampleCharStats(charElement);
  let charMean = bgMean;
  let charBlackFloor = bgBlackFloor;
  if (charStats) {
    let cSum = 0;
    const adjLumas: number[] = [];
    const blHex = rel.blackLiftColor.replace('#', '');
    const blLuma =
      blHex.length === 6
        ? (0.2126 * parseInt(blHex.slice(0, 2), 16) +
            0.7152 * parseInt(blHex.slice(2, 4), 16) +
            0.0722 * parseInt(blHex.slice(4, 6), 16)) /
          255
        : 0.12;
    const liftFloor = rel.enabled ? blLuma * rel.blackLiftStrength : 0;

    for (const rawL of charStats.lumas) {
      let v = rawL;
      if (rel.enabled) {
        v = v * rel.exposure;
        v = Math.pow(Math.max(0.0001, v), 1 / Math.max(0.4, rel.gamma));
        v = Math.max(0, (v - 0.5) * rel.contrast + 0.5);
        // Approximate Highlights & Shadows curve
        const hiW = Math.pow(clamp((v - 0.45) / 0.55, 0, 1), 1.5);
        const shW = Math.pow(clamp((0.55 - v) / 0.55, 0, 1), 1.5);
        v += rel.highlights * 0.28 * hiW + rel.shadows * 0.28 * shW;
        // Filmic highlight ceiling
        const ceil = clamp(rel.highlightCeiling, 0.68, 1.0);
        const knee = ceil * 0.8;
        if (v > knee) {
          const over = v - knee;
          const span = Math.max(0.05, ceil - knee);
          v = knee + (over * span) / (over + span);
        }
        v = clamp(liftFloor + v * (1 - liftFloor), 0, 1);
      }
      adjLumas.push(v);
      cSum += v;
      const b = Math.min(BINS - 1, Math.max(0, Math.floor(v * BINS)));
      charCounts[b]++;
    }
    adjLumas.sort((a, b) => a - b);
    charMean = cSum / adjLumas.length;
    charBlackFloor = adjLumas[Math.floor(adjLumas.length * 0.05)];
  }

  const maxBg = Math.max(1, ...bgCounts);
  const maxChar = Math.max(1, ...charCounts);
  return {
    bgBins: Array.from(bgCounts, (v) => v / maxBg),
    charBins: Array.from(charCounts, (v) => v / maxChar),
    bgMean,
    charMean,
    bgBlackFloor,
    charBlackFloor,
  };
}

/**
 * v3.2 Physically Grounded Environment Lighting Analyzer:
 *  1. Global Upper-Hemisphere Sky/Highlight + Multi-Scale Gradient for rock-steady key-light direction
 *     (no longer hijacked by a single tree/wall behind the character, supports backlight detection!).
 *  2. Neutral Low-Saturation Gray/White Reflector White Balance (AWB) to prevent green foliage or
 *     colored walls from introducing fake green/magenta/blue color casts!
 *  3. Illumination-Based Exposure & White-Point Highlight Ceiling (separates scene lighting from dark
 *     background albedo so bright anime skin/clothes never turn muddy or gray in daylight!).
 */
export function sampleEnvironmentLighting(
  bgElement: HTMLImageElement | HTMLVideoElement,
  footNorm: Point2D,
  headNorm: Point2D,
  charElement?: HTMLImageElement | HTMLVideoElement | null
): Partial<RelightingSettings> | null {
  const srcW = bgElement instanceof HTMLVideoElement ? bgElement.videoWidth : bgElement.naturalWidth;
  const srcH = bgElement instanceof HTMLVideoElement ? bgElement.videoHeight : bgElement.naturalHeight;
  if (!srcW || !srcH) return null;

  const maxDim = 256;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(16, Math.round(srcW * scale));
  const h = Math.max(16, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(bgElement, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h).data;

  const minY = clamp(Math.min(headNorm.y, footNorm.y) - 0.14, 0, 1);
  const maxY = clamp(Math.max(headNorm.y, footNorm.y) + 0.1, 0, 1);
  const spanH = Math.max(0.22, maxY - minY);
  const centerX = clamp((headNorm.x + footNorm.x) * 0.5, 0.05, 0.95);
  const centerY = clamp((headNorm.y + footNorm.y) * 0.5, 0.05, 0.95);
  const minX = clamp(centerX - spanH * 0.85, 0, 1);
  const maxX = clamp(centerX + spanH * 0.85, 0, 1);

  const x0 = Math.max(0, Math.floor(minX * w));
  const x1 = Math.min(w - 1, Math.ceil(maxX * w));
  const y0 = Math.max(0, Math.floor(minY * h));
  const y1 = Math.min(h - 1, Math.ceil(maxY * h));
  const topYEnd = Math.min(y1, Math.floor((minY + spanH * 0.36) * h));
  const floorYStart = Math.max(y0, Math.floor((footNorm.y - 0.06) * h));

  const allLocal: PixelSample[] = [];
  const groundedLocal: PixelSample[] = [];
  const skySamples: PixelSample[] = [];
  const floorSamples: PixelSample[] = [];

  // Global scene stats (light direction + global white point + global AWB neutral pool)
  const globalAllLumas: number[] = [];
  const globalGroundedLumas: number[] = [];
  const globalSkySamples: PixelSample[] = [];

  // Neutral-pixel AWB accumulators (weighted heavily toward low-saturation gray/white reflectors!)
  let awbStrictR = 0;
  let awbStrictG = 0;
  let awbStrictB = 0;
  let awbStrictW = 0;

  let awbSoftR = 0;
  let awbSoftG = 0;
  let awbSoftB = 0;
  let awbSoftW = 0;

  let whiteRefR = 0;
  let whiteRefG = 0;
  let whiteRefB = 0;
  let whiteRefW = 0;

  // Global upper-hemisphere highlight & sky light-direction accumulators
  let hiSumX = 0;
  let hiSumY = 0;
  let hiWeight = 0;

  let upperLumaLeft = 0;
  let upperCntLeft = 0;
  let upperLumaRight = 0;
  let upperCntRight = 0;
  let upperBrightCount = 0;
  let upperTotalCount = 0;
  let upperCenterBrightCount = 0;
  let upperCenterTotalCount = 0;

  // Local upper-half directional balance (avoids bright road under feet dragging elevation down!)
  let localUpperLeftSum = 0;
  let localUpperLeftCnt = 0;
  let localUpperRightSum = 0;
  let localUpperRightCnt = 0;

  // Lens flare hotspot accumulator
  let brightSumX = 0;
  let brightSumY = 0;
  let brightWeight = 0;

  const upperCutY = Math.floor(h * 0.62);
  const localMidY = Math.floor(centerY * h);

  for (let y = 0; y < h; y++) {
    const ny = y / h;
    for (let x = 0; x < w; x++) {
      const nx = x / w;
      const idx = (y * w + x) * 4;
      const r = imgData[idx];
      const g = imgData[idx + 1];
      const b = imgData[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 4 ? (maxC - minC) / maxC : 0;

      globalAllLumas.push(luma);
      const isGlobalSky = ny < 0.45 && (luma > 236 || (b > r + 24 && luma > 160));
      if (!isGlobalSky) {
        globalGroundedLumas.push(luma);
      } else {
        globalSkySamples.push({ r, g, b, luma, sat });
      }

      // Upper hemisphere global light source & sky gradient analysis
      if (y < upperCutY) {
        upperTotalCount++;
        if (luma > 218) upperBrightCount++;
        if (nx > 0.25 && nx < 0.75) {
          upperCenterTotalCount++;
          if (luma > 222) upperCenterBrightCount++;
        }

        const lNorm = luma / 255;
        if (lNorm > 0.56) {
          // Strong nonlinear weight on genuine sky/sun/window highlights
          const hw = Math.pow(lNorm - 0.56, 2.2) * (1.0 - sat * 0.45);
          hiSumX += (nx - 0.5) * 2.0 * hw; // -1 (left) .. +1 (right)
          hiSumY += ny * hw;
          hiWeight += hw;
        }
        if (nx < 0.46) {
          upperLumaLeft += luma;
          upperCntLeft++;
        } else if (nx > 0.54) {
          upperLumaRight += luma;
          upperCntRight++;
        }
      }

      if (ny < 0.65 && luma > 218) {
        const wt = (luma - 212) * (luma - 212);
        brightSumX += nx * wt;
        brightSumY += ny * wt;
        brightWeight += wt;
      }

      // Local character neighborhood
      const inLocal = x >= x0 && x <= x1 && y >= y0 && y <= y1;
      if (inLocal) {
        const s: PixelSample = { r, g, b, luma, sat };
        allLocal.push(s);

        const isSkyPixel = y <= topYEnd && (luma > 236 || (b > r + 24 && luma > 165));
        if (!isSkyPixel) groundedLocal.push(s);
        if (y <= topYEnd) skySamples.push(s);
        if (y >= floorYStart) floorSamples.push(s);

        // Only sample upper half of character region for local left/right light gradient
        if (y <= localMidY) {
          if (nx < centerX - 0.02) {
            localUpperLeftSum += luma;
            localUpperLeftCnt++;
          } else if (nx > centerX + 0.02) {
            localUpperRightSum += luma;
            localUpperRightCnt++;
          }
        }
      }

      // Neutral-reflector AWB sampling (50% global scene + boosted weight near character)
      // Strictly excludes shadows (< 42) and clipped highlights (> 240)
      if (luma >= 42 && luma <= 240) {
        const spatialW = inLocal ? 2.4 : 1.0;
        if (sat < 0.22) {
          const neutralW = spatialW * Math.pow(1 - sat / 0.22, 1.5);
          awbStrictR += r * neutralW;
          awbStrictG += g * neutralW;
          awbStrictB += b * neutralW;
          awbStrictW += neutralW;
        }
        if (sat < 0.38) {
          const softW = spatialW * Math.pow(1 - sat / 0.38, 2.6);
          awbSoftR += r * softW;
          awbSoftG += g * softW;
          awbSoftB += b * softW;
          awbSoftW += softW;
        }
        if (luma >= 182 && luma <= 246 && sat < 0.26) {
          const wRefW = spatialW * (1 - sat / 0.26);
          whiteRefR += r * wRefW;
          whiteRefG += g * wRefW;
          whiteRefB += b * wRefW;
          whiteRefW += wRefW;
        }
      }
    }
  }

  if (allLocal.length < 12) return null;
  const evalPool = groundedLocal.length >= 24 ? groundedLocal : allLocal;
  evalPool.sort((a, b) => a.luma - b.luma);
  allLocal.sort((a, b) => a.luma - b.luma);
  globalAllLumas.sort((a, b) => a - b);
  globalGroundedLumas.sort((a, b) => a - b);

  const pickPct = (arr: number[], pct: number) =>
    arr.length > 0 ? arr[Math.min(arr.length - 1, Math.floor(arr.length * pct))] / 255 : 0.5;

  const p05Luma = evalPool[Math.floor(evalPool.length * 0.05)].luma / 255;
  const p50Luma = evalPool[Math.floor(evalPool.length * 0.5)].luma / 255;
  const p80Luma = evalPool[Math.min(evalPool.length - 1, Math.floor(evalPool.length * 0.8))].luma / 255;
  const localAllP95 =
    allLocal[Math.min(allLocal.length - 1, Math.floor(allLocal.length * 0.95))].luma / 255;
  const globalP85 = pickPct(globalGroundedLumas.length >= 32 ? globalGroundedLumas : globalAllLumas, 0.85);
  const globalAllP95 = pickPct(globalAllLumas, 0.95);
  const sceneWhitePoint = Math.max(localAllP95, globalAllP95);

  const dynamicSpan = Math.max(0.16, Math.max(p80Luma, localAllP95) - p05Luma);
  const isHighContrastSun = dynamicSpan > 0.54 && sceneWhitePoint > 0.78 && p80Luma > 0.52;
  const isDim = p50Luma < 0.3 && p80Luma < 0.48;

  // 1. Real Camera Black Floor RGB (subtle, never turns sunny outdoor shadows into gray fog!)
  const pLowStart = Math.floor(evalPool.length * 0.02);
  const pLowEnd = Math.max(pLowStart + 1, Math.floor(evalPool.length * 0.08));
  let blR = 0;
  let blG = 0;
  let blB = 0;
  for (let i = pLowStart; i < pLowEnd; i++) {
    blR += evalPool[i].r;
    blG += evalPool[i].g;
    blB += evalPool[i].b;
  }
  const lowCnt = pLowEnd - pLowStart;
  blR /= lowCnt;
  blG /= lowCnt;
  blB /= lowCnt;
  const blackLiftColor = rgbToHex(blR, blG, blB);
  const blackLiftStrength = Number(
    clamp(
      isHighContrastSun
        ? p05Luma * 0.7 + 0.05
        : isDim
        ? p05Luma * 1.0 + 0.16
        : p05Luma * 0.9 + 0.08,
      0.07,
      isHighContrastSun ? 0.18 : 0.34
    ).toFixed(2)
  );

  // 2. Illumination-Based Exposure & Clean Highlight Roll-Off (separates lighting from background albedo!)
  const midSlice = evalPool.slice(
    Math.floor(evalPool.length * 0.2),
    Math.max(Math.floor(evalPool.length * 0.2) + 1, Math.floor(evalPool.length * 0.85))
  );
  const sceneMid = meanLuma(midSlice) / 255;
  const sceneSat = meanSat(midSlice);

  // Estimate actual incident illumination using local midtone + local lit surfaces (P80) + global lit (P85)
  const illumLevel = clamp(p50Luma * 0.42 + p80Luma * 0.38 + globalP85 * 0.2, 0.08, 0.92);
  const baseExposure = clamp(0.46 + illumLevel * 0.88, 0.52, 1.12);

  const charStats = sampleCharStats(charElement);
  let exposure = Number(baseExposure.toFixed(2));
  let highlights = 0;
  let shadows = 0;
  if (charStats) {
    // Only gently compensate unusual character asset brightness around standard anime median (0.60),
    // instead of dragging bright anime outfits down to dark foliage/road albedo!
    const assetComp = clamp(Math.pow(0.6 / clamp(charStats.p50, 0.25, 0.88), 0.32), 0.88, 1.12);
    exposure = Number(clamp(baseExposure * assetComp, 0.5, 1.16).toFixed(2));

    // Gently rein in highlights only if character's white clothes truly exceed the scene's white point
    const projectedHigh = charStats.p92 * exposure;
    if (projectedHigh > sceneWhitePoint + 0.06) {
      highlights = Number(clamp(-(projectedHigh - sceneWhitePoint) * 0.95, -0.45, 0).toFixed(2));
    }
    if (isHighContrastSun && p05Luma < 0.12) {
      shadows = Number(clamp(-(0.14 - p05Luma) * 1.1, -0.22, 0.12).toFixed(2));
    }
  }

  const contrast = Number(clamp(0.94 + dynamicSpan * 0.28, 0.94, 1.18).toFixed(2));
  const gamma = Number((isDim ? 0.95 : isHighContrastSun ? 0.98 : 1.0).toFixed(2));
  const saturation = Number(clamp(0.84 + sceneSat * 0.42, 0.86, 1.06).toFixed(2));
  // Never crush crisp highlights down to muddy 0.82 gray!
  const highlightCeiling = Number(clamp(sceneWhitePoint * 1.02, 0.9, 0.99).toFixed(2));

  // 3. Neutral-Reflector White Balance (AWB: immune to green foliage / red brick / colored signs!)
  let ilR = 128;
  let ilG = 128;
  let ilB = 128;
  if (awbStrictW > 18) {
    ilR = awbStrictR / awbStrictW;
    ilG = awbStrictG / awbStrictW;
    ilB = awbStrictB / awbStrictW;
  } else if (awbSoftW > 10) {
    ilR = awbSoftR / awbSoftW;
    ilG = awbSoftG / awbSoftW;
    ilB = awbSoftB / awbSoftW;
  } else {
    let mr = 0;
    let mg = 0;
    let mb = 0;
    for (const s of midSlice) {
      mr += s.r;
      mg += s.g;
      mb += s.b;
    }
    ilR = mr / Math.max(1, midSlice.length);
    ilG = mg / Math.max(1, midSlice.length);
    ilB = mb / Math.max(1, midSlice.length);
  }
  if (whiteRefW > 12) {
    const wr = whiteRefR / whiteRefW;
    const wg = whiteRefG / whiteRefW;
    const wb = whiteRefB / whiteRefW;
    ilR = ilR * 0.7 + wr * 0.3;
    ilG = ilG * 0.7 + wg * 0.3;
    ilB = ilB * 0.7 + wb * 0.3;
  }

  const ilLuma = Math.max(24, 0.2126 * ilR + 0.7152 * ilG + 0.0722 * ilB);
  const rawWarm = (ilR - ilB) / ilLuma;
  const rawMagenta = ((ilR + ilB) * 0.5 - ilG) / ilLuma;
  const applyDeadzone = (v: number, dz: number) =>
    Math.abs(v) <= dz ? 0 : Math.sign(v) * (Math.abs(v) - dz);

  const temperature = Number(clamp(applyDeadzone(rawWarm, 0.025) * 0.85, -0.32, 0.34).toFixed(2));
  const tint = Number(clamp(applyDeadzone(rawMagenta, 0.03) * 0.42, -0.14, 0.14).toFixed(2));

  // 4. Dual-Hemisphere Pastel Environment Colors (softly blended toward white to avoid neon casts)
  const skyPool = globalSkySamples.length >= 20 ? globalSkySamples : skySamples.length >= 8 ? skySamples : midSlice;
  const ambientColor = softTintHex(midSlice, 0.38, '#eef5fb');
  const skyColor = softTintHex(skyPool, 0.52, '#dff0ff');
  const groundBounceColor = softTintHex(floorSamples.length >= 8 ? floorSamples : midSlice, 0.42, '#cfd8e0');
  const brightTopSlice = allLocal.slice(Math.floor(allLocal.length * 0.88));
  const haloColor = softTintHex(brightTopSlice, 0.45, skyColor);
  const sunKeyColor = isHighContrastSun ? '#fff6e3' : haloColor;

  // 5. Global Upper-Hemisphere Sky/Highlight + Local-Upper Gradient for Stable Key-Light Direction!
  const hiX = hiWeight > 0.05 ? clamp(hiSumX / hiWeight, -1, 1) : 0;
  const hiY = hiWeight > 0.05 ? clamp(hiSumY / hiWeight, 0.04, 0.58) : 0.25;
  const globalLR =
    upperCntLeft > 0 && upperCntRight > 0
      ? clamp((upperLumaRight / upperCntRight - upperLumaLeft / upperCntLeft) / 95, -1, 1)
      : 0;
  const localUpperLR =
    localUpperLeftCnt > 4 && localUpperRightCnt > 4
      ? clamp(
          (localUpperRightSum / localUpperRightCnt - localUpperLeftSum / localUpperLeftCnt) / 110,
          -1,
          1
        )
      : globalLR;

  // Blend 50% global highlight centroid + 30% global upper sky gradient + 20% local upper gradient
  const dirX = clamp(hiX * 0.5 + globalLR * 0.3 + localUpperLR * 0.2, -1, 1);

  // Detect genuine backlighting (very bright upper-center sky/window while ground/character is much darker)
  const upperBrightFrac = upperTotalCount > 0 ? upperBrightCount / upperTotalCount : 0;
  const upperCenterBrightFrac =
    upperCenterTotalCount > 0 ? upperCenterBrightCount / upperCenterTotalCount : 0;
  const isBacklit =
    upperCenterBrightFrac > 0.22 &&
    upperBrightFrac > 0.14 &&
    sceneWhitePoint - p50Luma > 0.36 &&
    Math.abs(hiX) < 0.45;

  let lightAzimuthDeg: number;
  if (isBacklit) {
    // 3/4 Backlight rim on the brighter side (115°..155° or -115°..-155°)
    const side = dirX >= 0 ? 1 : -1;
    lightAzimuthDeg = Math.round(side * clamp(148 - Math.abs(dirX) * 55, 108, 162));
  } else {
    // Smooth continuous mapping with ZERO discontinuity around 0°!
    lightAzimuthDeg = Math.round(clamp(Math.tanh(dirX * 1.35) * 78, -76, 76));
  }

  // Elevation driven by actual upper-hemisphere light height (NEVER dragged to 10° by bright road!)
  let lightElevationDeg: number;
  if (hiWeight > 0.25 && isHighContrastSun) {
    // Higher bright source in frame (small hiY) -> higher sun elevation
    const elevFromHi = 64 - clamp((hiY - 0.06) / 0.48, 0, 1) * 38;
    lightElevationDeg = Math.round(clamp(elevFromHi, 24, 68));
  } else {
    lightElevationDeg = Math.round(clamp(46 - (hiY - 0.22) * 35, 32, 62));
  }

  const dirContrast = Math.min(1, Math.abs(dirX) * 0.85 + (isBacklit ? 0.35 : 0));
  const directionalShadeStrength = Number(
    clamp(0.28 + dirContrast * 0.24 + (isHighContrastSun ? 0.12 : 0), 0.28, 0.62).toFixed(2)
  );

  // 6. Ground Cast Shadow Color
  let shR = blR * 0.48;
  let shG = blG * 0.52;
  let shB = blB * 0.62;
  if (floorSamples.length >= 6) {
    floorSamples.sort((a, b) => a.luma - b.luma);
    const fEnd = Math.max(1, Math.floor(floorSamples.length * 0.22));
    let fr = 0;
    let fg = 0;
    let fb = 0;
    for (let i = 0; i < fEnd; i++) {
      fr += floorSamples[i].r;
      fg += floorSamples[i].g;
      fb += floorSamples[i].b;
    }
    fr /= fEnd;
    fg /= fEnd;
    fb /= fEnd;
    const fMax = Math.max(fr, fg, fb, 1);
    const targetDark = 42;
    shR = (fr / fMax) * targetDark;
    shG = (fg / fMax) * targetDark;
    shB = (fb / fMax) * (targetDark * 1.16);
  }
  const castShadowColor = rgbToHex(shR, shG, shB);
  const shadowTintColor = rgbToHex(
    Math.min(255, shR * 1.9 + 24),
    Math.min(255, shG * 2.1 + 34),
    Math.min(255, shB * 2.5 + 52)
  );

  const lightWrapThreshold = Number(
    clamp(
      isHighContrastSun ? Math.max(0.62, p80Luma - 0.04) : Math.max(0.5, sceneMid + 0.16),
      0.46,
      0.78
    ).toFixed(2)
  );
  const grainStrength = Number((isDim ? 0.036 : isHighContrastSun ? 0.014 : 0.02).toFixed(3));
  const lensFlarePos: Point2D =
    brightWeight > 10
      ? {
          x: Number(clamp(brightSumX / brightWeight, 0.06, 0.94).toFixed(3)),
          y: Number(clamp(brightSumY / brightWeight, 0.06, 0.65).toFixed(3)),
        }
      : { x: lightAzimuthDeg >= 0 ? 0.82 : 0.18, y: 0.16 };

  return {
    enabled: true,
    exposure,
    gamma,
    contrast,
    highlights,
    shadows,
    temperature,
    tint,
    saturation,
    highlightCeiling,
    ambientColor,
    skyColor,
    groundBounceColor,
    haloColor,
    sunKeyColor,
    ambientStrength: isHighContrastSun ? 0.16 : 0.22,
    groundBounceStrength: 0.22,
    blackLiftColor,
    blackLiftStrength,
    castShadowColor,
    shadowTintColor,
    directionalShadeStrength,
    sssWarmth: isHighContrastSun ? 0.42 : 0.25,
    lightAzimuthDeg,
    lightElevationDeg,
    lightWrapThreshold,
    grainStrength,
    lensFlarePos,
    innerGlowStrength: isHighContrastSun ? 0.22 : 0.26,
    outerHaloStrength: isHighContrastSun ? 0.12 : 0.16,
    lightWrapStrength: isHighContrastSun ? 0.26 : 0.22,
    castShadowOpacity: isHighContrastSun ? 0.48 : 0.34,
    castShadowSoftness: isHighContrastSun ? 0.28 : 0.56,
  };
}

function seekVideoTo(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(Math.max(0, video.duration - 0.02), targetSec));
    if (Math.abs(video.currentTime - clamped) < 0.015 && video.readyState >= 2) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      video.removeEventListener('seeked', finish);
      resolve();
    };
    video.addEventListener('seeked', finish, { once: true });
    video.currentTime = clamped;
    setTimeout(finish, 900);
  });
}

/**
 * Dynamic Video Auto-Relighting Scanner (for moving-camera / walking-into-shade videos!):
 * Steps across the video at `intervalSec`, evaluates each frame's solved camera & actor position,
 * runs v3.0 Dual-Histogram sampling, applies temporal Gaussian smoothing to eliminate flicker,
 * and outputs a clean LightingKeyframe[] track!
 */
export async function scanVideoDynamicLighting(opts: {
  bgVideo: HTMLVideoElement;
  bgWidth: number;
  bgHeight: number;
  charElement: HTMLImageElement | HTMLVideoElement | null;
  calibration: CalibrationState;
  actors: ActorItem[];
  activeActorId: string;
  baseRelighting: RelightingSettings;
  timeline: TimelineState;
  sceneSolve?: SceneSolveState | null;
  worldAlign?: WorldAlignSettings;
  intervalSec?: number;
  onProgress?: (pct: number, msg: string) => void;
}): Promise<LightingKeyframe[]> {
  const {
    bgVideo,
    bgWidth,
    bgHeight,
    charElement,
    calibration,
    actors,
    activeActorId,
    baseRelighting,
    timeline,
    sceneSolve = null,
    worldAlign = createDefaultWorldAlign(),
    intervalSec = 0.6,
    onProgress,
  } = opts;

  const prevTime = bgVideo.currentTime;
  bgVideo.pause();

  const dur = Math.max(0.5, timeline.durationSec);
  const step = Math.max(0.25, Math.min(2.0, intervalSec));
  const sampleTimes: number[] = [];
  for (let t = 0; t < dur - 0.05; t += step) {
    sampleTimes.push(Number(t.toFixed(3)));
  }
  sampleTimes.push(Number(dur.toFixed(3)));

  const rawFrames: { time: number; patch: LightingKeyframe['patch'] | null }[] = [];

  for (let i = 0; i < sampleTimes.length; i++) {
    const t = sampleTimes[i];
    onProgress?.(
      Math.round(((i + 1) / sampleTimes.length) * 100),
      `正在分析视频环境光 ${t.toFixed(1)}s / ${dur.toFixed(1)}s...`
    );
    await seekVideoTo(bgVideo, t % Math.max(0.1, bgVideo.duration || dur));

    const camEval = evaluateSceneCameraAtTime({
      time: t,
      sceneSolve,
      worldAlign,
      cameraKeyframes: timeline.cameraKeyframes,
      fallbackCalibration: calibration,
      fallbackOcclusion: [],
      width: bgWidth,
      height: bgHeight,
      easing: timeline.easing,
    });
    const evalActors = evaluateActorsAtTime(t, timeline.characterKeyframes, actors, timeline.easing);
    const active = evalActors.find((a) => a.id === activeActorId) ?? evalActors[0];
    const ch = active?.transform ?? { x: 0, y: 0, z: -4, heightMeters: 1.6 };
    const gy = getGroundElevationAt(ch.x, ch.z, camEval.solvedCamera);

    const footScreen = worldToScreen([ch.x, gy + ch.y, ch.z], bgWidth, bgHeight, camEval.solvedCamera);
    const headScreen = worldToScreen(
      [ch.x, gy + ch.y + ch.heightMeters, ch.z],
      bgWidth,
      bgHeight,
      camEval.solvedCamera
    );

    const inRect = (p: Point2D | null) =>
      Boolean(p && p.x >= -0.06 && p.x <= 1.06 && p.y >= -0.06 && p.y <= 1.06);
    if (!inRect(footScreen) && !inRect(headScreen)) {
      rawFrames.push({ time: t, patch: null });
      continue;
    }

    const sampled = sampleEnvironmentLighting(
      bgVideo,
      footScreen ?? { x: 0.5, y: 0.8 },
      headScreen ?? { x: 0.5, y: 0.35 },
      charElement
    );
    const merged: RelightingSettings = sampled ? { ...baseRelighting, ...sampled } : baseRelighting;
    rawFrames.push({ time: t, patch: extractLightingKeyframePatch(merged) });
  }

  // Restore original video timestamp cleanly
  await seekVideoTo(bgVideo, prevTime);

  // Hold nearest on-screen lighting sample for any off-screen frames (prevents lighting pops on entry/exit!)
  const fallbackPatch = extractLightingKeyframePatch(baseRelighting);
  const resolvedFrames: { time: number; patch: LightingKeyframe['patch'] }[] = rawFrames.map(
    (entry, idx) => {
      if (entry.patch) return { time: entry.time, patch: entry.patch };
      let best = fallbackPatch;
      let bestDist = Infinity;
      for (let j = 0; j < rawFrames.length; j++) {
        if (rawFrames[j].patch && Math.abs(j - idx) < bestDist) {
          bestDist = Math.abs(j - idx);
          best = rawFrames[j].patch!;
        }
      }
      return { time: entry.time, patch: best };
    }
  );

  // Temporal 3-tap Gaussian smoothing [0.25, 0.5, 0.25] to guarantee zero light flicker!
  const smoothNum = (idx: number, getter: (p: LightingKeyframe['patch']) => number): number => {
    const prev = resolvedFrames[Math.max(0, idx - 1)].patch;
    const curr = resolvedFrames[idx].patch;
    const next = resolvedFrames[Math.min(resolvedFrames.length - 1, idx + 1)].patch;
    return Number((getter(prev) * 0.25 + getter(curr) * 0.5 + getter(next) * 0.25).toFixed(3));
  };

  const smoothAngleDeg = (idx: number, getter: (p: LightingKeyframe['patch']) => number): number => {
    const aPrev = (getter(resolvedFrames[Math.max(0, idx - 1)].patch) * Math.PI) / 180;
    const aCurr = (getter(resolvedFrames[idx].patch) * Math.PI) / 180;
    const aNext = (getter(resolvedFrames[Math.min(resolvedFrames.length - 1, idx + 1)].patch) * Math.PI) / 180;
    const sx = Math.cos(aPrev) * 0.25 + Math.cos(aCurr) * 0.5 + Math.cos(aNext) * 0.25;
    const sy = Math.sin(aPrev) * 0.25 + Math.sin(aCurr) * 0.5 + Math.sin(aNext) * 0.25;
    return Math.round((Math.atan2(sy, sx) * 180) / Math.PI);
  };

  return resolvedFrames.map((f, idx) => ({
    id: `light_auto_${idx}_${Date.now()}`,
    time: f.time,
    patch: {
      ...f.patch,
      exposure: smoothNum(idx, (p) => p.exposure),
      contrast: smoothNum(idx, (p) => p.contrast),
      highlights: smoothNum(idx, (p) => p.highlights),
      shadows: smoothNum(idx, (p) => p.shadows),
      temperature: smoothNum(idx, (p) => p.temperature),
      tint: smoothNum(idx, (p) => p.tint),
      saturation: smoothNum(idx, (p) => p.saturation),
      blackLiftStrength: smoothNum(idx, (p) => p.blackLiftStrength),
      directionalShadeStrength: smoothNum(idx, (p) => p.directionalShadeStrength),
      lightAzimuthDeg: smoothAngleDeg(idx, (p) => p.lightAzimuthDeg),
      lightElevationDeg: Math.round(smoothNum(idx, (p) => p.lightElevationDeg)),
      castShadowOpacity: smoothNum(idx, (p) => p.castShadowOpacity),
      castShadowSoftness: smoothNum(idx, (p) => p.castShadowSoftness),
    },
  }));
}
