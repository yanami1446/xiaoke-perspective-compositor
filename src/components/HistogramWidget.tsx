import React, { useMemo } from 'react';
import { computeDualHistograms } from '../math/envSampler';
import type { Point2D, RelightingSettings } from '../types';

interface HistogramWidgetProps {
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  charElement: HTMLImageElement | HTMLVideoElement | null;
  footNorm: Point2D;
  headNorm: Point2D;
  relighting: RelightingSettings;
  isPlaying?: boolean;
}

/**
 * Lightroom-style Live Dual Luminance Histogram:
 * - Slate filled curve: Real background luminance around the actor
 * - Bright cyan line: Current relit actor luminance distribution
 * Plus a concise plain-Chinese diagnostic hint for instant black-point & exposure matching!
 */
export function HistogramWidget({
  bgElement,
  charElement,
  footNorm,
  headNorm,
  relighting,
  isPlaying = false,
}: HistogramWidgetProps) {
  const cachedRef = React.useRef<ReturnType<typeof computeDualHistograms>>(null);
  const data = useMemo(() => {
    // Skip expensive synchronous 2D-canvas drawImage + getImageData GPU readbacks during live playback!
    if (isPlaying && cachedRef.current) return cachedRef.current;
    const next = computeDualHistograms(bgElement, charElement, footNorm, headNorm, relighting);
    if (next) cachedRef.current = next;
    return next;
  }, [
    isPlaying,
    bgElement,
    charElement,
    footNorm.x,
    footNorm.y,
    headNorm.x,
    headNorm.y,
    relighting.enabled,
    relighting.exposure,
    relighting.gamma,
    relighting.contrast,
    relighting.highlights,
    relighting.shadows,
    relighting.highlightCeiling,
    relighting.blackLiftStrength,
    relighting.blackLiftColor,
  ]);

  if (!data) return null;

  const W = 260;
  const H = 54;
  const n = data.bgBins.length;

  const toPath = (bins: number[], closeFill: boolean) => {
    const pts = bins.map((v, i) => {
      const x = (i / Math.max(1, n - 1)) * W;
      const y = H - 2 - v * (H - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    if (closeFill) {
      return `M 0,${H} L ${pts.join(' L ')} L ${W},${H} Z`;
    }
    return `M ${pts.join(' L ')}`;
  };

  // Plain-Chinese instant diagnostic comparing character vs background luminance
  let diagText = '✓ 黑位与明暗分布已较好咬合实拍';
  let diagWarn = false;
  const blackDiff = data.charBlackFloor - data.bgBlackFloor;
  const meanDiff = data.charMean - data.bgMean;
  if (blackDiff > 0.08) {
    diagText = '提示：人物暗部略发灰，可调低「黑色色阶」或提高对比度';
    diagWarn = true;
  } else if (meanDiff > 0.14) {
    diagText = '提示：人物整体偏亮，可略降「曝光」或拉低「高光」';
    diagWarn = true;
  } else if (meanDiff < -0.14) {
    diagText = '提示：人物整体偏暗，可略提「曝光」或「阴影」';
    diagWarn = true;
  }

  return (
    <div className="hist-card" title="灰色面=实拍背景明暗分布，青色线=人物当前明暗分布；两条曲线越重合，融合越自然">
      <div className="hist-head">
        <span>明暗直方图 (实拍 vs 人物)</span>
        <span className="hist-legend">
          <i className="hist-dot-bg" />实拍
          <i className="hist-dot-char" />人物
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="hist-svg" preserveAspectRatio="none">
        <line x1={W * 0.25} y1={0} x2={W * 0.25} y2={H} stroke="rgba(148,163,184,0.18)" strokeWidth={1} />
        <line x1={W * 0.5} y1={0} x2={W * 0.5} y2={H} stroke="rgba(148,163,184,0.22)" strokeWidth={1} />
        <line x1={W * 0.75} y1={0} x2={W * 0.75} y2={H} stroke="rgba(148,163,184,0.18)" strokeWidth={1} />
        <path d={toPath(data.bgBins, true)} fill="rgba(148, 163, 184, 0.34)" />
        <path d={toPath(data.charBins, false)} fill="none" stroke="#22d3ee" strokeWidth={1.8} />
      </svg>
      <div className={`hist-diag ${diagWarn ? 'warn' : 'ok'}`}>{diagText}</div>
    </div>
  );
}
