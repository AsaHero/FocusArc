import { useEffect } from "react";
import { AnimatePresence, motion, type Variants } from "framer-motion";
import { useStore, type Phase } from "./store";
import { useDocumentTitle } from "./useDocumentTitle";
import { toggleFullscreen } from "./fullscreen";
import { readCache } from "./cache";
import { Splash } from "./screens/Splash";
import { Auth } from "./screens/Auth";
import { Greeting } from "./screens/Greeting";
import { Timer } from "./screens/Timer";
import { DayEnd } from "./screens/DayEnd";
import { Settings } from "./screens/Settings";
import { Account } from "./screens/Account";
import { History } from "./screens/History";
import { Day } from "./screens/Day";

// Returning users (we have a cached session) get a brief splash; first-ever
// boots get the full branded dwell.
const SPLASH_MS = readCache() ? 600 : 2000;

const SCREENS: Record<Phase, () => JSX.Element> = {
  splash: Splash,
  auth: Auth,
  greeting: Greeting,
  timer: Timer,
  dayEnd: DayEnd,
  settings: Settings,
  account: Account,
  history: History,
  day: Day,
};

export default function App() {
  const phase = useStore((s) => s.phase);
  const boot = useStore((s) => s.boot);
  const setPhase = useStore((s) => s.setPhase);

  useDocumentTitle();

  // Load data + hold the splash for a minimum dwell, then reveal the app.
  useEffect(() => {
    let cancelled = false;
    const minSplash = new Promise((r) => setTimeout(r, SPLASH_MS));
    Promise.all([boot(), minSplash]).then(() => {
      if (cancelled) return;
      if (useStore.getState().phase === "splash") {
        setPhase(useStore.getState().bootTarget);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [boot, setPhase]);

  // Global keyboard shortcuts (ignored while typing in a field).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;

      const s = useStore.getState();
      if (!s.authed) return;

      if (e.key === "Escape") {
        if (s.phase === "day") {
          e.preventDefault();
          s.setPhase("history");
        } else if (s.phase === "settings" || s.phase === "account" || s.phase === "history") {
          e.preventDefault();
          s.setPhase("timer");
        } else if (
          s.phase === "dayEnd" &&
          s.dayEnd?.kind === "preview" &&
          !s.dayEnd.closing &&
          !s.dayEnd.result
        ) {
          // Esc on the end-of-day preview = "Still working".
          e.preventDefault();
          s.leaveDayEnd();
        }
        return;
      }
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleFullscreen();
        return;
      }
      // The day's one control: Space starts (or continues) the day, then
      // toggles pause. Only on the timer screen.
      if (s.phase !== "timer") return;
      if (e.code === "Space") {
        e.preventDefault();
        if (!s.active) void s.start();
        else if (s.active.state === "running") void s.pause();
        else void s.resume();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const Screen = SCREENS[phase];
  // Timer ⇄ end of day can be one continuous move — the timer's arc bends into
  // the day arc. Then the two screens overlap instead of taking turns.
  const morph = useStore((s) => s.morph);

  return (
    <div className="app">
      <AnimatePresence mode={morph ? "sync" : "wait"} custom={morph}>
        <motion.div
          key={phase}
          custom={morph}
          variants={screenVariants(phase)}
          initial="initial"
          animate="animate"
          exit="exit"
          style={{ position: "absolute", inset: 0 }}
        >
          <Screen />
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

const SLIDE = { duration: 0.2, ease: "easeOut" } as const;

/**
 * How a screen arrives and leaves. Ordinarily: a short fade with a nudge. In a
 * morph (`custom` = true) nothing may shift, because the arc is being handed
 * over in place:
 *  - the end-of-day screen is there at once and choreographs itself; on the way
 *    back it holds its (by then bare) arc until the timer has faded in under it;
 *  - the timer just fades.
 */
function screenVariants(phase: Phase): Variants {
  return {
    initial: (morph: boolean) =>
      morph ? { opacity: phase === "dayEnd" ? 1 : 0, y: 0 } : { opacity: 0, y: 8 },
    animate: (morph: boolean) => ({
      opacity: 1,
      y: 0,
      transition: morph ? { duration: 0.25, ease: "easeOut" } : SLIDE,
    }),
    exit: (morph: boolean) =>
      morph
        ? phase === "dayEnd"
          ? { opacity: 0, transition: { duration: 0.12, delay: 0.25 } }
          : { opacity: 0, transition: { duration: 0.3, ease: "easeOut" } }
        : { opacity: 0, y: -8, transition: SLIDE },
  };
}
