import type { AlphaBounds } from '../types';

interface MeasureAttempt {
  bounds: AlphaBounds;
  found: boolean;
  /** True when all 4 corners are nearly opaque black — typical of Chromium 2D canvas dropping VP9 alpha */
  suspiciousOpaqueBlackCorners: boolean;
}

function scanRgbaBuffer(
  data: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number,
  srcW: number,
  srcH: number,
  alphaThreshold: number,
  step = 1
): MeasureAttempt {
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let found = false;

  for (let y = 0; y < h; y += step) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += step) {
      const a = data[(rowOff + x) * 4 + 3];
      if (a >= alphaThreshold) {
        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const isOpaqueBlack = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    return data[i + 3] >= 245 && data[i] <= 12 && data[i + 1] <= 12 && data[i + 2] <= 12;
  };
  const suspiciousOpaqueBlackCorners =
    w >= 4 &&
    h >= 4 &&
    isOpaqueBlack(0, 0) &&
    isOpaqueBlack(w - 1, 0) &&
    isOpaqueBlack(0, h - 1) &&
    isOpaqueBlack(w - 1, h - 1);

  if (!found || maxY <= minY || maxX <= minX) {
    return {
      bounds: { minX: 0, maxX: 1, minY: 0, maxY: 1, width: srcW, height: srcH },
      found: false,
      suspiciousOpaqueBlackCorners,
    };
  }

  return {
    bounds: {
      minX: Math.max(0, minX / w),
      maxX: Math.min(1, (maxX + step) / w),
      minY: Math.max(0, minY / h),
      maxY: Math.min(1, (maxY + step) / h),
      width: srcW,
      height: srcH,
    },
    found: true,
    suspiciousOpaqueBlackCorners,
  };
}

function measureViaCanvas2D(
  source: HTMLImageElement | HTMLVideoElement,
  srcW: number,
  srcH: number,
  alphaThreshold: number
): MeasureAttempt | null {
  const scale = Math.min(1, 512 / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return scanRgbaBuffer(data, w, h, srcW, srcH, alphaThreshold, 1);
}

/**
 * Fallback alpha measurement via WebGL texImage2D + framebuffer readPixels.
 * Chromium's WebGL texture upload reliably preserves VP9+Alpha even when detached 2D canvas
 * drawImage() drops the alpha plane or renders opaque black corners.
 */
function measureViaWebGL(
  source: HTMLImageElement | HTMLVideoElement,
  srcW: number,
  srcH: number,
  alphaThreshold: number
): MeasureAttempt | null {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const gl =
    canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false }) ||
    canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false });
  if (!gl) return null;

  const tex = gl.createTexture();
  const fb = gl.createFramebuffer();
  if (!tex || !fb) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  try {
    // UNPACK_FLIP_Y_WEBGL = false stores top DOM row (y=0) at texture row 0,
    // and readPixels reads starting from row 0 -> matches Canvas 2D top-down Y orientation 1:1.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return null;
    }

    const buf = new Uint8Array(srcW * srcH * 4);
    gl.readPixels(0, 0, srcW, srcH, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    const step = Math.max(1, Math.floor(Math.max(srcW, srcH) / 512));
    return scanRgbaBuffer(buf, srcW, srcH, srcW, srcH, alphaThreshold, step);
  } catch {
    return null;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(tex);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/**
 * Measures the tight visible (alpha >= threshold) bounding box of a character image or video frame.
 * Ensures "height = 1.68 m" refers strictly to visible feet-to-head height rather than transparent margins,
 * and ensures the character's shoes sit flush on Y = 0!
 */
export function measureAlphaBoundsFromSource(
  source: HTMLImageElement | HTMLVideoElement,
  alphaThreshold = 20
): AlphaBounds {
  const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  if (!srcW || !srcH) {
    return { minX: 0, maxX: 1, minY: 0, maxY: 1, width: 1, height: 1 };
  }

  const attempt2d = measureViaCanvas2D(source, srcW, srcH, alphaThreshold);
  if (attempt2d && attempt2d.found && !attempt2d.suspiciousOpaqueBlackCorners) {
    return attempt2d.bounds;
  }

  const attemptGl = measureViaWebGL(source, srcW, srcH, alphaThreshold);
  if (attemptGl && attemptGl.found && !attemptGl.suspiciousOpaqueBlackCorners) {
    return attemptGl.bounds;
  }

  return attempt2d?.bounds ?? { minX: 0, maxX: 1, minY: 0, maxY: 1, width: srcW, height: srcH };
}

function waitForVideoSeek(video: HTMLVideoElement, targetTime: number, timeoutMs = 900): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    const onSeeked = () => finish();
    const timer = window.setTimeout(finish, timeoutMs);
    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = targetTime;
    } catch {
      finish();
    }
  });
}

function waitForDecodedVideoFrame(video: HTMLVideoElement, timeoutMs = 800): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);

    const rvfc = (
      video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      }
    ).requestVideoFrameCallback;

    if (typeof rvfc === 'function') {
      rvfc.call(video, () => finish());
      video
        .play()
        .then(() => {
          // Will be paused by caller right after frame callback fires
        })
        .catch(() => {
          // Autoplay blocked or detached element: fall back to short RAF
          requestAnimationFrame(() => requestAnimationFrame(finish));
        });
    } else {
      video
        .play()
        .then(() => {
          requestAnimationFrame(() => requestAnimationFrame(finish));
        })
        .catch(() => {
          requestAnimationFrame(() => requestAnimationFrame(finish));
        });
    }
  });
}

/**
 * Reliable async alpha-bounds measurement for transparent WebM/MOV videos.
 * Detached <video> elements often fire `loadeddata` before Chromium finishes decoding the
 * first VP9+Alpha frame into a readable surface (returning empty alpha=0 or opaque black).
 * This forces a real frame decode (via requestVideoFrameCallback / seek) and verifies with
 * both Canvas 2D and WebGL readPixels before restoring the video to frame 0!
 */
export async function measureVideoAlphaBounds(
  video: HTMLVideoElement,
  alphaThreshold = 20
): Promise<{ bounds: AlphaBounds; detected: boolean }> {
  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  if (!srcW || !srcH) {
    return {
      bounds: { minX: 0, maxX: 1, minY: 0, maxY: 1, width: 1, height: 1 },
      detected: false,
    };
  }

  const tryNow = (): MeasureAttempt | null => {
    const a2d = measureViaCanvas2D(video, srcW, srcH, alphaThreshold);
    if (a2d && a2d.found && !a2d.suspiciousOpaqueBlackCorners) return a2d;
    const agl = measureViaWebGL(video, srcW, srcH, alphaThreshold);
    if (agl && agl.found && !agl.suspiciousOpaqueBlackCorners) return agl;
    return null;
  };

  // 1. Immediate attempt (fast path if frame 0 is already decoded)
  const immediate = tryNow();
  if (immediate) {
    return { bounds: immediate.bounds, detected: true };
  }

  // 2. Force Chromium to decode and present a real frame (handles detached <video> VP9+Alpha!)
  const wasPaused = video.paused;
  const prevTime = video.currentTime;
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;

  await waitForDecodedVideoFrame(video, 800);
  if (wasPaused) video.pause();

  const afterPlay = tryNow();
  if (afterPlay) {
    if (Math.abs(video.currentTime - prevTime) > 0.005) {
      await waitForVideoSeek(video, prevTime, 500);
    }
    return { bounds: afterPlay.bounds, detected: true };
  }

  // 3. Probe slightly into the clip (in case frame 0 is a blank fade-in or unseeked keyframe)
  const probeTimes = [Math.min(0.08, dur * 0.05), Math.min(0.4, dur * 0.2)];
  for (const pt of probeTimes) {
    await waitForVideoSeek(video, pt, 800);
    const probed = tryNow();
    if (probed) {
      await waitForVideoSeek(video, prevTime, 500);
      return { bounds: probed.bounds, detected: true };
    }
  }

  await waitForVideoSeek(video, prevTime, 500);
  return {
    bounds: measureAlphaBoundsFromSource(video, alphaThreshold),
    detected: false,
  };
}
