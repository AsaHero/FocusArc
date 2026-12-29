import { useEffect, useMemo, useReducer, useRef, useState, type MouseEvent } from "react";
import { DateTime } from "luxon";
import {
  ANCHOR_HOUR,
  arcAngle,
  blockThickness,
  blocksLabel,
  durationLabel,
  layoutDay,
  totalLabel,
  type ArcBlock,
} from "@shape/arc";
import type { SpanView } from "../api";
import "./DayArc.css";

/**
 * How the arc behaves:
 *  - raised: every block stands at the height of its duration; blocks rise once
 *            on mount, then the longest lights up. Hover / tap / keyboard focus
 *            shows one block's time in the centre. (Day page)
 *  - reveal: starts as the flat arc of the timer, then the day unfolds block by
 *            block in day order; the longest lights up last with its duration
 *            beside it — the picture that goes to Telegram. Plays once, never
 *            longer than REVEAL_MAX_MS, and does not react to the pointer.
 *            (End of day)
 */
export type DayArcMode = "raised" | "reveal";

interface Props {
  spans: SpanView[];
  /** IANA zone the day is read in; "local" falls back to the browser's. */
  tz: string;
  /** Focus-day label, YYYY-MM-DD. */
  date: string;
  mode: DayArcMode;
  /**
   * Freeze the arc at this moment: an open block is drawn up to here and does
   * not grow. Without it an open block follows the clock.
   */
  now?: number;
}

// Drawing box. Block thickness comes from the shared ratios, so only the
// inner radius is chosen here.
const VIEW_W = 600;
const VIEW_H = 440;
const CX = 300;
const CY = 264;
const RIN = 180;

const EASE_MS = 130; // time constant of a block's rise
const SETTLE_MS = 420; // after the last block starts rising, until it has landed
const RAISED_STAGGER_MS = 45;
const REVEAL_DELAY_MS = 300; // the flat arc is shown for a beat first
const REVEAL_STAGGER_MS = 110;
const LABEL_FADE_MS = 250; // the longest block's label fading in closes the reveal
const REVEAL_MAX_MS = 1900; // the whole reveal, however many blocks — under two seconds
const LABEL_GAP = 16; // longest block's duration label, outside its outer edge

/** Step between blocks in a reveal: 110 ms, or less when the day has many. */
function revealStagger(count: number): number {
  if (count < 2) return 0;
  const room = REVEAL_MAX_MS - REVEAL_DELAY_MS - SETTLE_MS - LABEL_FADE_MS;
  return Math.min(REVEAL_STAGGER_MS, room / (count - 1));
}

const polar = (r: number, a: number) => [CX + r * Math.cos(a), CY + r * Math.sin(a)] as const;

/** Annular sector between two radii — one block of the arc. */
function sectorPath(a: number, b: number, r0: number, r1: number): string {
  const large = b - a > Math.PI ? 1 : 0;
  const [x1, y1] = polar(r1, a);
  const [x2, y2] = polar(r1, b);
  const [x3, y3] = polar(r0, b);
  const [x4, y4] = polar(r0, a);
  return `M${x1} ${y1}A${r1} ${r1} 0 ${large} 1 ${x2} ${y2}L${x3} ${y3}A${r0} ${r0} 0 ${large} 0 ${x4} ${y4}Z`;
}

function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setReduce(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduce;
}

/** A clock that only ticks while something on the arc is still open. */
function useNow(ticking: boolean, everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [ticking, everyMs]);
  return now;
}

interface Entrance {
  delay: number;
  stagger: number;
}

/**
 * Per-block "raise" (0 = flat, 1 = standing at full height), eased toward
 * `targets`. With an `entrance`, block i is held flat until its turn comes, so
 * blocks rise one after another in day order.
 */
function useRaise(targets: number[], entrance: Entrance | null, reduce: boolean): number[] {
  const raise = useRef<number[]>([]);
  const born = useRef<number | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const signature = targets.join(",");
  const delay = entrance?.delay;
  const stagger = entrance?.stagger;

  useEffect(() => {
    if (born.current == null) born.current = performance.now();
    if (reduce) {
      raise.current = [...targets];
      bump();
      return;
    }
    const t0 = born.current + (delay ?? 0);
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      let pending = false;
      raise.current = targets.map((target, i) => {
        const due = stagger == null || now >= t0 + stagger * i;
        const goal = due ? target : 0;
        let r = raise.current[i] ?? 0;
        r += (goal - r) * Math.min(1, dt / EASE_MS);
        if (Math.abs(goal - r) < 0.004) r = goal;
        if (!due || r !== goal) pending = true;
        return r;
      });
      bump();
      if (pending) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
    // `targets` is covered by its signature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, reduce, delay, stagger]);

  return targets.map((target, i) => raise.current[i] ?? (reduce ? target : 0));
}

/** True once the entrance has finished — the moment the longest block lights up. */
function useEntranceDone(count: number, entrance: Entrance, reduce: boolean): boolean {
  const [done, setDone] = useState(reduce);
  useEffect(() => {
    if (reduce) {
      setDone(true);
      return;
    }
    const total = entrance.delay + entrance.stagger * Math.max(0, count - 1) + SETTLE_MS;
    const id = setTimeout(() => setDone(true), total);
    return () => clearTimeout(id);
    // Runs once per mount: the entrance never replays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduce]);
  return done;
}

export function DayArc({ spans, tz, date, mode, now: frozenNow }: Props) {
  const reduce = usePrefersReducedMotion();
  const interactive = mode === "raised";
  const hasOpen = spans.some((s) => s.endTs == null);
  const clockNow = useNow(hasOpen && frozenNow == null, 30_000);
  const now = frozenNow ?? clockNow;

  const layout = useMemo(() => {
    const anchor = DateTime.fromISO(date, { zone: tz })
      .set({ hour: ANCHOR_HOUR, minute: 0, second: 0, millisecond: 0 })
      .toMillis();
    return layoutDay(spans, anchor, now);
  }, [spans, tz, date, now]);
  const { blocks } = layout;

  const entrance: Entrance =
    mode === "reveal"
      ? { delay: REVEAL_DELAY_MS, stagger: revealStagger(blocks.length) }
      : { delay: 0, stagger: RAISED_STAGGER_MS };
  const targets = useMemo(() => blocks.map(() => 1), [blocks]);
  const raise = useRaise(targets, entrance, reduce);
  const entranceDone = useEntranceDone(blocks.length, entrance, reduce);

  // One block can be in focus: under the pointer, or picked by tap / keyboard.
  const [hover, setHover] = useState<number | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => {
    if (picked == null) return;
    const clear = () => setPicked(null);
    document.addEventListener("click", clear);
    return () => document.removeEventListener("click", clear);
  }, [picked]);
  const activeIdx = interactive ? (hover ?? picked) : null;
  const active: ArcBlock | null =
    activeIdx != null && activeIdx < blocks.length ? blocks[activeIdx] : null;

  const clock = (ts: number) => DateTime.fromMillis(ts, { zone: tz }).toFormat("HH:mm");
  const range = (b: ArcBlock) => `${clock(b.startTs)} – ${b.open ? "now" : clock(b.endTs)}`;

  const base = blockThickness(0, RIN, 0);
  const trackR = RIN + base / 2;
  const [tx0, ty0] = polar(trackR, arcAngle(0));
  const [tx1, ty1] = polar(trackR, arcAngle(1));

  // In a reveal the longest block gets its duration written beside it, placed
  // as on the report image: outside the block, anchored away from the arc.
  const top = mode === "reveal" && entranceDone && layout.longest >= 0 ? blocks[layout.longest] : null;
  let topLabel: { x: number; y: number; anchor: "start" | "middle" | "end"; text: string } | null =
    null;
  if (top) {
    const mid = (arcAngle(top.from) + arcAngle(top.to)) / 2;
    const [x, y] = polar(RIN + blockThickness(top.height, RIN) + LABEL_GAP, mid);
    const cos = Math.cos(mid);
    topLabel = {
      x,
      y,
      anchor: cos < -0.35 ? "end" : cos > 0.35 ? "start" : "middle",
      text: durationLabel(top.durMs),
    };
  }

  const num = active ? durationLabel(active.durMs) : totalLabel(layout.totalMs);
  const sub = active ? `${range(active)}${active.approx ? " · estimated" : ""}` : "focused";
  const numSize = active
    ? num.length >= 7
      ? 58
      : num.length === 6
        ? 66
        : 74
    : num.length >= 5
      ? 80
      : 96;

  return (
    <figure className={`dayarc dayarc-${mode}`}>
      <svg
        className="dayarc-svg"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        role="group"
        aria-label={`Focus blocks across the day, ${totalLabel(layout.totalMs)} focused`}
      >
        <path
          className="dayarc-track"
          d={`M${tx0} ${ty0}A${trackR} ${trackR} 0 1 1 ${tx1} ${ty1}`}
          strokeWidth={base}
        />

        {layout.ticks.map((tk, i) => {
          const [x, y] = polar(RIN - 20, arcAngle(tk.at));
          return (
            <text key={i} className="dayarc-tick" x={x} y={y}>
              {tk.label}
            </text>
          );
        })}

        {blocks.map((b, i) => {
          const lit = active ? i === activeIdx : entranceDone && b.longest;
          const cls = [
            "dayarc-block",
            interactive ? "is-interactive" : "",
            lit ? "is-lit" : "",
            active && i !== activeIdx ? "is-dim" : "",
            b.approx ? "is-approx" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <path
              key={b.index}
              className={cls}
              d={sectorPath(
                arcAngle(b.from),
                arcAngle(b.to),
                RIN,
                RIN + blockThickness(b.height, RIN, raise[i])
              )}
              {...(interactive
                ? {
                    tabIndex: 0,
                    role: "img",
                    "aria-label": `${range(b)}, ${durationLabel(b.durMs)}${b.approx ? ", estimated" : ""}`,
                    onPointerEnter: () => setHover(i),
                    onPointerLeave: () => setHover((h) => (h === i ? null : h)),
                    onFocus: () => setPicked(i),
                    onBlur: () => setPicked((p) => (p === i ? null : p)),
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation();
                      setPicked(i);
                    },
                  }
                : { "aria-hidden": true })}
            />
          );
        })}

        {topLabel && (
          <text
            className="dayarc-toplabel"
            x={topLabel.x}
            y={topLabel.y}
            textAnchor={topLabel.anchor}
          >
            {topLabel.text}
          </text>
        )}

        <text
          className="dayarc-num"
          x={CX}
          y={CY + 32}
          style={{ fontSize: numSize }}
          aria-live="polite"
        >
          {num}
        </text>
        <text className="dayarc-sub" x={CX} y={CY + 72}>
          {sub}
        </text>
      </svg>

      <figcaption className="dayarc-caption">
        {layout.firstStartTs != null && layout.lastEndTs != null ? (
          <>
            <span className="mono">
              {clock(layout.firstStartTs)} – {hasOpen ? "now" : clock(layout.lastEndTs)}
            </span>
            {" · "}
            {blocksLabel(layout.count)}
          </>
        ) : (
          "No focus blocks recorded for this day."
        )}
      </figcaption>
    </figure>
  );
}
