import type { CropAspectPreset, CropSettings } from '../types';

export const CROP_PRESETS: { id: CropAspectPreset; label: string; ratio: number | null }[] = [
  { id: 'original', label: '原始比例', ratio: null },
  { id: '16:9', label: '16:9 横屏', ratio: 16 / 9 },
  { id: '9:16', label: '9:16 竖屏', ratio: 9 / 16 },
  { id: '3:4', label: '3:4 竖版', ratio: 3 / 4 },
  { id: '4:3', label: '4:3 画幅', ratio: 4 / 3 },
  { id: '1:1', label: '1:1 方形', ratio: 1 },
  { id: '2.35:1', label: '2.35:1 电影', ratio: 2.35 },
  { id: 'free', label: '自由比例', ratio: null },
];

export function getPresetTargetAspect(
  preset: CropAspectPreset,
  srcWidth: number,
  srcHeight: number
): number | null {
  if (preset === 'free') return null;
  if (preset === 'original') return srcWidth / Math.max(1, srcHeight);
  const found = CROP_PRESETS.find((p) => p.id === preset);
  return found?.ratio ?? null;
}

/**
 * Fits a centered maximum-area crop rectangle with target aspect ratio inside [0..1]x[0..1],
 * centered near (centerX, centerY) if provided.
 */
export function fitCropToAspect(
  preset: CropAspectPreset,
  srcWidth: number,
  srcHeight: number,
  centerX = 0.5,
  centerY = 0.5,
  scaleFrac = 1.0
): CropSettings {
  const targetRatio = getPresetTargetAspect(preset, srcWidth, srcHeight);
  if (!targetRatio) {
    return {
      enabled: preset !== 'original',
      aspectPreset: preset,
      x: 0.05,
      y: 0.05,
      w: 0.9,
      h: 0.9,
      showThirdsGrid: true,
    };
  }

  const srcAspect = srcWidth / Math.max(1, srcHeight);
  // In normalized [0..1] image coordinates: (w * srcW) / (h * srcH) = targetRatio => w / h = targetRatio / srcAspect
  const normRatio = targetRatio / srcAspect;
  let w = 1;
  let h = 1;
  if (normRatio >= 1) {
    w = 1;
    h = 1 / normRatio;
  } else {
    h = 1;
    w = normRatio;
  }

  const s = Math.max(0.15, Math.min(1, scaleFrac));
  w *= s;
  h *= s;

  const x = Math.max(0, Math.min(1 - w, centerX - w / 2));
  const y = Math.max(0, Math.min(1 - h, centerY - h / 2));

  return {
    enabled: true,
    aspectPreset: preset,
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
    showThirdsGrid: true,
  };
}

export function createDefaultCrop(): CropSettings {
  return {
    enabled: false,
    aspectPreset: 'original',
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    showThirdsGrid: true,
  };
}
