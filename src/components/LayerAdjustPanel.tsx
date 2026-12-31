import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Diamond,
  HelpCircle,
  Image as ImageIcon,
  Layers,
  RotateCcw,
  SlidersHorizontal,
  User,
  X,
} from 'lucide-react';
import {
  getActorOpacityKeyframes,
  getKeyframeSnapEps,
} from '../math/keyframes';
import {
  computeLayerLuminanceHistogram,
  createDefaultLayerAdjustments,
  DEFAULT_CURVE_POINTS,
  evaluateCurveScalar,
  hasBasicToneAdjustment,
  hasColorBalanceAdjustment,
  hasCustomCurve,
  hasHslAdjustment,
  hasLevelsAdjustment,
  isLayerAdjustmentsActive,
} from '../math/layerAdjustments';
import type {
  ActorItem,
  EasingMode,
  LayerColorAdjustments,
  OpacityApplyScope,
  TimelineState,
} from '../types';

export type LayerAdjustTarget = 'background' | string; // 'background' or actor.id

interface LayerAdjustPanelProps {
  selectedTarget: LayerAdjustTarget;
  onSelectTarget: (target: LayerAdjustTarget) => void;
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  bgLayerAdjustments: LayerColorAdjustments;
  onChangeBgLayerAdjustments: (
    updater: (prev: LayerColorAdjustments) => LayerColorAdjustments
  ) => void;
  actors: ActorItem[];
  actorElements: Record<string, HTMLImageElement | HTMLVideoElement | null>;
  timeline: TimelineState;
  currentTime: number;
  onSeek: (time: number) => void;
  onChangeActorOpacity: (actorId: string, opacity: number, scope: OpacityApplyScope) => void;
  onChangeActorOpacityScope: (actorId: string, scope: OpacityApplyScope) => void;
  onLockActorOpacityKeyframe: (actorId: string) => void;
  onRemoveActorOpacityKeyframe: (actorId: string, kfId: string) => void;
  onChangeActorLayerAdjustments: (
    actorId: string,
    updater: (prev: LayerColorAdjustments) => LayerColorAdjustments
  ) => void;
  onSyncActorAdjustmentsToAll: (sourceActorId: string) => void;
}

const EASING_LABELS: Record<EasingMode, string> = {
  spline: '样条贯穿',
  'ease-in-out': '缓入缓出',
  linear: '匀速线性',
  hold: '阶跃定格',
};

const CURVE_PRESETS: { label: string; pts: [number, number, number, number, number] }[] = [
  { label: '线性复位', pts: [0, 0.25, 0.5, 0.75, 1] },
  { label: 'S型反差', pts: [0, 0.18, 0.5, 0.82, 1] },
  { label: '胶片提黑', pts: [0.07, 0.27, 0.52, 0.78, 0.96] },
  { label: '柔压高光', pts: [0, 0.25, 0.5, 0.71, 0.91] },
  { label: '提亮中灰', pts: [0, 0.32, 0.6, 0.82, 1] },
];

const CURVE_KNOT_LABELS = ['极暗', '阴影', '中间调', '高光', '极亮'];

interface LayerSliderProps {
  label: string;
  tip: string;
  valueText: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
  trackClass?: string;
  onChange: (v: number) => void;
}

function LayerSlider({
  label,
  tip,
  valueText,
  value,
  defaultValue,
  min,
  max,
  step,
  trackClass,
  onChange,
}: LayerSliderProps) {
  return (
    <div className="field-row">
      <div className="field-label">
        <span className="pro-label-wrap" title={tip}>
          {label}
          <HelpCircle size={11} className="tip-icon" />
        </span>
        <span
          className="field-value resettable-val"
          title="双击恢复默认"
          onDoubleClick={() => onChange(defaultValue)}
        >
          {valueText}
        </span>
      </div>
      <input
        type="range"
        className={trackClass}
        min={min}
        max={max}
        step={step}
        value={value}
        title={`${tip}（双击滑块复位）`}
        onDoubleClick={() => onChange(defaultValue)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

/** Photoshop-style Interactive Levels Histogram + 3 Draggable Handles (Black / Mid Gamma / White) */
function LevelsWidget({
  bins,
  adj,
  onChange,
}: {
  bins: number[] | null;
  adj: LayerColorAdjustments;
  onChange: (updater: (prev: LayerColorAdjustments) => LayerColorAdjustments) => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);

  const inBFrac = Math.max(0, Math.min(253, adj.levelsInBlack)) / 255;
  const inWFrac = Math.max(adj.levelsInBlack + 2, Math.min(255, adj.levelsInWhite)) / 255;
  const gammaRelT = Math.max(0.04, Math.min(0.96, 0.5 - Math.log2(Math.max(0.2, adj.levelsGamma)) / 4));
  const midFrac = inBFrac + gammaRelT * (inWFrac - inBFrac);

  const startHandleDrag = (which: 'black' | 'mid' | 'white', e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const updateFromClientX = (clientX: number) => {
      const el = barRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));

      onChange((prev) => {
        if (which === 'black') {
          const nextB = Math.round(Math.min(prev.levelsInWhite - 4, Math.max(0, frac * 255)));
          return { ...prev, levelsInBlack: nextB };
        }
        if (which === 'white') {
          const nextW = Math.round(Math.max(prev.levelsInBlack + 4, Math.min(255, frac * 255)));
          return { ...prev, levelsInWhite: nextW };
        }
        const bF = prev.levelsInBlack / 255;
        const wF = Math.max(bF + 0.015, prev.levelsInWhite / 255);
        const relT = Math.max(0.04, Math.min(0.96, (frac - bF) / (wF - bF)));
        const nextGamma = Math.max(0.2, Math.min(3.5, Math.pow(2, (0.5 - relT) * 4)));
        return { ...prev, levelsGamma: Number(nextGamma.toFixed(2)) };
      });
    };

    updateFromClientX(e.clientX);
    const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const W = 256;
  const H = 56;
  const histPath = useMemo(() => {
    if (!bins || bins.length === 0) return '';
    const n = bins.length;
    const pts = bins.map((v, i) => {
      const x = (i / Math.max(1, n - 1)) * W;
      const y = H - 1 - v * (H - 5);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `M 0,${H} L ${pts.join(' L ')} L ${W},${H} Z`;
  }, [bins]);

  return (
    <div className="ps-levels-box">
      <div className="ps-hist-frame">
        <svg viewBox={`0 0 ${W} ${H}`} className="ps-hist-svg" preserveAspectRatio="none">
          <line x1={W * 0.25} y1={0} x2={W * 0.25} y2={H} stroke="rgba(148,163,184,0.16)" strokeWidth={1} />
          <line x1={W * 0.5} y1={0} x2={W * 0.5} y2={H} stroke="rgba(148,163,184,0.2)" strokeWidth={1} />
          <line x1={W * 0.75} y1={0} x2={W * 0.75} y2={H} stroke="rgba(148,163,184,0.16)" strokeWidth={1} />
          {histPath && <path d={histPath} fill="rgba(186, 230, 253, 0.52)" stroke="#38bdf8" strokeWidth={1} />}
          {/* Vertical indicator lines synced to input Black/Mid/White */}
          <line x1={inBFrac * W} y1={0} x2={inBFrac * W} y2={H} stroke="#94a3b8" strokeWidth={1} strokeDasharray="2 2" />
          <line x1={midFrac * W} y1={0} x2={midFrac * W} y2={H} stroke="#38bdf8" strokeWidth={1} strokeDasharray="2 2" />
          <line x1={inWFrac * W} y1={0} x2={inWFrac * W} y2={H} stroke="#f8fafc" strokeWidth={1} strokeDasharray="2 2" />
        </svg>

        <div ref={barRef} className="ps-levels-track">
          <button
            type="button"
            className="ps-level-tri tri-black"
            style={{ left: `${inBFrac * 100}%` }}
            title={`输入黑场：${adj.levelsInBlack}（拖动压暗黑位，双击归零）`}
            onDoubleClick={() => onChange((p) => ({ ...p, levelsInBlack: 0 }))}
            onPointerDown={(e) => startHandleDrag('black', e)}
          />
          <button
            type="button"
            className="ps-level-tri tri-mid"
            style={{ left: `${midFrac * 100}%` }}
            title={`中间调灰场 Gamma：${adj.levelsGamma.toFixed(2)}（左拖提亮中灰，右拖压暗中灰，双击复位 1.00）`}
            onDoubleClick={() => onChange((p) => ({ ...p, levelsGamma: 1.0 }))}
            onPointerDown={(e) => startHandleDrag('mid', e)}
          />
          <button
            type="button"
            className="ps-level-tri tri-white"
            style={{ left: `${inWFrac * 100}%` }}
            title={`输入白场：${adj.levelsInWhite}（左拖提亮高光，双击复位 255）`}
            onDoubleClick={() => onChange((p) => ({ ...p, levelsInWhite: 255 }))}
            onPointerDown={(e) => startHandleDrag('white', e)}
          />
        </div>
      </div>

      <div className="ps-levels-nums">
        <label className="ps-mini-field">
          <span>黑场</span>
          <input
            type="number"
            min={0}
            max={251}
            step={1}
            value={adj.levelsInBlack}
            onChange={(e) => {
              const v = Math.max(0, Math.min(adj.levelsInWhite - 4, Math.round(Number(e.target.value) || 0)));
              onChange((p) => ({ ...p, levelsInBlack: v }));
            }}
          />
        </label>
        <label className="ps-mini-field">
          <span>灰场</span>
          <input
            type="number"
            min={0.2}
            max={3.5}
            step={0.05}
            value={adj.levelsGamma}
            onChange={(e) => {
              const v = Math.max(0.2, Math.min(3.5, Number(e.target.value) || 1));
              onChange((p) => ({ ...p, levelsGamma: Number(v.toFixed(2)) }));
            }}
          />
        </label>
        <label className="ps-mini-field">
          <span>白场</span>
          <input
            type="number"
            min={4}
            max={255}
            step={1}
            value={adj.levelsInWhite}
            onChange={(e) => {
              const v = Math.min(255, Math.max(adj.levelsInBlack + 4, Math.round(Number(e.target.value) || 255)));
              onChange((p) => ({ ...p, levelsInWhite: v }));
            }}
          />
        </label>
      </div>

      <div className="field-row" style={{ marginTop: 2 }}>
        <div className="field-label">
          <span className="pro-label-wrap" title="限制最暗输出黑位（右拉做胶片灰黑）与最亮输出白位（左拉柔和压白）">
            输出色阶 (黑位 ↔ 白位)
            <HelpCircle size={11} className="tip-icon" />
          </span>
          <span className="field-value">
            {adj.levelsOutBlack} — {adj.levelsOutWhite}
          </span>
        </div>
        <div className="ps-out-grad" />
        <div className="dual-slider">
          <input
            type="range"
            min={0}
            max={255}
            step={1}
            value={adj.levelsOutBlack}
            title="输出黑场（双击归 0）"
            onDoubleClick={() => onChange((p) => ({ ...p, levelsOutBlack: 0 }))}
            onChange={(e) => onChange((p) => ({ ...p, levelsOutBlack: Number(e.target.value) }))}
          />
          <input
            type="range"
            min={0}
            max={255}
            step={1}
            value={adj.levelsOutWhite}
            title="输出白场（双击归 255）"
            onDoubleClick={() => onChange((p) => ({ ...p, levelsOutWhite: 255 }))}
            onChange={(e) => onChange((p) => ({ ...p, levelsOutWhite: Number(e.target.value) }))}
          />
        </div>
      </div>
    </div>
  );
}

/** Interactive 5-Point Photoshop RGB Tone Curve Editor */
function CurvesWidget({
  bins,
  curve,
  onChangeCurve,
}: {
  bins: number[] | null;
  curve: [number, number, number, number, number];
  onChangeCurve: (next: [number, number, number, number, number]) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const W = 240;
  const H = 128;

  const curvePath = useMemo(() => {
    const segs = 48;
    const pts: string[] = [];
    for (let i = 0; i <= segs; i++) {
      const x = i / segs;
      const y = evaluateCurveScalar(x, curve);
      pts.push(`${(x * W).toFixed(1)},${((1 - y) * H).toFixed(1)}`);
    }
    return `M ${pts.join(' L ')}`;
  }, [curve]);

  const histPath = useMemo(() => {
    if (!bins || bins.length === 0) return '';
    const n = bins.length;
    const pts = bins.map((v, i) => {
      const x = (i / Math.max(1, n - 1)) * W;
      const y = H - v * (H * 0.62);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `M 0,${H} L ${pts.join(' L ')} L ${W},${H} Z`;
  }, [bins]);

  const startKnotDrag = (idx: number, e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const updateFromClientY = (clientY: number) => {
      const el = svgRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const yVal = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / Math.max(1, rect.height)));
      const next: [number, number, number, number, number] = [...curve] as [
        number,
        number,
        number,
        number,
        number,
      ];
      next[idx] = Number(yVal.toFixed(3));
      onChangeCurve(next);
    };
    updateFromClientY(e.clientY);
    const onMove = (ev: PointerEvent) => updateFromClientY(ev.clientY);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div className="ps-curve-wrap">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="ps-curve-svg"
        preserveAspectRatio="none"
      >
        {[0.25, 0.5, 0.75].map((g) => (
          <g key={g}>
            <line x1={g * W} y1={0} x2={g * W} y2={H} stroke="rgba(148,163,184,0.18)" strokeWidth={1} />
            <line x1={0} y1={g * H} x2={W} y2={g * H} stroke="rgba(148,163,184,0.18)" strokeWidth={1} />
          </g>
        ))}
        {histPath && <path d={histPath} fill="rgba(148, 163, 184, 0.22)" />}
        <line x1={0} y1={H} x2={W} y2={0} stroke="rgba(148,163,184,0.42)" strokeWidth={1} strokeDasharray="3 3" />
        <path d={curvePath} fill="none" stroke="#22d3ee" strokeWidth={2.2} />
        {curve.map((y, idx) => {
          const cx = (idx / 4) * W;
          const cy = (1 - y) * H;
          return (
            <circle
              key={idx}
              cx={cx}
              cy={cy}
              r={5.5}
              fill="#0f172a"
              stroke="#38bdf8"
              strokeWidth={2}
              style={{ cursor: 'ns-resize' }}
              onDoubleClick={() => {
                const next: [number, number, number, number, number] = [...curve] as [
                  number,
                  number,
                  number,
                  number,
                  number,
                ];
                next[idx] = DEFAULT_CURVE_POINTS[idx];
                onChangeCurve(next);
              }}
              onPointerDown={(e) => startKnotDrag(idx, e)}
            >
              <title>{`${CURVE_KNOT_LABELS[idx]}：${Math.round(y * 255)} / 255（上下拖动调整，双击复位）`}</title>
            </circle>
          );
        })}
      </svg>

      <div className="preset-chips">
        {CURVE_PRESETS.map((pr) => (
          <button
            key={pr.label}
            className="chip"
            onClick={() =>
              onChangeCurve([...pr.pts] as [number, number, number, number, number])
            }
          >
            {pr.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function LayerAdjustPanel({
  selectedTarget,
  onSelectTarget,
  bgElement,
  bgLayerAdjustments,
  onChangeBgLayerAdjustments,
  actors,
  actorElements,
  timeline,
  currentTime,
  onSeek,
  onChangeActorOpacity,
  onChangeActorOpacityScope,
  onLockActorOpacityKeyframe,
  onRemoveActorOpacityKeyframe,
  onChangeActorLayerAdjustments,
  onSyncActorAdjustmentsToAll,
}: LayerAdjustPanelProps) {
  const [openCurve, setOpenCurve] = useState(false);
  const [openHsl, setOpenHsl] = useState(false);
  const [openBalance, setOpenBalance] = useState(false);
  const [balanceBand, setBalanceBand] = useState<'shadows' | 'midtones' | 'highlights'>('midtones');

  const isBg = selectedTarget === 'background';
  const selectedActorIdx = isBg
    ? -1
    : Math.max(
        0,
        actors.findIndex((a) => a.id === selectedTarget)
      );
  const selectedActor = isBg ? null : actors[selectedActorIdx] ?? actors[0] ?? null;

  const activeAdj = isBg
    ? bgLayerAdjustments
    : selectedActor?.layerAdjustments ?? createDefaultLayerAdjustments();

  const updateActiveAdj = (updater: (prev: LayerColorAdjustments) => LayerColorAdjustments) => {
    if (isBg) {
      onChangeBgLayerAdjustments(updater);
    } else if (selectedActor) {
      onChangeActorLayerAdjustments(selectedActor.id, updater);
    }
  };

  const activeElement = isBg
    ? bgElement
    : selectedActor
    ? actorElements[selectedActor.id] ?? null
    : null;

  const layerHistBins = useMemo(
    () => computeLayerLuminanceHistogram(activeElement, !isBg),
    [activeElement, isBg]
  );

  const eps = getKeyframeSnapEps(timeline.fps);
  const opacityKfs = useMemo(() => {
    if (!selectedActor) return [];
    return getActorOpacityKeyframes(
      timeline.characterKeyframes,
      selectedActor.id,
      selectedActorIdx
    );
  }, [timeline.characterKeyframes, selectedActor, selectedActorIdx]);

  const hasOpacityKfAtCurrent = opacityKfs.some((k) => Math.abs(k.time - currentTime) <= eps);
  const hasOpacityVariation =
    opacityKfs.length >= 2 &&
    opacityKfs.some((k) => Math.abs(k.opacity - opacityKfs[0].opacity) > 0.005);

  const bgModified = isLayerAdjustmentsActive(bgLayerAdjustments);

  const balanceValues =
    balanceBand === 'shadows'
      ? activeAdj.balanceShadows
      : balanceBand === 'highlights'
      ? activeAdj.balanceHighlights
      : activeAdj.balanceMidtones;

  const setBalanceChannel = (chIdx: 0 | 1 | 2, val: number) => {
    const key =
      balanceBand === 'shadows'
        ? 'balanceShadows'
        : balanceBand === 'highlights'
        ? 'balanceHighlights'
        : 'balanceMidtones';
    updateActiveAdj((p) => {
      const next: [number, number, number] = [...p[key]] as [number, number, number];
      next[chIdx] = val;
      return { ...p, [key]: next };
    });
  };

  const currentOpacityPct = selectedActor ? Math.round(selectedActor.transform.opacity * 100) : 100;

  return (
    <>
      {/* 1. Layer Target Selector */}
      <section className="panel-card">
        <div className="card-title">
          <span className="card-title-left">
            <Layers size={14} />
            选择要精修的图层
          </span>
        </div>

        <div className="layer-target-grid">
          <button
            className={`layer-target-btn ${isBg ? 'active' : ''}`}
            onClick={() => onSelectTarget('background')}
          >
            <span className="layer-target-name">
              <ImageIcon size={12} />
              实拍背景层
            </span>
            <span className="layer-target-meta">
              {bgModified ? <span className="layer-active-dot" title="已启用背景精修" /> : null}
              <span>全时段</span>
            </span>
          </button>

          {actors.map((act, idx) => {
            const isSel = !isBg && selectedActor?.id === act.id;
            const actOpKfs = getActorOpacityKeyframes(timeline.characterKeyframes, act.id, idx);
            const actHasFade =
              actOpKfs.length >= 2 &&
              actOpKfs.some((k) => Math.abs(k.opacity - actOpKfs[0].opacity) > 0.005);
            const actModified =
              isLayerAdjustmentsActive(act.layerAdjustments) ||
              act.transform.opacity < 0.995 ||
              actHasFade;
            return (
              <button
                key={act.id}
                className={`layer-target-btn ${isSel ? 'active' : ''}`}
                onClick={() => onSelectTarget(act.id)}
              >
                <span className="layer-target-name">
                  <User size={12} />
                  {act.name}
                </span>
                <span className="layer-target-meta">
                  {actModified ? <span className="layer-active-dot" title="已启用人物精修或透明" /> : null}
                  <span>
                    {actHasFade
                      ? `渐变 ${Math.round(act.transform.opacity * 100)}%`
                      : `${Math.round(act.transform.opacity * 100)}%`}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Character Master Post-FX Flattened Opacity (with All-Timeline vs Keyframe Gradient scope) */}
      {selectedActor && (
        <section className="panel-card">
          <div className="card-title">
            <span className="card-title-left">
              <SlidersHorizontal size={14} />
              人物整体透明度
            </span>
            <span className="scope-badge" title="所有特效（含地面投影、鞋底影、轮廓光、溢光与倒影）先合层再整体淡出，绝无阴影穿帮">
              全特效合层后
            </span>
          </div>

          <div className="seg-group">
            <button
              className={`seg-btn ${selectedActor.opacityScope === 'all' ? 'active' : ''}`}
              onClick={() => onChangeActorOpacityScope(selectedActor.id, 'all')}
              title="调整后统一应用于整条时间轴，不影响角色走位/姿态关键帧"
            >
              全部时间轴
            </button>
            <button
              className={`seg-btn ${selectedActor.opacityScope === 'keyframe' ? 'active' : ''}`}
              onClick={() => onChangeActorOpacityScope(selectedActor.id, 'keyframe')}
              title="记录到当前时间点关键帧，不同关键帧之间自动平滑渐变过渡"
            >
              当前关键帧 (渐变)
            </button>
          </div>

          <LayerSlider
            label="整体不透明度 (人物+阴影+轮廓+溢光)"
            tip="先将人物本体与阴影、轮廓光、溢光、倒影合并为单个图层，再整体调节透明度；避免半透明时阴影穿透身体"
            valueText={`${currentOpacityPct}%`}
            value={selectedActor.transform.opacity}
            defaultValue={1.0}
            min={0}
            max={1}
            step={0.01}
            onChange={(v) =>
              onChangeActorOpacity(selectedActor.id, v, selectedActor.opacityScope)
            }
          />

          <div className="preset-chips">
            {[0, 0.25, 0.5, 0.75, 1].map((v) => (
              <button
                key={v}
                className={`chip ${Math.abs(selectedActor.transform.opacity - v) < 0.01 ? 'active' : ''}`}
                onClick={() =>
                  onChangeActorOpacity(selectedActor.id, v, selectedActor.opacityScope)
                }
              >
                {Math.round(v * 100)}%
              </button>
            ))}
            {selectedActor.opacityScope === 'all' && hasOpacityVariation && (
              <button
                className="chip"
                style={{ borderColor: '#f59e0b', color: '#b45309' }}
                onClick={() =>
                  onChangeActorOpacity(selectedActor.id, selectedActor.transform.opacity, 'all')
                }
                title="将当前透明度数值一键同步覆盖到全部时间轴（清除透明度渐变）"
              >
                统一应用到全轴
              </button>
            )}
          </div>

          {selectedActor.opacityScope === 'all' ? (
            <p className="card-hint">
              {hasOpacityVariation
                ? '提示：当前时间轴存在多帧透明度渐变；拖动上方滑块或点「统一应用到全轴」将设为全时间统一透明度（不改动人物走位）。'
                : '当前为「全部时间轴」模式：调整将统一应用于整段视频，不会干扰现有走位与光影关键帧。'}
            </p>
          ) : (
            <div className="sub-feature-box">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <button
                  className={`btn btn-sm ${hasOpacityKfAtCurrent ? 'btn-ai-active' : 'btn-primary'}`}
                  onClick={() => onLockActorOpacityKeyframe(selectedActor.id)}
                  title="在当前红线时间点打下/更新透明度关键帧（不锁定人物走位轨迹）"
                >
                  <Diamond size={11} />
                  {hasOpacityKfAtCurrent
                    ? `已记录 ${currentTime.toFixed(2)}s (${currentOpacityPct}%)`
                    : `锁定当前帧 ${currentTime.toFixed(2)}s`}
                </button>
                <span style={{ fontSize: 10.5, color: 'var(--text-sub)' }}>
                  过渡：{EASING_LABELS[timeline.easing]}
                </span>
              </div>

              {opacityKfs.length > 0 && (
                <div className="op-kf-list">
                  {opacityKfs.map((kf) => {
                    const isHere = Math.abs(kf.time - currentTime) <= eps;
                    return (
                      <div
                        key={kf.kfId}
                        className={`op-kf-pill ${isHere ? 'active' : ''}`}
                        onClick={() => onSeek(kf.time)}
                        title={`点击跳转到 ${kf.time.toFixed(2)}s（透明度 ${Math.round(kf.opacity * 100)}%）`}
                      >
                        <span>
                          {kf.time.toFixed(2)}s · {Math.round(kf.opacity * 100)}%
                        </span>
                        <button
                          type="button"
                          className="op-kf-del"
                          title="仅移除此关键帧的透明度控制（保留人物走位）"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveActorOpacityKeyframe(selectedActor.id, kf.kfId);
                          }}
                        >
                          <X size={10} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <p className="card-hint">
                {opacityKfs.length === 0
                  ? '在任意时间点拖动滑块或点「锁定当前帧」即可打下透明度关键帧。'
                  : opacityKfs.length === 1
                  ? '已有 1 个关键帧：移动时间轴红线到另一时间点再调滑块，即可自动生成平滑渐入/渐出！'
                  : `已启用 ${opacityKfs.length} 个关键帧平滑渐变（不干扰人物 3D 走位轨迹，播放与导出完全同步）。`}
              </p>
            </div>
          )}
        </section>
      )}

      {/* 3. Photoshop-Style Layer Color & Tone Adjustments (Default Applied to All Time) */}
      <section className="panel-card">
        <div className="card-title">
          <span className="card-title-left" style={{ minWidth: 0 }}>
            <SlidersHorizontal size={14} style={{ flexShrink: 0 }} />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={isBg ? '背景图层 PS 精修' : `人物「${selectedActor?.name}」PS 精修`}
            >
              {isBg ? '背景 PS 精修' : `${selectedActor?.name} · 精修`}
            </span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            <span className="scope-badge">全部时间</span>
            <label className="toggle-row" style={{ gap: 3, fontSize: 11.5, whiteSpace: 'nowrap' }}>
              <span>开</span>
              <input
                type="checkbox"
                checked={activeAdj.enabled}
                onChange={(e) => updateActiveAdj((p) => ({ ...p, enabled: e.target.checked }))}
              />
            </label>
            <button
              className="btn btn-sm"
              style={{ padding: '3px 6px' }}
              title="将当前图层的亮度/对比度/色阶/曲线/色彩全部复位"
              onClick={() => updateActiveAdj(() => createDefaultLayerAdjustments())}
            >
              <RotateCcw size={11} />
            </button>
          </div>
        </div>

        <p className="card-hint">
          {isBg
            ? '默认应用于全部时间轴；已自动同步前景遮挡层与地面乘法投影底色，无接缝。'
            : '默认应用于全部时间轴；叠加在溶图光效之后，用于精细对齐人物明暗、色阶与色彩。'}
        </p>

        {!isBg && selectedActor && actors.length > 1 && (
          <button
            className="btn btn-sm btn-block"
            onClick={() => onSyncActorAdjustmentsToAll(selectedActor.id)}
          >
            <Copy size={12} />
            将当前人物 PS 精修参数复制到全部 {actors.length} 个角色
          </button>
        )}

        {/* Group A: Brightness / Contrast / Exposure / Shadows / Highlights */}
        <div className="sub-feature-box">
          <div className="card-title" style={{ fontSize: 12 }}>
            <span>
              亮度 / 对比度 / 曝光
              {hasBasicToneAdjustment(activeAdj) && <span className="section-dot" />}
            </span>
            {hasBasicToneAdjustment(activeAdj) && (
              <button
                className="chip"
                onClick={() =>
                  updateActiveAdj((p) => ({
                    ...p,
                    brightness: 0,
                    contrast: 0,
                    exposureEV: 0,
                    offset: 0,
                    highlights: 0,
                    shadows: 0,
                  }))
                }
              >
                复位
              </button>
            )}
          </div>

          <LayerSlider
            label="亮度 (Brightness)"
            tip="对应 Photoshop 亮度/对比度中的亮度：平滑提亮或压暗中间调，不生硬死白"
            valueText={`${activeAdj.brightness > 0 ? '+' : ''}${Math.round(activeAdj.brightness)}`}
            value={activeAdj.brightness}
            defaultValue={0}
            min={-100}
            max={100}
            step={1}
            onChange={(v) => updateActiveAdj((p) => ({ ...p, brightness: v }))}
          />

          <LayerSlider
            label="对比度 (Contrast)"
            tip="对应 Photoshop 亮度/对比度中的对比度：正值拉出柔和 S 曲线反差，负值变灰柔"
            valueText={`${activeAdj.contrast > 0 ? '+' : ''}${Math.round(activeAdj.contrast)}`}
            value={activeAdj.contrast}
            defaultValue={0}
            min={-100}
            max={100}
            step={1}
            onChange={(v) => updateActiveAdj((p) => ({ ...p, contrast: v }))}
          />

          <LayerSlider
            label="曝光度 (Exposure)"
            tip="对应 Photoshop 曝光度：以物理 EV 档位整体缩放明暗"
            valueText={`${activeAdj.exposureEV >= 0 ? '+' : ''}${activeAdj.exposureEV.toFixed(2)} EV`}
            value={activeAdj.exposureEV}
            defaultValue={0}
            min={-2.5}
            max={2.5}
            step={0.05}
            onChange={(v) => updateActiveAdj((p) => ({ ...p, exposureEV: v }))}
          />

          <LayerSlider
            label="位移 (Offset 黑场平移)"
            tip="对应 Photoshop 曝光度中的位移：微调暗部底色起灰或压深"
            valueText={`${activeAdj.offset >= 0 ? '+' : ''}${activeAdj.offset.toFixed(3)}`}
            value={activeAdj.offset}
            defaultValue={0}
            min={-0.2}
            max={0.2}
            step={0.005}
            onChange={(v) => updateActiveAdj((p) => ({ ...p, offset: v }))}
          />

          <div className="dual-slider">
            <LayerSlider
              label="高光"
              tip="独立压暗过曝高光或提亮亮部细节"
              valueText={`${activeAdj.highlights > 0 ? '+' : ''}${Math.round(activeAdj.highlights)}`}
              value={activeAdj.highlights}
              defaultValue={0}
              min={-100}
              max={100}
              step={1}
              onChange={(v) => updateActiveAdj((p) => ({ ...p, highlights: v }))}
            />
            <LayerSlider
              label="阴影"
              tip="独立提亮暗部细节或压深阴影层次"
              valueText={`${activeAdj.shadows > 0 ? '+' : ''}${Math.round(activeAdj.shadows)}`}
              value={activeAdj.shadows}
              defaultValue={0}
              min={-100}
              max={100}
              step={1}
              onChange={(v) => updateActiveAdj((p) => ({ ...p, shadows: v }))}
            />
          </div>
        </div>

        {/* Group B: Photoshop Levels (Ctrl+L) */}
        <div className="sub-feature-box">
          <div className="card-title" style={{ fontSize: 12 }}>
            <span>
              色阶 (Levels · Ctrl+L)
              {hasLevelsAdjustment(activeAdj) && <span className="section-dot" />}
            </span>
            {hasLevelsAdjustment(activeAdj) && (
              <button
                className="chip"
                onClick={() =>
                  updateActiveAdj((p) => ({
                    ...p,
                    levelsInBlack: 0,
                    levelsGamma: 1.0,
                    levelsInWhite: 255,
                    levelsOutBlack: 0,
                    levelsOutWhite: 255,
                  }))
                }
              >
                复位色阶
              </button>
            )}
          </div>

          <LevelsWidget bins={layerHistBins} adj={activeAdj} onChange={updateActiveAdj} />
        </div>

        {/* Group C: Photoshop Curves (Ctrl+M) */}
        <div className="sub-feature-box">
          <button
            type="button"
            className="accordion-head"
            style={{ fontSize: 12 }}
            onClick={() => setOpenCurve((v) => !v)}
          >
            <span>
              曲线 (Curves · Ctrl+M)
              {hasCustomCurve(activeAdj.curvePoints) && <span className="section-dot" />}
            </span>
            {openCurve ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>

          {openCurve && (
            <CurvesWidget
              bins={layerHistBins}
              curve={activeAdj.curvePoints}
              onChangeCurve={(pts) => updateActiveAdj((p) => ({ ...p, curvePoints: pts }))}
            />
          )}
        </div>

        {/* Group D: Hue / Saturation / Vibrance */}
        <div className="sub-feature-box">
          <button
            type="button"
            className="accordion-head"
            style={{ fontSize: 12 }}
            onClick={() => setOpenHsl((v) => !v)}
          >
            <span>
              色相 / 饱和度 / 自然饱和度
              {hasHslAdjustment(activeAdj) && <span className="section-dot" />}
            </span>
            {openHsl ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>

          {openHsl && (
            <div className="accordion-body">
              <LayerSlider
                label="自然饱和度 (Vibrance)"
                tip="智能提升偏灰暗色彩的鲜艳度，同时柔和保护已经饱满的区域与肤色不过曝"
                valueText={`${activeAdj.vibrance > 0 ? '+' : ''}${Math.round(activeAdj.vibrance)}`}
                value={activeAdj.vibrance}
                defaultValue={0}
                min={-100}
                max={100}
                step={1}
                trackClass="slider-sat"
                onChange={(v) => updateActiveAdj((p) => ({ ...p, vibrance: v }))}
              />

              <LayerSlider
                label="色相 (Hue)"
                tip="旋转整层画面的色相角度（-180° ~ +180°）"
                valueText={`${activeAdj.hueDeg > 0 ? '+' : ''}${Math.round(activeAdj.hueDeg)}°`}
                value={activeAdj.hueDeg}
                defaultValue={0}
                min={-180}
                max={180}
                step={1}
                trackClass="slider-hue"
                onChange={(v) => updateActiveAdj((p) => ({ ...p, hueDeg: v }))}
              />

              <LayerSlider
                label="饱和度 (Saturation)"
                tip="整体增加或降低色彩浓度（-100 为完全黑白去色）"
                valueText={`${activeAdj.saturation > 0 ? '+' : ''}${Math.round(activeAdj.saturation)}`}
                value={activeAdj.saturation}
                defaultValue={0}
                min={-100}
                max={100}
                step={1}
                trackClass="slider-sat"
                onChange={(v) => updateActiveAdj((p) => ({ ...p, saturation: v }))}
              />

              {hasHslAdjustment(activeAdj) && (
                <button
                  className="chip"
                  style={{ alignSelf: 'flex-end' }}
                  onClick={() =>
                    updateActiveAdj((p) => ({ ...p, hueDeg: 0, saturation: 0, vibrance: 0 }))
                  }
                >
                  复位色相/饱和度
                </button>
              )}
            </div>
          )}
        </div>

        {/* Group E: Photoshop Color Balance (Ctrl+B) */}
        <div className="sub-feature-box">
          <button
            type="button"
            className="accordion-head"
            style={{ fontSize: 12 }}
            onClick={() => setOpenBalance((v) => !v)}
          >
            <span>
              色彩平衡 (Color Balance · Ctrl+B)
              {hasColorBalanceAdjustment(activeAdj) && <span className="section-dot" />}
            </span>
            {openBalance ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>

          {openBalance && (
            <div className="accordion-body">
              <div className="seg-group">
                {(
                  [
                    { id: 'shadows', label: '阴影' },
                    { id: 'midtones', label: '中间调' },
                    { id: 'highlights', label: '高光' },
                  ] as const
                ).map((b) => (
                  <button
                    key={b.id}
                    className={`seg-btn ${balanceBand === b.id ? 'active' : ''}`}
                    onClick={() => setBalanceBand(b.id)}
                  >
                    {b.label}
                  </button>
                ))}
              </div>

              <LayerSlider
                label="青色 ↔ 红色"
                tip="左拉偏青冷，右拉偏红暖（保持明度平衡）"
                valueText={`${balanceValues[0] > 0 ? '+' : ''}${Math.round(balanceValues[0])}`}
                value={balanceValues[0]}
                defaultValue={0}
                min={-100}
                max={100}
                step={1}
                trackClass="slider-cr"
                onChange={(v) => setBalanceChannel(0, v)}
              />

              <LayerSlider
                label="洋红 ↔ 绿色"
                tip="左拉偏洋红，右拉偏绿（保持明度平衡）"
                valueText={`${balanceValues[1] > 0 ? '+' : ''}${Math.round(balanceValues[1])}`}
                value={balanceValues[1]}
                defaultValue={0}
                min={-100}
                max={100}
                step={1}
                trackClass="slider-mg"
                onChange={(v) => setBalanceChannel(1, v)}
              />

              <LayerSlider
                label="黄色 ↔ 蓝色"
                tip="左拉偏黄暖，右拉偏蓝冷（保持明度平衡）"
                valueText={`${balanceValues[2] > 0 ? '+' : ''}${Math.round(balanceValues[2])}`}
                value={balanceValues[2]}
                defaultValue={0}
                min={-100}
                max={100}
                step={1}
                trackClass="slider-yb"
                onChange={(v) => setBalanceChannel(2, v)}
              />

              {hasColorBalanceAdjustment(activeAdj) && (
                <button
                  className="chip"
                  style={{ alignSelf: 'flex-end' }}
                  onClick={() =>
                    updateActiveAdj((p) => ({
                      ...p,
                      balanceShadows: [0, 0, 0],
                      balanceMidtones: [0, 0, 0],
                      balanceHighlights: [0, 0, 0],
                    }))
                  }
                >
                  复位色彩平衡
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
