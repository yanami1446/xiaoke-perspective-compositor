import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Compass,
  Copy,
  Cpu,
  Crop,
  Download,
  Eye,
  EyeOff,
  Film,
  FolderOpen,
  Grid,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Plus,
  Redo2,
  RotateCcw,
  Ruler,
  Save,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Undo2,
  User,
} from 'lucide-react';
import { AiModal } from './components/AiModal';
import { ExportModal } from './components/ExportModal';
import { LayerAdjustPanel, type LayerAdjustTarget } from './components/LayerAdjustPanel';
import { LightingPanel } from './components/LightingPanel';
import { TimelineBar, type TimelineBarHandle } from './components/TimelineBar';
import { ViewportCanvas, type ViewportHandle } from './components/ViewportCanvas';
import { measureAlphaBoundsFromSource, measureVideoAlphaBounds } from './math/alphaBounds';
import { CROP_PRESETS, createDefaultCrop, fitCropToAspect } from './math/crop';
import { solvePerspectiveFromDepthImage } from './math/depthPerspective';
import { sampleEnvironmentLighting, scanVideoDynamicLighting } from './math/envSampler';
import {
  cancelColmapSfmJob,
  loadAiConfig,
  pollColmapSfmJob,
  requestAiDepthMap,
  startColmapSfmJob,
} from './services/aiBridge';
import { readExifFocalLength35mm } from './math/exif';
import {
  evaluateActorsAtTime,
  evaluateCameraAtTime,
  evaluateLightingAtTime,
  extractLightingKeyframePatch,
  getActorOpacityKeyframes,
  getKeyframeSnapEps,
  hasCharacterPoseFieldChanged,
  hasLightingKeyframeFieldChanged,
} from './math/keyframes';
import {
  createDefaultLayerAdjustments,
  isLayerAdjustmentsActive,
  normalizeLayerAdjustments,
} from './math/layerAdjustments';
import {
  getCameraPosition,
  getGroundElevationAt,
  screenToGroundPlane,
  worldToScreen,
} from './math/perspective';
import {
  createDefaultWorldAlign,
  evaluateSceneCameraAtTime,
  normalizeWorldAlign,
} from './math/sceneCamera';
import { createBuiltInCorridorScene } from './math/sampleBg';
import {
  BG_TRACK_ID,
  clampClipsToDuration,
  computeClipEffectiveOpacity,
  computeClipMediaTime,
  createDefaultClipsForScene,
  createTimelineClip,
  findActiveClipAtTime,
  normalizeTimelineClip,
} from './math/timelineClips';
import type {
  ActorItem,
  CalibrationState,
  CharacterTransform,
  CheckViewMode,
  CompositeSubTab,
  CropSettings,
  DepthMapState,
  LayerColorAdjustments,
  MediaSourceInfo,
  OcclusionState,
  OpacityApplyScope,
  OverlayOptions,
  PreviewQualityMode,
  ProjectFileV1,
  RelightingSettings,
  SceneSolveState,
  SolvedCamera,
  TimelineClip,
  TimelineState,
  WorkflowStep,
  WorldAlignSettings,
} from './types';

function createDefaultCalibration(): CalibrationState {
  return {
    mode: 'one-point',
    xLines: [
      { a: { x: 0.12, y: 0.62 }, b: { x: 0.42, y: 0.56 } },
      { a: { x: 0.14, y: 0.84 }, b: { x: 0.46, y: 0.72 } },
    ],
    zLines: [
      { a: { x: 0.16, y: 0.88 }, b: { x: 0.42, y: 0.55 } },
      { a: { x: 0.84, y: 0.88 }, b: { x: 0.58, y: 0.55 } },
    ],
    rollLine: { a: { x: 0.25, y: 0.5 }, b: { x: 0.75, y: 0.5 } },
    freeHorizonLine: { a: { x: 0.12, y: 0.48 }, b: { x: 0.88, y: 0.48 } },
    useRollLine: false,
    manualRollDeg: 0,
    autoFocalInTwoPoint: true,
    focalLength35mm: 24,
    groundSlopeDeg: 0,
    groundSlopeAzimuthDeg: 0,

    scaleMode: 'vertical-ruler',
    verticalRuler: { a: { x: 0.28, y: 0.74 }, b: { x: 0.28, y: 0.38 } },
    verticalRealMeters: 2.1,
    groundRuler: { a: { x: 0.34, y: 0.78 }, b: { x: 0.66, y: 0.78 } },
    groundRealMeters: 2.8,
    manualCameraHeight: 1.5,
  };
}

function createDefaultCharacter(offsetX = 0.25, offsetZ = -4.8): CharacterTransform {
  return {
    x: offsetX,
    y: 0,
    z: offsetZ,
    heightMeters: 1.6,
    billboardMode: 'cylindrical',
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    flipX: false,
    opacity: 1,
    showContactShadow: true,
    contactShadowOpacity: 0.42,
  };
}

function createDefaultActor(id = 'actor_1', name = '南小科', offsetX = 0.25, offsetZ = -4.8): ActorItem {
  return {
    id,
    name,
    visible: true,
    source: null,
    alphaBounds: null,
    transform: createDefaultCharacter(offsetX, offsetZ),
    lightOffset: { exposureMul: 1.0, tempShift: 0 },
    layerAdjustments: createDefaultLayerAdjustments(),
    opacityScope: 'all',
  };
}

function createDefaultRelighting(): RelightingSettings {
  return {
    enabled: true,
    exposure: 0.96,
    gamma: 1.0,
    contrast: 1.05,
    highlights: 0,
    shadows: 0,
    temperature: 0,
    tint: 0,
    saturation: 0.95,
    highlightCeiling: 0.95,
    skinProtectStrength: 0.68,

    skyColor: '#e6f2fc',
    groundBounceColor: '#c3cfd8',
    ambientColor: '#ebf4fb',
    ambientStrength: 0.2,
    groundBounceStrength: 0.22,
    groundAoStrength: 0.32,
    aerialHazeStrength: 0.14,

    blackLiftColor: '#1c2630',
    blackLiftStrength: 0.2,

    innerGlowStrength: 0.26,
    innerGlowRadiusPx: 14,
    outerHaloStrength: 0.16,
    outerHaloRadiusPx: 12,
    haloColor: '#fff6e8',
    haloUseBgColor: 0.78,
    lightWrapThreshold: 0.56,
    haloDirectionalWeight: 0.32,
    hairTranslucency: 0.58,
    lightWrapStrength: 0.26,
    lightWrapRadiusPx: 6,

    directionalShadeStrength: 0.48,
    keyLightIntensity: 1.0,
    shadowTintColor: '#314966',
    sunKeyColor: '#fff5e0',
    sssWarmth: 0.38,
    fillLightEnabled: false,
    fillLightAzimuthDeg: -28,
    fillLightElevationDeg: 18,
    fillLightIntensity: 0.55,
    fillLightColor: '#fff4e2',
    fillLightFaceFocus: 0.55,
    rimLightStrength: 0.26,
    rimLightFollowMain: true,
    rimLightAngleDeg: 35,
    rimLightSpreadDeg: 150,
    rimLightWidthPx: 6,
    rimLightSoftness: 0.45,
    rimLightColor: '#fff6e3',

    shadowSplitEnabled: false,
    shadowSplitA: { x: 0.42, y: 0.12 },
    shadowSplitB: { x: 0.56, y: 0.88 },
    shadowSplitInvert: false,
    shadowSplitStrength: 0.64,
    shadowSplitSoftness: 0.22,
    shadowSplitSunBoost: 0.45,

    localLightFieldStrength: 0.22,
    goboPattern: 'none',
    goboStrength: 0.38,
    goboScale: 1.0,
    goboAngleDeg: 18,
    goboSoftness: 0.45,

    softnessPx: 0.28,
    edgeFeatherPx: 0.9,
    chromaticAberration: 0.18,
    grainStrength: 0.016,

    globalGradePreset: 'none',
    globalGradeStrength: 0.45,
    globalVignette: 0.12,
    lensFlareEnabled: false,
    lensFlarePos: { x: 0.82, y: 0.16 },
    lensFlareStrength: 0.42,
    lensFlareColor: '#fff3d6',

    bgBlurEnabled: false,
    bgBlurMode: 'auto-distance',
    bgBlurStrengthPx: 10,
    bgBlurFocusDistM: 5.5,
    dofFNumber: 2.0,
    dofSensorFormat: 'full-frame',
    dofSceneModel: 'ground-outdoor',
    dofBokehHighlight: 0.65,
    dofCorridorHalfWidthM: 1.6,
    dofFarWallDistM: 60,

    castShadowEnabled: true,
    lightAzimuthDeg: 38,
    lightElevationDeg: 58,
    castShadowOpacity: 0.36,
    castShadowSoftness: 0.55,
    castShadowColor: '#1e2c3a',
    castShadowMultiply: true,

    reflectionEnabled: false,
    reflectionOpacity: 0.26,
    reflectionBlurPx: 5.5,
    reflectionFade: 0.6,
  };
}

function createDefaultDepthMap(): DepthMapState {
  return {
    enabled: true,
    url: null,
    name: null,
    whiteIsNear: true,
    nearMeters: 1.0,
    farMeters: 25.0,
    autoOcclusionEnabled: true,
    occlusionBiasMeters: 0.0,
    occlusionSoftnessMeters: 0.25,
    useForDof: true,
  };
}

function createDefaultOcclusion(): OcclusionState {
  return {
    enabled: true,
    showOverlayTint: true,
    polygons: [],
    activeId: null,
  };
}

function createDefaultOverlay(): OverlayOptions {
  return {
    showGrid: true,
    gridSizeMeters: 24,
    gridOpacity: 0.65,
    showHorizon: true,
    showVanishingPoints: true,
    showReferencePillar: true,
    showControlLinesInPlaceStep: false,
    showSfmPoints: true,
  };
}

function createDefaultTimeline(): TimelineState {
  return {
    durationSec: 5.0,
    fps: 30,
    easing: 'spline',
    autoKey: false,
    autoUpdateExisting: true,
    cameraKeyframes: [],
    characterKeyframes: [],
    lightingKeyframes: [],
    clips: createDefaultClipsForScene(5.0, '内置楼道场景', [
      { id: 'actor_1', name: '南小科 (主角色)' },
    ]),
  };
}

const LENS_PRESETS = [
  { label: '13mm 超广', mm: 13 },
  { label: '20mm Pocket云台', mm: 20 },
  { label: '24mm 手机主摄', mm: 24 },
  { label: '28mm 竖拍/人文', mm: 28 },
  { label: '35mm 人文', mm: 35 },
  { label: '50mm 标准', mm: 50 },
  { label: '85mm 长焦', mm: 85 },
];

const SLOPE_PRESETS = [
  { label: '平地 0°', deg: 0 },
  { label: '缓上坡 +10°', deg: 10 },
  { label: '常见楼梯 +24°', deg: 24 },
  { label: '下坡 -12°', deg: -12 },
];

const VERTICAL_PRESETS = [
  { label: '课桌 0.75m', m: 0.75 },
  { label: '栏杆 1.10m', m: 1.1 },
  { label: '行人 1.70m', m: 1.7 },
  { label: '门框 2.05m', m: 2.05 },
  { label: '教室门 2.15m', m: 2.15 },
];

const GROUND_PRESETS = [
  { label: '地砖 0.60m', m: 0.6 },
  { label: '大砖 0.80m', m: 0.8 },
  { label: '过道 1.50m', m: 1.5 },
  { label: '楼道宽 2.40m', m: 2.4 },
  { label: '楼道宽 2.80m', m: 2.8 },
];

const HEIGHT_PRESETS = [1.52, 1.58, 1.62, 1.68];

export function App() {
  const viewportRef = useRef<ViewportHandle>(null);
  const timelineBarRef = useRef<TimelineBarHandle>(null);
  const bgFileInputRef = useRef<HTMLInputElement>(null);
  const charFileInputRef = useRef<HTMLInputElement>(null);
  const addActorFileInputRef = useRef<HTMLInputElement>(null);
  const projectFileInputRef = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<WorkflowStep>('perspective');
  const [compositeSubTab, setCompositeSubTab] = useState<CompositeSubTab>('lighting');
  const [isDrawingOcclusion, setIsDrawingOcclusion] = useState(false);
  const isDrawingOcclusionRef = useRef(false);
  isDrawingOcclusionRef.current = isDrawingOcclusion;

  const [calibration, setCalibration] = useState<CalibrationState>(createDefaultCalibration);
  const [actors, setActors] = useState<ActorItem[]>(() => [createDefaultActor()]);
  const [actorElements, setActorElements] = useState<
    Record<string, HTMLImageElement | HTMLVideoElement | null>
  >({});
  const [activeActorId, setActiveActorId] = useState<string>('actor_1');

  const [relighting, setRelighting] = useState<RelightingSettings>(createDefaultRelighting);
  const [bgLayerAdjustments, setBgLayerAdjustments] = useState<LayerColorAdjustments>(
    createDefaultLayerAdjustments
  );
  const [layerAdjustTarget, setLayerAdjustTarget] = useState<LayerAdjustTarget>('actor_1');
  const [depthMap, setDepthMap] = useState<DepthMapState>(createDefaultDepthMap);
  const [depthElement, setDepthElement] = useState<HTMLImageElement | null>(null);
  const [occlusion, setOcclusion] = useState<OcclusionState>(createDefaultOcclusion);
  const [crop, setCrop] = useState<CropSettings>(createDefaultCrop);
  const [overlay, setOverlay] = useState<OverlayOptions>(createDefaultOverlay);
  const [timeline, setTimeline] = useState<TimelineState>(createDefaultTimeline);
  const [currentTime, setCurrentTime] = useState(0);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [checkViewMode, setCheckViewMode] = useState<CheckViewMode>('final');
  const [cameraOverride, setCameraOverride] = useState<SolvedCamera | null>(null);
  const [sceneSolve, setSceneSolve] = useState<SceneSolveState | null>(null);
  const [worldAlign, setWorldAlign] = useState<WorldAlignSettings>(createDefaultWorldAlign);
  const [sfmBusy, setSfmBusy] = useState(false);
  const [sfmProgress, setSfmProgress] = useState(0);
  const [sfmStatus, setSfmStatus] = useState<string | null>(null);
  const sfmJobIdRef = useRef<string | null>(null);
  const sfmCancelRef = useRef(false);
  const [videoTrackBusy, setVideoTrackBusy] = useState(false);
  const [videoTrackStatus, setVideoTrackStatus] = useState<string | null>(null);
  const [depthAutoBusy, setDepthAutoBusy] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // Undo / Redo Snapshot Stack (coalesces rapid slider/canvas drags into 1 clean undo step!)
  interface SceneHistorySnapshot {
    calibration: CalibrationState;
    actors: Array<{
      id: string;
      name: string;
      visible: boolean;
      transform: CharacterTransform;
      lightOffset: ActorItem['lightOffset'];
      layerAdjustments: LayerColorAdjustments;
      opacityScope: OpacityApplyScope;
    }>;
    activeActorId: string;
    relighting: RelightingSettings;
    bgLayerAdjustments: LayerColorAdjustments;
    occlusion: OcclusionState;
    crop: CropSettings;
    timeline: TimelineState;
    worldAlign: WorldAlignSettings;
  }
  const undoStackRef = useRef<SceneHistorySnapshot[]>([]);
  const redoStackRef = useRef<SceneHistorySnapshot[]>([]);
  const lastHistoryPushRef = useRef<{ timeMs: number; key: string }>({ timeMs: 0, key: '' });

  // Hold 'V' key anywhere to instantly compare Original vs Relit
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (
        (e.key === 'v' || e.key === 'V') &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
      ) {
        setCompareOriginal(true);
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === 'v' || e.key === 'V') setCompareOriginal(false);
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
    };
  }, []);

  // Synchronized Refs to avoid stale closures during scrubbing & Auto-Key
  const calibrationRef = useRef(calibration);
  const actorsRef = useRef(actors);
  const activeActorIdRef = useRef(activeActorId);
  const relightingRef = useRef(relighting);
  const bgLayerAdjustmentsRef = useRef(bgLayerAdjustments);
  const occlusionRef = useRef(occlusion);
  const cropRef = useRef(crop);
  const timelineRef = useRef(timeline);
  const currentTimeRef = useRef(currentTime);
  const sceneSolveRef = useRef(sceneSolve);
  const worldAlignRef = useRef(worldAlign);
  calibrationRef.current = calibration;
  actorsRef.current = actors;
  activeActorIdRef.current = activeActorId;
  relightingRef.current = relighting;
  bgLayerAdjustmentsRef.current = bgLayerAdjustments;
  occlusionRef.current = occlusion;
  cropRef.current = crop;
  timelineRef.current = timeline;
  currentTimeRef.current = currentTime;
  sceneSolveRef.current = sceneSolve;
  worldAlignRef.current = worldAlign;

  const activeActor = useMemo(
    () => actors.find((a) => a.id === activeActorId) ?? actors[0],
    [actors, activeActorId]
  );

  const [bgSource, setBgSource] = useState<MediaSourceInfo>({
    name: '内置楼道几何验证场景',
    kind: 'image',
    url: '',
    width: 1600,
    height: 900,
    exifFocal35mm: 24,
  });
  const bgSourceKindRef = useRef(bgSource.kind);
  bgSourceKindRef.current = bgSource.kind;
  const [bgElement, setBgElement] = useState<HTMLImageElement | HTMLVideoElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [previewQuality, setPreviewQuality] = useState<PreviewQualityMode>('auto');
  const [liveFps, setLiveFps] = useState<number | null>(null);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyProgressText, setProxyProgressText] = useState<string | null>(null);
  const [useProxyPreview, setUseProxyPreview] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const bgSourceRef = useRef(bgSource);
  bgSourceRef.current = bgSource;

  const captureHistorySnapshot = useCallback((): SceneHistorySnapshot => {
    return JSON.parse(
      JSON.stringify({
        calibration: calibrationRef.current,
        actors: actorsRef.current.map((a) => ({
          id: a.id,
          name: a.name,
          visible: a.visible,
          transform: a.transform,
          lightOffset: a.lightOffset,
          layerAdjustments: a.layerAdjustments,
          opacityScope: a.opacityScope,
        })),
        activeActorId: activeActorIdRef.current,
        relighting: relightingRef.current,
        bgLayerAdjustments: bgLayerAdjustmentsRef.current,
        occlusion: occlusionRef.current,
        crop: cropRef.current,
        timeline: timelineRef.current,
        worldAlign: worldAlignRef.current,
      })
    );
  }, []);

  const syncHistoryFlags = useCallback(() => {
    setCanUndo(undoStackRef.current.length > 0);
    setCanRedo(redoStackRef.current.length > 0);
  }, []);

  const pushHistorySnapshot = useCallback(
    (coalesceKey?: string) => {
      const now = Date.now();
      if (
        coalesceKey &&
        lastHistoryPushRef.current.key === coalesceKey &&
        now - lastHistoryPushRef.current.timeMs < 650
      ) {
        lastHistoryPushRef.current.timeMs = now;
        return;
      }
      undoStackRef.current.push(captureHistorySnapshot());
      if (undoStackRef.current.length > 60) {
        undoStackRef.current.shift();
      }
      redoStackRef.current = [];
      lastHistoryPushRef.current = { timeMs: now, key: coalesceKey ?? '' };
      syncHistoryFlags();
    },
    [captureHistorySnapshot, syncHistoryFlags]
  );

  const restoreHistorySnapshot = useCallback((snap: SceneHistorySnapshot) => {
    const nextCal: CalibrationState = JSON.parse(JSON.stringify(snap.calibration));
    const currentActors = actorsRef.current;
    const nextActors: ActorItem[] = snap.actors.map((saved, idx) => {
      const match =
        currentActors.find((p) => p.id === saved.id) ?? currentActors[idx] ?? currentActors[0];
      return {
        id: saved.id,
        name: saved.name,
        visible: saved.visible,
        source: match?.source ?? null,
        alphaBounds: match?.alphaBounds ?? null,
        transform: { ...saved.transform },
        lightOffset: { ...saved.lightOffset },
        layerAdjustments: normalizeLayerAdjustments(saved.layerAdjustments),
        opacityScope: saved.opacityScope ?? 'all',
      };
    });
    const nextRel: RelightingSettings = JSON.parse(JSON.stringify(snap.relighting));
    const nextBgAdj: LayerColorAdjustments = normalizeLayerAdjustments(snap.bgLayerAdjustments);
    const nextOcc: OcclusionState = JSON.parse(JSON.stringify(snap.occlusion));
    const nextCrop: CropSettings = JSON.parse(JSON.stringify(snap.crop));
    const nextTl: TimelineState = JSON.parse(JSON.stringify(snap.timeline));
    const nextAlign: WorldAlignSettings = normalizeWorldAlign(snap.worldAlign);

    calibrationRef.current = nextCal;
    actorsRef.current = nextActors;
    activeActorIdRef.current = snap.activeActorId;
    relightingRef.current = nextRel;
    bgLayerAdjustmentsRef.current = nextBgAdj;
    occlusionRef.current = nextOcc;
    cropRef.current = nextCrop;
    timelineRef.current = nextTl;
    worldAlignRef.current = nextAlign;

    setCameraOverride(null);
    setCalibration(nextCal);
    setActors(nextActors);
    setActiveActorId(snap.activeActorId);
    setRelighting(nextRel);
    setBgLayerAdjustments(nextBgAdj);
    setOcclusion(nextOcc);
    setCrop(nextCrop);
    setTimeline(nextTl);
    setWorldAlign(nextAlign);

    if (currentTimeRef.current > nextTl.durationSec) {
      currentTimeRef.current = nextTl.durationSec;
      setCurrentTime(nextTl.durationSec);
    }
  }, []);

  const handleUndo = useCallback(() => {
    if (undoStackRef.current.length === 0) return;
    const prevSnap = undoStackRef.current.pop()!;
    redoStackRef.current.push(captureHistorySnapshot());
    lastHistoryPushRef.current = { timeMs: 0, key: '' };
    restoreHistorySnapshot(prevSnap);
    syncHistoryFlags();
    setStatusMsg(`已撤销（还可撤销 ${undoStackRef.current.length} 步）`);
  }, [captureHistorySnapshot, restoreHistorySnapshot, syncHistoryFlags]);

  const handleRedo = useCallback(() => {
    if (redoStackRef.current.length === 0) return;
    const nextSnap = redoStackRef.current.pop()!;
    undoStackRef.current.push(captureHistorySnapshot());
    lastHistoryPushRef.current = { timeMs: 0, key: '' };
    restoreHistorySnapshot(nextSnap);
    syncHistoryFlags();
    setStatusMsg(`已重做（还可重做 ${redoStackRef.current.length} 步）`);
  }, [captureHistorySnapshot, restoreHistorySnapshot, syncHistoryFlags]);

  // Global Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z Undo & Redo keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          (target.tagName === 'INPUT' &&
            !['range', 'checkbox', 'button'].includes((target as HTMLInputElement).type)))
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const loadBuiltInScene = useCallback(() => {
    const sample = createBuiltInCorridorScene();
    const img = new Image();
    img.onload = () => {
      setBgSource({
        name: '内置楼道几何验证场景 (示例)',
        kind: 'image',
        url: sample.dataUrl,
        width: sample.width,
        height: sample.height,
        exifFocal35mm: 24,
      });
      setBgElement(img);
      setCalibration((prev) => ({
        ...prev,
        ...sample.presetCalibration,
        groundSlopeDeg: 0,
      }));
      setActors((prev) =>
        prev.map((a, idx) =>
          idx === 0 ? { ...a, transform: createDefaultCharacter() } : a
        )
      );
      viewportRef.current?.resetView();
    };
    img.src = sample.dataUrl;
  }, []);

  useEffect(() => {
    loadBuiltInScene();

    const charImg = new Image();
    charImg.crossOrigin = 'anonymous';
    charImg.onload = () => {
      const srcInfo: MediaSourceInfo = {
        name: '南小科默认立绘 (default_character.png)',
        kind: 'image',
        url: './default_character.png',
        width: charImg.naturalWidth,
        height: charImg.naturalHeight,
      };
      const bounds = measureAlphaBoundsFromSource(charImg);
      setActors((prev) =>
        prev.map((a) =>
          a.id === 'actor_1' ? { ...a, source: srcInfo, alphaBounds: bounds } : a
        )
      );
      setActorElements((prev) => ({ ...prev, actor_1: charImg }));
    };
    charImg.src = './default_character.png';
  }, [loadBuiltInScene]);

  const activeBgClip = useMemo(
    () => findActiveClipAtTime(timeline.clips, BG_TRACK_ID, currentTime, timeline.durationSec),
    [timeline.clips, currentTime, timeline.durationSec]
  );

  const bgClipOpacity = useMemo(
    () => (activeBgClip ? computeClipEffectiveOpacity(activeBgClip, currentTime) : 0),
    [activeBgClip, currentTime]
  );

  const activeBgMediaTime = useMemo(
    () =>
      activeBgClip
        ? computeClipMediaTime(activeBgClip, currentTime, bgSource.durationSec)
        : currentTime,
    [activeBgClip, currentTime, bgSource.durationSec]
  );

  // Derived actor list applying Premiere clip gaps & fade-in/out WITHOUT mutating authored actor visibility/opacity!
  const renderedActors = useMemo(() => {
    const clips = timeline.clips;
    if (!clips || clips.length === 0) return actors;
    return actors.map((act) => {
      const clip = findActiveClipAtTime(clips, act.id, currentTime, timeline.durationSec);
      if (!clip) {
        return { ...act, visible: false };
      }
      const clipOp = computeClipEffectiveOpacity(clip, currentTime);
      if (clipOp >= 0.999) return act;
      return {
        ...act,
        visible: act.visible && clipOp > 0.001,
        transform: { ...act.transform, opacity: act.transform.opacity * clipOp },
      };
    });
  }, [actors, timeline.clips, currentTime, timeline.durationSec]);

  const solvedCamera = useMemo(() => {
    if (cameraOverride) return cameraOverride;
    const hasUnified = Boolean(sceneSolve && sceneSolve.enabled && sceneSolve.keyframes.length >= 2);
    return evaluateSceneCameraAtTime({
      time: hasUnified ? activeBgMediaTime : currentTime,
      timelineTime: currentTime,
      sceneSolve,
      worldAlign,
      cameraKeyframes: timeline.cameraKeyframes,
      fallbackCalibration: calibration,
      fallbackOcclusion: occlusion.polygons,
      width: bgSource.width,
      height: bgSource.height,
      easing: timeline.easing,
      fallbackCrop: crop,
    }).solvedCamera;
  }, [
    cameraOverride,
    currentTime,
    activeBgMediaTime,
    sceneSolve,
    worldAlign,
    timeline.cameraKeyframes,
    timeline.easing,
    calibration,
    occlusion.polygons,
    bgSource.width,
    bgSource.height,
    crop,
  ]);

  // Helper: applies clip visibility/fade on top of evaluated actors for live WebGL push
  const applyClipsToActorsForRender = useCallback(
    (t: number, tl: TimelineState, baseActors: ActorItem[]): ActorItem[] => {
      const clips = tl.clips;
      if (!clips || clips.length === 0) return baseActors;
      return baseActors.map((act) => {
        const clip = findActiveClipAtTime(clips, act.id, t, tl.durationSec);
        if (!clip) return { ...act, visible: false };
        const clipOp = computeClipEffectiveOpacity(clip, t);
        if (clipOp >= 0.999) return act;
        return {
          ...act,
          visible: act.visible && clipOp > 0.001,
          transform: { ...act.transform, opacity: act.transform.opacity * clipOp },
        };
      });
    },
    []
  );

  // Sync video elements according to edited Premiere clips (supports splits, trims, gaps, sourceIn, speed & loop!)
  const applyTimeToScene = useCallback(
    (t: number, tl: TimelineState, solveOverride?: SceneSolveState | null, alignOverride?: WorldAlignSettings) => {
      const bgClip = findActiveClipAtTime(tl.clips, BG_TRACK_ID, t, tl.durationSec);
      const bgDur =
        bgElement instanceof HTMLVideoElement && Number.isFinite(bgElement.duration) && bgElement.duration > 0
          ? bgElement.duration
          : bgSourceRef.current.durationSec;
      const bgMediaT = bgClip ? computeClipMediaTime(bgClip, t, bgDur) : t;

      if (bgElement instanceof HTMLVideoElement && Number.isFinite(bgElement.duration) && bgElement.duration > 0) {
        if (bgClip) {
          bgElement.playbackRate = Math.max(0.25, Math.min(4, bgClip.speed));
          if (Math.abs(bgElement.currentTime - bgMediaT) > 0.001) bgElement.currentTime = bgMediaT;
        }
      }
      for (const [actId, el] of Object.entries(actorElements)) {
        if (el instanceof HTMLVideoElement && Number.isFinite(el.duration) && el.duration > 0) {
          const actClip = findActiveClipAtTime(tl.clips, actId, t, tl.durationSec);
          if (actClip) {
            const target = computeClipMediaTime(actClip, t, el.duration);
            el.playbackRate = Math.max(0.25, Math.min(4, actClip.speed));
            if (Math.abs(el.currentTime - target) > 0.005) el.currentTime = target;
          }
        }
      }

      const activeSolve = solveOverride !== undefined ? solveOverride : sceneSolveRef.current;
      const activeAlign = alignOverride ?? worldAlignRef.current;
      const hasUnifiedSolve = Boolean(activeSolve && activeSolve.enabled && activeSolve.keyframes.length >= 2);

      if (tl.cameraKeyframes.length > 0 || hasUnifiedSolve) {
        const camEval = evaluateSceneCameraAtTime({
          time: hasUnifiedSolve ? bgMediaT : t,
          timelineTime: t,
          sceneSolve: activeSolve,
          worldAlign: activeAlign,
          cameraKeyframes: tl.cameraKeyframes,
          fallbackCalibration: calibrationRef.current,
          fallbackOcclusion: occlusionRef.current.polygons,
          width: bgSource.width,
          height: bgSource.height,
          easing: tl.easing,
          fallbackCrop: cropRef.current,
        });
        if (!hasUnifiedSolve && tl.cameraKeyframes.length > 0) {
          calibrationRef.current = camEval.calibration;
          setCalibration(camEval.calibration);
        }
        if (tl.cameraKeyframes.length > 0) {
          const nextOcc = { ...occlusionRef.current, polygons: camEval.occlusionPolygons };
          occlusionRef.current = nextOcc;
          setOcclusion(nextOcc);
        }
        setCameraOverride(camEval.solvedCamera);
      } else {
        setCameraOverride(null);
      }

      if (tl.characterKeyframes.length > 0) {
        const evalActors = evaluateActorsAtTime(
          t,
          tl.characterKeyframes,
          actorsRef.current,
          tl.easing
        );
        actorsRef.current = evalActors;
        setActors(evalActors);
      }

      if (tl.lightingKeyframes.length > 0 || tl.characterKeyframes.some((k) => k.relightingPatch)) {
        const evalRel = evaluateLightingAtTime(
          t,
          tl.lightingKeyframes,
          tl.characterKeyframes,
          relightingRef.current,
          tl.easing
        );
        relightingRef.current = evalRel;
        setRelighting(evalRel);
      }
    },
    [bgElement, actorElements, bgSource.width, bgSource.height]
  );

  const handleSeekTime = useCallback(
    (t: number) => {
      const tl = timelineRef.current;
      let clamped = Math.max(0, Math.min(tl.durationSec, t));
      const snapEps = getKeyframeSnapEps(tl.fps);
      const allKfTimes = [
        ...tl.cameraKeyframes.map((k) => k.time),
        ...tl.characterKeyframes.map((k) => k.time),
        ...tl.lightingKeyframes.map((k) => k.time),
      ];
      const nearKf = allKfTimes.find((kt) => Math.abs(kt - clamped) <= snapEps);
      if (nearKf !== undefined) clamped = nearKf;

      currentTimeRef.current = clamped;
      timelineBarRef.current?.setLivePlayhead(clamped);
      setCurrentTime(clamped);
      applyTimeToScene(clamped, tl);
    },
    [applyTimeToScene]
  );

  // HIGH-PERFORMANCE 60fps DIRECT-GPU PLAYBACK LOOP:
  // Pushes clip-mapped videos, COLMAP 3D camera, multi-actor poses & relighting straight into
  // WebGL (viewportRef.renderLiveFrame) + playhead needle ref WITHOUT re-rendering the entire React tree!
  useEffect(() => {
    if (!isPlaying) {
      setLiveFps(null);
      return;
    }
    let rafId = 0;
    let lastPerf = performance.now();
    let localTime = currentTimeRef.current;
    let lastBgClipId: string | null = null;
    const lastActorClipIds = new Map<string, string | null>();

    const syncVideoForClip = (
      video: HTMLVideoElement,
      clip: TimelineClip | null,
      t: number,
      prevClipId: string | null,
      forceSeek: boolean
    ): string | null => {
      if (!clip || !Number.isFinite(video.duration) || video.duration <= 0) {
        if (!video.paused) video.pause();
        return null;
      }
      const targetT = computeClipMediaTime(clip, t, video.duration);
      const rate = Math.max(0.25, Math.min(4, clip.speed));
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
      const clipChanged = clip.id !== prevClipId;
      const drift = Math.abs(video.currentTime - targetT);

      // If non-looping clip hit source end, hold last frame cleanly without looping!
      const rawMedia = clip.sourceIn + Math.max(0, t - clip.start) * rate;
      const holdingEnd = !clip.loop && rawMedia >= video.duration - 0.02;
      if (holdingEnd) {
        if (!video.paused) video.pause();
        if (drift > 0.04) video.currentTime = targetT;
        return clip.id;
      }

      if (forceSeek || clipChanged || drift > 0.16) {
        video.currentTime = targetT;
      }
      if (video.paused) {
        video.play().catch(() => {});
      }
      return clip.id;
    };

    // Initial playback alignment on start
    const initTl = timelineRef.current;
    if (bgElement instanceof HTMLVideoElement) {
      const bgClip0 = findActiveClipAtTime(initTl.clips, BG_TRACK_ID, localTime, initTl.durationSec);
      lastBgClipId = syncVideoForClip(bgElement, bgClip0, localTime, null, true);
    }
    for (const [actId, el] of Object.entries(actorElements)) {
      if (el instanceof HTMLVideoElement) {
        const c0 = findActiveClipAtTime(initTl.clips, actId, localTime, initTl.durationSec);
        lastActorClipIds.set(actId, syncVideoForClip(el, c0, localTime, null, true));
      }
    }

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastPerf) / 1000));
      lastPerf = now;
      const tl = timelineRef.current;
      let loopedToStart = false;

      // Check active V1 background clip
      const bgClipNow = findActiveClipAtTime(tl.clips, BG_TRACK_ID, localTime, tl.durationSec);
      const canLockToBgVideoClock =
        bgElement instanceof HTMLVideoElement &&
        Boolean(bgClipNow) &&
        !bgElement.paused &&
        bgElement.readyState >= 2 &&
        Number.isFinite(bgElement.duration) &&
        bgElement.duration > 0 &&
        bgClipNow!.id === lastBgClipId &&
        bgClipNow!.speed === 1 &&
        bgClipNow!.sourceIn + (localTime - bgClipNow!.start) < bgElement.duration - 0.06;

      if (canLockToBgVideoClock && bgClipNow && bgElement instanceof HTMLVideoElement) {
        const mapped = bgClipNow.start + (bgElement.currentTime - bgClipNow.sourceIn);
        if (mapped >= localTime - 0.05 && mapped <= bgClipNow.end + 0.08) {
          localTime = Math.max(bgClipNow.start, mapped);
        } else {
          localTime += dt;
        }
      } else {
        localTime += dt;
      }

      if (localTime >= tl.durationSec) {
        localTime = 0;
        loopedToStart = true;
      }

      // Sync background & actor video elements to their edited clips (handles gaps, splits, speed, loop!)
      const bgClip = findActiveClipAtTime(tl.clips, BG_TRACK_ID, localTime, tl.durationSec);
      if (bgElement instanceof HTMLVideoElement) {
        lastBgClipId = syncVideoForClip(bgElement, bgClip, localTime, lastBgClipId, loopedToStart);
      }
      for (const [actId, el] of Object.entries(actorElements)) {
        if (el instanceof HTMLVideoElement) {
          const actClip = findActiveClipAtTime(tl.clips, actId, localTime, tl.durationSec);
          const prevId = lastActorClipIds.get(actId) ?? null;
          lastActorClipIds.set(
            actId,
            syncVideoForClip(el, actClip, localTime, prevId, loopedToStart)
          );
        }
      }

      currentTimeRef.current = localTime;
      timelineBarRef.current?.setLivePlayhead(localTime);

      // Evaluate scene tracks without triggering 60fps full React tree re-renders!
      const bgDur =
        bgElement instanceof HTMLVideoElement && Number.isFinite(bgElement.duration) && bgElement.duration > 0
          ? bgElement.duration
          : bgSourceRef.current.durationSec;
      const bgMediaT = bgClip
        ? bgElement instanceof HTMLVideoElement && !bgElement.paused && bgElement.readyState >= 2
          ? bgElement.currentTime
          : computeClipMediaTime(bgClip, localTime, bgDur)
        : localTime;
      const bgOp = bgClip ? computeClipEffectiveOpacity(bgClip, localTime) : 0;

      const activeSolve = sceneSolveRef.current;
      const hasUnifiedSolve = Boolean(
        activeSolve && activeSolve.enabled && activeSolve.keyframes.length >= 2
      );

      const camEval = evaluateSceneCameraAtTime({
        time: hasUnifiedSolve ? bgMediaT : localTime,
        timelineTime: localTime,
        sceneSolve: activeSolve,
        worldAlign: worldAlignRef.current,
        cameraKeyframes: tl.cameraKeyframes,
        fallbackCalibration: calibrationRef.current,
        fallbackOcclusion: occlusionRef.current.polygons,
        width: bgSource.width,
        height: bgSource.height,
        easing: tl.easing,
        fallbackCrop: cropRef.current,
      });

      const baseActors =
        tl.characterKeyframes.length > 0
          ? evaluateActorsAtTime(localTime, tl.characterKeyframes, actorsRef.current, tl.easing)
          : actorsRef.current;
      const frameActors = applyClipsToActorsForRender(localTime, tl, baseActors);

      const frameRel =
        tl.lightingKeyframes.length > 0 || tl.characterKeyframes.some((k) => k.relightingPatch)
          ? evaluateLightingAtTime(
              localTime,
              tl.lightingKeyframes,
              tl.characterKeyframes,
              relightingRef.current,
              tl.easing
            )
          : relightingRef.current;

      viewportRef.current?.renderLiveFrame({
        timeSec: localTime,
        solvedCamera: camEval.solvedCamera,
        actors: frameActors,
        relighting: frameRel,
        occlusionPolygons: camEval.occlusionPolygons,
        bgClipOpacity: bgOp,
        bgMediaTime: bgMediaT,
        forceVideoUpload: loopedToStart,
      });

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      if (bgElement instanceof HTMLVideoElement) bgElement.pause();
      for (const el of Object.values(actorElements)) {
        if (el instanceof HTMLVideoElement) el.pause();
      }
      // Commit exact final stopped frame to React UI state so sliders, SVG handles & histograms snap 1:1!
      const stopT = currentTimeRef.current;
      setCurrentTime(stopT);
      applyTimeToScene(stopT, timelineRef.current);
    };
  }, [
    isPlaying,
    bgElement,
    actorElements,
    bgSource.width,
    bgSource.height,
    applyClipsToActorsForRender,
    applyTimeToScene,
  ]);

  // Upsert helpers for all 3 tracks (unified eps, no phantom t=0 old-value anchor!)
  const upsertCameraKeyframeAt = useCallback(
    (t: number, calVal: CalibrationState, occPolys = occlusionRef.current.polygons) => {
      const prev = timelineRef.current;
      const snappedT = Math.max(
        0,
        Math.min(prev.durationSec, Number((Math.round(t * prev.fps) / prev.fps).toFixed(4)))
      );
      const eps = getKeyframeSnapEps(prev.fps);
      const nextKfs = [...prev.cameraKeyframes];
      const existingIdx = nextKfs.findIndex((k) => Math.abs(k.time - snappedT) <= eps);
      const cloneCal: CalibrationState = JSON.parse(JSON.stringify(calVal));
      const cloneOcc = JSON.parse(JSON.stringify(occPolys));
      if (existingIdx >= 0) {
        nextKfs[existingIdx] = {
          ...nextKfs[existingIdx],
          calibration: cloneCal,
          occlusionPolygons: cloneOcc,
          crop: undefined,
        };
      } else {
        nextKfs.push({
          id: `cam_kf_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          time: snappedT,
          calibration: cloneCal,
          occlusionPolygons: cloneOcc,
        });
        nextKfs.sort((a, b) => a.time - b.time);
      }
      const nextTl: TimelineState = { ...prev, cameraKeyframes: nextKfs };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
    },
    []
  );

  const upsertCharacterKeyframeAt = useCallback(
    (t: number, actorList: ActorItem[], mode: 'full' | 'pose-only' = 'full') => {
      const prev = timelineRef.current;
      const snappedT = Math.max(
        0,
        Math.min(prev.durationSec, Number((Math.round(t * prev.fps) / prev.fps).toFixed(4)))
      );
      const eps = getKeyframeSnapEps(prev.fps);

      const nextKfs = [...prev.characterKeyframes];
      const existingIdx = nextKfs.findIndex((k) => Math.abs(k.time - snappedT) <= eps);
      const primaryTr = { ...(actorList[0]?.transform ?? createDefaultCharacter()) };

      if (existingIdx >= 0) {
        const existing = nextKfs[existingIdx];
        const snaps = actorList.map((a) => {
          const prevSnap = existing.actors?.find((s) => s.id === a.id);
          const preserveOpacity =
            mode === 'pose-only' && prevSnap ? prevSnap.transform.opacity : a.transform.opacity;
          const nextHasOpacity =
            mode === 'full' ? true : prevSnap ? prevSnap.hasOpacity : true;
          return {
            id: a.id,
            transform: { ...a.transform, opacity: preserveOpacity },
            lightOffset: { ...a.lightOffset },
            hasPose: true,
            hasOpacity: nextHasOpacity,
          };
        });
        nextKfs[existingIdx] = {
          ...existing,
          kind: 'full',
          character: snaps[0]?.transform ? { ...snaps[0].transform } : primaryTr,
          actors: snaps,
        };
      } else {
        const snaps = actorList.map((a, idx) => {
          const existingOpKfs = getActorOpacityKeyframes(prev.characterKeyframes, a.id, idx);
          const hasExistingFade =
            existingOpKfs.length >= 2 &&
            existingOpKfs.some((k) => Math.abs(k.opacity - existingOpKfs[0].opacity) > 0.005);
          return {
            id: a.id,
            transform: { ...a.transform },
            lightOffset: { ...a.lightOffset },
            hasPose: true,
            // When auto-keying a walk pose while an opacity fade already exists, don't pin opacity at this midpoint!
            hasOpacity: mode === 'pose-only' && hasExistingFade ? false : true,
          };
        });
        nextKfs.push({
          id: `char_kf_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          time: snappedT,
          kind: 'full',
          character: primaryTr,
          actors: snaps,
        });
        nextKfs.sort((a, b) => a.time - b.time);
      }
      const nextTl: TimelineState = { ...prev, characterKeyframes: nextKfs };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
    },
    []
  );

  const upsertLightingKeyframeAt = useCallback((t: number, relVal: RelightingSettings) => {
    const prev = timelineRef.current;
    const snappedT = Math.max(
      0,
      Math.min(prev.durationSec, Number((Math.round(t * prev.fps) / prev.fps).toFixed(4)))
    );
    const eps = getKeyframeSnapEps(prev.fps);
    const nextKfs = [...prev.lightingKeyframes];
    const existingIdx = nextKfs.findIndex((k) => Math.abs(k.time - snappedT) <= eps);
    const patch = extractLightingKeyframePatch(relVal);
    if (existingIdx >= 0) {
      nextKfs[existingIdx] = { ...nextKfs[existingIdx], patch };
    } else {
      nextKfs.push({
        id: `light_kf_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        time: snappedT,
        patch,
      });
      nextKfs.sort((a, b) => a.time - b.time);
    }
    const nextTl: TimelineState = { ...prev, lightingKeyframes: nextKfs };
    timelineRef.current = nextTl;
    setTimeline(nextTl);
  }, []);

  // Retime a keyframe diamond cleanly: blocks overlapping timestamps & updates viewport with zero lag!
  const handleMoveKeyframeTime = useCallback(
    (track: 'camera' | 'character' | 'lighting', kfId: string, newTime: number) => {
      const prev = timelineRef.current;
      const clampedT = Math.max(
        0,
        Math.min(
          prev.durationSec,
          Number((Math.round(newTime * prev.fps) / prev.fps).toFixed(4))
        )
      );
      const eps = getKeyframeSnapEps(prev.fps);
      const list =
        track === 'camera'
          ? prev.cameraKeyframes
          : track === 'character'
          ? prev.characterKeyframes
          : prev.lightingKeyframes;

      // Prevent collapsing two keyframes onto the same frame (protects PCHIP spline derivatives)
      const collides = list.some((k) => k.id !== kfId && Math.abs(k.time - clampedT) <= eps);
      if (collides) return;

      pushHistorySnapshot(`move_kf_${kfId}`);

      let nextTl: TimelineState;
      if (track === 'camera') {
        nextTl = {
          ...prev,
          cameraKeyframes: prev.cameraKeyframes
            .map((k) => (k.id === kfId ? { ...k, time: clampedT } : k))
            .sort((a, b) => a.time - b.time),
        };
      } else if (track === 'character') {
        nextTl = {
          ...prev,
          characterKeyframes: prev.characterKeyframes
            .map((k) => (k.id === kfId ? { ...k, time: clampedT } : k))
            .sort((a, b) => a.time - b.time),
        };
      } else {
        nextTl = {
          ...prev,
          lightingKeyframes: prev.lightingKeyframes
            .map((k) => (k.id === kfId ? { ...k, time: clampedT } : k))
            .sort((a, b) => a.time - b.time),
        };
      }

      timelineRef.current = nextTl;
      setTimeline(nextTl);
      currentTimeRef.current = clampedT;
      setCurrentTime(clampedT);
      applyTimeToScene(clampedT, nextTl);
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  // One-click: sync current scene parameters to ALL keyframes of a chosen track (fully undoable!)
  const handleSyncTrackToAllKeyframes = useCallback(
    (track: 'camera' | 'character' | 'lighting') => {
      const prev = timelineRef.current;
      if (track === 'camera') {
        if (prev.cameraKeyframes.length === 0) return;
        pushHistorySnapshot();
        const cloneCal: CalibrationState = JSON.parse(JSON.stringify(calibrationRef.current));
        const cloneOcc = JSON.parse(JSON.stringify(occlusionRef.current.polygons));
        const nextTl: TimelineState = {
          ...prev,
          cameraKeyframes: prev.cameraKeyframes.map((k) => ({
            ...k,
            calibration: JSON.parse(JSON.stringify(cloneCal)),
            occlusionPolygons: JSON.parse(JSON.stringify(cloneOcc)),
            crop: undefined,
          })),
        };
        timelineRef.current = nextTl;
        setTimeline(nextTl);
        setCameraOverride(null);
        applyTimeToScene(currentTimeRef.current, nextTl);
        setStatusMsg(
          `已将当前背景透视与遮罩参数一键同步到全部 ${nextTl.cameraKeyframes.length} 个背景关键帧（Ctrl+Z 可撤销）`
        );
        return;
      }
      if (track === 'character') {
        if (prev.characterKeyframes.length === 0) return;
        pushHistorySnapshot();
        const actorList = actorsRef.current;
        const primaryTr = { ...(actorList[0]?.transform ?? createDefaultCharacter()) };
        const nextTl: TimelineState = {
          ...prev,
          characterKeyframes: prev.characterKeyframes.map((k) => {
            if (k.kind === 'opacity') return k;
            const snaps = actorList.map((a) => {
              const oldSnap = k.actors?.find((s) => s.id === a.id);
              return {
                id: a.id,
                transform: {
                  ...a.transform,
                  opacity:
                    oldSnap && oldSnap.hasOpacity !== false
                      ? oldSnap.transform.opacity
                      : a.transform.opacity,
                },
                lightOffset: { ...a.lightOffset },
                hasPose: true,
                hasOpacity: oldSnap ? oldSnap.hasOpacity : true,
              };
            });
            return {
              ...k,
              character: snaps[0]?.transform ? { ...snaps[0].transform } : { ...primaryTr },
              actors: snaps,
            };
          }),
        };
        timelineRef.current = nextTl;
        setTimeline(nextTl);
        applyTimeToScene(currentTimeRef.current, nextTl);
        setStatusMsg(
          `已将当前角色站位与姿态一键同步到全部人物走位关键帧（保留透明度渐变 · Ctrl+Z 可撤销）`
        );
        return;
      }
      if (prev.lightingKeyframes.length === 0) return;
      pushHistorySnapshot();
      const patch = extractLightingKeyframePatch(relightingRef.current);
      const nextTl: TimelineState = {
        ...prev,
        lightingKeyframes: prev.lightingKeyframes.map((k) => ({
          ...k,
          patch: JSON.parse(JSON.stringify(patch)),
        })),
      };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
      applyTimeToScene(currentTimeRef.current, nextTl);
      setStatusMsg(
        `已将当前光影调色参数一键同步到全部 ${nextTl.lightingKeyframes.length} 个光影关键帧（Ctrl+Z 可撤销）`
      );
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  // Timeline setting changes (prunes out-of-range ghost keyframes & clamps/extends clips cleanly!)
  const handleChangeTimeline = useCallback(
    (updater: (prev: TimelineState) => TimelineState) => {
      pushHistorySnapshot('timeline_cfg');
      const prev = timelineRef.current;
      let next = updater(prev);
      let prunedCount = 0;
      const curClips = next.clips ?? [];
      if (next.durationSec < prev.durationSec) {
        const maxT = next.durationSec + 1e-4;
        const camNext = next.cameraKeyframes.filter((k) => k.time <= maxT);
        const charNext = next.characterKeyframes.filter((k) => k.time <= maxT);
        const lightNext = next.lightingKeyframes.filter((k) => k.time <= maxT);
        prunedCount =
          next.cameraKeyframes.length -
          camNext.length +
          (next.characterKeyframes.length - charNext.length) +
          (next.lightingKeyframes.length - lightNext.length);
        next = {
          ...next,
          cameraKeyframes: camNext,
          characterKeyframes: charNext,
          lightingKeyframes: lightNext,
          clips: clampClipsToDuration(curClips, next.durationSec),
        };
      } else if (next.durationSec > prev.durationSec && curClips.length > 0) {
        // Auto-extend single full-length untouched track clips when lengthening timeline duration
        const trackCounts = new Map<string, number>();
        for (const c of curClips) trackCounts.set(c.trackId, (trackCounts.get(c.trackId) ?? 0) + 1);
        next = {
          ...next,
          clips: curClips.map((c) =>
            trackCounts.get(c.trackId) === 1 &&
            c.start <= 0.02 &&
            Math.abs(c.end - prev.durationSec) <= 0.06
              ? { ...c, end: next.durationSec }
              : c
          ),
        };
      }
      timelineRef.current = next;
      setTimeline(next);

      const clampedNow = Math.min(currentTimeRef.current, next.durationSec);
      if (clampedNow !== currentTimeRef.current) {
        currentTimeRef.current = clampedNow;
        setCurrentTime(clampedNow);
      }
      if (prunedCount > 0 || clampedNow !== currentTimeRef.current || next.easing !== prev.easing) {
        applyTimeToScene(clampedNow, next);
      }
      if (prunedCount > 0) {
        setStatusMsg(`已缩短时长至 ${next.durationSec}s，并自动清理 ${prunedCount} 个超界关键帧`);
      }
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  // Premiere Pro-style Clip Editing handlers (all wired into Undo/Redo + instant video sync!)
  const handleBeginClipEdit = useCallback(
    (coalesceKey?: string) => {
      pushHistorySnapshot(coalesceKey);
    },
    [pushHistorySnapshot]
  );

  const handleChangeClips = useCallback(
    (nextClips: TimelineClip[], newDurationSec?: number) => {
      const prev = timelineRef.current;
      const nextDur = newDurationSec ? Math.max(prev.durationSec, newDurationSec) : prev.durationSec;
      const nextTl: TimelineState = {
        ...prev,
        durationSec: nextDur,
        clips: nextClips,
      };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
      applyTimeToScene(currentTimeRef.current, nextTl);
    },
    [applyTimeToScene]
  );

  const handleResetTrackClips = useCallback(
    (trackId: string) => {
      pushHistorySnapshot();
      const prev = timelineRef.current;
      const dur = prev.durationSec;
      const label =
        trackId === BG_TRACK_ID
          ? bgSourceRef.current.name
          : actorsRef.current.find((a) => a.id === trackId)?.name || '立牌素材';
      const remaining = (prev.clips ?? []).filter((c) => c.trackId !== trackId);
      const resetClip = createTimelineClip(trackId, label, 0, dur);
      const nextTl: TimelineState = {
        ...prev,
        clips: [...remaining, resetClip],
      };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
      applyTimeToScene(currentTimeRef.current, nextTl);
      setStatusMsg(`已重置轨道「${label}」为完整单段 (0 ~ ${dur.toFixed(1)}s)`);
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  // One-click local FFmpeg+NVENC Proxy video generation for giant 4K / HEVC / WebM-alpha playback!
  const hasAnyVideo = useMemo(
    () => bgSource.kind === 'video' || actors.some((a) => a.source?.kind === 'video'),
    [bgSource.kind, actors]
  );

  const hasActiveProxy = useMemo(
    () => Boolean(useProxyPreview && (bgSource.proxyUrl || actors.some((a) => a.source?.proxyUrl))),
    [useProxyPreview, bgSource.proxyUrl, actors]
  );

  const switchVideoElementsToProxy = useCallback(
    (enableProxy: boolean, bgProxyUrl?: string | null, actorProxyUrls?: Record<string, string | null>) => {
      const targetBgSrc = enableProxy
        ? bgProxyUrl ?? bgSourceRef.current.proxyUrl ?? bgSourceRef.current.url
        : bgSourceRef.current.url;
      if (bgElement instanceof HTMLVideoElement && targetBgSrc && bgElement.src !== targetBgSrc) {
        const prevT = bgElement.currentTime;
        const wasPlaying = !bgElement.paused;
        bgElement.src = targetBgSrc;
        bgElement.load();
        bgElement.onloadeddata = () => {
          bgElement.onloadeddata = null;
          if (Number.isFinite(bgElement.duration) && bgElement.duration > 0) {
            bgElement.currentTime = Math.min(bgElement.duration - 0.01, Math.max(0, prevT));
          }
          if (wasPlaying) bgElement.play().catch(() => {});
        };
      }
      for (const act of actorsRef.current) {
        const el = actorElements[act.id];
        if (!(el instanceof HTMLVideoElement) || !act.source) continue;
        const proxy = actorProxyUrls ? actorProxyUrls[act.id] : act.source.proxyUrl;
        const targetSrc = enableProxy ? proxy ?? act.source.url : act.source.url;
        if (targetSrc && el.src !== targetSrc) {
          const prevT = el.currentTime;
          const wasPlaying = !el.paused;
          el.src = targetSrc;
          el.load();
          el.onloadeddata = () => {
            el.onloadeddata = null;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              el.currentTime = Math.min(el.duration - 0.01, Math.max(0, prevT));
            }
            if (wasPlaying) el.play().catch(() => {});
          };
        }
      }
    },
    [bgElement, actorElements]
  );

  const handleToggleProxy = useCallback(async () => {
    if (proxyBusy) return;
    if (hasActiveProxy) {
      setUseProxyPreview(false);
      switchVideoElementsToProxy(false);
      setStatusMsg('已切换回原始视频素材预览');
      return;
    }

    // If proxies were already generated for current sources, simply toggle them back on instantly!
    const needBgProxy = bgSourceRef.current.kind === 'video' && !bgSourceRef.current.proxyUrl;
    const actorsNeedingProxy = actorsRef.current.filter(
      (a) => a.source?.kind === 'video' && !a.source.proxyUrl
    );
    if (!needBgProxy && actorsNeedingProxy.length === 0) {
      setUseProxyPreview(true);
      switchVideoElementsToProxy(true);
      setStatusMsg('已重新启用已生成的本地轻量代理视频（导出仍自动使用原始无损素材）');
      return;
    }

    setIsPlaying(false);
    setProxyBusy(true);
    try {
      let nextBgProxyUrl = bgSourceRef.current.proxyUrl ?? null;
      const nextActorProxies: Record<string, string | null> = {};
      for (const a of actorsRef.current) {
        nextActorProxies[a.id] = a.source?.proxyUrl ?? null;
      }

      if (needBgProxy) {
        setProxyProgressText('转码背景代理...');
        const src = bgSourceRef.current;
        const blob = src.file ?? (await (await fetch(src.url)).blob());
        const resp = await fetch(
          `/api/proxy/create?name=${encodeURIComponent(src.name)}&withAlpha=0&maxDim=960`,
          { method: 'POST', body: blob }
        );
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.proxyUrl) {
          throw new Error(data.error || '本地代理服务不可用（请通过启动脚本打开应用）');
        }
        nextBgProxyUrl = `${data.proxyUrl}?t=${Date.now()}`;
        setBgSource((p) => ({ ...p, proxyUrl: nextBgProxyUrl }));
      }

      for (const act of actorsNeedingProxy) {
        if (!act.source) continue;
        setProxyProgressText(`转码 ${act.name.slice(0, 6)}...`);
        const blob = act.source.file ?? (await (await fetch(act.source.url)).blob());
        const resp = await fetch(
          `/api/proxy/create?name=${encodeURIComponent(act.source.name)}&withAlpha=1&maxDim=720`,
          { method: 'POST', body: blob }
        );
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.proxyUrl) {
          throw new Error(data.error || '透明角色视频代理生成失败');
        }
        const pUrl = `${data.proxyUrl}?t=${Date.now()}`;
        nextActorProxies[act.id] = pUrl;
        setActors((prev) =>
          prev.map((a) =>
            a.id === act.id && a.source
              ? { ...a, source: { ...a.source, proxyUrl: pUrl } }
              : a
          )
        );
      }

      setUseProxyPreview(true);
      switchVideoElementsToProxy(true, nextBgProxyUrl, nextActorProxies);
      setStatusMsg('⚡ 轻量代理视频已就绪！预览拖动与播放将大幅提速（最终导出仍 100% 使用原片无损画质）');
    } catch (err: unknown) {
      setStatusMsg(err instanceof Error ? err.message : '生成轻量代理视频失败');
    } finally {
      setProxyBusy(false);
      setProxyProgressText(null);
    }
  }, [proxyBusy, hasActiveProxy, switchVideoElementsToProxy]);

  // Unified Auto-Key / Auto-Update-Existing updaters
  const updateCalibrationWithAutoKey = useCallback(
    (updater: (prev: CalibrationState) => CalibrationState) => {
      pushHistorySnapshot('calibration');
      const prev = calibrationRef.current;
      const next = updater(prev);
      calibrationRef.current = next;
      setCameraOverride(null);
      setCalibration(next);

      const tl = timelineRef.current;
      // Static background images should NOT accidentally create camera-drift keyframes unless
      // the user explicitly created camera keyframes already (or background is a video).
      const allowAutoCam = bgSourceKindRef.current === 'video' || tl.cameraKeyframes.length > 0;
      if (!allowAutoCam) return;

      const t = currentTimeRef.current;
      const eps = getKeyframeSnapEps(tl.fps);
      const onKf = tl.cameraKeyframes.some((k) => Math.abs(k.time - t) <= eps);
      if (tl.autoKey || (tl.autoUpdateExisting && onKf)) {
        upsertCameraKeyframeAt(t, next, occlusionRef.current.polygons);
      }
    },
    [upsertCameraKeyframeAt, pushHistorySnapshot]
  );

  const updateActorTransformWithAutoKey = useCallback(
    (actorId: string, updater: (prev: CharacterTransform) => CharacterTransform) => {
      pushHistorySnapshot(`actor_tr_${actorId}`);
      const prevList = actorsRef.current;
      const prevActor = prevList.find((a) => a.id === actorId);
      const nextList = prevList.map((a) =>
        a.id === actorId ? { ...a, transform: updater(a.transform) } : a
      );
      const nextActor = nextList.find((a) => a.id === actorId);
      actorsRef.current = nextList;
      setActors(nextList);

      // Static/global attributes (heightMeters, billboardMode, flipX, contact shadow) never auto-key!
      if (
        prevActor &&
        nextActor &&
        !hasCharacterPoseFieldChanged(prevActor.transform, nextActor.transform)
      ) {
        return;
      }

      const tl = timelineRef.current;
      const t = currentTimeRef.current;
      const eps = getKeyframeSnapEps(tl.fps);
      const onKf = tl.characterKeyframes.some((k) => Math.abs(k.time - t) <= eps);
      if (tl.autoKey || (tl.autoUpdateExisting && onKf)) {
        upsertCharacterKeyframeAt(t, nextList, 'pose-only');
      }
    },
    [upsertCharacterKeyframeAt, pushHistorySnapshot]
  );

  // Per-actor exposure/temp offset is a global per-actor look adjustment (never pollutes character walk track)
  const updateActorLightOffsetWithAutoKey = useCallback(
    (actorId: string, updater: (prev: ActorItem['lightOffset']) => ActorItem['lightOffset']) => {
      pushHistorySnapshot(`actor_light_${actorId}`);
      const prevList = actorsRef.current;
      const nextList = prevList.map((a) =>
        a.id === actorId ? { ...a, lightOffset: updater(a.lightOffset) } : a
      );
      actorsRef.current = nextList;
      setActors(nextList);
    },
    [pushHistorySnapshot]
  );

  // Background Layer PS Color Adjustments (default applied to ALL timeline frames)
  const updateBgLayerAdjustments = useCallback(
    (updater: (prev: LayerColorAdjustments) => LayerColorAdjustments) => {
      pushHistorySnapshot('bg_layer_adj');
      const next = updater(bgLayerAdjustmentsRef.current);
      bgLayerAdjustmentsRef.current = next;
      setBgLayerAdjustments(next);
    },
    [pushHistorySnapshot]
  );

  // Per-Actor Layer PS Color Adjustments (default applied to ALL timeline frames)
  const updateActorLayerAdjustments = useCallback(
    (actorId: string, updater: (prev: LayerColorAdjustments) => LayerColorAdjustments) => {
      pushHistorySnapshot(`actor_layer_adj_${actorId}`);
      const nextList = actorsRef.current.map((a) =>
        a.id === actorId ? { ...a, layerAdjustments: updater(a.layerAdjustments) } : a
      );
      actorsRef.current = nextList;
      setActors(nextList);
    },
    [pushHistorySnapshot]
  );

  const handleSyncActorAdjustmentsToAll = useCallback(
    (sourceActorId: string) => {
      const src = actorsRef.current.find((a) => a.id === sourceActorId);
      if (!src) return;
      pushHistorySnapshot();
      const cloned: LayerColorAdjustments = JSON.parse(JSON.stringify(src.layerAdjustments));
      const nextList = actorsRef.current.map((a) => ({
        ...a,
        layerAdjustments: JSON.parse(JSON.stringify(cloned)),
      }));
      actorsRef.current = nextList;
      setActors(nextList);
      setStatusMsg(`已将「${src.name}」的 PS 精修调色参数同步至全部 ${nextList.length} 个立牌角色`);
    },
    [pushHistorySnapshot]
  );

  const handleChangeActorOpacityScope = useCallback(
    (actorId: string, scope: OpacityApplyScope) => {
      const nextList = actorsRef.current.map((a) =>
        a.id === actorId ? { ...a, opacityScope: scope } : a
      );
      actorsRef.current = nextList;
      setActors(nextList);
    },
    []
  );

  // Master Post-FX Flattened Opacity (covers body + cast shadow + contact shadow + feet AO + rim + halo + reflection!)
  // Supports BOTH 'all' (uniform across entire timeline without harming walk pose keyframes)
  // AND 'keyframe' (writes/updates opacity keyframe at currentTime with smooth spline fade between frames!)
  const handleChangeActorOpacity = useCallback(
    (actorId: string, rawOpacity: number, scope: OpacityApplyScope) => {
      const opacity = Math.max(0, Math.min(1, Number(rawOpacity.toFixed(4))));
      pushHistorySnapshot(`actor_opacity_${actorId}_${scope}`);

      const nextActors = actorsRef.current.map((a) =>
        a.id === actorId
          ? { ...a, opacityScope: scope, transform: { ...a.transform, opacity } }
          : a
      );
      actorsRef.current = nextActors;
      setActors(nextActors);

      const prevTl = timelineRef.current;
      const isPrimary = nextActors[0]?.id === actorId;

      if (scope === 'all') {
        if (prevTl.characterKeyframes.length === 0) return;
        const nextKfs = prevTl.characterKeyframes
          .map((kf) => {
            const baseSnaps = kf.actors
              ? kf.actors.map((s) =>
                  s.id === actorId
                    ? {
                        ...s,
                        transform: { ...s.transform, opacity },
                        hasOpacity: kf.kind === 'opacity' ? false : s.hasOpacity,
                      }
                    : s
                )
              : nextActors.map((a, idx) => ({
                  id: a.id,
                  transform:
                    idx === 0
                      ? { ...kf.character, opacity: a.id === actorId ? opacity : kf.character.opacity }
                      : { ...a.transform },
                  lightOffset: { ...a.lightOffset },
                  hasPose: kf.kind !== 'opacity',
                  hasOpacity: kf.kind === 'opacity' && a.id === actorId ? false : true,
                }));
            return {
              ...kf,
              character: isPrimary ? { ...kf.character, opacity } : kf.character,
              actors: baseSnaps,
            };
          })
          .filter((kf) => {
            if (kf.kind !== 'opacity') return true;
            return Boolean(kf.actors?.some((s) => s.hasOpacity !== false));
          });

        const nextTl: TimelineState = { ...prevTl, characterKeyframes: nextKfs };
        timelineRef.current = nextTl;
        setTimeline(nextTl);
        return;
      }

      // scope === 'keyframe': upsert opacity keyframe at currentTime without pinning 3D walk pose!
      const snappedT = Math.max(
        0,
        Math.min(
          prevTl.durationSec,
          Number((Math.round(currentTimeRef.current * prevTl.fps) / prevTl.fps).toFixed(4))
        )
      );
      const eps = getKeyframeSnapEps(prevTl.fps);
      const nextKfs = [...prevTl.characterKeyframes];
      const existingIdx = nextKfs.findIndex((k) => Math.abs(k.time - snappedT) <= eps);

      if (existingIdx >= 0) {
        const existing = nextKfs[existingIdx];
        const snaps = nextActors.map((a, idx) => {
          const prevSnap = existing.actors?.find((s) => s.id === a.id);
          if (a.id === actorId) {
            return {
              id: a.id,
              transform: {
                ...(prevSnap?.transform ?? (idx === 0 ? existing.character : a.transform)),
                opacity,
              },
              lightOffset: prevSnap?.lightOffset ?? { ...a.lightOffset },
              hasPose: prevSnap ? prevSnap.hasPose : existing.kind !== 'opacity',
              hasOpacity: true,
            };
          }
          if (prevSnap) return prevSnap;
          return {
            id: a.id,
            transform: idx === 0 ? { ...existing.character } : { ...a.transform },
            lightOffset: { ...a.lightOffset },
            hasPose: existing.kind !== 'opacity',
            hasOpacity: existing.kind !== 'opacity',
          };
        });
        nextKfs[existingIdx] = {
          ...existing,
          character: isPrimary ? { ...existing.character, opacity } : existing.character,
          actors: snaps,
        };
      } else {
        const snaps = nextActors.map((a) => ({
          id: a.id,
          transform: { ...a.transform, opacity: a.id === actorId ? opacity : a.transform.opacity },
          lightOffset: { ...a.lightOffset },
          hasPose: false,
          hasOpacity: a.id === actorId,
        }));
        nextKfs.push({
          id: `char_op_kf_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          time: snappedT,
          kind: 'opacity',
          character: { ...nextActors[0].transform },
          actors: snaps,
        });
        nextKfs.sort((a, b) => a.time - b.time);
      }

      const nextTl: TimelineState = { ...prevTl, characterKeyframes: nextKfs };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
    },
    [pushHistorySnapshot]
  );

  const handleLockActorOpacityKeyframe = useCallback(
    (actorId: string) => {
      const act = actorsRef.current.find((a) => a.id === actorId);
      if (!act) return;
      handleChangeActorOpacity(actorId, act.transform.opacity, 'keyframe');
      setStatusMsg(
        `已在 ${currentTimeRef.current.toFixed(2)}s 锁定「${act.name}」透明度 ${Math.round(
          act.transform.opacity * 100
        )}%（移动时间轴再调透明度即可自动渐变）`
      );
    },
    [handleChangeActorOpacity]
  );

  const handleRemoveActorOpacityKeyframe = useCallback(
    (actorId: string, kfId: string) => {
      pushHistorySnapshot();
      const prevTl = timelineRef.current;
      const nextKfs = prevTl.characterKeyframes
        .map((kf) => {
          if (kf.id !== kfId) return kf;
          const baseSnaps = kf.actors
            ? kf.actors.map((s) => (s.id === actorId ? { ...s, hasOpacity: false } : s))
            : actorsRef.current.map((a, idx) => ({
                id: a.id,
                transform: idx === 0 ? { ...kf.character } : { ...a.transform },
                lightOffset: { ...a.lightOffset },
                hasPose: kf.kind !== 'opacity',
                hasOpacity: a.id === actorId ? false : true,
              }));
          return { ...kf, actors: baseSnaps };
        })
        .filter((kf) => {
          if (kf.kind !== 'opacity') return true;
          return Boolean(kf.actors?.some((s) => s.hasOpacity !== false));
        });

      const nextTl: TimelineState = { ...prevTl, characterKeyframes: nextKfs };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
      applyTimeToScene(currentTimeRef.current, nextTl);
      setStatusMsg('已移除该时间点的透明度关键帧（人物走位保持不变）');
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  const selectActorId = useCallback((id: string) => {
    setActiveActorId(id);
    setLayerAdjustTarget((prev) => (prev === 'background' ? prev : id));
  }, []);

  const openLayerAdjustFor = useCallback((target: LayerAdjustTarget) => {
    setStep('composite');
    setCompositeSubTab('layers');
    setLayerAdjustTarget(target);
    if (target !== 'background') {
      setActiveActorId(target);
    }
  }, []);

  const updateRelightingWithAutoKey = useCallback(
    (updater: (prev: RelightingSettings) => RelightingSettings) => {
      pushHistorySnapshot('relighting');
      const prev = relightingRef.current;
      const next = updater(prev);
      relightingRef.current = next;
      setRelighting(next);

      if (!hasLightingKeyframeFieldChanged(prev, next)) return;

      const tl = timelineRef.current;
      const t = currentTimeRef.current;
      const eps = getKeyframeSnapEps(tl.fps);
      const onKf = tl.lightingKeyframes.some((k) => Math.abs(k.time - t) <= eps);
      if (tl.autoKey || (tl.autoUpdateExisting && onKf)) {
        upsertLightingKeyframeAt(t, next);
      }
    },
    [upsertLightingKeyframeAt, pushHistorySnapshot]
  );

  const updateOcclusionWithAutoKey = useCallback(
    (updater: (prev: OcclusionState) => OcclusionState) => {
      pushHistorySnapshot('occlusion');
      const prev = occlusionRef.current;
      const next = updater(prev);
      occlusionRef.current = next;
      setOcclusion(next);

      // Avoid writing incomplete (<3 point) polygons into cameraKeyframes mid-draw;
      // handleFinishDrawingOcclusion commits the completed mask cleanly.
      if (isDrawingOcclusionRef.current) return;

      const tl = timelineRef.current;
      const allowAutoCam = bgSourceKindRef.current === 'video' || tl.cameraKeyframes.length > 0;
      if (!allowAutoCam) return;

      const t = currentTimeRef.current;
      const eps = getKeyframeSnapEps(tl.fps);
      const onKf = tl.cameraKeyframes.some((k) => Math.abs(k.time - t) <= eps);
      if (tl.autoKey || (tl.autoUpdateExisting && onKf)) {
        upsertCameraKeyframeAt(t, calibrationRef.current, next.polygons);
      }
    },
    [upsertCameraKeyframeAt, pushHistorySnapshot]
  );

  // Crop is always global & fixed across the entire timeline (never keyframed)
  const updateCropWithAutoKey = useCallback(
    (updater: (prev: CropSettings) => CropSettings) => {
      pushHistorySnapshot('crop');
      const prev = cropRef.current;
      const next = updater(prev);
      cropRef.current = next;
      setCrop(next);
    },
    [pushHistorySnapshot]
  );

  useEffect(() => {
    if (step !== 'composite' || compositeSubTab !== 'occlusion') {
      setIsDrawingOcclusion(false);
    }
  }, [step, compositeSubTab]);

  // Background media import (cancels stale SfM jobs, revokes old blob URLs, clears stale solve/depth!)
  const handleBgFile = async (file: File) => {
    if (sfmJobIdRef.current) {
      sfmCancelRef.current = true;
      void cancelColmapSfmJob(loadAiConfig(), sfmJobIdRef.current);
      sfmJobIdRef.current = null;
      setSfmBusy(false);
    }
    if (bgSource.url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(bgSource.url);
      } catch {}
    }

    const url = URL.createObjectURL(file);
    const isVideo = file.type.startsWith('video/');

    const resetStaleSceneState = () => {
      sceneSolveRef.current = null;
      const defAlign = createDefaultWorldAlign();
      worldAlignRef.current = defAlign;
      setSceneSolve(null);
      setWorldAlign(defAlign);
      setCameraOverride(null);
      setSfmStatus(null);
      setDepthElement(null);
      setDepthMap(createDefaultDepthMap());
    };

    if (isVideo) {
      const video = document.createElement('video');
      video.src = url;
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.onloadedmetadata = () => {
        const dur =
          Number.isFinite(video.duration) && video.duration > 0
            ? Number(video.duration.toFixed(2))
            : 5;
        resetStaleSceneState();
        setBgSource({
          name: file.name,
          kind: 'video',
          url,
          width: video.videoWidth || 1920,
          height: video.videoHeight || 1080,
          durationSec: dur,
          exifFocal35mm: null,
          file,
          proxyUrl: null,
        });
        setUseProxyPreview(false);
        setBgElement(video);
        setTimeline((prev) => {
          const prevClips = prev.clips ?? [];
          const otherClips = prevClips.filter((c) => c.trackId !== BG_TRACK_ID);
          const nextBgClip = createTimelineClip(BG_TRACK_ID, file.name, 0, dur);
          // Stretch untouched single default actor clips to match new background video duration
          const counts = new Map<string, number>();
          for (const c of otherClips) counts.set(c.trackId, (counts.get(c.trackId) ?? 0) + 1);
          const syncedOthers = otherClips.map((c) =>
            counts.get(c.trackId) === 1 && c.start <= 0.02 && Math.abs(c.end - prev.durationSec) <= 0.08
              ? { ...c, end: dur }
              : c
          );
          return {
            ...prev,
            durationSec: dur,
            cameraKeyframes: [],
            clips: clampClipsToDuration([nextBgClip, ...syncedOthers], dur),
          };
        });
        setCurrentTime(0);
        setIsPlaying(false);
        viewportRef.current?.resetView();
        const isLarge = Math.max(video.videoWidth || 0, video.videoHeight || 0) >= 1920 || file.size > 40 * 1024 * 1024;
        setStatusMsg(
          `已加载实拍视频 ${file.name} (${video.videoWidth}×${video.videoHeight} · ${dur}s)${
            isLarge ? ' — 大素材已启用流畅预览，如拖动卡顿可点击时间轴「轻量代理」一键加速' : '，可点击右侧一键 COLMAP 3D 场景反求'
          }`
        );
      };
    } else {
      const exifFocal = await readExifFocalLength35mm(file);
      const img = new Image();
      img.onload = () => {
        resetStaleSceneState();
        setBgSource({
          name: file.name,
          kind: 'image',
          url,
          width: img.naturalWidth,
          height: img.naturalHeight,
          exifFocal35mm: exifFocal,
          file,
          proxyUrl: null,
        });
        setBgElement(img);
        setTimeline((prev) => {
          const otherClips = (prev.clips ?? []).filter((c) => c.trackId !== BG_TRACK_ID);
          return {
            ...prev,
            cameraKeyframes: [],
            clips: [createTimelineClip(BG_TRACK_ID, file.name, 0, prev.durationSec), ...otherClips],
          };
        });
        if (exifFocal) {
          setCalibration((prev) => ({ ...prev, focalLength35mm: exifFocal }));
          setStatusMsg(`已读取照片 EXIF 等效焦距：${exifFocal} mm`);
        } else {
          setStatusMsg(`已加载实拍照片 ${file.name} (${img.naturalWidth}×${img.naturalHeight})`);
        }
        viewportRef.current?.resetView();
      };
      img.src = url;
    }
  };

  // Load transparent character asset into a specific actor ID
  const loadAssetIntoActor = (targetActorId: string, file: File) => {
    const url = URL.createObjectURL(file);
    const isVideo = file.type.startsWith('video/');

    if (isVideo) {
      const video = document.createElement('video');
      video.preload = 'auto';
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.src = url;
      let handled = false;
      video.onloadeddata = () => {
        if (handled) return;
        handled = true;
        video.onloadeddata = null;
        const dur =
          Number.isFinite(video.duration) && video.duration > 0
            ? Number(video.duration.toFixed(2))
            : 5;
        const srcInfo: MediaSourceInfo = {
          name: file.name,
          kind: 'video',
          url,
          width: video.videoWidth || 1080,
          height: video.videoHeight || 1440,
          durationSec: dur,
          file,
        };
        const initialBounds = measureAlphaBoundsFromSource(video);
        setActors((prev) =>
          prev.map((a) =>
            a.id === targetActorId ? { ...a, source: srcInfo, alphaBounds: initialBounds } : a
          )
        );
        setActorElements((prev) => ({ ...prev, [targetActorId]: video }));
        setTimeline((prev) => {
          const nextDur = bgSourceKindRef.current === 'image' ? dur : prev.durationSec;
          const prevClips = prev.clips ?? [];
          const hasTrack = prevClips.some((c) => c.trackId === targetActorId);
          const actorName =
            actorsRef.current.find((a) => a.id === targetActorId)?.name || file.name;
          let updatedClips = hasTrack
            ? prevClips.map((c) =>
                c.trackId === targetActorId ? { ...c, name: actorName } : c
              )
            : [...prevClips, createTimelineClip(targetActorId, actorName, 0, Math.min(dur, nextDur))];
          if (bgSourceKindRef.current === 'image') {
            const counts = new Map<string, number>();
            for (const c of updatedClips) counts.set(c.trackId, (counts.get(c.trackId) ?? 0) + 1);
            updatedClips = updatedClips.map((c) =>
              counts.get(c.trackId) === 1 && c.start <= 0.02 && Math.abs(c.end - prev.durationSec) <= 0.08
                ? { ...c, end: nextDur }
                : c
            );
            updatedClips = clampClipsToDuration(updatedClips, nextDur);
          }
          return { ...prev, durationSec: nextDur, clips: updatedClips };
        });
        setStatusMsg(`已为立牌载入透明视频 ${file.name} (${dur}s)，正在精确测算有效身高边界...`);

        void measureVideoAlphaBounds(video).then(({ bounds, detected }) => {
          setActors((prev) =>
            prev.map((a) =>
              a.id === targetActorId && a.source?.url === url ? { ...a, alphaBounds: bounds } : a
            )
          );
          if (detected) {
            const topPct = Math.round(bounds.minY * 100);
            const botPct = Math.round((1 - bounds.maxY) * 100);
            const visPct = Math.round((bounds.maxY - bounds.minY) * 100);
            setStatusMsg(
              `已载入透明视频 ${file.name} (${dur}s)：已自动剔除留白（头顶 ${topPct}% · 脚底 ${botPct}% · 有效身高占比 ${visPct}%），真实身高比例已对齐`
            );
          } else {
            setStatusMsg(`已为立牌载入透明视频 ${file.name} (${dur}s)（未检测到透明留白，按整帧高度计算）`);
          }
        });
      };
    } else {
      const img = new Image();
      img.onload = () => {
        const srcInfo: MediaSourceInfo = {
          name: file.name,
          kind: 'image',
          url,
          width: img.naturalWidth,
          height: img.naturalHeight,
          file,
        };
        const bounds = measureAlphaBoundsFromSource(img);
        setActors((prev) =>
          prev.map((a) =>
            a.id === targetActorId ? { ...a, source: srcInfo, alphaBounds: bounds } : a
          )
        );
        setActorElements((prev) => ({ ...prev, [targetActorId]: img }));
        setTimeline((prev) => {
          const prevClips = prev.clips ?? [];
          if (prevClips.some((c) => c.trackId === targetActorId)) return prev;
          const actorName =
            actorsRef.current.find((a) => a.id === targetActorId)?.name || file.name;
          return {
            ...prev,
            clips: [...prevClips, createTimelineClip(targetActorId, actorName, 0, prev.durationSec)],
          };
        });
        setStatusMsg(`已为立牌载入透明图 ${file.name}，已自动对齐脚底基线`);
      };
      img.src = url;
    }
  };

  // Multi-actor management handlers
  const handleAddActorWithFile = (file: File) => {
    const newId = `actor_${Date.now()}`;
    const idx = actors.length + 1;
    const baseName = file.name.replace(/\.[^.]+$/, '').slice(0, 12) || `立牌 ${idx}`;
    const refTr = activeActor.transform;
    const newActor = createDefaultActor(newId, baseName, Number((refTr.x + 0.75).toFixed(2)), refTr.z);
    setActors((prev) => [...prev, newActor]);
    setTimeline((prev) => ({
      ...prev,
      clips: [...(prev.clips ?? []), createTimelineClip(newId, baseName, 0, prev.durationSec)],
    }));
    selectActorId(newId);
    loadAssetIntoActor(newId, file);
  };

  const handleDuplicateActiveActor = () => {
    const newId = `actor_${Date.now()}`;
    const copy: ActorItem = {
      ...activeActor,
      id: newId,
      name: `${activeActor.name} 副本`,
      transform: {
        ...activeActor.transform,
        x: Number((activeActor.transform.x + 0.75).toFixed(2)),
      },
      lightOffset: { ...activeActor.lightOffset },
      layerAdjustments: JSON.parse(JSON.stringify(activeActor.layerAdjustments)),
      opacityScope: activeActor.opacityScope,
    };
    setActors((prev) => [...prev, copy]);
    setActorElements((prev) => ({ ...prev, [newId]: prev[activeActor.id] ?? null }));
    setTimeline((prev) => {
      const srcClips = (prev.clips ?? []).filter((c) => c.trackId === activeActor.id);
      const clonedClips =
        srcClips.length > 0
          ? srcClips.map((c) =>
              createTimelineClip(newId, copy.name, c.start, c.end, {
                sourceIn: c.sourceIn,
                speed: c.speed,
                loop: c.loop,
                enabled: c.enabled,
                opacity: c.opacity,
                fadeInSec: c.fadeInSec,
                fadeOutSec: c.fadeOutSec,
              })
            )
          : [createTimelineClip(newId, copy.name, 0, prev.durationSec)];
      return { ...prev, clips: [...(prev.clips ?? []), ...clonedClips] };
    });
    selectActorId(newId);
    setStatusMsg(`已复制立牌「${copy.name}」，可拖动到任意前后位置（自动深度前后遮挡）`);
  };

  const handleDeleteActor = (id: string) => {
    if (actors.length <= 1) return;
    setActors((prev) => {
      const next = prev.filter((a) => a.id !== id);
      if (activeActorId === id && next[0]) setActiveActorId(next[0].id);
      if (layerAdjustTarget === id && next[0]) setLayerAdjustTarget(next[0].id);
      return next;
    });
    setActorElements((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setTimeline((prev) => ({
      ...prev,
      clips: (prev.clips ?? []).filter((c) => c.trackId !== id),
    }));
  };

  // 3D Point-Cloud RANSAC Ground Fitting from Depth Map -> Auto Horizon + Unified Depth Scale!
  const runDepthAutoPerspective = useCallback(
    (img: HTMLImageElement, depthStateOverride?: DepthMapState) => {
      const dm = depthStateOverride ?? depthMap;
      const cal = calibrationRef.current;
      const solved = solvePerspectiveFromDepthImage(
        img,
        bgSource.width,
        bgSource.height,
        cal.focalLength35mm,
        dm,
        Boolean(dm.isMetric),
        cal.manualCameraHeight || 1.5,
        cal.groundSlopeDeg ?? 0,
        cal.groundSlopeAzimuthDeg ?? 0
      );
      if (!solved.valid) {
        setStatusMsg(solved.warning || '深度图自动拟合失败，请手动拖动绿色地平线。');
        return;
      }

      // Preserve user's configured slope (stairs/hills) instead of flattening it to 0°!
      updateCalibrationWithAutoKey((prev) => ({
        ...prev,
        mode: 'free-horizon',
        freeHorizonLine: solved.freeHorizonLine,
        scaleMode: 'camera-height',
        manualCameraHeight: solved.cameraHeight,
      }));

      // Unify depth-map near/far meter range 1:1 with the 3D camera world!
      setDepthMap((prev) => ({
        ...prev,
        ...(depthStateOverride ?? {}),
        enabled: true,
        nearMeters: solved.calibratedNearMeters,
        farMeters: solved.calibratedFarMeters,
        occlusionBiasMeters: 0,
      }));

      if (solved.suggestedActorPos) {
        const curId = activeActorIdRef.current;
        updateActorTransformWithAutoKey(curId, (prev) => ({
          ...prev,
          x: solved.suggestedActorPos!.x,
          z: solved.suggestedActorPos!.z,
          y: 0,
        }));
      }

      const hints: string[] = [];
      if (solved.warning) hints.push(solved.warning);
      if ((dm.name ?? '').includes('metric-indoor') && solved.calibratedFarMeters >= 19.4) {
        hints.push('远景已触及室内模型 20m 截断上限，室外场景建议改用 Metric Outdoor (80m)');
      }
      if (!bgSource.exifFocal35mm) {
        hints.push(`当前按 ${cal.focalLength35mm.toFixed(0)}mm 焦距反算，如照片裁切过请核对焦距`);
      }

      setStatusMsg(
        `已由深度图自动定透视：俯仰 ${solved.pitchDeg >= 0 ? '+' : ''}${solved.pitchDeg}° · 横滚 ${
          solved.rollDeg
        }° · 机位高 ${solved.cameraHeight.toFixed(2)}m · 地面拟合度 ${Math.round(
          solved.inlierRatio * 100
        )}%（深度区间 ${solved.calibratedNearMeters}m~${solved.calibratedFarMeters}m）${
          hints.length > 0 ? ` · 提示：${hints.join('；')}` : ''
        }`
      );
    },
    [
      bgSource.width,
      bgSource.height,
      bgSource.exifFocal35mm,
      depthMap,
      updateCalibrationWithAutoKey,
      updateActorTransformWithAutoKey,
    ]
  );

  // Load AI/Local Depth Map image (with optional immediate auto-perspective solve!)
  const handleLoadDepthImageUrl = useCallback(
    (
      url: string,
      name: string,
      meta?: Partial<Pick<DepthMapState, 'isMetric' | 'nearMeters' | 'farMeters' | 'whiteIsNear'>>,
      autoSolvePerspective = false
    ) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        setDepthElement(img);
        const nextDm: DepthMapState = {
          ...depthMap,
          enabled: true,
          url,
          name,
          isMetric: meta?.isMetric ?? false,
          nearMeters: meta?.nearMeters ?? depthMap.nearMeters,
          farMeters: meta?.farMeters ?? depthMap.farMeters,
          whiteIsNear: meta?.whiteIsNear ?? true,
        };
        setDepthMap(nextDm);
        if (autoSolvePerspective) {
          runDepthAutoPerspective(img, nextDm);
        } else {
          setStatusMsg(`已挂载深度图「${name}」（支持自动深度前景遮挡与逐像素真景深）`);
        }
      };
      img.src = url;
    },
    [depthMap, runDepthAutoPerspective]
  );

  // One-click from Step 1: Call local RTX depth server -> auto-solve horizon & ground plane (Zero line dragging!)
  const handleOneClickDepthAndPerspective = async () => {
    if (!bgElement) return;
    setDepthAutoBusy(true);
    setStatusMsg('正在调用本地 RTX 深度服务并自动拟合 3D 地面...');
    try {
      const cfg = loadAiConfig();
      const res = await requestAiDepthMap(cfg, bgElement);
      const label = res.isMetric
        ? `AI Metric真实米制 (${res.modelKey})`
        : `AI 深度图 (${res.modelKey})`;
      handleLoadDepthImageUrl(
        res.url,
        label,
        {
          isMetric: res.isMetric,
          nearMeters: res.nearMeters,
          farMeters: res.farMeters,
          whiteIsNear: res.whiteIsNear,
        },
        true
      );
    } catch (e) {
      setStatusMsg(
        `深度服务调用失败：${e instanceof Error ? e.message : String(e)}（请先双击启动「南小科_AI深度服务/启动AI深度服务.cmd」）`
      );
    } finally {
      setDepthAutoBusy(false);
    }
  };

  const handleClearDepthMap = useCallback(() => {
    setDepthElement(null);
    setDepthMap(createDefaultDepthMap());
    setStatusMsg('已移除深度图');
  }, []);

  // Active actor screen foot & head coordinates for histogram & smart sampler
  const { activeFootNorm, activeHeadNorm } = useMemo(() => {
    const ch = activeActor.transform;
    const gy = getGroundElevationAt(ch.x, ch.z, solvedCamera);
    const footS = worldToScreen([ch.x, gy + ch.y, ch.z], bgSource.width, bgSource.height, solvedCamera);
    const headS = worldToScreen(
      [ch.x, gy + ch.y + ch.heightMeters, ch.z],
      bgSource.width,
      bgSource.height,
      solvedCamera
    );
    return {
      activeFootNorm: footS ?? { x: 0.5, y: 0.8 },
      activeHeadNorm: headS ?? { x: 0.5, y: 0.35 },
    };
  }, [activeActor.transform, solvedCamera, bgSource.width, bgSource.height]);

  // Smart v3.0 Dual-Histogram Auto Lighting
  const handleAutoSampleLighting = () => {
    if (!bgElement) return;
    const sampled = sampleEnvironmentLighting(
      bgElement,
      activeFootNorm,
      activeHeadNorm,
      actorElements[activeActor.id] ?? null
    );
    if (sampled) {
      updateRelightingWithAutoKey((prev) => ({ ...prev, ...sampled }));
      setStatusMsg(
        `双直方图自动打光完成：曝光 ${sampled.exposure} · 对比 ${sampled.contrast} · 色温 ${sampled.temperature} · 主光 ${sampled.lightAzimuthDeg}°`
      );
    }
  };

  // Unified COLMAP (pycolmap 4.2.1) Global 3D Scene Solve + Auto Gravity/Ground Alignment
  const handleStartColmapSolve = async () => {
    if (bgSource.kind !== 'video' || !(bgElement instanceof HTMLVideoElement)) return;
    setIsPlaying(false);
    setSfmBusy(true);
    setSfmProgress(2);
    setSfmStatus('正在流式发送实拍视频至本地 COLMAP 独立反求进程...');
    sfmCancelRef.current = false;
    sfmJobIdRef.current = null;

    const cfg = loadAiConfig();
    const tl = timelineRef.current;

    try {
      const videoBlob = bgSource.file ?? (await (await fetch(bgSource.url)).blob());
      const videoFileName = bgSource.name.includes('.') ? bgSource.name : `${bgSource.name}.mp4`;
      const jobId = await startColmapSfmJob({
        config: cfg,
        videoFile: videoBlob,
        videoName: videoFileName,
        fps: tl.fps,
        durationSec: tl.durationSec,
        focal35mmPrior: calibrationRef.current.focalLength35mm || 22,
        cameraHeight: calibrationRef.current.manualCameraHeight || 1.5,
        cameraModel: 'SIMPLE_PINHOLE',
      });
      sfmJobIdRef.current = jobId;

      while (true) {
        if (sfmCancelRef.current) {
          await cancelColmapSfmJob(cfg, jobId);
          setSfmStatus('已取消 COLMAP 3D 反求');
          return;
        }
        await new Promise((r) => setTimeout(r, 350));
        const st = await pollColmapSfmJob(cfg, jobId);
        setSfmProgress(st.progress ?? 0);
        setSfmStatus(st.message || 'COLMAP 正在解算全局 3D 场景...');

        if (st.status === 'done' && st.result) {
          pushHistorySnapshot();
          const solved = st.result;
          const freshAlign = createDefaultWorldAlign();
          sceneSolveRef.current = solved;
          worldAlignRef.current = freshAlign;
          setSceneSolve(solved);
          setWorldAlign(freshAlign);

          // Automatically disable static single-frame depth map on moving 3D video to prevent ghost occlusion!
          if (depthMap.url && depthMap.enabled) {
            setDepthMap((p) => ({ ...p, enabled: false, autoOcclusionEnabled: false, useForDof: false }));
          }

          // Sync display focal length & ensure 3D grid + sparse point cloud are visible for instant verification!
          setCalibration((p) => ({ ...p, focalLength35mm: solved.focal35mm }));
          setOverlay((p) => ({ ...p, showGrid: true, showHorizon: true, showSfmPoints: true }));
          applyTimeToScene(currentTimeRef.current, timelineRef.current, solved, freshAlign);

          // Snap primary actor cleanly onto the solved ground at current frame if currently off-screen
          const nowCam = evaluateSceneCameraAtTime({
            time: currentTimeRef.current,
            sceneSolve: solved,
            worldAlign: freshAlign,
            cameraKeyframes: timelineRef.current.cameraKeyframes,
            fallbackCalibration: calibrationRef.current,
            fallbackOcclusion: occlusionRef.current.polygons,
            width: bgSource.width,
            height: bgSource.height,
            easing: timelineRef.current.easing,
            fallbackCrop: cropRef.current,
          }).solvedCamera;
          const hitCenter = screenToGroundPlane(
            { x: 0.5, y: 0.74 },
            bgSource.width,
            bgSource.height,
            nowCam,
            0
          );
          if (hitCenter) {
            const primId = activeActorIdRef.current;
            setActors((prev) =>
              prev.map((a) =>
                a.id === primId
                  ? {
                      ...a,
                      transform: {
                        ...a.transform,
                        x: Number(hitCenter[0].toFixed(3)),
                        z: Number(hitCenter[2].toFixed(3)),
                      },
                    }
                  : a
              )
            );
          }

          const label =
            solved.motionType === '6dof'
              ? `COLMAP 真 3D 反求成功（${solved.solverUsed}）`
              : '自动回落 3DoF 摇镜旋转反求';
          const summary = `${label}：真实焦距 ${solved.focal35mm.toFixed(1)}mm · 已注册 ${solved.registeredCount}/${solved.totalKeyframes} 关键帧 · 耗时 ${solved.elapsedSec ?? '?'}s`;
          setSfmStatus(summary);
          setStatusMsg(summary);
          return;
        }
        if (st.status === 'error') {
          throw new Error(st.error || st.message || 'COLMAP 3D 反求失败');
        }
        if (st.status === 'cancelled') {
          setSfmStatus('已取消 COLMAP 3D 反求');
          return;
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSfmStatus(`反求失败：${msg}`);
      setStatusMsg(`COLMAP 反求失败：${msg}`);
    } finally {
      sfmJobIdRef.current = null;
      setSfmBusy(false);
    }
  };

  const handleCancelColmapSolve = async () => {
    sfmCancelRef.current = true;
    const jid = sfmJobIdRef.current;
    if (jid) {
      await cancelColmapSfmJob(loadAiConfig(), jid);
    }
  };

  // Real-time WorldAlign updater (ZERO COLMAP re-run! With ray-anchored actor scaling!)
  const updateWorldAlign = useCallback(
    (updater: (prev: WorldAlignSettings) => WorldAlignSettings) => {
      pushHistorySnapshot('world_align');
      const prev = worldAlignRef.current;
      const next = normalizeWorldAlign(updater(prev));
      worldAlignRef.current = next;
      setWorldAlign(next);

      // Ray-Anchored Scale Trick: scaling camera & actor (x,z) together around [0,0,0] keeps
      // every actor welded to the EXACT SAME pavement pixel on EVERY frame while scaling their height!
      if (next.lockActorOnScale && Math.abs(next.scale - prev.scale) > 1e-4 && prev.scale > 1e-4) {
        const k = next.scale / prev.scale;
        const scaledActors = actorsRef.current.map((a) => ({
          ...a,
          transform: {
            ...a.transform,
            x: Number((a.transform.x * k).toFixed(3)),
            z: Number((a.transform.z * k).toFixed(3)),
          },
        }));
        actorsRef.current = scaledActors;
        setActors(scaledActors);

        if (timelineRef.current.characterKeyframes.length > 0) {
          const nextTl: TimelineState = {
            ...timelineRef.current,
            characterKeyframes: timelineRef.current.characterKeyframes.map((kf) => ({
              ...kf,
              character: {
                ...kf.character,
                x: Number((kf.character.x * k).toFixed(3)),
                z: Number((kf.character.z * k).toFixed(3)),
              },
              actors: kf.actors?.map((snap) => ({
                ...snap,
                transform: {
                  ...snap.transform,
                  x: Number((snap.transform.x * k).toFixed(3)),
                  z: Number((snap.transform.z * k).toFixed(3)),
                },
              })),
            })),
          };
          timelineRef.current = nextTl;
          setTimeline(nextTl);
        }
      }

      setCameraOverride(null);
      applyTimeToScene(currentTimeRef.current, timelineRef.current, sceneSolveRef.current, next);
    },
    [applyTimeToScene, pushHistorySnapshot]
  );

  const handleToggleSceneSolve = useCallback(() => {
    const cur = sceneSolveRef.current;
    if (!cur) return;
    const next: SceneSolveState = { ...cur, enabled: !cur.enabled };
    sceneSolveRef.current = next;
    setSceneSolve(next);
    setCameraOverride(null);
    applyTimeToScene(currentTimeRef.current, timelineRef.current, next, worldAlignRef.current);
    setStatusMsg(next.enabled ? '已启用 COLMAP 3D 统一相机接管' : '已暂停 COLMAP 3D 接管（切换回手动透视）');
  }, [applyTimeToScene]);

  const handleClearSceneSolve = useCallback(() => {
    sceneSolveRef.current = null;
    const defAlign = createDefaultWorldAlign();
    worldAlignRef.current = defAlign;
    setSceneSolve(null);
    setWorldAlign(defAlign);
    setCameraOverride(null);
    setSfmStatus(null);
    applyTimeToScene(currentTimeRef.current, timelineRef.current, null, defAlign);
    setStatusMsg('已清除 COLMAP 3D 场景反求数据');
  }, [applyTimeToScene]);

  const handlePlaceActorInCurrentView = useCallback(() => {
    const act = actorsRef.current.find((a) => a.id === activeActorIdRef.current) ?? actorsRef.current[0];
    if (!act) return;
    const camEval = evaluateSceneCameraAtTime({
      time: currentTimeRef.current,
      sceneSolve: sceneSolveRef.current,
      worldAlign: worldAlignRef.current,
      cameraKeyframes: timelineRef.current.cameraKeyframes,
      fallbackCalibration: calibrationRef.current,
      fallbackOcclusion: occlusionRef.current.polygons,
      width: bgSource.width,
      height: bgSource.height,
      easing: timelineRef.current.easing,
      fallbackCrop: cropRef.current,
    });
    const hit = screenToGroundPlane(
      { x: 0.5, y: 0.74 },
      bgSource.width,
      bgSource.height,
      camEval.solvedCamera,
      act.transform.y
    );
    if (hit) {
      updateActorTransformWithAutoKey(act.id, (prev) => ({
        ...prev,
        x: Number(hit[0].toFixed(3)),
        z: Number(hit[2].toFixed(3)),
      }));
      setStatusMsg(`已将「${act.name}」移至当前画面中心地面 (${hit[0].toFixed(2)}, ${hit[2].toFixed(2)})`);
    } else {
      const cp = getCameraPosition(camEval.solvedCamera);
      const fwdX = -camEval.solvedCamera.xCam[2];
      const fwdZ = -camEval.solvedCamera.zCam[2];
      const fLen = Math.hypot(fwdX, fwdZ) || 1;
      const nx = Number((cp[0] + (fwdX / fLen) * 4.2).toFixed(3));
      const nz = Number((cp[2] + (fwdZ / fLen) * 4.2).toFixed(3));
      updateActorTransformWithAutoKey(act.id, (prev) => ({ ...prev, x: nx, z: nz }));
      setStatusMsg(`已将「${act.name}」移至镜头正前方 4.2m 处`);
    }
  }, [bgSource.width, bgSource.height, updateActorTransformWithAutoKey]);

  // Dynamic Video Auto-Relighting Track Scanner (for moving camera / walking in & out of shade!)
  const handleScanVideoLighting = async () => {
    if (!(bgElement instanceof HTMLVideoElement)) return;
    setIsPlaying(false);
    setVideoTrackBusy(true);
    setVideoTrackStatus('准备逐秒扫描实拍视频环境光...');
    try {
      const kfs = await scanVideoDynamicLighting({
        bgVideo: bgElement,
        bgWidth: bgSource.width,
        bgHeight: bgSource.height,
        charElement: actorElements[activeActor.id] ?? null,
        calibration: calibrationRef.current,
        actors: actorsRef.current,
        activeActorId: activeActorIdRef.current,
        baseRelighting: relightingRef.current,
        timeline: timelineRef.current,
        sceneSolve: sceneSolveRef.current,
        worldAlign: worldAlignRef.current,
        intervalSec: Math.max(0.4, Math.min(1.2, timelineRef.current.durationSec / 14)),
        onProgress: (pct, msg) => setVideoTrackStatus(`${msg} (${pct}%)`),
      });
      pushHistorySnapshot();
      const nextTl: TimelineState = {
        ...timelineRef.current,
        lightingKeyframes: kfs,
        easing: 'spline',
      };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
      if (kfs.length > 0) {
        const evalNow = evaluateLightingAtTime(
          currentTimeRef.current,
          kfs,
          [],
          relightingRef.current,
          'spline'
        );
        setRelighting(evalNow);
      }
      setVideoTrackStatus(`已完成动态跟光扫描！自动生成 ${kfs.length} 个平滑光影关键帧（可播放预览或逐帧微调）`);
      setStatusMsg(`已生成 ${kfs.length} 个视频动态跟光关键帧并写入「光影调色」轨道`);
    } catch (e) {
      setVideoTrackStatus(`扫描失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setVideoTrackBusy(false);
    }
  };

  // Occlusion Mask handlers
  const handleAddOcclusionPolygon = () => {
    pushHistorySnapshot();
    const id = `occ_${Date.now()}`;
    const prev = occlusionRef.current;
    const idx = prev.polygons.length + 1;
    const nextOcc: OcclusionState = {
      ...prev,
      enabled: true,
      activeId: id,
      polygons: [
        ...prev.polygons,
        { id, name: `前景遮罩 ${idx}`, enabled: true, points: [], featherPx: 1.5 },
      ],
    };
    occlusionRef.current = nextOcc;
    setOcclusion(nextOcc);
    isDrawingOcclusionRef.current = true;
    setIsDrawingOcclusion(true);
    setStatusMsg('请沿前景物体边缘左键逐点点击，双击或点绿点闭合。');
  };

  const handleFinishDrawingOcclusion = useCallback(() => {
    isDrawingOcclusionRef.current = false;
    setIsDrawingOcclusion(false);
    const prev = occlusionRef.current;
    const cleaned = prev.polygons.filter((p) => p.points.length >= 3);
    const activeStillExists = cleaned.some((p) => p.id === prev.activeId);
    const nextOcc: OcclusionState = {
      ...prev,
      polygons: cleaned,
      activeId: activeStillExists ? prev.activeId : cleaned[cleaned.length - 1]?.id ?? null,
    };
    occlusionRef.current = nextOcc;
    setOcclusion(nextOcc);

    const tl = timelineRef.current;
    const allowAutoCam = bgSourceKindRef.current === 'video' || tl.cameraKeyframes.length > 0;
    if (allowAutoCam && cleaned.length > 0) {
      const t = currentTimeRef.current;
      const eps = getKeyframeSnapEps(tl.fps);
      const onKf = tl.cameraKeyframes.some((k) => Math.abs(k.time - t) <= eps);
      if (tl.autoKey || (tl.autoUpdateExisting && onKf)) {
        upsertCameraKeyframeAt(t, calibrationRef.current, cleaned);
      }
    }
  }, [upsertCameraKeyframeAt]);

  const handleUndoLastOcclusionPoint = () => {
    if (!occlusion.activeId) return;
    const prev = occlusionRef.current;
    const nextOcc: OcclusionState = {
      ...prev,
      polygons: prev.polygons.map((p) =>
        p.id === prev.activeId ? { ...p, points: p.points.slice(0, -1) } : p
      ),
    };
    occlusionRef.current = nextOcc;
    setOcclusion(nextOcc);
  };

  const handleDeleteOcclusionPolygon = (id: string) => {
    pushHistorySnapshot();
    const prev = occlusionRef.current;
    const nextPolys = prev.polygons.filter((p) => p.id !== id);
    const nextOcc: OcclusionState = {
      ...prev,
      polygons: nextPolys,
      activeId: prev.activeId === id ? nextPolys[nextPolys.length - 1]?.id ?? null : prev.activeId,
    };
    occlusionRef.current = nextOcc;
    setOcclusion(nextOcc);
    if (timelineRef.current.cameraKeyframes.length > 0) {
      const nextTl: TimelineState = {
        ...timelineRef.current,
        cameraKeyframes: timelineRef.current.cameraKeyframes.map((k) =>
          k.occlusionPolygons
            ? { ...k, occlusionPolygons: k.occlusionPolygons.filter((p) => p.id !== id) }
            : k
        ),
      };
      timelineRef.current = nextTl;
      setTimeline(nextTl);
    }
    if (occlusion.activeId === id) setIsDrawingOcclusion(false);
  };

  // Save / Load Project JSON v7 (100% backward compatible with v1-v6, includes PR clips + COLMAP 3D solve!)
  const handleSaveProject = () => {
    const payload: ProjectFileV1 = {
      version: 7,
      savedAt: new Date().toISOString(),
      imageSize: { width: bgSource.width, height: bgSource.height },
      calibration,
      character: actors[0].transform,
      actors: actors.map((a) => ({
        id: a.id,
        name: a.name,
        visible: a.visible,
        transform: a.transform,
        lightOffset: a.lightOffset,
        layerAdjustments: a.layerAdjustments,
        opacityScope: a.opacityScope,
      })),
      bgLayerAdjustments,
      overlay,
      relighting,
      occlusion,
      crop,
      depthMap: {
        enabled: depthMap.enabled,
        name: depthMap.name,
        whiteIsNear: depthMap.whiteIsNear,
        nearMeters: depthMap.nearMeters,
        farMeters: depthMap.farMeters,
        autoOcclusionEnabled: depthMap.autoOcclusionEnabled,
        occlusionBiasMeters: depthMap.occlusionBiasMeters,
        occlusionSoftnessMeters: depthMap.occlusionSoftnessMeters,
        useForDof: depthMap.useForDof,
      },
      timeline,
      sceneSolve,
      worldAlign,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `南小科_溶v3工程_${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusMsg('已保存 v3.3 完整多角色 + 剪辑片段 + 透视 + 调色 + 3 轨关键帧工程 (.json)');
  };

  const handleLoadProject = async (file: File) => {
    try {
      const text = await file.text();
      const data = JSON.parse(text) as ProjectFileV1;
      if (!data.calibration || !data.character) {
        setStatusMsg('工程文件格式不正确');
        return;
      }
      setCalibration({ ...createDefaultCalibration(), ...data.calibration });
      const normalizeTransform = (tr: Partial<CharacterTransform>): CharacterTransform => ({
        ...createDefaultCharacter(),
        ...tr,
        yawDeg: tr.yawDeg ?? 0,
        pitchDeg: tr.pitchDeg ?? 0,
        rollDeg: tr.rollDeg ?? 0,
      });

      const loadedTimeline: TimelineState | null = data.timeline
        ? {
            ...createDefaultTimeline(),
            ...data.timeline,
            cameraKeyframes: (data.timeline.cameraKeyframes ?? []).map(
              ({ crop: _legacyCrop, ...rest }) => rest
            ),
            characterKeyframes: (data.timeline.characterKeyframes ?? []).map((kf) => ({
              ...kf,
              character: normalizeTransform(kf.character),
              actors: kf.actors?.map((a) => ({ ...a, transform: normalizeTransform(a.transform) })),
            })),
            clips:
              data.timeline.clips && data.timeline.clips.length > 0
                ? data.timeline.clips.map((c) =>
                    normalizeTimelineClip(c, data.timeline?.durationSec ?? 5)
                  )
                : createDefaultClipsForScene(
                    data.timeline.durationSec ?? 5,
                    bgSourceRef.current.name,
                    data.actors && data.actors.length > 0
                      ? data.actors.map((a) => ({ id: a.id, name: a.name }))
                      : actorsRef.current.map((a) => ({ id: a.id, name: a.name }))
                  ),
          }
        : null;

      const inferOpacityScope = (
        actorId: string,
        actorIdx: number,
        savedScope?: OpacityApplyScope
      ): OpacityApplyScope => {
        if (savedScope === 'all' || savedScope === 'keyframe') return savedScope;
        if (!loadedTimeline) return 'all';
        const opKfs = getActorOpacityKeyframes(loadedTimeline.characterKeyframes, actorId, actorIdx);
        const varies =
          opKfs.length >= 2 && opKfs.some((k) => Math.abs(k.opacity - opKfs[0].opacity) > 0.005);
        return varies ? 'keyframe' : 'all';
      };

      if (data.actors && data.actors.length > 0) {
        setActors((prev) =>
          data.actors!.map((saved, idx) => {
            const match = prev.find((p) => p.id === saved.id) ?? prev[idx] ?? prev[0];
            return {
              id: saved.id,
              name: saved.name,
              visible: saved.visible,
              source: match?.source ?? null,
              alphaBounds: match?.alphaBounds ?? null,
              transform: normalizeTransform(saved.transform),
              lightOffset: saved.lightOffset ?? { exposureMul: 1, tempShift: 0 },
              layerAdjustments: normalizeLayerAdjustments(saved.layerAdjustments),
              opacityScope: inferOpacityScope(saved.id, idx, saved.opacityScope),
            };
          })
        );
        setActiveActorId(data.actors[0].id);
        setLayerAdjustTarget(data.actors[0].id);
      } else {
        setActors((prev) =>
          prev.map((a, idx) =>
            idx === 0
              ? {
                  ...a,
                  transform: normalizeTransform(data.character),
                  layerAdjustments: createDefaultLayerAdjustments(),
                  opacityScope: inferOpacityScope(a.id, 0),
                }
              : a
          )
        );
      }
      setBgLayerAdjustments(normalizeLayerAdjustments(data.bgLayerAdjustments));
      if (data.overlay) setOverlay(data.overlay);
      if (data.relighting) setRelighting({ ...createDefaultRelighting(), ...data.relighting });
      if (data.occlusion) {
        const loadedOcc = { ...createDefaultOcclusion(), ...data.occlusion };
        occlusionRef.current = loadedOcc;
        setOcclusion(loadedOcc);
      }
      if (data.crop) setCrop({ ...createDefaultCrop(), ...data.crop });
      if (data.depthMap) setDepthMap((p) => ({ ...p, ...data.depthMap }));
      if (loadedTimeline) {
        setTimeline(loadedTimeline);
      }
      const loadedSolve = data.sceneSolve ?? null;
      const loadedAlign = normalizeWorldAlign(data.worldAlign);
      sceneSolveRef.current = loadedSolve;
      worldAlignRef.current = loadedAlign;
      setSceneSolve(loadedSolve);
      setWorldAlign(loadedAlign);
      setCameraOverride(null);
      undoStackRef.current = [];
      redoStackRef.current = [];
      syncHistoryFlags();
      setStatusMsg(`已载入工程：${file.name}${loadedSolve ? '（含 COLMAP 3D 场景反求数据）' : ''}`);
    } catch {
      setStatusMsg('读取工程 JSON 失败');
    }
  };

  const resetLinesForMode = (mode: CalibrationState['mode']) => {
    updateCalibrationWithAutoKey((prev) => ({
      ...prev,
      mode,
      freeHorizonLine: { a: { x: 0.12, y: 0.48 }, b: { x: 0.88, y: 0.48 } },
      xLines: [
        { a: { x: 0.1, y: 0.62 }, b: { x: 0.42, y: 0.56 } },
        { a: { x: 0.14, y: 0.84 }, b: { x: 0.48, y: 0.72 } },
      ],
      zLines:
        mode === 'one-point'
          ? [
              { a: { x: 0.16, y: 0.88 }, b: { x: 0.42, y: 0.54 } },
              { a: { x: 0.84, y: 0.88 }, b: { x: 0.58, y: 0.54 } },
            ]
          : [
              { a: { x: 0.88, y: 0.62 }, b: { x: 0.58, y: 0.56 } },
              { a: { x: 0.84, y: 0.84 }, b: { x: 0.52, y: 0.72 } },
            ],
    }));
  };

  const camPosNow = getCameraPosition(solvedCamera);
  const charDist = Math.hypot(
    activeActor.transform.x - camPosNow[0],
    activeActor.transform.z - camPosNow[2]
  );
  const activePoly = occlusion.polygons.find((p) => p.id === occlusion.activeId) ?? null;
  const colmapActive = Boolean(sceneSolve && sceneSolve.enabled && sceneSolve.keyframes.length >= 2);

  // Real-time WorldAlign control block (shared in Step 1 & Step 2 when COLMAP 3D solve is active!)
  const renderWorldAlignControls = () => {
    if (!colmapActive || !sceneSolve) return null;
    return (
      <div className="sub-feature-box track-feature-box">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#0c4a6e' }}>
            3D 场景实景微调（零重跑实时生效）
          </span>
          <button
            className="btn btn-sm"
            onClick={() => updateWorldAlign(() => createDefaultWorldAlign())}
            title="复位缩放与地面倾角微调"
          >
            <RotateCcw size={11} />
            复位
          </button>
        </div>

        <div className="field-row">
          <div className="field-label">
            <span>整体比例 / 机位高度缩放</span>
            <span className="field-value">
              {worldAlign.scale.toFixed(2)}× (H={solvedCamera.cameraHeight.toFixed(2)}m)
            </span>
          </div>
          <input
            type="range"
            min={0.25}
            max={4.0}
            step={0.02}
            value={worldAlign.scale}
            onDoubleClick={() => updateWorldAlign((p) => ({ ...p, scale: 1.0 }))}
            onChange={(e) =>
              updateWorldAlign((p) => ({ ...p, scale: Number(e.target.value) }))
            }
          />
          <label className="toggle-row" style={{ fontSize: 11.5 }}>
            <span>缩放场景时锁死角色脚底落点（调真实大小）</span>
            <input
              type="checkbox"
              checked={worldAlign.lockActorOnScale}
              onChange={(e) =>
                updateWorldAlign((p) => ({ ...p, lockActorOnScale: e.target.checked }))
              }
            />
          </label>
        </div>

        <div className="field-row">
          <div className="field-label">
            <span>地面上下高度微调</span>
            <span className="field-value">
              {worldAlign.offsetY >= 0 ? '+' : ''}
              {worldAlign.offsetY.toFixed(2)} m
            </span>
          </div>
          <input
            type="range"
            min={-3.0}
            max={3.0}
            step={0.02}
            value={worldAlign.offsetY}
            onDoubleClick={() => updateWorldAlign((p) => ({ ...p, offsetY: 0 }))}
            onChange={(e) =>
              updateWorldAlign((p) => ({ ...p, offsetY: Number(e.target.value) }))
            }
          />
        </div>

        <div className="dual-slider">
          <div className="field-row">
            <div className="field-label">
              <span>前后俯仰</span>
              <span className="field-value">{worldAlign.pitchDeg.toFixed(1)}°</span>
            </div>
            <input
              type="range"
              min={-25}
              max={25}
              step={0.2}
              value={worldAlign.pitchDeg}
              onDoubleClick={() => updateWorldAlign((p) => ({ ...p, pitchDeg: 0 }))}
              onChange={(e) =>
                updateWorldAlign((p) => ({ ...p, pitchDeg: Number(e.target.value) }))
              }
            />
          </div>
          <div className="field-row">
            <div className="field-label">
              <span>左右横滚</span>
              <span className="field-value">{worldAlign.rollDeg.toFixed(1)}°</span>
            </div>
            <input
              type="range"
              min={-25}
              max={25}
              step={0.2}
              value={worldAlign.rollDeg}
              onDoubleClick={() => updateWorldAlign((p) => ({ ...p, rollDeg: 0 }))}
              onChange={(e) =>
                updateWorldAlign((p) => ({ ...p, rollDeg: Number(e.target.value) }))
              }
            />
          </div>
        </div>

        <div className="field-row">
          <div className="field-label">
            <span>地面网格朝向旋转 (Yaw)</span>
            <span className="field-value">{worldAlign.yawDeg.toFixed(0)}°</span>
          </div>
          <input
            type="range"
            min={-180}
            max={180}
            step={1}
            value={worldAlign.yawDeg}
            onDoubleClick={() => updateWorldAlign((p) => ({ ...p, yawDeg: 0 }))}
            onChange={(e) =>
              updateWorldAlign((p) => ({ ...p, yawDeg: Number(e.target.value) }))
            }
          />
        </div>
      </div>
    );
  };

  return (
    <div className="studio-shell">
      {/* Top Header */}
      <header className="studio-header">
        <div className="brand-area">
          <div className="brand-dot">融</div>
          <div className="brand-text">
            <div className="brand-title">南小科 · 溶 v3.3</div>
            <div className="brand-sub">深度自动透视 · 电影级溶图</div>
          </div>
        </div>

        <nav className="step-tabs">
          <button
            className={`step-tab ${step === 'perspective' ? 'active' : ''}`}
            onClick={() => setStep('perspective')}
            title="1. 透视与楼梯/山地坡面标定"
          >
            <Compass size={13} />
            1. 透视
          </button>
          <button
            className={`step-tab ${step === 'scale' ? 'active' : ''}`}
            onClick={() => setStep('scale')}
            title="2. 参照物尺寸标尺"
          >
            <Ruler size={13} />
            2. 标尺
          </button>
          <button
            className={`step-tab ${step === 'place' ? 'active' : ''}`}
            onClick={() => setStep('place')}
            title="3. 多角色 3D 立牌摆位"
          >
            <User size={13} />
            3. 摆位
          </button>
          <button
            className={`step-tab ${step === 'composite' ? 'active' : ''}`}
            onClick={() => setStep('composite')}
            title="4. Lightroom 级调色溶图与前景遮挡"
          >
            <Sparkles size={13} />
            4. 溶图
          </button>
          <button
            className={`step-tab ${step === 'crop' ? 'active' : ''}`}
            title="5. 最终画幅构图裁剪与二次运镜"
            onClick={() => {
              setStep('crop');
              setOverlay((p) => ({
                ...p,
                showGrid: false,
                showHorizon: false,
                showVanishingPoints: false,
                showReferencePillar: false,
              }));
            }}
          >
            <Crop size={13} />
            5. 构图
          </button>
        </nav>

        <div className="header-actions">
          <button
            className="btn"
            onClick={handleUndo}
            disabled={!canUndo}
            title="撤销上一步操作 (Ctrl+Z)"
          >
            <Undo2 size={13} />
          </button>
          <button
            className="btn"
            onClick={handleRedo}
            disabled={!canRedo}
            title="重做操作 (Ctrl+Y / Ctrl+Shift+Z)"
          >
            <Redo2 size={13} />
          </button>
          <button
            className={`btn ${depthMap.url && depthMap.enabled ? 'btn-ai-active' : ''}`}
            onClick={() => setAiModalOpen(true)}
            title="导入/调用 AI 深度图实现自动前景遮挡与真景深，或配置视觉大模型精准分析打光"
          >
            <Cpu size={13} />
            AI/深度
          </button>
          <button className="btn" onClick={() => projectFileInputRef.current?.click()}>
            <FolderOpen size={13} />
            读工程
          </button>
          <button className="btn" onClick={handleSaveProject}>
            <Save size={13} />
            存工程
          </button>
          <button
            className="btn"
            onClick={() => viewportRef.current?.exportCompositePng(false)}
            title="按原始/裁切分辨率无损导出当前静帧 PNG"
          >
            <Download size={13} />
            PNG
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              setIsPlaying(false);
              setExportModalOpen(true);
            }}
          >
            <Film size={13} />
            导出视频/PR
          </button>
        </div>
      </header>

      {/* Hidden File Inputs */}
      <input
        ref={bgFileInputRef}
        type="file"
        accept="image/*,video/mp4,video/webm"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleBgFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={charFileInputRef}
        type="file"
        accept="image/png,image/webp,video/webm"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) loadAssetIntoActor(activeActor.id, f);
          e.target.value = '';
        }}
      />
      <input
        ref={addActorFileInputRef}
        type="file"
        accept="image/png,image/webp,video/webm"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleAddActorWithFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={projectFileInputRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleLoadProject(f);
          e.target.value = '';
        }}
      />

      {/* Main 3-Column Workspace */}
      <main className="studio-body">
        {/* Left Sidebar */}
        <aside className="side-panel">
          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left" style={{ whiteSpace: 'nowrap' }}>
                <ImageIcon size={14} />
                实拍背景素材
                {isLayerAdjustmentsActive(bgLayerAdjustments) && (
                  <span className="layer-active-dot" title="已启用背景图层 PS 精修" />
                )}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <button
                  className="icon-btn"
                  onClick={() => openLayerAdjustFor('background')}
                  title="精修背景图层（亮度 / 对比度 / 色阶 / 曲线 / 色彩平衡）"
                >
                  <SlidersHorizontal size={12} />
                </button>
                <button
                  className="btn btn-sm"
                  style={{ whiteSpace: 'nowrap' }}
                  onClick={loadBuiltInScene}
                >
                  示例楼道
                </button>
              </div>
            </div>
            <button
              className="btn btn-primary btn-block"
              onClick={() => bgFileInputRef.current?.click()}
            >
              导入实拍照片 / 空镜视频
            </button>
            <div className="file-meta">
              <div>
                <strong>{bgSource.name}</strong>
              </div>
              <div>
                {bgSource.width} × {bgSource.height}
                {bgSource.exifFocal35mm ? ` · EXIF ${bgSource.exifFocal35mm}mm` : ''}
                {depthMap.url && depthMap.enabled ? ' · 已挂载深度图' : ''}
              </div>
            </div>
          </section>

          {/* Multi-Character Layer Manager */}
          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left">
                <User size={14} />
                多角色立牌图层 ({actors.length})
              </span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  className="btn btn-sm"
                  onClick={() => addActorFileInputRef.current?.click()}
                  title="导入新角色立绘或 2.8 透明 WebM 作为额外立牌"
                >
                  <Plus size={12} />
                  添加
                </button>
                <button
                  className="btn btn-sm"
                  onClick={handleDuplicateActiveActor}
                  title="复制当前立牌"
                >
                  <Copy size={12} />
                </button>
              </div>
            </div>

            <div className="actor-list">
              {actors.map((act) => {
                const isAct = act.id === activeActor.id;
                const dAct = Math.hypot(
                  act.transform.x - camPosNow[0],
                  act.transform.z - camPosNow[2]
                );
                return (
                  <div
                    key={act.id}
                    className={`actor-item ${isAct ? 'active' : ''}`}
                    onClick={() => selectActorId(act.id)}
                  >
                    <div className="actor-item-main">
                      <span className="actor-name" title={act.source?.name ?? act.name}>
                        {act.name}
                      </span>
                      <span className="actor-meta">
                        {dAct.toFixed(1)}m · {act.transform.heightMeters.toFixed(2)}m
                        {act.transform.opacity < 0.995
                          ? ` · 透明${Math.round(act.transform.opacity * 100)}%`
                          : ''}
                      </span>
                    </div>
                    <div className="actor-item-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        className="icon-btn"
                        title="精修该人物图层（整体透明度 / 亮度 / 对比度 / 色阶）"
                        onClick={() => openLayerAdjustFor(act.id)}
                      >
                        <SlidersHorizontal size={11} />
                      </button>
                      <button
                        className="icon-btn"
                        title={act.visible ? '隐藏立牌' : '显示立牌'}
                        onClick={() =>
                          setActors((prev) =>
                            prev.map((a) => (a.id === act.id ? { ...a, visible: !a.visible } : a))
                          )
                        }
                      >
                        {act.visible ? <Eye size={12} /> : <EyeOff size={12} />}
                      </button>
                      {actors.length > 1 && (
                        <button
                          className="icon-btn danger"
                          title="删除此立牌"
                          onClick={() => handleDeleteActor(act.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <button
              className="btn btn-block"
              onClick={() => charFileInputRef.current?.click()}
            >
              替换当前立牌「{activeActor.name}」素材 (PNG / WebM)
            </button>
          </section>

          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left">
                <Camera size={14} />
                实时解算相机参数
              </span>
            </div>
            <div className="metrics-grid">
              <div className="metric-box">
                <div className="metric-k">
                  等效焦距 {solvedCamera.focalSolvedAuto ? '(自动)' : '(手动)'}
                </div>
                <div className="metric-v">{solvedCamera.focal35mm.toFixed(1)} mm</div>
              </div>
              <div className="metric-box">
                <div className="metric-k">垂直视角 vFOV</div>
                <div className="metric-v">{solvedCamera.vFovDeg.toFixed(1)}°</div>
              </div>
              <div className="metric-box">
                <div className="metric-k">机位离地高度</div>
                <div className="metric-v">{solvedCamera.cameraHeight.toFixed(2)} m</div>
              </div>
              <div className="metric-box">
                <div className="metric-k">俯仰 / 坡度</div>
                <div className="metric-v">
                  {solvedCamera.pitchDeg >= 0 ? '+' : ''}
                  {solvedCamera.pitchDeg.toFixed(1)}° /{' '}
                  {solvedCamera.groundSlopeDeg >= 0 ? '+' : ''}
                  {solvedCamera.groundSlopeDeg.toFixed(0)}°
                </div>
              </div>
            </div>
            {solvedCamera.warning && <div className="warn-banner">{solvedCamera.warning}</div>}
            {statusMsg && (
              <div className="file-meta" style={{ borderColor: '#bae6fd', background: '#f0f9ff' }}>
                {statusMsg}
              </div>
            )}
          </section>
        </aside>

        {/* Center Interactive Viewport + 3-Track Draggable Spline Timeline */}
        <section className="viewport-shell">
          <ViewportCanvas
            ref={viewportRef}
            bgSource={bgSource}
            bgElement={bgElement}
            actors={renderedActors}
            actorElements={actorElements}
            activeActorId={activeActor.id}
            onSelectActor={selectActorId}
            depthMap={depthMap}
            depthElement={depthElement}
            step={step}
            compositeSubTab={compositeSubTab}
            isDrawingOcclusion={isDrawingOcclusion}
            calibration={calibration}
            solvedCamera={solvedCamera}
            relighting={relighting}
            bgLayerAdjustments={bgLayerAdjustments}
            compareOriginal={compareOriginal}
            checkViewMode={checkViewMode}
            onChangeCheckViewMode={setCheckViewMode}
            onSetCompareOriginal={setCompareOriginal}
            occlusion={occlusion}
            crop={crop}
            overlay={overlay}
            onChangeCalibration={updateCalibrationWithAutoKey}
            onChangeActorTransform={updateActorTransformWithAutoKey}
            onChangeRelighting={updateRelightingWithAutoKey}
            onChangeOcclusion={updateOcclusionWithAutoKey}
            onChangeCrop={updateCropWithAutoKey}
            onFinishDrawingOcclusion={handleFinishDrawingOcclusion}
            sceneSolve={sceneSolve}
            worldAlign={worldAlign}
            cameraKeyframes={timeline.cameraKeyframes}
            timelineEasing={timeline.easing}
            onPlaceActorInCurrentView={handlePlaceActorInCurrentView}
            isPlaying={isPlaying}
            previewQuality={previewQuality}
            bgClipOpacity={bgClipOpacity}
            onPlaybackFps={setLiveFps}
          />
          <TimelineBar
            ref={timelineBarRef}
            timeline={timeline}
            bgSource={bgSource}
            actors={actors}
            activeActorId={activeActor.id}
            onSelectActor={selectActorId}
            sceneSolve={sceneSolve}
            currentTime={currentTime}
            isPlaying={isPlaying}
            liveFps={liveFps}
            previewQuality={previewQuality}
            onChangePreviewQuality={setPreviewQuality}
            proxyBusy={proxyBusy}
            proxyProgressText={proxyProgressText}
            hasAnyVideo={hasAnyVideo}
            hasActiveProxy={hasActiveProxy}
            onToggleProxy={handleToggleProxy}
            onSeek={handleSeekTime}
            onTogglePlay={() => setIsPlaying((p) => !p)}
            onChangeTimeline={handleChangeTimeline}
            onBeginClipEdit={handleBeginClipEdit}
            onChangeClips={handleChangeClips}
            onResetTrackClips={handleResetTrackClips}
            onToggleSceneSolve={handleToggleSceneSolve}
            onStatus={setStatusMsg}
            onAddCameraKeyframe={() => {
              pushHistorySnapshot();
              upsertCameraKeyframeAt(
                currentTime,
                calibrationRef.current,
                occlusionRef.current.polygons
              );
              setStatusMsg(`已在 ${currentTime.toFixed(2)}s 打下背景透视关键帧`);
            }}
            onDeleteCameraKeyframeAtCurrent={() => {
              pushHistorySnapshot();
              const prev = timelineRef.current;
              const eps = getKeyframeSnapEps(prev.fps);
              const nextTl: TimelineState = {
                ...prev,
                cameraKeyframes: prev.cameraKeyframes.filter(
                  (k) => Math.abs(k.time - currentTimeRef.current) > eps
                ),
              };
              timelineRef.current = nextTl;
              setTimeline(nextTl);
              setCameraOverride(null);
              applyTimeToScene(currentTimeRef.current, nextTl);
            }}
            onAddCharacterKeyframe={() => {
              pushHistorySnapshot();
              upsertCharacterKeyframeAt(currentTime, actorsRef.current);
              setStatusMsg(`已在 ${currentTime.toFixed(2)}s 打下全部立牌走位与姿态关键帧`);
            }}
            onDeleteCharacterKeyframeAtCurrent={() => {
              pushHistorySnapshot();
              const prev = timelineRef.current;
              const eps = getKeyframeSnapEps(prev.fps);
              const nextTl: TimelineState = {
                ...prev,
                characterKeyframes: prev.characterKeyframes.filter(
                  (k) => Math.abs(k.time - currentTimeRef.current) > eps
                ),
              };
              timelineRef.current = nextTl;
              setTimeline(nextTl);
              applyTimeToScene(currentTimeRef.current, nextTl);
            }}
            onAddLightingKeyframe={() => {
              pushHistorySnapshot();
              upsertLightingKeyframeAt(currentTime, relightingRef.current);
              setStatusMsg(`已在 ${currentTime.toFixed(2)}s 打下光影调色关键帧`);
            }}
            onDeleteLightingKeyframeAtCurrent={() => {
              pushHistorySnapshot();
              const prev = timelineRef.current;
              const eps = getKeyframeSnapEps(prev.fps);
              const nextTl: TimelineState = {
                ...prev,
                lightingKeyframes: prev.lightingKeyframes.filter(
                  (k) => Math.abs(k.time - currentTimeRef.current) > eps
                ),
              };
              timelineRef.current = nextTl;
              setTimeline(nextTl);
              applyTimeToScene(currentTimeRef.current, nextTl);
            }}
            onMoveKeyframeTime={handleMoveKeyframeTime}
            onSyncTrackToAllKeyframes={handleSyncTrackToAllKeyframes}
            onClearAllKeyframes={() => {
              pushHistorySnapshot();
              const prev = timelineRef.current;
              const nextTl: TimelineState = {
                ...prev,
                cameraKeyframes: [],
                characterKeyframes: [],
                lightingKeyframes: [],
              };
              timelineRef.current = nextTl;
              setTimeline(nextTl);
              setCameraOverride(null);
              applyTimeToScene(currentTimeRef.current, nextTl);
              setStatusMsg('已清空全部关键帧（Ctrl+Z 可撤销）');
            }}
          />
        </section>

        {/* Right Sidebar: Step-specific Controls */}
        <aside className="side-panel">
          {step === 'perspective' && (
            <section className="panel-card">
              <div className="card-title">
                <span className="card-title-left">
                  <Compass size={14} />
                  步骤 1：透视与坡面标定
                </span>
                <button
                  className="btn btn-sm"
                  onClick={() => resetLinesForMode(calibration.mode)}
                  title="重置参考线位置"
                >
                  <RotateCcw size={12} />
                </button>
              </div>

              {/* VIDEO MODE: Unified COLMAP Global 3D Scene Solve (replaces conflicting single-frame perspective!) */}
              {bgSource.kind === 'video' ? (
                <div className="sub-feature-box track-feature-box">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 700, color: '#0c4a6e' }}>
                      COLMAP 统一 3D 场景与焦距反求
                    </span>
                    {sceneSolve && (
                      <label className="track-inline-toggle">
                        <input
                          type="checkbox"
                          checked={sceneSolve.enabled}
                          onChange={handleToggleSceneSolve}
                        />
                        <span>{sceneSolve.enabled ? '已接管' : '已暂停'}</span>
                      </label>
                    )}
                  </div>

                  <p className="card-hint" style={{ margin: 0 }}>
                    一次解算<strong>真实等效焦距（自动适配横拍/竖拍）+ 每帧 6DoF 相机轨迹 + 3D 稀疏点云地面</strong>，一套坐标系管到底，彻底解决运镜透视打架与出画滑步。
                  </p>

                  {!sceneSolve && !sfmBusy && (
                    <div className="field-row">
                      <div className="field-label">
                        <span>初始焦距参考 (COLMAP 会自动精算)</span>
                        <span className="field-value">{calibration.focalLength35mm.toFixed(0)} mm</span>
                      </div>
                      <div className="preset-chips">
                        {LENS_PRESETS.slice(0, 5).map((preset) => (
                          <button
                            key={preset.mm}
                            className={`chip ${
                              Math.abs(calibration.focalLength35mm - preset.mm) < 1 ? 'active' : ''
                            }`}
                            onClick={() =>
                              updateCalibrationWithAutoKey((p) => ({
                                ...p,
                                focalLength35mm: preset.mm,
                              }))
                            }
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {!sfmBusy ? (
                    <button
                      className="btn btn-primary btn-block"
                      onClick={handleStartColmapSolve}
                      title="调用本地 pycolmap 子进程，一次性解算真实焦距、全片 6DoF 运镜轨迹与 3D 地面点云"
                    >
                      <Cpu size={14} />
                      {sceneSolve ? '重新运行 COLMAP 全局 3D 反求' : '一键 COLMAP 全局 3D 场景反求'}
                    </button>
                  ) : (
                    <div className="track-progress-wrap">
                      <div className="progress-head">
                        <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <Loader2 size={13} className="spin" />
                          {sfmStatus || '正在反求 3D 场景...'}
                        </span>
                        <strong>{sfmProgress}%</strong>
                      </div>
                      <div className="progress-bar-bg">
                        <div className="progress-bar-fill" style={{ width: `${sfmProgress}%` }} />
                      </div>
                      <button className="btn btn-sm btn-block" onClick={handleCancelColmapSolve}>
                        立即取消反求
                      </button>
                    </div>
                  )}

                  {sceneSolve && !sfmBusy && (
                    <div className="track-summary-box">
                      <div className="track-summary-row">
                        <strong>
                          {sceneSolve.motionType === '6dof' ? '6DoF 真 3D 已锁死' : '3DoF 摇镜模式'}
                        </strong>{' '}
                        · 实测焦距 <strong>{sceneSolve.focal35mm.toFixed(1)}mm</strong> · 注册{' '}
                        <strong>
                          {sceneSolve.registeredCount}/{sceneSolve.totalKeyframes}
                        </strong>{' '}
                        帧 · {sceneSolve.groundFitted ? '地面点云自动对齐 ✅' : '云台重力对齐'}
                      </div>
                      {sceneSolve.warning && (
                        <div className="warn-banner" style={{ margin: 0 }}>
                          {sceneSolve.warning}
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: 6 }}>
                        <label className="track-inline-toggle" style={{ flex: 1 }}>
                          <input
                            type="checkbox"
                            checked={overlay.showSfmPoints !== false}
                            onChange={(e) =>
                              setOverlay((p) => ({ ...p, showSfmPoints: e.target.checked }))
                            }
                          />
                          <span>显示 3D 点云 ({sceneSolve.previewPoints?.length ?? 0})</span>
                        </label>
                        <button
                          className="btn btn-sm"
                          style={{ color: '#be123c' }}
                          onClick={handleClearSceneSolve}
                          title="清除 COLMAP 3D 反求数据并回到手动模式"
                        >
                          <Trash2 size={12} />
                          清除
                        </button>
                      </div>
                    </div>
                  )}

                  {sfmStatus && !sfmBusy && !sceneSolve && (
                    <div className="warn-banner" style={{ margin: 0 }}>
                      {sfmStatus}
                    </div>
                  )}
                </div>
              ) : (
                /* STATIC PHOTO MODE: Zero-Line-Dragging One-Click AI Depth -> Auto 3D Ground RANSAC Perspective */
                <div className="sub-feature-box" style={{ background: '#f0fdf4', borderColor: '#bbf7d0' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: '#065f46' }}>
                      免拉线：AI 深度一键定透视
                    </span>
                    <button
                      className="btn btn-sm"
                      onClick={() => setAiModalOpen(true)}
                      title="切换相对/Metric真实米制模型或导入本地深度图"
                    >
                      模型设置
                    </button>
                  </div>
                  <button
                    className="btn btn-primary btn-block"
                    disabled={depthAutoBusy}
                    onClick={handleOneClickDepthAndPerspective}
                    title="调用本地 RTX 深度服务（0.16s）并用 3D 点云 RANSAC 自动拟合地平线、俯仰、横滚，同时自动对齐前景遮挡米制"
                  >
                    {depthAutoBusy ? <Loader2 size={14} className="spin" /> : <Cpu size={14} />}
                    {depthAutoBusy ? '正在计算深度并拟合地面...' : '一键 AI 深度图 + 自动定透视'}
                  </button>
                  {depthElement && depthMap.url && (
                    <button
                      className="btn btn-sm btn-block"
                      onClick={() => runDepthAutoPerspective(depthElement)}
                    >
                      <Compass size={12} />
                      用当前深度图重新拟合地平线与遮挡米制
                    </button>
                  )}
                </div>
              )}

              {colmapActive ? (
                renderWorldAlignControls()
              ) : (
                <>

              <div className="seg-group">
                <button
                  className={`seg-btn ${calibration.mode === 'one-point' ? 'active' : ''}`}
                  onClick={() => updateCalibrationWithAutoKey((p) => ({ ...p, mode: 'one-point' }))}
                >
                  一点(楼道)
                </button>
                <button
                  className={`seg-btn ${calibration.mode === 'two-point' ? 'active' : ''}`}
                  onClick={() => updateCalibrationWithAutoKey((p) => ({ ...p, mode: 'two-point' }))}
                >
                  两点(广场)
                </button>
                <button
                  className={`seg-btn ${calibration.mode === 'free-horizon' ? 'active' : ''}`}
                  onClick={() =>
                    updateCalibrationWithAutoKey((p) => ({ ...p, mode: 'free-horizon' }))
                  }
                >
                  自由地平线
                </button>
              </div>

              {calibration.mode === 'free-horizon' ? (
                <p className="card-hint">
                  <span className="legend-dot" style={{ background: '#10b981' }} />
                  专为<strong>山地、竹林、草坪、楼梯</strong>等无笔直地标场景设计！直接拖<strong>绿色眼平线</strong>到与相机镜头等高的位置，再调节下方坡度角让 3D 网格贴合斜坡/台阶即可。
                </p>
              ) : calibration.mode === 'one-point' ? (
                <>
                  <p className="card-hint">
                    <span className="legend-dot" style={{ background: '#2563eb' }} />
                    把<strong>两条蓝色纵深线</strong>贴齐走廊踢脚线或地砖缝（拖拽自动弹出 4× 放大镜）。
                  </p>
                  <label className="toggle-row">
                    <span>用绿色水平线校准画面歪斜</span>
                    <input
                      type="checkbox"
                      checked={calibration.useRollLine}
                      onChange={(e) =>
                        updateCalibrationWithAutoKey((p) => ({
                          ...p,
                          useRollLine: e.target.checked,
                        }))
                      }
                    />
                  </label>
                  {!calibration.useRollLine && (
                    <div className="field-row">
                      <div className="field-label">
                        <span>画面横滚角 (Roll)</span>
                        <span className="field-value">{calibration.manualRollDeg.toFixed(1)}°</span>
                      </div>
                      <input
                        type="range"
                        min={-15}
                        max={15}
                        step={0.1}
                        value={calibration.manualRollDeg}
                        onChange={(e) =>
                          updateCalibrationWithAutoKey((p) => ({
                            ...p,
                            manualRollDeg: Number(e.target.value),
                          }))
                        }
                      />
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="card-hint">
                    <span className="legend-dot" style={{ background: '#e11d48' }} />
                    <strong>红线 X</strong> 与{' '}
                    <span className="legend-dot" style={{ background: '#2563eb' }} />
                    <strong>蓝线 Z</strong> 贴齐两组垂直水平边，自动解算焦距。
                  </p>
                  <label className="toggle-row">
                    <span>由两点透视自动解算焦距</span>
                    <input
                      type="checkbox"
                      checked={calibration.autoFocalInTwoPoint}
                      onChange={(e) =>
                        updateCalibrationWithAutoKey((p) => ({
                          ...p,
                          autoFocalInTwoPoint: e.target.checked,
                        }))
                      }
                    />
                  </label>
                </>
              )}

              {(calibration.mode !== 'two-point' || !calibration.autoFocalInTwoPoint) && (
                <div className="field-row">
                  <div className="field-label">
                    <span>镜头等效焦距 (35mm)</span>
                    <span className="field-value">{calibration.focalLength35mm.toFixed(0)} mm</span>
                  </div>
                  <input
                    type="range"
                    min={12}
                    max={120}
                    step={1}
                    value={calibration.focalLength35mm}
                    onChange={(e) =>
                      updateCalibrationWithAutoKey((p) => ({
                        ...p,
                        focalLength35mm: Number(e.target.value),
                      }))
                    }
                  />
                  <div className="preset-chips">
                    {LENS_PRESETS.map((preset) => (
                      <button
                        key={preset.mm}
                        className={`chip ${
                          Math.abs(calibration.focalLength35mm - preset.mm) < 1 ? 'active' : ''
                        }`}
                        onClick={() =>
                          updateCalibrationWithAutoKey((p) => ({
                            ...p,
                            focalLength35mm: preset.mm,
                          }))
                        }
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Stairs / Mountain Slope Ground Plane Controls */}
              <div className="sub-feature-box">
                <div className="field-row">
                  <div className="field-label">
                    <span>地面坡度倾角 (楼梯 / 山坡)</span>
                    <span className="field-value">
                      {calibration.groundSlopeDeg > 0 ? '+' : ''}
                      {calibration.groundSlopeDeg.toFixed(0)}°
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-35}
                    max={35}
                    step={1}
                    value={calibration.groundSlopeDeg}
                    onDoubleClick={() =>
                      updateCalibrationWithAutoKey((p) => ({ ...p, groundSlopeDeg: 0 }))
                    }
                    onChange={(e) =>
                      updateCalibrationWithAutoKey((p) => ({
                        ...p,
                        groundSlopeDeg: Number(e.target.value),
                      }))
                    }
                  />
                  <div className="preset-chips">
                    {SLOPE_PRESETS.map((sp) => (
                      <button
                        key={sp.label}
                        className={`chip ${Math.abs(calibration.groundSlopeDeg - sp.deg) < 1 ? 'active' : ''}`}
                        onClick={() =>
                          updateCalibrationWithAutoKey((p) => ({ ...p, groundSlopeDeg: sp.deg }))
                        }
                      >
                        {sp.label}
                      </button>
                    ))}
                  </div>
                </div>
                {Math.abs(calibration.groundSlopeDeg) > 0.5 && (
                  <div className="field-row">
                    <div className="field-label">
                      <span>上坡朝向 (0°正前方 / ±90°侧向斜坡)</span>
                      <span className="field-value">{calibration.groundSlopeAzimuthDeg}°</span>
                    </div>
                    <input
                      type="range"
                      min={-180}
                      max={180}
                      step={5}
                      value={calibration.groundSlopeAzimuthDeg}
                      onDoubleClick={() =>
                        updateCalibrationWithAutoKey((p) => ({ ...p, groundSlopeAzimuthDeg: 0 }))
                      }
                      onChange={(e) =>
                        updateCalibrationWithAutoKey((p) => ({
                          ...p,
                          groundSlopeAzimuthDeg: Number(e.target.value),
                        }))
                      }
                    />
                  </div>
                )}
              </div>

              </>
              )}

              <button
                className="btn btn-primary btn-block"
                onClick={() => setStep(colmapActive ? 'place' : 'scale')}
              >
                {colmapActive ? '下一步：直接去摆位 →' : '下一步：尺寸标尺 →'}
              </button>
            </section>
          )}

          {step === 'scale' && (
            <section className="panel-card">
              <div className="card-title">
                <span className="card-title-left">
                  <Ruler size={14} />
                  步骤 2：背景尺寸标定
                </span>
              </div>

              {colmapActive ? (
                <>
                  <p className="card-hint">
                    当前已由 <strong>COLMAP 全局 3D 场景</strong>统一接管透视。直接拖动下方「整体比例」滑块即可实时缩放整个 3D 世界的真实米制大小（默认锁死角色脚底落点，看着门框或行人对齐 1.60m 身高即可）。
                  </p>
                  {renderWorldAlignControls()}
                </>
              ) : (
                <>

              <div className="seg-group">
                <button
                  className={`seg-btn ${calibration.scaleMode === 'vertical-ruler' ? 'active' : ''}`}
                  onClick={() =>
                    updateCalibrationWithAutoKey((p) => ({ ...p, scaleMode: 'vertical-ruler' }))
                  }
                >
                  竖直标尺
                </button>
                <button
                  className={`seg-btn ${calibration.scaleMode === 'ground-ruler' ? 'active' : ''}`}
                  onClick={() =>
                    updateCalibrationWithAutoKey((p) => ({ ...p, scaleMode: 'ground-ruler' }))
                  }
                >
                  地面距离
                </button>
                <button
                  className={`seg-btn ${calibration.scaleMode === 'camera-height' ? 'active' : ''}`}
                  onClick={() =>
                    updateCalibrationWithAutoKey((p) => ({ ...p, scaleMode: 'camera-height' }))
                  }
                >
                  机位高度
                </button>
              </div>

              {calibration.scaleMode === 'vertical-ruler' && (
                <>
                  <p className="card-hint">
                    黄色标尺<strong>底端</strong>对准参照物落地点（树干底/栏杆脚/门框底），<strong>顶端</strong>对准顶部，自动反算米制比例（支持楼梯斜坡）。
                  </p>
                  <div className="field-row">
                    <div className="field-label">
                      <span>参照物真实高度 (米)</span>
                      <input
                        type="number"
                        className="num-input"
                        min={0.1}
                        max={20}
                        step={0.05}
                        value={calibration.verticalRealMeters}
                        onChange={(e) =>
                          updateCalibrationWithAutoKey((p) => ({
                            ...p,
                            verticalRealMeters: Math.max(0.1, Number(e.target.value) || 0.1),
                          }))
                        }
                      />
                    </div>
                    <div className="preset-chips">
                      {VERTICAL_PRESETS.map((pr) => (
                        <button
                          key={pr.label}
                          className={`chip ${
                            Math.abs(calibration.verticalRealMeters - pr.m) < 0.01 ? 'active' : ''
                          }`}
                          onClick={() =>
                            updateCalibrationWithAutoKey((p) => ({
                              ...p,
                              verticalRealMeters: pr.m,
                            }))
                          }
                        >
                          {pr.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {calibration.scaleMode === 'ground-ruler' && (
                <>
                  <p className="card-hint">
                    将橙色标尺两端对准地面上已知长度的两点（如地砖边长、楼道宽度）。
                  </p>
                  <div className="field-row">
                    <div className="field-label">
                      <span>地面真实距离 (米)</span>
                      <input
                        type="number"
                        className="num-input"
                        min={0.1}
                        max={50}
                        step={0.05}
                        value={calibration.groundRealMeters}
                        onChange={(e) =>
                          updateCalibrationWithAutoKey((p) => ({
                            ...p,
                            groundRealMeters: Math.max(0.1, Number(e.target.value) || 0.1),
                          }))
                        }
                      />
                    </div>
                    <div className="preset-chips">
                      {GROUND_PRESETS.map((pr) => (
                        <button
                          key={pr.label}
                          className={`chip ${
                            Math.abs(calibration.groundRealMeters - pr.m) < 0.01 ? 'active' : ''
                          }`}
                          onClick={() =>
                            updateCalibrationWithAutoKey((p) => ({
                              ...p,
                              groundRealMeters: pr.m,
                            }))
                          }
                        >
                          {pr.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {calibration.scaleMode === 'camera-height' && (
                <div className="field-row">
                  <div className="field-label">
                    <span>拍摄时机位离地高度 (米)</span>
                    <span className="field-value">{calibration.manualCameraHeight.toFixed(2)} m</span>
                  </div>
                  <input
                    type="range"
                    min={0.3}
                    max={4.0}
                    step={0.05}
                    value={calibration.manualCameraHeight}
                    onChange={(e) =>
                      updateCalibrationWithAutoKey((p) => ({
                        ...p,
                        manualCameraHeight: Number(e.target.value),
                      }))
                    }
                  />
                </div>
              )}

              <div className="file-meta">
                当前反算机位高度：<strong>{solvedCamera.cameraHeight.toFixed(2)} m</strong>
              </div>
                </>
              )}

              <button className="btn btn-primary btn-block" onClick={() => setStep('place')}>
                下一步：立牌摆位 →
              </button>
            </section>
          )}

          {step === 'place' && (
            <section className="panel-card">
              <div className="card-title">
                <span className="card-title-left">
                  <User size={14} />
                  立牌摆位 · {activeActor.name}
                </span>
                <button
                  className="btn btn-sm"
                  onClick={handlePlaceActorInCurrentView}
                  title="将当前立牌快速放到当前画面中心地面"
                >
                  <RotateCcw size={12} />
                  移到当前画面
                </button>
              </div>

              <p className="card-hint">
                在画面地面/斜坡上<strong>点击或拖动</strong>角色；有多角色时点选人物自动切换并按 3D 远近遮挡。当前距镜头 <strong>{charDist.toFixed(2)} m</strong>。
              </p>

              <div className="field-row">
                <div className="field-label">
                  <span>角色真实身高 (米)</span>
                  <span className="field-value">
                    {activeActor.transform.heightMeters.toFixed(2)} m
                  </span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={2.4}
                  step={0.01}
                  value={activeActor.transform.heightMeters}
                  onChange={(e) =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                      ...p,
                      heightMeters: Number(e.target.value),
                    }))
                  }
                />
                <div className="preset-chips">
                  {HEIGHT_PRESETS.map((h) => (
                    <button
                      key={h}
                      className={`chip ${
                        Math.abs(activeActor.transform.heightMeters - h) < 0.005 ? 'active' : ''
                      }`}
                      onClick={() =>
                        updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                          ...p,
                          heightMeters: h,
                        }))
                      }
                    >
                      {h.toFixed(2)}m
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>左右 X / 纵深 Z (米)</span>
                  <span className="field-value">
                    {activeActor.transform.x.toFixed(2)} / {activeActor.transform.z.toFixed(2)}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <input
                    type="number"
                    className="num-input"
                    style={{ width: '100%' }}
                    step={0.1}
                    value={activeActor.transform.x}
                    onChange={(e) =>
                      updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                        ...p,
                        x: Number(e.target.value) || 0,
                      }))
                    }
                  />
                  <input
                    type="number"
                    className="num-input"
                    style={{ width: '100%' }}
                    step={0.2}
                    min={-200}
                    max={200}
                    value={activeActor.transform.z}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isFinite(v)) return;
                      updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                        ...p,
                        z: Math.max(-200, Math.min(200, v)),
                      }));
                    }}
                  />
                </div>
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>相对地面/坡面抬高 Y (台阶/桌台)</span>
                  <span className="field-value">{activeActor.transform.y.toFixed(2)} m</span>
                </div>
                <input
                  type="range"
                  min={-0.6}
                  max={2.0}
                  step={0.02}
                  value={activeActor.transform.y}
                  onDoubleClick={() =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({ ...p, y: 0 }))
                  }
                  onChange={(e) =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                      ...p,
                      y: Number(e.target.value),
                    }))
                  }
                />
              </div>

              <div className="seg-group">
                <button
                  className={`seg-btn ${
                    activeActor.transform.billboardMode === 'cylindrical' ? 'active' : ''
                  }`}
                  onClick={() =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                      ...p,
                      billboardMode: 'cylindrical',
                    }))
                  }
                >
                  Y轴立牌 (正对镜头)
                </button>
                <button
                  className={`seg-btn ${
                    activeActor.transform.billboardMode === 'fixed' ? 'active' : ''
                  }`}
                  onClick={() =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                      ...p,
                      billboardMode: 'fixed',
                    }))
                  }
                >
                  固定朝向 (手动转角)
                </button>
              </div>

              <div className="sub-feature-box">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 700, color: '#334155' }}>
                    3D 姿态旋转（脚底轴心 · 真实透视）
                  </span>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                        ...p,
                        yawDeg: 0,
                        pitchDeg: 0,
                        rollDeg: 0,
                      }))
                    }
                    title="将左右转、前后倾、左右歪全部归零"
                  >
                    归零
                  </button>
                </div>

                {activeActor.transform.billboardMode === 'fixed' && (
                  <div className="field-row">
                    <div className="field-label">
                      <span>左右转 (Yaw · Y轴)</span>
                      <span className="field-value">
                        {(activeActor.transform.yawDeg ?? 0).toFixed(0)}°
                      </span>
                    </div>
                    <input
                      type="range"
                      min={-180}
                      max={180}
                      step={1}
                      value={activeActor.transform.yawDeg ?? 0}
                      onChange={(e) =>
                        updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                          ...p,
                          yawDeg: Number(e.target.value),
                        }))
                      }
                    />
                  </div>
                )}

                <div className="field-row">
                  <div className="field-label">
                    <span>前后倾 (Pitch · X轴)</span>
                    <span className="field-value">
                      {(activeActor.transform.pitchDeg ?? 0) > 0.05
                        ? `前倾 ${(activeActor.transform.pitchDeg ?? 0).toFixed(1)}°`
                        : (activeActor.transform.pitchDeg ?? 0) < -0.05
                        ? `后仰 ${Math.abs(activeActor.transform.pitchDeg ?? 0).toFixed(1)}°`
                        : '0°'}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-90}
                    max={90}
                    step={0.5}
                    value={activeActor.transform.pitchDeg ?? 0}
                    onChange={(e) =>
                      updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                        ...p,
                        pitchDeg: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <div className="field-row">
                  <div className="field-label">
                    <span>左右歪 (Roll · Z轴)</span>
                    <span className="field-value">
                      {(activeActor.transform.rollDeg ?? 0) > 0.05
                        ? `右倾 ${(activeActor.transform.rollDeg ?? 0).toFixed(1)}°`
                        : (activeActor.transform.rollDeg ?? 0) < -0.05
                        ? `左倾 ${Math.abs(activeActor.transform.rollDeg ?? 0).toFixed(1)}°`
                        : '0°'}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-180}
                    max={180}
                    step={0.5}
                    value={activeActor.transform.rollDeg ?? 0}
                    onChange={(e) =>
                      updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                        ...p,
                        rollDeg: Number(e.target.value),
                      }))
                    }
                  />
                </div>
              </div>

              <label className="toggle-row">
                <span>水平镜像翻转立牌</span>
                <input
                  type="checkbox"
                  checked={activeActor.transform.flipX}
                  onChange={(e) =>
                    updateActorTransformWithAutoKey(activeActor.id, (p) => ({
                      ...p,
                      flipX: e.target.checked,
                    }))
                  }
                />
              </label>

              <label className="toggle-row">
                <span>
                  物理镜头景深虚化
                  {relighting.bgBlurEnabled ? ` (f/${relighting.dofFNumber.toFixed(1)})` : ''}
                </span>
                <input
                  type="checkbox"
                  checked={relighting.bgBlurEnabled}
                  onChange={(e) =>
                    updateRelightingWithAutoKey((p) => ({
                      ...p,
                      bgBlurEnabled: e.target.checked,
                    }))
                  }
                />
              </label>

              <button
                className="btn btn-primary btn-block"
                onClick={() => {
                  setStep('composite');
                  setOverlay((p) => ({
                    ...p,
                    showGrid: false,
                    showHorizon: false,
                    showVanishingPoints: false,
                    showReferencePillar: false,
                  }));
                }}
              >
                站位确认 → 下一步：专业调色与前景遮挡
              </button>
            </section>
          )}

          {step === 'composite' && (
            <>
              <div className="seg-group">
                <button
                  className={`seg-btn ${compositeSubTab === 'lighting' ? 'active' : ''}`}
                  onClick={() => setCompositeSubTab('lighting')}
                >
                  <Sun size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
                  溶图光影
                </button>
                <button
                  className={`seg-btn ${compositeSubTab === 'layers' ? 'active' : ''}`}
                  onClick={() => setCompositeSubTab('layers')}
                  title="各图层整体透明度（支持全轴或关键帧渐变）及 PS 级亮度/对比度/色阶/曲线/色彩平衡"
                >
                  <SlidersHorizontal size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
                  图层精修
                  {(isLayerAdjustmentsActive(bgLayerAdjustments) ||
                    actors.some(
                      (a) =>
                        isLayerAdjustmentsActive(a.layerAdjustments) ||
                        a.transform.opacity < 0.995
                    )) && <span className="section-dot" />}
                </button>
                <button
                  className={`seg-btn ${compositeSubTab === 'occlusion' ? 'active' : ''}`}
                  onClick={() => setCompositeSubTab('occlusion')}
                >
                  <Layers size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
                  前景遮挡 ({occlusion.polygons.length})
                </button>
              </div>

              {compositeSubTab === 'lighting' ? (
                <LightingPanel
                  activeActor={activeActor}
                  actorCount={actors.length}
                  bgElement={bgElement}
                  charElement={actorElements[activeActor.id] ?? null}
                  bgIsVideo={bgSource.kind === 'video'}
                  footNorm={activeFootNorm}
                  headNorm={activeHeadNorm}
                  relighting={relighting}
                  depthMap={depthMap}
                  focal35mm={solvedCamera.focal35mm}
                  cameraHeight={solvedCamera.cameraHeight}
                  actorFocusDistM={charDist}
                  compareOriginal={compareOriginal}
                  checkViewMode={checkViewMode}
                  isPlaying={isPlaying}
                  videoTrackBusy={videoTrackBusy}
                  videoTrackStatus={videoTrackStatus}
                  onChangeCheckViewMode={setCheckViewMode}
                  onSetCompareOriginal={setCompareOriginal}
                  onAutoSample={handleAutoSampleLighting}
                  onScanVideoLighting={handleScanVideoLighting}
                  onOpenAiModal={() => setAiModalOpen(true)}
                  onResetDefault={() =>
                    updateRelightingWithAutoKey(() => createDefaultRelighting())
                  }
                  onChangeActorTransform={(u) =>
                    updateActorTransformWithAutoKey(activeActor.id, u)
                  }
                  onChangeActorLightOffset={(u) =>
                    updateActorLightOffsetWithAutoKey(activeActor.id, u)
                  }
                  onChangeRelighting={updateRelightingWithAutoKey}
                />
              ) : compositeSubTab === 'layers' ? (
                <LayerAdjustPanel
                  selectedTarget={layerAdjustTarget}
                  onSelectTarget={(target) => {
                    setLayerAdjustTarget(target);
                    if (target !== 'background') setActiveActorId(target);
                  }}
                  bgElement={bgElement}
                  bgLayerAdjustments={bgLayerAdjustments}
                  onChangeBgLayerAdjustments={updateBgLayerAdjustments}
                  actors={actors}
                  actorElements={actorElements}
                  timeline={timeline}
                  currentTime={currentTime}
                  onSeek={handleSeekTime}
                  onChangeActorOpacity={handleChangeActorOpacity}
                  onChangeActorOpacityScope={handleChangeActorOpacityScope}
                  onLockActorOpacityKeyframe={handleLockActorOpacityKeyframe}
                  onRemoveActorOpacityKeyframe={handleRemoveActorOpacityKeyframe}
                  onChangeActorLayerAdjustments={updateActorLayerAdjustments}
                  onSyncActorAdjustmentsToAll={handleSyncActorAdjustmentsToAll}
                />
              ) : (
                <section className="panel-card">
                  <div className="card-title">
                    <span className="card-title-left">
                      <Layers size={14} />
                      前景遮挡遮罩 (手动钢笔 + AI 深度)
                    </span>
                    <label className="toggle-row" style={{ gap: 5, fontSize: 11.5 }}>
                      <span>总开关</span>
                      <input
                        type="checkbox"
                        checked={occlusion.enabled}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          updateOcclusionWithAutoKey((p) => ({ ...p, enabled: checked }));
                        }}
                      />
                    </label>
                  </div>

                  <button className="btn btn-sm btn-block" onClick={() => setAiModalOpen(true)}>
                    <Cpu size={13} />
                    {depthMap.url && depthMap.enabled
                      ? `已启用 AI 深度自动遮挡 (${depthMap.name}) — 点此微调`
                      : '懒得手动抠树枝/栏杆？点此导入 AI 深度图自动遮挡'}
                  </button>

                  {!isDrawingOcclusion ? (
                    <button
                      className="btn btn-primary btn-block"
                      onClick={handleAddOcclusionPolygon}
                    >
                      <Plus size={14} />
                      新建手动前景遮罩 (钢笔逐点勾勒)
                    </button>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <button className="btn btn-primary" onClick={handleFinishDrawingOcclusion}>
                        <Check size={14} />
                        完成闭合
                      </button>
                      <button className="btn" onClick={handleUndoLastOcclusionPoint}>
                        <Undo2 size={14} />
                        撤销上一点
                      </button>
                    </div>
                  )}

                  <label className="toggle-row">
                    <span>显示紫色遮罩区域提示</span>
                    <input
                      type="checkbox"
                      checked={occlusion.showOverlayTint}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const nextOcc = { ...occlusionRef.current, showOverlayTint: checked };
                        occlusionRef.current = nextOcc;
                        setOcclusion(nextOcc);
                      }}
                    />
                  </label>

                  {occlusion.polygons.length === 0 ? (
                    <div className="file-meta">
                      尚未添加手动遮罩。适合柱子、讲台、吧台等规则前景；复杂树枝/栏杆推荐直接用上方「AI 深度图」。
                    </div>
                  ) : (
                    <div className="mask-list">
                      {occlusion.polygons.map((poly) => {
                        const isActive = poly.id === occlusion.activeId;
                        return (
                          <div
                            key={poly.id}
                            className={`mask-item ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              if (!isDrawingOcclusion) {
                                const nextOcc = { ...occlusionRef.current, activeId: poly.id };
                                occlusionRef.current = nextOcc;
                                setOcclusion(nextOcc);
                              }
                            }}
                          >
                            <div className="mask-item-head">
                              <label
                                style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="checkbox"
                                  checked={poly.enabled}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    updateOcclusionWithAutoKey((prev) => ({
                                      ...prev,
                                      polygons: prev.polygons.map((item) =>
                                        item.id === poly.id
                                          ? { ...item, enabled: checked }
                                          : item
                                      ),
                                    }));
                                  }}
                                />
                                <span>
                                  {poly.name} ({poly.points.length}点)
                                </span>
                              </label>
                              <button
                                className="btn btn-sm btn-danger"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteOcclusionPolygon(poly.id);
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>

                            {isActive && (
                              <div className="field-row" onClick={(e) => e.stopPropagation()}>
                                <div className="field-label">
                                  <span>边缘羽化 (防锯齿)</span>
                                  <span className="field-value">{poly.featherPx.toFixed(1)} px</span>
                                </div>
                                <input
                                  type="range"
                                  min={0}
                                  max={8}
                                  step={0.5}
                                  value={poly.featherPx}
                                  onChange={(e) => {
                                    const val = Number(e.target.value);
                                    updateOcclusionWithAutoKey((prev) => ({
                                      ...prev,
                                      polygons: prev.polygons.map((item) =>
                                        item.id === poly.id
                                          ? { ...item, featherPx: val }
                                          : item
                                      ),
                                    }));
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {activePoly && !isDrawingOcclusion && (
                    <p className="card-hint">
                      微调技巧：拖紫点改轮廓、点白点插新点、右键紫点删点。
                    </p>
                  )}
                </section>
              )}
            </>
          )}

          {step === 'crop' && (
            <section className="panel-card">
              <div className="card-title">
                <span className="card-title-left">
                  <Crop size={14} />
                  全局统一构图裁剪
                </span>
                <label className="toggle-row" style={{ gap: 5, fontSize: 11.5, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  <span>启用裁剪</span>
                  <input
                    type="checkbox"
                    checked={crop.enabled}
                    onChange={(e) =>
                      updateCropWithAutoKey((p) => ({ ...p, enabled: e.target.checked }))
                    }
                  />
                </label>
              </div>

              <p className="card-hint">
                直接拖动画面裁切框或四角缩放；此裁切为全局固定画幅，播放与导出整段视频时保持统一构图不变，不随时间轴打关键帧变化。
              </p>

              <div className="field-row">
                <div className="field-label">
                  <span>目标成片画幅比例</span>
                  <span className="field-value">
                    {Math.round(crop.w * bgSource.width)} × {Math.round(crop.h * bgSource.height)}
                  </span>
                </div>
                <div className="preset-chips">
                  {CROP_PRESETS.map((pr) => (
                    <button
                      key={pr.id}
                      className={`chip ${
                        crop.aspectPreset === pr.id && (crop.enabled || pr.id === 'original')
                          ? 'active'
                          : ''
                      }`}
                      onClick={() => {
                        if (pr.id === 'original') {
                          updateCropWithAutoKey(() => createDefaultCrop());
                        } else {
                          const cx = crop.x + crop.w / 2;
                          const cy = crop.y + crop.h / 2;
                          updateCropWithAutoKey(() =>
                            fitCropToAspect(pr.id, bgSource.width, bgSource.height, cx, cy, 1.0)
                          );
                        }
                      }}
                    >
                      {pr.label}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    const ch = activeActor.transform;
                    const gy = getGroundElevationAt(ch.x, ch.z, solvedCamera);
                    const chest = worldToScreen(
                      [ch.x, gy + ch.y + ch.heightMeters * 0.58, ch.z],
                      bgSource.width,
                      bgSource.height,
                      solvedCamera
                    );
                    const cx = chest ? Math.max(0.05, Math.min(0.95, chest.x)) : 0.5;
                    const cy = chest ? Math.max(0.05, Math.min(0.95, chest.y)) : 0.5;
                    updateCropWithAutoKey((p) => {
                      const nx = Math.max(0, Math.min(1 - p.w, cx - p.w / 2));
                      const ny = Math.max(0, Math.min(1 - p.h, cy - p.h / 2));
                      return {
                        ...p,
                        enabled: true,
                        x: Number(nx.toFixed(4)),
                        y: Number(ny.toFixed(4)),
                      };
                    });
                  }}
                >
                  以角色居中构图
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => updateCropWithAutoKey(() => createDefaultCrop())}
                >
                  重置满画幅
                </button>
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>裁切画面缩放 (推近特写 ↔ 拉远全景)</span>
                  <span className="field-value">{Math.round(Math.max(crop.w, crop.h) * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.2}
                  max={1.0}
                  step={0.01}
                  value={Math.max(crop.w, crop.h)}
                  onChange={(e) => {
                    const targetScale = Number(e.target.value);
                    const cx = crop.x + crop.w / 2;
                    const cy = crop.y + crop.h / 2;
                    updateCropWithAutoKey((p) => {
                      const preset = p.aspectPreset === 'free' ? 'original' : p.aspectPreset;
                      return {
                        ...fitCropToAspect(
                          preset,
                          bgSource.width,
                          bgSource.height,
                          cx,
                          cy,
                          targetScale
                        ),
                        aspectPreset: p.aspectPreset,
                        showThirdsGrid: p.showThirdsGrid,
                      };
                    });
                  }}
                />
              </div>

              <label className="toggle-row">
                <span>显示三分法构图辅助线</span>
                <input
                  type="checkbox"
                  checked={crop.showThirdsGrid}
                  onChange={(e) => setCrop((p) => ({ ...p, showThirdsGrid: e.target.checked }))}
                />
              </label>

              <button
                className="btn btn-primary btn-block"
                onClick={() => {
                  setIsPlaying(false);
                  setExportModalOpen(true);
                }}
              >
                <Film size={14} />
                按此构图导出视频 / PR 工程 →
              </button>
            </section>
          )}

          {/* Persistent 3D Helper Display Controls */}
          <section className="panel-card">
            <div className="card-title">
              <span className="card-title-left">
                <Grid size={14} />
                透视网格与辅助视图
              </span>
              <button
                className="btn btn-sm"
                onClick={() => viewportRef.current?.resetView()}
                title="重置缩放与平移"
              >
                <Maximize2 size={12} />
                复位视图
              </button>
            </div>

            <label className="toggle-row">
              <span>显示 3D 透视地面/坡面网格</span>
              <input
                type="checkbox"
                checked={overlay.showGrid}
                onChange={(e) => setOverlay((p) => ({ ...p, showGrid: e.target.checked }))}
              />
            </label>

            {overlay.showGrid && (
              <div className="field-row">
                <div className="field-label">
                  <span>网格透明度 ({overlay.gridSizeMeters}m)</span>
                  <span className="field-value">{Math.round(overlay.gridOpacity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.15}
                  max={1}
                  step={0.05}
                  value={overlay.gridOpacity}
                  onChange={(e) =>
                    setOverlay((p) => ({ ...p, gridOpacity: Number(e.target.value) }))
                  }
                />
              </div>
            )}

            <label className="toggle-row">
              <span>显示地平线 (眼平线)</span>
              <input
                type="checkbox"
                checked={overlay.showHorizon}
                onChange={(e) => setOverlay((p) => ({ ...p, showHorizon: e.target.checked }))}
              />
            </label>

            <label className="toggle-row">
              <span>显示消失点标记</span>
              <input
                type="checkbox"
                checked={overlay.showVanishingPoints}
                onChange={(e) =>
                  setOverlay((p) => ({ ...p, showVanishingPoints: e.target.checked }))
                }
              />
            </label>

            <label className="toggle-row">
              <span>显示 3D 标尺验证柱</span>
              <input
                type="checkbox"
                checked={overlay.showReferencePillar}
                onChange={(e) =>
                  setOverlay((p) => ({ ...p, showReferencePillar: e.target.checked }))
                }
              />
            </label>

            {sceneSolve && sceneSolve.previewPoints && sceneSolve.previewPoints.length > 0 && (
              <label className="toggle-row">
                <span>显示 COLMAP 3D 稀疏点云 (绿=地面)</span>
                <input
                  type="checkbox"
                  checked={overlay.showSfmPoints !== false}
                  onChange={(e) =>
                    setOverlay((p) => ({ ...p, showSfmPoints: e.target.checked }))
                  }
                />
              </label>
            )}
          </section>
        </aside>
      </main>

      <ExportModal
        open={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        viewportRef={viewportRef}
        bgSource={bgSource}
        bgElement={bgElement}
        actors={actors}
        actorElements={actorElements}
        activeActorId={activeActor.id}
        calibration={calibration}
        relighting={relighting}
        bgLayerAdjustments={bgLayerAdjustments}
        occlusion={occlusion}
        crop={crop}
        depthMap={depthMap}
        overlay={overlay}
        timeline={timeline}
        sceneSolve={sceneSolve}
        worldAlign={worldAlign}
      />

      <AiModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        bgElement={bgElement}
        footNorm={activeFootNorm}
        headNorm={activeHeadNorm}
        depthMap={depthMap}
        onChangeDepthMap={setDepthMap}
        onLoadDepthImageUrl={handleLoadDepthImageUrl}
        onAutoSolvePerspectiveFromDepth={() => {
          if (depthElement) runDepthAutoPerspective(depthElement);
        }}
        onClearDepthMap={handleClearDepthMap}
        onApplyAiLighting={(patch, summary, suggestedFocal, suggestedSlope) => {
          updateRelightingWithAutoKey((prev) => ({ ...prev, ...patch }));
          if (suggestedFocal || suggestedSlope !== undefined) {
            updateCalibrationWithAutoKey((prev) => ({
              ...prev,
              focalLength35mm: suggestedFocal ?? prev.focalLength35mm,
              groundSlopeDeg:
                suggestedSlope !== undefined && Math.abs(prev.groundSlopeDeg) < 0.1
                  ? suggestedSlope
                  : prev.groundSlopeDeg,
            }));
          }
          setStatusMsg(`AI 视觉诊断：${summary}`);
        }}
      />
    </div>
  );
}

export default App;
