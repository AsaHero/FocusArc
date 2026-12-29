import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { DateTime } from "luxon";
import {
  ANCHOR_HOUR,
  ARC_SWEEP,
  BASE_RATIO,
  RISE_RATIO,
  arcAngle,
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
 *  - live:   the day as it happens. Finished blocks lie flat; only the block in
 *            progress stands and grows, and it lies down again on pause. A mark
 *            shows "now". Once the day is closed the whole silhouette stands.
 *            Quiet by design: no pointer reactions, a refresh every few
 *            seconds instead of continuous motion. (Timer)
 */
export type DayArcMode = "raised" | "reveal" | "live";

/** "full" is the 270° arc of the report; "shallow" is the gentle arc under the timer's clock. */
export type DayArcShape = "full" | "shallow";

/** What the timer is doing — only read in live mode. */
export type DayArcState = "idle" | "running" | "paused" | "closed";

interface Props {
  spans: SpanView[];
  /** IANA zone the day is read in; "local" falls back to the browser's. */
  tz: string;
  /** Focus-day label, YYYY-MM-DD. */
  date: string;
  mode: DayArcMode;
  shape?: DayArcShape;
  state?: DayArcState;
  /**
   * Reveal only: begin as the timer's shallow arc, where it was on screen, and
   * bend into the day arc while the blocks rise. `leaving` plays it back.
   */
  morph?: DayArcMorph;
  /**
   * Freeze the arc at this moment: an open block is drawn up to here and does
   * not grow. Without it an open block follows the clock.
   */
  now?: number;
}

export interface DayArcMorph {
  /** The timer's arc on screen (its SVG box, viewport px). */
  from: { left: number; top: number; width: number };
  /** The timer was running: the block in progress stands from the start. */
  running: boolean;
  /** Bend back into the timer's arc, then call `onLeft`. */
  leaving: boolean;
  onLeft: () => void;
}

/** Where the arc sits in its viewBox, and how thick blocks are on it. */
interface Geometry {
  w: number;
  h: number;
  cx: number;
  cy: number;
  rin: number; // inner radius — the common inner edge of all blocks
  sweep: number;
  base: number; // thickness of a flat block
  rise: number; // extra thickness of a block at full height
}

// The report's arc. Thickness follows the shared ratios of the inner radius,
// so this screen and the Telegram image agree at any size.
const FULL_RIN = 180;
const FULL: Geometry = {
  w: 600,
  h: 440,
  cx: 300,
  cy: 264,
  rin: FULL_RIN,
  sweep: ARC_SWEEP,
  base: FULL_RIN * BASE_RATIO,
  rise: FULL_RIN * RISE_RATIO,
};

// The timer's arc: the same time scale bent only slightly, in place of the
// line under the clock. A 404-wide chord rising 22 at its middle; a block in
// progress grows 13 above the 3-thick flat line.
const SHALLOW_CHORD = 404;
const SHALLOW_SAG = 22;
const SHALLOW_BASE = 3;
const SHALLOW_RISE = 13;
const SHALLOW_TOP = 12; // headroom for the glow
const SHALLOW_RIN = (SHALLOW_CHORD ** 2 / 4 + SHALLOW_SAG ** 2) / (2 * SHALLOW_SAG);
const SHALLOW: Geometry = {
  w: 420,
  h: SHALLOW_TOP + SHALLOW_BASE + SHALLOW_RISE + SHALLOW_SAG + 8,
  cx: 210,
  cy: SHALLOW_TOP + SHALLOW_BASE + SHALLOW_RISE + SHALLOW_RIN,
  rin: SHALLOW_RIN,
  sweep: 2 * Math.asin(SHALLOW_CHORD / (2 * SHALLOW_RIN)),
  base: SHALLOW_BASE,
  rise: SHALLOW_RISE,
};

const EASE_MS = 130; // time constant of a block's rise
const SETTLE_MS = 420; // after the last block starts rising, until it has landed
const RAISED_STAGGER_MS = 45;
const REVEAL_DELAY_MS = 300; // the flat arc is shown for a beat first
const REVEAL_STAGGER_MS = 110;
const LABEL_FADE_MS = 250; // the longest block's label fading in closes the reveal
const REVEAL_MAX_MS = 1900; // the whole reveal, however many blocks — under two seconds
const LABEL_GAP = 16; // longest block's duration label, outside its outer edge
const MORPH_MS = 800; // the timer's arc bends into the day arc
const MORPH_RISE_AT_MS = 560; // blocks start rising as the bend completes
const MORPH_MAX_MS = 2250; // bend and reveal together
const MORPH_BACK_SPEED = 2.4; // going back is a retreat, not a ceremony
const LIVE_REFRESH_MS = 5_000; // live mode re-reads the clock this often; growth stays imperceptible

/** Step between blocks in a reveal: 110 ms, or less when the day has many. */
function revealStagger(count: number, delay: number, max: number): number {
  if (count < 2) return 0;
  const room = max - delay - SETTLE_MS - LABEL_FADE_MS;
  return Math.min(REVEAL_STAGGER_MS, room / (count - 1));
}

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

/**
 * One arc bending into another: sweep and arc length interpolate and the
 * radius follows, while the apex (the top of the arc) travels in a straight
 * line. Blocks keep their place in time throughout.
 */
function bend(a: Geometry, b: Geometry, p: number): Geometry {
  const sweep = lerp(a.sweep, b.sweep, p);
  const rin = lerp(a.rin * a.sweep, b.rin * b.sweep, p) / sweep;
  return {
    w: b.w,
    h: b.h,
    cx: lerp(a.cx, b.cx, p),
    cy: lerp(a.cy - a.rin, b.cy - b.rin, p) + rin,
    rin,
    sweep,
    base: lerp(a.base, b.base, p),
    rise: lerp(a.rise, b.rise, p),
  };
}

/**
 * The morph's clock: ms along the bend, running forward to MORPH_MS, or back
 * to 0 (faster) when `leaving` — at which point `onLeft` fires once.
 */
function useMorphTime(active: boolean, leaving: boolean, onLeft: (() => void) | undefined): number {
  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const left = useRef(false);
  const onLeftRef = useRef(onLeft);
  onLeftRef.current = onLeft;

  useEffect(() => {
    if (!active) {
      // Nothing to play back: leave at once.
      if (leaving && !left.current) {
        left.current = true;
        onLeftRef.current?.();
      }
      return;
    }
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const next = leaving
        ? Math.max(0, tRef.current - dt * MORPH_BACK_SPEED)
        : Math.min(MORPH_MS, tRef.current + dt);
      tRef.current = next;
      setT(next);
      if (leaving && next <= 0) {
        if (!left.current) {
          left.current = true;
          onLeftRef.current?.();
        }
        return;
      }
      if (!leaving && next >= MORPH_MS) return;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [active, leaving]);

  return active ? t : MORPH_MS;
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

/**
 * The current time, re-read every `everyMs` while `ticking`, and at once when
 * the tab comes back from the background — so a block that grew unseen takes
 * its real height immediately.
 */
function useNow(ticking: boolean, everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setNow(Date.now());
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    tick();
    const id = setInterval(tick, everyMs);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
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
function useRaise(
  targets: number[],
  entrance: Entrance | null,
  reduce: boolean,
  /** Blocks that already stand when the arc appears: no waiting, no rising. */
  standing: boolean[] = []
): number[] {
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
        const due = standing[i] || stagger == null || now >= t0 + stagger * i;
        const goal = due ? target : 0;
        let r = raise.current[i] ?? (standing[i] ? 1 : 0);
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

  return targets.map((target, i) => raise.current[i] ?? (reduce || standing[i] ? target : 0));
}

/** True once the entrance has finished — the moment the longest block lights up. */
function useEntranceDone(count: number, entrance: Entrance | null, reduce: boolean): boolean {
  const immediate = reduce || entrance == null;
  const [done, setDone] = useState(immediate);
  useEffect(() => {
    if (immediate || entrance == null) {
      setDone(true);
      return;
    }
    const total = entrance.delay + entrance.stagger * Math.max(0, count - 1) + SETTLE_MS;
    const id = setTimeout(() => setDone(true), total);
    return () => clearTimeout(id);
    // Runs once per mount: the entrance never replays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [immediate]);
  return done;
}

export function DayArc({
  spans,
  tz,
  date,
  mode,
  shape = "full",
  state = "idle",
  morph,
  now: frozenNow,
}: Props) {
  const reduce = usePrefersReducedMotion();
  const svgRef = useRef<SVGSVGElement>(null);

  // Morph: the timer's arc, expressed in this SVG's own units, is where the
  // bend starts. Measured before the first paint so the hand-over is seamless.
  const [bendFrom, setBendFrom] = useState<Geometry | null>(null);
  useLayoutEffect(() => {
    const own = svgRef.current?.getBoundingClientRect();
    if (!morph || reduce || shape !== "full" || !own || !own.width) return;
    const k = own.width / FULL.w; // px per unit here
    const ks = morph.from.width / SHALLOW.w; // px per unit on the timer
    const u = ks / k;
    setBendFrom({
      w: FULL.w,
      h: FULL.h,
      cx: (morph.from.left + SHALLOW.cx * ks - own.left) / k,
      cy: (morph.from.top + SHALLOW.cy * ks - own.top) / k,
      rin: SHALLOW.rin * u,
      sweep: SHALLOW.sweep,
      base: SHALLOW.base * u,
      rise: SHALLOW.rise * u,
    });
    // Measured once: the hand-over happens when the arc mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const bending = bendFrom != null;
  const leaving = morph?.leaving === true;
  const morphT = useMorphTime(bending, leaving, morph?.onLeft);
  const bent = easeInOut(clamp01(morphT / MORPH_MS)); // 0 = the timer's arc, 1 = the day arc
  const g =
    shape === "shallow" ? SHALLOW : bendFrom && bent < 1 ? bend(bendFrom, FULL, bent) : FULL;
  const live = mode === "live";
  const interactive = mode === "raised";
  const hasOpen = spans.some((s) => s.endTs == null);
  const clockNow = useNow(frozenNow == null && (live || hasOpen), live ? LIVE_REFRESH_MS : 30_000);
  // New spans arrive between clock ticks (a resume just opened one): read the
  // time again with them, or the fresh block would wait for the next tick.
  const spansAt = useMemo(() => Date.now(), [spans]);
  const now = frozenNow ?? Math.max(clockNow, spansAt);

  const layout = useMemo(() => {
    const anchor = DateTime.fromISO(date, { zone: tz })
      .set({ hour: ANCHOR_HOUR, minute: 0, second: 0, millisecond: 0 })
      .toMillis();
    return layoutDay(spans, anchor, now);
  }, [spans, tz, date, now]);
  const { blocks } = layout;

  const polar = (r: number, a: number) =>
    [g.cx + r * Math.cos(a), g.cy + r * Math.sin(a)] as const;
  const angle = (frac: number) => arcAngle(frac, g.sweep);
  /** Annular sector between two radii — one block of the arc. */
  const sector = (a: number, b: number, r0: number, r1: number) => {
    const large = b - a > Math.PI ? 1 : 0;
    const [x1, y1] = polar(r1, a);
    const [x2, y2] = polar(r1, b);
    const [x3, y3] = polar(r0, b);
    const [x4, y4] = polar(r0, a);
    return `M${x1} ${y1}A${r1} ${r1} 0 ${large} 1 ${x2} ${y2}L${x3} ${y3}A${r0} ${r0} 0 ${large} 0 ${x4} ${y4}Z`;
  };
  const thickness = (height: number, raise: number) => g.base + raise * height * g.rise;

  // Which blocks stand. Live: only the one in progress — or all, once the day
  // is closed. Otherwise every block, brought up by the entrance.
  // In a morph the reveal starts later (the arc is still bending) and the block
  // that stood on the timer keeps standing. Leaving lays everything else down.
  const entrance: Entrance | null =
    live || leaving
      ? null
      : mode === "reveal"
        ? morph && !reduce
          ? {
              delay: MORPH_RISE_AT_MS,
              stagger: revealStagger(blocks.length, MORPH_RISE_AT_MS, MORPH_MAX_MS),
            }
          : {
              delay: REVEAL_DELAY_MS,
              stagger: revealStagger(blocks.length, REVEAL_DELAY_MS, REVEAL_MAX_MS),
            }
        : { delay: 0, stagger: RAISED_STAGGER_MS };
  const standsFromTimer = morph?.running === true && !reduce;
  const standing = useMemo(
    () => blocks.map((b) => standsFromTimer && b.open),
    [blocks, standsFromTimer]
  );
  const targets = useMemo(
    () =>
      blocks.map((b, i) => {
        if (leaving) return standing[i] ? 1 : 0;
        if (!live || state === "closed") return 1;
        return state === "running" && b.open ? 1 : 0;
      }),
    [blocks, live, state, leaving, standing]
  );
  const raise = useRaise(targets, entrance, reduce, standing);
  const entranceDone = useEntranceDone(blocks.length, entrance, reduce) && !leaving;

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

  const trackR = g.rin + g.base / 2;
  const [tx0, ty0] = polar(trackR, angle(0));
  const [tx1, ty1] = polar(trackR, angle(1));
  const trackLarge = g.sweep > Math.PI ? 1 : 0;

  // In a reveal the longest block gets its duration written beside it, placed
  // as on the report image: outside the block, anchored away from the arc.
  const top = mode === "reveal" && entranceDone && layout.longest >= 0 ? blocks[layout.longest] : null;
  let topLabel: { x: number; y: number; anchor: "start" | "middle" | "end"; text: string } | null =
    null;
  if (top) {
    const mid = (angle(top.from) + angle(top.to)) / 2;
    const [x, y] = polar(g.rin + thickness(top.height, 1) + LABEL_GAP, mid);
    const cos = Math.cos(mid);
    topLabel = {
      x,
      y,
      anchor: cos < -0.35 ? "end" : cos > 0.35 ? "start" : "middle",
      text: durationLabel(top.durMs),
    };
  }

  // "Now" on the arc — live mode, and not once the day is closed. In a morph it
  // is carried over from the timer and fades as the arc starts to bend.
  const nowMark =
    layout.nowAt != null && ((live && state !== "closed") || (bending && morphT < 260))
      ? polar(trackR, angle(layout.nowAt))
      : null;
  // While bending, the day arc's own furniture comes in late: numbers and
  // labels would only fight the clock that is still fading out underneath.
  const late = bending ? clamp01((bent - 0.7) / 0.3) : 1;
  const totalIn = bending ? clamp01((bent - 0.62) / 0.38) : 1;

  const num = active ? durationLabel(active.durMs) : totalLabel(layout.totalMs);
  const sub = active
    ? `${range(active)}${active.approx ? " · estimated" : ""}`
    : live
      ? "today"
      : "focused";
  const numSize = active
    ? num.length >= 7
      ? 58
      : num.length === 6
        ? 66
        : 74
    : num.length >= 5
      ? 80
      : 96;

  const summary =
    layout.count > 0
      ? `${totalLabel(layout.totalMs)} focused in ${blocksLabel(layout.count)}`
      : "no focus blocks yet";

  return (
    <figure
      className={`dayarc dayarc-${mode} dayarc-${shape}${live ? ` is-${state}` : ""}${bending && bent < 1 ? " is-bending" : ""}`}
    >
      <svg
        ref={svgRef}
        className="dayarc-svg"
        viewBox={`0 0 ${g.w} ${g.h}`}
        role={interactive ? "group" : "img"}
        aria-label={`Focus blocks across the day, ${summary}`}
      >
        <path
          className="dayarc-track"
          d={`M${tx0} ${ty0}A${trackR} ${trackR} 0 ${trackLarge} 1 ${tx1} ${ty1}`}
          strokeWidth={g.base}
        />

        {shape === "full"
          ? layout.ticks.map((tk, i) => {
              const [x, y] = polar(g.rin - 20, angle(tk.at));
              return (
                <text key={i} className="dayarc-tick" x={x} y={y} opacity={late}>
                  {tk.label}
                </text>
              );
            })
          : // On the shallow arc the hours are only notched, to keep the timer quiet.
            layout.ticks.slice(1, -1).map((tk, i) => {
              const [x0, y0] = polar(g.rin - 3, angle(tk.at));
              const [x1, y1] = polar(g.rin - 7, angle(tk.at));
              return <line key={i} className="dayarc-notch" x1={x0} y1={y0} x2={x1} y2={y1} />;
            })}

        {blocks.map((b, i) => {
          // In a morph the block that was in progress keeps its light for a moment.
          const current =
            (live && state === "running" && b.open) || (bending && standing[i] && morphT < 300);
          const lit = live
            ? state === "closed" && b.longest
            : active
              ? i === activeIdx
              : entranceDone && b.longest;
          const cls = [
            "dayarc-block",
            interactive ? "is-interactive" : "",
            lit ? "is-lit" : "",
            current ? "is-current" : "",
            active && i !== activeIdx ? "is-dim" : "",
            b.approx ? "is-approx" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <path
              key={b.index}
              className={cls}
              d={sector(angle(b.from), angle(b.to), g.rin, g.rin + thickness(b.height, raise[i]))}
              // Finished blocks sit back on the timer and come forward as the arc bends.
              opacity={bending && bent < 1 && !current ? lerp(0.7, 1, bent) : undefined}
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

        {nowMark && (
          <circle
            className={`dayarc-now${bending ? (morph?.running ? " is-running" : " is-paused") : ""}`}
            cx={nowMark[0]}
            cy={nowMark[1]}
            r={shape === "shallow" ? 3 : bending ? g.base : 5}
            opacity={bending ? 1 - clamp01(morphT / 250) : undefined}
          />
        )}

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

        {shape === "full" && (
          <>
            <text
              className="dayarc-num"
              x={g.cx}
              y={g.cy + 32}
              style={{ fontSize: numSize }}
              opacity={totalIn}
              aria-live={interactive ? "polite" : undefined}
            >
              {num}
            </text>
            <text className="dayarc-sub" x={g.cx} y={g.cy + 72} opacity={late}>
              {sub}
            </text>
          </>
        )}
      </svg>

      {shape === "full" && !live && (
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
      )}
    </figure>
  );
}
