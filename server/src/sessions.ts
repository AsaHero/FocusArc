import { DateTime } from "luxon";
import { db } from "./db.js";
import { FOCUS_DAY_MAX_MS, UNCLOSED_PAUSE_MS } from "./config.js";
import {
  getUser,
  currentFocusDate,
  openFocusDay,
  closeFocusDay,
  type User,
} from "./users.js";
import { shiftDate, clockLabel, localDate } from "./time.js";

export interface SessionRow {
  id: number;
  user_id: number;
  local_date: string;
  start_ts: number;
  end_ts: number | null;
  accumulated_ms: number;
  last_resumed_at: number | null;
  state: "running" | "paused" | "done";
}

export interface SpanRow {
  id: number;
  session_id: number;
  user_id: number;
  started_at: number;
  ended_at: number | null;
  end_reason: string | null;
  approx: number;
}

// ---- session_spans: one row per contiguous run of focus -------------------
//
// A span opens on start/resume and closes on pause or when the day ends. `accumulated_ms` on
// `sessions` stays the authoritative cache; spans are additive detail that
// preserves the pause structure the Day Shape arc needs. Streak/history are
// untouched — they remain session/accumulated_ms based.

/** Close any open span for the session, then open a fresh one at `now`. */
function openSpan(sessionId: number, userId: number, now: number): void {
  closeOpenSpan(sessionId, now); // defensive: never leave two spans open
  db.prepare(
    `INSERT INTO session_spans (session_id, user_id, started_at, ended_at) VALUES (?, ?, ?, NULL)`
  ).run(sessionId, userId, now);
}

/** Close the session's open span, if any. No-op when nothing is open. */
function closeOpenSpan(sessionId: number, now: number): void {
  db.prepare(
    `UPDATE session_spans SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL`
  ).run(now, sessionId);
}

/** All spans of a session, oldest first. */
export function spansForSession(sessionId: number): SpanRow[] {
  return db
    .prepare(`SELECT * FROM session_spans WHERE session_id = ? ORDER BY started_at ASC`)
    .all(sessionId) as SpanRow[];
}

/**
 * Dev-only canary: for a done session the measured spans should sum to
 * `accumulated_ms`. With a shared `now` inside one transaction the drift is 0;
 * the tolerance only covers backfilled/edited rows and clock jitter.
 */
export function assertSpanInvariant(sessionId: number, tolMs = 2000): void {
  if (process.env.NODE_ENV === "production") return;
  const s = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as SessionRow | undefined;
  if (!s || s.state !== "done") return;
  const spans = spansForSession(sessionId);
  if (spans.some((sp) => sp.ended_at == null)) {
    console.warn(`[spans] session ${sessionId} is done but has an open span`);
    return;
  }
  if (spans.some((sp) => sp.approx === 1)) return; // approximate rows are exempt
  const sum = spans.reduce((n, sp) => n + (sp.ended_at! - sp.started_at), 0);
  if (Math.abs(sum - s.accumulated_ms) > tolMs) {
    console.warn(
      `[spans] invariant drift on session ${sessionId}: Σspans=${sum} accumulated_ms=${s.accumulated_ms}`
    );
  }
}

/** Active time of a session, including the in-progress span if running. */
export function elapsedMs(s: SessionRow, now: number = Date.now()): number {
  if (s.state === "running" && s.last_resumed_at != null) {
    return s.accumulated_ms + (now - s.last_resumed_at);
  }
  return s.accumulated_ms;
}

/** The user's single active (running or paused) session, if any. */
export function getActiveSession(userId: number): SessionRow | undefined {
  return db
    .prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND state IN ('running','paused') ORDER BY id DESC LIMIT 1`
    )
    .get(userId) as SessionRow | undefined;
}

export function getSession(userId: number, id: number): SessionRow | undefined {
  return db
    .prepare(`SELECT * FROM sessions WHERE id = ? AND user_id = ?`)
    .get(id, userId) as SessionRow | undefined;
}

/** When the session's most recent span ended, or null if it has no closed span. */
function lastSpanEnd(sessionId: number): number | null {
  const row = db
    .prepare(`SELECT MAX(ended_at) AS ts FROM session_spans WHERE session_id = ?`)
    .get(sessionId) as { ts: number | null };
  return row.ts;
}

/**
 * Safety net: if the user's open focus day is older than the safety window,
 * close it so a fresh focus day opens. A session still hanging on that day is
 * finished too, by the same rule as any stop — a paused one ends where its last
 * span did. No report is sent. A paused day normally never gets here from the
 * app: `/bootstrap` asks about it first (see `unclosedDay`).
 */
export function maybeAutoCloseFocusDay(u: User, now: number = Date.now()): void {
  if (
    u.open_focus_date &&
    u.open_focus_opened_ts != null &&
    now - u.open_focus_opened_ts > FOCUS_DAY_MAX_MS
  ) {
    const hanging = getActiveSession(u.id);
    if (hanging) stopSession(u.id, hanging.id, now);
    closeFocusDay(u.id);
  }
}

export interface UnclosedDay {
  date: string; // focus-day label
  totalMs: number;
  lastPauseTs: number; // when the timer was last paused
}

/**
 * A day the user walked away from without ending it: still open, its timer
 * paused, and the calendar date has moved on. It counts once the pause is
 * longer than UNCLOSED_PAUSE_MS — or the day has outlived the safety window,
 * so a paused day is asked about rather than closed behind the user's back.
 */
export function unclosedDay(u: User, now: number = Date.now()): UnclosedDay | null {
  if (!u.open_focus_date || localDate(u.timezone, now) === u.open_focus_date) return null;
  const active = getActiveSession(u.id);
  if (!active || active.state !== "paused") return null;

  const lastPauseTs = lastSpanEnd(active.id) ?? active.start_ts;
  const pausedLong = now - lastPauseTs > UNCLOSED_PAUSE_MS;
  const outlived =
    u.open_focus_opened_ts != null && now - u.open_focus_opened_ts > FOCUS_DAY_MAX_MS;
  if (!pausedLong && !outlived) return null;

  const totalMs = sessionsForDate(u.id, u.open_focus_date).reduce(
    (sum, s) => sum + elapsedMs(s, now),
    0
  );
  return { date: u.open_focus_date, totalMs, lastPauseTs };
}

/** Start a new session. Closes any stale active session first. */
export function startSession(userId: number, now: number = Date.now()): SessionRow {
  const stale = getActiveSession(userId);
  if (stale) stopSession(userId, stale.id, now);

  // Re-read after the possible auto-close so we attribute to the right label.
  let u = getUser(userId)!;
  maybeAutoCloseFocusDay(u, now);
  u = getUser(userId)!;
  const label = u.open_focus_date || openFocusDay(u, now);

  const newId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO sessions (user_id, local_date, start_ts, accumulated_ms, last_resumed_at, state)
         VALUES (?, ?, ?, 0, ?, 'running')`
      )
      .run(userId, label, now, now);
    const id = Number(info.lastInsertRowid);
    openSpan(id, userId, now);
    return id;
  })();
  return getSession(userId, newId)!;
}

export function pauseSession(userId: number, id: number, now: number = Date.now()): SessionRow | undefined {
  const s = getSession(userId, id);
  if (!s || s.state !== "running" || s.last_resumed_at == null) return s;
  const acc = s.accumulated_ms + (now - s.last_resumed_at);
  db.transaction(() => {
    db.prepare(
      `UPDATE sessions SET accumulated_ms = ?, last_resumed_at = NULL, state = 'paused' WHERE id = ?`
    ).run(acc, id);
    closeOpenSpan(id, now);
  })();
  return getSession(userId, id);
}

export function resumeSession(userId: number, id: number, now: number = Date.now()): SessionRow | undefined {
  const s = getSession(userId, id);
  if (!s || s.state !== "paused") return s;
  db.transaction(() => {
    db.prepare(
      `UPDATE sessions SET last_resumed_at = ?, state = 'running' WHERE id = ?`
    ).run(now, id);
    openSpan(id, s.user_id, now);
  })();
  return getSession(userId, id);
}

/**
 * Finish a session — on End day, or when a stale day is closed. A running
 * session ends now. A paused one ended when its last span did: the moment
 * someone got round to closing it says nothing about the work.
 */
export function stopSession(userId: number, id: number, now: number = Date.now()): SessionRow | undefined {
  const s = getSession(userId, id);
  if (!s || s.state === "done") return s;
  const running = s.state === "running" && s.last_resumed_at != null;
  const acc = running ? s.accumulated_ms + (now - s.last_resumed_at!) : s.accumulated_ms;
  const endTs = running ? now : (lastSpanEnd(id) ?? now);
  db.transaction(() => {
    db.prepare(
      `UPDATE sessions SET accumulated_ms = ?, last_resumed_at = NULL, end_ts = ?, state = 'done' WHERE id = ?`
    ).run(acc, endTs, id);
    closeOpenSpan(id, now);
  })();
  assertSpanInvariant(id);
  return getSession(userId, id);
}

// ---- history edit / delete ----------------------------------------------------

export type SessionPatch = { startTs?: number; endTs?: number; accumulatedMs?: number };

export type EditResult =
  | { ok: true; session: SessionRow }
  | { ok: false; error: "not_found" | "not_done" | "invalid" };

/**
 * Hand-fix a completed session (bounds and/or focused time). Only `done`
 * sessions are editable — an active one belongs to a day that must be ended first. `local_date` is
 * left untouched: this fixes a session within its focus day, not moves it
 * between days. Spans are replaced with a single approximate span carrying the
 * new active time, since a hand-edited session is no longer measured.
 */
export function updateSession(userId: number, id: number, patch: SessionPatch): EditResult {
  const s = getSession(userId, id);
  if (!s) return { ok: false, error: "not_found" };
  if (s.state !== "done") return { ok: false, error: "not_done" };

  const startTs = patch.startTs ?? s.start_ts;
  const endTs = patch.endTs ?? s.end_ts!;
  const accumulatedMs = patch.accumulatedMs ?? s.accumulated_ms;

  const allInts = [startTs, endTs, accumulatedMs].every((n) => Number.isInteger(n));
  if (
    !allInts ||
    endTs <= startTs ||
    accumulatedMs < 0 ||
    accumulatedMs > endTs - startTs ||
    accumulatedMs > FOCUS_DAY_MAX_MS
  ) {
    return { ok: false, error: "invalid" };
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE sessions SET start_ts = ?, end_ts = ?, accumulated_ms = ? WHERE id = ?`
    ).run(startTs, endTs, accumulatedMs, id);
    db.prepare(`DELETE FROM session_spans WHERE session_id = ?`).run(id);
    db.prepare(
      `INSERT INTO session_spans (session_id, user_id, started_at, ended_at, approx)
       VALUES (?, ?, ?, ?, 1)`
    ).run(id, s.user_id, startTs, startTs + accumulatedMs);
  })();

  return { ok: true, session: getSession(userId, id)! };
}

/** Delete a session and its spans (FK cascade). Returns false if nothing matched. */
export function deleteSession(userId: number, id: number): boolean {
  const info = db.prepare(`DELETE FROM sessions WHERE id = ? AND user_id = ?`).run(id, userId);
  return info.changes > 0;
}

export interface SpanView {
  startTs: number; // epoch ms
  endTs: number | null; // epoch ms, null while the span is open
  approx: boolean; // backfilled estimate, not measured
}

export interface SessionView {
  id: number;
  start: string; // HH:mm local
  end: string | null; // HH:mm local or null while active
  startTs: number; // epoch ms
  endTs: number | null; // epoch ms, null while active
  durationMs: number;
  state: SessionRow["state"];
  spans: SpanView[];
}

function toView(s: SessionRow, tz: string, now: number): SessionView {
  return {
    id: s.id,
    start: clockLabel(s.start_ts, tz),
    end: s.end_ts != null ? clockLabel(s.end_ts, tz) : null,
    startTs: s.start_ts,
    endTs: s.end_ts,
    durationMs: elapsedMs(s, now),
    state: s.state,
    spans: spansForSession(s.id).map((sp) => ({
      startTs: sp.started_at,
      endTs: sp.ended_at,
      approx: sp.approx === 1,
    })),
  };
}

/** All of a user's sessions for a given focus-day label, oldest first. */
export function sessionsForDate(userId: number, date: string): SessionRow[] {
  return db
    .prepare(`SELECT * FROM sessions WHERE user_id = ? AND local_date = ? ORDER BY start_ts ASC`)
    .all(userId, date) as SessionRow[];
}

export interface DaySummary {
  date: string;
  /** True while this is the user's open focus day (not yet ended). */
  open: boolean;
  sessions: SessionView[];
  totalMs: number;
  streak: number;
}

export function daySummary(u: User, date?: string, now: number = Date.now()): DaySummary {
  const d = date ?? currentFocusDate(u, now);
  const rows = sessionsForDate(u.id, d);
  const totalMs = rows.reduce((sum, s) => sum + elapsedMs(s, now), 0);
  return {
    date: d,
    open: u.open_focus_date === d,
    sessions: rows.map((s) => toView(s, u.timezone, now)),
    totalMs,
    streak: computeStreak(u, now),
  };
}

// ---- day detail (the Day page) ---------------------------------------------

/** A span flattened for stat math and drawing — open spans clamped to `now`. */
export interface DaySpan {
  startTs: number;
  endTs: number;
  approx: boolean;
}

export interface DayStats {
  focusedMs: number;
  spanMs: number; // first span start → last span end
  activeRatio: number; // focusedMs / spanMs, 0 when there is no span
  sessionCount: number;
  pauseCount: number; // gaps between consecutive spans across the whole day
  longestFocusMs: number; // longest single span
  longestPauseMs: number; // longest gap between consecutive spans
  firstStartTs: number | null;
  lastEndTs: number | null;
  centerOfMassTs: number | null; // duration-weighted midpoint of the day's spans
}

export interface DayCompare {
  avgFocusedMs: number; // mean focused-per-day over recent days with work
  deltaMs: number; // this day's focusedMs − avg
  sampleDays: number;
}

export interface DayDetail {
  date: string;
  neighbors: { prev: string | null; next: string | null };
  sessions: SessionView[];
  stats: DayStats;
  compare: DayCompare | null;
  streak: number;
}

/** All spans touching a focus-day label, oldest first; open spans clamped to now. */
export function daySpans(userId: number, date: string, now: number = Date.now()): DaySpan[] {
  const rows = db
    .prepare(
      `SELECT sp.started_at AS startTs, sp.ended_at AS endTs, sp.approx AS approx
         FROM session_spans sp
         JOIN sessions s ON s.id = sp.session_id
        WHERE s.user_id = ? AND s.local_date = ?
        ORDER BY sp.started_at ASC`
    )
    .all(userId, date) as { startTs: number; endTs: number | null; approx: number }[];
  return rows.map((r) => ({
    startTs: r.startTs,
    endTs: r.endTs ?? now,
    approx: r.approx === 1,
  }));
}

export function computeDayStats(spans: DaySpan[], sessionCount: number): DayStats {
  const empty: DayStats = {
    focusedMs: 0,
    spanMs: 0,
    activeRatio: 0,
    sessionCount,
    pauseCount: 0,
    longestFocusMs: 0,
    longestPauseMs: 0,
    firstStartTs: null,
    lastEndTs: null,
    centerOfMassTs: null,
  };
  if (spans.length === 0) return empty;

  const dur = (s: DaySpan) => Math.max(0, s.endTs - s.startTs);
  const focusedMs = spans.reduce((n, s) => n + dur(s), 0);
  const firstStartTs = spans[0].startTs;
  const lastEndTs = Math.max(...spans.map((s) => s.endTs));
  const spanMs = Math.max(0, lastEndTs - firstStartTs);
  const longestFocusMs = Math.max(...spans.map(dur));

  let pauseCount = 0;
  let longestPauseMs = 0;
  for (let i = 1; i < spans.length; i++) {
    const gap = spans[i].startTs - spans[i - 1].endTs;
    if (gap > 0) {
      pauseCount++;
      if (gap > longestPauseMs) longestPauseMs = gap;
    }
  }

  const com =
    focusedMs > 0
      ? Math.round(
          spans.reduce((n, s) => n + ((s.startTs + s.endTs) / 2) * dur(s), 0) / focusedMs
        )
      : null;

  return {
    focusedMs,
    spanMs,
    activeRatio: spanMs > 0 ? focusedMs / spanMs : 0,
    sessionCount,
    pauseCount,
    longestFocusMs,
    longestPauseMs,
    firstStartTs,
    lastEndTs,
    centerOfMassTs: com,
  };
}

/** Nearest focus days with completed work on either side of `date`. */
function neighborDays(userId: number, date: string): { prev: string | null; next: string | null } {
  const q = (op: "<" | ">", agg: "MAX" | "MIN") =>
    (
      db
        .prepare(
          `SELECT ${agg}(local_date) AS d FROM sessions
            WHERE user_id = ? AND state = 'done' AND accumulated_ms > 0 AND local_date ${op} ?`
        )
        .get(userId, date) as { d: string | null }
    ).d;
  return { prev: q("<", "MAX"), next: q(">", "MIN") };
}

function dayCompare(userId: number, date: string, focusedMs: number): DayCompare | null {
  const rows = db
    .prepare(
      `SELECT SUM(accumulated_ms) AS ms FROM sessions
        WHERE user_id = ? AND state = 'done' AND accumulated_ms > 0 AND local_date <> ?
        GROUP BY local_date
        ORDER BY local_date DESC
        LIMIT 30`
    )
    .all(userId, date) as { ms: number }[];
  if (rows.length === 0) return null;
  const avg = rows.reduce((n, r) => n + r.ms, 0) / rows.length;
  return {
    avgFocusedMs: Math.round(avg),
    deltaMs: Math.round(focusedMs - avg),
    sampleDays: rows.length,
  };
}

/** Everything the Day page renders, in one call. */
export function dayDetail(u: User, date: string, now: number = Date.now()): DayDetail {
  const rows = sessionsForDate(u.id, date);
  const spans = daySpans(u.id, date, now);
  const stats = computeDayStats(spans, rows.length);
  return {
    date,
    neighbors: neighborDays(u.id, date),
    sessions: rows.map((s) => toView(s, u.timezone, now)),
    stats,
    compare: stats.focusedMs > 0 ? dayCompare(u.id, date, stats.focusedMs) : null,
    streak: computeStreak(u, now),
  };
}

/** Distinct focus-day labels (for this user) that contain completed work. */
function focusDaysWithWork(userId: number): Set<string> {
  return new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT local_date FROM sessions
            WHERE user_id = ? AND state = 'done' AND accumulated_ms > 0`
        )
        .all(userId) as { local_date: string }[]
    ).map((r) => r.local_date)
  );
}

/**
 * Consecutive focus days (ending at the current focus day, or the day before if
 * nothing is done yet) that each contain at least one completed session.
 */
export function computeStreak(u: User, now: number = Date.now()): number {
  const today = currentFocusDate(u, now);
  const days = focusDaysWithWork(u.id);
  if (days.size === 0) return 0;

  let cursor = days.has(today) ? today : shiftDate(today, -1);
  let streak = 0;
  while (days.has(cursor)) {
    streak++;
    cursor = shiftDate(cursor, -1);
  }
  return streak;
}

export interface HistoryDay {
  date: string;
  totalMs: number;
  sessionCount: number;
}

/**
 * The cheap scalar version of a chronotype: when this user typically focuses.
 * All values are minutes from local midnight; `endMin < startMin` means the
 * window wraps past midnight (a night owl). Derived from every span, so past
 * days contribute their backfilled single block — good enough for a "you
 * usually focus 10:00–18:00" line, not a per-day claim.
 */
export interface Chronotype {
  startMin: number; // window start — 10th percentile of focus mass
  endMin: number; // window end — 90th percentile of focus mass
  peakMin: number; // minute-of-day carrying the most focus mass
  sampleDays: number;
}

export interface History {
  days: HistoryDay[];
  currentStreak: number;
  longestStreak: number;
  totalMs: number;
  chronotype: Chronotype | null;
}

const MIN_PER_DAY = 1440;
const DAY_MS = MIN_PER_DAY * 60_000;

/**
 * Occupancy histogram over the minutes of the day (local tz), summed across all
 * of the user's measured spans, reduced to three scalars. Spans are distributed
 * linearly in minute-space from their local start (one tz offset per span —
 * DST transitions inside a span are not corrected, which is immaterial here).
 */
export function computeChronotype(userId: number, tz: string, now: number): Chronotype | null {
  const rows = db
    .prepare(
      `SELECT sp.started_at AS startTs, sp.ended_at AS endTs
         FROM session_spans sp
         JOIN sessions s ON s.id = sp.session_id
        WHERE s.user_id = ? AND s.state = 'done' AND s.accumulated_ms > 0`
    )
    .all(userId) as { startTs: number; endTs: number | null }[];

  const bins = new Float64Array(MIN_PER_DAY);
  const days = new Set<string>();
  let total = 0;

  for (const r of rows) {
    const end = r.endTs ?? now;
    if (end <= r.startTs) continue;
    const local = DateTime.fromMillis(r.startTs, { zone: tz });
    days.add(local.toFormat("yyyy-MM-dd"));
    // cap a single span at 24h so one runaway row can't dominate the histogram
    let remaining = Math.min(end - r.startTs, DAY_MS) / 60_000;
    total += remaining;
    let pos = local.hour * 60 + local.minute + local.second / 60;
    while (remaining > 0) {
      const idx = ((Math.floor(pos) % MIN_PER_DAY) + MIN_PER_DAY) % MIN_PER_DAY;
      const toBinEdge = 1 - (pos - Math.floor(pos));
      const step = Math.min(toBinEdge, remaining);
      bins[idx] += step;
      pos += step;
      remaining -= step;
    }
  }

  if (days.size < 3 || total < 30) return null;

  let peakMin = 0;
  let quietMin = 0;
  for (let i = 1; i < MIN_PER_DAY; i++) {
    if (bins[i] > bins[peakMin]) peakMin = i;
    if (bins[i] < bins[quietMin]) quietMin = i;
  }

  // Accumulate starting from the quietest minute so a wrapped window is found
  // as one contiguous run rather than split across midnight.
  let cum = 0;
  let startMin = -1;
  let endMin = quietMin;
  for (let k = 0; k < MIN_PER_DAY; k++) {
    const i = (quietMin + k) % MIN_PER_DAY;
    cum += bins[i];
    if (startMin < 0 && cum >= total * 0.1) startMin = i;
    if (cum >= total * 0.9) {
      endMin = i;
      break;
    }
  }
  if (startMin < 0) startMin = quietMin;

  return { startMin, endMin, peakMin, sampleDays: days.size };
}

/** Per focus-day totals plus streak stats over the user's recorded history. */
export function history(u: User, now: number = Date.now()): History {
  const rows = db
    .prepare(
      `SELECT local_date AS date,
              SUM(accumulated_ms) AS totalMs,
              COUNT(*) AS sessionCount
         FROM sessions
        WHERE user_id = ? AND state = 'done' AND accumulated_ms > 0
        GROUP BY local_date
        ORDER BY local_date ASC`
    )
    .all(u.id) as { date: string; totalMs: number; sessionCount: number }[];

  const days = focusDaysWithWork(u.id);
  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of [...days].sort()) {
    run = prev != null && shiftDate(prev, 1) === d ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = d;
  }

  return {
    days: rows.map((r) => ({ date: r.date, totalMs: r.totalMs, sessionCount: r.sessionCount })),
    currentStreak: computeStreak(u, now),
    longestStreak: longest,
    totalMs: rows.reduce((sum, r) => sum + r.totalMs, 0),
    chronotype: computeChronotype(u.id, u.timezone, now),
  };
}
