import { useEffect, useState } from "react";
import { DateTime } from "luxon";
import { motion } from "framer-motion";
import { useStore } from "../store";
import {
  api,
  type DayDetail,
  type SessionView,
  type SessionPatch,
} from "../api";
import { humanDuration } from "../format";
import { OccupancyStrip } from "../components/OccupancyStrip";
import "./shared.css";
import "./Settings.css";
import "./Day.css";

const DT_FMT = "yyyy-LL-dd'T'HH:mm";

const tsToInput = (ts: number, tz: string) =>
  DateTime.fromMillis(ts, { zone: tz || "local" }).toFormat(DT_FMT);

const inputToTs = (v: string, tz: string) => {
  const d = DateTime.fromFormat(v, DT_FMT, { zone: tz || "local" });
  return d.isValid ? d.toMillis() : NaN;
};

const clock = (ts: number | null, tz: string) =>
  ts == null ? "—" : DateTime.fromMillis(ts, { zone: tz || "local" }).toFormat("HH:mm");

const signed = (ms: number) => (ms >= 0 ? `+${humanDuration(ms)}` : `−${humanDuration(-ms)}`);

export function Day() {
  const dayDate = useStore((s) => s.dayDate);
  const setPhase = useStore((s) => s.setPhase);
  const openDay = useStore((s) => s.openDay);
  const loadHistory = useStore((s) => s.loadHistory);
  const tz = useStore((s) => s.settings?.timezone) ?? "local";

  const [day, setDay] = useState<DayDetail | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!dayDate) return;
    let alive = true;
    setLoading(true);
    setDay(null);
    api
      .day(dayDate)
      .then(({ day }) => alive && setDay(day))
      .catch(() => alive && setDay(null))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [dayDate]);

  if (!dayDate) {
    return (
      <div className="screen day-screen">
        <div className="day-stack">
          <button className="settings-back" onClick={() => setPhase("history")}>
            ← History
          </button>
        </div>
      </div>
    );
  }

  const title = DateTime.fromISO(dayDate).toFormat("cccc, LLL d");
  const stats = day?.stats;
  const spans: SessionView["spans"] = (day?.sessions ?? []).flatMap((s) => s.spans);

  function applyChange(next: DayDetail) {
    setDay(next);
    void loadHistory();
  }

  return (
    <div className="screen day-screen">
      <motion.div
        className="day-stack"
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <div className="settings-top">
          <button className="settings-back" onClick={() => setPhase("history")}>
            ← History
          </button>
          <span className="eyebrow">Focus day</span>
          <span style={{ width: 60 }} />
        </div>

        <div className="day-head">
          <h1 className="day-title">{title}</h1>
          <div className="day-nav">
            <button
              className="day-navbtn"
              disabled={!day?.neighbors.prev}
              onClick={() => day?.neighbors.prev && openDay(day.neighbors.prev)}
              aria-label="Previous day with focus"
            >
              ←
            </button>
            <input
              className="day-datepick mono"
              type="date"
              value={dayDate}
              max={DateTime.now().setZone(tz).toFormat("yyyy-LL-dd")}
              onChange={(e) => e.target.value && openDay(e.target.value)}
              aria-label="Jump to a date"
            />
            <button
              className="day-navbtn"
              disabled={!day?.neighbors.next}
              onClick={() => day?.neighbors.next && openDay(day.neighbors.next)}
              aria-label="Next day with focus"
            >
              →
            </button>
          </div>
        </div>

        {loading ? (
          <p className="muted">Loading…</p>
        ) : !day ? (
          <p className="muted">Couldn’t load this day.</p>
        ) : (
          <>
            <OccupancyStrip
              spans={spans}
              tz={tz}
              date={dayDate}
              centerOfMassTs={stats?.centerOfMassTs}
              height={112}
            />

            {stats && (
              <div className="day-stats">
                <StatTile label="Focused" value={humanDuration(stats.focusedMs)} primary />
                <StatTile label="Active" value={`${Math.round(stats.activeRatio * 100)}%`} />
                <StatTile label="Sessions" value={String(stats.sessionCount)} />
                <StatTile label="Pauses" value={String(stats.pauseCount)} />
                <StatTile
                  label="Span"
                  value={
                    stats.firstStartTs != null && stats.lastEndTs != null
                      ? `${clock(stats.firstStartTs, tz)}–${clock(stats.lastEndTs, tz)}`
                      : "—"
                  }
                />
                <StatTile label="Longest focus" value={humanDuration(stats.longestFocusMs)} />
                <StatTile label="Longest gap" value={humanDuration(stats.longestPauseMs)} />
                <StatTile label="Centre" value={clock(stats.centerOfMassTs, tz)} />
                <StatTile
                  label={`vs avg${day.compare ? ` (${day.compare.sampleDays}d)` : ""}`}
                  value={day.compare ? signed(day.compare.deltaMs) : "—"}
                />
              </div>
            )}

            <div className="day-sessions">
              <span className="eyebrow">Sessions</span>
              {day.sessions.length === 0 ? (
                <p className="muted">No focus sessions this day.</p>
              ) : (
                day.sessions.map((s) => (
                  <SessionCard key={s.id} s={s} tz={tz} onChange={applyChange} />
                ))
              )}
            </div>
          </>
        )}
      </motion.div>
    </div>
  );
}

function StatTile({
  label,
  value,
  primary,
}: {
  label: string;
  value: string;
  primary?: boolean;
}) {
  return (
    <div className={primary ? "day-tile day-tile-primary" : "day-tile"}>
      <span className="day-tile-value mono">{value}</span>
      <span className="day-tile-label">{label}</span>
    </div>
  );
}

function SessionCard({
  s,
  tz,
  onChange,
}: {
  s: SessionView;
  tz: string;
  onChange: (day: DayDetail) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [startVal, setStartVal] = useState("");
  const [endVal, setEndVal] = useState("");
  const [minsVal, setMinsVal] = useState("");

  const editable = s.state === "done" && s.endTs != null;

  function beginEdit() {
    setStartVal(tsToInput(s.startTs, tz));
    setEndVal(s.endTs != null ? tsToInput(s.endTs, tz) : "");
    setMinsVal(String(Math.round(s.durationMs / 60000)));
    setErr(null);
    setEditing(true);
    setOpen(true);
  }

  async function save() {
    const startTs = inputToTs(startVal, tz);
    const endTs = inputToTs(endVal, tz);
    const accumulatedMs = Math.round(Number(minsVal) * 60000);
    if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs <= startTs) {
      setErr("End must be after start.");
      return;
    }
    if (!Number.isFinite(accumulatedMs) || accumulatedMs < 0 || accumulatedMs > endTs - startTs) {
      setErr("Focused time can’t exceed the session span.");
      return;
    }
    const patch: SessionPatch = {};
    if (startTs !== s.startTs) patch.startTs = startTs;
    if (endTs !== s.endTs) patch.endTs = endTs;
    if (accumulatedMs !== s.durationMs) patch.accumulatedMs = accumulatedMs;
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const { day } = await api.editSession(s.id, patch);
      onChange(day);
      setEditing(false);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm("Delete this session? This can’t be undone.")) return;
    setBusy(true);
    setErr(null);
    try {
      const { day } = await api.deleteSession(s.id);
      onChange(day);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="day-session">
      <button className="day-session-row" onClick={() => setOpen((o) => !o)}>
        <span className="mono">
          {s.start} → {s.end ?? "…"}
        </span>
        <span className="day-session-right">
          <span className="mono accent">{humanDuration(s.durationMs)}</span>
          <span className="day-session-caret">{open ? "▾" : "▸"}</span>
        </span>
      </button>

      {open && (
        <div className="day-session-body">
          {s.spans.length > 0 && (
            <ul className="day-spanlist">
              {s.spans.map((sp, i) => (
                <li key={i} className="mono">
                  {clock(sp.startTs, tz)} – {sp.endTs != null ? clock(sp.endTs, tz) : "…"}
                  {sp.endTs != null && (
                    <span className="muted"> · {humanDuration(sp.endTs - sp.startTs)}</span>
                  )}
                  {sp.approx && <span className="day-span-est"> est</span>}
                </li>
              ))}
            </ul>
          )}

          {editable && !editing && (
            <div className="day-session-actions">
              <button className="day-btn" onClick={beginEdit} disabled={busy}>
                Edit
              </button>
              <button className="day-btn" onClick={remove} disabled={busy}>
                Delete
              </button>
            </div>
          )}

          {editing && (
            <div className="day-edit">
              <label>
                <span>Start</span>
                <input
                  type="datetime-local"
                  value={startVal}
                  onChange={(e) => setStartVal(e.target.value)}
                />
              </label>
              <label>
                <span>End</span>
                <input
                  type="datetime-local"
                  value={endVal}
                  onChange={(e) => setEndVal(e.target.value)}
                />
              </label>
              <label>
                <span>Focused (min)</span>
                <input
                  type="number"
                  min={0}
                  value={minsVal}
                  onChange={(e) => setMinsVal(e.target.value)}
                />
              </label>
              <div className="day-edit-actions">
                <button className="day-btn" onClick={save} disabled={busy}>
                  Save
                </button>
                <button
                  className="day-btn"
                  onClick={() => setEditing(false)}
                  disabled={busy}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {err && <span className="day-err">{err}</span>}
        </div>
      )}
    </div>
  );
}
