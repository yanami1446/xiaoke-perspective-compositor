import React, { useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  FlipHorizontal,
  HelpCircle,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Video,
  Wand2,
} from 'lucide-react';
import type {
  ActorItem,
  CharacterTransform,
  CheckViewMode,
  DepthMapState,
  DofSceneModel,
  GlobalGradePreset,
  GoboPattern,
  Point2D,
  RelightingSettings,
  SensorFormatId,
} from '../types';
import {
  computePhysicalCoCPxAt1080,
  SENSOR_CROP_FACTORS,
} from '../shaders/compositingShaders';
import { HistogramWidget } from './HistogramWidget';
import { LightBallWidget } from './LightBallWidget';

type LightingSubStep = 'tone' | 'light' | 'optics';

interface LightingPanelProps {
  activeActor: ActorItem;
  actorCount: number;
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  charElement: HTMLImageElement | HTMLVideoElement | null;
  bgIsVideo: boolean;
  footNorm: Point2D;
  headNorm: Point2D;
  relighting: RelightingSettings;
  depthMap: DepthMapState;
  focal35mm: number;
  cameraHeight: number;
  actorFocusDistM?: number;
  compareOriginal: boolean;
  checkViewMode: CheckViewMode;
  isPlaying?: boolean;
  videoTrackBusy: boolean;
  videoTrackStatus: string | null;
  onChangeCheckViewMode: (m: CheckViewMode) => void;
  onSetCompareOriginal: (v: boolean) => void;
  onAutoSample: () => void;
  onScanVideoLighting: () => void;
  onOpenAiModal: () => void;
  onResetDefault: () => void;
  onChangeActorTransform: (updater: (prev: CharacterTransform) => CharacterTransform) => void;
  onChangeActorLightOffset: (updater: (prev: ActorItem['lightOffset']) => ActorItem['lightOffset']) => void;
  onChangeRelighting: (updater: (prev: RelightingSettings) => RelightingSettings) => void;
}

export const V30_LIGHTING_PRESETS: { label: string; patch: Partial<RelightingSettings> }[] = [
  {
    label: '晴天半阴连廊',
    patch: {
      enabled: true,
      exposure: 1.0,
      gamma: 0.96,
      contrast: 1.14,
      highlights: -0.15,
      shadows: -0.12,
      temperature: 0.08,
      tint: 0.0,
      saturation: 0.96,
      highlightCeiling: 0.98,
      skinProtectStrength: 0.68,
      skyColor: '#d9ecff',
      groundBounceColor: '#c2c8cc',
      ambientColor: '#e8f3ff',
      ambientStrength: 0.16,
      groundBounceStrength: 0.24,
      groundAoStrength: 0.36,
      blackLiftColor: '#16202a',
      blackLiftStrength: 0.12,
      innerGlowStrength: 0.22,
      innerGlowRadiusPx: 14,
      outerHaloStrength: 0.14,
      outerHaloRadiusPx: 12,
      haloColor: '#fff6e0',
      haloUseBgColor: 0.85,
      lightWrapThreshold: 0.64,
      haloDirectionalWeight: 0.55,
      hairTranslucency: 0.68,
      lightWrapStrength: 0.28,
      lightWrapRadiusPx: 6,
      directionalShadeStrength: 0.62,
      shadowTintColor: '#284466',
      sunKeyColor: '#fff6df',
      sssWarmth: 0.48,
      rimLightStrength: 0.42,
      shadowSplitEnabled: true,
      shadowSplitA: { x: 0.42, y: 0.12 },
      shadowSplitB: { x: 0.56, y: 0.88 },
      shadowSplitInvert: false,
      shadowSplitStrength: 0.62,
      shadowSplitSoftness: 0.22,
      shadowSplitSunBoost: 0.48,
      localLightFieldStrength: 0.18,
      goboPattern: 'none',
      edgeFeatherPx: 0.45,
      chromaticAberration: 0.2,
      grainStrength: 0.014,
      globalGradePreset: 'natural-film',
      globalGradeStrength: 0.4,
      globalVignette: 0.14,
      lensFlareEnabled: true,
      lensFlarePos: { x: 0.84, y: 0.16 },
      lensFlareStrength: 0.34,
      lensFlareColor: '#fff4d4',
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightAzimuthDeg: 58,
      lightElevationDeg: 38,
      castShadowOpacity: 0.52,
      castShadowSoftness: 0.28,
      castShadowColor: '#16263a',
      reflectionEnabled: false,
    },
  },
  {
    label: '雨后反光走廊',
    patch: {
      enabled: true,
      exposure: 0.88,
      gamma: 0.96,
      contrast: 1.02,
      highlights: -0.1,
      shadows: 0.05,
      temperature: -0.12,
      tint: -0.04,
      saturation: 0.88,
      highlightCeiling: 0.91,
      skinProtectStrength: 0.72,
      skyColor: '#d9e7f2',
      groundBounceColor: '#98a99e',
      ambientColor: '#dce7ef',
      ambientStrength: 0.24,
      groundBounceStrength: 0.32,
      groundAoStrength: 0.38,
      blackLiftColor: '#1a232b',
      blackLiftStrength: 0.24,
      innerGlowStrength: 0.3,
      innerGlowRadiusPx: 16,
      outerHaloStrength: 0.18,
      outerHaloRadiusPx: 14,
      haloColor: '#eef6ff',
      haloUseBgColor: 0.9,
      lightWrapThreshold: 0.56,
      haloDirectionalWeight: 0.25,
      hairTranslucency: 0.58,
      lightWrapStrength: 0.28,
      lightWrapRadiusPx: 7,
      directionalShadeStrength: 0.38,
      shadowTintColor: '#2b3e4f',
      sunKeyColor: '#edf6ff',
      sssWarmth: 0.22,
      rimLightStrength: 0.26,
      shadowSplitEnabled: false,
      localLightFieldStrength: 0.26,
      goboPattern: 'none',
      edgeFeatherPx: 0.45,
      chromaticAberration: 0.16,
      grainStrength: 0.022,
      globalGradePreset: 'rainy-cool',
      globalGradeStrength: 0.45,
      globalVignette: 0.18,
      lensFlareEnabled: false,
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightAzimuthDeg: 28,
      lightElevationDeg: 64,
      castShadowOpacity: 0.34,
      castShadowSoftness: 0.7,
      castShadowColor: '#1a252e',
      reflectionEnabled: true,
      reflectionOpacity: 0.28,
      reflectionBlurPx: 5.5,
      reflectionFade: 0.6,
    },
  },
  {
    label: '逆光黑柔竹林/窗边',
    patch: {
      enabled: true,
      exposure: 0.86,
      gamma: 0.98,
      contrast: 1.04,
      highlights: -0.1,
      shadows: 0.08,
      temperature: 0.16,
      tint: -0.05,
      saturation: 0.92,
      highlightCeiling: 0.96,
      skinProtectStrength: 0.7,
      skyColor: '#fff5e4',
      groundBounceColor: '#9fb494',
      ambientColor: '#e6eef7',
      ambientStrength: 0.2,
      groundBounceStrength: 0.22,
      groundAoStrength: 0.28,
      blackLiftColor: '#1d2724',
      blackLiftStrength: 0.26,
      innerGlowStrength: 0.56,
      innerGlowRadiusPx: 22,
      outerHaloStrength: 0.38,
      outerHaloRadiusPx: 18,
      haloColor: '#fff4df',
      haloUseBgColor: 0.88,
      lightWrapThreshold: 0.52,
      haloDirectionalWeight: 0.2,
      hairTranslucency: 0.85,
      lightWrapStrength: 0.44,
      lightWrapRadiusPx: 10,
      directionalShadeStrength: 0.42,
      shadowTintColor: '#304944',
      sunKeyColor: '#fff3d6',
      sssWarmth: 0.52,
      rimLightStrength: 0.54,
      shadowSplitEnabled: false,
      localLightFieldStrength: 0.28,
      goboPattern: 'none',
      edgeFeatherPx: 0.5,
      chromaticAberration: 0.2,
      grainStrength: 0.018,
      globalGradePreset: 'warm-sun',
      globalGradeStrength: 0.38,
      globalVignette: 0.16,
      lensFlareEnabled: true,
      lensFlarePos: { x: 0.35, y: 0.14 },
      lensFlareStrength: 0.46,
      lensFlareColor: '#fff4da',
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightAzimuthDeg: -145,
      lightElevationDeg: 34,
      castShadowOpacity: 0.4,
      castShadowSoftness: 0.52,
      reflectionEnabled: false,
    },
  },
  {
    label: '晴天树荫斑驳',
    patch: {
      enabled: true,
      exposure: 0.98,
      gamma: 0.97,
      contrast: 1.12,
      highlights: -0.14,
      shadows: -0.08,
      temperature: 0.12,
      tint: -0.04,
      saturation: 0.98,
      highlightCeiling: 0.97,
      skinProtectStrength: 0.66,
      skyColor: '#fff2d8',
      groundBounceColor: '#a7b89c',
      ambientColor: '#fff4e0',
      ambientStrength: 0.18,
      groundBounceStrength: 0.26,
      groundAoStrength: 0.34,
      blackLiftColor: '#1c2b38',
      blackLiftStrength: 0.16,
      innerGlowStrength: 0.3,
      innerGlowRadiusPx: 14,
      outerHaloStrength: 0.18,
      outerHaloRadiusPx: 12,
      haloColor: '#fff2d1',
      haloUseBgColor: 0.65,
      lightWrapThreshold: 0.6,
      haloDirectionalWeight: 0.62,
      hairTranslucency: 0.7,
      lightWrapStrength: 0.3,
      lightWrapRadiusPx: 7,
      directionalShadeStrength: 0.56,
      shadowTintColor: '#294666',
      sunKeyColor: '#fff4d8',
      sssWarmth: 0.48,
      rimLightStrength: 0.44,
      shadowSplitEnabled: false,
      localLightFieldStrength: 0.2,
      goboPattern: 'leaves',
      goboStrength: 0.46,
      goboScale: 1.15,
      goboAngleDeg: 18,
      goboSoftness: 0.42,
      edgeFeatherPx: 0.45,
      chromaticAberration: 0.18,
      grainStrength: 0.013,
      globalGradePreset: 'warm-sun',
      globalGradeStrength: 0.34,
      globalVignette: 0.14,
      lensFlareEnabled: false,
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightAzimuthDeg: 52,
      lightElevationDeg: 40,
      castShadowOpacity: 0.52,
      castShadowSoftness: 0.28,
      castShadowColor: '#18283e',
      reflectionEnabled: false,
    },
  },
  {
    label: '楼道冷白顶灯',
    patch: {
      enabled: true,
      exposure: 0.88,
      gamma: 0.98,
      contrast: 1.0,
      highlights: -0.08,
      shadows: 0.06,
      temperature: -0.14,
      tint: -0.03,
      saturation: 0.9,
      highlightCeiling: 0.9,
      skinProtectStrength: 0.72,
      skyColor: '#e4f0fa',
      groundBounceColor: '#bcc5ce',
      ambientColor: '#e4f0fa',
      ambientStrength: 0.24,
      groundBounceStrength: 0.2,
      groundAoStrength: 0.36,
      blackLiftColor: '#1d2732',
      blackLiftStrength: 0.26,
      innerGlowStrength: 0.22,
      innerGlowRadiusPx: 14,
      outerHaloStrength: 0.14,
      outerHaloRadiusPx: 10,
      haloColor: '#edf6ff',
      haloUseBgColor: 0.8,
      lightWrapThreshold: 0.56,
      haloDirectionalWeight: 0.2,
      hairTranslucency: 0.45,
      lightWrapStrength: 0.22,
      lightWrapRadiusPx: 6,
      directionalShadeStrength: 0.32,
      shadowTintColor: '#314152',
      sunKeyColor: '#f2f8ff',
      sssWarmth: 0.18,
      rimLightStrength: 0.2,
      shadowSplitEnabled: false,
      localLightFieldStrength: 0.3,
      goboPattern: 'none',
      edgeFeatherPx: 0.4,
      chromaticAberration: 0.14,
      grainStrength: 0.026,
      globalGradePreset: 'none',
      globalGradeStrength: 0.3,
      globalVignette: 0.12,
      lensFlareEnabled: false,
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightElevationDeg: 70,
      castShadowOpacity: 0.3,
      castShadowSoftness: 0.75,
      castShadowColor: '#1b2633',
      reflectionEnabled: false,
    },
  },
  {
    label: '暗调霓虹/夜景',
    patch: {
      enabled: true,
      exposure: 0.56,
      gamma: 0.94,
      contrast: 1.12,
      highlights: 0.05,
      shadows: -0.18,
      temperature: -0.22,
      tint: 0.14,
      saturation: 0.86,
      highlightCeiling: 0.88,
      skinProtectStrength: 0.6,
      skyColor: '#b9a8e6',
      groundBounceColor: '#4e3e66',
      ambientColor: '#c9b8df',
      ambientStrength: 0.38,
      groundBounceStrength: 0.32,
      groundAoStrength: 0.46,
      blackLiftColor: '#13101e',
      blackLiftStrength: 0.38,
      innerGlowStrength: 0.54,
      innerGlowRadiusPx: 22,
      outerHaloStrength: 0.38,
      outerHaloRadiusPx: 18,
      haloColor: '#e6b8ff',
      haloUseBgColor: 0.78,
      lightWrapThreshold: 0.28,
      haloDirectionalWeight: 0.3,
      hairTranslucency: 0.72,
      lightWrapStrength: 0.42,
      lightWrapRadiusPx: 10,
      directionalShadeStrength: 0.56,
      shadowTintColor: '#1b2242',
      sunKeyColor: '#e5c8ff',
      sssWarmth: 0.25,
      rimLightStrength: 0.52,
      shadowSplitEnabled: false,
      localLightFieldStrength: 0.38,
      goboPattern: 'none',
      edgeFeatherPx: 0.5,
      chromaticAberration: 0.28,
      grainStrength: 0.052,
      globalGradePreset: 'cinematic-teal',
      globalGradeStrength: 0.55,
      globalVignette: 0.28,
      lensFlareEnabled: false,
      castShadowEnabled: true,
      castShadowMultiply: true,
      lightElevationDeg: 52,
      castShadowOpacity: 0.56,
      castShadowSoftness: 0.62,
      castShadowColor: '#0e0b16',
      reflectionEnabled: true,
      reflectionOpacity: 0.24,
      reflectionBlurPx: 6,
      reflectionFade: 0.65,
    },
  },
];

const GOBO_OPTIONS: { id: GoboPattern; label: string }[] = [
  { id: 'none', label: '无' },
  { id: 'leaves', label: '树影' },
  { id: 'window', label: '窗格' },
  { id: 'spotlight', label: '顶灯' },
];

const F_STOP_PRESETS = [1.4, 1.8, 2.8, 4.0, 5.6, 8.0];

const SENSOR_OPTIONS: { id: SensorFormatId; label: string }[] = [
  { id: 'full-frame', label: '全画幅' },
  { id: 'apsc', label: 'APS-C' },
  { id: 'one-inch', label: '1英寸底' },
  { id: 'phone', label: '手机主摄' },
];

const GLOBAL_GRADE_OPTIONS: { id: GlobalGradePreset; label: string }[] = [
  { id: 'none', label: '原片忠实' },
  { id: 'natural-film', label: '自然胶片' },
  { id: 'clean-japanese', label: '清透日系' },
  { id: 'cinematic-teal', label: '电影青橙' },
  { id: 'warm-sun', label: '暖阳金秋' },
  { id: 'rainy-cool', label: '阴雨冷调' },
];

interface ProSliderProps {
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

/** Lightroom-style slider: plain-Chinese tooltip, optional color gradient track, double-click to reset! */
function ProSlider({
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
}: ProSliderProps) {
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

export function LightingPanel({
  activeActor,
  actorCount,
  bgElement,
  charElement,
  bgIsVideo,
  footNorm,
  headNorm,
  relighting,
  depthMap,
  focal35mm,
  cameraHeight: _cameraHeight,
  actorFocusDistM,
  compareOriginal,
  checkViewMode,
  isPlaying = false,
  videoTrackBusy,
  videoTrackStatus,
  onChangeCheckViewMode,
  onSetCompareOriginal,
  onAutoSample,
  onScanVideoLighting,
  onOpenAiModal,
  onResetDefault,
  onChangeActorTransform,
  onChangeActorLightOffset,
  onChangeRelighting,
}: LightingPanelProps) {
  const [subStep, setSubStep] = useState<LightingSubStep>('tone');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const character = activeActor.transform;
  const focusDistM = Math.max(0.4, actorFocusDistM ?? Math.abs(character.z));
  const cropFactor = SENSOR_CROP_FACTORS[relighting.dofSensorFormat]?.crop ?? 1.0;
  const usingDepthDof = Boolean(depthMap.enabled && depthMap.useForDof && depthMap.url);
  const farRefDistM = usingDepthDof
    ? Math.max(focusDistM + 0.5, depthMap.farMeters)
    : relighting.dofFarWallDistM > 0.5 && relighting.dofFarWallDistM < 59
    ? relighting.dofFarWallDistM
    : 10000;
  // Convert 1080p CoC diameter to CoC blur radius (matches BG_DOF_FRAG cocDiaPx * 0.5)
  const farCoCRadiusPx =
    computePhysicalCoCPxAt1080(
      focal35mm,
      relighting.dofFNumber,
      cropFactor,
      focusDistM,
      farRefDistM
    ) * 0.5;

  const haloMacro = Math.max(relighting.innerGlowStrength, relighting.outerHaloStrength);
  const setHaloMacro = (v: number) => {
    onChangeRelighting((p) => ({
      ...p,
      innerGlowStrength: Number(v.toFixed(2)),
      outerHaloStrength: Number((v * 0.68).toFixed(2)),
      lightWrapStrength: Number((v * 0.78).toFixed(2)),
      innerGlowRadiusPx: Math.round(10 + v * 16),
      outerHaloRadiusPx: Math.round(8 + v * 14),
    }));
  };

  const dofModels: { id: DofSceneModel; label: string }[] = [
    ...(depthMap.enabled && depthMap.url
      ? [{ id: 'depth-map' as DofSceneModel, label: 'AI 真实深度图' }]
      : []),
    { id: 'ground-outdoor', label: '室外地面+远景' },
    { id: 'corridor-box', label: '室内走廊(墙+顶)' },
    { id: 'flat', label: '均匀平面' },
  ];

  return (
    <>
      {/* 0. Smart Dual-Histogram Sampler + Video Dynamic Tracking + AI Vision + Presets */}
      <section className="panel-card">
        <div className="card-title">
          <span className="card-title-left">
            <Wand2 size={14} />
            自动打光 &amp; 实拍场景预设
          </span>
          <label className="toggle-row" style={{ gap: 5, fontSize: 11.5 }}>
            <span>开启</span>
            <input
              type="checkbox"
              checked={relighting.enabled}
              onChange={(e) => onChangeRelighting((p) => ({ ...p, enabled: e.target.checked }))}
            />
          </label>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 6 }}>
          <button
            className="btn btn-primary"
            onClick={onAutoSample}
            title="对比人物自身亮度分布与实拍局部非天空区域，自动解算曝光、对比、高光、白平衡与主光方向"
          >
            <Wand2 size={13} />
            双直方图一键智能打光
          </button>
          <button
            className={`btn ${compareOriginal ? 'btn-compare-active' : ''}`}
            onPointerDown={() => onSetCompareOriginal(true)}
            onPointerUp={() => onSetCompareOriginal(false)}
            onPointerLeave={() => onSetCompareOriginal(false)}
            title="按住（或按住键盘 V 键）瞬间对比原图"
          >
            <Eye size={13} />
            对比
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: bgIsVideo ? '1fr auto' : '1fr', gap: 6 }}>
          {bgIsVideo && (
            <button
              className="btn btn-sm"
              disabled={videoTrackBusy}
              onClick={onScanVideoLighting}
              title="针对含运镜/走入走出阴影的视频：自动逐秒扫描环境光变化，平滑写入「光影调色轨」关键帧"
            >
              {videoTrackBusy ? <Loader2 size={13} className="spin" /> : <Video size={13} />}
              {videoTrackBusy ? '正在扫描视频环境光...' : '视频动态跟光扫描 (运镜必备)'}
            </button>
          )}
          <button
            className="btn btn-sm"
            onClick={onOpenAiModal}
            title="接入视觉大模型精准诊断打光，或导入/调用 AI 深度图实现全自动前景遮挡与真散景"
          >
            <Cpu size={13} />
            AI 打光 / 深度图
          </button>
        </div>

        {videoTrackStatus && (
          <div className="file-meta" style={{ background: '#fffbeb', borderColor: '#fde68a', color: '#92400e' }}>
            {videoTrackStatus}
          </div>
        )}

        <div className="preset-chips">
          {V30_LIGHTING_PRESETS.map((pr) => (
            <button
              key={pr.label}
              className="chip"
              onClick={() => onChangeRelighting((p) => ({ ...p, ...pr.patch }))}
            >
              {pr.label}
            </button>
          ))}
          <button className="chip" onClick={onResetDefault}>
            重置
          </button>
        </div>
      </section>

      {/* Pro 3-Stage Lightroom/VFX Workflow Sub-Tabs */}
      <div className="seg-group pro-subtabs">
        <button
          className={`seg-btn ${subStep === 'tone' ? 'active' : ''}`}
          onClick={() => setSubStep('tone')}
        >
          ① 色彩光效
        </button>
        <button
          className={`seg-btn ${subStep === 'light' ? 'active' : ''}`}
          onClick={() => setSubStep('light')}
        >
          ② 立体受光
        </button>
        <button
          className={`seg-btn ${subStep === 'optics' ? 'active' : ''}`}
          onClick={() => setSubStep('optics')}
        >
          ③ 镜头焊死
        </button>
      </div>

      {/* STAGE 1: Lightroom Basic Tone + White Balance + Live Dual Histogram */}
      {subStep === 'tone' && (
        <section className="panel-card">
          <HistogramWidget
            bgElement={bgElement}
            charElement={charElement}
            footNorm={footNorm}
            headNorm={headNorm}
            relighting={relighting}
            isPlaying={isPlaying}
          />

          <div className="preset-chips">
            <button
              className={`chip ${checkViewMode === 'final' ? 'active' : ''}`}
              onClick={() => onChangeCheckViewMode('final')}
            >
              成片视图
            </button>
            <button
              className={`chip ${checkViewMode === 'luma' ? 'active' : ''}`}
              onClick={() => onChangeCheckViewMode(checkViewMode === 'luma' ? 'final' : 'luma')}
            >
              黑白素描检查
            </button>
            <button
              className={`chip ${checkViewMode === 'saturation' ? 'active' : ''}`}
              onClick={() =>
                onChangeCheckViewMode(checkViewMode === 'saturation' ? 'final' : 'saturation')
              }
            >
              饱和度检查
            </button>
          </div>

          <ProSlider
            label="曝光 (Exposure)"
            tip="控制人物整体明暗亮度。晴天可略高于 1.0，室内/夜景需拉低至 0.55~0.88"
            valueText={`${relighting.exposure >= 1 ? '+' : ''}${((relighting.exposure - 1) * 2).toFixed(2)} EV`}
            value={relighting.exposure}
            defaultValue={0.96}
            min={0.35}
            max={1.45}
            step={0.01}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, exposure: v }))}
          />

          <ProSlider
            label="对比度 (Contrast)"
            tip="拉开亮部与暗部的反差。晴天强光实拍反差大，建议 1.08~1.22；阴天保持 0.95~1.05"
            valueText={`${Math.round((relighting.contrast - 1) * 100) >= 0 ? '+' : ''}${Math.round((relighting.contrast - 1) * 100)}`}
            value={relighting.contrast}
            defaultValue={1.05}
            min={0.75}
            max={1.45}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, contrast: v }))}
          />

          <ProSlider
            label="高光 (Highlights)"
            tip="专门控制白色衣服/浅发最亮区：往左拉压住惨白过曝，往右拉提亮阳光高光"
            valueText={`${Math.round(relighting.highlights * 100) >= 0 ? '+' : ''}${Math.round(relighting.highlights * 100)}`}
            value={relighting.highlights}
            defaultValue={0}
            min={-0.85}
            max={0.65}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, highlights: v }))}
          />

          <ProSlider
            label="阴影 (Shadows)"
            tip="专门控制人物裙摆/头发阴影细节：往右拉提亮死黑暗部，往左拉压深阴影层次"
            valueText={`${Math.round(relighting.shadows * 100) >= 0 ? '+' : ''}${Math.round(relighting.shadows * 100)}`}
            value={relighting.shadows}
            defaultValue={0}
            min={-0.7}
            max={0.7}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, shadows: v }))}
          />

          <ProSlider
            label="黑色色阶 (底片黑位)"
            tip="模仿相机暗部微灰底色：晴天建议 10%~18%（过高会发灰起雾），室内/逆光建议 25%~40%"
            valueText={`${Math.round(relighting.blackLiftStrength * 100)}%`}
            value={relighting.blackLiftStrength}
            defaultValue={0.2}
            min={0}
            max={0.65}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, blackLiftStrength: v }))}
          />

          <hr className="panel-divider" />

          <ProSlider
            label="色温 (冷蓝 ↔ 暖黄)"
            tip="白平衡冷暖：阴天/阴影/蓝天环境往左偏冷，夕阳/暖光室内往右偏暖"
            valueText={`${Math.round(relighting.temperature * 100) >= 0 ? '+' : ''}${Math.round(relighting.temperature * 100)}`}
            value={relighting.temperature}
            defaultValue={0}
            min={-0.8}
            max={0.8}
            step={0.02}
            trackClass="slider-temp"
            onChange={(v) => onChangeRelighting((p) => ({ ...p, temperature: v }))}
          />

          <ProSlider
            label="色调 (偏绿 ↔ 偏洋红)"
            tip="校正荧光灯/树林绿反光（往左微绿）或霓虹/晚霞偏紫（往右微品红）"
            valueText={`${Math.round(relighting.tint * 100) >= 0 ? '+' : ''}${Math.round(relighting.tint * 100)}`}
            value={relighting.tint}
            defaultValue={0}
            min={-0.6}
            max={0.6}
            step={0.02}
            trackClass="slider-tint"
            onChange={(v) => onChangeRelighting((p) => ({ ...p, tint: v }))}
          />

          <ProSlider
            label="自然饱和度 (Saturation)"
            tip="降低可让二次元鲜艳色块贴合真实手机/相机镜头色彩浓度（自动保护肤色血色）"
            valueText={`${Math.round(relighting.saturation * 100)}%`}
            value={relighting.saturation}
            defaultValue={0.95}
            min={0.4}
            max={1.35}
            step={0.02}
            trackClass="slider-sat"
            onChange={(v) => onChangeRelighting((p) => ({ ...p, saturation: v }))}
          />

          {actorCount > 1 && (
            <div className="sub-feature-box">
              <div className="card-title" style={{ fontSize: 11.5 }}>
                <span>独立微调当前立牌「{activeActor.name}」</span>
              </div>
              <div className="field-row">
                <div className="field-label">
                  <span>单人曝光倍率 / 单人冷暖偏移</span>
                  <span className="field-value">
                    ×{activeActor.lightOffset.exposureMul.toFixed(2)} ·{' '}
                    {activeActor.lightOffset.tempShift >= 0 ? '+' : ''}
                    {Math.round(activeActor.lightOffset.tempShift * 100)}
                  </span>
                </div>
                <div className="dual-slider">
                  <input
                    type="range"
                    min={0.55}
                    max={1.5}
                    step={0.02}
                    value={activeActor.lightOffset.exposureMul}
                    onDoubleClick={() =>
                      onChangeActorLightOffset((p) => ({ ...p, exposureMul: 1.0 }))
                    }
                    onChange={(e) =>
                      onChangeActorLightOffset((p) => ({
                        ...p,
                        exposureMul: Number(e.target.value),
                      }))
                    }
                  />
                  <input
                    type="range"
                    min={-0.5}
                    max={0.5}
                    step={0.02}
                    value={activeActor.lightOffset.tempShift}
                    onDoubleClick={() =>
                      onChangeActorLightOffset((p) => ({ ...p, tempShift: 0 }))
                    }
                    onChange={(e) =>
                      onChangeActorLightOffset((p) => ({
                        ...p,
                        tempShift: Number(e.target.value),
                      }))
                    }
                  />
                </div>
              </div>
            </div>
          )}

          <button className="btn btn-block" onClick={() => setSubStep('light')}>
            色彩咬合完成 → 下一步：立体受光与阴影
          </button>
        </section>
      )}

      {/* STAGE 2: 3D Directional Key Light + Secondary 3D Fill/Face Light + Rim + Shadow Split + Cast Shadow */}
      {subStep === 'light' && (
        <section className="panel-card">
          <div className="card-title">
            <span className="card-title-left">
              <Sun size={14} />
              主光方向球 &amp; 环境阴影
            </span>
            <input
              type="color"
              title="主光源颜色"
              value={relighting.sunKeyColor}
              onChange={(e) => onChangeRelighting((p) => ({ ...p, sunKeyColor: e.target.value }))}
              style={{
                width: 24,
                height: 20,
                padding: 0,
                border: '1px solid rgba(15,23,42,0.18)',
                borderRadius: 4,
                cursor: 'pointer',
                background: 'transparent',
              }}
            />
          </div>

          <LightBallWidget
            azimuthDeg={relighting.lightAzimuthDeg}
            elevationDeg={relighting.lightElevationDeg}
            skyColor={relighting.sunKeyColor}
            groundColor={relighting.groundBounceColor}
            shadowTintColor={relighting.shadowTintColor}
            haloColor={relighting.haloColor}
            variant="key"
            intensity={relighting.keyLightIntensity ?? 1.0}
            onChange={(az, el) =>
              onChangeRelighting((p) => ({
                ...p,
                lightAzimuthDeg: az,
                lightElevationDeg: el,
              }))
            }
          />

          <ProSlider
            label="主光源强弱 (Key 亮度)"
            tip="直接控制主光源本身的照射强度：调低适合阴天/暗夜，调高适合阳光直射或强路灯"
            valueText={`${Math.round((relighting.keyLightIntensity ?? 1.0) * 100)}%`}
            value={relighting.keyLightIntensity ?? 1.0}
            defaultValue={1.0}
            min={0}
            max={2.0}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, keyLightIntensity: v }))}
          />

          <ProSlider
            label="受光面/背光面明暗反差"
            tip="控制背光阴影的深浅反差；调低更柔和通透，调高立体感更强"
            valueText={`${Math.round(relighting.directionalShadeStrength * 100)}%`}
            value={relighting.directionalShadeStrength}
            defaultValue={0.48}
            min={0}
            max={1}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, directionalShadeStrength: v }))}
          />

          <ProSlider
            label="明暗交界暖透光 (肤色不显脏)"
            tip="模仿皮肤与发丝的次表面散射：在亮暗交界线上透出柔和暖橘色，避免暗部发灰显脏"
            valueText={`${Math.round(relighting.sssWarmth * 100)}%`}
            value={relighting.sssWarmth}
            defaultValue={0.38}
            min={0}
            max={1}
            step={0.02}
            onChange={(v) => onChangeRelighting((p) => ({ ...p, sssWarmth: v }))}
          />

          {/* Secondary 3D Fill / Face Light with identical 3D Light Ball control */}
          <div className="sub-feature-box">
            <div className="card-title">
              <label className="toggle-row" style={{ gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={relighting.fillLightEnabled ?? false}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, fillLightEnabled: e.target.checked }))
                  }
                />
                <span style={{ fontWeight: 700, fontSize: 12 }}>副光源 / 面部补光 (3D 光球)</span>
              </label>
              <input
                type="color"
                title="副光源颜色"
                value={relighting.fillLightColor ?? '#fff4e2'}
                onChange={(e) =>
                  onChangeRelighting((p) => ({ ...p, fillLightColor: e.target.value }))
                }
                style={{
                  width: 24,
                  height: 20,
                  padding: 0,
                  border: '1px solid rgba(15,23,42,0.18)',
                  borderRadius: 4,
                  cursor: 'pointer',
                  background: 'transparent',
                }}
              />
            </div>

            {relighting.fillLightEnabled ? (
              <>
                <LightBallWidget
                  azimuthDeg={relighting.fillLightAzimuthDeg ?? -28}
                  elevationDeg={relighting.fillLightElevationDeg ?? 18}
                  skyColor={relighting.fillLightColor ?? '#fff4e2'}
                  groundColor={relighting.groundBounceColor}
                  shadowTintColor={relighting.shadowTintColor}
                  haloColor={relighting.fillLightColor ?? '#fff4e2'}
                  variant="fill"
                  intensity={relighting.fillLightIntensity ?? 0.55}
                  onChange={(az, el) =>
                    onChangeRelighting((p) => ({
                      ...p,
                      fillLightAzimuthDeg: az,
                      fillLightElevationDeg: el,
                    }))
                  }
                />

                <ProSlider
                  label="副光源强弱 (补光亮度)"
                  tip="独立控制副光源照射强度；暗夜或逆光时用来柔和提亮面部且不糊线稿"
                  valueText={`${Math.round((relighting.fillLightIntensity ?? 0.55) * 100)}%`}
                  value={relighting.fillLightIntensity ?? 0.55}
                  defaultValue={0.55}
                  min={0}
                  max={1.6}
                  step={0.02}
                  onChange={(v) => onChangeRelighting((p) => ({ ...p, fillLightIntensity: v }))}
                />

                <ProSlider
                  label="面部聚焦 (全身 ↔ 面部面光)"
                  tip="0% 均匀补亮全身；调高则像影视柔光面灯一样优先照亮脸部与上半身"
                  valueText={`${Math.round((relighting.fillLightFaceFocus ?? 0.55) * 100)}%`}
                  value={relighting.fillLightFaceFocus ?? 0.55}
                  defaultValue={0.55}
                  min={0}
                  max={1}
                  step={0.02}
                  onChange={(v) => onChangeRelighting((p) => ({ ...p, fillLightFaceFocus: v }))}
                />

                <div className="preset-row" style={{ marginTop: 4 }}>
                  {[
                    { label: '柔白面光', hex: '#fff4e2' },
                    { label: '暖摊位灯', hex: '#ffd596' },
                    { label: '粉暖美颜', hex: '#ffe2d9' },
                    { label: '冷月光', hex: '#cce8ff' },
                  ].map((c) => (
                    <button
                      key={c.label}
                      className={`chip ${
                        (relighting.fillLightColor ?? '#fff4e2').toLowerCase() === c.hex
                          ? 'active'
                          : ''
                      }`}
                      onClick={() =>
                        onChangeRelighting((p) => ({ ...p, fillLightColor: c.hex }))
                      }
                    >
                      <span
                        style={{
                          display: 'inline-block',
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: c.hex,
                          border: '1px solid rgba(15,23,42,0.22)',
                          marginRight: 4,
                          verticalAlign: 'middle',
                        }}
                      />
                      {c.label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <p className="card-hint">
                逆光或夜景脸偏暗时开启，可像主光球一样拖出第二盏面部补光灯。
              </p>
            )}
          </div>

          {/* Configurable Edge Rim Light (轮廓光: 位置/角度/宽度/柔和度/颜色) */}
          <div className="sub-feature-box">
            <div className="card-title">
              <span style={{ fontWeight: 700, fontSize: 12 }}>边缘轮廓光 (Rim Light)</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="color"
                  title="轮廓光颜色"
                  value={relighting.rimLightColor ?? '#fff6e3'}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, rimLightColor: e.target.value }))
                  }
                  style={{
                    width: 24,
                    height: 20,
                    padding: 0,
                    border: '1px solid rgba(15,23,42,0.18)',
                    borderRadius: 4,
                    cursor: 'pointer',
                    background: 'transparent',
                  }}
                />
                <label className="toggle-row" style={{ gap: 4, margin: 0, fontSize: 11 }}>
                  <input
                    type="checkbox"
                    checked={relighting.rimLightFollowMain ?? true}
                    onChange={(e) =>
                      onChangeRelighting((p) => ({
                        ...p,
                        rimLightFollowMain: e.target.checked,
                      }))
                    }
                  />
                  <span>跟随主光</span>
                </label>
              </div>
            </div>

            <ProSlider
              label="轮廓光强度"
              tip="沿人物头发与衣物边缘勾勒高光轮廓；拉高可快速分离人物与复杂背景"
              valueText={`${Math.round(relighting.rimLightStrength * 100)}%`}
              value={relighting.rimLightStrength}
              defaultValue={0.26}
              min={0}
              max={1.4}
              step={0.02}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, rimLightStrength: v }))}
            />

            {relighting.rimLightStrength > 0.005 && (
              <>
                <div className="preset-row" style={{ marginBottom: 6 }}>
                  {[
                    { label: '头顶', deg: 0, spread: 130 },
                    { label: '左上', deg: -55, spread: 140 },
                    { label: '右上', deg: 55, spread: 140 },
                    { label: '左侧', deg: -90, spread: 135 },
                    { label: '右侧', deg: 90, spread: 135 },
                    { label: '全圈逆光', deg: 0, spread: 360 },
                  ].map((p) => {
                    const active =
                      !(relighting.rimLightFollowMain ?? true) &&
                      Math.abs((relighting.rimLightAngleDeg ?? 35) - p.deg) < 6 &&
                      Math.abs((relighting.rimLightSpreadDeg ?? 150) - p.spread) < 15;
                    return (
                      <button
                        key={p.label}
                        className={`chip ${active ? 'active' : ''}`}
                        onClick={() =>
                          onChangeRelighting((prev) => ({
                            ...prev,
                            rimLightFollowMain: false,
                            rimLightAngleDeg: p.deg,
                            rimLightSpreadDeg: p.spread,
                          }))
                        }
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>

                {!(relighting.rimLightFollowMain ?? true) && (
                  <ProSlider
                    label="轮廓光位置角度"
                    tip="0° 为头顶正上，+90° 为右侧轮廓，-90° 为左侧轮廓，±180° 为底部轮廓"
                    valueText={`${(relighting.rimLightAngleDeg ?? 35) > 0 ? '+' : ''}${Math.round(
                      relighting.rimLightAngleDeg ?? 35
                    )}°`}
                    value={relighting.rimLightAngleDeg ?? 35}
                    defaultValue={35}
                    min={-180}
                    max={180}
                    step={5}
                    onChange={(v) =>
                      onChangeRelighting((p) => ({
                        ...p,
                        rimLightFollowMain: false,
                        rimLightAngleDeg: v,
                      }))
                    }
                  />
                )}

                <ProSlider
                  label="受光角度范围 (包覆大小)"
                  tip="控制轮廓光绕身体包裹的角度大小：小角度只点亮单侧肩/发，360° 为整圈逆光边"
                  valueText={`${Math.round(relighting.rimLightSpreadDeg ?? 150)}°`}
                  value={relighting.rimLightSpreadDeg ?? 150}
                  defaultValue={150}
                  min={30}
                  max={360}
                  step={5}
                  onChange={(v) => onChangeRelighting((p) => ({ ...p, rimLightSpreadDeg: v }))}
                />

                <div className="field-row">
                  <div className="field-label">
                    <span
                      className="pro-label-wrap"
                      title="左滑块控制轮廓光带粗细（像素），右滑块控制硬边赛璐璐切光 ↔ 柔光羽化"
                    >
                      边缘宽度 / 柔和度
                      <HelpCircle size={11} className="tip-icon" />
                    </span>
                    <span className="field-value">
                      {(relighting.rimLightWidthPx ?? 6).toFixed(0)}px ·{' '}
                      {Math.round((relighting.rimLightSoftness ?? 0.45) * 100)}%
                    </span>
                  </div>
                  <div className="dual-slider">
                    <input
                      type="range"
                      min={1}
                      max={24}
                      step={0.5}
                      value={relighting.rimLightWidthPx ?? 6}
                      onDoubleClick={() =>
                        onChangeRelighting((p) => ({ ...p, rimLightWidthPx: 6 }))
                      }
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          rimLightWidthPx: Number(e.target.value),
                        }))
                      }
                    />
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={relighting.rimLightSoftness ?? 0.45}
                      onDoubleClick={() =>
                        onChangeRelighting((p) => ({ ...p, rimLightSoftness: 0.45 }))
                      }
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          rimLightSoftness: Number(e.target.value),
                        }))
                      }
                    />
                  </div>
                </div>

                <div className="preset-row" style={{ marginTop: 4 }}>
                  {[
                    { label: '柔白', hex: '#fff6e3' },
                    { label: '暖路灯', hex: '#ffd08a' },
                    { label: '夕阳橘', hex: '#ff9d66' },
                    { label: '冷月光', hex: '#d4ecff' },
                    { label: '霓虹青', hex: '#7ce8ff' },
                  ].map((c) => (
                    <button
                      key={c.label}
                      className={`chip ${
                        (relighting.rimLightColor ?? '#fff6e3').toLowerCase() === c.hex
                          ? 'active'
                          : ''
                      }`}
                      onClick={() =>
                        onChangeRelighting((p) => ({ ...p, rimLightColor: c.hex }))
                      }
                    >
                      <span
                        style={{
                          display: 'inline-block',
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: c.hex,
                          border: '1px solid rgba(15,23,42,0.22)',
                          marginRight: 4,
                          verticalAlign: 'middle',
                        }}
                      />
                      {c.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Interactive On-Canvas Environment Shadow Split Line */}
          <div className="sub-feature-box">
            <div className="card-title">
              <label className="toggle-row" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={relighting.shadowSplitEnabled}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, shadowSplitEnabled: e.target.checked }))
                  }
                />
                <span style={{ fontWeight: 700, fontSize: 12 }}>屋檐 / 墙影切分线 (画布直拖)</span>
              </label>
              {relighting.shadowSplitEnabled && (
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    onChangeRelighting((p) => ({ ...p, shadowSplitInvert: !p.shadowSplitInvert }))
                  }
                  title="一键对调阳光区与阴影区"
                >
                  <FlipHorizontal size={12} />
                  翻转
                </button>
              )}
            </div>

            {relighting.shadowSplitEnabled ? (
              <>
                <p className="card-hint">
                  在画面上拖<strong>黄色虚线两端点</strong>贴合建筑/屋檐阴影边界，做出半身阴影、半身直射阳光效果。
                </p>
                <div className="field-row">
                  <div className="field-label">
                    <span>阴影深度 / 交界柔和度</span>
                    <span className="field-value">
                      {Math.round(relighting.shadowSplitStrength * 100)}% ·{' '}
                      {Math.round(relighting.shadowSplitSoftness * 100)}%
                    </span>
                  </div>
                  <div className="dual-slider">
                    <input
                      type="range"
                      min={0.1}
                      max={1.0}
                      step={0.02}
                      value={relighting.shadowSplitStrength}
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          shadowSplitStrength: Number(e.target.value),
                        }))
                      }
                    />
                    <input
                      type="range"
                      min={0.02}
                      max={1.0}
                      step={0.02}
                      value={relighting.shadowSplitSoftness}
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          shadowSplitSoftness: Number(e.target.value),
                        }))
                      }
                    />
                  </div>
                </div>
                <ProSlider
                  label="向阳侧阳光提亮"
                  tip="单独提亮落在阳光区里的那半边身体，拉大屋檐内外的光比"
                  valueText={`+${Math.round(relighting.shadowSplitSunBoost * 100)}%`}
                  value={relighting.shadowSplitSunBoost}
                  defaultValue={0.45}
                  min={0}
                  max={1.0}
                  step={0.02}
                  onChange={(v) => onChangeRelighting((p) => ({ ...p, shadowSplitSunBoost: v }))}
                />
              </>
            ) : (
              <p className="card-hint">
                人物站在走廊/屋檐/门框交界处时打开，可拉出真实斜切明暗线。
              </p>
            )}
          </div>

          <div className="field-row">
            <div className="field-label">
              <span
                className="pro-label-wrap"
                title="投射在地面或楼梯斜坡上的人物轮廓影；大晴天影子深且锐，阴天浅且糊"
              >
                地面投影浓度 / 边缘柔度
                <HelpCircle size={11} className="tip-icon" />
              </span>
              <span className="field-value">
                {Math.round(relighting.castShadowOpacity * 100)}% ·{' '}
                {Math.round(relighting.castShadowSoftness * 100)}%
              </span>
            </div>
            <div className="dual-slider">
              <input
                type="range"
                min={0}
                max={0.85}
                step={0.02}
                value={relighting.castShadowEnabled ? relighting.castShadowOpacity : 0}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onChangeRelighting((p) => ({
                    ...p,
                    castShadowEnabled: val > 0.01,
                    castShadowOpacity: val,
                  }));
                }}
              />
              <input
                type="range"
                min={0.05}
                max={1.0}
                step={0.02}
                value={relighting.castShadowSoftness}
                onChange={(e) =>
                  onChangeRelighting((p) => ({
                    ...p,
                    castShadowSoftness: Number(e.target.value),
                  }))
                }
              />
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <label className="toggle-row" style={{ gap: 5 }} title="雨后路面/光滑地砖上的脚下微弱倒影">
              <input
                type="checkbox"
                checked={relighting.reflectionEnabled}
                onChange={(e) =>
                  onChangeRelighting((p) => ({ ...p, reflectionEnabled: e.target.checked }))
                }
              />
              <span>湿地面倒影</span>
            </label>
            <div className="preset-chips" style={{ justifyContent: 'flex-end' }}>
              {GOBO_OPTIONS.map((g) => (
                <button
                  key={g.id}
                  className={`chip ${relighting.goboPattern === g.id ? 'active' : ''}`}
                  onClick={() => onChangeRelighting((p) => ({ ...p, goboPattern: g.id }))}
                >
                  {g.label}
                </button>
              ))}
            </div>
          </div>

          <button className="btn btn-block" onClick={() => setSubStep('optics')}>
            受光完成 → 下一步：镜头光学与全局焊死
          </button>
        </section>
      )}

      {/* STAGE 3: Background-Aware Light Wrap + Physical Bokeh DoF + Global Finishing */}
      {subStep === 'optics' && (
        <>
          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left">
                <Sparkles size={14} />
                背景感知溢光 &amp; 人景全局焊死
              </span>
            </div>

            <ProSlider
              label="人物边缘模糊 (虚化轮廓融背景)"
              tip="仅对人物外轮廓边缘进行光学高斯模糊（脸部五官与衣纹细节保持清晰），消除生硬抠图感，让边缘自然融入实拍背景"
              valueText={`${relighting.edgeFeatherPx.toFixed(1)} px`}
              value={relighting.edgeFeatherPx}
              defaultValue={0.9}
              min={0}
              max={24.0}
              step={0.1}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, edgeFeatherPx: v }))}
            />

            <ProSlider
              label="逆光边缘溢光 (黑柔轮廓)"
              tip="模拟强背景光绕过发丝与肩膀的柔和光边；背后是暗屋檐/黑柱时自动熄灭，绝不泛白边"
              valueText={`${Math.round(haloMacro * 100)}%`}
              value={haloMacro}
              defaultValue={0.26}
              min={0}
              max={1}
              step={0.02}
              onChange={setHaloMacro}
            />

            <ProSlider
              label="暗背景屏蔽阈值"
              tip="越高越挑剔（只有极亮天空/反光才触发溢光）；如果暗墙边仍有微弱亮边，往右拉高此项"
              valueText={`${Math.round(relighting.lightWrapThreshold * 100)}%`}
              value={relighting.lightWrapThreshold}
              defaultValue={0.56}
              min={0.15}
              max={0.85}
              step={0.02}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, lightWrapThreshold: v }))}
            />

            <hr className="panel-divider" />

            <div className="field-row">
              <div className="field-label">
                <span
                  className="pro-label-wrap"
                  title="人物和实拍背景合并后一起过一遍统一胶片调色，让两层共享同一套色彩曲线，瞬间焊死"
                >
                  全画面统一胶片风格 (人景焊死)
                  <HelpCircle size={11} className="tip-icon" />
                </span>
                <span className="field-value">
                  {relighting.globalGradePreset === 'none'
                    ? '关闭'
                    : `${Math.round(relighting.globalGradeStrength * 100)}%`}
                </span>
              </div>
              <div className="preset-chips">
                {GLOBAL_GRADE_OPTIONS.map((g) => (
                  <button
                    key={g.id}
                    className={`chip ${relighting.globalGradePreset === g.id ? 'active' : ''}`}
                    onClick={() =>
                      onChangeRelighting((p) => ({ ...p, globalGradePreset: g.id }))
                    }
                  >
                    {g.label}
                  </button>
                ))}
              </div>
              {relighting.globalGradePreset !== 'none' && (
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={relighting.globalGradeStrength}
                  onDoubleClick={() =>
                    onChangeRelighting((p) => ({ ...p, globalGradeStrength: 0.45 }))
                  }
                  onChange={(e) =>
                    onChangeRelighting((p) => ({
                      ...p,
                      globalGradeStrength: Number(e.target.value),
                    }))
                  }
                />
              )}
            </div>

            <div className="sub-feature-box">
              <div className="card-title">
                <label className="toggle-row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={relighting.lensFlareEnabled}
                    onChange={(e) =>
                      onChangeRelighting((p) => ({ ...p, lensFlareEnabled: e.target.checked }))
                    }
                  />
                  <span style={{ fontWeight: 700, fontSize: 12 }}>
                    横跨人景太阳炫光 (画布拖太阳点)
                  </span>
                </label>
                {relighting.lensFlareEnabled && (
                  <input
                    type="color"
                    className="color-input"
                    title="炫光色温"
                    value={relighting.lensFlareColor}
                    onChange={(e) =>
                      onChangeRelighting((p) => ({ ...p, lensFlareColor: e.target.value }))
                    }
                  />
                )}
              </div>
              {relighting.lensFlareEnabled && (
                <div className="field-row">
                  <div className="field-label">
                    <span>炫光强度 / 光学暗角</span>
                    <span className="field-value">
                      {Math.round(relighting.lensFlareStrength * 100)}% ·{' '}
                      {Math.round(relighting.globalVignette * 100)}%
                    </span>
                  </div>
                  <div className="dual-slider">
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={relighting.lensFlareStrength}
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          lensFlareStrength: Number(e.target.value),
                        }))
                      }
                    />
                    <input
                      type="range"
                      min={0}
                      max={0.75}
                      step={0.02}
                      value={relighting.globalVignette}
                      onChange={(e) =>
                        onChangeRelighting((p) => ({
                          ...p,
                          globalVignette: Number(e.target.value),
                        }))
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left">
                <Camera size={14} />
                物理镜头景深虚化
              </span>
              <label className="toggle-row" style={{ gap: 5, fontSize: 11.5 }}>
                <span>开启</span>
                <input
                  type="checkbox"
                  checked={relighting.bgBlurEnabled}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, bgBlurEnabled: e.target.checked }))
                  }
                />
              </label>
            </div>

            {relighting.bgBlurEnabled ? (
              <>
                <div className="file-meta" style={{ background: '#f0f9ff', borderColor: '#bae6fd' }}>
                  <strong>
                    {focal35mm.toFixed(0)}mm f/{relighting.dofFNumber.toFixed(1)}
                  </strong>{' '}
                  · 对焦 <strong>{focusDistM.toFixed(1)}m</strong> · 远景散景半径{' '}
                  <strong>{farCoCRadiusPx.toFixed(1)}px</strong>
                  {usingDepthDof ? ` · AI深度 (${depthMap.farMeters.toFixed(0)}m)` : ''}
                </div>

                <div className="preset-chips">
                  {F_STOP_PRESETS.map((fn) => (
                    <button
                      key={fn}
                      className={`chip ${Math.abs(relighting.dofFNumber - fn) < 0.08 ? 'active' : ''}`}
                      onClick={() => onChangeRelighting((p) => ({ ...p, dofFNumber: fn }))}
                    >
                      f/{fn.toFixed(1)}
                    </button>
                  ))}
                </div>

                <div className="preset-chips">
                  {dofModels.map((m) => (
                    <button
                      key={m.id}
                      className={`chip ${relighting.dofSceneModel === m.id ? 'active' : ''}`}
                      onClick={() => onChangeRelighting((p) => ({ ...p, dofSceneModel: m.id }))}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <p className="card-hint">
                按真实薄透镜弥散圆公式虚化：脚底合焦锐利，前景与远景自然渐进散景。导入 AI 深度图后可实现逐像素真实景深。
              </p>
            )}
          </section>
        </>
      )}

      {/* 4. Collapsed Pro Fine-Tune Drawer */}
      <section className="panel-card">
        <button className="accordion-head" onClick={() => setShowAdvanced((v) => !v)}>
          <span className="card-title-left">
            <SlidersHorizontal size={14} />
            进阶精修 (质感做旧 / 肤色保护 / 颜色拾取 / 画幅)
          </span>
          {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>

        {showAdvanced && (
          <div className="accordion-body">
            <div className="color-row">
              <span style={{ fontSize: 11.5, color: 'var(--text-sub)' }}>
                主光 / 天光 / 地反 / 冷影 / 黑位
              </span>
              <div className="color-picker-wrap">
                <input
                  type="color"
                  className="color-input"
                  title="太阳/主光暖色"
                  value={relighting.sunKeyColor}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, sunKeyColor: e.target.value }))
                  }
                />
                <input
                  type="color"
                  className="color-input"
                  title="顶部天空/天花板染色"
                  value={relighting.skyColor}
                  onChange={(e) => onChangeRelighting((p) => ({ ...p, skyColor: e.target.value }))}
                />
                <input
                  type="color"
                  className="color-input"
                  title="脚下地面反光色"
                  value={relighting.groundBounceColor}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, groundBounceColor: e.target.value }))
                  }
                />
                <input
                  type="color"
                  className="color-input"
                  title="背光阴影冷补色"
                  value={relighting.shadowTintColor}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, shadowTintColor: e.target.value }))
                  }
                />
                <input
                  type="color"
                  className="color-input"
                  title="底片暗部黑位底色"
                  value={relighting.blackLiftColor}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({ ...p, blackLiftColor: e.target.value }))
                  }
                />
              </div>
            </div>

            <ProSlider
              label="光学抗锯齿柔化 (全局镜头锐度)"
              tip="在硬件 Mipmap+RGSS 超采样抗锯齿基础上，轻度柔化二次元整体线条以匹配真实手机/相机镜头质感（0 为最清晰）"
              valueText={`${relighting.softnessPx.toFixed(2)} px`}
              value={relighting.softnessPx}
              defaultValue={0.28}
              min={0}
              max={1.8}
              step={0.04}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, softnessPx: v }))}
            />

            <ProSlider
              label="人物边缘模糊 (快捷同步)"
              tip="与「③ 镜头焊死 → 人物边缘模糊」联动，仅虚化外轮廓边缘，不影响脸部清晰度"
              valueText={`${relighting.edgeFeatherPx.toFixed(1)} px`}
              value={relighting.edgeFeatherPx}
              defaultValue={0.9}
              min={0}
              max={24.0}
              step={0.1}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, edgeFeatherPx: v }))}
            />

            <ProSlider
              label="镜头紫边色差 (去数码矢量感)"
              tip="模仿手机/单反镜头在高反差边缘的极微弱红蓝错位，增加实拍光学质感"
              valueText={`${Math.round(relighting.chromaticAberration * 100)}%`}
              value={relighting.chromaticAberration}
              defaultValue={0.18}
              min={0}
              max={1.0}
              step={0.02}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, chromaticAberration: v }))}
            />

            <ProSlider
              label="暗部 CMOS 胶片颗粒"
              tip="只在暗部叠加真实相机彩噪，让干净的二次元色块和实拍画面颗粒度一致"
              valueText={`${Math.round(relighting.grainStrength * 1000)}‰`}
              value={relighting.grainStrength}
              defaultValue={0.016}
              min={0}
              max={0.08}
              step={0.002}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, grainStrength: v }))}
            />

            <ProSlider
              label="肤色血色保护"
              tip="防止绿树林、冷蓝阴天把人物脸部皮肤染灰染绿"
              valueText={`${Math.round(relighting.skinProtectStrength * 100)}%`}
              value={relighting.skinProtectStrength}
              defaultValue={0.68}
              min={0}
              max={1}
              step={0.05}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, skinProtectStrength: v }))}
            />

            <ProSlider
              label="环境染色 / 脚下地反光"
              tip="顶部天光和脚下地面反射颜色轻度染到衣物上"
              valueText={`${Math.round(relighting.ambientStrength * 100)}%`}
              value={relighting.ambientStrength}
              defaultValue={0.2}
              min={0}
              max={0.65}
              step={0.02}
              onChange={(v) =>
                onChangeRelighting((p) => ({
                  ...p,
                  ambientStrength: v,
                  groundBounceStrength: Number(Math.min(0.7, v * 1.1).toFixed(2)),
                }))
              }
            />

            <ProSlider
              label="全局光学暗角 (Vignette)"
              tip="轻微压暗画面四角，把视觉重心聚拢到人物身上"
              valueText={`${Math.round(relighting.globalVignette * 100)}%`}
              value={relighting.globalVignette}
              defaultValue={0.12}
              min={0}
              max={0.75}
              step={0.02}
              onChange={(v) => onChangeRelighting((p) => ({ ...p, globalVignette: v }))}
            />

            <label className="toggle-row">
              <span>真实鞋底贴地阴影</span>
              <input
                type="checkbox"
                checked={character.showContactShadow}
                onChange={(e) =>
                  onChangeActorTransform((p) => ({ ...p, showContactShadow: e.target.checked }))
                }
              />
            </label>

            {character.showContactShadow && (
              <ProSlider
                label="鞋底接触影浓度"
                tip="鞋底挨着地面的那一毫米必须够黑，才不会觉得人飘在空中"
                valueText={`${Math.round(character.contactShadowOpacity * 100)}%`}
                value={character.contactShadowOpacity}
                defaultValue={0.42}
                min={0}
                max={0.9}
                step={0.02}
                onChange={(v) =>
                  onChangeActorTransform((p) => ({ ...p, contactShadowOpacity: v }))
                }
              />
            )}

            {relighting.reflectionEnabled && (
              <div className="field-row">
                <div className="field-label">
                  <span>湿地面倒影浓度 / 纵深模糊</span>
                  <span className="field-value">
                    {Math.round(relighting.reflectionOpacity * 100)}% ·{' '}
                    {relighting.reflectionBlurPx.toFixed(1)}px
                  </span>
                </div>
                <div className="dual-slider">
                  <input
                    type="range"
                    min={0.05}
                    max={0.65}
                    step={0.02}
                    value={relighting.reflectionOpacity}
                    onChange={(e) =>
                      onChangeRelighting((p) => ({
                        ...p,
                        reflectionOpacity: Number(e.target.value),
                      }))
                    }
                  />
                  <input
                    type="range"
                    min={1}
                    max={14}
                    step={0.5}
                    value={relighting.reflectionBlurPx}
                    onChange={(e) =>
                      onChangeRelighting((p) => ({
                        ...p,
                        reflectionBlurPx: Number(e.target.value),
                      }))
                    }
                  />
                </div>
              </div>
            )}

            {relighting.bgBlurEnabled && (
              <div className="field-row">
                <div className="field-label">
                  <span>相机画幅传感器 &amp; 散景高光光斑</span>
                  <span className="field-value">
                    {Math.round(relighting.dofBokehHighlight * 100)}%
                  </span>
                </div>
                <div className="preset-chips">
                  {SENSOR_OPTIONS.map((s) => (
                    <button
                      key={s.id}
                      className={`chip ${relighting.dofSensorFormat === s.id ? 'active' : ''}`}
                      onClick={() =>
                        onChangeRelighting((p) => ({ ...p, dofSensorFormat: s.id }))
                      }
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={relighting.dofBokehHighlight}
                  onChange={(e) =>
                    onChangeRelighting((p) => ({
                      ...p,
                      dofBokehHighlight: Number(e.target.value),
                    }))
                  }
                />
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
