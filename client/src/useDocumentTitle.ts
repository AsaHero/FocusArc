import { useEffect, useState } from "react";
import { useStore, liveTodayMs } from "./store";
import { hmsClock } from "./format";

const BASE_TITLE = "FocusArc";

/**
 * Reflect the day's live total — the same number the clock shows — in the browser tab title
 * (`FocusArc — HH:MM:SS`), globally — regardless of which screen is showing.
 * Ticks once a second only while running; shows the base title when no day is in progress.
 */
export function useDocumentTitle(): void {
  const active = useStore((s) => s.active);
  const anchorAt = useStore((s) => s.anchorAt);
  const today = useStore((s) => s.today);
  const running = active?.state === "running";
  const [, force] = useState(0);

  // Re-render once per second while running so the seconds stay fresh.
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);

  useEffect(() => {
    if (!active) {
      document.title = BASE_TITLE;
      return;
    }
    document.title = `${BASE_TITLE} — ${hmsClock(liveTodayMs({ active, anchorAt, today }, Date.now()))}`;
  });

  // Restore the base title when the app unmounts.
  useEffect(() => {
    return () => {
      document.title = BASE_TITLE;
    };
  }, []);
}
