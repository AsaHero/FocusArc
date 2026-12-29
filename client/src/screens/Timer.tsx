import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FlipClock } from "../components/FlipClock";
import { DayArc, type DayArcState } from "../components/DayArc";
import { Button } from "../components/Button";
import { Logo } from "../components/Logo";
import { useStore, liveTodayMs } from "../store";
import { hms } from "../format";
import { randomQuote } from "../quotes";
import { toggleFullscreen, useIsFullscreen } from "../fullscreen";
import "./Timer.css";

/** Re-render roughly 4x/second so the seconds digit stays crisp. */
function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

const ICON = { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const PlayIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M7 5l12 7-12 7V5z" fill="currentColor" stroke="none" />
  </svg>
);
const PauseIcon = () => (
  <svg {...ICON} aria-hidden>
    <line x1="8" y1="5" x2="8" y2="19" />
    <line x1="16" y1="5" x2="16" y2="19" />
  </svg>
);
const EndDayIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M20.5 13.2A8.5 8.5 0 1 1 10.8 3.5a6.6 6.6 0 0 0 9.7 9.7z" />
  </svg>
);
const EnterFsIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4" />
  </svg>
);
const ExitFsIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M9 4v4a1 1 0 0 1-1 1H4M15 4v4a1 1 0 0 0 1 1h4M9 20v-4a1 1 0 0 0-1-1H4M15 20v-4a1 1 0 0 1 1-1h4" />
  </svg>
);

const Kbd = ({ children }: { children: ReactNode }) => <kbd className="kbd">{children}</kbd>;

// The line on show survives a trip to another screen and back: coming back
// from the end-of-day preview must find the clock and the arc where they were.
let shownQuote: string | null = null;

export function Timer() {
  const { active, today, anchorAt, lastClosed, start, pause, resume, openDayEnd, setPhase } =
    useStore();
  const tz = useStore((s) => s.settings?.timezone) ?? "local";
  const running = active?.state === "running";
  const now = useNow(running);
  const fullscreen = useIsFullscreen();
  const streak = today?.streak ?? 0;
  // Work already finished today: the day was closed (or, in old data, a session
  // was stopped), and Start returns to it rather than beginning from zero.
  const workedToday = (today?.sessions ?? []).some((x) => x.state === "done" && x.durationMs > 0);
  const canEndDay = !!active || (!!today?.open && workedToday);

  // Motivational line: a fresh quote each time the clock is started, and an
  // automatic rotation once an hour otherwise.
  const [quote, setQuote] = useState(() => shownQuote ?? randomQuote());
  useEffect(() => {
    shownQuote = quote;
  }, [quote]);

  useEffect(() => {
    const id = setInterval(() => setQuote((q) => randomQuote(q)), 60 * 60 * 1000);
    return () => clearInterval(id);
  }, []);

  const startedRef = useRef(!!active);
  useEffect(() => {
    const running = !!active;
    // Pick a new quote on the transition from idle → an active session, which
    // also covers keyboard (Space) starts that bypass the button handler.
    if (running && !startedRef.current) setQuote((q) => randomQuote(q));
    startedRef.current = running;
  }, [active]);

  // The clock shows the day, not the stretch since the last pause: it never
  // drops back to zero after a pause or a return to the day.
  const { h, m, s } = hms(liveTodayMs({ active, anchorAt, today }, now));

  // The arc under the clock is the day so far. After the day is closed it stays
  // unfolded — also when the date has already rolled over and "today" is empty —
  // until the next day starts.
  const arcDay = today && today.sessions.length === 0 && lastClosed ? lastClosed : today;
  // Stable between day updates: this screen re-renders four times a second,
  // the arc should only move when the day's spans do.
  const arcSpans = useMemo(() => (arcDay?.sessions ?? []).flatMap((x) => x.spans), [arcDay]);
  const arcState: DayArcState = active
    ? running
      ? "running"
      : "paused"
    : arcDay && !arcDay.open && arcDay.sessions.length > 0
      ? "closed"
      : "idle";

  // End day hands the arc over: where it is on screen and whether its last
  // block stands, so the end-of-day arc can start as this one and bend. With
  // reduced motion (or no arc) the end-of-day screen simply appears.
  const stageRef = useRef<HTMLDivElement>(null);
  const endDay = () => {
    const svg = stageRef.current?.querySelector(".dayarc-svg");
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!svg || still) return openDayEnd();
    const r = svg.getBoundingClientRect();
    openDayEnd({ left: r.left, top: r.top, width: r.width, running: !!running });
  };
  // Once handed over, this screen is only fading out underneath: its own arc
  // must not show through the one that is bending.
  const handedOver = useStore((s) => s.phase === "dayEnd" && s.morph);

  return (
    <div className={`screen timer-screen${running ? " ambient" : ""}${handedOver ? " is-leaving" : ""}`}>
      <header className="timer-header">
        <div className="timer-brand">
          <Logo size={22} />
          <span className="timer-wordmark">FocusArc</span>
        </div>
        <nav className="timer-actions">
          <button className="timer-navbtn" onClick={() => setPhase("history")}>
            History
          </button>
          <button className="timer-navbtn" onClick={() => setPhase("settings")}>
            Settings
          </button>
          <button
            className="timer-fs"
            onClick={toggleFullscreen}
            title={fullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
            aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
          >
            {fullscreen ? <ExitFsIcon /> : <EnterFsIcon />}
          </button>
        </nav>
      </header>

      <p className="timer-quote">“{quote}”</p>

      <div className="timer-stage" ref={stageRef}>
        <FlipClock h={h} m={m} s={s} />
        {arcDay && (
          <DayArc
            spans={arcSpans}
            tz={tz}
            date={arcDay.date}
            mode="live"
            shape="shallow"
            state={arcState}
          />
        )}
      </div>

      <div className="timer-today">
        {streak > 0 && <span className="muted">🔥 {streak}d</span>}
      </div>

      <div className="timer-controls">
        {!active ? (
          <Button variant="solid" onClick={() => void start()}>
            <PlayIcon /> {workedToday ? "Continue day" : "Start"}
          </Button>
        ) : running ? (
          <Button variant="ghost" onClick={() => void pause()}>
            <PauseIcon /> Pause
          </Button>
        ) : (
          <Button variant="solid" onClick={() => void resume()}>
            <PlayIcon /> Resume
          </Button>
        )}
        {canEndDay && (
          <Button variant="ghost" onClick={endDay}>
            <EndDayIcon /> End day
          </Button>
        )}
      </div>

      <div className="timer-hints">
        <span>
          <Kbd>Space</Kbd>{" "}
          {!active ? (workedToday ? "continue" : "start") : running ? "pause" : "resume"}
        </span>
        <span><Kbd>F</Kbd> fullscreen</span>
      </div>
    </div>
  );
}
