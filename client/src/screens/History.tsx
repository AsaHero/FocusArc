import { useEffect, useMemo, useState } from "react";
import { DateTime } from "luxon";
import { useStore } from "../store";
import { humanDuration } from "../format";
import { TrendChart } from "../components/TrendChart";
import type { Chronotype, HistoryDay } from "../api";
import "./shared.css";
import "./Settings.css";
import "./History.css";

const WEEKS = 26; // width of the visible heatmap window (~6 months)
const STEP = 8; // weeks moved per arrow click
const PAGE = 20; // day-list rows revealed per "show more"

type View = "trend" | "calendar";

export function History() {
  const { history, loadHistory, setPhase, openDay } = useStore();
  const tz = useStore((s) => s.settings?.timezone);
  const [weekOffset, setWeekOffset] = useState(0);
  const [view, setView] = useState<View>("trend");
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const days = history?.days ?? [];

  const byDate = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of days) m.set(d.date, d.totalMs);
    return m;
  }, [days]);

  const sessionsByDate = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of days) m.set(d.date, d.sessionCount);
    return m;
  }, [days]);

  // ---- rhythm stats (all derived client-side from the full day list) --------
  const rhythm = useMemo(() => {
    if (days.length === 0) return null;
    const totalMs = days.reduce((s, d) => s + d.totalMs, 0);
    const totalSessions = days.reduce((s, d) => s + d.sessionCount, 0);
    const last30 = days.slice(-30);
    const avg30 = last30.reduce((s, d) => s + d.totalMs, 0) / last30.length;
    const best = days.reduce((a, b) => (b.totalMs > a.totalMs ? b : a));
    return {
      avgPerDay: totalMs / days.length,
      avg30,
      avgSession: totalSessions > 0 ? totalMs / totalSessions : 0,
      best,
    };
  }, [days]);

  // Build a WEEKS-wide grid, columns = weeks (Mon..Sun), ending at the current
  // window. Account timezone keeps "today" and future-masking aligned with the
  // server's focus-day labels. Paging shifts the window's end back in time.
  const realToday = (tz ? DateTime.now().setZone(tz) : DateTime.now()).startOf("day");
  const windowEnd = realToday.minus({ weeks: weekOffset * STEP });
  const start = windowEnd.minus({ weeks: WEEKS - 1 }).startOf("week"); // Monday
  const columns: { date: string; ms: number }[][] = [];
  for (let w = 0; w < WEEKS; w++) {
    const col: { date: string; ms: number }[] = [];
    for (let d = 0; d < 7; d++) {
      const day = start.plus({ weeks: w, days: d });
      const iso = day.toFormat("yyyy-MM-dd");
      col.push({ date: iso, ms: day <= realToday ? byDate.get(iso) ?? 0 : -1 });
    }
    columns.push(col);
  }

  // Month labels: show the month name above the first column that lands in it.
  const monthLabels = columns.map((col, i) => {
    const first = DateTime.fromISO(col[0].date);
    const prev = i > 0 ? DateTime.fromISO(columns[i - 1][0].date) : null;
    return !prev || first.month !== prev.month ? first.toFormat("LLL") : "";
  });

  const rangeLabel = `${start.toFormat("LLL d")} – ${windowEnd.toFormat("LLL d, yyyy")}`;

  const max = Math.max(1, ...[...byDate.values()]);
  const level = (ms: number) => {
    if (ms < 0) return "future";
    if (ms === 0) return "l0";
    const r = ms / max;
    if (r < 0.25) return "l1";
    if (r < 0.5) return "l2";
    if (r < 0.75) return "l3";
    return "l4";
  };

  // ---- month-grouped, paginated day list -----------------------------------
  const groups = useMemo(() => {
    const ordered = [...days].reverse().slice(0, limit);
    const out: { key: string; label: string; totalMs: number; days: HistoryDay[] }[] = [];
    for (const d of ordered) {
      const key = d.date.slice(0, 7);
      if (out.length === 0 || out[out.length - 1].key !== key) {
        out.push({ key, label: DateTime.fromISO(d.date).toFormat("LLLL yyyy"), totalMs: 0, days: [] });
      }
      const g = out[out.length - 1];
      g.days.push(d);
      g.totalMs += d.totalMs;
    }
    return out;
  }, [days, limit]);

  const hasMore = days.length > limit;

  return (
    <div className="screen history-screen">
      <div className="history-stack">
        <div className="settings-top">
          <button className="settings-back" onClick={() => setPhase("timer")}>
            ← Back
          </button>
          <span className="eyebrow">History</span>
          <span style={{ width: 48 }} />
        </div>

        <div className="hist-stats">
          <Stat label="Current streak" value={`${history?.currentStreak ?? 0}d`} />
          <Stat label="Longest streak" value={`${history?.longestStreak ?? 0}d`} />
          <Stat label="Total focused" value={humanDuration(history?.totalMs ?? 0)} />
        </div>

        {rhythm && (
          <>
            <div className="hist-stats hist-stats-rhythm">
              <Stat
                label="Avg / day"
                value={humanDuration(rhythm.avgPerDay)}
                sub={`30d ${humanDuration(rhythm.avg30)}`}
              />
              <Stat label="Avg session" value={humanDuration(rhythm.avgSession)} />
              <Stat
                label="Best day"
                value={humanDuration(rhythm.best.totalMs)}
                sub={DateTime.fromISO(rhythm.best.date).toFormat("LLL d")}
              />
            </div>
            {history?.chronotype && (
              <p className="hist-rhythm-line">{chronotypeSentence(history.chronotype)}</p>
            )}
          </>
        )}

        <div className="hist-toggle" role="tablist">
          <button
            role="tab"
            aria-selected={view === "trend"}
            className={view === "trend" ? "hist-toggle-btn is-on" : "hist-toggle-btn"}
            onClick={() => setView("trend")}
          >
            Trend
          </button>
          <button
            role="tab"
            aria-selected={view === "calendar"}
            className={view === "calendar" ? "hist-toggle-btn is-on" : "hist-toggle-btn"}
            onClick={() => setView("calendar")}
          >
            Calendar
          </button>
        </div>

        {view === "trend" ? (
          <div className="hist-card">
            {days.length === 0 ? (
              <p className="subtle">Not enough history yet.</p>
            ) : (
              <TrendChart days={days} tz={tz ?? ""} />
            )}
          </div>
        ) : (
          <div className="hist-card">
            <div className="hist-card-head">
              <span className="hist-range mono">{rangeLabel}</span>
              <div className="hist-nav">
                <button
                  className="hist-arrow"
                  onClick={() => setWeekOffset((o) => o + 1)}
                  aria-label="Earlier weeks"
                >
                  ←
                </button>
                <button
                  className="hist-arrow"
                  onClick={() => setWeekOffset((o) => Math.max(0, o - 1))}
                  disabled={weekOffset === 0}
                  aria-label="Later weeks"
                >
                  →
                </button>
              </div>
            </div>

            <div className="hist-grid">
              <div className="hist-weekdays">
                {["Mon", "", "Wed", "", "Fri", "", ""].map((d, i) => (
                  <span key={i} className="hist-weekday">
                    {d}
                  </span>
                ))}
              </div>
              <div className="hist-grid-main">
                <div className="hist-months">
                  {monthLabels.map((m, i) => (
                    <span key={i} className="hist-month">
                      {m}
                    </span>
                  ))}
                </div>
                <div className="hist-heatmap">
                  {columns.map((col, i) => (
                    <div className="hist-col" key={i}>
                      {col.map((cell) => (
                        <button
                          key={cell.date}
                          className={`hist-cell hist-${level(cell.ms)}${
                            cell.ms >= 0 ? " hist-clickable" : ""
                          }`}
                          disabled={cell.ms < 0}
                          onClick={() => openDay(cell.date)}
                          title={cell.ms >= 0 ? `${cell.date} · ${humanDuration(cell.ms)}` : ""}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="hist-legend">
              <span className="subtle">less</span>
              <div className="hist-cell hist-l0" />
              <div className="hist-cell hist-l1" />
              <div className="hist-cell hist-l2" />
              <div className="hist-cell hist-l3" />
              <div className="hist-cell hist-l4" />
              <span className="subtle">more</span>
            </div>
          </div>
        )}

        <div className="hist-list">
          {groups.map((g) => (
            <div className="hist-month-group" key={g.key}>
              <div className="hist-month-head">
                <span className="eyebrow">{g.label}</span>
                <span className="mono subtle">{humanDuration(g.totalMs)}</span>
              </div>
              {g.days.map((d) => (
                <button className="hist-row" key={d.date} onClick={() => openDay(d.date)}>
                  <span className="mono">{DateTime.fromISO(d.date).toFormat("ccc, LLL d")}</span>
                  <span className="hist-row-right">
                    <span className="subtle">
                      {sessionsByDate.get(d.date) ?? 0} session
                      {(sessionsByDate.get(d.date) ?? 0) === 1 ? "" : "s"}
                    </span>
                    <span className="mono accent">{humanDuration(d.totalMs)}</span>
                  </span>
                </button>
              ))}
            </div>
          ))}
          {groups.length === 0 && (
            <p className="subtle">No focus days yet. Start a session to begin your streak.</p>
          )}
          {hasMore && (
            <button className="hist-more" onClick={() => setLimit((n) => n + PAGE)}>
              Show more
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function chronotypeSentence(c: Chronotype): string {
  const fmt = (m: number) => {
    const t = ((Math.round(m) % 1440) + 1440) % 1440;
    return DateTime.fromObject({ hour: Math.floor(t / 60), minute: t % 60 }).toFormat("HH:mm");
  };
  return `You usually focus ${fmt(c.startMin)}–${fmt(c.endMin)}, peak around ${fmt(c.peakMin)}.`;
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="hist-stat">
      <span className="hist-stat-value mono">{value}</span>
      <span className="hist-stat-label">{label}</span>
      {sub && <span className="hist-stat-sub mono">{sub}</span>}
    </div>
  );
}
