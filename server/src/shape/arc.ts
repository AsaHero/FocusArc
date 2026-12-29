/**
 * Day-arc geometry, shared by the server (Telegram report image) and the
 * client (the live `DayArc` component, via the `@shape` Vite alias).
 *
 * Pure and dependency-free on purpose: spans and the current time go in, a
 * list of blocks comes out. Anything that draws a day must take block
 * positions and heights from here so the picture and the screen never drift.
 *
 * Angles follow canvas/SVG conventions: radians, clockwise, y pointing down.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** The arc spans 270°, opening at the bottom. */
export const ARC_SWEEP = 1.5 * Math.PI;
/** Local hour at the arc's start: 06:00 sits bottom-left, 06:00 next day bottom-right. */
export const ANCHOR_HOUR = 6;
/** A block reaches full height at this duration; longer blocks are capped. */
export const FULL_HEIGHT_MS = 3 * HOUR_MS;

/** Block thickness as a share of the arc's inner radius: flat base + raised part. */
export const BASE_RATIO = 14 / 318;
export const RISE_RATIO = 70 / 318;

/** Narrowest a block is drawn, as a share of the window (~0.006 rad on 270°). */
export const MIN_BLOCK_FRAC = 0.006 / ARC_SWEEP;

export interface ArcSpan {
  startTs: number; // epoch ms
  endTs: number | null; // epoch ms; null while the span is still open
  approx?: boolean; // estimated (backfilled or hand-edited), not measured
}

export interface ArcBlock {
  /** Position in day order among the day's spans. */
  index: number;
  startTs: number;
  /** Real end; an open span ends at `now`. */
  endTs: number;
  durMs: number;
  /** Start and end as shares of the 24h window (0…1), clipped to it. */
  from: number;
  to: number;
  /** 0…1 — grows linearly with duration, full at FULL_HEIGHT_MS. */
  height: number;
  longest: boolean;
  approx: boolean;
  open: boolean;
}

export interface ArcTick {
  /** Share of the window, 0…1. */
  at: number;
  /** Zero-padded local hour, e.g. "06". */
  label: string;
}

export interface ArcLayout {
  windowStart: number;
  windowEnd: number;
  /** Blocks visible inside the window, in day order. */
  blocks: ArcBlock[];
  ticks: ArcTick[];
  /** Index into `blocks` of the longest block, or -1 when there is none. */
  longest: number;
  /** Where `now` falls on the window (0…1), or null when it is outside. */
  nowAt: number | null;
  // Facts about the whole day — they count spans outside the window too.
  count: number;
  totalMs: number;
  longestMs: number;
  firstStartTs: number | null;
  lastEndTs: number | null;
}

/**
 * Lay a focus day out on its 24h window.
 *
 * `anchorTs` is 06:00 local on the focus day's date. The window normally runs
 * anchor → anchor + 24h; a day that began before 06:00 moves the window back
 * to the whole hour at or before its first block so the start is never cut.
 * Work past the window's end is clipped.
 */
export function layoutDay(spans: ArcSpan[], anchorTs: number, now: number): ArcLayout {
  const clean = spans
    .map((s) => ({
      startTs: s.startTs,
      endTs: s.endTs ?? now,
      approx: s.approx === true,
      open: s.endTs == null,
    }))
    .filter((s) => s.endTs > s.startTs)
    .sort((a, b) => a.startTs - b.startTs);

  const firstStartTs = clean.length ? clean[0].startTs : null;
  const lastEndTs = clean.length ? Math.max(...clean.map((s) => s.endTs)) : null;

  const hoursEarly =
    firstStartTs != null && firstStartTs < anchorTs
      ? Math.ceil((anchorTs - firstStartTs) / HOUR_MS)
      : 0;
  const windowStart = anchorTs - hoursEarly * HOUR_MS;
  const windowEnd = windowStart + DAY_MS;
  const frac = (t: number) => (t - windowStart) / DAY_MS;

  // Longest by real duration; the earlier span wins a tie.
  let longestIdx = -1;
  clean.forEach((s, i) => {
    if (longestIdx < 0 || s.endTs - s.startTs > clean[longestIdx].endTs - clean[longestIdx].startTs) {
      longestIdx = i;
    }
  });

  const blocks: ArcBlock[] = [];
  let longest = -1;
  clean.forEach((s, i) => {
    const from = Math.max(0, frac(s.startTs));
    const end = Math.min(1, frac(s.endTs));
    if (end <= 0 || from >= 1) return; // entirely outside the window
    const durMs = s.endTs - s.startTs;
    if (i === longestIdx) longest = blocks.length;
    blocks.push({
      index: i,
      startTs: s.startTs,
      endTs: s.endTs,
      durMs,
      from,
      to: Math.min(1, Math.max(end, from + MIN_BLOCK_FRAC)),
      height: Math.min(1, durMs / FULL_HEIGHT_MS),
      longest: i === longestIdx,
      approx: s.approx,
      open: s.open,
    });
  });

  const startHour = (((ANCHOR_HOUR - hoursEarly) % 24) + 24) % 24;
  const ticks: ArcTick[] = [0, 1, 2, 3, 4].map((i) => ({
    at: i / 4,
    label: String((startHour + i * 6) % 24).padStart(2, "0"),
  }));

  const nowFrac = frac(now);
  return {
    windowStart,
    windowEnd,
    blocks,
    ticks,
    longest,
    nowAt: nowFrac >= 0 && nowFrac <= 1 ? nowFrac : null,
    count: clean.length,
    totalMs: clean.reduce((n, s) => n + (s.endTs - s.startTs), 0),
    longestMs: longestIdx >= 0 ? clean[longestIdx].endTs - clean[longestIdx].startTs : 0,
    firstStartTs,
    lastEndTs,
  };
}

/**
 * Angle of a window share on an arc of the given sweep, centred on straight up.
 * With the default 270° sweep, 0 lands bottom-left and 1 bottom-right.
 */
export function arcAngle(frac: number, sweep: number = ARC_SWEEP): number {
  return 1.5 * Math.PI - sweep / 2 + Math.min(1, Math.max(0, frac)) * sweep;
}

/** Radial thickness of a block on an arc of inner radius `rin`. `raise` 0 = flat, 1 = full. */
export function blockThickness(height: number, rin: number, raise: number = 1): number {
  return rin * (BASE_RATIO + raise * height * RISE_RATIO);
}

/**
 * "10h", "13.6h" — the day's total in the arc's centre: hours with one decimal,
 * a trailing ".0" trimmed. Under an hour it reads in minutes ("35m", "0m").
 */
export function totalLabel(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const s = (ms / HOUR_MS).toFixed(1);
  return `${s.endsWith(".0") ? s.slice(0, -2) : s}h`;
}

/** "2h 7m", "35m" — one block's duration, rounded to the minute. */
export function durationLabel(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

/** "9 blocks" / "1 block". */
export function blocksLabel(n: number): string {
  return `${n} ${n === 1 ? "block" : "blocks"}`;
}
