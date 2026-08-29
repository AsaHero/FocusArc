import { useMemo } from "react";
import { DateTime } from "luxon";
import type { SpanView } from "../api";
import "./OccupancyStrip.css";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LEAD_CAP = 3 * HOUR; // blank lead-in shown before the first span on off-anchor days
const MORNING_MAX = 6 * HOUR; // if the day starts within this of the anchor, show from the anchor
const ANCHOR_HOUR = 6; // focus-day window's default start, 06:00 local (roadmap Option C)

interface Props {
  spans: SpanView[];
  tz: string;
  /** focus-day label, YYYY-MM-DD */
  date: string;
  centerOfMassTs?: number | null;
  height?: number;
}

/**
 * The exact shape of a focus day: span blocks and the pause gaps between them,
 * on a fixed 24h time axis anchored at 06:00 local (roadmap Option C). Read-only
 * for now — Step 3 turns this into the span editor.
 */
export function OccupancyStrip({ spans, tz, date, centerOfMassTs, height = 96 }: Props) {
  const model = useMemo(() => {
    const anchor = DateTime.fromISO(date, { zone: tz })
      .set({ hour: ANCHOR_HOUR, minute: 0, second: 0, millisecond: 0 })
      .toMillis();

    const clean = [...spans]
      .map((s) => ({ start: s.startTs, end: s.endTs ?? Date.now(), approx: s.approx }))
      .filter((s) => s.end > s.start)
      .sort((a, b) => a.start - b.start);

    const firstStart = clean.length ? clean[0].start : anchor;
    const lastEnd = clean.length ? Math.max(...clean.map((s) => s.end)) : anchor;

    // The anchor (06:00) is the preferred window start. A day that begins within
    // MORNING_MAX after it shows the blank morning from the anchor; a day that
    // starts much later, or before the anchor, gets a capped lead-in instead so
    // there's never a wall of empty track.
    const anchorLead = firstStart - anchor;
    const winStart =
      anchorLead >= 0 && anchorLead <= MORNING_MAX ? anchor : firstStart - LEAD_CAP;
    const winEnd = winStart + DAY;
    const overflow = lastEnd > winEnd;

    const pct = (t: number) => ((t - winStart) / DAY) * 100;
    const blocks = clean
      .map((s) => ({
        left: Math.max(0, pct(s.start)),
        right: Math.min(100, pct(s.end)),
        approx: s.approx,
      }))
      .filter((b) => b.right > 0 && b.left < 100 && b.right > b.left)
      .map((b) => ({ left: b.left, width: b.right - b.left, approx: b.approx }));

    const ticks: { at: number; label: string }[] = [];
    for (let t = winStart; t <= winEnd + 1; t += 3 * HOUR) {
      ticks.push({ at: pct(t), label: DateTime.fromMillis(t).setZone(tz).toFormat("HH") });
    }

    const com =
      centerOfMassTs != null && centerOfMassTs >= winStart && centerOfMassTs <= winEnd
        ? {
            at: pct(centerOfMassTs),
            label: DateTime.fromMillis(centerOfMassTs).setZone(tz).toFormat("HH:mm"),
          }
        : null;

    return { blocks, ticks, com, overflow, empty: clean.length === 0 };
  }, [spans, tz, date, centerOfMassTs]);

  return (
    <figure className="occ" aria-label="Focus and pause blocks across the day">
      <div className="occ-track" style={{ height }}>
        {model.ticks.map((tk, i) => (
          <span key={i} className="occ-gridline" style={{ left: `${tk.at}%` }} />
        ))}
        {model.blocks.map((b, i) => (
          <span
            key={i}
            className={b.approx ? "occ-block occ-block-approx" : "occ-block"}
            style={{ left: `${b.left}%`, width: `${b.width}%` }}
          />
        ))}
        {model.com && (
          <span
            className="occ-com"
            style={{ left: `${model.com.at}%` }}
            title={`focus centre of gravity · ${model.com.label}`}
          />
        )}
        {model.overflow && <span className="occ-overflow" aria-label="continues past the 24h window">▸</span>}
      </div>

      <div className="occ-ticks">
        {model.ticks.map((tk, i) => (
          <span key={i} className="occ-tick" style={{ left: `${tk.at}%` }}>
            {tk.label}
          </span>
        ))}
      </div>

      {model.empty && <p className="occ-empty">No focus spans recorded for this day.</p>}
    </figure>
  );
}
