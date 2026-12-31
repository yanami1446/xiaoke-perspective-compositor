import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Film,
  FolderOpen,
  Layers,
  Loader2,
  X,
  Zap,
} from 'lucide-react';
import {
  evaluateActorsAtTime,
  evaluateLightingAtTime,
} from '../math/keyframes';
import { isLayerAdjustmentsActive } from '../math/layerAdjustments';
import { createDefaultWorldAlign, evaluateSceneCameraAtTime } from '../math/sceneCamera';
import {
  BG_TRACK_ID,
  computeClipEffectiveOpacity,
  computeClipMediaTime,
  findActiveClipAtTime,
  getTrackClips,
} from '../math/timelineClips';
import type {
  ActorItem,
  CalibrationState,
  CropSettings,
  DepthMapState,
  LayerColorAdjustments,
  MediaSourceInfo,
  OcclusionState,
  OverlayOptions,
  ProjectFileV1,
  RelightingSettings,
  SceneSolveState,
  TimelineState,
  WorldAlignSettings,
} from '../types';
import type { ViewportHandle } from './ViewportCanvas';

interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  viewportRef: React.RefObject<ViewportHandle | null>;
  bgSource: MediaSourceInfo;
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  actors: ActorItem[];
  actorElements: Record<string, HTMLImageElement | HTMLVideoElement | null>;
  activeActorId: string;
  calibration: CalibrationState;
  relighting: RelightingSettings;
  bgLayerAdjustments: LayerColorAdjustments;
  occlusion: OcclusionState;
  crop: CropSettings;
  depthMap: DepthMapState;
  overlay: OverlayOptions;
  timeline: TimelineState;
  sceneSolve?: SceneSolveState | null;
  worldAlign?: WorldAlignSettings;
}

interface Capabilities {
  ffmpeg: boolean;
  ffmpegVersion: string | null;
  nvenc: boolean;
  hevcNvenc: boolean;
  exportsDir: string;
}

type ExportTab = 'video' | 'pr';
type VideoFormatId =
  | 'mp4-h264'
  | 'mp4-h265'
  | 'mov-prores422'
  | 'mov-prores4444'
  | 'webm-vp9'
  | 'png-seq';

async function uploadMediaBlob(blob: Blob, name: string, role: string): Promise<string> {
  const resp = await fetch(
    `/api/export/upload-asset?name=${encodeURIComponent(name)}&role=${encodeURIComponent(role)}`,
    { method: 'POST', body: blob }
  );
  if (!resp.ok) throw new Error(`上传素材失败 (${resp.status})`);
  const data = await resp.json();
  return data.filePath as string;
}

async function startSequentialDecoder(
  filePath: string,
  fps: number,
  withAlpha: boolean,
  maxDim: number,
  clipOpts?: { startSec?: number; speed?: number; loop?: boolean }
): Promise<string> {
  const resp = await fetch('/api/decode/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filePath,
      fps,
      withAlpha,
      maxDim,
      startSec: clipOpts?.startSec ?? 0,
      speed: clipOpts?.speed ?? 1,
      loop: clipOpts?.loop ?? true,
    }),
  });
  const data = await resp.json();
  if (!resp.ok || !data.decoderId) throw new Error(data.error || '启动视频解码器失败');
  return data.decoderId as string;
}

async function fetchNextDecodedBitmap(decoderId: string): Promise<ImageBitmap | null> {
  const resp = await fetch(`/api/decode/frame?id=${encodeURIComponent(decoderId)}`);
  if (resp.status === 204 || !resp.ok) return null;
  const blob = await resp.blob();
  return await createImageBitmap(blob);
}

async function stopSequentialDecoder(decoderId: string | null): Promise<void> {
  if (!decoderId) return;
  await fetch('/api/decode/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decoderId }),
  }).catch(() => {});
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '即将完成';
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `约 ${m} 分 ${s} 秒`;
}

export function ExportModal({
  open,
  onClose,
  viewportRef,
  bgSource,
  bgElement,
  actors,
  actorElements,
  activeActorId,
  calibration,
  relighting,
  bgLayerAdjustments,
  occlusion,
  crop,
  depthMap,
  overlay,
  timeline,
  sceneSolve = null,
  worldAlign = createDefaultWorldAlign(),
}: ExportModalProps) {
  const [tab, setTab] = useState<ExportTab>('video');
  const [caps, setCaps] = useState<Capabilities | null>(null);

  const [projectName, setProjectName] = useState('南小科实景合成');
  const [format, setFormat] = useState<VideoFormatId>('mp4-h264');
  const [transparentOnly, setTransparentOnly] = useState(false);
  const [resScale, setResScale] = useState<'native' | '1080p' | '720p'>('native');
  const [audioChoice, setAudioChoice] = useState<'none' | 'bg' | 'char'>('none');
  const [prFgFormat, setPrFgFormat] = useState<'mov-prores4444' | 'webm-vp9'>('mov-prores4444');

  const [rendering, setRendering] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [resultInfo, setResultInfo] = useState<{
    outPath: string;
    folderToOpen: string;
    downloadUrl: string | null;
    summary: string;
  } | null>(null);

  const cancelFlagRef = useRef(false);

  const firstVideoActor = actors.find((a) => a.visible && a.source?.kind === 'video') ?? null;

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    fetch('/api/capabilities')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setCaps(d))
      .catch(() => setCaps(null));

    if (firstVideoActor) setAudioChoice('char');
    else if (bgSource.kind === 'video') setAudioChoice('bg');
    else setAudioChoice('none');
  }, [open, bgSource.kind, firstVideoActor?.id]);

  if (!open) return null;

  const computeTargetSize = () => {
    let w = crop.enabled ? Math.round(bgSource.width * crop.w) : bgSource.width;
    let h = crop.enabled ? Math.round(bgSource.height * crop.h) : bgSource.height;
    if (resScale === '1080p' && Math.max(w, h) > 1920) {
      const s = 1920 / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    } else if (resScale === '720p' && Math.max(w, h) > 1280) {
      const s = 1280 / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    w = Math.max(64, w - (w % 2));
    h = Math.max(64, h - (h % 2));
    return { w, h };
  };

  const { w: outW, h: outH } = computeTargetSize();
  const totalFrames = Math.max(1, Math.round(timeline.durationSec * timeline.fps));

  const runDeterministicRender = async (opts: {
    targetFormat: VideoFormatId;
    isTransparent: boolean;
    uploadedBgPath: string | null;
    uploadedActorPaths: Map<string, string>;
    audioAssetPath: string | null;
    customFileName?: string;
    progressPrefix?: string;
  }) => {
    const vp = viewportRef.current;
    if (!vp) throw new Error('视口未就绪');

    const needsAlphaPipe =
      opts.isTransparent ||
      opts.targetFormat === 'mov-prores4444' ||
      opts.targetFormat === 'webm-vp9' ||
      opts.targetFormat === 'png-seq';
    const inputCodec = needsAlphaPipe ? 'png' : 'mjpeg';

    const startResp = await fetch('/api/export/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: opts.targetFormat,
        inputCodec,
        width: outW,
        height: outH,
        fps: timeline.fps,
        projectName,
        audioAssetPath: opts.audioAssetPath,
        customFileName: opts.customFileName,
      }),
    });
    const startData = await startResp.json();
    if (!startResp.ok) throw new Error(startData.error || '无法启动导出任务');
    const sessionId = startData.sessionId as string;

    let bgDecoderId: string | null = null;
    let activeBgClipKey: string | null = null;
    let lastBgBitmap: ImageBitmap | null = null;
    const actorDecoderIds = new Map<string, string>();
    const activeActorClipKeys = new Map<string, string>();
    const lastActorBitmaps = new Map<string, ImageBitmap>();

    if (bgElement instanceof HTMLVideoElement) bgElement.pause();
    for (const el of Object.values(actorElements)) {
      if (el instanceof HTMLVideoElement) el.pause();
    }

    const hasClips = Boolean(timeline.clips && timeline.clips.length > 0);
    const hasUnifiedSolve = Boolean(sceneSolve && sceneSolve.enabled && sceneSolve.keyframes.length >= 2);

    const ensureBgDecoderForClip = async (
      clip: ReturnType<typeof findActiveClipAtTime>,
      timelineT: number
    ): Promise<ImageBitmap | null> => {
      if (bgSource.kind !== 'video' || !opts.uploadedBgPath) return null;
      if (hasClips && !clip) return null;

      const startSec = clip ? clip.sourceIn : 0;
      const speed = clip ? clip.speed : 1;
      const loop = clip ? clip.loop : true;
      const clipKey = clip ? `${clip.id}:${startSec}:${speed}:${loop}` : 'default';

      if (activeBgClipKey !== clipKey || !bgDecoderId) {
        await stopSequentialDecoder(bgDecoderId);
        bgDecoderId = null;
        if (lastBgBitmap) {
          lastBgBitmap.close();
          lastBgBitmap = null;
        }
        const mediaAtEntry = clip
          ? computeClipMediaTime(clip, timelineT, bgSource.durationSec)
          : 0;
        setProgressText('正在定位背景视频片段解码器...');
        bgDecoderId = await startSequentialDecoder(
          opts.uploadedBgPath,
          timeline.fps,
          false,
          Math.max(outW, outH),
          { startSec: mediaAtEntry, speed, loop }
        );
        activeBgClipKey = clipKey;
      }

      const bmp = await fetchNextDecodedBitmap(bgDecoderId);
      if (bmp) {
        if (lastBgBitmap) lastBgBitmap.close();
        lastBgBitmap = bmp;
        return bmp;
      }
      // If loop=true and decoder hit EOF (e.g. non-zero startSec reached video tail), wrap seamlessly to 0!
      if (loop && bgDecoderId) {
        await stopSequentialDecoder(bgDecoderId);
        bgDecoderId = await startSequentialDecoder(
          opts.uploadedBgPath,
          timeline.fps,
          false,
          Math.max(outW, outH),
          { startSec: 0, speed, loop: true }
        );
        const wrappedBmp = await fetchNextDecodedBitmap(bgDecoderId);
        if (wrappedBmp) {
          if (lastBgBitmap) lastBgBitmap.close();
          lastBgBitmap = wrappedBmp;
          return wrappedBmp;
        }
      }
      return lastBgBitmap;
    };

    const ensureActorDecoderForClip = async (
      actId: string,
      filePath: string,
      clip: ReturnType<typeof findActiveClipAtTime>,
      timelineT: number
    ): Promise<ImageBitmap | null> => {
      const act = actors.find((a) => a.id === actId);
      if (!act?.source) return null;
      if (hasClips && !clip) return null;

      const startSec = clip ? clip.sourceIn : 0;
      const speed = clip ? clip.speed : 1;
      const loop = clip ? clip.loop : true;
      const clipKey = clip ? `${clip.id}:${startSec}:${speed}:${loop}` : 'default';
      let decId = actorDecoderIds.get(actId) ?? null;

      if (activeActorClipKeys.get(actId) !== clipKey || !decId) {
        await stopSequentialDecoder(decId);
        actorDecoderIds.delete(actId);
        const prevBmp = lastActorBitmaps.get(actId);
        if (prevBmp) {
          prevBmp.close();
          lastActorBitmaps.delete(actId);
        }
        const mediaAtEntry = clip
          ? computeClipMediaTime(clip, timelineT, act.source.durationSec)
          : 0;
        decId = await startSequentialDecoder(
          filePath,
          timeline.fps,
          true,
          Math.min(2048, Math.max(act.source.width, act.source.height)),
          { startSec: mediaAtEntry, speed, loop }
        );
        actorDecoderIds.set(actId, decId);
        activeActorClipKeys.set(actId, clipKey);
      }

      const bmp = await fetchNextDecodedBitmap(decId);
      if (bmp) {
        const prevBmp = lastActorBitmaps.get(actId);
        if (prevBmp) prevBmp.close();
        lastActorBitmaps.set(actId, bmp);
        return bmp;
      }
      if (loop) {
        await stopSequentialDecoder(decId);
        const wrappedId = await startSequentialDecoder(
          filePath,
          timeline.fps,
          true,
          Math.min(2048, Math.max(act.source.width, act.source.height)),
          { startSec: 0, speed, loop: true }
        );
        actorDecoderIds.set(actId, wrappedId);
        const wrappedBmp = await fetchNextDecodedBitmap(wrappedId);
        if (wrappedBmp) {
          const prevBmp = lastActorBitmaps.get(actId);
          if (prevBmp) prevBmp.close();
          lastActorBitmaps.set(actId, wrappedBmp);
          return wrappedBmp;
        }
      }
      return lastActorBitmaps.get(actId) ?? null;
    };

    const offCanvas = document.createElement('canvas');
    offCanvas.width = outW;
    offCanvas.height = outH;
    const tStart = performance.now();

    try {
      for (let i = 0; i < totalFrames; i++) {
        if (cancelFlagRef.current) {
          await fetch('/api/export/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          });
          throw new Error('已取消渲染');
        }

        const t = i / timeline.fps;
        const bgClip = hasClips
          ? findActiveClipAtTime(timeline.clips, BG_TRACK_ID, t, timeline.durationSec)
          : null;
        const bgClipOpacity = hasClips
          ? bgClip
            ? computeClipEffectiveOpacity(bgClip, t)
            : 0
          : 1;
        const bgMediaT = bgClip
          ? computeClipMediaTime(bgClip, t, bgSource.durationSec)
          : t;

        const [bgBmp, ...actorBmps] = await Promise.all([
          ensureBgDecoderForClip(bgClip, t),
          ...Array.from(opts.uploadedActorPaths.entries()).map(async ([id, filePath]) => {
            const aClip = hasClips
              ? findActiveClipAtTime(timeline.clips, id, t, timeline.durationSec)
              : null;
            return {
              id,
              bmp: await ensureActorDecoderForClip(id, filePath, aClip, t),
            };
          }),
        ]);

        const bmpMap = new Map<string, ImageBitmap>();
        for (const item of actorBmps) {
          if (item.bmp) bmpMap.set(item.id, item.bmp);
        }

        const camEval = evaluateSceneCameraAtTime({
          time: hasUnifiedSolve ? bgMediaT : t,
          timelineTime: t,
          sceneSolve,
          worldAlign,
          cameraKeyframes: timeline.cameraKeyframes,
          fallbackCalibration: calibration,
          fallbackOcclusion: occlusion.polygons,
          width: bgSource.width,
          height: bgSource.height,
          easing: timeline.easing,
          fallbackCrop: crop,
        });
        const baseActors = evaluateActorsAtTime(
          t,
          timeline.characterKeyframes,
          actors,
          timeline.easing
        );
        const evalActors = hasClips
          ? baseActors.map((act) => {
              const aClip = findActiveClipAtTime(timeline.clips, act.id, t, timeline.durationSec);
              if (!aClip) return { ...act, visible: false };
              const clipOp = computeClipEffectiveOpacity(aClip, t);
              if (clipOp >= 0.999) return act;
              return {
                ...act,
                visible: act.visible && clipOp > 0.001,
                transform: { ...act.transform, opacity: act.transform.opacity * clipOp },
              };
            })
          : baseActors;

        const evalRel = evaluateLightingAtTime(
          t,
          timeline.lightingKeyframes,
          timeline.characterKeyframes,
          relighting,
          timeline.easing
        );

        vp.renderFrameToCanvas({
          outCanvas: offCanvas,
          width: outW,
          height: outH,
          solvedCamera: camEval.solvedCamera,
          actors: evalActors,
          activeActorId,
          relighting: evalRel,
          bgLayerAdjustments,
          occlusionPolygons: camEval.occlusionPolygons,
          occlusionEnabled: occlusion.enabled,
          crop,
          transparentOnly: opts.isTransparent,
          timeSec: t,
          bgClipOpacity,
          overrideBgBitmap: bgBmp,
          overrideActorBitmaps: bmpMap.size > 0 ? bmpMap : undefined,
        });

        const blob = await new Promise<Blob | null>((resolve) =>
          offCanvas.toBlob(
            (b) => resolve(b),
            needsAlphaPipe ? 'image/png' : 'image/jpeg',
            needsAlphaPipe ? undefined : 0.97
          )
        );
        if (!blob) throw new Error(`第 ${i + 1} 帧画布编码失败`);

        const frameResp = await fetch(`/api/export/frame?id=${encodeURIComponent(sessionId)}`, {
          method: 'POST',
          body: blob,
        });
        if (!frameResp.ok) {
          const err = await frameResp.json().catch(() => ({}));
          throw new Error(err.error || `第 ${i + 1} 帧写入失败`);
        }

        if (i % 2 === 0 || i === totalFrames - 1) {
          const elapsedSec = Math.max(0.05, (performance.now() - tStart) / 1000);
          const speedFps = (i + 1) / elapsedSec;
          const etaSec = (totalFrames - (i + 1)) / Math.max(0.1, speedFps);
          const pct = Math.round(((i + 1) / totalFrames) * 100);
          setProgressPct(pct);
          setProgressText(
            `${opts.progressPrefix || '高速逐帧渲染'}：${i + 1} / ${totalFrames} 帧 · ${speedFps.toFixed(
              1
            )} fps · 剩余 ${formatEta(etaSec)}`
          );
        }
      }

      setProgressText('正在封装最终视频与音轨...');
      const finResp = await fetch('/api/export/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      const finData = await finResp.json();
      if (!finResp.ok) throw new Error(finData.error || finData.details || '封装视频失败');

      return finData as { outPath: string; downloadUrl: string | null; frameCount: number };
    } finally {
      if (lastBgBitmap) {
        lastBgBitmap.close();
        lastBgBitmap = null;
      }
      for (const b of lastActorBitmaps.values()) b.close();
      lastActorBitmaps.clear();
      await Promise.all([
        stopSequentialDecoder(bgDecoderId),
        ...Array.from(actorDecoderIds.values()).map((id) => stopSequentialDecoder(id)),
      ]);
      vp.restoreAfterExport();
    }
  };

  const uploadSourcesForExport = async (needBgAlways: boolean) => {
    let uploadedBgPath: string | null = null;
    const uploadedActorPaths = new Map<string, string>();

    if (needBgAlways || bgSource.kind === 'video') {
      setProgressText('正在上传实拍背景素材至本地渲染服务...');
      const blob = bgSource.file ?? (await (await fetch(bgSource.url)).blob());
      const bgName = bgSource.name.includes('.')
        ? bgSource.name
        : `${bgSource.name}.${bgSource.kind === 'video' ? 'mp4' : 'png'}`;
      uploadedBgPath = await uploadMediaBlob(blob, bgName, 'src_bg');
    }

    for (const act of actors) {
      if (act.visible && act.source?.kind === 'video') {
        setProgressText(`正在上传角色「${act.name}」透明视频至解码器...`);
        const blob = act.source.file ?? (await (await fetch(act.source.url)).blob());
        const fp = await uploadMediaBlob(blob, act.source.name, `src_char_${act.id}`);
        uploadedActorPaths.set(act.id, fp);
      }
    }

    return { uploadedBgPath, uploadedActorPaths };
  };

  const handleStartVideoExport = async () => {
    setRendering(true);
    setErrorMsg(null);
    setResultInfo(null);
    setProgressPct(0);
    cancelFlagRef.current = false;

    try {
      const { uploadedBgPath, uploadedActorPaths } = await uploadSourcesForExport(false);
      const firstCharAudioPath = firstVideoActor
        ? uploadedActorPaths.get(firstVideoActor.id) ?? null
        : null;
      const audioPath =
        format === 'png-seq'
          ? null
          : audioChoice === 'bg'
          ? uploadedBgPath
          : audioChoice === 'char'
          ? firstCharAudioPath
          : null;

      const fin = await runDeterministicRender({
        targetFormat: format,
        isTransparent: transparentOnly,
        uploadedBgPath,
        uploadedActorPaths,
        audioAssetPath: audioPath,
      });

      const folder =
        format === 'png-seq' ? fin.outPath : fin.outPath.replace(/[\\/][^\\/]+$/, '');
      setResultInfo({
        outPath: fin.outPath,
        folderToOpen: folder,
        downloadUrl: fin.downloadUrl,
        summary: `导出完成！共渲染 ${fin.frameCount} 帧 (${outW}×${outH} @ ${timeline.fps}fps)`,
      });
    } catch (e: unknown) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setRendering(false);
    }
  };

  const handleStartPrExport = async () => {
    setRendering(true);
    setErrorMsg(null);
    setResultInfo(null);
    setProgressPct(0);
    cancelFlagRef.current = false;

    try {
      const { uploadedBgPath, uploadedActorPaths } = await uploadSourcesForExport(true);
      const firstCharAudioPath = firstVideoActor
        ? uploadedActorPaths.get(firstVideoActor.id) ?? null
        : null;
      const audioPath = audioChoice === 'char' ? firstCharAudioPath : null;

      const fgFin = await runDeterministicRender({
        targetFormat: prFgFormat,
        isTransparent: true,
        uploadedBgPath,
        uploadedActorPaths,
        audioAssetPath: audioPath,
        customFileName: `pr_v2_fg_${Date.now()}`,
        progressPrefix: '渲染 PR 透明角色层 (V2)',
      });

      setProgressText('正在生成 Premiere Pro 序列 XML 与工程包...');
      const markers = [
        ...timeline.cameraKeyframes.map((kf, idx) => ({
          name: `背景透视 KF#${idx + 1}`,
          comment: `焦距 ${kf.calibration.focalLength35mm.toFixed(0)}mm · 模式 ${kf.calibration.mode}`,
          frame: Math.round(kf.time * timeline.fps),
        })),
        ...timeline.characterKeyframes.map((kf, idx) => ({
          name: `人物走位 KF#${idx + 1}`,
          comment: `3D(${kf.character.x.toFixed(2)}, ${kf.character.y.toFixed(2)}, ${kf.character.z.toFixed(2)})`,
          frame: Math.round(kf.time * timeline.fps),
        })),
        ...timeline.lightingKeyframes.map((kf, idx) => ({
          name: `光影调色 KF#${idx + 1}`,
          comment: `曝光 ${kf.patch.exposure.toFixed(2)} · 光向 ${kf.patch.lightAzimuthDeg}°`,
          frame: Math.round(kf.time * timeline.fps),
        })),
      ];

      const primary = actors[0];
      const projectBackup: ProjectFileV1 = {
        version: 7,
        savedAt: new Date().toISOString(),
        imageSize: { width: bgSource.width, height: bgSource.height },
        calibration,
        character: primary.transform,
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

      const prResp = await fetch('/api/export/pr-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName,
          width: outW,
          height: outH,
          fps: timeline.fps,
          totalFrames,
          bgAssetPath: uploadedBgPath,
          bgAssetName: bgSource.name,
          fgVideoPath: fgFin.outPath,
          cropRect: crop.enabled ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : null,
          hasAudio: audioChoice !== 'none',
          audioSource: audioChoice === 'bg' ? 'bg' : audioChoice === 'char' ? 'fg' : 'none',
          markers,
          bgClipSegments: getTrackClips(timeline.clips, BG_TRACK_ID)
            .filter((c) => c.enabled)
            .map((c) => ({
              name: c.name,
              start: c.start,
              end: c.end,
              sourceIn: c.sourceIn,
              speed: c.speed,
            })),
          projectBackupJson: projectBackup,
        }),
      });
      const prData = await prResp.json();
      if (!prResp.ok) throw new Error(prData.error || '生成 PR 工程包失败');

      setResultInfo({
        outPath: prData.xmlPath,
        folderToOpen: prData.pkgDir,
        downloadUrl: prData.xmlDownloadUrl,
        summary: `Premiere Pro 工程包已就绪！包含 V1 原始实拍 + V2 透明角色溶图层 + 关键帧标记点 XML。`,
      });
    } catch (e: unknown) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setRendering(false);
    }
  };

  const openFolder = (folderPath: string) => {
    fetch('/api/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath }),
    }).catch(() => {});
  };

  const totalMarkerCount =
    timeline.cameraKeyframes.length +
    timeline.characterKeyframes.length +
    timeline.lightingKeyframes.length;

  return (
    <div className="modal-backdrop" onClick={() => !rendering && onClose()}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="card-title-left" style={{ fontSize: 15, fontWeight: 700 }}>
            <Film size={16} />
            多格式视频渲染 &amp; Premiere Pro 工程导出
          </div>
          {!rendering && (
            <button className="btn btn-sm" onClick={onClose}>
              <X size={14} />
            </button>
          )}
        </div>

        {caps?.nvenc && (
          <div
            className="file-meta"
            style={{
              background: '#ecfdf5',
              borderColor: '#a7f3d0',
              color: '#065f46',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Zap size={13} />
            已启用 <strong>NVIDIA NVENC 硬件编码</strong> + <strong>多角色并行顺序流解码</strong>
          </div>
        )}

        {!caps?.ffmpeg && (
          <div className="warn-banner">
            未检测到本地 Node + FFmpeg 导出服务（请关闭旧黑框后重新双击启动脚本）。
          </div>
        )}

        <div className="seg-group">
          <button
            className={`seg-btn ${tab === 'video' ? 'active' : ''}`}
            disabled={rendering}
            onClick={() => setTab('video')}
          >
            <Film size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            多格式视频渲染
          </button>
          <button
            className={`seg-btn ${tab === 'pr' ? 'active' : ''}`}
            disabled={rendering}
            onClick={() => setTab('pr')}
          >
            <Layers size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            一键导出 PR 工程包 (.xml)
          </button>
        </div>

        <div className="modal-body">
          <div className="field-row">
            <div className="field-label">
              <span>工程 / 输出文件名前缀</span>
              <span className="field-value">
                {outW}×{outH} · {timeline.fps}fps · {timeline.durationSec.toFixed(1)}s ({totalFrames}帧)
              </span>
            </div>
            <input
              type="text"
              className="text-input"
              value={projectName}
              disabled={rendering}
              onChange={(e) => setProjectName(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field-row">
              <div className="field-label">
                <span>输出分辨率</span>
              </div>
              <select
                className="modal-select"
                value={resScale}
                disabled={rendering}
                onChange={(e) => setResScale(e.target.value as 'native' | '1080p' | '720p')}
              >
                <option value="native">原始分辨率 ({bgSource.width}×{bgSource.height})</option>
                <option value="1080p">最高 1080p (1920长边)</option>
                <option value="720p">快速预览 720p (1280长边)</option>
              </select>
            </div>

            <div className="field-row">
              <div className="field-label">
                <span>音轨来源</span>
              </div>
              <select
                className="modal-select"
                value={audioChoice}
                disabled={rendering}
                onChange={(e) => setAudioChoice(e.target.value as 'none' | 'bg' | 'char')}
              >
                <option value="none">无音频 (纯画面)</option>
                {bgSource.kind === 'video' && <option value="bg">保留实拍背景视频音频</option>}
                {firstVideoActor && (
                  <option value="char">保留角色「{firstVideoActor.name}」配音</option>
                )}
              </select>
            </div>
          </div>

          {tab === 'video' ? (
            <>
              <div className="field-row">
                <div className="field-label">
                  <span>封装与编码格式</span>
                </div>
                <select
                  className="modal-select"
                  value={format}
                  disabled={rendering}
                  onChange={(e) => {
                    const next = e.target.value as VideoFormatId;
                    setFormat(next);
                    if (next === 'mov-prores4444') setTransparentOnly(true);
                    else if (next === 'mp4-h264' || next === 'mp4-h265' || next === 'mov-prores422')
                      setTransparentOnly(false);
                  }}
                >
                  <option value="mp4-h264">MP4 (H.264 / NVENC 硬件加速) — 全平台通用</option>
                  <option value="mp4-h265">MP4 (H.265 / NVENC 硬件加速) — 高画质小体积</option>
                  <option value="mov-prores422">MOV (Apple ProRes 422 HQ) — 后期无损中间格式</option>
                  <option value="mov-prores4444">MOV (Apple ProRes 4444) — PR/达芬奇透明通道</option>
                  <option value="webm-vp9">WebM (VP9 Alpha) — 网页/OBS 轻量透明视频</option>
                  <option value="png-seq">PNG 序列帧文件夹 — 逐帧无损存档</option>
                </select>
              </div>

              {(format === 'mov-prores4444' || format === 'webm-vp9' || format === 'png-seq') && (
                <label className="toggle-row">
                  <span>仅导出透明前景层 (含多角色透视+阴影+溶图+深度/手动遮挡镂空)</span>
                  <input
                    type="checkbox"
                    checked={transparentOnly}
                    disabled={rendering}
                    onChange={(e) => setTransparentOnly(e.target.checked)}
                  />
                </label>
              )}
            </>
          ) : (
            <>
              <div className="field-row">
                <div className="field-label">
                  <span>PR V2 轨道（透明角色层）编码格式</span>
                </div>
                <select
                  className="modal-select"
                  value={prFgFormat}
                  disabled={rendering}
                  onChange={(e) => setPrFgFormat(e.target.value as 'mov-prores4444' | 'webm-vp9')}
                >
                  <option value="mov-prores4444">MOV ProRes 4444 Alpha (Premiere 原生最丝滑，推荐)</option>
                  <option value="webm-vp9">WebM VP9 Alpha (体积更小)</option>
                </select>
              </div>

              <div className="file-meta" style={{ lineHeight: 1.6 }}>
                <div><strong>自动生成完整分轨 PR 工程包（兼容 PR CC 2018 ~ 2026 / 达芬奇）：</strong></div>
                <div>• <strong>V1 轨道</strong>：原始实拍背景素材（零二次压缩画质损失）</div>
                <div>• <strong>V2 轨道</strong>：透明通道多角色立牌 + 阴影 + 溶图 + 整体透明度渐变（前景遮挡区域自动羽化镂空）</div>
                <div>• <strong>时间轴标记点</strong>：自动写入全部 {totalMarkerCount} 个关键帧 Marker</div>
                {isLayerAdjustmentsActive(bgLayerAdjustments) && (
                  <div style={{ color: '#b45309', marginTop: 4 }}>
                    注：当前背景图层启用了 PS 画质精修；PR 分轨 V1 保持原始无损底图，如需连同背景精修烘焙输出请使用「多格式视频渲染」。
                  </div>
                )}
              </div>
            </>
          )}

          {rendering && (
            <div className="progress-box">
              <div className="progress-head">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Loader2 size={14} className="spin" />
                  {progressText || '准备渲染...'}
                </span>
                <strong>{progressPct}%</strong>
              </div>
              <div className="progress-bar-bg">
                <div className="progress-bar-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          )}

          {errorMsg && <div className="warn-banner">{errorMsg}</div>}

          {resultInfo && (
            <div className="success-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                <CheckCircle2 size={15} />
                {resultInfo.summary}
              </div>
              <div style={{ fontSize: 11, wordBreak: 'break-all', opacity: 0.9 }}>
                输出路径：{resultInfo.outPath}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => openFolder(resultInfo.folderToOpen)}
                >
                  <FolderOpen size={13} />
                  在资源管理器中打开
                </button>
                {resultInfo.downloadUrl && (
                  <a
                    className="btn btn-sm"
                    href={resultInfo.downloadUrl}
                    download
                    style={{ textDecoration: 'none' }}
                  >
                    <Download size={13} />
                    浏览器下载文件
                  </a>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          {rendering ? (
            <button
              className="btn btn-danger"
              onClick={() => {
                cancelFlagRef.current = true;
              }}
            >
              取消渲染
            </button>
          ) : (
            <>
              <button className="btn" onClick={onClose}>
                关闭
              </button>
              {tab === 'video' ? (
                <button
                  className="btn btn-primary"
                  disabled={!caps?.ffmpeg && format !== 'png-seq'}
                  onClick={handleStartVideoExport}
                >
                  <Film size={14} />
                  开始高速逐帧渲染
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  disabled={!caps?.ffmpeg}
                  onClick={handleStartPrExport}
                >
                  <Layers size={14} />
                  一键生成 Premiere Pro 工程包
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
