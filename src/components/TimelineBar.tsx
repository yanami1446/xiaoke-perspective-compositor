import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Diamond,
  Eye,
  EyeOff,
  Loader2,
  Magnet,
  MousePointer2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  SkipBack,
  Sun,
  Trash2,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { getKeyframeSnapEps } from '../math/keyframes';
import {
  BG_TRACK_ID,
  computeSnappedTime,
  deleteClip,
  duplicateClip,
  getTrackClips,
  moveClip,
  snapToFrame,
  splitAllClipsAtTime,
  splitClipAtTime,
  trimClipEdge,
} from '../math/timelineClips';
import type {
  ActorItem,
  EasingMode,
  MediaSourceInfo,
  PreviewQualityMode,
  SceneSolveState,
  TimelineClip,
  TimelineState,
} from '../types';

type TrackKind = 'camera' | 'character' | 'lighting';
type TimelineTool = 'select' | 'razor';

export interface TimelineBarHandle {
  /** Updates playhead needle, timecode & frame counter DOM directly at 60fps without React re-renders */
  setLivePlayhead: (timeSec: number) => void;
}

interface TimelineBarProps {
  timeline: TimelineState;
  bgSource: MediaSourceInfo;
  actors: ActorItem[];
  activeActorId: string;
  onSelectActor: (actorId: string) => void;
  sceneSolve?: SceneSolveState | null;
  currentTime: number;
  isPlaying: boolean;
  liveFps?: number | null;
  previewQuality: PreviewQualityMode;
  onChangePreviewQuality: (q: PreviewQualityMode) => void;
  proxyBusy?: boolean;
  proxyProgressText?: string | null;
  hasAnyVideo?: boolean;
  hasActiveProxy?: boolean;
  onToggleProxy?: () => void;
  onSeek: (time: number) => void;
  onTogglePlay: () => void;
  onChangeTimeline: (updater: (prev: TimelineState) => TimelineState) => void;
  onBeginClipEdit: (coalesceKey?: string) => void;
  onChangeClips: (nextClips: TimelineClip[], newDurationSec?: number) => void;
  onResetTrackClips: (trackId: string) => void;
  onAddCameraKeyframe: () => void;
  onDeleteCameraKeyframeAtCurrent: () => void;
  onAddCharacterKeyframe: () => void;
  onDeleteCharacterKeyframeAtCurrent: () => void;
  onAddLightingKeyframe: () => void;
  onDeleteLightingKeyframeAtCurrent: () => void;
  onMoveKeyframeTime: (track: TrackKind, kfId: string, newTime: number) => void;
  onSyncTrackToAllKeyframes: (track: TrackKind) => void;
  onClearAllKeyframes: () => void;
  onToggleSceneSolve?: () => void;
  onStatus?: (msg: string) => void;
}

const ACTOR_TRACK_COLORS = [
  { bg: 'rgba(8, 145, 178, 0.36)', border: '#22d3ee', badge: '#0e7490', text: '#cffafe' },
  { bg: 'rgba(16, 185, 129, 0.34)', border: '#34d399', badge: '#047857', text: '#d1fae5' },
  { bg: 'rgba(139, 92, 246, 0.36)', border: '#a78bfa', badge: '#6d28d9', text: '#ede9fe' },
  { bg: 'rgba(245, 158, 11, 0.34)', border: '#fbbf24', badge: '#b45309', text: '#fef3c7' },
  { bg: 'rgba(236, 72, 153, 0.34)', border: '#f472b6', badge: '#be185d', text: '#fce7f3' },
];

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

function formatRulerTick(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  if (mins > 0) return `${mins}:${rem.toFixed(rem % 1 === 0 ? 0 : 1).padStart(2, '0')}`;
  return rem % 1 === 0 ? `${rem.toFixed(0)}s` : `${rem.toFixed(1)}s`;
}

export const TimelineBar = forwardRef<TimelineBarHandle, TimelineBarProps>(function TimelineBar(
  {
    timeline,
    bgSource,
    actors,
    activeActorId,
    onSelectActor,
    sceneSolve = null,
    currentTime,
    isPlaying,
    liveFps = null,
    previewQuality,
    onChangePreviewQuality,
    proxyBusy = false,
    proxyProgressText = null,
    hasAnyVideo = false,
    hasActiveProxy = false,
    onToggleProxy,
    onSeek,
    onTogglePlay,
    onChangeTimeline,
    onBeginClipEdit,
    onChangeClips,
    onResetTrackClips,
    onAddCameraKeyframe,
    onDeleteCameraKeyframeAtCurrent,
    onAddCharacterKeyframe,
    onDeleteCharacterKeyframeAtCurrent,
    onAddLightingKeyframe,
    onDeleteLightingKeyframeAtCurrent,
    onMoveKeyframeTime,
    onSyncTrackToAllKeyframes,
    onClearAllKeyframes,
    onToggleSceneSolve,
    onStatus,
  },
  ref
) {
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timecodeRef = useRef<HTMLSpanElement>(null);
  const frameBadgeRef = useRef<HTMLSpanElement>(null);

  const [tool, setTool] = useState<TimelineTool>('select');
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [tlZoom, setTlZoom] = useState(1);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [showKeyframes, setShowKeyframes] = useState(true);
  const [snapGuideTime, setSnapGuideTime] = useState<number | null>(null);
  const [razorHover, setRazorHover] = useState<{ trackId: string; time: number } | null>(null);

  const clips = timeline.clips ?? [];
  const durationSec = Math.max(0.1, timeline.durationSec);
  const fps = Math.max(1, timeline.fps);
  const frameStep = 1 / fps;
  const eps = getKeyframeSnapEps(fps);

  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const durationRef = useRef(durationSec);
  durationRef.current = durationSec;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;

  // Imperative 60fps playhead needle updater (ZERO full React re-render during video playback!)
  useImperativeHandle(
    ref,
    () => ({
      setLivePlayhead: (t: number) => {
        currentTimeRef.current = t;
        const dur = Math.max(0.1, durationRef.current);
        const pct = Math.max(0, Math.min(100, (t / dur) * 100));
        if (playheadRef.current) {
          playheadRef.current.style.left = `${pct}%`;
        }
        if (timecodeRef.current) {
          timecodeRef.current.textContent = `${formatTime(t)} / ${formatTime(dur)}`;
        }
        if (frameBadgeRef.current) {
          frameBadgeRef.current.textContent = `第 ${Math.round(t * fpsRef.current)} 帧`;
        }
      },
    }),
    []
  );

  // Clear selection if clip was deleted/reloaded
  useEffect(() => {
    if (selectedClipId && !clips.some((c) => c.id === selectedClipId)) {
      setSelectedClipId(null);
    }
  }, [clips, selectedClipId]);

  const selectedClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) ?? null,
    [clips, selectedClipId]
  );

  const sourceDurationByTrack = useMemo(() => {
    const map: Record<string, number | undefined> = {
      [BG_TRACK_ID]: bgSource.kind === 'video' ? bgSource.durationSec : undefined,
    };
    for (const a of actors) {
      map[a.id] = a.source?.kind === 'video' ? a.source.durationSec : undefined;
    }
    return map;
  }, [bgSource.kind, bgSource.durationSec, actors]);

  const isVideoTrack = useCallback(
    (trackId: string) => {
      if (trackId === BG_TRACK_ID) return bgSource.kind === 'video';
      const act = actors.find((a) => a.id === trackId);
      return act?.source?.kind === 'video';
    },
    [bgSource.kind, actors]
  );

  // Premiere stack order: foreground actors (V2, V3...) on top, V1 Background below!
  const mediaTracks = useMemo(() => {
    const actorTracks = [...actors]
      .map((a, idx) => ({
        id: a.id,
        badge: `V${idx + 2}`,
        name: a.name || `立牌 ${idx + 1}`,
        isVideo: a.source?.kind === 'video',
        isBg: false,
        visible: a.visible,
        color: ACTOR_TRACK_COLORS[idx % ACTOR_TRACK_COLORS.length],
      }))
      .reverse();
    return [
      ...actorTracks,
      {
        id: BG_TRACK_ID,
        badge: 'V1',
        name: bgSource.kind === 'video' ? '背景视频' : '背景照片',
        isVideo: bgSource.kind === 'video',
        isBg: true,
        visible: true,
        color: {
          bg: 'rgba(59, 130, 246, 0.34)',
          border: '#60a5fa',
          badge: '#1d4ed8',
          text: '#dbeafe',
        },
      },
    ];
  }, [actors, bgSource.kind]);

  const collectSnapTargets = useCallback(
    (excludeClipId?: string) => {
      const targets: number[] = [0, durationRef.current, currentTimeRef.current];
      for (const c of clipsRef.current) {
        if (c.id === excludeClipId) continue;
        targets.push(c.start, c.end);
      }
      for (const k of timeline.cameraKeyframes) targets.push(k.time);
      for (const k of timeline.characterKeyframes) targets.push(k.time);
      for (const k of timeline.lightingKeyframes) targets.push(k.time);
      return targets;
    },
    [timeline.cameraKeyframes, timeline.characterKeyframes, timeline.lightingKeyframes]
  );

  const getSnapThresholdSec = useCallback(() => {
    const el = trackAreaRef.current;
    const widthPx = Math.max(200, el?.getBoundingClientRect().width ?? 600);
    // ~9px magnetic pull threshold regardless of zoom level
    return (9 / widthPx) * durationRef.current;
  }, []);

  const clientXToRawTime = useCallback((clientX: number): number => {
    const el = trackAreaRef.current;
    if (!el) return currentTimeRef.current;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * durationRef.current;
  }, []);

  const clientXToSnappedTime = useCallback(
    (clientX: number): number => {
      const raw = clientXToRawTime(clientX);
      return Math.max(0, Math.min(durationRef.current, snapToFrame(raw, fpsRef.current)));
    },
    [clientXToRawTime]
  );

  // Actions: Split at playhead, Delete, Ripple Delete, Duplicate, Toggle Enable
  const handleSplitAtPlayhead = useCallback(
    (allTracks = false, onlyTrackId?: string) => {
      const cutTime = currentTimeRef.current;
      const res = splitAllClipsAtTime(clipsRef.current, cutTime, fpsRef.current, {
        onlyClipId: !allTracks && !onlyTrackId ? selectedClipId : undefined,
        trackIds: onlyTrackId ? [onlyTrackId] : undefined,
        sourceDurationByTrack,
      });
      if (res.splitCount === 0 && !allTracks && !onlyTrackId && selectedClipId) {
        // Fallback: if selected clip isn't under playhead, split all clips under playhead!
        const allRes = splitAllClipsAtTime(clipsRef.current, cutTime, fpsRef.current, {
          sourceDurationByTrack,
        });
        if (allRes.splitCount > 0) {
          onBeginClipEdit();
          onChangeClips(allRes.clips);
          if (allRes.lastCreatedId) setSelectedClipId(allRes.lastCreatedId);
          onStatus?.(`已在 ${cutTime.toFixed(2)}s 切分 ${allRes.splitCount} 段素材（Ctrl+Z 可撤销）`);
          return;
        }
      }
      if (res.splitCount === 0) {
        onStatus?.('当前指针位置没有可切分的素材片段（请将红线移到片段内部）');
        return;
      }
      onBeginClipEdit();
      onChangeClips(res.clips);
      if (res.lastCreatedId) setSelectedClipId(res.lastCreatedId);
      onStatus?.(`已在 ${cutTime.toFixed(2)}s 切分 ${res.splitCount} 段素材（Ctrl+Z 可撤销）`);
    },
    [selectedClipId, sourceDurationByTrack, onBeginClipEdit, onChangeClips, onStatus]
  );

  const handleDeleteSelected = useCallback(
    (ripple: boolean) => {
      if (!selectedClipId) return;
      onBeginClipEdit();
      const next = deleteClip(clipsRef.current, selectedClipId, ripple);
      onChangeClips(next);
      setSelectedClipId(null);
      onStatus?.(ripple ? '已波纹删除片段并自动前移补齐空隙' : '已删除选中素材片段（保留时间空隙）');
    },
    [selectedClipId, onBeginClipEdit, onChangeClips, onStatus]
  );

  const handleDuplicateSelected = useCallback(() => {
    if (!selectedClipId) return;
    onBeginClipEdit();
    const res = duplicateClip(clipsRef.current, selectedClipId, durationRef.current);
    onChangeClips(res.clips, res.newDurationSec);
    if (res.newClipId) setSelectedClipId(res.newClipId);
    onStatus?.('已复制选中片段并紧接排列在轨道后方');
  }, [selectedClipId, onBeginClipEdit, onChangeClips, onStatus]);

  const handleToggleClipEnabled = useCallback(
    (clipId: string) => {
      onBeginClipEdit();
      const next = clipsRef.current.map((c) =>
        c.id === clipId ? { ...c, enabled: !c.enabled } : c
      );
      onChangeClips(next);
    },
    [onBeginClipEdit, onChangeClips]
  );

  const updateSelectedClipPatch = useCallback(
    (patch: Partial<TimelineClip>, coalesceKey?: string) => {
      if (!selectedClipId) return;
      onBeginClipEdit(coalesceKey);
      const next = clipsRef.current.map((c) => {
        if (c.id !== selectedClipId) return c;
        const merged = { ...c, ...patch };
        const dur = Math.max(0.05, merged.end - merged.start);
        return {
          ...merged,
          fadeInSec: Math.max(0, Math.min(dur * 0.5, merged.fadeInSec)),
          fadeOutSec: Math.max(0, Math.min(dur * 0.5, merged.fadeOutSec)),
        };
      });
      onChangeClips(next);
    },
    [selectedClipId, onBeginClipEdit, onChangeClips]
  );

  // Premiere-inspired keyboard shortcuts (avoids 'V' hold-compare & text inputs!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          (target.tagName === 'INPUT' &&
            !['range', 'checkbox', 'button'].includes((target as HTMLInputElement).type)))
      ) {
        return;
      }

      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'k') {
        e.preventDefault();
        handleSplitAtPlayhead(e.shiftKey);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (key === 'c') {
        setTool((prev) => (prev === 'razor' ? 'select' : 'razor'));
      } else if (key === 'a') {
        setTool('select');
      } else if (key === 's') {
        setSnapEnabled((p) => !p);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedClipId) {
        e.preventDefault();
        handleDeleteSelected(e.shiftKey);
      } else if (key === 'e' && e.shiftKey && selectedClipId) {
        e.preventDefault();
        handleToggleClipEnabled(selectedClipId);
      } else if (e.key === 'Escape' && tool === 'razor') {
        setTool('select');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedClipId, tool, handleSplitAtPlayhead, handleDeleteSelected, handleToggleClipEnabled]);

  const handleScrubDown = (e: React.PointerEvent) => {
    const t = clientXToSnappedTime(e.clientX);
    onSeek(t);
    const onMove = (ev: PointerEvent) => onSeek(clientXToSnappedTime(ev.clientX));
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Drag a clip body horizontally (Move, or Alt+Drag to Slip sourceIn!), or click with Razor tool to Slice! */
  const handleClipBodyPointerDown = (clip: TimelineClip, e: React.PointerEvent) => {
    e.stopPropagation();
    if (!clip.trackId || clip.trackId !== BG_TRACK_ID) {
      onSelectActor(clip.trackId);
    }

    if (tool === 'razor') {
      const raw = clientXToRawTime(e.clientX);
      const targets = collectSnapTargets();
      const snapped = computeSnappedTime(raw, targets, getSnapThresholdSec(), snapEnabled);
      const cutTime = snapToFrame(snapped.time, fpsRef.current);
      const res = splitClipAtTime(clipsRef.current, clip.id, cutTime, fpsRef.current, sourceDurationByTrack);
      if (res.createdRightId) {
        onBeginClipEdit();
        onChangeClips(res.clips);
        setSelectedClipId(res.createdRightId);
        onStatus?.(`已在 ${cutTime.toFixed(2)}s 切分「${clip.name}」`);
      }
      return;
    }

    setSelectedClipId(clip.id);
    const startX = e.clientX;
    const initialStart = clip.start;
    const clipDur = clip.end - clip.start;
    const initialSourceIn = clip.sourceIn;
    const isSlip = e.altKey && isVideoTrack(clip.trackId);
    const snapTargets = collectSnapTargets(clip.id);
    let startedDrag = false;

    const onMove = (ev: PointerEvent) => {
      if (!startedDrag && Math.abs(ev.clientX - startX) < 3) return;
      if (!startedDrag) {
        startedDrag = true;
        onBeginClipEdit(`clip-move-${clip.id}`);
      }
      const el = trackAreaRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const deltaSec = ((ev.clientX - startX) / Math.max(1, rect.width)) * durationRef.current;

      if (isSlip) {
        const srcDur = sourceDurationByTrack[clip.trackId];
        let nextIn = Math.max(0, initialSourceIn - deltaSec * clip.speed);
        if (srcDur && srcDur > 0.05) {
          nextIn = clip.loop ? ((nextIn % srcDur) + srcDur) % srcDur : Math.min(srcDur - 0.05, nextIn);
        }
        const next = clipsRef.current.map((c) =>
          c.id === clip.id ? { ...c, sourceIn: Number(nextIn.toFixed(3)) } : c
        );
        onChangeClips(next);
        return;
      }

      const rawStart = Math.max(0, Math.min(durationRef.current - clipDur, initialStart + deltaSec));
      const thresh = getSnapThresholdSec();
      const snapLeft = computeSnappedTime(rawStart, snapTargets, thresh, snapEnabled);
      const snapRight = computeSnappedTime(rawStart + clipDur, snapTargets, thresh, snapEnabled);

      let finalStart = rawStart;
      let guide: number | null = null;
      if (snapLeft.snappedTo !== null && snapRight.snappedTo !== null) {
        if (Math.abs(snapLeft.time - rawStart) <= Math.abs(snapRight.time - (rawStart + clipDur))) {
          finalStart = snapLeft.time;
          guide = snapLeft.snappedTo;
        } else {
          finalStart = snapRight.time - clipDur;
          guide = snapRight.snappedTo;
        }
      } else if (snapLeft.snappedTo !== null) {
        finalStart = snapLeft.time;
        guide = snapLeft.snappedTo;
      } else if (snapRight.snappedTo !== null) {
        finalStart = snapRight.time - clipDur;
        guide = snapRight.snappedTo;
      }
      setSnapGuideTime(guide);
      const next = moveClip(clipsRef.current, clip.id, finalStart, fpsRef.current, durationRef.current);
      onChangeClips(next);
    };

    const onUp = () => {
      setSnapGuideTime(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Drag left or right trim edge of a clip (Premiere Ripple-safe edge trim!) */
  const handleClipTrimPointerDown = (
    clip: TimelineClip,
    edge: 'left' | 'right',
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    setSelectedClipId(clip.id);
    const snapTargets = collectSnapTargets(clip.id);
    const videoFlag = isVideoTrack(clip.trackId);
    const srcDur = sourceDurationByTrack[clip.trackId];
    onBeginClipEdit(`clip-trim-${clip.id}-${edge}`);

    const onMove = (ev: PointerEvent) => {
      const raw = clientXToRawTime(ev.clientX);
      const snapped = computeSnappedTime(raw, snapTargets, getSnapThresholdSec(), snapEnabled);
      setSnapGuideTime(snapped.snappedTo);
      const next = trimClipEdge(
        clipsRef.current,
        clip.id,
        edge,
        snapped.time,
        fpsRef.current,
        durationRef.current,
        videoFlag,
        srcDur
      );
      onChangeClips(next);
    };
    const onUp = () => {
      setSnapGuideTime(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Drag top corner fade handles directly on clip for smooth fade-in / fade-out */
  const handleFadePointerDown = (
    clip: TimelineClip,
    side: 'in' | 'out',
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    setSelectedClipId(clip.id);
    onBeginClipEdit(`clip-fade-${clip.id}-${side}`);
    const onMove = (ev: PointerEvent) => {
      const t = clientXToRawTime(ev.clientX);
      const dur = Math.max(0.05, clip.end - clip.start);
      const maxFade = dur * 0.5;
      const val =
        side === 'in'
          ? Math.max(0, Math.min(maxFade, t - clip.start))
          : Math.max(0, Math.min(maxFade, clip.end - t));
      const next = clipsRef.current.map((c) =>
        c.id === clip.id
          ? side === 'in'
            ? { ...c, fadeInSec: Number(val.toFixed(2)) }
            : { ...c, fadeOutSec: Number(val.toFixed(2)) }
          : c
      );
      onChangeClips(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Drag a keyframe diamond horizontally to retime it cleanly, or click to jump! */
  const handleKeyframePointerDown = (
    track: TrackKind,
    kfId: string,
    kfTime: number,
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    const startX = e.clientX;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 4) return;
      moved = true;
      const newTime = clientXToSnappedTime(ev.clientX);
      onMoveKeyframeTime(track, kfId, newTime);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (!moved) onSeek(kfTime);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleTrackWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      setTlZoom((z) => Math.max(1, Math.min(8, Number((z * factor).toFixed(2)))));
    }
  };

  const jumpToAdjacentKf = (dir: -1 | 1) => {
    const allTimes = Array.from(
      new Set([
        ...timeline.cameraKeyframes.map((k) => k.time),
        ...timeline.characterKeyframes.map((k) => k.time),
        ...timeline.lightingKeyframes.map((k) => k.time),
        ...clips.flatMap((c) => [c.start, c.end]),
      ])
    ).sort((a, b) => a - b);
    if (allTimes.length === 0) return;
    if (dir < 0) {
      const prev = [...allTimes].reverse().find((t) => t < currentTime - eps);
      if (prev !== undefined) onSeek(prev);
    } else {
      const next = allTimes.find((t) => t > currentTime + eps);
      if (next !== undefined) onSeek(next);
    }
  };

  // Compute adaptive ruler ticks based on duration and zoom
  const rulerTicks = useMemo(() => {
    const visibleDur = durationSec / tlZoom;
    const step =
      visibleDur <= 2
        ? 0.25
        : visibleDur <= 5
        ? 0.5
        : visibleDur <= 15
        ? 1
        : visibleDur <= 40
        ? 2
        : visibleDur <= 90
        ? 5
        : 10;
    const ticks: Array<{ t: number; major: boolean }> = [];
    const subStep = step >= 1 ? step / 2 : step;
    const maxCount = 240;
    for (let i = 0; i <= maxCount; i++) {
      const t = Number((i * subStep).toFixed(4));
      if (t > durationSec + 1e-4) break;
      const isMajor = Math.abs(t / step - Math.round(t / step)) < 0.01;
      ticks.push({ t, major: isMajor });
    }
    return ticks;
  }, [durationSec, tlZoom]);

  const hasCamKfHere = timeline.cameraKeyframes.some((k) => Math.abs(k.time - currentTime) <= eps);
  const hasCharKfHere = timeline.characterKeyframes.some(
    (k) => Math.abs(k.time - currentTime) <= eps
  );
  const hasLightKfHere = timeline.lightingKeyframes.some(
    (k) => Math.abs(k.time - currentTime) <= eps
  );
  const totalKfs =
    timeline.cameraKeyframes.length +
    timeline.characterKeyframes.length +
    timeline.lightingKeyframes.length;
  const colmapActive = Boolean(sceneSolve && sceneSolve.enabled && sceneSolve.keyframes.length >= 2);
  const pct = Math.max(0, Math.min(100, (currentTime / durationSec) * 100));

  return (
    <div className="timeline-bar">
      {/* Row 1: Premiere Transport + NLE Tools + Preview Performance + Keyframe Controls */}
      <div className="tl-toolbar">
        {/* Left: Transport & Live Performance */}
        <div className="tl-group">
          <button className="tl-btn" onClick={() => onSeek(0)} title="回到起点">
            <SkipBack size={13} />
          </button>
          <button
            className="tl-btn"
            onClick={() => onSeek(Math.max(0, currentTime - frameStep))}
            title="上一帧"
          >
            <ChevronLeft size={14} />
          </button>
          <button className="tl-btn tl-btn-play" onClick={onTogglePlay} title="播放 / 暂停">
            {isPlaying ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button
            className="tl-btn"
            onClick={() => onSeek(Math.min(durationSec, currentTime + frameStep))}
            title="下一帧"
          >
            <ChevronRight size={14} />
          </button>
          <span ref={timecodeRef} className="tl-timecode">
            {formatTime(currentTime)} / {formatTime(durationSec)}
          </span>
          <span ref={frameBadgeRef} className="tl-frame-badge">
            第 {Math.round(currentTime * fps)} 帧
          </span>
          {isPlaying && liveFps !== null && (
            <span
              className={`tl-fps-badge ${liveFps >= Math.min(24, fps * 0.85) ? 'good' : 'warn'}`}
              title="实时 WebGL 合成渲染帧率"
            >
              {liveFps} fps
            </span>
          )}
        </div>

        {/* Center: Premiere NLE Clip Tools (Select / Razor / Cut / Delete / Ripple / Snap / Zoom) */}
        <div className="tl-group tl-nle-tools">
          <button
            className={`tl-btn ${tool === 'select' ? 'tl-tool-active' : ''}`}
            onClick={() => setTool('select')}
            title="选择 / 拖拽移动 / 两侧裁切工具 (A) · Alt+拖拽片段可滑移素材入点"
          >
            <MousePointer2 size={12} />
            选择
          </button>
          <button
            className={`tl-btn ${tool === 'razor' ? 'tl-tool-razor' : ''}`}
            onClick={() => setTool((p) => (p === 'razor' ? 'select' : 'razor'))}
            title="剃刀切分工具 (C)：点击任意轨道片段即可一刀切分"
          >
            <Scissors size={12} />
            剃刀
          </button>
          <button
            className="tl-btn"
            onClick={() => handleSplitAtPlayhead(false)}
            title="在当前红线位置切分选中片段（若未选中则切分所有经过红线的轨道）(Ctrl+K)"
          >
            <Scissors size={11} />
            切分
          </button>
          <button
            className={`tl-btn ${snapEnabled ? 'tl-tool-active' : ''}`}
            onClick={() => setSnapEnabled((p) => !p)}
            title="磁力吸附开关 (S)：自动吸附到红线指针、片段边缘与关键帧"
          >
            <Magnet size={12} />
          </button>

          {selectedClip && (
            <>
              <button
                className="tl-btn"
                onClick={handleDuplicateSelected}
                title="复制选中素材片段到后方"
              >
                <Copy size={11} />
              </button>
              <button
                className="tl-btn"
                onClick={() => handleToggleClipEnabled(selectedClip.id)}
                title="启用 / 禁用选中片段 (Shift+E)"
              >
                {selectedClip.enabled ? <Eye size={11} /> : <EyeOff size={11} />}
              </button>
              <button
                className="tl-btn tl-btn-del"
                onClick={() => handleDeleteSelected(false)}
                title="删除选中片段（保留空隙）(Delete)"
              >
                <Trash2 size={11} />
              </button>
              <button
                className="tl-btn tl-btn-del"
                onClick={() => handleDeleteSelected(true)}
                title="波纹删除：删除选中片段并自动将后方片段前移补齐空隙 (Shift+Delete)"
              >
                波纹删
              </button>
            </>
          )}

          <span className="tl-sep" />

          <button
            className="tl-btn"
            onClick={() => setTlZoom((z) => Math.max(1, Number((z / 1.35).toFixed(2))))}
            title="缩小时间轴 (Ctrl+滚轮)"
          >
            <ZoomOut size={12} />
          </button>
          <span className="tl-zoom-val" title="时间轴水平缩放倍数（支持 Ctrl+滚轮缩放）">
            {tlZoom.toFixed(1)}×
          </span>
          <button
            className="tl-btn"
            onClick={() => setTlZoom((z) => Math.min(8, Number((z * 1.35).toFixed(2))))}
            title="放大时间轴精剪 (Ctrl+滚轮)"
          >
            <ZoomIn size={12} />
          </button>
        </div>

        {/* Right: Preview Quality + Proxy + Keyframe Controls */}
        <div className="tl-group">
          <select
            className="tl-select tl-select-perf"
            value={previewQuality}
            onChange={(e) => onChangePreviewQuality(e.target.value as PreviewQualityMode)}
            title="实时预览画质（仅影响预览速度，暂停时自动清晰，导出永远保持 100% 原始满血画质！）"
          >
            <option value="auto">画质: 自动流畅</option>
            <option value="full">画质: 完整 1:1</option>
            <option value="half">画质: 1/2 预览</option>
            <option value="quarter">画质: 1/4 极速</option>
          </select>

          {hasAnyVideo && onToggleProxy && (
            <button
              className={`tl-btn ${hasActiveProxy ? 'tl-btn-proxy-on' : ''}`}
              disabled={proxyBusy}
              onClick={onToggleProxy}
              title={
                hasActiveProxy
                  ? '当前正使用本地低码率代理视频加速播放/拖动（导出仍用原片）；点击切回原片预览'
                  : '大码率 4K / HEVC / 透明视频卡顿？一键用本地 FFmpeg+NVENC 生成轻量预览代理（导出仍用原片无损画质）'
              }
            >
              {proxyBusy ? <Loader2 size={11} className="spin" /> : <Zap size={11} />}
              {proxyBusy ? proxyProgressText || '生成代理...' : hasActiveProxy ? '代理中' : '轻量代理'}
            </button>
          )}

          <button
            className="tl-btn"
            onClick={() => setShowKeyframes((p) => !p)}
            title="展开或收起下方关键帧轨道"
          >
            关键帧 ({totalKfs})
            {showKeyframes ? <ChevronDown size={11} /> : <ChevronUp size={11} />}
          </button>

          <select
            className="tl-select"
            value={timeline.fps}
            onChange={(e) =>
              onChangeTimeline((p) => ({ ...p, fps: Number(e.target.value) || 30 }))
            }
            title="时间轴与导出帧率"
          >
            <option value={24}>24 fps</option>
            <option value={25}>25 fps</option>
            <option value={30}>30 fps</option>
            <option value={60}>60 fps</option>
          </select>

          <label className="tl-dur" title="总时长（秒）">
            <input
              type="number"
              className="tl-num"
              min={1}
              max={300}
              step={0.5}
              value={timeline.durationSec}
              onChange={(e) =>
                onChangeTimeline((p) => ({
                  ...p,
                  durationSec: Math.max(0.5, Math.min(300, Number(e.target.value) || 5)),
                }))
              }
            />
            s
          </label>
        </div>
      </div>

      {/* Row 2 (Contextual): Selected Clip Quick Inspector OR Keyframe Action Strip */}
      {selectedClip ? (
        <div className="tl-clip-inspector">
          <span className="tl-insp-badge">
            {selectedClip.trackId === BG_TRACK_ID
              ? 'V1'
              : `V${Math.max(2, actors.findIndex((a) => a.id === selectedClip.trackId) + 2)}`}
          </span>
          <span className="tl-insp-name" title={selectedClip.name}>
            {selectedClip.name}
          </span>
          <label className="tl-insp-field" title="片段在时间轴上的起始时间（秒）">
            <span>入</span>
            <input
              type="number"
              step={0.05}
              min={0}
              max={Math.max(0, selectedClip.end - 0.05)}
              value={Number(selectedClip.start.toFixed(2))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (!Number.isFinite(v)) return;
                onBeginClipEdit(`insp-start-${selectedClip.id}`);
                onChangeClips(
                  trimClipEdge(
                    clipsRef.current,
                    selectedClip.id,
                    'left',
                    v,
                    fps,
                    durationSec,
                    isVideoTrack(selectedClip.trackId),
                    sourceDurationByTrack[selectedClip.trackId]
                  )
                );
              }}
            />
          </label>
          <label className="tl-insp-field" title="片段在时间轴上的结束时间（秒）">
            <span>出</span>
            <input
              type="number"
              step={0.05}
              min={selectedClip.start + 0.05}
              max={durationSec}
              value={Number(selectedClip.end.toFixed(2))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (!Number.isFinite(v)) return;
                onBeginClipEdit(`insp-end-${selectedClip.id}`);
                onChangeClips(
                  trimClipEdge(
                    clipsRef.current,
                    selectedClip.id,
                    'right',
                    v,
                    fps,
                    durationSec,
                    isVideoTrack(selectedClip.trackId),
                    sourceDurationByTrack[selectedClip.trackId]
                  )
                );
              }}
            />
          </label>
          <span className="tl-insp-dur">长 {(selectedClip.end - selectedClip.start).toFixed(2)}s</span>

          {isVideoTrack(selectedClip.trackId) && (
            <>
              <label className="tl-insp-field" title="从原视频第几秒开始播放（也可 Alt+拖拽片段滑移）">
                <span>源起点</span>
                <input
                  type="number"
                  step={0.1}
                  min={0}
                  value={Number(selectedClip.sourceIn.toFixed(2))}
                  onChange={(e) => {
                    const v = Math.max(0, Number(e.target.value) || 0);
                    updateSelectedClipPatch({ sourceIn: v }, `insp-srcin-${selectedClip.id}`);
                  }}
                />
              </label>
              <label className="tl-insp-field" title="视频片段播放倍速">
                <span>倍速</span>
                <select
                  className="tl-insp-select"
                  value={selectedClip.speed}
                  onChange={(e) =>
                    updateSelectedClipPatch({ speed: Number(e.target.value) || 1 })
                  }
                >
                  <option value={0.25}>0.25×</option>
                  <option value={0.5}>0.5×</option>
                  <option value={0.75}>0.75×</option>
                  <option value={1}>1.0×</option>
                  <option value={1.25}>1.25×</option>
                  <option value={1.5}>1.5×</option>
                  <option value={2}>2.0×</option>
                  <option value={3}>3.0×</option>
                </select>
              </label>
              <label className="tl-insp-check" title="片段超过视频原时长时循环播放（关闭则定格尾帧）">
                <input
                  type="checkbox"
                  checked={selectedClip.loop}
                  onChange={(e) => updateSelectedClipPatch({ loop: e.target.checked })}
                />
                <span>循环</span>
              </label>
            </>
          )}

          <label className="tl-insp-field" title="片段不透明度 (0% ~ 100%)">
            <span>透明</span>
            <input
              type="number"
              step={5}
              min={0}
              max={100}
              value={Math.round(selectedClip.opacity * 100)}
              onChange={(e) =>
                updateSelectedClipPatch(
                  { opacity: Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 100)) },
                  `insp-op-${selectedClip.id}`
                )
              }
            />
            %
          </label>
          <label className="tl-insp-field" title="片段开头淡入时长（秒）">
            <span>淡入</span>
            <input
              type="number"
              step={0.1}
              min={0}
              max={Number(((selectedClip.end - selectedClip.start) * 0.5).toFixed(2))}
              value={Number(selectedClip.fadeInSec.toFixed(2))}
              onChange={(e) =>
                updateSelectedClipPatch(
                  { fadeInSec: Math.max(0, Number(e.target.value) || 0) },
                  `insp-fi-${selectedClip.id}`
                )
              }
            />
          </label>
          <label className="tl-insp-field" title="片段结尾淡出时长（秒）">
            <span>淡出</span>
            <input
              type="number"
              step={0.1}
              min={0}
              max={Number(((selectedClip.end - selectedClip.start) * 0.5).toFixed(2))}
              value={Number(selectedClip.fadeOutSec.toFixed(2))}
              onChange={(e) =>
                updateSelectedClipPatch(
                  { fadeOutSec: Math.max(0, Number(e.target.value) || 0) },
                  `insp-fo-${selectedClip.id}`
                )
              }
            />
          </label>

          <button
            className="tl-btn"
            style={{ marginLeft: 'auto' }}
            onClick={() => setSelectedClipId(null)}
            title="取消选中片段"
          >
            完成
          </button>
        </div>
      ) : (
        showKeyframes && (
          <div className="tl-kf-strip">
            <div className="tl-group">
              <button
                className={`tl-btn ${hasCamKfHere ? 'tl-btn-cam-active' : ''}`}
                onClick={onAddCameraKeyframe}
                title={
                  colmapActive
                    ? '记录动态前景遮罩顶点关键帧（相机透视已由 COLMAP 3D 统一接管）'
                    : '记录背景透视与动态遮罩顶点关键帧（裁剪为全局统一）'
                }
              >
                <Diamond size={11} />
                {colmapActive
                  ? hasCamKfHere
                    ? '更新遮罩帧'
                    : '+ 遮罩帧'
                  : hasCamKfHere
                  ? '更新背景帧'
                  : '+ 背景帧'}
              </button>
              {hasCamKfHere && (
                <button
                  className="tl-btn tl-btn-del"
                  onClick={onDeleteCameraKeyframeAtCurrent}
                  title="删除当前背景关键帧"
                >
                  <Trash2 size={11} />
                </button>
              )}

              <button
                className={`tl-btn ${hasCharKfHere ? 'tl-btn-char-active' : ''}`}
                onClick={onAddCharacterKeyframe}
                title="记录全部立牌 3D 走位、三轴姿态与透明度关键帧"
              >
                <Diamond size={11} />
                {hasCharKfHere ? '更新人物帧' : '+ 人物帧'}
              </button>
              {hasCharKfHere && (
                <button
                  className="tl-btn tl-btn-del"
                  onClick={onDeleteCharacterKeyframeAtCurrent}
                  title="删除当前人物关键帧"
                >
                  <Trash2 size={11} />
                </button>
              )}

              <button
                className={`tl-btn ${hasLightKfHere ? 'tl-btn-light-active' : ''}`}
                onClick={onAddLightingKeyframe}
                title="记录调色、主光方向、光圈与炫光/阴影强度关键帧"
              >
                <Sun size={11} />
                {hasLightKfHere ? '更新光影帧' : '+ 光影帧'}
              </button>
              {hasLightKfHere && (
                <button
                  className="tl-btn tl-btn-del"
                  onClick={onDeleteLightingKeyframeAtCurrent}
                  title="删除当前光影关键帧"
                >
                  <Trash2 size={11} />
                </button>
              )}
            </div>

            <div className="tl-group">
              <button className="tl-btn" onClick={() => jumpToAdjacentKf(-1)} title="跳至上一个关键帧或片段边界">
                ◀ 跳点
              </button>
              <button className="tl-btn" onClick={() => jumpToAdjacentKf(1)} title="跳至下一个关键帧或片段边界">
                跳点 ▶
              </button>

              <button
                className={`tl-btn ${timeline.autoUpdateExisting ? 'tl-btn-autoupdate-on' : ''}`}
                onClick={() =>
                  onChangeTimeline((p) => ({ ...p, autoUpdateExisting: !p.autoUpdateExisting }))
                }
                title="红线停在已有关键帧上时，改动参数自动覆盖写回当前帧"
              >
                <span className={`autoupdate-dot ${timeline.autoUpdateExisting ? 'on' : ''}`} />
                自动更新: {timeline.autoUpdateExisting ? '开' : '关'}
              </button>

              <button
                className={`tl-btn ${timeline.autoKey ? 'tl-btn-autokey-on' : ''}`}
                onClick={() => onChangeTimeline((p) => ({ ...p, autoKey: !p.autoKey }))}
                title="在任意空白时间点改动参数自动打新关键帧"
              >
                <span className={`autokey-dot ${timeline.autoKey ? 'on' : ''}`} />
                自动打新帧: {timeline.autoKey ? '开' : '关'}
              </button>

              {totalKfs > 0 && (
                <button
                  className="tl-btn tl-btn-del"
                  onClick={onClearAllKeyframes}
                  title="清空全部关键帧"
                >
                  清关键帧
                </button>
              )}

              <select
                className="tl-select"
                value={timeline.easing}
                onChange={(e) =>
                  onChangeTimeline((p) => ({ ...p, easing: e.target.value as EasingMode }))
                }
                title="多关键帧过渡曲线"
              >
                <option value="spline">样条贯穿 (丝滑推荐)</option>
                <option value="ease-in-out">分段缓入缓出</option>
                <option value="linear">匀速线性</option>
                <option value="hold">阶跃定格</option>
              </select>
            </div>
          </div>
        )
      )}

      {/* Row 3: Premiere Pro Multi-Track Workspace (Fixed Track Headers + Horizontally Zoomable Track Canvas) */}
      <div className="tl-tracks-wrap" onWheel={handleTrackWheel}>
        {/* Left Fixed Track Labels Column */}
        <div className="tl-labels">
          <div className="tl-label-ruler">
            <span>轨道 / 素材</span>
            <span className="tl-hint-keys">{tool === 'razor' ? 'C 剃刀' : 'A 选择'}</span>
          </div>

          {mediaTracks.map((tr) => {
            const trClips = getTrackClips(clips, tr.id);
            const isSelectedActor = !tr.isBg && tr.id === activeActorId;
            return (
              <div
                key={tr.id}
                className={`tl-label-row tl-label-media ${isSelectedActor ? 'active-actor' : ''}`}
                onClick={() => !tr.isBg && onSelectActor(tr.id)}
                title={`${tr.badge} ${tr.name}（${trClips.length} 段素材）`}
              >
                <span className="tl-track-title">
                  <span className="tl-track-badge" style={{ background: tr.color.badge }}>
                    {tr.badge}
                  </span>
                  <span className="tl-track-name">{tr.name}</span>
                </span>
                <span className="tl-track-mini-btns">
                  <button
                    className="tl-mini-icon"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSplitAtPlayhead(false, tr.id);
                    }}
                    title={`在红线处切分 ${tr.badge} 轨道`}
                  >
                    <Scissors size={10} />
                  </button>
                  <button
                    className="tl-mini-icon"
                    onClick={(e) => {
                      e.stopPropagation();
                      onResetTrackClips(tr.id);
                    }}
                    title={`重置 ${tr.badge} 轨道为完整单段`}
                  >
                    <RotateCcw size={10} />
                  </button>
                </span>
              </div>
            );
          })}

          {showKeyframes && (
            <>
              {sceneSolve && sceneSolve.keyframes.length >= 2 && (
                <div className="tl-label-row tl-label-track">
                  <span>COLMAP 3D ({sceneSolve.motionType === '6dof' ? '6DoF' : '3DoF'})</span>
                  {onToggleSceneSolve && (
                    <button
                      className="tl-sync-btn"
                      onClick={onToggleSceneSolve}
                      title="快速开关 COLMAP 3D 相机接管以对比效果"
                    >
                      {sceneSolve.enabled ? '开' : '关'}
                    </button>
                  )}
                </div>
              )}
              <div className="tl-label-row tl-label-cam">
                <span>
                  {colmapActive ? '前景遮罩' : '背景透视'} ({timeline.cameraKeyframes.length})
                </span>
                {timeline.cameraKeyframes.length >= 2 && (
                  <button
                    className="tl-sync-btn"
                    onClick={() => onSyncTrackToAllKeyframes('camera')}
                    title="将当前背景透视参数一键同步覆盖到全部背景关键帧"
                  >
                    同步
                  </button>
                )}
              </div>
              <div className="tl-label-row tl-label-char">
                <span>人物走位 ({timeline.characterKeyframes.length})</span>
                {timeline.characterKeyframes.length >= 2 && (
                  <button
                    className="tl-sync-btn"
                    onClick={() => onSyncTrackToAllKeyframes('character')}
                    title="将当前角色站位与姿态一键同步覆盖到全部人物关键帧"
                  >
                    同步
                  </button>
                )}
              </div>
              <div className="tl-label-row tl-label-light">
                <span>光影调色 ({timeline.lightingKeyframes.length})</span>
                {timeline.lightingKeyframes.length >= 2 && (
                  <button
                    className="tl-sync-btn"
                    onClick={() => onSyncTrackToAllKeyframes('lighting')}
                    title="将当前光影调色参数一键同步覆盖到全部光影关键帧"
                  >
                    同步
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        {/* Right Zoomable & Scrollable Track Lanes */}
        <div ref={scrollWrapRef} className="tl-scroll-viewport">
          <div
            ref={trackAreaRef}
            className={`tl-scrub-area ${tool === 'razor' ? 'mode-razor' : ''}`}
            style={{ width: `${tlZoom * 100}%` }}
            onPointerDown={handleScrubDown}
            onPointerLeave={() => setRazorHover(null)}
          >
            {/* Interactive Time Ruler */}
            <div className="tl-ruler-lane">
              {rulerTicks.map((tk, i) => {
                const leftPct = (tk.t / durationSec) * 100;
                return (
                  <div
                    key={i}
                    className={`tl-ruler-tick ${tk.major ? 'major' : 'minor'}`}
                    style={{ left: `${leftPct}%` }}
                  >
                    {tk.major && leftPct <= 97 && (
                      <span className="tl-ruler-label">{formatRulerTick(tk.t)}</span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Media Clip Tracks (V2/V3... Actors + V1 Background) */}
            {mediaTracks.map((tr) => {
              const trClips = getTrackClips(clips, tr.id);
              const srcDur = sourceDurationByTrack[tr.id];
              return (
                <div
                  key={tr.id}
                  className={`tl-track-lane tl-media-lane ${!tr.visible ? 'track-muted' : ''}`}
                  onPointerMove={(e) => {
                    if (tool !== 'razor') return;
                    const raw = clientXToRawTime(e.clientX);
                    const snapped = computeSnappedTime(
                      raw,
                      collectSnapTargets(),
                      getSnapThresholdSec(),
                      snapEnabled
                    );
                    setRazorHover({ trackId: tr.id, time: snapToFrame(snapped.time, fps) });
                  }}
                >
                  {trClips.map((clip) => {
                    const leftPct = (clip.start / durationSec) * 100;
                    const widthPct = Math.max(0.4, ((clip.end - clip.start) / durationSec) * 100);
                    const clipDur = Math.max(0.04, clip.end - clip.start);
                    const isSel = clip.id === selectedClipId;
                    const fadeInPct = Math.min(50, (clip.fadeInSec / clipDur) * 100);
                    const fadeOutPct = Math.min(50, (clip.fadeOutSec / clipDur) * 100);
                    const exceedsSrc = Boolean(
                      tr.isVideo && srcDur && clip.sourceIn + clipDur * clip.speed > srcDur + 0.05
                    );

                    return (
                      <div
                        key={clip.id}
                        className={`tl-clip-block ${isSel ? 'selected' : ''} ${
                          !clip.enabled ? 'disabled' : ''
                        }`}
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          background: tr.color.bg,
                          borderColor: isSel ? '#facc15' : tr.color.border,
                          color: tr.color.text,
                        }}
                        title={`${clip.name} · ${clip.start.toFixed(2)}s ~ ${clip.end.toFixed(
                          2
                        )}s (${clipDur.toFixed(2)}s)${
                          tr.isVideo
                            ? ` · 源入点 ${clip.sourceIn.toFixed(2)}s · ${clip.speed}×`
                            : ''
                        } · 拖拽移动 / 拖两端裁切 / Alt+拖滑移入点`}
                        onPointerDown={(e) => handleClipBodyPointerDown(clip, e)}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          onSeek(clip.start);
                        }}
                      >
                        {/* Fade-In / Fade-Out visual ramps */}
                        {fadeInPct > 0.5 && (
                          <div
                            className="tl-clip-fade tl-clip-fade-in"
                            style={{ width: `${fadeInPct}%` }}
                          />
                        )}
                        {fadeOutPct > 0.5 && (
                          <div
                            className="tl-clip-fade tl-clip-fade-out"
                            style={{ width: `${fadeOutPct}%` }}
                          />
                        )}

                        <div className="tl-clip-content">
                          <span className="tl-clip-title">{clip.name}</span>
                          <span className="tl-clip-meta">
                            {clipDur.toFixed(1)}s
                            {tr.isVideo && clip.speed !== 1 ? ` · ${clip.speed}×` : ''}
                            {tr.isVideo && clip.sourceIn > 0.02
                              ? ` · 入${clip.sourceIn.toFixed(1)}s`
                              : ''}
                            {exceedsSrc ? (clip.loop ? ' ↻' : ' ⏸') : ''}
                            {!clip.enabled ? ' [禁用]' : ''}
                          </span>
                        </div>

                        {/* Premiere Left & Right Edge Trim Handles */}
                        {tool === 'select' && (
                          <>
                            <div
                              className="tl-clip-handle left"
                              title="左右拖拽裁切左边界（自动保持视频帧对齐）"
                              onPointerDown={(e) => handleClipTrimPointerDown(clip, 'left', e)}
                            />
                            <div
                              className="tl-clip-handle right"
                              title="左右拖拽裁切右边界"
                              onPointerDown={(e) => handleClipTrimPointerDown(clip, 'right', e)}
                            />
                            <div
                              className="tl-fade-knob left"
                              title={`拖拽设置淡入时长（当前 ${clip.fadeInSec.toFixed(2)}s）`}
                              onPointerDown={(e) => handleFadePointerDown(clip, 'in', e)}
                            />
                            <div
                              className="tl-fade-knob right"
                              title={`拖拽设置淡出时长（当前 ${clip.fadeOutSec.toFixed(2)}s）`}
                              onPointerDown={(e) => handleFadePointerDown(clip, 'out', e)}
                            />
                          </>
                        )}
                      </div>
                    );
                  })}

                  {/* Razor cut hover indicator on hovered track */}
                  {tool === 'razor' && razorHover && razorHover.trackId === tr.id && (
                    <div
                      className="tl-razor-guide"
                      style={{ left: `${(razorHover.time / durationSec) * 100}%` }}
                    />
                  )}
                </div>
              );
            })}

            {/* Collapsible Keyframe Lanes */}
            {showKeyframes && (
              <>
                {sceneSolve && sceneSolve.keyframes.length >= 2 && (
                  <div
                    className={`tl-track-lane tl-motion-lane ${sceneSolve.enabled ? '' : 'disabled'}`}
                    title={`COLMAP 全局 3D 相机轨：已注册 ${sceneSolve.registeredCount}/${sceneSolve.totalKeyframes} 关键帧 · 焦距 ${sceneSolve.focal35mm.toFixed(
                      1
                    )}mm`}
                  >
                    <span
                      className={`tl-motion-seg ${
                        sceneSolve.motionType === '6dof'
                          ? 'tl-motion-ground-lock'
                          : 'tl-motion-rotation-relay'
                      }`}
                      style={{
                        left: `${Math.max(0, (sceneSolve.keyframes[0][0] / durationSec) * 100)}%`,
                        width: `${Math.min(
                          100,
                          ((sceneSolve.keyframes[sceneSolve.keyframes.length - 1][0] -
                            sceneSolve.keyframes[0][0]) /
                            durationSec) *
                            100
                        )}%`,
                      }}
                    />
                    {sceneSolve.keyframes.map((kf, idx) => (
                      <span
                        key={idx}
                        className="tl-sfm-dot"
                        style={{
                          left: `${Math.max(0, Math.min(100, (kf[0] / durationSec) * 100))}%`,
                        }}
                      />
                    ))}
                  </div>
                )}

                <div className="tl-track-lane">
                  {timeline.cameraKeyframes.map((kf) => {
                    const leftPct = (kf.time / durationSec) * 100;
                    const isNear = Math.abs(kf.time - currentTime) <= eps;
                    return (
                      <button
                        key={kf.id}
                        className={`kf-diamond kf-cam ${isNear ? 'active' : ''}`}
                        style={{ left: `${leftPct}%` }}
                        title={`背景透视 @ ${kf.time.toFixed(2)}s（点击跳转 / 左右拖拽改时间）`}
                        onPointerDown={(e) => handleKeyframePointerDown('camera', kf.id, kf.time, e)}
                      />
                    );
                  })}
                </div>

                <div className="tl-track-lane">
                  {timeline.characterKeyframes.map((kf) => {
                    const leftPct = (kf.time / durationSec) * 100;
                    const isNear = Math.abs(kf.time - currentTime) <= eps;
                    const isOpacityOnly = kf.kind === 'opacity';
                    const primaryOp = Math.round(
                      (kf.actors?.[0]?.transform.opacity ?? kf.character.opacity ?? 1) * 100
                    );
                    return (
                      <button
                        key={kf.id}
                        className={`kf-diamond ${isOpacityOnly ? 'kf-char-opacity' : 'kf-char'} ${
                          isNear ? 'active' : ''
                        }`}
                        style={{ left: `${leftPct}%` }}
                        title={
                          isOpacityOnly
                            ? `人物透明度 (${primaryOp}%) @ ${kf.time.toFixed(2)}s`
                            : `人物走位与透明度 (${primaryOp}%) @ ${kf.time.toFixed(2)}s`
                        }
                        onPointerDown={(e) =>
                          handleKeyframePointerDown('character', kf.id, kf.time, e)
                        }
                      />
                    );
                  })}
                </div>

                <div className="tl-track-lane">
                  {timeline.lightingKeyframes.map((kf) => {
                    const leftPct = (kf.time / durationSec) * 100;
                    const isNear = Math.abs(kf.time - currentTime) <= eps;
                    return (
                      <button
                        key={kf.id}
                        className={`kf-diamond kf-light ${isNear ? 'active' : ''}`}
                        style={{ left: `${leftPct}%` }}
                        title={`光影调色 @ ${kf.time.toFixed(2)}s（点击跳转 / 左右拖拽改时间）`}
                        onPointerDown={(e) =>
                          handleKeyframePointerDown('lighting', kf.id, kf.time, e)
                        }
                      />
                    );
                  })}
                </div>
              </>
            )}

            {/* Magnetic Snap Vertical Guide */}
            {snapGuideTime !== null && (
              <div
                className="tl-snap-guide"
                style={{ left: `${Math.max(0, Math.min(100, (snapGuideTime / durationSec) * 100))}%` }}
              />
            )}

            {/* Unified Playhead Line (driven via ref at 60fps during playback!) */}
            <div ref={playheadRef} className="tl-playhead" style={{ left: `${pct}%` }}>
              <div className="tl-playhead-head" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
