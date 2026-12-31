export interface Point2D {
  /** Normalized image X in [0, 1] (0 = left, 1 = right) */
  x: number;
  /** Normalized image Y in [0, 1] (0 = top, 1 = bottom) */
  y: number;
}

export interface LineSegment2D {
  a: Point2D;
  b: Point2D;
}

export type PerspectiveMode = 'one-point' | 'two-point' | 'free-horizon';
export type ScaleMode = 'vertical-ruler' | 'ground-ruler' | 'camera-height';
export type WorkflowStep = 'perspective' | 'scale' | 'place' | 'composite' | 'crop';
export type CropAspectPreset = 'free' | 'original' | '16:9' | '9:16' | '3:4' | '4:3' | '1:1' | '2.35:1';

export interface CropSettings {
  enabled: boolean;
  aspectPreset: CropAspectPreset;
  /** Normalized [0..1] crop rectangle relative to original full frame */
  x: number;
  y: number;
  w: number;
  h: number;
  showThirdsGrid: boolean;
}

export type CompositeSubTab = 'lighting' | 'layers' | 'occlusion';
export type BillboardMode = 'cylindrical' | 'fixed';
export type OpacityApplyScope = 'all' | 'keyframe';
export type PreviewQualityMode = 'auto' | 'full' | 'half' | 'quarter';

/**
 * Premiere Pro-style non-linear media clip segment on a timeline track.
 * trackId === 'bg' represents the V1 background media track;
 * any other trackId matches an ActorItem['id'] (V2, V3, ... character tracks).
 */
export interface TimelineClip {
  id: string;
  trackId: string;
  name: string;
  /** Timeline start time in seconds (>= 0) */
  start: number;
  /** Timeline end time in seconds (> start) */
  end: number;
  /** Media in-point offset in seconds inside the source video (0 for static images) */
  sourceIn: number;
  /** Playback speed multiplier (0.25 .. 4.0, default 1.0) */
  speed: number;
  /** Whether source video loops when clip length exceeds source duration */
  loop: boolean;
  /** Whether clip is active/visible (disabled clips stay on timeline hatched, like PR Shift+E) */
  enabled: boolean;
  /** Clip-level opacity multiplier (0 .. 1) */
  opacity: number;
  /** Smooth fade-in duration in seconds */
  fadeInSec: number;
  /** Smooth fade-out duration in seconds */
  fadeOutSec: number;
}

/**
 * Photoshop-style per-layer color & tone adjustments (Image -> Adjustments):
 * Applied independently to Background Layer (incl. foreground occlusion & multiply shadow floor)
 * or each Character Layer (post-relighting). Defaults to applied across ALL timeline frames.
 */
export interface LayerColorAdjustments {
  enabled: boolean;
  /** Brightness (-100 .. +100, 0 = neutral) */
  brightness: number;
  /** Contrast (-100 .. +100, 0 = neutral) */
  contrast: number;
  /** Photoshop Exposure EV (-2.5 .. +2.5, 0 = neutral) */
  exposureEV: number;
  /** Photoshop Exposure Offset (-0.25 .. +0.25, 0 = neutral) */
  offset: number;
  /** Photoshop Levels Input Black (0 .. 253, default 0) */
  levelsInBlack: number;
  /** Photoshop Levels Midtone Gamma (0.20 .. 3.50, default 1.0) */
  levelsGamma: number;
  /** Photoshop Levels Input White (2 .. 255, default 255) */
  levelsInWhite: number;
  /** Photoshop Levels Output Black (0 .. 255, default 0) */
  levelsOutBlack: number;
  /** Photoshop Levels Output White (0 .. 255, default 255) */
  levelsOutWhite: number;
  /** Highlights recovery/boost (-100 .. +100, 0 = neutral) */
  highlights: number;
  /** Shadows lift/deepen (-100 .. +100, 0 = neutral) */
  shadows: number;
  /** 5-point monotone cubic RGB tone curve at x = [0, 0.25, 0.5, 0.75, 1.0] */
  curvePoints: [number, number, number, number, number];
  /** Hue rotation in degrees (-180 .. +180, 0 = neutral) */
  hueDeg: number;
  /** Saturation shift (-100 .. +100, 0 = neutral) */
  saturation: number;
  /** Vibrance / smart natural saturation (-100 .. +100, 0 = neutral) */
  vibrance: number;
  /** Color Balance [Cyan-Red, Magenta-Green, Yellow-Blue] (-100 .. +100) */
  balanceShadows: [number, number, number];
  balanceMidtones: [number, number, number];
  balanceHighlights: [number, number, number];
}

export interface CalibrationState {
  mode: PerspectiveMode;
  xLines: [LineSegment2D, LineSegment2D];
  zLines: [LineSegment2D, LineSegment2D];
  rollLine: LineSegment2D;
  useRollLine: boolean;
  manualRollDeg: number;
  autoFocalInTwoPoint: boolean;
  focalLength35mm: number;

  /** Mode 3 ('free-horizon'): Direct draggable horizon/eye-level line for mountains/forests/stairs */
  freeHorizonLine: LineSegment2D;
  /** Optional ground slope pitch in degrees (-35° downhill .. +35° uphill/stairs!) */
  groundSlopeDeg: number;
  /** Slope facing direction in degrees relative to camera forward (-180..180, 0 = uphill away from camera) */
  groundSlopeAzimuthDeg: number;

  scaleMode: ScaleMode;
  verticalRuler: LineSegment2D;
  verticalRealMeters: number;
  groundRuler: LineSegment2D;
  groundRealMeters: number;
  manualCameraHeight: number;
}

export interface CharacterTransform {
  x: number;
  y: number;
  z: number;
  heightMeters: number;
  billboardMode: BillboardMode;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  flipX: boolean;
  opacity: number;
  showContactShadow: boolean;
  contactShadowOpacity: number;
}

export interface ActorLightOffset {
  /** Per-actor exposure multiplier (0.5 .. 1.6, 1.0 = follow scene lighting) */
  exposureMul: number;
  /** Per-actor temperature shift (-0.5 .. +0.5) */
  tempShift: number;
}

export interface ActorItem {
  id: string;
  name: string;
  visible: boolean;
  source: MediaSourceInfo | null;
  alphaBounds: AlphaBounds | null;
  transform: CharacterTransform;
  lightOffset: ActorLightOffset;
  /** Independent Photoshop-style per-actor layer grading (applied across all time by default) */
  layerAdjustments: LayerColorAdjustments;
  /** Whether editing post-FX master opacity applies to entire timeline or keyframes with frame-to-frame fade */
  opacityScope: OpacityApplyScope;
}

export type GoboPattern = 'none' | 'leaves' | 'window' | 'spotlight' | 'half-shadow';
export type SensorFormatId = 'full-frame' | 'apsc' | 'one-inch' | 'phone';
export type DofSceneModel = 'ground-outdoor' | 'corridor-box' | 'flat' | 'depth-map';
export type CheckViewMode = 'final' | 'luma' | 'saturation';
export type GlobalGradePreset =
  | 'none'
  | 'natural-film'
  | 'clean-japanese'
  | 'cinematic-teal'
  | 'warm-sun'
  | 'rainy-cool';

export interface RelightingSettings {
  enabled: boolean;

  /** Lightroom-style Basic Tone Controls */
  /** Exposure multiplier (0.25 .. 1.65, 1.0 = neutral) */
  exposure: number;
  /** Midtone brightness gamma (0.65 .. 1.45, 1.0 = neutral) */
  gamma: number;
  /** Contrast around mid-gray (0.6 .. 1.55, 1.0 = neutral) */
  contrast: number;
  /** Independent Highlights recovery/boost (-1.0 .. +1.0, negative recovers blown white clothes!) */
  highlights: number;
  /** Independent Shadows lift/deepen (-1.0 .. +1.0, lifts darks cleanly without gray fog!) */
  shadows: number;
  /** White Balance Temperature (-1.0 cool blue .. +1.0 warm golden) */
  temperature: number;
  /** White Balance Tint (-1.0 green .. +1.0 magenta) */
  tint: number;
  /** Saturation multiplier (0.3 .. 1.45) */
  saturation: number;
  /** Filmic highlight ceiling (0.70 .. 1.0) so white clothes don't glow brighter than real scene */
  highlightCeiling: number;
  /** Protects warm anime skin tones from muddy green/gray ambient shifts (0 .. 1) */
  skinProtectStrength: number;

  /** Dual-hemisphere ambient lighting: top sky/ceiling + bottom ground bounce */
  skyColor: string;
  groundBounceColor: string;
  ambientColor: string;
  ambientStrength: number;
  groundBounceStrength: number;
  groundAoStrength: number;
  aerialHazeStrength: number;

  /** Black level lift RGB hex & strength */
  blackLiftColor: string;
  blackLiftStrength: number;

  /** Strictly Background-Aware Backlight Soft Contour Halo & Light Wrap */
  innerGlowStrength: number;
  innerGlowRadiusPx: number;
  outerHaloStrength: number;
  outerHaloRadiusPx: number;
  haloColor: string;
  haloUseBgColor: number;
  lightWrapThreshold: number;
  haloDirectionalWeight: number;
  hairTranslucency: number;
  lightWrapStrength: number;
  lightWrapRadiusPx: number;

  /** Pseudo-3D contour normal shading + dual-color rim/shadow complement + SSS warm terminator */
  directionalShadeStrength: number;
  /** Main key light intensity multiplier (0.0 .. 2.0, 1.0 = standard) */
  keyLightIntensity: number;
  shadowTintColor: string;
  sunKeyColor: string;
  sssWarmth: number;
  /** Secondary 3D Fill / Face Light (same 3D sphere + compass control as Main Light!) */
  fillLightEnabled: boolean;
  fillLightAzimuthDeg: number;
  fillLightElevationDeg: number;
  fillLightIntensity: number;
  fillLightColor: string;
  /** 0 = full-body fill, 1 = focused softly on face & upper body */
  fillLightFaceFocus: number;
  rimLightStrength: number;
  /** Independent Edge Rim Light (轮廓光) controls: position angle, angular spread, width, softness & color */
  rimLightFollowMain: boolean;
  rimLightAngleDeg: number;
  rimLightSpreadDeg: number;
  rimLightWidthPx: number;
  rimLightSoftness: number;
  rimLightColor: string;

  /** Interactive On-Canvas Environment Shadow Split Line (Awning / Wall Shade) */
  shadowSplitEnabled: boolean;
  shadowSplitA: Point2D;
  shadowSplitB: Point2D;
  shadowSplitInvert: boolean;
  shadowSplitStrength: number;
  shadowSplitSoftness: number;
  shadowSplitSunBoost: number;

  /** Real-scene local brightness field & procedural campus gobo light patches */
  localLightFieldStrength: number;
  goboPattern: GoboPattern;
  goboStrength: number;
  goboScale: number;
  goboAngleDeg: number;
  goboSoftness: number;

  /** Optical & Sensor Matching */
  softnessPx: number;
  edgeFeatherPx: number;
  chromaticAberration: number;
  grainStrength: number;

  /** Global Finishing ("Weld" Character + Background + Foreground into ONE unified camera!) */
  globalGradePreset: GlobalGradePreset;
  globalGradeStrength: number;
  globalVignette: number;
  lensFlareEnabled: boolean;
  lensFlarePos: Point2D;
  lensFlareStrength: number;
  lensFlareColor: string;

  /** Physical Thin-Lens Depth-of-Field Bokeh Blur */
  bgBlurEnabled: boolean;
  bgBlurMode: 'auto-distance' | 'manual';
  bgBlurStrengthPx: number;
  bgBlurFocusDistM: number;
  dofFNumber: number;
  dofSensorFormat: SensorFormatId;
  dofSceneModel: DofSceneModel;
  dofBokehHighlight: number;
  dofCorridorHalfWidthM: number;
  dofFarWallDistM: number;

  /** Cast silhouette shadow on 3D ground/slope plane */
  castShadowEnabled: boolean;
  lightAzimuthDeg: number;
  lightElevationDeg: number;
  castShadowOpacity: number;
  castShadowSoftness: number;
  castShadowColor: string;
  castShadowMultiply: boolean;

  /** Wet / Glossy Floor Reflection */
  reflectionEnabled: boolean;
  reflectionOpacity: number;
  reflectionBlurPx: number;
  reflectionFade: number;
}

export type DepthModelKey = 'base' | 'metric-outdoor' | 'metric-indoor' | 'large';

export interface DepthMapState {
  enabled: boolean;
  url: string | null;
  name: string | null;
  /** true = model returned calibrated real-world meters (Metric model) */
  isMetric?: boolean;
  /** true = brighter pixel means closer to camera (Depth-Anything / MiDaS default!) */
  whiteIsNear: boolean;
  /** Physical distance (m) corresponding to closest depth value (1.0) */
  nearMeters: number;
  /** Physical distance (m) corresponding to farthest depth value (0.0) */
  farMeters: number;
  /** Auto foreground occlusion using Depth Map: real objects closer than actor occlude actor! */
  autoOcclusionEnabled: boolean;
  /** Depth bias in meters (adjusts occlusion cutoff front/back slightly) */
  occlusionBiasMeters: number;
  /** Softness of depth occlusion edge in meters */
  occlusionSoftnessMeters: number;
  /** Use depth map for per-pixel real physical DoF bokeh */
  useForDof: boolean;
}

export type AiProviderKind = 'openai-compatible' | 'gemini' | 'custom-webhook';

export interface AiConfigState {
  provider: AiProviderKind;
  endpoint: string;
  apiKey: string;
  model: string;
  /** Optional local/cloud depth estimation HTTP endpoint (POST {imageBase64} -> {depthBase64}) */
  depthEndpoint: string;
  /** Preferred depth model on local depth_server.py */
  depthModel: DepthModelKey;
}

export interface OcclusionPolygon {
  id: string;
  name: string;
  enabled: boolean;
  points: Point2D[];
  featherPx: number;
}

export interface OcclusionState {
  enabled: boolean;
  showOverlayTint: boolean;
  polygons: OcclusionPolygon[];
  activeId: string | null;
}

export interface OverlayOptions {
  showGrid: boolean;
  gridSizeMeters: number;
  gridOpacity: number;
  showHorizon: boolean;
  showVanishingPoints: boolean;
  showReferencePillar: boolean;
  showControlLinesInPlaceStep: boolean;
  showSfmPoints?: boolean;
}

export interface AlphaBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
}

export interface SolvedCamera {
  valid: boolean;
  warning?: string;
  focalPx: number;
  focal35mm: number;
  focalSolvedAuto: boolean;
  vFovDeg: number;
  cameraHeight: number;
  /** Full 3D world position [x, y, z] (defaults to [0, cameraHeight, 0] for static photos / pure-rotation) */
  cameraPosition?: [number, number, number];
  pitchDeg: number;
  rollDeg: number;
  xCam: [number, number, number];
  yCam: [number, number, number];
  zCam: [number, number, number];
  /** Ground/Slope plane normal in world space (always [0,1,0] when flat, tilted on stairs/hills!) */
  groundNormal: [number, number, number];
  /** Reference anchor point lying on the ground/slope plane (default [0, 0, -4]) */
  groundOrigin: [number, number, number];
  groundSlopeDeg: number;
  horizonLine: [Point2D, Point2D] | null;
  vpX: Point2D | null;
  vpZ: Point2D | null;
  refGroundStart: [number, number, number] | null;
  refGroundEnd: [number, number, number] | null;
}

export interface MediaSourceInfo {
  name: string;
  kind: 'image' | 'video';
  url: string;
  width: number;
  height: number;
  durationSec?: number;
  exifFocal35mm?: number | null;
  file?: File | null;
  /** Optional fast low-bitrate proxy video URL used strictly for silky preview/scrubbing */
  proxyUrl?: string | null;
}

export type EasingMode = 'spline' | 'ease-in-out' | 'linear' | 'hold';

export interface CameraKeyframe {
  id: string;
  time: number;
  calibration: CalibrationState;
  occlusionPolygons?: OcclusionPolygon[];
  crop?: CropSettings;
}

export interface ActorKeyframeSnapshot {
  id: string;
  transform: CharacterTransform;
  lightOffset?: ActorLightOffset;
  /** Undefined or true = contributes 3D pose (x, y, z, yaw, pitch, roll) to interpolation */
  hasPose?: boolean;
  /** Undefined or true = contributes post-FX master opacity to interpolation */
  hasOpacity?: boolean;
}

export interface CharacterKeyframe {
  id: string;
  time: number;
  /** Primary/legacy character snapshot (kept for backward compatibility) */
  character: CharacterTransform;
  /** Multi-actor snapshots for all actors in the scene */
  actors?: ActorKeyframeSnapshot[];
  /** 'opacity' marks a keyframe added solely for post-FX opacity fading without pinning 3D walk pose */
  kind?: 'full' | 'opacity';
  /** Legacy embedded lighting patch (migrated cleanly if lightingKeyframes is empty) */
  relightingPatch?: Partial<RelightingSettings>;
}

/** Dedicated Lighting/Relighting Keyframe Track (supports video auto-track lighting & full grading animation!) */
export interface LightingKeyframe {
  id: string;
  time: number;
  patch: Pick<
    RelightingSettings,
    | 'exposure'
    | 'gamma'
    | 'contrast'
    | 'highlights'
    | 'shadows'
    | 'temperature'
    | 'tint'
    | 'saturation'
    | 'blackLiftStrength'
    | 'directionalShadeStrength'
    | 'lightAzimuthDeg'
    | 'lightElevationDeg'
    | 'castShadowOpacity'
    | 'castShadowSoftness'
    | 'dofFNumber'
    | 'shadowSplitA'
    | 'shadowSplitB'
    | 'shadowSplitStrength'
    | 'lensFlarePos'
    | 'lensFlareStrength'
  >;
}

export interface TimelineState {
  durationSec: number;
  fps: number;
  easing: EasingMode;
  autoKey: boolean;
  autoUpdateExisting: boolean;
  cameraKeyframes: CameraKeyframe[];
  characterKeyframes: CharacterKeyframe[];
  lightingKeyframes: LightingKeyframe[];
  /** Premiere Pro-style multi-track media clips (V1 bg + V2/V3... actors) */
  clips?: TimelineClip[];
}

/** Lightweight mutable alignment for a COLMAP 3D scene solve (stored in Undo/Redo; zero re-solve!) */
export interface WorldAlignSettings {
  scale: number;
  offsetY: number;
  pitchDeg: number;
  rollDeg: number;
  yawDeg: number;
  lockActorOnScale: boolean;
}

/** Immutable globally bundle-adjusted COLMAP 3D scene solve (kept outside per-drag Undo deep clones) */
export interface SceneSolveState {
  enabled: boolean;
  motionType: '6dof' | 'pure-rotation';
  solverUsed?: string;
  nativeWidth: number;
  nativeHeight: number;
  solvedFps: number;
  durationSec?: number;
  videoName?: string;
  focalPx: number;
  focal35mm: number;
  radialK1: number;
  registeredCount: number;
  totalKeyframes: number;
  groundFitted: boolean;
  groundInliers?: number;
  defaultCameraHeight: number;
  warning?: string | null;
  /** Compact sorted keyframes: [timeSec, qx, qy, qz, qw, cx, cy, cz] */
  keyframes: Array<[number, number, number, number, number, number, number, number]>;
  /** Downsampled 3D sparse preview cloud: [x, y, z, isGround(0|1)] */
  previewPoints?: Array<[number, number, number, 0 | 1]>;
  elapsedSec?: number;
  createdAt?: string;
}

export interface ProjectFileV1 {
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  savedAt: string;
  imageSize: { width: number; height: number };
  calibration: CalibrationState;
  character: CharacterTransform;
  actors?: Array<{
    id: string;
    name: string;
    visible: boolean;
    transform: CharacterTransform;
    lightOffset: ActorLightOffset;
    layerAdjustments?: LayerColorAdjustments;
    opacityScope?: OpacityApplyScope;
  }>;
  bgLayerAdjustments?: LayerColorAdjustments;
  overlay: OverlayOptions;
  relighting?: RelightingSettings;
  occlusion?: OcclusionState;
  crop?: CropSettings;
  depthMap?: Omit<DepthMapState, 'url'>;
  timeline?: TimelineState;
  sceneSolve?: SceneSolveState | null;
  worldAlign?: WorldAlignSettings;
}
