import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { getPresetTargetAspect } from '../math/crop';
import {
  applySolvedCameraToThree,
  getCameraPosition,
  getGroundElevationAt,
  screenToGroundPlane,
  worldToCameraLocal,
  worldToScreen,
} from '../math/perspective';
import { createDefaultWorldAlign, evaluateSceneCameraAtTime } from '../math/sceneCamera';
import {
  computeShadowHeadTipWorld,
  createActorCompositeMaterial,
  createBgBlitMaterial,
  createBgDofMaterial,
  createCastShadowMaterial,
  createCharacterShaderMaterial,
  createContactShadowMaterial,
  createFeetContactAoMaterial,
  createGlobalFinishingMaterial,
  createReflectionMaterial,
  hexToSrgbVec3,
  SENSOR_CROP_FACTORS,
  syncLayerAdjUniforms,
  updateFeetContactAoGeometry,
  updatePlanarCastShadowGeometry,
} from '../shaders/compositingShaders';
import type {
  ActorItem,
  CalibrationState,
  CameraKeyframe,
  CharacterTransform,
  CheckViewMode,
  CompositeSubTab,
  CropSettings,
  DepthMapState,
  EasingMode,
  GlobalGradePreset,
  LayerColorAdjustments,
  MediaSourceInfo,
  OcclusionPolygon,
  OcclusionState,
  OverlayOptions,
  Point2D,
  PreviewQualityMode,
  RelightingSettings,
  SceneSolveState,
  SolvedCamera,
  WorkflowStep,
  WorldAlignSettings,
} from '../types';

export interface FrameRenderRequest {
  outCanvas: HTMLCanvasElement;
  width: number;
  height: number;
  solvedCamera: SolvedCamera;
  actors: ActorItem[];
  activeActorId: string;
  relighting: RelightingSettings;
  bgLayerAdjustments?: LayerColorAdjustments;
  occlusionPolygons: OcclusionPolygon[];
  occlusionEnabled: boolean;
  crop?: CropSettings;
  transparentOnly: boolean;
  timeSec: number;
  bgClipOpacity?: number;
  overrideBgBitmap?: ImageBitmap | null;
  overrideActorBitmaps?: Map<string, ImageBitmap>;
}

/** Direct imperative frame payload pushed at 60fps during live playback (zero React tree re-render!) */
export interface LivePlaybackFrame {
  timeSec: number;
  solvedCamera: SolvedCamera;
  actors: ActorItem[];
  relighting: RelightingSettings;
  occlusionPolygons: OcclusionPolygon[];
  bgClipOpacity: number;
  bgMediaTime?: number;
  forceVideoUpload?: boolean;
}

export interface ViewportHandle {
  exportCompositePng: (includeHelpers?: boolean) => Promise<void>;
  renderFrameToCanvas: (req: FrameRenderRequest) => void;
  renderLiveFrame: (frame: LivePlaybackFrame) => void;
  restoreAfterExport: () => void;
  resetView: () => void;
}

interface ViewportCanvasProps {
  bgSource: MediaSourceInfo;
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  actors: ActorItem[];
  actorElements: Record<string, HTMLImageElement | HTMLVideoElement | null>;
  activeActorId: string;
  onSelectActor: (id: string) => void;
  depthMap: DepthMapState;
  depthElement: HTMLImageElement | null;
  step: WorkflowStep;
  compositeSubTab: CompositeSubTab;
  isDrawingOcclusion: boolean;
  calibration: CalibrationState;
  solvedCamera: SolvedCamera;
  relighting: RelightingSettings;
  bgLayerAdjustments: LayerColorAdjustments;
  compareOriginal?: boolean;
  checkViewMode: CheckViewMode;
  onChangeCheckViewMode: (m: CheckViewMode) => void;
  onSetCompareOriginal: (v: boolean) => void;
  occlusion: OcclusionState;
  crop: CropSettings;
  overlay: OverlayOptions;
  onChangeCalibration: (updater: (prev: CalibrationState) => CalibrationState) => void;
  onChangeActorTransform: (
    actorId: string,
    updater: (prev: CharacterTransform) => CharacterTransform
  ) => void;
  onChangeRelighting: (updater: (prev: RelightingSettings) => RelightingSettings) => void;
  onChangeOcclusion: (updater: (prev: OcclusionState) => OcclusionState) => void;
  onChangeCrop: (updater: (prev: CropSettings) => CropSettings) => void;
  onFinishDrawingOcclusion: () => void;
  sceneSolve?: SceneSolveState | null;
  worldAlign?: WorldAlignSettings;
  cameraKeyframes?: CameraKeyframe[];
  timelineEasing?: EasingMode;
  onPlaceActorInCurrentView?: () => void;
  isPlaying?: boolean;
  previewQuality?: PreviewQualityMode;
  bgClipOpacity?: number;
  onPlaybackFps?: (fps: number) => void;
}

type DragTarget =
  | { kind: 'xLine'; lineIdx: 0 | 1; end: 'a' | 'b' }
  | { kind: 'zLine'; lineIdx: 0 | 1; end: 'a' | 'b' }
  | { kind: 'rollLine'; end: 'a' | 'b' }
  | { kind: 'freeHorizon'; end: 'a' | 'b' }
  | { kind: 'vRuler'; end: 'a' | 'b' }
  | { kind: 'gRuler'; end: 'a' | 'b' }
  | { kind: 'occVertex'; polyId: string; pointIdx: number }
  | { kind: 'lightTip' }
  | { kind: 'shadowSplit'; end: 'a' | 'b' }
  | { kind: 'flarePos' }
  | { kind: 'cropMove'; offsetX: number; offsetY: number }
  | { kind: 'cropResize'; corner: 'nw' | 'ne' | 'sw' | 'se'; startCrop: CropSettings }
  | { kind: 'character'; actorId: string; offsetX: number; offsetZ: number }
  | { kind: 'pan'; startClientX: number; startClientY: number; startPanX: number; startPanY: number };

interface ActorRenderSlot {
  charGroup: THREE.Group;
  charTiltPivot: THREE.Group;
  reflTiltPivot: THREE.Group;
  charMesh: THREE.Mesh;
  charMat: THREE.ShaderMaterial;
  castShadowGeo: THREE.PlaneGeometry;
  castShadowMat: THREE.ShaderMaterial;
  castShadowMesh: THREE.Mesh;
  feetShadowGeo: THREE.PlaneGeometry;
  feetShadowMat: THREE.ShaderMaterial;
  feetShadowMesh: THREE.Mesh;
  reflectionMesh: THREE.Mesh;
  reflectionMat: THREE.ShaderMaterial;
  contactShadowMesh: THREE.Mesh;
  contactShadowMat: THREE.ShaderMaterial;
  texture: THREE.Texture | null;
  boundEl: HTMLImageElement | HTMLVideoElement | null;
  boundUrl: string | null;
  lastVideoTime: number;
  exportCanvas: HTMLCanvasElement | null;
  exportTexture: THREE.CanvasTexture | null;
  wantChar: boolean;
  wantContact: boolean;
  wantFeet: boolean;
  wantCast: boolean;
  wantRefl: boolean;
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(10, 18, 28, 0.78)');
  grad.addColorStop(0.45, 'rgba(10, 18, 28, 0.36)');
  grad.addColorStop(1, 'rgba(10, 18, 28, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

function buildGroundGridGroup(sizeMeters: number, opacity: number): THREE.Group {
  const group = new THREE.Group();
  const half = Math.max(4, Math.round(sizeMeters / 2));

  const finePositions: number[] = [];
  const mainPositions: number[] = [];
  for (let i = -half * 2; i <= half * 2; i++) {
    const v = i * 0.5;
    const target = i % 2 === 0 ? mainPositions : finePositions;
    target.push(-half, 0, v, half, 0, v);
    target.push(v, 0, -half, v, 0, half);
  }

  const fineGeo = new THREE.BufferGeometry();
  fineGeo.setAttribute('position', new THREE.Float32BufferAttribute(finePositions, 3));
  group.add(
    new THREE.LineSegments(
      fineGeo,
      new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: opacity * 0.32,
        depthWrite: false,
      })
    )
  );

  const mainGeo = new THREE.BufferGeometry();
  mainGeo.setAttribute('position', new THREE.Float32BufferAttribute(mainPositions, 3));
  group.add(
    new THREE.LineSegments(
      mainGeo,
      new THREE.LineBasicMaterial({
        color: 0x06b6d4,
        transparent: true,
        opacity: opacity * 0.72,
        depthWrite: false,
      })
    )
  );

  const xGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-half, 0.002, 0),
    new THREE.Vector3(half, 0.002, 0),
  ]);
  group.add(
    new THREE.Line(
      xGeo,
      new THREE.LineBasicMaterial({
        color: 0xf43f5e,
        transparent: true,
        opacity: Math.min(1, opacity * 0.95),
        depthWrite: false,
      })
    )
  );
  const zGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0.002, -half),
    new THREE.Vector3(0, 0.002, half),
  ]);
  group.add(
    new THREE.Line(
      zGeo,
      new THREE.LineBasicMaterial({
        color: 0x3b82f6,
        transparent: true,
        opacity: Math.min(1, opacity * 0.95),
        depthWrite: false,
      })
    )
  );

  return group;
}

let shared2dMaskCanvas: HTMLCanvasElement | null = null;
let sharedFullExportCanvas: HTMLCanvasElement | null = null;

function buildFeatheredMaskCanvas(
  width: number,
  height: number,
  polygons: OcclusionPolygon[],
  targetCanvas?: HTMLCanvasElement | null
): HTMLCanvasElement | null {
  const activePolys = polygons.filter((p) => p.enabled && p.points.length >= 3);
  if (activePolys.length === 0) return null;

  let canvas = targetCanvas ?? null;
  if (!canvas) {
    if (!shared2dMaskCanvas) shared2dMaskCanvas = document.createElement('canvas');
    canvas = shared2dMaskCanvas;
  }
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const mCtx = canvas.getContext('2d');
  if (!mCtx) return null;
  mCtx.setTransform(1, 0, 0, 1, 0, 0);
  mCtx.globalCompositeOperation = 'source-over';
  mCtx.globalAlpha = 1;
  mCtx.filter = 'none';
  mCtx.clearRect(0, 0, width, height);

  const scaleTo1080 = Math.max(width, height) / 1920;
  for (const poly of activePolys) {
    mCtx.save();
    const blurPx = Math.max(0, poly.featherPx * scaleTo1080);
    // Push vertices pinned to the frame border outward by the blur kernel radius so
    // canvas-edge blur never creates a semi-transparent gap along the screen edges!
    const borderPad = blurPx > 0.2 ? Math.ceil(blurPx * 3 + 4) : 0;
    if (blurPx > 0.2) mCtx.filter = `blur(${blurPx.toFixed(2)}px)`;
    mCtx.fillStyle = '#ffffff';
    mCtx.beginPath();
    poly.points.forEach((pt, idx) => {
      let x = pt.x * width;
      let y = pt.y * height;
      if (borderPad > 0) {
        if (pt.x <= 0.002) x = -borderPad;
        else if (pt.x >= 0.998) x = width + borderPad;
        if (pt.y <= 0.002) y = -borderPad;
        else if (pt.y >= 0.998) y = height + borderPad;
      }
      if (idx === 0) mCtx.moveTo(x, y);
      else mCtx.lineTo(x, y);
    });
    mCtx.closePath();
    mCtx.fill();
    mCtx.restore();
  }
  return canvas;
}

function renderOcclusionForegroundLayer(
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  bgElement: HTMLImageElement | HTMLVideoElement | ImageBitmap,
  polygons: OcclusionPolygon[]
): void {
  const maskCanvas = buildFeatheredMaskCanvas(width, height, polygons);
  if (!maskCanvas) return;
  const mCtx = maskCanvas.getContext('2d');
  if (!mCtx) return;

  mCtx.save();
  mCtx.globalCompositeOperation = 'source-in';
  mCtx.drawImage(bgElement, 0, 0, width, height);
  mCtx.restore();
  targetCtx.drawImage(maskCanvas, 0, 0, width, height);
}

function punchOcclusionHoles(
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  polygons: OcclusionPolygon[]
): void {
  const maskCanvas = buildFeatheredMaskCanvas(width, height, polygons);
  if (!maskCanvas) return;
  targetCtx.save();
  targetCtx.globalCompositeOperation = 'destination-out';
  targetCtx.drawImage(maskCanvas, 0, 0, width, height);
  targetCtx.restore();
}

const GOBO_MAP: Record<RelightingSettings['goboPattern'], number> = {
  none: 0,
  leaves: 1,
  window: 2,
  spotlight: 3,
  'half-shadow': 4,
};

const GRADE_MAP: Record<GlobalGradePreset, number> = {
  none: 0,
  'natural-film': 1,
  'clean-japanese': 2,
  'cinematic-teal': 3,
  'warm-sun': 4,
  'rainy-cool': 5,
};

const UP_VEC = new THREE.Vector3(0, 1, 0);

/**
 * Configure WebGL2 texture filtering.
 * - Static images: trilinear mipmap + anisotropic filtering (built ONCE on upload -> crisp & free!)
 * - Live HTMLVideoElement: LinearFilter with generateMipmaps=false (eliminates 60fps 4K GPU mipmap stalls!)
 * For transparent character layers, enable premultiplied alpha upload so GPU filtering has ZERO dark fringes.
 */
function configureTextureFiltering(
  tex: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  isCharacterAlpha: boolean,
  isLiveVideo = false
): void {
  tex.colorSpace = THREE.NoColorSpace;
  tex.premultiplyAlpha = isCharacterAlpha;
  if (isLiveVideo) {
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 1;
  } else {
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  }
}

/**
 * Downscales massive static photos (e.g. 6000x4000 24MP DSLR) into a crisp GPU-friendly preview canvas
 * so live editing never blows VRAM or stalls texel caches, while keeping original HTMLImageElement intact for export!
 */
function buildGpuFriendlyImageSource(
  img: HTMLImageElement,
  maxDim: number
): HTMLImageElement | HTMLCanvasElement {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const longEdge = Math.max(w, h);
  if (longEdge <= maxDim || w <= 0 || h <= 0) return img;
  const scale = maxDim / longEdge;
  const cw = Math.max(16, Math.round(w * scale));
  const ch = Math.max(16, Math.round(h * scale));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx2d = c.getContext('2d');
  if (!ctx2d) return img;
  ctx2d.imageSmoothingEnabled = true;
  ctx2d.imageSmoothingQuality = 'high';
  ctx2d.drawImage(img, 0, 0, cw, ch);
  return c;
}

function buildOcclusionSignature(w: number, h: number, polys: OcclusionPolygon[]): string {
  const parts: string[] = [`${w}x${h}`];
  for (const p of polys) {
    if (!p.enabled || p.points.length < 3) continue;
    parts.push(
      `${p.id}:${p.featherPx.toFixed(1)}:${p.points
        .map((pt) => `${pt.x.toFixed(4)},${pt.y.toFixed(4)}`)
        .join(';')}`
    );
  }
  return parts.join('|');
}

function disposeGroupMeshes(group: THREE.Group): void {
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    }
  });
  group.clear();
}

export const ViewportCanvas = forwardRef<ViewportHandle, ViewportCanvasProps>(function ViewportCanvas(
  {
    bgSource,
    bgElement,
    actors,
    actorElements,
    activeActorId,
    onSelectActor,
    depthMap,
    depthElement,
    step,
    compositeSubTab,
    isDrawingOcclusion,
    calibration,
    solvedCamera,
    relighting,
    bgLayerAdjustments,
    compareOriginal = false,
    checkViewMode,
    onChangeCheckViewMode,
    onSetCompareOriginal,
    occlusion,
    crop,
    overlay,
    onChangeCalibration,
    onChangeActorTransform,
    onChangeRelighting,
    onChangeOcclusion,
    onChangeCrop,
    onFinishDrawingOcclusion,
    sceneSolve = null,
    worldAlign = createDefaultWorldAlign(),
    cameraKeyframes = [],
    timelineEasing = 'spline',
    onPlaceActorInCurrentView,
    isPlaying = false,
    previewQuality = 'auto',
    bgClipOpacity = 1,
    onPlaybackFps,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const webglCanvasRef = useRef<HTMLCanvasElement>(null);
  const occlusionCanvasRef = useRef<HTMLCanvasElement>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement>(null);

  const [containerSize, setContainerSize] = useState({ w: 960, h: 600 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [spaceDown, setSpaceDown] = useState(false);
  const [hoverNorm, setHoverNorm] = useState<Point2D | null>(null);
  const [dragState, setDragState] = useState<{
    target: DragTarget;
    pointerNorm: Point2D;
    clientX: number;
    clientY: number;
  } | null>(null);

  const threeRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    bgScene: THREE.Scene;
    bgBlitScene: THREE.Scene;
    bgBlitMat: THREE.ShaderMaterial;
    actorCompositeScene: THREE.Scene;
    actorCompositeMat: THREE.ShaderMaterial;
    helperScene: THREE.Scene;
    postScene: THREE.Scene;
    postCamera: THREE.OrthographicCamera;
    finishingMat: THREE.ShaderMaterial;
    bgRenderTarget: THREE.WebGLRenderTarget;
    actorRenderTarget: THREE.WebGLRenderTarget;
    actorRenderTargetFast: THREE.WebGLRenderTarget;
    renderTarget: THREE.WebGLRenderTarget;
    camera: THREE.PerspectiveCamera;
    gridHolder: THREE.Group;
    refHolder: THREE.Group;
    sfmPointsHolder: THREE.Group;
    bgDofMesh: THREE.Mesh;
    bgDofMat: THREE.ShaderMaterial;
    contactShadowTex: THREE.CanvasTexture;
    actorSlots: Map<string, ActorRenderSlot>;
    sortedActorRenderOrder: Array<{ id: string; opacity: number }>;
    bgTexture: THREE.Texture | null;
    lastBgVideoTime: number;
    depthTexture: THREE.Texture | null;
    occMaskCanvas: HTMLCanvasElement;
    occMaskTexture: THREE.CanvasTexture | null;
    occMaskTexW: number;
    occMaskTexH: number;
    occMaskSig: string;
    refPillarSig: string;
    exportBgCanvas: HTMLCanvasElement | null;
    exportBgTexture: THREE.Texture | null;
    exportSizeW: number;
    exportSizeH: number;
  } | null>(null);

  const pendingRafRef = useRef<number>(0);
  const fpsCounterRef = useRef<{ frames: number; lastReportMs: number }>({
    frames: 0,
    lastReportMs: 0,
  });
  const onPlaybackFpsRef = useRef(onPlaybackFps);
  onPlaybackFpsRef.current = onPlaybackFps;

  const activeActor = useMemo(
    () => actors.find((a) => a.id === activeActorId) ?? actors[0] ?? null,
    [actors, activeActorId]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setContainerSize({ w: rect.width, h: rect.height });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !(e.target instanceof HTMLInputElement)) {
        setSpaceDown(true);
      }
      if ((e.key === 'Enter' || e.key === 'Escape') && isDrawingOcclusion) {
        onFinishDrawingOcclusion();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [isDrawingOcclusion, onFinishDrawingOcclusion]);

  const stageSize = useMemo(() => {
    const pad = 28;
    const availW = Math.max(120, containerSize.w - pad * 2);
    const availH = Math.max(120, containerSize.h - pad * 2);
    const aspect = bgSource.width / Math.max(1, bgSource.height);
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    return { w: Math.round(w), h: Math.round(h) };
  }, [containerSize, bgSource.width, bgSource.height]);

  // Create/Destroy reusable ActorRenderSlot inside Three.js scene
  const getOrCreateActorSlot = useCallback((actorId: string): ActorRenderSlot | null => {
    const ctx = threeRef.current;
    if (!ctx) return null;
    const existing = ctx.actorSlots.get(actorId);
    if (existing) return existing;

    const charGroup = new THREE.Group();
    const contactShadowMat = createContactShadowMaterial(ctx.contactShadowTex);
    const contactShadowGeo = new THREE.PlaneGeometry(1, 1);
    contactShadowGeo.rotateX(-Math.PI / 2);
    const contactShadowMesh = new THREE.Mesh(contactShadowGeo, contactShadowMat);
    contactShadowMesh.position.y = 0.003;
    charGroup.add(contactShadowMesh);

    const reflectionMat = createReflectionMaterial();
    const reflTiltPivot = new THREE.Group();
    const reflectionMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), reflectionMat);
    reflTiltPivot.add(reflectionMesh);
    charGroup.add(reflTiltPivot);

    const castShadowGeo = new THREE.PlaneGeometry(1, 1);
    const castShadowMat = createCastShadowMaterial();
    const castShadowMesh = new THREE.Mesh(castShadowGeo, castShadowMat);
    castShadowMesh.frustumCulled = false;

    const feetShadowGeo = new THREE.PlaneGeometry(1, 1);
    const feetShadowMat = createFeetContactAoMaterial();
    const feetShadowMesh = new THREE.Mesh(feetShadowGeo, feetShadowMat);
    feetShadowMesh.frustumCulled = false;

    const charTiltPivot = new THREE.Group();
    const charMat = createCharacterShaderMaterial();
    const charMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), charMat);
    charMesh.frustumCulled = false;
    charTiltPivot.add(charMesh);
    charGroup.add(charTiltPivot);

    ctx.scene.add(castShadowMesh);
    ctx.scene.add(feetShadowMesh);
    ctx.scene.add(charGroup);

    const slot: ActorRenderSlot = {
      charGroup,
      charTiltPivot,
      reflTiltPivot,
      charMesh,
      charMat,
      castShadowGeo,
      castShadowMat,
      castShadowMesh,
      feetShadowGeo,
      feetShadowMat,
      feetShadowMesh,
      reflectionMesh,
      reflectionMat,
      contactShadowMesh,
      contactShadowMat,
      texture: null,
      boundEl: null,
      boundUrl: null,
      lastVideoTime: -1,
      exportCanvas: null,
      exportTexture: null,
      wantChar: false,
      wantContact: false,
      wantFeet: false,
      wantCast: false,
      wantRefl: false,
    };
    ctx.actorSlots.set(actorId, slot);
    return slot;
  }, []);

  const disposeActorSlot = useCallback((actorId: string) => {
    const ctx = threeRef.current;
    if (!ctx) return;
    const slot = ctx.actorSlots.get(actorId);
    if (!slot) return;
    ctx.scene.remove(slot.charGroup);
    ctx.scene.remove(slot.castShadowMesh);
    ctx.scene.remove(slot.feetShadowMesh);
    slot.charMat.dispose();
    slot.castShadowMat.dispose();
    slot.castShadowGeo.dispose();
    slot.feetShadowMat.dispose();
    slot.feetShadowGeo.dispose();
    slot.reflectionMat.dispose();
    slot.contactShadowMat.dispose();
    slot.texture?.dispose();
    slot.exportTexture?.dispose();
    ctx.actorSlots.delete(actorId);
  }, []);

  // Initialize Three.js scene & RenderTarget
  useEffect(() => {
    const canvas = webglCanvasRef.current;
    if (!canvas) return;
    const renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.setClearColor(0x000000, 0);

    const scene = new THREE.Scene();
    const bgScene = new THREE.Scene();
    const bgBlitScene = new THREE.Scene();
    const bgBlitMat = createBgBlitMaterial();
    const bgBlitQuad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), bgBlitMat);
    bgBlitQuad.frustumCulled = false;
    bgBlitScene.add(bgBlitQuad);

    const actorCompositeScene = new THREE.Scene();
    const actorCompositeMat = createActorCompositeMaterial();
    const actorCompQuad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), actorCompositeMat);
    actorCompQuad.frustumCulled = false;
    actorCompositeScene.add(actorCompQuad);

    const helperScene = new THREE.Scene();
    const postScene = new THREE.Scene();
    const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const finishingMat = createGlobalFinishingMaterial();
    const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), finishingMat);
    postQuad.frustumCulled = false;
    postScene.add(postQuad);

    const bgRenderTarget = new THREE.WebGLRenderTarget(16, 16, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    });
    bgRenderTarget.texture.colorSpace = THREE.NoColorSpace;

    const actorRenderTarget = new THREE.WebGLRenderTarget(16, 16, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 4,
    });
    actorRenderTarget.texture.colorSpace = THREE.NoColorSpace;

    const actorRenderTargetFast = new THREE.WebGLRenderTarget(16, 16, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    });
    actorRenderTargetFast.texture.colorSpace = THREE.NoColorSpace;

    const renderTarget = new THREE.WebGLRenderTarget(16, 16, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    });
    renderTarget.texture.colorSpace = THREE.NoColorSpace;

    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.05, 600);
    const gridHolder = new THREE.Group();
    const refHolder = new THREE.Group();
    const sfmPointsHolder = new THREE.Group();

    const bgDofMat = createBgDofMaterial();
    const bgDofMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), bgDofMat);
    bgDofMesh.frustumCulled = false;
    bgDofMesh.renderOrder = -100;
    bgDofMesh.visible = false;
    bgScene.add(bgDofMesh);

    helperScene.add(gridHolder);
    helperScene.add(refHolder);
    helperScene.add(sfmPointsHolder);

    const contactShadowTex = createContactShadowTexture();

    threeRef.current = {
      renderer,
      scene,
      bgScene,
      bgBlitScene,
      bgBlitMat,
      actorCompositeScene,
      actorCompositeMat,
      helperScene,
      postScene,
      postCamera,
      finishingMat,
      bgRenderTarget,
      actorRenderTarget,
      actorRenderTargetFast,
      renderTarget,
      camera,
      gridHolder,
      refHolder,
      sfmPointsHolder,
      bgDofMesh,
      bgDofMat,
      contactShadowTex,
      actorSlots: new Map(),
      sortedActorRenderOrder: [],
      bgTexture: null,
      lastBgVideoTime: -1,
      depthTexture: null,
      occMaskCanvas: document.createElement('canvas'),
      occMaskTexture: null,
      occMaskTexW: 0,
      occMaskTexH: 0,
      occMaskSig: '',
      refPillarSig: '',
      exportBgCanvas: null,
      exportBgTexture: null,
      exportSizeW: 0,
      exportSizeH: 0,
    };

    const onContextLost = (ev: Event) => {
      ev.preventDefault();
      console.warn('[ViewportCanvas] WebGL context lost.');
    };
    canvas.addEventListener('webglcontextlost', onContextLost, false);

    return () => {
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      const c = threeRef.current;
      if (c) {
        for (const id of Array.from(c.actorSlots.keys())) {
          const slot = c.actorSlots.get(id)!;
          slot.charMat.dispose();
          slot.castShadowMat.dispose();
          slot.castShadowGeo.dispose();
          slot.feetShadowMat.dispose();
          slot.feetShadowGeo.dispose();
          slot.reflectionMat.dispose();
          slot.contactShadowMat.dispose();
          slot.texture?.dispose();
          slot.exportTexture?.dispose();
        }
        c.contactShadowTex.dispose();
        c.bgTexture?.dispose();
        c.depthTexture?.dispose();
        c.occMaskTexture?.dispose();
        c.exportBgTexture?.dispose();
        c.bgBlitMat.dispose();
        c.actorCompositeMat.dispose();
        c.bgDofMat.dispose();
        c.finishingMat.dispose();
        c.bgRenderTarget.dispose();
        c.actorRenderTarget.dispose();
        c.actorRenderTargetFast.dispose();
        c.renderTarget.dispose();
        disposeGroupMeshes(c.refHolder);
        disposeGroupMeshes(c.gridHolder);
        c.renderer.dispose();
      }
      threeRef.current = null;
    };
  }, []);

  // Sync background texture
  useEffect(() => {
    const ctx = threeRef.current;
    if (!ctx) return;
    if (ctx.bgTexture) {
      ctx.bgTexture.dispose();
      ctx.bgTexture = null;
    }
    if (!bgElement) {
      ctx.bgDofMat.uniforms.uBgTex.value = null;
      ctx.finishingMat.uniforms.uBgTex.value = null;
      ctx.finishingMat.uniforms.uHasBgTex.value = 0;
      return;
    }

    const isLiveVideo = bgElement instanceof HTMLVideoElement;
    const maxPreviewTex = Math.min(3072, ctx.renderer.capabilities.maxTextureSize || 3072);
    const tex = isLiveVideo
      ? new THREE.VideoTexture(bgElement)
      : new THREE.Texture(buildGpuFriendlyImageSource(bgElement, maxPreviewTex));
    configureTextureFiltering(tex, ctx.renderer, false, isLiveVideo);
    tex.needsUpdate = true;

    ctx.bgTexture = tex;
    ctx.lastBgVideoTime = isLiveVideo ? bgElement.currentTime : -1;
    ctx.bgDofMat.uniforms.uBgTex.value = tex;
    ctx.bgDofMat.uniforms.uBgTexSize.value.set(bgSource.width, bgSource.height);
    ctx.finishingMat.uniforms.uBgTex.value = tex;
    ctx.finishingMat.uniforms.uHasBgTex.value = 1;
  }, [bgElement, bgSource.url, bgSource.proxyUrl, bgSource.width, bgSource.height]);

  // Sync optional AI Depth Map texture
  useEffect(() => {
    const ctx = threeRef.current;
    if (!ctx) return;
    if (ctx.depthTexture) {
      ctx.depthTexture.dispose();
      ctx.depthTexture = null;
    }
    if (!depthElement) {
      ctx.bgDofMat.uniforms.uDepthTex.value = null;
      ctx.bgDofMat.uniforms.uHasDepthTex.value = 0;
      return;
    }
    const tex = new THREE.Texture(depthElement);
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    ctx.depthTexture = tex;
    ctx.bgDofMat.uniforms.uDepthTex.value = tex;
    ctx.bgDofMat.uniforms.uHasDepthTex.value = 1;
  }, [depthElement, depthMap.url]);

  // Sync actor slot pool & textures when actors change
  useEffect(() => {
    const ctx = threeRef.current;
    if (!ctx) return;
    const validIds = new Set(actors.map((a) => a.id));
    for (const existingId of Array.from(ctx.actorSlots.keys())) {
      if (!validIds.has(existingId)) disposeActorSlot(existingId);
    }

    for (const actor of actors) {
      const slot = getOrCreateActorSlot(actor.id);
      if (!slot) continue;
      const el = actorElements[actor.id] ?? null;
      const url = actor.source?.proxyUrl || actor.source?.url || null;
      if (slot.boundEl !== el || slot.boundUrl !== url) {
        slot.texture?.dispose();
        slot.texture = null;
        slot.boundEl = el;
        slot.boundUrl = url;
        slot.lastVideoTime = -1;
        if (el) {
          const isLiveVideo = el instanceof HTMLVideoElement;
          const maxPreviewTex = Math.min(2560, ctx.renderer.capabilities.maxTextureSize || 2560);
          const tex = isLiveVideo
            ? new THREE.VideoTexture(el)
            : new THREE.Texture(buildGpuFriendlyImageSource(el, maxPreviewTex));
          configureTextureFiltering(tex, ctx.renderer, true, isLiveVideo);
          tex.needsUpdate = true;
          slot.texture = tex;
          slot.lastVideoTime = isLiveVideo ? el.currentTime : -1;
        }
      }
    }
  }, [actors, actorElements, getOrCreateActorSlot, disposeActorSlot]);

  // Rebuild ground grid helper (properly disposes old GPU buffers!)
  useEffect(() => {
    const ctx = threeRef.current;
    if (!ctx) return;
    disposeGroupMeshes(ctx.gridHolder);
    ctx.gridHolder.add(buildGroundGridGroup(overlay.gridSizeMeters, overlay.gridOpacity));
  }, [overlay.gridSizeMeters, overlay.gridOpacity]);

  // Build COLMAP 3D sparse preview point cloud ONCE per solve (transformed live via worldAlign at 60fps!)
  useEffect(() => {
    const ctx = threeRef.current;
    if (!ctx) return;
    ctx.sfmPointsHolder.traverse((obj) => {
      if (obj instanceof THREE.Points) {
        obj.geometry.dispose();
        if (obj.material instanceof THREE.Material) obj.material.dispose();
      }
    });
    ctx.sfmPointsHolder.clear();

    const pts = sceneSolve?.previewPoints;
    if (!pts || pts.length === 0) return;

    const positions = new Float32Array(pts.length * 3);
    const colors = new Float32Array(pts.length * 3);
    for (let i = 0; i < pts.length; i++) {
      const [x, y, z, isGround] = pts[i];
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
      if (isGround === 1) {
        // Bright emerald for verified ground-plane inliers
        colors[i * 3] = 0.2;
        colors[i * 3 + 1] = 0.92;
        colors[i * 3 + 2] = 0.58;
      } else {
        // Soft sky-cyan for walls/trees/scene structure points
        colors[i * 3] = 0.56;
        colors[i * 3 + 1] = 0.82;
        colors[i * 3 + 2] = 0.99;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.PointsMaterial({
      size: 4.0,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
    });
    const cloud = new THREE.Points(geo, mat);
    cloud.frustumCulled = false;
    ctx.sfmPointsHolder.add(cloud);
  }, [sceneSolve?.previewPoints]);

  const renderOcclusionLayer = useCallback(() => {
    const occCanvas = occlusionCanvasRef.current;
    if (!occCanvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(1, Math.round(stageSize.w * dpr));
    const targetH = Math.max(1, Math.round(stageSize.h * dpr));
    if (occCanvas.width !== targetW || occCanvas.height !== targetH) {
      occCanvas.width = targetW;
      occCanvas.height = targetH;
    }
    const ctx2d = occCanvas.getContext('2d');
    if (!ctx2d) return;
    ctx2d.clearRect(0, 0, targetW, targetH);
    if (occlusion.enabled && bgElement) {
      renderOcclusionForegroundLayer(ctx2d, targetW, targetH, bgElement, occlusion.polygons);
    }
  }, [stageSize.w, stageSize.h, occlusion.enabled, occlusion.polygons, bgElement]);

  // Single source of truth for syncing ALL v3.0 multi-actor, slope, depth & finishing uniforms!
  const applySceneFrameState = useCallback(
    (
      cam: SolvedCamera,
      frameActors: ActorItem[],
      focusActorId: string,
      relightState: RelightingSettings,
      bgAdjState: LayerColorAdjustments,
      outW: number,
      outH: number,
      timeSec: number,
      showHelpers: boolean,
      isTransparentExport = false,
      activeCheckMode: CheckViewMode = 'final',
      hasBgReady = true,
      overrideActorBitmaps?: Map<string, ImageBitmap>,
      bgOpacity = 1.0,
      useFastPreview = false,
      forceVideoUpload = false
    ) => {
      const ctx = threeRef.current;
      if (!ctx) return;

      applySolvedCameraToThree(ctx.camera, cam, outW, outH);
      const camPos = getCameraPosition(cam);

      const primary =
        frameActors.find((a) => a.id === focusActorId) ?? frameActors[0] ?? null;

      // Tilt & anchor 3D ground grid to exact ground/slope plane!
      // When camera walks/pans in 6DoF COLMAP mode, snap grid 1m-aligned ahead of the moving camera
      // so the verification grid NEVER disappears behind the camera while walking!
      ctx.gridHolder.visible = showHelpers && overlay.showGrid;
      const gNormalVec = new THREE.Vector3(
        cam.groundNormal[0],
        cam.groundNormal[1],
        cam.groundNormal[2]
      ).normalize();
      ctx.gridHolder.quaternion.setFromUnitVectors(UP_VEC, gNormalVec);
      let gridAnchorX = primary?.transform.x ?? 0;
      let gridAnchorZ = primary?.transform.z ?? -4;
      if (sceneSolve?.enabled) {
        const fwdX = -cam.xCam[2];
        const fwdZ = -cam.zCam[2];
        gridAnchorX = camPos[0] + fwdX * 5.0;
        gridAnchorZ = camPos[2] + fwdZ * 5.0;
      }
      const gridCenterX = Math.round(gridAnchorX);
      const gridCenterZ = Math.round(gridAnchorZ);
      const gridCenterY = getGroundElevationAt(gridCenterX, gridCenterZ, cam);
      ctx.gridHolder.position.set(gridCenterX, gridCenterY, gridCenterZ);
      ctx.refHolder.visible = showHelpers;

      // Live-transform COLMAP sparse 3D point cloud using WorldAlign (60fps, zero rebuild!)
      const showCloud =
        showHelpers &&
        Boolean(sceneSolve?.enabled && sceneSolve.previewPoints && sceneSolve.previewPoints.length > 0) &&
        overlay.showSfmPoints !== false;
      ctx.sfmPointsHolder.visible = showCloud;
      if (showCloud) {
        ctx.sfmPointsHolder.position.set(0, worldAlign.offsetY, 0);
        ctx.sfmPointsHolder.scale.setScalar(worldAlign.scale);
        ctx.sfmPointsHolder.rotation.set(
          THREE.MathUtils.degToRad(worldAlign.pitchDeg),
          THREE.MathUtils.degToRad(worldAlign.yawDeg),
          THREE.MathUtils.degToRad(worldAlign.rollDeg),
          'YXZ'
        );
      }

      if (ctx.bgTexture instanceof THREE.VideoTexture && bgElement instanceof HTMLVideoElement) {
        if (bgOpacity > 0.002 && bgElement.readyState >= 2) {
          const curT = bgElement.currentTime;
          if (forceVideoUpload || Math.abs(curT - ctx.lastBgVideoTime) > 0.0004) {
            ctx.bgTexture.needsUpdate = true;
            ctx.lastBgVideoTime = curT;
          }
        }
      }

      const effEnabled = relightState.enabled && !compareOriginal;
      const activeBgTex = ctx.exportBgTexture ?? ctx.bgTexture;
      const clampedBgOpacity = Math.max(0, Math.min(1, bgOpacity));
      // Disable static single-frame depth map automatically when moving COLMAP 3D scene is active (prevents ghosting!)
      const hasDepth = Boolean(depthMap.enabled && ctx.depthTexture && !sceneSolve?.enabled);

      // Layer 0: Background quad (Physical Optical Bokeh DoF OR Real AI Depth DoF OR crisp passthrough!)
      const showBgQuad = !isTransparentExport && hasBgReady && activeBgTex !== null;
      ctx.bgDofMesh.visible = showBgQuad;
      if (showBgQuad) {
        const du = ctx.bgDofMat.uniforms;
        du.uBgTex.value = activeBgTex;
        du.uBlurEnabled.value = effEnabled && relightState.bgBlurEnabled ? 1 : 0;
        du.uBgOpacity.value = clampedBgOpacity;
        du.uPreviewFast.value = useFastPreview ? 1 : 0;
        du.uBgTexSize.value.set(outW, outH);
        du.uCamX.value.set(cam.xCam[0], cam.xCam[1], cam.xCam[2]);
        du.uCamY.value.set(cam.yCam[0], cam.yCam[1], cam.yCam[2]);
        du.uCamZ.value.set(cam.zCam[0], cam.zCam[1], cam.zCam[2]);
        du.uFocalPx.value = (cam.focal35mm / 36) * Math.max(outW, outH);
        du.uFocal35mm.value = cam.focal35mm;
        du.uCamHeight.value = cam.cameraHeight;

        const focTr = primary?.transform;
        let focusDist = 4.5;
        if (focTr) {
          const focBaseY = getGroundElevationAt(focTr.x, focTr.z, cam) + focTr.y;
          const focYawRad =
            focTr.billboardMode === 'cylindrical'
              ? Math.atan2(camPos[0] - focTr.x, camPos[2] - focTr.z)
              : THREE.MathUtils.degToRad(focTr.yawDeg ?? 0);
          const focPitchRad = THREE.MathUtils.degToRad(focTr.pitchDeg ?? 0);
          const focRollRad = -THREE.MathUtils.degToRad(focTr.rollDeg ?? 0);
          const torsoOff = new THREE.Vector3(0, focTr.heightMeters * 0.55, 0).applyEuler(
            new THREE.Euler(focPitchRad, focYawRad, focRollRad, 'YXZ')
          );
          // Planar camera Z-depth (-camZ) matches physical thin-lens focal plane & AI Depth Map 1:1!
          const relX = focTr.x + torsoOff.x - camPos[0];
          const relY = focBaseY + torsoOff.y - camPos[1];
          const relZ = focTr.z + torsoOff.z - camPos[2];
          const camSpaceZ = relX * cam.xCam[2] + relY * cam.yCam[2] + relZ * cam.zCam[2];
          focusDist = -camSpaceZ;
        }
        du.uFocusDistM.value = Math.max(0.4, focusDist);
        du.uFNumber.value = relightState.dofFNumber;
        du.uCropFactor.value = SENSOR_CROP_FACTORS[relightState.dofSensorFormat]?.crop ?? 1.0;
        du.uBokehHighlight.value = relightState.dofBokehHighlight;

        const useDepthDof = hasDepth && (depthMap.useForDof || relightState.dofSceneModel === 'depth-map');
        du.uHasDepthTex.value = hasDepth ? 1 : 0;
        du.uDepthTex.value = hasDepth ? ctx.depthTexture : null;
        du.uDepthWhiteIsNear.value = depthMap.whiteIsNear ? 1 : 0;
        du.uDepthNearM.value = depthMap.nearMeters;
        du.uDepthFarM.value = depthMap.farMeters;
        // In 6DoF moving-camera mode, corridor-box assumes X=0/-Z -> safely fall back to ground-outdoor!
        const effectiveDofModel =
          sceneSolve?.enabled && relightState.dofSceneModel === 'corridor-box'
            ? 'ground-outdoor'
            : relightState.dofSceneModel;
        du.uSceneModel.value = useDepthDof
          ? 3
          : effectiveDofModel === 'ground-outdoor'
          ? 0
          : effectiveDofModel === 'corridor-box'
          ? 1
          : 2;
        du.uCorridorHalfW.value = relightState.dofCorridorHalfWidthM;
        du.uFarWallDistM.value = relightState.dofFarWallDistM;
        du.uManualBlurPx.value = relightState.bgBlurStrengthPx;
        syncLayerAdjUniforms(du, bgAdjState, compareOriginal);
      }

      // Sync Global Finishing Pass uniforms (foreground occlusion shares exact Background PS adjustments!)
      const fu = ctx.finishingMat.uniforms;
      fu.uBgTex.value = activeBgTex;
      fu.uHasBgTex.value = activeBgTex ? 1 : 0;
      fu.uBgOpacity.value = clampedBgOpacity;
      fu.uTexSize.value.set(outW, outH);
      fu.uEnabled.value = effEnabled ? 1 : 0;
      fu.uGradePreset.value = GRADE_MAP[relightState.globalGradePreset] ?? 0;
      fu.uGradeStrength.value = relightState.globalGradeStrength;
      fu.uVignette.value = relightState.globalVignette;
      fu.uFlareEnabled.value = relightState.lensFlareEnabled ? 1 : 0;
      fu.uFlarePos.value.set(relightState.lensFlarePos.x, 1.0 - relightState.lensFlarePos.y);
      fu.uFlareStrength.value = relightState.lensFlareStrength;
      hexToSrgbVec3(relightState.lensFlareColor, fu.uFlareColor.value);
      fu.uCheckViewMode.value =
        activeCheckMode === 'luma' ? 1 : activeCheckMode === 'saturation' ? 2 : 0;
      syncLayerAdjUniforms(fu, bgAdjState, compareOriginal);

      // Project FULL 3D world light direction into camera space once for all actors
      const az = THREE.MathUtils.degToRad(relightState.lightAzimuthDeg);
      const el = THREE.MathUtils.degToRad(relightState.lightElevationDeg);
      const lx = Math.cos(el) * Math.sin(az);
      const ly = Math.sin(el);
      const lz = Math.cos(el) * Math.cos(az);
      const camLx = lx * cam.xCam[0] + ly * cam.yCam[0] + lz * cam.zCam[0];
      const camLy = lx * cam.xCam[1] + ly * cam.yCam[1] + lz * cam.zCam[1];
      const camLz = lx * cam.xCam[2] + ly * cam.yCam[2] + lz * cam.zCam[2];

      // Project Secondary 3D Fill / Face Light direction into camera space identically!
      const faz = THREE.MathUtils.degToRad(relightState.fillLightAzimuthDeg ?? -28);
      const fel = THREE.MathUtils.degToRad(relightState.fillLightElevationDeg ?? 18);
      const flx = Math.cos(fel) * Math.sin(faz);
      const fly = Math.sin(fel);
      const flz = Math.cos(fel) * Math.cos(faz);
      const camFx = flx * cam.xCam[0] + fly * cam.yCam[0] + flz * cam.zCam[0];
      const camFy = flx * cam.xCam[1] + fly * cam.yCam[1] + flz * cam.zCam[1];
      const camFz = flx * cam.xCam[2] + fly * cam.yCam[2] + flz * cam.zCam[2];

      // Sort actors farthest -> nearest from the REAL moving camera position!
      const sortedActors = [...frameActors].sort((a, b) => {
        const da = Math.hypot(a.transform.x - camPos[0], a.transform.z - camPos[2]);
        const db = Math.hypot(b.transform.x - camPos[0], b.transform.z - camPos[2]);
        return db - da;
      });

      const activeIds = new Set(frameActors.map((a) => a.id));
      for (const [slotId, slot] of ctx.actorSlots.entries()) {
        if (!activeIds.has(slotId)) {
          slot.wantChar = false;
          slot.wantContact = false;
          slot.wantFeet = false;
          slot.wantCast = false;
          slot.wantRefl = false;
          slot.charMesh.visible = false;
          slot.contactShadowMesh.visible = false;
          slot.feetShadowMesh.visible = false;
          slot.castShadowMesh.visible = false;
          slot.reflectionMesh.visible = false;
        }
      }

      const slopeOrigin: [number, number, number] = cam.groundOrigin;
      const slopeNormal: [number, number, number] = cam.groundNormal;
      const renderOrderList: Array<{ id: string; opacity: number }> = [];

      sortedActors.forEach((actor, depthOrderIdx) => {
        const slot = getOrCreateActorSlot(actor.id);
        if (!slot) return;

        const overrideBmp = overrideActorBitmaps?.get(actor.id) ?? null;
        let activeTex: THREE.Texture | null = slot.texture;

        if (overrideBmp) {
          if (!slot.exportCanvas) slot.exportCanvas = document.createElement('canvas');
          const sizeChanged =
            slot.exportCanvas.width !== overrideBmp.width ||
            slot.exportCanvas.height !== overrideBmp.height;
          if (sizeChanged) {
            slot.exportCanvas.width = overrideBmp.width;
            slot.exportCanvas.height = overrideBmp.height;
            slot.exportTexture?.dispose();
            slot.exportTexture = null;
          }
          const c2d = slot.exportCanvas.getContext('2d')!;
          c2d.clearRect(0, 0, slot.exportCanvas.width, slot.exportCanvas.height);
          c2d.drawImage(overrideBmp, 0, 0);
          if (!slot.exportTexture) {
            const t = new THREE.CanvasTexture(slot.exportCanvas);
            configureTextureFiltering(t, ctx.renderer, true);
            slot.exportTexture = t;
          }
          slot.exportTexture.needsUpdate = true;
          activeTex = slot.exportTexture;
        } else if (
          slot.texture instanceof THREE.VideoTexture &&
          slot.boundEl instanceof HTMLVideoElement
        ) {
          if (actor.visible && actor.transform.opacity > 0.001 && slot.boundEl.readyState >= 2) {
            const curT = slot.boundEl.currentTime;
            if (forceVideoUpload || Math.abs(curT - slot.lastVideoTime) > 0.0004) {
              slot.texture.needsUpdate = true;
              slot.lastVideoTime = curT;
            }
          }
        }

        if (!actor.visible || !actor.source || !activeTex) {
          slot.wantChar = false;
          slot.wantContact = false;
          slot.wantFeet = false;
          slot.wantCast = false;
          slot.wantRefl = false;
          slot.charMesh.visible = false;
          slot.contactShadowMesh.visible = false;
          slot.feetShadowMesh.visible = false;
          slot.castShadowMesh.visible = false;
          slot.reflectionMesh.visible = false;
          return;
        }

        const charState = actor.transform;
        const masterOpacity = Math.max(0, Math.min(1, charState.opacity));
        renderOrderList.push({ id: actor.id, opacity: masterOpacity });

        const bounds = actor.alphaBounds ?? {
          minX: 0,
          maxX: 1,
          minY: 0,
          maxY: 1,
          width: actor.source.width,
          height: actor.source.height,
        };
        const visHFrac = Math.max(0.05, bounds.maxY - bounds.minY);
        const visWFrac = Math.max(0.05, bounds.maxX - bounds.minX);
        const bottomPadFrac = 1 - bounds.maxY;
        const visCenterX = (bounds.minX + bounds.maxX) / 2;
        const minVisUvY = 1 - bounds.maxY;
        const maxVisUvY = 1 - bounds.minY;

        const quadH = charState.heightMeters / visHFrac;
        const aspect = Math.max(0.1, actor.source.width / Math.max(1, actor.source.height));
        const quadW = quadH * aspect;
        const visW = quadW * visWFrac;

        // Feet anchor in world space; charTiltPivot rotates around feet (0, 0, 0) in full 3D perspective!
        const groundYHere = getGroundElevationAt(charState.x, charState.z, cam);
        const worldFootY = groundYHere + charState.y;

        slot.charGroup.position.set(charState.x, worldFootY, charState.z);
        const yawRad =
          charState.billboardMode === 'cylindrical'
            ? Math.atan2(camPos[0] - charState.x, camPos[2] - charState.z)
            : THREE.MathUtils.degToRad(charState.yawDeg ?? 0);
        const pitchRad = THREE.MathUtils.degToRad(charState.pitchDeg ?? 0);
        const rollRad = -THREE.MathUtils.degToRad(charState.rollDeg ?? 0);
        slot.charGroup.rotation.set(0, yawRad, 0);
        slot.charTiltPivot.rotation.set(pitchRad, 0, rollRad, 'XYZ');

        const flipSign = charState.flipX ? -1 : 1;
        const localCenterX = (0.5 - visCenterX) * quadW * flipSign;
        const localCenterY = (0.5 - bottomPadFrac) * quadH;

        const baseOrder = depthOrderIdx * 10;
        slot.reflectionMesh.renderOrder = baseOrder + 1;
        slot.castShadowMesh.renderOrder = baseOrder + 2;
        slot.contactShadowMesh.renderOrder = baseOrder + 2;
        slot.feetShadowMesh.renderOrder = baseOrder + 3;
        slot.charMesh.renderOrder = baseOrder + 5;

        slot.charMesh.scale.set(quadW * flipSign, quadH, 1);
        slot.charMesh.position.set(localCenterX, localCenterY, 0);
        slot.wantChar = true;
        slot.charMesh.visible = true;

        const u = slot.charMat.uniforms;
        u.uCharTex.value = activeTex;
        u.uCharTexSize.value.set(actor.source.width, actor.source.height);
        u.uBgTex.value = activeBgTex;
        u.uHasBgTex.value = activeBgTex ? 1 : 0;
        u.uBgTexSize.value.set(outW, outH);

        const charDist3D = Math.hypot(
          charState.x - camPos[0],
          worldFootY + charState.heightMeters * 0.5 - camPos[1],
          charState.z - camPos[2]
        );
        // Render internal character at 1.0 opacity into offscreen actorRenderTarget; master opacity
        // is applied AFTER flattening body + outline/rim + halo + shadows + reflection together!
        u.uOpacity.value = 1.0;
        u.uEnabled.value = effEnabled ? 1 : 0;
        u.uMinVisY.value = minVisUvY;
        u.uMaxVisY.value = maxVisUvY;
        u.uMinVisX.value = bounds.minX;
        u.uMaxVisX.value = bounds.maxX;
        u.uCharDistMeters.value = charDist3D;
        u.uFlipX.value = charState.flipX ? 1 : 0;
        u.uTime.value = timeSec % 100;

        // Per-actor independent exposure & temperature offset layered cleanly on scene relighting!
        u.uExposure.value = relightState.exposure * (actor.lightOffset?.exposureMul ?? 1.0);
        u.uGamma.value = relightState.gamma;
        u.uContrast.value = relightState.contrast;
        u.uHighlights.value = relightState.highlights;
        u.uShadows.value = relightState.shadows;
        u.uTemperature.value = relightState.temperature + (actor.lightOffset?.tempShift ?? 0);
        u.uTint.value = relightState.tint;
        u.uSaturation.value = relightState.saturation;
        u.uHighlightCeiling.value = relightState.highlightCeiling;
        u.uSkinProtectStrength.value = relightState.skinProtectStrength;

        // Deep Compositing: Per-Actor Automatic Depth-Map Foreground Occlusion!
        u.uDepthTex.value = hasDepth ? ctx.depthTexture : null;
        u.uHasDepthTex.value = hasDepth ? 1 : 0;
        u.uDepthWhiteIsNear.value = depthMap.whiteIsNear ? 1 : 0;
        u.uDepthNearM.value = depthMap.nearMeters;
        u.uDepthFarM.value = depthMap.farMeters;
        u.uDepthOccEnabled.value = hasDepth && depthMap.autoOcclusionEnabled && !compareOriginal ? 1 : 0;
        u.uDepthOccBiasM.value = depthMap.occlusionBiasMeters;
        u.uDepthOccSoftM.value = depthMap.occlusionSoftnessMeters;

        hexToSrgbVec3(relightState.ambientColor, u.uAmbientColor.value);
        u.uAmbientStrength.value = relightState.ambientStrength;
        hexToSrgbVec3(relightState.skyColor, u.uSkyColor.value);
        hexToSrgbVec3(relightState.groundBounceColor, u.uGroundBounceColor.value);
        u.uGroundBounceStrength.value = relightState.groundBounceStrength;
        u.uGroundAoStrength.value = relightState.groundAoStrength;
        u.uAerialHazeStrength.value = relightState.aerialHazeStrength;

        hexToSrgbVec3(relightState.blackLiftColor, u.uBlackLiftColor.value);
        u.uBlackLiftStrength.value = relightState.blackLiftStrength;

        u.uInnerGlowStrength.value = relightState.innerGlowStrength;
        u.uInnerGlowRadiusPx.value = relightState.innerGlowRadiusPx;
        u.uOuterHaloStrength.value = relightState.outerHaloStrength;
        u.uOuterHaloRadiusPx.value = relightState.outerHaloRadiusPx;
        hexToSrgbVec3(relightState.haloColor, u.uHaloColor.value);
        u.uHaloUseBgColor.value = relightState.haloUseBgColor;
        u.uLightWrapThreshold.value = relightState.lightWrapThreshold;
        u.uHaloDirectionalWeight.value = relightState.haloDirectionalWeight;
        u.uHairTranslucency.value = relightState.hairTranslucency;
        u.uLightWrapStrength.value = relightState.lightWrapStrength;
        u.uLightWrapRadiusPx.value = relightState.lightWrapRadiusPx;

        u.uDirShadeStrength.value = relightState.directionalShadeStrength;
        u.uKeyLightIntensity.value = relightState.keyLightIntensity ?? 1.0;
        hexToSrgbVec3(relightState.shadowTintColor, u.uShadowTintColor.value);
        hexToSrgbVec3(relightState.sunKeyColor, u.uSunKeyColor.value);
        u.uSssWarmth.value = relightState.sssWarmth;
        u.uFillLightEnabled.value = relightState.fillLightEnabled ? 1 : 0;
        u.uFillLightDir3D.value.set(camFx, camFy, camFz);
        u.uFillLightIntensity.value = relightState.fillLightIntensity ?? 0.55;
        hexToSrgbVec3(relightState.fillLightColor ?? '#fff4e2', u.uFillLightColor.value);
        u.uFillLightFaceFocus.value = relightState.fillLightFaceFocus ?? 0.55;
        u.uRimStrength.value = relightState.rimLightStrength;
        u.uRimFollowMain.value = (relightState.rimLightFollowMain ?? true) ? 1 : 0;
        u.uRimAngleRad.value = THREE.MathUtils.degToRad(relightState.rimLightAngleDeg ?? 35);
        u.uRimSpreadDeg.value = relightState.rimLightSpreadDeg ?? 150;
        u.uRimWidthPx.value = relightState.rimLightWidthPx ?? 6;
        u.uRimSoftness.value = relightState.rimLightSoftness ?? 0.45;
        hexToSrgbVec3(relightState.rimLightColor ?? relightState.sunKeyColor, u.uRimColor.value);
        u.uLightDir3D.value.set(camLx, camLy, camLz);

        u.uShadowSplitEnabled.value = relightState.shadowSplitEnabled ? 1 : 0;
        u.uShadowSplitA.value.set(relightState.shadowSplitA.x, 1.0 - relightState.shadowSplitA.y);
        u.uShadowSplitB.value.set(relightState.shadowSplitB.x, 1.0 - relightState.shadowSplitB.y);
        u.uShadowSplitInvert.value = relightState.shadowSplitInvert ? 1 : 0;
        u.uShadowSplitStrength.value = relightState.shadowSplitStrength;
        u.uShadowSplitSoftness.value = relightState.shadowSplitSoftness;
        u.uShadowSplitSunBoost.value = relightState.shadowSplitSunBoost;

        u.uLocalLightFieldStrength.value = relightState.localLightFieldStrength;
        u.uGoboMode.value = GOBO_MAP[relightState.goboPattern] ?? 0;
        u.uGoboStrength.value = relightState.goboStrength;
        u.uGoboScale.value = relightState.goboScale;
        u.uGoboAngleRad.value = THREE.MathUtils.degToRad(relightState.goboAngleDeg);
        u.uGoboSoftness.value = relightState.goboSoftness;

        u.uSoftnessPx.value = relightState.softnessPx;
        u.uEdgeFeatherPx.value = relightState.edgeFeatherPx;
        u.uChromaticAberration.value = relightState.chromaticAberration;
        u.uGrainStrength.value = relightState.grainStrength;
        u.uPreviewFast.value = useFastPreview ? 1 : 0;
        syncLayerAdjUniforms(u, actor.layerAdjustments, compareOriginal);

        const depthOccActive = hasDepth && depthMap.autoOcclusionEnabled && !compareOriginal ? 1 : 0;
        const syncDepthOcc = (targetUniforms: Record<string, THREE.IUniform>) => {
          targetUniforms.uDepthTex.value = hasDepth ? ctx.depthTexture : null;
          targetUniforms.uHasDepthTex.value = hasDepth ? 1 : 0;
          targetUniforms.uDepthWhiteIsNear.value = depthMap.whiteIsNear ? 1 : 0;
          targetUniforms.uDepthNearM.value = depthMap.nearMeters;
          targetUniforms.uDepthFarM.value = depthMap.farMeters;
          targetUniforms.uDepthOccEnabled.value = depthOccActive;
          targetUniforms.uDepthOccBiasM.value = depthMap.occlusionBiasMeters;
          targetUniforms.uDepthOccSoftM.value = depthMap.occlusionSoftnessMeters;
        };

        // Contact shadow & soft ground-hugging per-foot Contact AO on flat/sloped ground plane!
        const showContact = charState.showContactShadow && !compareOriginal;
        const liftFadeBroad = Math.exp(-Math.max(0, charState.y) * 2.2);
        slot.wantContact = showContact && Math.abs(cam.groundSlopeDeg) < 2;
        slot.contactShadowMesh.visible = slot.wantContact;
        slot.contactShadowMesh.position.set(0, -charState.y + 0.0025, 0);
        const shadowScale = Math.max(0.38, visW * 1.18);
        slot.contactShadowMesh.scale.set(shadowScale, 1, shadowScale * 0.44);
        slot.contactShadowMat.uniforms.uOpacity.value =
          charState.contactShadowOpacity * 0.24 * liftFadeBroad;
        syncDepthOcc(slot.contactShadowMat.uniforms);

        slot.wantFeet = showContact;
        slot.feetShadowMesh.visible = showContact;
        if (showContact) {
          updateFeetContactAoGeometry(
            slot.feetShadowGeo,
            new THREE.Vector3(charState.x, groundYHere, charState.z),
            yawRad,
            quadW,
            localCenterX,
            charState.flipX,
            charState.heightMeters,
            0.0035,
            slopeNormal
          );
          const fsu = slot.feetShadowMat.uniforms;
          fsu.uCharTex.value = activeTex;
          fsu.uBgTex.value = activeBgTex;
          fsu.uHasBgTex.value = activeBgTex ? 1 : 0;
          hexToSrgbVec3(relightState.castShadowColor, fsu.uShadowColor.value);
          fsu.uShadowOpacity.value = Math.min(0.82, charState.contactShadowOpacity * 0.85);
          fsu.uMinVisY.value = minVisUvY;
          fsu.uMaxVisY.value = maxVisUvY;
          fsu.uMinVisX.value = bounds.minX;
          fsu.uMaxVisX.value = bounds.maxX;
          fsu.uFootLiftMeters.value = Math.max(0, charState.y);
          fsu.uUseMultiply.value = relightState.castShadowMultiply && !isTransparentExport ? 1 : 0;
          syncDepthOcc(fsu);
        }

        // Directional Planar Cast Silhouette Shadow projected onto flat OR sloped ground plane!
        const elevFade = Math.max(0, Math.min(1, (relightState.lightElevationDeg - 3) / 9));
        const showCast = effEnabled && relightState.castShadowEnabled && elevFade > 0.01;
        slot.wantCast = showCast;
        slot.castShadowMesh.visible = showCast;
        if (showCast) {
          updatePlanarCastShadowGeometry(
            slot.castShadowGeo,
            new THREE.Vector3(charState.x, worldFootY, charState.z),
            yawRad,
            quadW,
            quadH,
            localCenterX,
            localCenterY,
            charState.flipX,
            relightState.lightAzimuthDeg,
            Math.max(10, relightState.lightElevationDeg),
            0.002,
            slopeNormal,
            slopeOrigin,
            pitchRad,
            rollRad
          );
          const su = slot.castShadowMat.uniforms;
          su.uCharTex.value = activeTex;
          su.uCharTexSize.value.set(actor.source.width, actor.source.height);
          su.uBgTex.value = activeBgTex;
          su.uHasBgTex.value = activeBgTex ? 1 : 0;
          hexToSrgbVec3(relightState.castShadowColor, su.uShadowColor.value);
          su.uShadowOpacity.value = relightState.castShadowOpacity * elevFade;
          su.uShadowSoftness.value = relightState.castShadowSoftness;
          su.uMinVisY.value = minVisUvY;
          su.uMaxVisY.value = maxVisUvY;
          su.uUseMultiply.value = relightState.castShadowMultiply && !isTransparentExport ? 1 : 0;
          syncDepthOcc(su);
        }

        // Wet Floor Reflection (best on flat floors)
        const showRefl =
          effEnabled &&
          relightState.reflectionEnabled &&
          relightState.reflectionOpacity > 0.01 &&
          Math.abs(cam.groundSlopeDeg) < 2;
        slot.wantRefl = showRefl;
        slot.reflectionMesh.visible = showRefl;
        if (showRefl) {
          // Exact mirror reflection across horizontal floor y = groundYHere (reverses pitch & roll cleanly)
          slot.reflTiltPivot.position.set(0, -2 * charState.y, 0);
          slot.reflTiltPivot.rotation.set(-pitchRad, 0, -rollRad, 'XYZ');
          slot.reflectionMesh.scale.set(quadW * flipSign, -quadH, 1);
          slot.reflectionMesh.position.set(localCenterX, -localCenterY, 0);
          const ru = slot.reflectionMat.uniforms;
          ru.uCharTex.value = activeTex;
          ru.uCharTexSize.value.set(actor.source.width, actor.source.height);
          ru.uMinVisY.value = minVisUvY;
          ru.uMaxVisY.value = maxVisUvY;
          ru.uOpacity.value = relightState.reflectionOpacity;
          ru.uBlurPx.value = relightState.reflectionBlurPx;
          ru.uFade.value = relightState.reflectionFade;
          hexToSrgbVec3(relightState.groundBounceColor, ru.uTintColor.value);
          syncDepthOcc(ru);
        }
      });

      ctx.sortedActorRenderOrder = renderOrderList;
    },
    [bgElement, overlay.showGrid, overlay.showSfmPoints, compareOriginal, depthMap, sceneSolve, worldAlign, getOrCreateActorSlot]
  );

  // Unified Multi-Pass GPU Layer Compositing Pipeline:
  //   1. Background + DoF + PS Background Adjustments -> bgRenderTarget
  //   2. Blit bgRenderTarget -> sceneRenderTarget (and feed bgRenderTarget to shadows & light-wrap)
  //   3. For each actor (far -> near): flatten body + rim/halo + shadows + reflection into
  //      actorRenderTarget (4x MSAA paused/export, 1x zero-MSAA during fast live playback!), then composite as ONE group!
  //   4. Global Finishing (cached feathered Foreground Occlusion + Lens Flare + Grade + Vignette)
  const renderUnifiedPass = useCallback(
    (
      targetW: number,
      targetH: number,
      occEnabled: boolean,
      occPolys: OcclusionPolygon[],
      showHelpers: boolean,
      isTransparentExport: boolean,
      hasBgReady: boolean,
      useFastPreview = false
    ) => {
      const ctx = threeRef.current;
      if (!ctx) return;

      const rtW = Math.max(16, Math.round(targetW));
      const rtH = Math.max(16, Math.round(targetH));
      const actorRt = useFastPreview ? ctx.actorRenderTargetFast : ctx.actorRenderTarget;
      if (actorRt.width !== rtW || actorRt.height !== rtH) {
        actorRt.setSize(rtW, rtH);
      }

      const hideAllActorSlots = () => {
        for (const slot of ctx.actorSlots.values()) {
          slot.charMesh.visible = false;
          slot.contactShadowMesh.visible = false;
          slot.feetShadowMesh.visible = false;
          slot.castShadowMesh.visible = false;
          slot.reflectionMesh.visible = false;
        }
      };

      const renderFlattenedActorsTo = (
        destTarget: THREE.WebGLRenderTarget | null,
        adjustedBgTex: THREE.Texture | null
      ) => {
        hideAllActorSlots();
        for (const item of ctx.sortedActorRenderOrder) {
          if (item.opacity <= 0.001) continue;
          const slot = ctx.actorSlots.get(item.id);
          if (!slot) continue;

          if (adjustedBgTex) {
            slot.charMat.uniforms.uBgTex.value = adjustedBgTex;
            slot.charMat.uniforms.uHasBgTex.value = 1;
            slot.charMat.uniforms.uBgTexSize.value.set(rtW, rtH);
            slot.castShadowMat.uniforms.uBgTex.value = adjustedBgTex;
            slot.castShadowMat.uniforms.uHasBgTex.value = 1;
            slot.feetShadowMat.uniforms.uBgTex.value = adjustedBgTex;
            slot.feetShadowMat.uniforms.uHasBgTex.value = 1;
          }

          slot.charMesh.visible = slot.wantChar;
          slot.contactShadowMesh.visible = slot.wantContact;
          slot.feetShadowMesh.visible = slot.wantFeet;
          slot.castShadowMesh.visible = slot.wantCast;
          slot.reflectionMesh.visible = slot.wantRefl;

          ctx.renderer.setRenderTarget(actorRt);
          ctx.renderer.setClearColor(0x000000, 0);
          ctx.renderer.autoClear = true;
          ctx.renderer.render(ctx.scene, ctx.camera);

          slot.charMesh.visible = false;
          slot.contactShadowMesh.visible = false;
          slot.feetShadowMesh.visible = false;
          slot.castShadowMesh.visible = false;
          slot.reflectionMesh.visible = false;

          ctx.actorCompositeMat.uniforms.uActorTex.value = actorRt.texture;
          ctx.actorCompositeMat.uniforms.uLayerOpacity.value = item.opacity;
          ctx.renderer.setRenderTarget(destTarget);
          ctx.renderer.autoClear = false;
          ctx.renderer.render(ctx.actorCompositeScene, ctx.postCamera);
        }
      };

      if (isTransparentExport || !hasBgReady || !ctx.finishingMat.uniforms.uBgTex.value) {
        ctx.renderer.setRenderTarget(null);
        ctx.renderer.setClearColor(0x000000, 0);
        ctx.renderer.autoClear = true;
        ctx.renderer.clear(true, true, true);
        renderFlattenedActorsTo(null, null);
        if (showHelpers) {
          ctx.renderer.setRenderTarget(null);
          ctx.renderer.autoClear = false;
          ctx.renderer.clearDepth();
          ctx.renderer.render(ctx.helperScene, ctx.camera);
        }
        ctx.renderer.autoClear = true;
        return;
      }

      if (ctx.bgRenderTarget.width !== rtW || ctx.bgRenderTarget.height !== rtH) {
        ctx.bgRenderTarget.setSize(rtW, rtH);
      }
      if (ctx.renderTarget.width !== rtW || ctx.renderTarget.height !== rtH) {
        ctx.renderTarget.setSize(rtW, rtH);
      }

      // Cache feathered occlusion mask by resolution + polygon signature -> ZERO per-frame 2D blur CPU stalls!
      // CRITICAL: Three.js r172 allocates immutable WebGL2 `texStorage2D` for CanvasTexture.
      // Whenever (rtW, rtH) changes (zoom, play<->pause, resize, 4K export), we MUST dispose and
      // recreate `occMaskTexture`; otherwise `texSubImage2D` either fails with GL_INVALID_VALUE
      // (growing) or writes into only a bottom-left sub-rectangle leaving staircase artifacts (shrinking)!
      const hasActiveOcc =
        occEnabled && occPolys.some((p) => p.enabled && p.points.length >= 3);
      if (hasActiveOcc) {
        const nextSig = buildOcclusionSignature(rtW, rtH, occPolys);
        const sizeChanged = rtW !== ctx.occMaskTexW || rtH !== ctx.occMaskTexH;
        if (nextSig !== ctx.occMaskSig || !ctx.occMaskTexture || sizeChanged) {
          const maskCanvas = buildFeatheredMaskCanvas(rtW, rtH, occPolys, ctx.occMaskCanvas);
          if (maskCanvas) {
            if (!ctx.occMaskTexture || ctx.occMaskTexture.image !== maskCanvas || sizeChanged) {
              ctx.occMaskTexture?.dispose();
              const mt = new THREE.CanvasTexture(maskCanvas);
              mt.colorSpace = THREE.NoColorSpace;
              mt.minFilter = THREE.LinearFilter;
              mt.magFilter = THREE.LinearFilter;
              mt.wrapS = THREE.ClampToEdgeWrapping;
              mt.wrapT = THREE.ClampToEdgeWrapping;
              mt.generateMipmaps = false;
              ctx.occMaskTexture = mt;
              ctx.occMaskTexW = rtW;
              ctx.occMaskTexH = rtH;
            }
            ctx.occMaskTexture.needsUpdate = true;
            ctx.occMaskSig = nextSig;
          }
        }
        ctx.finishingMat.uniforms.uOccMaskTex.value = ctx.occMaskTexture;
        ctx.finishingMat.uniforms.uHasOccMask.value = ctx.occMaskTexture ? 1 : 0;
      } else {
        ctx.finishingMat.uniforms.uHasOccMask.value = 0;
      }

      // Pass 1: Render Background (DoF Bokeh + Background PS Layer Adjustments) -> bgRenderTarget
      ctx.renderer.setRenderTarget(ctx.bgRenderTarget);
      ctx.renderer.setClearColor(0x000000, 1);
      ctx.renderer.autoClear = true;
      ctx.renderer.render(ctx.bgScene, ctx.postCamera);

      // Pass 2: Seed sceneRenderTarget with adjusted background
      ctx.bgBlitMat.uniforms.uTex.value = ctx.bgRenderTarget.texture;
      ctx.renderer.setRenderTarget(ctx.renderTarget);
      ctx.renderer.setClearColor(0x000000, 1);
      ctx.renderer.autoClear = true;
      ctx.renderer.render(ctx.bgBlitScene, ctx.postCamera);

      // Pass 3: Render each actor flattened (body + shadows + rim + halo + reflection) -> composite with master opacity
      renderFlattenedActorsTo(ctx.renderTarget, ctx.bgRenderTarget.texture);

      // Pass 4: Global Finishing (crisp PS-adjusted & DoF-matched Foreground Occlusion + Lens Flare + Grade + Vignette + Check Views)
      ctx.finishingMat.uniforms.uSceneTex.value = ctx.renderTarget.texture;
      ctx.finishingMat.uniforms.uBgRtTex.value = ctx.bgRenderTarget.texture;
      ctx.finishingMat.uniforms.uHasBgRtTex.value = 1;
      ctx.renderer.setRenderTarget(null);
      ctx.renderer.setClearColor(0x000000, 0);
      ctx.renderer.autoClear = true;
      ctx.renderer.render(ctx.postScene, ctx.postCamera);

      if (showHelpers) {
        ctx.renderer.autoClear = false;
        ctx.renderer.clearDepth();
        ctx.renderer.render(ctx.helperScene, ctx.camera);
        ctx.renderer.autoClear = true;
      }
    },
    []
  );

  const anyVideo = bgSource.kind === 'video' || actors.some((a) => a.source?.kind === 'video');
  const useFastPreviewNow =
    previewQuality === 'quarter' ||
    previewQuality === 'half' ||
    (previewQuality === 'auto' && isPlaying);

  // Premiere-style adaptive preview buffer resolution (eliminates 4K playback stalls while staying razor-sharp paused!)
  const previewSize = useMemo(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const srcW = Math.max(16, bgSource.width);
    const srcH = Math.max(16, bgSource.height);
    const srcMax = Math.max(srcW, srcH);

    const screenNeedMax = Math.max(stageSize.w, stageSize.h) * dpr * Math.max(1, zoom);
    let desiredMax: number;

    if (previewQuality === 'quarter') {
      desiredMax = Math.min(srcMax, Math.max(360, Math.min(640, Math.round(screenNeedMax * 0.45))));
    } else if (previewQuality === 'half') {
      desiredMax = Math.min(srcMax, Math.max(540, Math.min(960, Math.round(screenNeedMax * 0.65))));
    } else if (previewQuality === 'auto' && isPlaying) {
      // Smooth real-time playback resolution cap: matches viewport CSS size cleanly without 4K fill-rate collapse!
      const playCap = Math.max(768, Math.min(1280, Math.round(Math.max(stageSize.w, stageSize.h) * 1.15)));
      desiredMax = Math.min(srcMax, playCap);
    } else {
      // Paused or explicit Full 1:1 mode: crisp screen-matched resolution (no wasteful forced 1920px floor on tiny viewports!)
      const hardCap = anyVideo ? 2560 : 3840;
      const crispFloor = Math.min(srcMax, Math.max(1080, Math.round(Math.max(stageSize.w, stageSize.h) * dpr)));
      desiredMax = Math.max(crispFloor, Math.min(hardCap, screenNeedMax));
      if (desiredMax > crispFloor + 1) {
        desiredMax = Math.min(hardCap, Math.ceil(desiredMax / 128) * 128);
      }
      desiredMax = Math.min(srcMax, desiredMax);
    }

    const scale = Math.max(0.05, desiredMax / Math.max(1, srcMax));
    return {
      w: Math.max(16, Math.round(srcW * scale)),
      h: Math.max(16, Math.round(srcH * scale)),
    };
  }, [bgSource.width, bgSource.height, stageSize.w, stageSize.h, zoom, anyVideo, previewQuality, isPlaying]);

  const syncRefPillarHelper = useCallback(
    (cam: SolvedCamera, showPillar: boolean) => {
      const ctx = threeRef.current;
      if (!ctx) return;
      const start = cam.refGroundStart;
      const end = cam.refGroundEnd;
      const sig =
        !showPillar || !start
          ? 'none'
          : `${calibration.scaleMode}:${calibration.verticalRealMeters.toFixed(2)}:${start
              .map((v) => v.toFixed(3))
              .join(',')}:${end ? end.map((v) => v.toFixed(3)).join(',') : ''}`;
      if (sig === ctx.refPillarSig) return;
      ctx.refPillarSig = sig;
      disposeGroupMeshes(ctx.refHolder);
      if (!showPillar || !start) return;

      const [rx, ry, rz] = start;
      if (calibration.scaleMode === 'vertical-ruler') {
        const h = Math.max(0.05, calibration.verticalRealMeters);
        const pillar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.025, 0.025, h, 12),
          new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.78 })
        );
        pillar.position.set(rx, ry + h / 2, rz);
        ctx.refHolder.add(pillar);

        const ringGeo = new THREE.RingGeometry(0.06, 0.1, 20);
        ringGeo.rotateX(-Math.PI / 2);
        const baseRing = new THREE.Mesh(
          ringGeo,
          new THREE.MeshBasicMaterial({
            color: 0xf59e0b,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.9,
          })
        );
        baseRing.position.set(rx, ry + 0.005, rz);
        ctx.refHolder.add(baseRing);
      } else if (calibration.scaleMode === 'ground-ruler' && end) {
        const [ex, ey, ez] = end;
        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(rx, ry + 0.01, rz),
          new THREE.Vector3(ex, ey + 0.01, ez),
        ]);
        ctx.refHolder.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xf97316 })));
      }
    },
    [calibration.scaleMode, calibration.verticalRealMeters]
  );

  // Main live viewport sync render (supports both normal React sync & zero-React-overhead imperative playback!)
  const renderFrameInternal = useCallback(
    (override?: LivePlaybackFrame, forceUpload = false) => {
      const ctx = threeRef.current;
      if (!ctx) return;

      const maxGpuTex = Math.min(4096, ctx.renderer.capabilities.maxTextureSize || 4096);
      const clampScale = Math.min(1, maxGpuTex / Math.max(1, previewSize.w, previewSize.h));
      const drawW = Math.max(16, Math.round(previewSize.w * clampScale));
      const drawH = Math.max(16, Math.round(previewSize.h * clampScale));

      const glCanvas = ctx.renderer.domElement;
      if (glCanvas.width !== drawW || glCanvas.height !== drawH) {
        ctx.renderer.setPixelRatio(1);
        ctx.renderer.setSize(drawW, drawH, false);
      }

      const hasBgReady =
        Boolean(bgElement) &&
        (!(bgElement instanceof HTMLVideoElement) || bgElement.readyState >= 2);

      let effectiveCam = override?.solvedCamera ?? solvedCamera;
      let effectiveOccPolys = override?.occlusionPolygons ?? occlusion.polygons;
      const effectiveActors = override?.actors ?? actors;
      const effectiveRelight = override?.relighting ?? relighting;
      const effectiveBgOpacity = override?.bgClipOpacity ?? bgClipOpacity;

      // ZERO-LAG VIDEO FRAME SYNC: When COLMAP 3D scene solve is active on a live <video>,
      // evaluate camera pose synchronously at exact decoded video frame time!
      if (
        !override &&
        bgElement instanceof HTMLVideoElement &&
        hasBgReady &&
        effectiveBgOpacity > 0.002 &&
        sceneSolve?.enabled &&
        sceneSolve.keyframes.length >= 2
      ) {
        const liveEval = evaluateSceneCameraAtTime({
          time: bgElement.currentTime,
          sceneSolve,
          worldAlign,
          cameraKeyframes,
          fallbackCalibration: calibration,
          fallbackOcclusion: occlusion.polygons,
          width: bgSource.width,
          height: bgSource.height,
          easing: timelineEasing,
          fallbackCrop: crop,
        });
        effectiveCam = liveEval.solvedCamera;
        // Keep interactive `occlusion.polygons` authoritative while paused/editing so the WebGL
        // execution ALWAYS matches the SVG purple preview 1:1 (never silently overwritten by stale keyframes)!
      }

      syncRefPillarHelper(effectiveCam, overlay.showReferencePillar);

      const frameTimeSec =
        override?.timeSec ??
        (bgElement instanceof HTMLVideoElement ? bgElement.currentTime : performance.now() * 0.001);

      applySceneFrameState(
        effectiveCam,
        effectiveActors,
        activeActorId,
        effectiveRelight,
        bgLayerAdjustments,
        drawW,
        drawH,
        frameTimeSec,
        true,
        false,
        checkViewMode,
        hasBgReady,
        undefined,
        effectiveBgOpacity,
        useFastPreviewNow,
        forceUpload || Boolean(override?.forceVideoUpload)
      );

      renderUnifiedPass(
        drawW,
        drawH,
        occlusion.enabled,
        effectiveOccPolys,
        true,
        false,
        hasBgReady,
        useFastPreviewNow
      );

      if (hasBgReady) {
        const occCanvas = occlusionCanvasRef.current;
        if (occCanvas && occCanvas.width > 0) {
          occCanvas.getContext('2d')?.clearRect(0, 0, occCanvas.width, occCanvas.height);
        }
      } else {
        renderOcclusionLayer();
      }

      if (isPlaying && onPlaybackFpsRef.current) {
        const nowMs = performance.now();
        fpsCounterRef.current.frames += 1;
        if (fpsCounterRef.current.lastReportMs === 0) {
          fpsCounterRef.current.lastReportMs = nowMs;
        } else if (nowMs - fpsCounterRef.current.lastReportMs >= 450) {
          const measured = Math.round(
            (fpsCounterRef.current.frames * 1000) / Math.max(1, nowMs - fpsCounterRef.current.lastReportMs)
          );
          fpsCounterRef.current.frames = 0;
          fpsCounterRef.current.lastReportMs = nowMs;
          onPlaybackFpsRef.current(measured);
        }
      }
    },
    [
      previewSize,
      solvedCamera,
      bgElement,
      bgSource.width,
      bgSource.height,
      sceneSolve,
      worldAlign,
      cameraKeyframes,
      calibration,
      timelineEasing,
      crop,
      overlay.showReferencePillar,
      syncRefPillarHelper,
      actors,
      activeActorId,
      relighting,
      bgLayerAdjustments,
      checkViewMode,
      occlusion.enabled,
      occlusion.polygons,
      bgClipOpacity,
      useFastPreviewNow,
      isPlaying,
      applySceneFrameState,
      renderUnifiedPass,
      renderOcclusionLayer,
    ]
  );

  const renderFrameInternalRef = useRef(renderFrameInternal);
  renderFrameInternalRef.current = renderFrameInternal;

  // Coalesced single-frame render scheduler (ZERO idle 60fps spin, ZERO double-renders per state update!)
  const scheduleRender = useCallback((forceUpload = false) => {
    if (pendingRafRef.current) return;
    pendingRafRef.current = requestAnimationFrame(() => {
      pendingRafRef.current = 0;
      renderFrameInternalRef.current(undefined, forceUpload);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (pendingRafRef.current) {
        cancelAnimationFrame(pendingRafRef.current);
        pendingRafRef.current = 0;
      }
    };
  }, []);

  // Re-render on any scene state/prop change (coalesced cleanly; paused = 0% idle GPU!)
  useEffect(() => {
    if (!isPlaying) {
      fpsCounterRef.current.frames = 0;
      fpsCounterRef.current.lastReportMs = 0;
    }
    scheduleRender(false);
  }, [renderFrameInternal, isPlaying, scheduleRender]);

  // Listen for video seeked/loadeddata events on background & actor videos so scrubbing displays exact frames immediately!
  useEffect(() => {
    const videos: HTMLVideoElement[] = [];
    if (bgElement instanceof HTMLVideoElement) videos.push(bgElement);
    for (const el of Object.values(actorElements)) {
      if (el instanceof HTMLVideoElement) videos.push(el);
    }
    if (videos.length === 0) return;

    const onVideoFrameReady = () => scheduleRender(true);
    for (const v of videos) {
      v.addEventListener('seeked', onVideoFrameReady);
      v.addEventListener('loadeddata', onVideoFrameReady);
    }
    return () => {
      for (const v of videos) {
        v.removeEventListener('seeked', onVideoFrameReady);
        v.removeEventListener('loadeddata', onVideoFrameReady);
      }
    };
  }, [bgElement, actorElements, scheduleRender]);

  // 4x Magnifier Loupe for precision line/ruler/occlusion handles
  const loupePoint =
    dragState &&
    dragState.target.kind !== 'pan' &&
    dragState.target.kind !== 'character' &&
    dragState.target.kind !== 'lightTip' &&
    dragState.target.kind !== 'flarePos' &&
    dragState.target.kind !== 'cropMove' &&
    dragState.target.kind !== 'cropResize'
      ? { norm: dragState.pointerNorm, clientX: dragState.clientX, clientY: dragState.clientY }
      : null;

  useEffect(() => {
    if (!loupePoint) return;
    const canvas = loupeCanvasRef.current;
    if (!canvas || !bgElement) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const size = 148;
    const zoomFactor = 4;
    const srcW = bgSource.width;
    const srcH = bgSource.height;
    const cx = loupePoint.norm.x * srcW;
    const cy = loupePoint.norm.y * srcH;
    const sampleSize = Math.max(16, (size / zoomFactor) * (srcW / Math.max(1, stageSize.w)));

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(
      bgElement,
      cx - sampleSize / 2,
      cy - sampleSize / 2,
      sampleSize,
      sampleSize,
      0,
      0,
      size,
      size
    );

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(size / 2 - 18, size / 2);
    ctx.lineTo(size / 2 - 4, size / 2);
    ctx.moveTo(size / 2 + 4, size / 2);
    ctx.lineTo(size / 2 + 18, size / 2);
    ctx.moveTo(size / 2, size / 2 - 18);
    ctx.lineTo(size / 2, size / 2 - 4);
    ctx.moveTo(size / 2, size / 2 + 4);
    ctx.lineTo(size / 2, size / 2 + 18);
    ctx.stroke();

    ctx.fillStyle = '#06b6d4';
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }, [loupePoint, bgElement, bgSource.width, bgSource.height, stageSize.w]);

  // Native-res PNG export, direct 60fps live playback push & deterministic multi-actor per-frame video renderer
  useImperativeHandle(
    ref,
    () => ({
      resetView: () => {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      },
      renderLiveFrame: (frame: LivePlaybackFrame) => {
        renderFrameInternalRef.current(frame, Boolean(frame.forceVideoUpload));
      },
      renderFrameToCanvas: (req: FrameRenderRequest) => {
        const ctx = threeRef.current;
        if (!ctx || !bgElement) return;
        const {
          outCanvas,
          width,
          height,
          solvedCamera: cam,
          actors: frameActors,
          activeActorId: focusId,
          relighting: rel,
          bgLayerAdjustments: reqBgAdj,
          occlusionPolygons,
          occlusionEnabled,
          crop: frameCrop,
          transparentOnly,
          timeSec,
          bgClipOpacity: reqBgOpacity = 1.0,
          overrideBgBitmap,
          overrideActorBitmaps,
        } = req;
        if (outCanvas.width !== width || outCanvas.height !== height) {
          outCanvas.width = width;
          outCanvas.height = height;
        }
        const ctx2d = outCanvas.getContext('2d');
        if (!ctx2d) return;

        const useCrop =
          Boolean(frameCrop?.enabled) &&
          (frameCrop!.w < 0.999 ||
            frameCrop!.h < 0.999 ||
            frameCrop!.x > 0.001 ||
            frameCrop!.y > 0.001);

        let fullW = width;
        let fullH = height;
        if (useCrop && frameCrop) {
          fullW = Math.min(2560, Math.max(width, Math.round(width / Math.max(0.15, frameCrop.w))));
          const bgAspect = bgSource.width / Math.max(1, bgSource.height);
          fullH = Math.max(64, Math.round(fullW / bgAspect));
        }

        const targetCanvas = useCrop
          ? (sharedFullExportCanvas ?? (sharedFullExportCanvas = document.createElement('canvas')))
          : outCanvas;
        if (targetCanvas.width !== fullW || targetCanvas.height !== fullH) {
          targetCanvas.width = fullW;
          targetCanvas.height = fullH;
        }
        const drawCtx = targetCanvas.getContext('2d')!;

        if (overrideBgBitmap) {
          if (!ctx.exportBgCanvas) ctx.exportBgCanvas = document.createElement('canvas');
          const bgSizeChanged =
            ctx.exportBgCanvas.width !== overrideBgBitmap.width ||
            ctx.exportBgCanvas.height !== overrideBgBitmap.height;
          if (bgSizeChanged) {
            ctx.exportBgCanvas.width = overrideBgBitmap.width;
            ctx.exportBgCanvas.height = overrideBgBitmap.height;
            ctx.exportBgTexture?.dispose();
            ctx.exportBgTexture = null;
          }
          ctx.exportBgCanvas.getContext('2d')!.drawImage(overrideBgBitmap, 0, 0);
          if (!ctx.exportBgTexture) {
            const t = new THREE.CanvasTexture(ctx.exportBgCanvas);
            configureTextureFiltering(t, ctx.renderer, false);
            ctx.exportBgTexture = t;
          }
          ctx.exportBgTexture.needsUpdate = true;
        }

        drawCtx.imageSmoothingEnabled = true;
        drawCtx.imageSmoothingQuality = 'high';
        drawCtx.clearRect(0, 0, fullW, fullH);
        if (ctx.exportSizeW !== fullW || ctx.exportSizeH !== fullH) {
          ctx.renderer.setPixelRatio(1);
          ctx.renderer.setSize(fullW, fullH, false);
          ctx.exportSizeW = fullW;
          ctx.exportSizeH = fullH;
        }

        applySceneFrameState(
          cam,
          frameActors,
          focusId,
          rel,
          reqBgAdj ?? bgLayerAdjustments,
          fullW,
          fullH,
          timeSec,
          false,
          transparentOnly,
          'final',
          true,
          overrideActorBitmaps,
          reqBgOpacity,
          false,
          false
        );
        renderUnifiedPass(
          fullW,
          fullH,
          occlusionEnabled,
          occlusionPolygons,
          false,
          transparentOnly,
          true,
          false
        );

        drawCtx.drawImage(ctx.renderer.domElement, 0, 0, fullW, fullH);

        if (transparentOnly && occlusionEnabled && occlusionPolygons.length > 0) {
          punchOcclusionHoles(drawCtx, fullW, fullH, occlusionPolygons);
        }

        if (useCrop && frameCrop) {
          ctx2d.imageSmoothingEnabled = true;
          ctx2d.imageSmoothingQuality = 'high';
          ctx2d.clearRect(0, 0, width, height);
          ctx2d.drawImage(
            targetCanvas,
            frameCrop.x * fullW,
            frameCrop.y * fullH,
            frameCrop.w * fullW,
            frameCrop.h * fullH,
            0,
            0,
            width,
            height
          );
        }
      },
      restoreAfterExport: () => {
        const ctx = threeRef.current;
        if (!ctx) return;
        ctx.exportSizeW = 0;
        ctx.exportSizeH = 0;
        for (const slot of ctx.actorSlots.values()) {
          slot.exportTexture?.dispose();
          slot.exportTexture = null;
          slot.exportCanvas = null;
        }
        ctx.exportBgTexture?.dispose();
        ctx.exportBgTexture = null;
        ctx.exportBgCanvas = null;
        ctx.refHolder.visible = true;
        renderFrameInternalRef.current(undefined, true);
      },
      exportCompositePng: async (includeHelpers = false) => {
        const ctx = threeRef.current;
        if (!ctx || !bgElement) return;

        const maxGpu = ctx.renderer.capabilities.maxTextureSize || 4096;
        const outW = bgSource.width;
        const outH = bgSource.height;
        const outCanvas = document.createElement('canvas');
        outCanvas.width = outW;
        outCanvas.height = outH;
        const ctx2d = outCanvas.getContext('2d');
        if (!ctx2d) return;

        // If a massive DSLR photo was downscaled for live preview, bind native-res texture strictly during PNG export!
        let tempFullBgTex: THREE.Texture | null = null;
        if (
          bgElement instanceof HTMLImageElement &&
          Math.max(bgElement.naturalWidth, bgElement.naturalHeight) > 3072
        ) {
          tempFullBgTex = new THREE.Texture(buildGpuFriendlyImageSource(bgElement, maxGpu));
          configureTextureFiltering(tempFullBgTex, ctx.renderer, false, false);
          tempFullBgTex.needsUpdate = true;
          ctx.exportBgTexture = tempFullBgTex;
        }

        const prevPR = ctx.renderer.getPixelRatio();
        ctx.renderer.setPixelRatio(1);
        ctx.renderer.setSize(outW, outH, false);
        applySceneFrameState(
          solvedCamera,
          actors,
          activeActorId,
          relighting,
          bgLayerAdjustments,
          outW,
          outH,
          performance.now() * 0.001,
          includeHelpers,
          false,
          'final',
          true,
          undefined,
          bgClipOpacity,
          false,
          true
        );
        renderUnifiedPass(
          outW,
          outH,
          occlusion.enabled,
          occlusion.polygons,
          includeHelpers,
          false,
          true,
          false
        );
        ctx2d.drawImage(ctx.renderer.domElement, 0, 0, outW, outH);

        if (tempFullBgTex) {
          tempFullBgTex.dispose();
          ctx.exportBgTexture = null;
        }
        ctx.renderer.setPixelRatio(prevPR);
        renderFrameInternalRef.current(undefined, false);

        let finalCanvas = outCanvas;
        let dlW = outW;
        let dlH = outH;
        if (crop.enabled && (crop.w < 0.999 || crop.h < 0.999 || crop.x > 0.001 || crop.y > 0.001)) {
          const sx = Math.round(crop.x * outW);
          const sy = Math.round(crop.y * outH);
          dlW = Math.max(16, Math.round(crop.w * outW));
          dlH = Math.max(16, Math.round(crop.h * outH));
          const cCanvas = document.createElement('canvas');
          cCanvas.width = dlW;
          cCanvas.height = dlH;
          cCanvas.getContext('2d')!.drawImage(outCanvas, sx, sy, dlW, dlH, 0, 0, dlW, dlH);
          finalCanvas = cCanvas;
        }

        const blob = await new Promise<Blob | null>((resolve) =>
          finalCanvas.toBlob((b) => resolve(b), 'image/png')
        );
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `南小科_实景溶图_${dlW}x${dlH}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    }),
    [
      bgElement,
      bgSource.width,
      bgSource.height,
      solvedCamera,
      actors,
      activeActorId,
      relighting,
      bgLayerAdjustments,
      occlusion,
      crop,
      applySceneFrameState,
      renderUnifiedPass,
      bgClipOpacity,
    ]
  );

  const clientToNorm = useCallback(
    (clientX: number, clientY: number): Point2D => {
      const container = containerRef.current;
      if (!container) return { x: 0.5, y: 0.5 };
      const rect = container.getBoundingClientRect();
      const cx = rect.left + rect.width / 2 + pan.x;
      const cy = rect.top + rect.height / 2 + pan.y;
      const drawW = stageSize.w * zoom;
      const drawH = stageSize.h * zoom;
      const x = (clientX - (cx - drawW / 2)) / drawW;
      const y = (clientY - (cy - drawH / 2)) / drawH;
      return {
        x: Math.max(-0.2, Math.min(1.2, x)),
        y: Math.max(-0.2, Math.min(1.2, y)),
      };
    },
    [pan, stageSize, zoom]
  );

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    setZoom((prev) => Math.max(0.45, Math.min(8, Number((prev * factor).toFixed(3)))));
  }, []);

  const beginHandleDrag = (target: DragTarget, e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    const norm = clientToNorm(e.clientX, e.clientY);
    setDragState({ target, pointerNorm: norm, clientX: e.clientX, clientY: e.clientY });
  };

  const isOcclusionEditMode = step === 'composite' && compositeSubTab === 'occlusion';

  const handleStagePointerDown = (e: React.PointerEvent) => {
    if (e.button === 1 || spaceDown) {
      e.preventDefault();
      setDragState({
        target: {
          kind: 'pan',
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPanX: pan.x,
          startPanY: pan.y,
        },
        pointerNorm: clientToNorm(e.clientX, e.clientY),
        clientX: e.clientX,
        clientY: e.clientY,
      });
      return;
    }

    if (isOcclusionEditMode && isDrawingOcclusion && e.button === 0) {
      const norm = clientToNorm(e.clientX, e.clientY);
      const clamped: Point2D = {
        x: Math.max(0, Math.min(1, norm.x)),
        y: Math.max(0, Math.min(1, norm.y)),
      };
      onChangeOcclusion((prev) => {
        const targetId = prev.activeId;
        if (!targetId) return prev;
        return {
          ...prev,
          polygons: prev.polygons.map((poly) => {
            if (poly.id !== targetId) return poly;
            // Ignore coincident duplicate point emitted by the 2nd click of a double-click finish!
            const last = poly.points[poly.points.length - 1];
            if (last && Math.hypot(last.x - clamped.x, last.y - clamped.y) < 0.0025) {
              return poly;
            }
            return { ...poly, points: [...poly.points, clamped] };
          }),
        };
      });
      return;
    }

    // Multi-actor hit testing & floor/slope dragging in 'place' or 'composite' lighting/layers tab
    if (
      (step === 'place' ||
        (step === 'composite' &&
          (compositeSubTab === 'lighting' || compositeSubTab === 'layers'))) &&
      e.button === 0
    ) {
      const norm = clientToNorm(e.clientX, e.clientY);

      // Test actors nearest-first from REAL moving camera position (supports partial close-ups too!)
      const hitCamPos = getCameraPosition(solvedCamera);
      const nearestFirst = [...actors]
        .filter((a) => a.visible)
        .sort(
          (a, b) =>
            Math.hypot(a.transform.x - hitCamPos[0], a.transform.z - hitCamPos[2]) -
            Math.hypot(b.transform.x - hitCamPos[0], b.transform.z - hitCamPos[2])
        );

      let hitActor: ActorItem | null = null;
      for (const act of nearestFirst) {
        const gy = getGroundElevationAt(act.transform.x, act.transform.z, solvedCamera);
        const footY = gy + act.transform.y;
        const footS = worldToScreen(
          [act.transform.x, footY, act.transform.z],
          bgSource.width,
          bgSource.height,
          solvedCamera
        );
        const actYawRad =
          act.transform.billboardMode === 'cylindrical'
            ? Math.atan2(hitCamPos[0] - act.transform.x, hitCamPos[2] - act.transform.z)
            : THREE.MathUtils.degToRad(act.transform.yawDeg ?? 0);
        const actPitchRad = THREE.MathUtils.degToRad(act.transform.pitchDeg ?? 0);
        const actRollRad = -THREE.MathUtils.degToRad(act.transform.rollDeg ?? 0);
        const headOff = new THREE.Vector3(0, act.transform.heightMeters, 0).applyEuler(
          new THREE.Euler(actPitchRad, actYawRad, actRollRad, 'YXZ')
        );
        const headS = worldToScreen(
          [act.transform.x + headOff.x, footY + headOff.y, act.transform.z + headOff.z],
          bgSource.width,
          bgSource.height,
          solvedCamera
        );
        const midS = worldToScreen(
          [act.transform.x + headOff.x * 0.5, footY + headOff.y * 0.5, act.transform.z + headOff.z * 0.5],
          bgSource.width,
          bgSource.height,
          solvedCamera
        );
        const pA = footS ?? midS;
        const pB = headS ?? midS;
        if (pA && pB) {
          const minY = Math.min(pA.y, pB.y) - 0.04;
          const maxY = Math.max(pA.y, pB.y) + 0.04;
          const spanPx = Math.max(0.12, Math.hypot(pB.x - pA.x, pB.y - pA.y));
          const halfW = Math.max(0.045, spanPx * 0.3);
          const minX = Math.min(pA.x, pB.x) - halfW;
          const maxX = Math.max(pA.x, pB.x) + halfW;
          if (norm.y >= minY && norm.y <= maxY && norm.x >= minX && norm.x <= maxX) {
            hitActor = act;
            break;
          }
        }
      }

      if (hitActor) {
        onSelectActor(hitActor.id);
        const hit = screenToGroundPlane(
          norm,
          bgSource.width,
          bgSource.height,
          solvedCamera,
          hitActor.transform.y
        );
        if (hit) {
          setDragState({
            target: {
              kind: 'character',
              actorId: hitActor.id,
              offsetX: hitActor.transform.x - hit[0],
              offsetZ: hitActor.transform.z - hit[2],
            },
            pointerNorm: norm,
            clientX: e.clientX,
            clientY: e.clientY,
          });
        }
      } else if (step === 'place' && activeActor) {
        const hit = screenToGroundPlane(
          norm,
          bgSource.width,
          bgSource.height,
          solvedCamera,
          activeActor.transform.y
        );
        if (hit) {
          onChangeActorTransform(activeActor.id, (prev) => ({
            ...prev,
            x: Number(hit[0].toFixed(3)),
            z: Number(hit[2].toFixed(3)),
          }));
          setDragState({
            target: { kind: 'character', actorId: activeActor.id, offsetX: 0, offsetZ: 0 },
            pointerNorm: norm,
            clientX: e.clientX,
            clientY: e.clientY,
          });
        }
      }
    }
  };

  useEffect(() => {
    if (!dragState) return;
    const onMove = (e: PointerEvent) => {
      const t = dragState.target;
      if (t.kind === 'pan') {
        setPan({
          x: t.startPanX + (e.clientX - t.startClientX),
          y: t.startPanY + (e.clientY - t.startClientY),
        });
        return;
      }

      const norm = clientToNorm(e.clientX, e.clientY);
      const clamped: Point2D = {
        x: Math.max(0, Math.min(1, norm.x)),
        y: Math.max(0, Math.min(1, norm.y)),
      };
      setDragState((prev) =>
        prev ? { ...prev, pointerNorm: clamped, clientX: e.clientX, clientY: e.clientY } : null
      );

      if (t.kind === 'xLine') {
        onChangeCalibration((prev) => {
          const next: CalibrationState['xLines'] = [{ ...prev.xLines[0] }, { ...prev.xLines[1] }];
          next[t.lineIdx][t.end] = clamped;
          return { ...prev, xLines: next };
        });
      } else if (t.kind === 'zLine') {
        onChangeCalibration((prev) => {
          const next: CalibrationState['zLines'] = [{ ...prev.zLines[0] }, { ...prev.zLines[1] }];
          next[t.lineIdx][t.end] = clamped;
          return { ...prev, zLines: next };
        });
      } else if (t.kind === 'rollLine') {
        onChangeCalibration((prev) => ({
          ...prev,
          rollLine: { ...prev.rollLine, [t.end]: clamped },
        }));
      } else if (t.kind === 'freeHorizon') {
        onChangeCalibration((prev) => ({
          ...prev,
          freeHorizonLine: { ...prev.freeHorizonLine, [t.end]: clamped },
        }));
      } else if (t.kind === 'vRuler') {
        onChangeCalibration((prev) => ({
          ...prev,
          verticalRuler: { ...prev.verticalRuler, [t.end]: clamped },
        }));
      } else if (t.kind === 'gRuler') {
        onChangeCalibration((prev) => ({
          ...prev,
          groundRuler: { ...prev.groundRuler, [t.end]: clamped },
        }));
      } else if (t.kind === 'occVertex') {
        onChangeOcclusion((prev) => ({
          ...prev,
          polygons: prev.polygons.map((poly) => {
            if (poly.id !== t.polyId) return poly;
            const pts = [...poly.points];
            pts[t.pointIdx] = clamped;
            return { ...poly, points: pts };
          }),
        }));
      } else if (t.kind === 'lightTip' && activeActor) {
        const hit = screenToGroundPlane(clamped, bgSource.width, bgSource.height, solvedCamera, 0);
        if (hit) {
          const ch = activeActor.transform;
          const dx = hit[0] - ch.x;
          const dz = hit[2] - ch.z;
          const horizDist = Math.max(0.12, Math.hypot(dx, dz));
          const totalH = Math.max(0.2, ch.y + ch.heightMeters);
          const azDeg = Math.round((Math.atan2(-dx, -dz) * 180) / Math.PI);
          const elDeg = Math.round(
            Math.max(14, Math.min(82, (Math.atan2(totalH, horizDist) * 180) / Math.PI))
          );
          onChangeRelighting((prev) => ({
            ...prev,
            lightAzimuthDeg: azDeg,
            lightElevationDeg: elDeg,
          }));
        }
      } else if (t.kind === 'shadowSplit') {
        onChangeRelighting((prev) => ({
          ...prev,
          [t.end === 'a' ? 'shadowSplitA' : 'shadowSplitB']: {
            x: Number(clamped.x.toFixed(4)),
            y: Number(clamped.y.toFixed(4)),
          },
        }));
      } else if (t.kind === 'flarePos') {
        onChangeRelighting((prev) => ({
          ...prev,
          lensFlarePos: {
            x: Number(clamped.x.toFixed(4)),
            y: Number(clamped.y.toFixed(4)),
          },
        }));
      } else if (t.kind === 'cropMove') {
        onChangeCrop((prev) => {
          const nx = Math.max(0, Math.min(1 - prev.w, clamped.x - t.offsetX));
          const ny = Math.max(0, Math.min(1 - prev.h, clamped.y - t.offsetY));
          return { ...prev, enabled: true, x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) };
        });
      } else if (t.kind === 'cropResize') {
        const sc = t.startCrop;
        const targetRatio = getPresetTargetAspect(sc.aspectPreset, bgSource.width, bgSource.height);
        const srcAspect = bgSource.width / Math.max(1, bgSource.height);
        const normRatio = targetRatio ? targetRatio / srcAspect : null;

        const anchorX = t.corner === 'nw' || t.corner === 'sw' ? sc.x + sc.w : sc.x;
        const anchorY = t.corner === 'nw' || t.corner === 'ne' ? sc.y + sc.h : sc.y;
        const signX = t.corner === 'nw' || t.corner === 'sw' ? -1 : 1;
        const signY = t.corner === 'nw' || t.corner === 'ne' ? -1 : 1;

        let rawW = Math.max(0.08, (clamped.x - anchorX) * signX);
        let rawH = Math.max(0.08, (clamped.y - anchorY) * signY);
        const maxW = signX < 0 ? anchorX : 1 - anchorX;
        const maxH = signY < 0 ? anchorY : 1 - anchorY;
        rawW = Math.min(rawW, maxW);
        rawH = Math.min(rawH, maxH);

        if (normRatio) {
          if (rawW / rawH > normRatio) rawW = rawH * normRatio;
          else rawH = rawW / normRatio;
          if (rawW > maxW) {
            rawW = maxW;
            rawH = rawW / normRatio;
          }
          if (rawH > maxH) {
            rawH = maxH;
            rawW = rawH * normRatio;
          }
        }

        const nx = signX < 0 ? anchorX - rawW : anchorX;
        const ny = signY < 0 ? anchorY - rawH : anchorY;

        onChangeCrop((prev) => ({
          ...prev,
          enabled: true,
          x: Number(Math.max(0, nx).toFixed(4)),
          y: Number(Math.max(0, ny).toFixed(4)),
          w: Number(Math.max(0.08, rawW).toFixed(4)),
          h: Number(Math.max(0.08, rawH).toFixed(4)),
        }));
      } else if (t.kind === 'character') {
        const act = actors.find((a) => a.id === t.actorId);
        const yOff = act?.transform.y ?? 0;
        const hit = screenToGroundPlane(clamped, bgSource.width, bgSource.height, solvedCamera, yOff);
        if (hit) {
          onChangeActorTransform(t.actorId, (prev) => ({
            ...prev,
            x: Number((hit[0] + t.offsetX).toFixed(3)),
            z: Number((hit[2] + t.offsetZ).toFixed(3)),
          }));
        }
      }
    };

    const onUp = () => setDragState(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [
    dragState,
    clientToNorm,
    onChangeCalibration,
    onChangeActorTransform,
    onChangeRelighting,
    onChangeOcclusion,
    onChangeCrop,
    bgSource.width,
    bgSource.height,
    solvedCamera,
    actors,
    activeActor,
  ]);

  const activeFootScreen = useMemo(() => {
    if (!activeActor) return null;
    const ch = activeActor.transform;
    const gy = getGroundElevationAt(ch.x, ch.z, solvedCamera);
    return worldToScreen([ch.x, gy + ch.y, ch.z], bgSource.width, bgSource.height, solvedCamera);
  }, [activeActor, bgSource.width, bgSource.height, solvedCamera]);

  const shadowTipScreen = useMemo(() => {
    if (
      !activeActor ||
      step !== 'composite' ||
      compositeSubTab !== 'lighting' ||
      !relighting.enabled ||
      !relighting.castShadowEnabled ||
      relighting.lightElevationDeg <= 8 ||
      compareOriginal
    ) {
      return null;
    }
    const ch = activeActor.transform;
    const tip = computeShadowHeadTipWorld(
      ch.x,
      ch.y,
      ch.z,
      ch.heightMeters,
      relighting.lightAzimuthDeg,
      relighting.lightElevationDeg
    );
    const tipY = getGroundElevationAt(tip[0], tip[2], solvedCamera);
    return worldToScreen([tip[0], tipY, tip[2]], bgSource.width, bgSource.height, solvedCamera);
  }, [
    activeActor,
    step,
    compositeSubTab,
    relighting.enabled,
    relighting.castShadowEnabled,
    relighting.lightAzimuthDeg,
    relighting.lightElevationDeg,
    compareOriginal,
    bgSource.width,
    bgSource.height,
    solvedCamera,
  ]);

  const activeActorOffscreenDir = useMemo(() => {
    if (!activeActor || !activeActor.visible) return null;
    const ch = activeActor.transform;
    const gy = getGroundElevationAt(ch.x, ch.z, solvedCamera);
    const footS = worldToScreen([ch.x, gy + ch.y, ch.z], bgSource.width, bgSource.height, solvedCamera);
    const headS = worldToScreen(
      [ch.x, gy + ch.y + ch.heightMeters, ch.z],
      bgSource.width,
      bgSource.height,
      solvedCamera
    );
    const inRect = (p: Point2D | null) =>
      Boolean(p && p.x >= -0.06 && p.x <= 1.06 && p.y >= -0.06 && p.y <= 1.06);
    if (inRect(footS) || inRect(headS)) return null;

    const midLocal = worldToCameraLocal(
      [ch.x, gy + ch.y + ch.heightMeters * 0.5, ch.z],
      solvedCamera
    );
    if (midLocal[2] >= -0.05) {
      return midLocal[0] < 0 ? '左后方画外' : '右后方画外';
    }
    if (Math.abs(midLocal[0]) >= Math.abs(midLocal[1])) {
      return midLocal[0] < 0 ? '左侧画外' : '右侧画外';
    }
    return midLocal[1] > 0 ? '上方画外' : '下方画外';
  }, [activeActor, bgSource.width, bgSource.height, solvedCamera]);

  // Hide manual 2D vanishing lines completely when unified COLMAP 3D scene solve owns perspective!
  const showPerspLines =
    !sceneSolve?.enabled &&
    (step === 'perspective' || (step === 'place' && overlay.showControlLinesInPlaceStep));
  const showScaleRuler = !sceneSolve?.enabled && step === 'scale';
  const invZoom = 1 / Math.max(0.5, zoom);
  const handleR = 6.5 * invZoom;
  const strokeBase = 2.2 * invZoom;

  const toStage = (p: Point2D) => ({ x: p.x * stageSize.w, y: p.y * stageSize.h });

  const renderLinePair = (
    lines: [CalibrationState['zLines'][0], CalibrationState['zLines'][1]],
    color: string,
    vp: Point2D | null,
    kind: 'xLine' | 'zLine',
    label: string,
    interactive: boolean
  ) => {
    const vpPt = vp ? toStage(vp) : null;
    return (
      <g opacity={interactive ? 1 : 0.35}>
        {lines.map((seg, idx) => {
          const a = toStage(seg.a);
          const b = toStage(seg.b);
          const midX = (a.x + b.x) / 2;
          const midY = (a.y + b.y) / 2;
          return (
            <g key={`${kind}-${idx}`}>
              {vpPt && Math.hypot(vpPt.x - a.x, vpPt.y - a.y) < stageSize.w * 8 && (
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={vpPt.x}
                  y2={vpPt.y}
                  stroke={color}
                  strokeWidth={1.1 * invZoom}
                  strokeDasharray={`${5 * invZoom} ${4 * invZoom}`}
                  opacity={0.45}
                />
              )}
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffffff" strokeWidth={strokeBase + 2 * invZoom} opacity={0.7} />
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={color} strokeWidth={strokeBase} />
              {interactive && (
                <text
                  x={midX}
                  y={midY - 7 * invZoom}
                  fill={color}
                  fontSize={11 * invZoom}
                  fontWeight={700}
                  textAnchor="middle"
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                >
                  {label}
                  {idx + 1}
                </text>
              )}
              {interactive &&
                (['a', 'b'] as const).map((end) => {
                  const pt = end === 'a' ? a : b;
                  return (
                    <circle
                      key={end}
                      cx={pt.x}
                      cy={pt.y}
                      r={handleR}
                      fill={color}
                      stroke="#ffffff"
                      strokeWidth={2 * invZoom}
                      className="svg-handle"
                      onPointerDown={(e) => beginHandleDrag({ kind, lineIdx: idx as 0 | 1, end }, e)}
                    />
                  );
                })}
            </g>
          );
        })}
      </g>
    );
  };

  return (
    <div
      ref={containerRef}
      className={`viewport-root ${spaceDown ? 'cursor-grab' : ''} ${
        (step === 'place' || isDrawingOcclusion) && !spaceDown ? 'cursor-crosshair' : ''
      }`}
      onWheel={handleWheel}
      onPointerDown={handleStagePointerDown}
      onPointerMove={(e) => {
        if (isDrawingOcclusion) setHoverNorm(clientToNorm(e.clientX, e.clientY));
        else if (hoverNorm) setHoverNorm(null);
      }}
      onDoubleClick={() => {
        if (isDrawingOcclusion) onFinishDrawingOcclusion();
      }}
    >
      <div
        className="viewport-stage"
        style={{
          width: Math.round(stageSize.w * zoom),
          height: Math.round(stageSize.h * zoom),
          transform: `translate(${pan.x}px, ${pan.y}px)`,
        }}
      >
        <div className="stage-media-clip">
          {bgSource.kind === 'image' && (
            <img src={bgSource.url} alt={bgSource.name} className="stage-media" draggable={false} />
          )}
        </div>

        <canvas ref={webglCanvasRef} className="stage-webgl" />
        <canvas ref={occlusionCanvasRef} className="stage-occlusion" />

        <svg
          className="stage-svg"
          width={Math.round(stageSize.w * zoom)}
          height={Math.round(stageSize.h * zoom)}
          viewBox={`0 0 ${stageSize.w} ${stageSize.h}`}
        >
          {/* Horizon Line */}
          {overlay.showHorizon && solvedCamera.horizonLine && (() => {
            const p1 = toStage(solvedCamera.horizonLine[0]);
            const p2 = toStage(solvedCamera.horizonLine[1]);
            return (
              <g pointerEvents="none">
                <line
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke="#0891b2"
                  strokeWidth={1.8 * invZoom}
                  strokeDasharray={`${8 * invZoom} ${5 * invZoom}`}
                  opacity={0.9}
                />
                <text
                  x={12 * invZoom}
                  y={p1.y - 6 * invZoom}
                  fill="#0e7490"
                  fontSize={11 * invZoom}
                  fontWeight={700}
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                >
                  地平线 / 眼平线 (H={solvedCamera.cameraHeight.toFixed(2)}m
                  {Math.abs(solvedCamera.groundSlopeDeg) > 0.1
                    ? ` · 坡度 ${solvedCamera.groundSlopeDeg > 0 ? '+' : ''}${solvedCamera.groundSlopeDeg.toFixed(0)}°`
                    : ''}
                  )
                </text>
              </g>
            );
          })()}

          {/* Vanishing Point Markers */}
          {overlay.showVanishingPoints && calibration.mode !== 'free-horizon' && (
            <g pointerEvents="none">
              {solvedCamera.vpZ && (() => {
                const p = toStage(solvedCamera.vpZ);
                return (
                  <g>
                    <circle cx={p.x} cy={p.y} r={5.5 * invZoom} fill="none" stroke="#2563eb" strokeWidth={2 * invZoom} />
                    <text
                      x={p.x + 8 * invZoom}
                      y={p.y - 6 * invZoom}
                      fill="#1d4ed8"
                      fontSize={11 * invZoom}
                      fontWeight={700}
                      style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                    >
                      VP-Z
                    </text>
                  </g>
                );
              })()}
              {calibration.mode === 'two-point' && solvedCamera.vpX && (() => {
                const p = toStage(solvedCamera.vpX);
                return (
                  <g>
                    <circle cx={p.x} cy={p.y} r={5.5 * invZoom} fill="none" stroke="#e11d48" strokeWidth={2 * invZoom} />
                    <text
                      x={p.x + 8 * invZoom}
                      y={p.y - 6 * invZoom}
                      fill="#be123c"
                      fontSize={11 * invZoom}
                      fontWeight={700}
                      style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                    >
                      VP-X
                    </text>
                  </g>
                );
              })()}
            </g>
          )}

          {/* Perspective Calibration Lines (1-Point / 2-Point / Free-Horizon!) */}
          {showPerspLines && (
            <>
              {calibration.mode === 'free-horizon' ? (() => {
                const a = toStage(calibration.freeHorizonLine.a);
                const b = toStage(calibration.freeHorizonLine.b);
                const interactive = step === 'perspective';
                return (
                  <g opacity={interactive ? 1 : 0.4}>
                    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffffff" strokeWidth={strokeBase + 2.5 * invZoom} opacity={0.8} />
                    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#10b981" strokeWidth={strokeBase + 0.4 * invZoom} />
                    {interactive && (
                      <text
                        x={(a.x + b.x) / 2}
                        y={(a.y + b.y) / 2 - 9 * invZoom}
                        fill="#047857"
                        fontSize={11.5 * invZoom}
                        fontWeight={800}
                        textAnchor="middle"
                        style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3.5 * invZoom }}
                      >
                        拖两端对齐眼平线 / 地平线（山地·竹林·楼梯适用）
                      </text>
                    )}
                    {interactive &&
                      (['a', 'b'] as const).map((end) => {
                        const pt = end === 'a' ? a : b;
                        return (
                          <circle
                            key={end}
                            cx={pt.x}
                            cy={pt.y}
                            r={handleR * 1.15}
                            fill="#10b981"
                            stroke="#ffffff"
                            strokeWidth={2 * invZoom}
                            className="svg-handle"
                            onPointerDown={(e) => beginHandleDrag({ kind: 'freeHorizon', end }, e)}
                          />
                        );
                      })}
                  </g>
                );
              })() : (
                <>
                  {renderLinePair(
                    calibration.zLines,
                    '#2563eb',
                    solvedCamera.vpZ,
                    'zLine',
                    '纵深Z',
                    step === 'perspective'
                  )}
                  {calibration.mode === 'two-point' &&
                    renderLinePair(
                      calibration.xLines,
                      '#e11d48',
                      solvedCamera.vpX,
                      'xLine',
                      '横向X',
                      step === 'perspective'
                    )}
                  {calibration.mode === 'one-point' && calibration.useRollLine && (() => {
                    const a = toStage(calibration.rollLine.a);
                    const b = toStage(calibration.rollLine.b);
                    const interactive = step === 'perspective';
                    return (
                      <g opacity={interactive ? 1 : 0.35}>
                        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffffff" strokeWidth={strokeBase + 2 * invZoom} opacity={0.7} />
                        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#10b981" strokeWidth={strokeBase} />
                        {interactive &&
                          (['a', 'b'] as const).map((end) => {
                            const pt = end === 'a' ? a : b;
                            return (
                              <circle
                                key={end}
                                cx={pt.x}
                                cy={pt.y}
                                r={handleR}
                                fill="#10b981"
                                stroke="#ffffff"
                                strokeWidth={2 * invZoom}
                                className="svg-handle"
                                onPointerDown={(e) => beginHandleDrag({ kind: 'rollLine', end }, e)}
                              />
                            );
                          })}
                      </g>
                    );
                  })()}
                </>
              )}
            </>
          )}

          {/* Scale Calibration Rulers */}
          {showScaleRuler && calibration.scaleMode === 'vertical-ruler' && (() => {
            const base = toStage(calibration.verticalRuler.a);
            const top = toStage(calibration.verticalRuler.b);
            return (
              <g>
                <line x1={base.x} y1={base.y} x2={top.x} y2={top.y} stroke="#ffffff" strokeWidth={strokeBase + 2.5 * invZoom} opacity={0.85} />
                <line x1={base.x} y1={base.y} x2={top.x} y2={top.y} stroke="#f59e0b" strokeWidth={strokeBase + 0.5 * invZoom} />
                <text
                  x={(base.x + top.x) / 2 + 10 * invZoom}
                  y={(base.y + top.y) / 2}
                  fill="#b45309"
                  fontSize={12 * invZoom}
                  fontWeight={700}
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3.5 * invZoom }}
                >
                  高度 {calibration.verticalRealMeters.toFixed(2)} m
                </text>
                <circle
                  cx={base.x}
                  cy={base.y}
                  r={handleR * 1.15}
                  fill="#d97706"
                  stroke="#ffffff"
                  strokeWidth={2 * invZoom}
                  className="svg-handle"
                  onPointerDown={(e) => beginHandleDrag({ kind: 'vRuler', end: 'a' }, e)}
                />
                <text
                  x={base.x + 10 * invZoom}
                  y={base.y + 4 * invZoom}
                  fill="#92400e"
                  fontSize={11 * invZoom}
                  fontWeight={700}
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                >
                  底端(落地)
                </text>
                <circle
                  cx={top.x}
                  cy={top.y}
                  r={handleR * 1.15}
                  fill="#f59e0b"
                  stroke="#ffffff"
                  strokeWidth={2 * invZoom}
                  className="svg-handle"
                  onPointerDown={(e) => beginHandleDrag({ kind: 'vRuler', end: 'b' }, e)}
                />
                <text
                  x={top.x + 10 * invZoom}
                  y={top.y + 4 * invZoom}
                  fill="#92400e"
                  fontSize={11 * invZoom}
                  fontWeight={700}
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                >
                  顶端
                </text>
              </g>
            );
          })()}

          {showScaleRuler && calibration.scaleMode === 'ground-ruler' && (() => {
            const a = toStage(calibration.groundRuler.a);
            const b = toStage(calibration.groundRuler.b);
            return (
              <g>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffffff" strokeWidth={strokeBase + 2.5 * invZoom} opacity={0.85} />
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#f97316" strokeWidth={strokeBase + 0.5 * invZoom} />
                <text
                  x={(a.x + b.x) / 2}
                  y={(a.y + b.y) / 2 - 10 * invZoom}
                  fill="#c2410c"
                  fontSize={12 * invZoom}
                  fontWeight={700}
                  textAnchor="middle"
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3.5 * invZoom }}
                >
                  地面距离 {calibration.groundRealMeters.toFixed(2)} m
                </text>
                {(['a', 'b'] as const).map((end) => {
                  const pt = end === 'a' ? a : b;
                  return (
                    <circle
                      key={end}
                      cx={pt.x}
                      cy={pt.y}
                      r={handleR * 1.15}
                      fill="#f97316"
                      stroke="#ffffff"
                      strokeWidth={2 * invZoom}
                      className="svg-handle"
                      onPointerDown={(e) => beginHandleDrag({ kind: 'gRuler', end }, e)}
                    />
                  );
                })}
              </g>
            );
          })()}

          {/* Foreground Occlusion Polygons Editor (hidden during live playback to prevent stale SVG tint drift!) */}
          {!isPlaying &&
            (isOcclusionEditMode || (occlusion.enabled && occlusion.showOverlayTint)) &&
            occlusion.polygons.map((poly) => {
              if (!poly.enabled && !isOcclusionEditMode) return null;
              const isActive = poly.id === occlusion.activeId;
              const stagePts = poly.points.map(toStage);
              const ptsAttr = stagePts.map((p) => `${p.x},${p.y}`).join(' ');
              const strokeColor = isActive ? '#a855f7' : '#c084fc';
              return (
                <g key={poly.id} opacity={poly.enabled ? 1 : 0.35}>
                  {stagePts.length >= 3 && (
                    <polygon
                      points={ptsAttr}
                      fill={
                        occlusion.showOverlayTint || isOcclusionEditMode
                          ? isActive
                            ? 'rgba(168, 85, 247, 0.22)'
                            : 'rgba(168, 85, 247, 0.12)'
                          : 'none'
                      }
                      stroke={strokeColor}
                      strokeWidth={(isActive ? 2.1 : 1.3) * invZoom}
                      strokeDasharray={isActive ? undefined : `${5 * invZoom} ${4 * invZoom}`}
                      pointerEvents="none"
                    />
                  )}
                  {stagePts.length === 2 && (
                    <line
                      x1={stagePts[0].x}
                      y1={stagePts[0].y}
                      x2={stagePts[1].x}
                      y2={stagePts[1].y}
                      stroke={strokeColor}
                      strokeWidth={2 * invZoom}
                      pointerEvents="none"
                    />
                  )}
                  {isOcclusionEditMode && isDrawingOcclusion && isActive && hoverNorm && stagePts.length >= 1 && (() => {
                    const last = stagePts[stagePts.length - 1];
                    const cur = toStage(hoverNorm);
                    return (
                      <line
                        x1={last.x}
                        y1={last.y}
                        x2={cur.x}
                        y2={cur.y}
                        stroke="#a855f7"
                        strokeWidth={1.6 * invZoom}
                        strokeDasharray={`${4 * invZoom} ${4 * invZoom}`}
                        pointerEvents="none"
                      />
                    );
                  })()}
                  {isOcclusionEditMode &&
                    isActive &&
                    !isDrawingOcclusion &&
                    stagePts.length >= 3 &&
                    stagePts.map((pt, idx) => {
                      const nextPt = stagePts[(idx + 1) % stagePts.length];
                      return (
                        <circle
                          key={`mid-${idx}`}
                          cx={(pt.x + nextPt.x) / 2}
                          cy={(pt.y + nextPt.y) / 2}
                          r={4 * invZoom}
                          fill="#ffffff"
                          stroke="#9333ea"
                          strokeWidth={1.5 * invZoom}
                          opacity={0.78}
                          style={{ cursor: 'copy' }}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            const normA = poly.points[idx];
                            const normB = poly.points[(idx + 1) % poly.points.length];
                            const midNorm = {
                              x: (normA.x + normB.x) / 2,
                              y: (normA.y + normB.y) / 2,
                            };
                            onChangeOcclusion((prev) => ({
                              ...prev,
                              polygons: prev.polygons.map((p) => {
                                if (p.id !== poly.id) return p;
                                const nextPts = [...p.points];
                                nextPts.splice(idx + 1, 0, midNorm);
                                return { ...p, points: nextPts };
                              }),
                            }));
                            beginHandleDrag({ kind: 'occVertex', polyId: poly.id, pointIdx: idx + 1 }, e);
                          }}
                        />
                      );
                    })}
                  {isOcclusionEditMode &&
                    isActive &&
                    stagePts.map((pt, idx) => (
                      <circle
                        key={`v-${idx}`}
                        cx={pt.x}
                        cy={pt.y}
                        r={(idx === 0 && isDrawingOcclusion ? 7.5 : 5.8) * invZoom}
                        fill={idx === 0 && isDrawingOcclusion ? '#10b981' : '#9333ea'}
                        stroke="#ffffff"
                        strokeWidth={2 * invZoom}
                        className="svg-handle"
                        onPointerDown={(e) => {
                          if (e.button === 2) return;
                          if (isDrawingOcclusion && idx === 0 && poly.points.length >= 3) {
                            e.stopPropagation();
                            onFinishDrawingOcclusion();
                            return;
                          }
                          if (!isDrawingOcclusion) {
                            beginHandleDrag({ kind: 'occVertex', polyId: poly.id, pointIdx: idx }, e);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (poly.points.length <= 3) return;
                          onChangeOcclusion((prev) => ({
                            ...prev,
                            polygons: prev.polygons.map((p) =>
                              p.id === poly.id
                                ? { ...p, points: p.points.filter((_, i) => i !== idx) }
                                : p
                            ),
                          }));
                        }}
                      />
                    ))}
                </g>
              );
            })}

          {/* On-Canvas Environment Shadow Split Line */}
          {step === 'composite' &&
            compositeSubTab === 'lighting' &&
            relighting.enabled &&
            relighting.shadowSplitEnabled &&
            !compareOriginal &&
            (() => {
              const pa = toStage(relighting.shadowSplitA);
              const pb = toStage(relighting.shadowSplitB);
              const mx = (pa.x + pb.x) / 2;
              const my = (pa.y + pb.y) / 2;
              const dx = pb.x - pa.x;
              const dy = pb.y - pa.y;
              const len = Math.max(1, Math.hypot(dx, dy));
              const sign = relighting.shadowSplitInvert ? -1 : 1;
              const nx = (dy / len) * sign;
              const ny = (-dx / len) * sign;
              const arrowDist = 28 * invZoom;

              return (
                <g>
                  <line x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} stroke="#0f172a" strokeWidth={3.6 * invZoom} strokeDasharray={`${8 * invZoom} ${5 * invZoom}`} opacity={0.55} pointerEvents="none" />
                  <line x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} stroke="#fde047" strokeWidth={2 * invZoom} strokeDasharray={`${8 * invZoom} ${5 * invZoom}`} pointerEvents="none" />
                  <line x1={mx} y1={my} x2={mx + nx * arrowDist} y2={my + ny * arrowDist} stroke="#facc15" strokeWidth={1.8 * invZoom} pointerEvents="none" />
                  <text
                    x={mx + nx * arrowDist}
                    y={my + ny * arrowDist + 4 * invZoom}
                    fill="#facc15"
                    fontSize={11 * invZoom}
                    fontWeight={800}
                    textAnchor="middle"
                    pointerEvents="none"
                    style={{ paintOrder: 'stroke', stroke: '#0f172a', strokeWidth: 3 * invZoom }}
                  >
                    ☀ 阳光区
                  </text>
                  <text
                    x={mx - nx * arrowDist}
                    y={my - ny * arrowDist + 4 * invZoom}
                    fill="#93c5fd"
                    fontSize={11 * invZoom}
                    fontWeight={800}
                    textAnchor="middle"
                    pointerEvents="none"
                    style={{ paintOrder: 'stroke', stroke: '#0f172a', strokeWidth: 3 * invZoom }}
                  >
                    ☾ 阴影区
                  </text>
                  <circle
                    cx={mx}
                    cy={my}
                    r={6.5 * invZoom}
                    fill="#0f172a"
                    stroke="#fde047"
                    strokeWidth={1.8 * invZoom}
                    style={{ cursor: 'pointer' }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onChangeRelighting((prev) => ({
                        ...prev,
                        shadowSplitInvert: !prev.shadowSplitInvert,
                      }));
                    }}
                  />
                  {(['a', 'b'] as const).map((end) => {
                    const pt = end === 'a' ? pa : pb;
                    return (
                      <circle
                        key={end}
                        cx={pt.x}
                        cy={pt.y}
                        r={7.5 * invZoom}
                        fill="#facc15"
                        stroke="#0f172a"
                        strokeWidth={2 * invZoom}
                        className="svg-handle"
                        onPointerDown={(e) => beginHandleDrag({ kind: 'shadowSplit', end }, e)}
                      />
                    );
                  })}
                </g>
              );
            })()}

          {/* On-Canvas Sun Lens Flare Handle */}
          {step === 'composite' &&
            compositeSubTab === 'lighting' &&
            relighting.enabled &&
            relighting.lensFlareEnabled &&
            !compareOriginal &&
            (() => {
              const fp = toStage(relighting.lensFlarePos);
              return (
                <g>
                  <circle
                    cx={fp.x}
                    cy={fp.y}
                    r={13 * invZoom}
                    fill="rgba(253, 224, 71, 0.16)"
                    stroke="#fef08a"
                    strokeWidth={1.8 * invZoom}
                    strokeDasharray={`${4 * invZoom} ${3 * invZoom}`}
                    className="svg-handle"
                    onPointerDown={(e) => beginHandleDrag({ kind: 'flarePos' }, e)}
                  />
                  <circle cx={fp.x} cy={fp.y} r={4.2 * invZoom} fill="#fef9c3" stroke="#f59e0b" strokeWidth={1.6 * invZoom} pointerEvents="none" />
                  <text
                    x={fp.x}
                    y={fp.y + 22 * invZoom}
                    fill="#fef08a"
                    fontSize={10.5 * invZoom}
                    fontWeight={700}
                    textAnchor="middle"
                    pointerEvents="none"
                    style={{ paintOrder: 'stroke', stroke: '#0f172a', strokeWidth: 3 * invZoom }}
                  >
                    ☀ 拖太阳炫光
                  </text>
                </g>
              );
            })()}

          {/* Shadow-Tip Light Direction Handle (hidden cleanly when off-screen!) */}
          {shadowTipScreen &&
            activeFootScreen &&
            shadowTipScreen.x >= -0.08 &&
            shadowTipScreen.x <= 1.08 &&
            shadowTipScreen.y >= -0.08 &&
            shadowTipScreen.y <= 1.08 &&
            (() => {
              const foot = toStage(activeFootScreen);
              const tip = toStage(shadowTipScreen);
            return (
              <g>
                <line x1={foot.x} y1={foot.y} x2={tip.x} y2={tip.y} stroke="#f59e0b" strokeWidth={1.6 * invZoom} strokeDasharray={`${5 * invZoom} ${4 * invZoom}`} opacity={0.75} pointerEvents="none" />
                <circle
                  cx={tip.x}
                  cy={tip.y}
                  r={8.5 * invZoom}
                  fill="rgba(245, 158, 11, 0.25)"
                  stroke="#f59e0b"
                  strokeWidth={2 * invZoom}
                  className="svg-handle"
                  onPointerDown={(e) => beginHandleDrag({ kind: 'lightTip' }, e)}
                />
                <circle cx={tip.x} cy={tip.y} r={3.2 * invZoom} fill="#fbbf24" pointerEvents="none" />
                <text
                  x={tip.x}
                  y={tip.y + 18 * invZoom}
                  fill="#b45309"
                  fontSize={10.5 * invZoom}
                  fontWeight={700}
                  textAnchor="middle"
                  pointerEvents="none"
                  style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                >
                  拖影子定光向 ({relighting.lightAzimuthDeg}° / 仰{relighting.lightElevationDeg}°)
                </text>
              </g>
            );
          })()}

          {/* Step 5 Final Composition Crop Overlay */}
          {(step === 'crop' || crop.enabled) && (() => {
            const cx = crop.x * stageSize.w;
            const cy = crop.y * stageSize.h;
            const cw = crop.w * stageSize.w;
            const ch = crop.h * stageSize.h;
            const pxW = Math.round(crop.w * bgSource.width);
            const pxH = Math.round(crop.h * bgSource.height);

            if (step !== 'crop') {
              return (
                <rect
                  x={cx}
                  y={cy}
                  width={cw}
                  height={ch}
                  fill="none"
                  stroke="#06b6d4"
                  strokeWidth={1.4 * invZoom}
                  strokeDasharray={`${7 * invZoom} ${5 * invZoom}`}
                  opacity={0.75}
                  pointerEvents="none"
                />
              );
            }

            const corners: { id: 'nw' | 'ne' | 'sw' | 'se'; x: number; y: number; cur: string }[] = [
              { id: 'nw', x: cx, y: cy, cur: 'nwse-resize' },
              { id: 'ne', x: cx + cw, y: cy, cur: 'nesw-resize' },
              { id: 'sw', x: cx, y: cy + ch, cur: 'nesw-resize' },
              { id: 'se', x: cx + cw, y: cy + ch, cur: 'nwse-resize' },
            ];

            return (
              <g>
                <path
                  d={`M 0 0 H ${stageSize.w} V ${stageSize.h} H 0 Z M ${cx} ${cy} V ${cy + ch} H ${cx + cw} V ${cy} Z`}
                  fill="rgba(7, 14, 22, 0.64)"
                  fillRule="evenodd"
                  pointerEvents="none"
                />
                <rect
                  x={cx}
                  y={cy}
                  width={cw}
                  height={ch}
                  fill="rgba(255,255,255,0.001)"
                  stroke="#ffffff"
                  strokeWidth={2.2 * invZoom}
                  style={{ cursor: 'move' }}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || spaceDown) return;
                    e.stopPropagation();
                    const norm = clientToNorm(e.clientX, e.clientY);
                    beginHandleDrag(
                      { kind: 'cropMove', offsetX: norm.x - crop.x, offsetY: norm.y - crop.y },
                      e
                    );
                  }}
                />
                {crop.showThirdsGrid && (
                  <g pointerEvents="none" opacity={0.55}>
                    <line x1={cx + cw / 3} y1={cy} x2={cx + cw / 3} y2={cy + ch} stroke="#ffffff" strokeWidth={1 * invZoom} />
                    <line x1={cx + (cw * 2) / 3} y1={cy} x2={cx + (cw * 2) / 3} y2={cy + ch} stroke="#ffffff" strokeWidth={1 * invZoom} />
                    <line x1={cx} y1={cy + ch / 3} x2={cx + cw} y2={cy + ch / 3} stroke="#ffffff" strokeWidth={1 * invZoom} />
                    <line x1={cx} y1={cy + (ch * 2) / 3} x2={cx + cw} y2={cy + (ch * 2) / 3} stroke="#ffffff" strokeWidth={1 * invZoom} />
                  </g>
                )}
                <text
                  x={cx + 8 * invZoom}
                  y={Math.max(14 * invZoom, cy - 8 * invZoom)}
                  fill="#38bdf8"
                  fontSize={12 * invZoom}
                  fontWeight={700}
                  pointerEvents="none"
                  style={{ paintOrder: 'stroke', stroke: '#0f172a', strokeWidth: 3.5 * invZoom }}
                >
                  最终构图 {pxW} × {pxH} ({crop.aspectPreset})
                </text>
                {corners.map((c) => (
                  <rect
                    key={c.id}
                    x={c.x - 6.5 * invZoom}
                    y={c.y - 6.5 * invZoom}
                    width={13 * invZoom}
                    height={13 * invZoom}
                    rx={2.5 * invZoom}
                    fill="#06b6d4"
                    stroke="#ffffff"
                    strokeWidth={2 * invZoom}
                    style={{ cursor: c.cur }}
                    onPointerDown={(e) =>
                      beginHandleDrag({ kind: 'cropResize', corner: c.id, startCrop: { ...crop } }, e)
                    }
                  />
                ))}
              </g>
            );
          })()}

          {/* Multi-Actor Ground Anchor Rings (Step 3 Place) */}
          {step === 'place' &&
            (() => {
              const ringCamPos = getCameraPosition(solvedCamera);
              return actors.map((act) => {
                if (!act.visible) return null;
                const ch = act.transform;
                const gy = getGroundElevationAt(ch.x, ch.z, solvedCamera);
                const s = worldToScreen([ch.x, gy + ch.y, ch.z], bgSource.width, bgSource.height, solvedCamera);
                if (!s || s.x < -0.08 || s.x > 1.08 || s.y < -0.08 || s.y > 1.08) return null;
                const p = toStage(s);
                const isAct = act.id === activeActorId;
                const dist = Math.hypot(ch.x - ringCamPos[0], ch.z - ringCamPos[2]);
                return (
                  <g key={act.id} pointerEvents="none" opacity={isAct ? 1 : 0.6}>
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={(isAct ? 7.5 : 5.5) * invZoom}
                      fill={isAct ? 'rgba(6, 182, 212, 0.28)' : 'rgba(148, 163, 184, 0.2)'}
                      stroke={isAct ? '#0891b2' : '#64748b'}
                      strokeWidth={2 * invZoom}
                    />
                    <text
                      x={p.x}
                      y={p.y + 18 * invZoom}
                      fill={isAct ? '#0e7490' : '#475569'}
                      fontSize={11 * invZoom}
                      fontWeight={700}
                      textAnchor="middle"
                      style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 * invZoom }}
                    >
                      {actors.length > 1 ? `[${act.name}] ` : ''}
                      距镜头 {dist.toFixed(2)}m · 身高 {ch.heightMeters.toFixed(2)}m
                    </text>
                  </g>
                );
              });
            })()}
        </svg>
      </div>

      {/* Off-Screen Actor Indicator & Quick Place-In-View Action */}
      {activeActorOffscreenDir && activeActor && (
        <div className="viewport-track-banner" onPointerDown={(e) => e.stopPropagation()}>
          <span className="track-pill track-pill-out">
            「{activeActor.name}」当前位于{activeActorOffscreenDir}（已随 3D 运镜自然出画）
          </span>
          {onPlaceActorInCurrentView && (
            <button className="track-pill-btn" onClick={onPlaceActorInCurrentView}>
              移到当前画面地面
            </button>
          )}
        </div>
      )}

      {/* Top Floating Pro VFX Check-View Bar */}
      {(step === 'composite' || step === 'crop' || checkViewMode !== 'final') && (
        <div className="viewport-checkbar" onPointerDown={(e) => e.stopPropagation()}>
          <span className="checkbar-label">专业检查层:</span>
          <button
            className={`checkbar-btn ${checkViewMode === 'final' ? 'active' : ''}`}
            onClick={() => onChangeCheckViewMode('final')}
          >
            成片
          </button>
          <button
            className={`checkbar-btn ${checkViewMode === 'luma' ? 'active' : ''}`}
            onClick={() => onChangeCheckViewMode(checkViewMode === 'luma' ? 'final' : 'luma')}
            title="黑白素描检查：一眼看出黑位是否发灰、对比度是否咬合实拍（不影响导出）"
          >
            黑白素描
          </button>
          <button
            className={`checkbar-btn ${checkViewMode === 'saturation' ? 'active' : ''}`}
            onClick={() =>
              onChangeCheckViewMode(checkViewMode === 'saturation' ? 'final' : 'saturation')
            }
            title="饱和度热力图：一眼看出色彩浓度是否脱离实拍（不影响导出）"
          >
            饱和度图
          </button>
          <span className="checkbar-sep" />
          <button
            className={`checkbar-btn ${compareOriginal ? 'active-warn' : ''}`}
            onPointerDown={() => onSetCompareOriginal(true)}
            onPointerUp={() => onSetCompareOriginal(false)}
            onPointerLeave={() => onSetCompareOriginal(false)}
            title="按住（或按住键盘 V 键）瞬间对比原图"
          >
            按住对比 (V)
          </button>
        </div>
      )}

      {/* 4x Pixel Magnifier Loupe */}
      {loupePoint && (
        <div
          className="loupe-wrapper"
          style={{
            left: Math.min(window.innerWidth - 175, Math.max(16, loupePoint.clientX + 26)),
            top: Math.max(16, loupePoint.clientY - 168),
          }}
        >
          <canvas ref={loupeCanvasRef} width={148} height={148} className="loupe-canvas" />
          <div className="loupe-badge">4× 精准对齐</div>
        </div>
      )}

      {/* Bottom HUD */}
      <div className="viewport-hud">
        <span>缩放 {Math.round(zoom * 100)}%</span>
        <span>·</span>
        <span>
          预览 {previewSize.w}×{previewSize.h}
          {useFastPreviewNow ? ' (流畅模式)' : ''}
        </span>
        {bgSource.proxyUrl && (
          <>
            <span>·</span>
            <span style={{ color: '#34d399', fontWeight: 700 }}>代理加速中</span>
          </>
        )}
        <span>·</span>
        <span>滚轮缩放 / 空格平移</span>
        {step === 'place' && (
          <>
            <span>·</span>
            <span className="hud-accent">
              点击任意立牌切换选中，拖拽地面/坡面移动位置
            </span>
          </>
        )}
        {isOcclusionEditMode && isDrawingOcclusion && (
          <>
            <span>·</span>
            <span className="hud-accent">左键沿前景边缘逐点勾勒，点绿点 / 双击 / Enter 闭合</span>
          </>
        )}
        {step === 'composite' && compositeSubTab === 'lighting' && !compareOriginal && (
          <>
            <span>·</span>
            <span className="hud-accent">拖地上黄点甩影子定光向 · 调色滑块支持双击复位</span>
          </>
        )}
        {step === 'crop' && (
          <>
            <span>·</span>
            <span className="hud-accent">拖动框内平移构图 / 拖四角缩放画幅</span>
          </>
        )}
        {compareOriginal && (
          <>
            <span>·</span>
            <span style={{ color: '#fbbf24', fontWeight: 700 }}>正在预览关闭溶图原图 (松开恢复)</span>
          </>
        )}
      </div>
    </div>
  );
});
