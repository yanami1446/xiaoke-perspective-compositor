import type { ActorItem, TimelineClip } from '../types';

export const BG_TRACK_ID = 'bg';

function roundTime(t: number): number {
  return Number(Math.max(0, t).toFixed(4));
}

export function snapToFrame(t: number, fps: number): number {
  const safeFps = Math.max(1, fps);
  return roundTime(Math.round(Math.max(0, t) * safeFps) / safeFps);
}

export function createTimelineClip(
  trackId: string,
  name: string,
  start: number,
  end: number,
  overrides: Partial<TimelineClip> = {}
): TimelineClip {
  const safeStart = roundTime(Math.max(0, start));
  const safeEnd = roundTime(Math.max(safeStart + 0.04, end));
  return {
    id: `clip_${trackId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    trackId,
    name,
    start: safeStart,
    end: safeEnd,
    sourceIn: 0,
    speed: 1,
    loop: true,
    enabled: true,
    opacity: 1,
    fadeInSec: 0,
    fadeOutSec: 0,
    ...overrides,
  };
}

export function normalizeTimelineClip(raw: Partial<TimelineClip>, fallbackDur: number): TimelineClip {
  const start = roundTime(Math.max(0, Number(raw.start) || 0));
  const end = roundTime(Math.max(start + 0.04, Number(raw.end) || Math.max(start + 0.5, fallbackDur)));
  const dur = Math.max(0.04, end - start);
  const fadeIn = Math.max(0, Math.min(dur * 0.5, Number(raw.fadeInSec) || 0));
  const fadeOut = Math.max(0, Math.min(dur * 0.5, Number(raw.fadeOutSec) || 0));
  return {
    id: raw.id || `clip_${raw.trackId || BG_TRACK_ID}_${Math.random().toString(36).slice(2, 7)}`,
    trackId: raw.trackId || BG_TRACK_ID,
    name: raw.name || (raw.trackId === BG_TRACK_ID ? '实拍背景' : '立牌素材'),
    start,
    end,
    sourceIn: roundTime(Math.max(0, Number(raw.sourceIn) || 0)),
    speed: Math.max(0.1, Math.min(8, Number(raw.speed) || 1)),
    loop: raw.loop !== false,
    enabled: raw.enabled !== false,
    opacity: Math.max(0, Math.min(1, raw.opacity === undefined ? 1 : Number(raw.opacity))),
    fadeInSec: roundTime(fadeIn),
    fadeOutSec: roundTime(fadeOut),
  };
}

export function createDefaultClipsForScene(
  durationSec: number,
  bgName: string,
  actors: Pick<ActorItem, 'id' | 'name'>[]
): TimelineClip[] {
  const dur = Math.max(0.5, durationSec);
  const clips: TimelineClip[] = [
    createTimelineClip(BG_TRACK_ID, bgName || '实拍背景', 0, dur, { id: 'clip_bg_default' }),
  ];
  for (const a of actors) {
    clips.push(
      createTimelineClip(a.id, a.name || '立牌', 0, dur, { id: `clip_${a.id}_default` })
    );
  }
  return clips;
}

/**
 * Returns sorted clips belonging to a single track.
 */
export function getTrackClips(clips: TimelineClip[] | undefined, trackId: string): TimelineClip[] {
  if (!clips || clips.length === 0) return [];
  return clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
}

/**
 * Finds the active enabled clip covering `timelineTime` on `trackId`.
 * Uses [start, end) semantics, except when `timelineTime` sits right on the end of the last clip
 * (within half-frame tolerance) so scrubbing to durationSec doesn't blink black!
 */
export function findActiveClipAtTime(
  clips: TimelineClip[] | undefined,
  trackId: string,
  timelineTime: number,
  timelineDurationSec = 0
): TimelineClip | null {
  const trackClips = getTrackClips(clips, trackId);
  if (trackClips.length === 0) return null;
  const eps = 1e-4;
  for (let i = 0; i < trackClips.length; i++) {
    const c = trackClips[i];
    if (!c.enabled) continue;
    const isEndInclusive =
      i === trackClips.length - 1 ||
      (timelineDurationSec > 0 && Math.abs(c.end - timelineDurationSec) < 0.02);
    if (timelineTime >= c.start - eps && (isEndInclusive ? timelineTime <= c.end + eps : timelineTime < c.end - eps)) {
      return c;
    }
  }
  return null;
}

/**
 * Maps timeline time inside a clip to the underlying source media timestamp (in seconds).
 */
export function computeClipMediaTime(
  clip: TimelineClip,
  timelineTime: number,
  sourceDurationSec?: number
): number {
  const localElapsed = Math.max(0, timelineTime - clip.start);
  const raw = Math.max(0, clip.sourceIn + localElapsed * Math.max(0.1, clip.speed));
  if (sourceDurationSec && Number.isFinite(sourceDurationSec) && sourceDurationSec > 0.01) {
    const maxValid = Math.max(0, sourceDurationSec - 0.002);
    if (clip.loop) {
      const wrapped = ((raw % sourceDurationSec) + sourceDurationSec) % sourceDurationSec;
      return Math.min(maxValid, wrapped);
    }
    return Math.min(maxValid, raw);
  }
  return raw;
}

/**
 * Computes effective clip opacity multiplier including smooth fade-in and fade-out ramps.
 */
export function computeClipEffectiveOpacity(clip: TimelineClip, timelineTime: number): number {
  if (!clip.enabled) return 0;
  let mul = Math.max(0, Math.min(1, clip.opacity));
  if (mul <= 0.001) return 0;
  const elapsed = Math.max(0, timelineTime - clip.start);
  const remaining = Math.max(0, clip.end - timelineTime);
  if (clip.fadeInSec > 0.005 && elapsed < clip.fadeInSec) {
    const u = Math.max(0, Math.min(1, elapsed / clip.fadeInSec));
    mul *= u * u * (3 - 2 * u);
  }
  if (clip.fadeOutSec > 0.005 && remaining < clip.fadeOutSec) {
    const u = Math.max(0, Math.min(1, remaining / clip.fadeOutSec));
    mul *= u * u * (3 - 2 * u);
  }
  return mul;
}

/**
 * Splits a single clip at `cutTime`, preserving exact continuous sourceIn across the cut!
 */
export function splitClipAtTime(
  clips: TimelineClip[],
  clipId: string,
  cutTime: number,
  fps: number,
  sourceDurationByTrack?: Record<string, number | undefined>
): { clips: TimelineClip[]; createdRightId: string | null } {
  const target = clips.find((c) => c.id === clipId);
  if (!target) return { clips, createdRightId: null };

  const minSeg = Math.max(0.04, 1 / Math.max(1, fps));
  const snappedCut = snapToFrame(cutTime, fps);
  if (snappedCut <= target.start + minSeg * 0.8 || snappedCut >= target.end - minSeg * 0.8) {
    return { clips, createdRightId: null };
  }

  const leftDur = snappedCut - target.start;
  const rightDur = target.end - snappedCut;
  const srcDur = sourceDurationByTrack?.[target.trackId];
  let rightSourceIn = target.sourceIn + leftDur * target.speed;
  if (srcDur && srcDur > 0.01 && target.loop) {
    rightSourceIn = ((rightSourceIn % srcDur) + srcDur) % srcDur;
  } else if (srcDur && srcDur > 0.01) {
    rightSourceIn = Math.min(Math.max(0, srcDur - 0.01), rightSourceIn);
  }

  const leftClip: TimelineClip = {
    ...target,
    end: roundTime(snappedCut),
    fadeInSec: Math.min(target.fadeInSec, leftDur * 0.5),
    fadeOutSec: 0,
  };
  const rightId = `clip_${target.trackId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const rightClip: TimelineClip = {
    ...target,
    id: rightId,
    start: roundTime(snappedCut),
    end: target.end,
    sourceIn: roundTime(rightSourceIn),
    fadeInSec: 0,
    fadeOutSec: Math.min(target.fadeOutSec, rightDur * 0.5),
  };

  const next = clips
    .flatMap((c) => (c.id === clipId ? [leftClip, rightClip] : [c]))
    .sort((a, b) => (a.trackId === b.trackId ? a.start - b.start : 0));

  return { clips: next, createdRightId: rightId };
}

/**
 * Splits every clip matching `filter` (or all clips) straddling `cutTime` (Premiere Ctrl+K / Ctrl+Shift+K).
 */
export function splitAllClipsAtTime(
  clips: TimelineClip[],
  cutTime: number,
  fps: number,
  options?: {
    onlyClipId?: string | null;
    trackIds?: string[];
    sourceDurationByTrack?: Record<string, number | undefined>;
  }
): { clips: TimelineClip[]; splitCount: number; lastCreatedId: string | null } {
  const minSeg = Math.max(0.04, 1 / Math.max(1, fps));
  const snappedCut = snapToFrame(cutTime, fps);

  const candidateIds = clips
    .filter((c) => {
      if (options?.onlyClipId && c.id !== options.onlyClipId) return false;
      if (options?.trackIds && !options.trackIds.includes(c.trackId)) return false;
      return snappedCut > c.start + minSeg * 0.8 && snappedCut < c.end - minSeg * 0.8;
    })
    .map((c) => c.id);

  let cur = clips;
  let splitCount = 0;
  let lastCreatedId: string | null = null;
  for (const id of candidateIds) {
    const res = splitClipAtTime(cur, id, snappedCut, fps, options?.sourceDurationByTrack);
    if (res.createdRightId) {
      cur = res.clips;
      splitCount++;
      lastCreatedId = res.createdRightId;
    }
  }
  return { clips: cur, splitCount, lastCreatedId };
}

/**
 * Trims left or right edge of a clip without overlapping neighbors on the same track.
 * Trimming the left edge automatically shifts `sourceIn` by delta * speed so content stays frame-locked!
 */
export function trimClipEdge(
  clips: TimelineClip[],
  clipId: string,
  edge: 'left' | 'right',
  rawNewTime: number,
  fps: number,
  timelineDurationSec: number,
  isVideoTrack: boolean,
  sourceDurationSec?: number
): TimelineClip[] {
  const target = clips.find((c) => c.id === clipId);
  if (!target) return clips;

  const minSeg = Math.max(0.05, 1 / Math.max(1, fps));
  const siblings = getTrackClips(clips, target.trackId);
  const idx = siblings.findIndex((c) => c.id === clipId);
  const prevSibling = idx > 0 ? siblings[idx - 1] : null;
  const nextSibling = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;

  const snapped = snapToFrame(rawNewTime, fps);

  if (edge === 'left') {
    let minStart = prevSibling ? prevSibling.end : 0;
    // For non-looping video clips, don't trim left past sourceIn == 0
    if (isVideoTrack && !target.loop) {
      const maxPullLeft = target.sourceIn / Math.max(0.1, target.speed);
      minStart = Math.max(minStart, target.start - maxPullLeft);
    }
    const maxStart = target.end - minSeg;
    const clampedStart = roundTime(Math.max(minStart, Math.min(maxStart, snapped)));
    const deltaTimeline = clampedStart - target.start;
    let nextSourceIn = target.sourceIn + deltaTimeline * target.speed;
    if (isVideoTrack && sourceDurationSec && sourceDurationSec > 0.01 && target.loop) {
      nextSourceIn = ((nextSourceIn % sourceDurationSec) + sourceDurationSec) % sourceDurationSec;
    } else {
      nextSourceIn = Math.max(0, nextSourceIn);
    }
    const nextDur = Math.max(minSeg, target.end - clampedStart);
    return clips.map((c) =>
      c.id === clipId
        ? {
            ...c,
            start: clampedStart,
            sourceIn: isVideoTrack ? roundTime(nextSourceIn) : 0,
            fadeInSec: Math.min(c.fadeInSec, roundTime(nextDur * 0.5)),
            fadeOutSec: Math.min(c.fadeOutSec, roundTime(nextDur * 0.5)),
          }
        : c
    );
  } else {
    const minEnd = target.start + minSeg;
    let maxEnd = nextSibling ? nextSibling.start : Math.max(timelineDurationSec, target.end);
    maxEnd = Math.max(minEnd, maxEnd);
    const clampedEnd = roundTime(Math.max(minEnd, Math.min(maxEnd, snapped)));
    const nextDur = Math.max(minSeg, clampedEnd - target.start);
    return clips.map((c) =>
      c.id === clipId
        ? {
            ...c,
            end: clampedEnd,
            fadeInSec: Math.min(c.fadeInSec, roundTime(nextDur * 0.5)),
            fadeOutSec: Math.min(c.fadeOutSec, roundTime(nextDur * 0.5)),
          }
        : c
    );
  }
}

/**
 * Moves a clip horizontally on its track while preventing overlaps with neighbor clips.
 * Allows sliding over other clips if dragged cleanly into an open gap that fits!
 */
export function moveClip(
  clips: TimelineClip[],
  clipId: string,
  rawNewStart: number,
  fps: number,
  timelineDurationSec: number
): TimelineClip[] {
  const target = clips.find((c) => c.id === clipId);
  if (!target) return clips;

  const clipDur = Math.max(0.05, target.end - target.start);
  const maxStart = Math.max(0, timelineDurationSec - clipDur);
  let desiredStart = roundTime(Math.max(0, Math.min(maxStart, snapToFrame(rawNewStart, fps))));
  const others = getTrackClips(clips, target.trackId).filter((c) => c.id !== clipId);

  const overlapsAny = (s: number, e: number) =>
    others.some((o) => s < o.end - 1e-4 && e > o.start + 1e-4);

  if (overlapsAny(desiredStart, desiredStart + clipDur)) {
    // Collect candidate flush positions against all sibling edges + 0 + maxStart
    const candidates: number[] = [0, maxStart];
    for (const o of others) {
      candidates.push(roundTime(o.start - clipDur));
      candidates.push(roundTime(o.end));
    }
    const valid = candidates.filter(
      (s) => s >= -1e-4 && s <= maxStart + 1e-4 && !overlapsAny(Math.max(0, s), Math.max(0, s) + clipDur)
    );
    if (valid.length === 0) return clips;
    valid.sort((a, b) => Math.abs(a - desiredStart) - Math.abs(b - desiredStart));
    desiredStart = roundTime(Math.max(0, Math.min(maxStart, valid[0])));
  }

  const desiredEnd = roundTime(desiredStart + clipDur);
  return clips.map((c) =>
    c.id === clipId ? { ...c, start: desiredStart, end: desiredEnd } : c
  );
}

/**
 * Deletes a clip. When `ripple` is true, pulls all later clips on the SAME track left by clip duration!
 */
export function deleteClip(
  clips: TimelineClip[],
  clipId: string,
  ripple: boolean
): TimelineClip[] {
  const target = clips.find((c) => c.id === clipId);
  if (!target) return clips;
  const gapDur = Math.max(0, target.end - target.start);
  const remaining = clips.filter((c) => c.id !== clipId);
  if (!ripple) return remaining;

  return remaining.map((c) => {
    if (c.trackId !== target.trackId || c.start < target.end - 1e-4) return c;
    return {
      ...c,
      start: roundTime(Math.max(0, c.start - gapDur)),
      end: roundTime(Math.max(0.05, c.end - gapDur)),
    };
  });
}

/**
 * Duplicates a clip immediately after its end (or next open slot), returning updated clips and optional new durationSec.
 */
export function duplicateClip(
  clips: TimelineClip[],
  clipId: string,
  timelineDurationSec: number
): { clips: TimelineClip[]; newClipId: string | null; newDurationSec: number } {
  const target = clips.find((c) => c.id === clipId);
  if (!target) return { clips, newClipId: null, newDurationSec: timelineDurationSec };

  const dur = Math.max(0.05, target.end - target.start);
  const siblings = getTrackClips(clips, target.trackId);
  // Find first non-overlapping slot starting at target.end
  let candidateStart = target.end;
  for (const s of siblings) {
    if (s.end <= candidateStart + 1e-4) continue;
    if (candidateStart + dur <= s.start + 1e-4) break;
    candidateStart = s.end;
  }

  const newStart = roundTime(candidateStart);
  const newEnd = roundTime(newStart + dur);
  const newClip = createTimelineClip(target.trackId, target.name, newStart, newEnd, {
    sourceIn: target.sourceIn,
    speed: target.speed,
    loop: target.loop,
    enabled: target.enabled,
    opacity: target.opacity,
    fadeInSec: target.fadeInSec,
    fadeOutSec: target.fadeOutSec,
  });

  const newDurationSec = Math.max(timelineDurationSec, Math.min(300, Math.ceil(newEnd * 2) / 2));
  return {
    clips: [...clips, newClip],
    newClipId: newClip.id,
    newDurationSec,
  };
}

/**
 * Magnetic snapping helper (Premiere Pro Snap 'S' magnet):
 * Snaps `rawTime` to the closest target (playhead, clip edges, keyframes, 0, duration) within `thresholdSec`.
 */
export function computeSnappedTime(
  rawTime: number,
  snapTargets: number[],
  thresholdSec: number,
  enabled: boolean
): { time: number; snappedTo: number | null } {
  if (!enabled || snapTargets.length === 0 || thresholdSec <= 0) {
    return { time: rawTime, snappedTo: null };
  }
  let bestDist = thresholdSec;
  let bestTarget: number | null = null;
  for (const target of snapTargets) {
    const d = Math.abs(rawTime - target);
    if (d <= bestDist) {
      bestDist = d;
      bestTarget = target;
    }
  }
  return bestTarget !== null
    ? { time: bestTarget, snappedTo: bestTarget }
    : { time: rawTime, snappedTo: null };
}

/**
 * Clips existing timeline clips cleanly when user shortens total timeline durationSec.
 */
export function clampClipsToDuration(clips: TimelineClip[], maxDurationSec: number): TimelineClip[] {
  const result: TimelineClip[] = [];
  for (const c of clips) {
    if (c.start >= maxDurationSec - 0.02) continue;
    const end = Math.min(maxDurationSec, c.end);
    if (end - c.start < 0.04) continue;
    const dur = end - c.start;
    result.push({
      ...c,
      end: roundTime(end),
      fadeInSec: Math.min(c.fadeInSec, roundTime(dur * 0.5)),
      fadeOutSec: Math.min(c.fadeOutSec, roundTime(dur * 0.5)),
    });
  }
  return result;
}
