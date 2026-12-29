import { useEffect, useMemo, useRef, useState } from "react";
import { DateTime } from "luxon";
import { motion } from "framer-motion";
import { Button } from "../components/Button";
import { DayArc } from "../components/DayArc";
import { useStore } from "../store";
import { humanDuration } from "../format";
import "./shared.css";
import "./DayEnd.css";

/**
 * The end of a focus day. End day opens it as a preview: the day's arc unfolds
 * and nothing is closed until "Close day" is confirmed; "Still working" goes
 * back with the data untouched. Once closed, the same screen shows the result.
 * It is also the question asked on entry about a day left paused overnight.
 */
/** In a morph, when the heading, facts and buttons have arrived (see DayEnd.css). */
const MORPH_UI_AT_MS = 1150;

export function DayEnd() {
  // While this screen is on its way out the store has already let go of the
  // day; keep showing the last one so the arc does not vanish mid-transition.
  const liveDayEnd = useStore((s) => s.dayEnd);
  const lastDayEnd = useRef(liveDayEnd);
  if (liveDayEnd) lastDayEnd.current = liveDayEnd;
  const dayEnd = liveDayEnd ?? lastDayEnd.current;
  const tz = useStore((s) => s.settings?.timezone) ?? "local";
  const telegram = useStore((s) => s.settings?.telegramConfigured) ?? false;
  const closeDay = useStore((s) => s.closeDay);
  const keepWorking = useStore((s) => s.keepWorking);
  const leaveDayEnd = useStore((s) => s.leaveDayEnd);
  const finishDayEnd = useStore((s) => s.finishDayEnd);
  const setPhase = useStore((s) => s.setPhase);

  // Nothing to show (e.g. state lost) — the timer is the safe place to be.
  useEffect(() => {
    if (!dayEnd && useStore.getState().phase === "dayEnd") setPhase("timer");
  }, [dayEnd, setPhase]);
  const shown = dayEnd?.day;
  const spans = useMemo(() => (shown?.sessions ?? []).flatMap((s) => s.spans), [shown]);

  // Opened from the timer with its arc handed over: that arc bends into the
  // day arc here, and everything else arrives once it has. Until the buttons
  // are on screen they do nothing — a second click meant for "End day" must
  // not land on "Close day".
  const from = dayEnd?.from ?? null;
  const [settled, setSettled] = useState(from == null);
  useEffect(() => {
    if (from == null) return;
    const id = setTimeout(() => setSettled(true), MORPH_UI_AT_MS);
    return () => clearTimeout(id);
    // Once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const morph = useMemo(
    () =>
      from
        ? {
            from,
            running: from.running,
            leaving: dayEnd?.leaving ?? false,
            onLeft: () => void keepWorking(),
          }
        : undefined,
    [from, dayEnd?.leaving, keepWorking]
  );

  if (!dayEnd) return <div className="screen dayend-screen" />;

  const { day, kind, unclosed, closing, error, result, leaving } = dayEnd;
  const date = DateTime.fromISO(day.date);

  // The streak this day earns once closed. Before closing the server does not
  // count it yet, so the preview already shows the number the report will carry.
  const counted = day.sessions.some((s) => s.state === "done" && s.durationMs > 0);
  const streak = counted || day.totalMs <= 0 ? day.streak : day.streak + 1;

  const closeLabel = closing ? "Closing…" : telegram ? "Close day & send report" : "Close day";

  return (
    <div className="screen dayend-screen">
      <motion.div
        className={`dayend-stack${from ? " is-morph" : ""}${leaving ? " is-leaving" : ""}`}
        // Handed over from the timer: nothing here may move, the arc is in mid-bend.
        initial={from ? false : { opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: "easeOut" }}
      >
        <div className="dayend-head">
          {kind === "unclosed" && !result ? (
            <>
              <span className="eyebrow">Unfinished day</span>
              <h1 className="dayend-title">{date.toFormat("LLLL d")} wasn’t closed</h1>
              {unclosed && (
                <p className="dayend-sub">
                  <span className="mono">{humanDuration(unclosed.totalMs)}</span> · last pause at{" "}
                  <span className="mono">
                    {DateTime.fromMillis(unclosed.lastPauseTs, { zone: tz }).toFormat("HH:mm")}
                  </span>
                </p>
              )}
            </>
          ) : (
            <>
              <span className="eyebrow">{result ? "Day closed" : "End of day"}</span>
              <h1 className="dayend-title">{date.toFormat("cccc, LLL d")}</h1>
            </>
          )}
        </div>

        <DayArc
          spans={spans}
          tz={tz}
          date={day.date}
          mode="reveal"
          now={dayEnd.at}
          morph={morph}
        />

        {streak > 0 && (
          <div className="dayend-streak mono">
            <FlameIcon /> {streak}-day streak
          </div>
        )}

        {result ? (
          <>
            <p className="dayend-status" role="status">
              {result.reportSent ? (
                "Report sent to Telegram."
              ) : result.reportError ? (
                <>
                  Report not sent — <span className="danger">{result.reportError}</span>
                </>
              ) : (
                "The day is closed."
              )}
            </p>
            <div className="row">
              <Button variant="solid" onClick={() => void finishDayEnd()}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            {error && (
              <p className="dayend-status" role="alert">
                Couldn’t close the day — <span className="danger">{error}</span>
              </p>
            )}
            <div className="row dayend-actions">
              <Button
                variant="ghost"
                onClick={() => (kind === "unclosed" ? void keepWorking() : leaveDayEnd())}
                disabled={closing || !settled || leaving}
              >
                {kind === "unclosed" ? "Continue this day" : "Still working"}
              </Button>
              <Button
                variant="solid"
                onClick={() => void closeDay()}
                disabled={closing || !settled || leaving}
              >
                {closeLabel}
              </Button>
            </div>
          </>
        )}
      </motion.div>
    </div>
  );
}

function FlameIcon() {
  return (
    <svg width="14" height="17" viewBox="0 0 18 22" fill="none" aria-hidden>
      <path
        d="M9 1C9 1 3 6 3 13a6 6 0 0 0 12 0c0-3-2-5-2-5s-1 2-2.5 2C9 10 11 6 9 1Z"
        fill="var(--accent)"
      />
    </svg>
  );
}
