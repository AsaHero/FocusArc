import { create } from "zustand";
import {
  api,
  tokens,
  setLogoutHandler,
  refreshAccessToken,
  type ActiveSession,
  type DaySummary,
  type History,
  type PublicSettings,
  type UnclosedDay,
} from "./api";
import { readCache, writeCache, clearCache, cacheFromBootstrap, type CacheShape } from "./cache";

export type Phase =
  | "splash"
  | "auth"
  | "greeting"
  | "timer"
  | "dayEnd"
  | "settings"
  | "account"
  | "history"
  | "day";

interface GreetingPayload {
  text: string;
  name: string;
  date: string;
}

/** The end-of-day screen: a preview before closing, then the result after. */
export interface DayEndState {
  /** "preview" — End day was pressed; "unclosed" — a day left paused overnight, asked on entry. */
  kind: "preview" | "unclosed";
  /** When the screen opened. A block still running is drawn up to here and does not grow. */
  at: number;
  /** The day as it stood at `at`; replaced by the final day once it is closed. */
  day: DaySummary;
  unclosed: UnclosedDay | null;
  closing: boolean;
  /** Closing failed (network, server) — nothing was closed. */
  error: string | null;
  /** Set once the day is closed. */
  result: { reportSent: boolean; reportError?: string } | null;
}

interface AppState {
  booted: boolean;
  phase: Phase;
  /** Destination chosen during boot, applied by App after the splash dwell. */
  bootTarget: Phase;
  authed: boolean;
  settings: PublicSettings | null;
  today: DaySummary | null;
  active: ActiveSession | null;
  /** client timestamp (ms) when `active.elapsedMs` was measured, for live ticking */
  anchorAt: number;
  greeting: GreetingPayload | null;
  dayEnd: DayEndState | null;
  /** The day closed in this sitting — the timer keeps its arc until the next start. */
  lastClosed: DaySummary | null;
  history: History | null;
  /** Focus-day label the Day page is showing, set by openDay(). */
  dayDate: string | null;
  cache: CacheShape | null;

  boot: () => Promise<void>;
  connectEvents: () => void;
  disconnectEvents: () => void;
  setPhase: (p: Phase) => void;
  openDay: (date: string) => void;
  login: (name: string, password: string) => Promise<void>;
  register: (name: string, password: string, timezone: string) => Promise<void>;
  logout: () => Promise<void>;
  dismissGreeting: () => Promise<void>;
  start: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  /** End day: open the preview. Changes nothing until closeDay(). */
  openDayEnd: () => void;
  /** Confirm on the end-of-day screen: close the day and send the report. */
  closeDay: () => Promise<void>;
  /** Back out of the end-of-day screen: "Still working" / "Continue this day". */
  keepWorking: () => Promise<void>;
  /** Leave the end-of-day screen after the day has been closed. */
  finishDayEnd: () => Promise<void>;
  refreshToday: () => Promise<void>;
  loadHistory: () => Promise<void>;
  saveSettings: (patch: {
    timezone?: string;
    telegramBotToken?: string;
    telegramChannelId?: string;
  }) => Promise<void>;
}

/** Live elapsed ms for the active session given the current store snapshot. */
export function liveElapsed(s: Pick<AppState, "active" | "anchorAt">, now: number): number {
  if (!s.active) return 0;
  if (s.active.state === "running") return s.active.elapsedMs + (now - s.anchorAt);
  return s.active.elapsedMs;
}

/** Live total for the day: its finished sessions plus the active one, ticking while it runs. */
export function liveTodayMs(
  s: Pick<AppState, "active" | "anchorAt" | "today">,
  now: number
): number {
  const done = (s.today?.sessions ?? [])
    .filter((x) => x.state === "done")
    .reduce((sum, x) => sum + x.durationMs, 0);
  return done + liveElapsed(s, now);
}

function setActive(set: (p: Partial<AppState>) => void, active: ActiveSession | null) {
  set({ active, anchorAt: Date.now() });
}

// ---- real-time sync (SSE) --------------------------------------------------

type SetFn = (p: Partial<AppState>) => void;
type GetFn = () => AppState;
interface SyncPayload {
  active: ActiveSession | null;
  today: DaySummary;
}

let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnecting = false;

function closeEventStream() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnecting = false;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function openEventStream(set: SetFn, get: GetFn) {
  closeEventStream();
  const access = tokens.access();
  if (!access) return;

  const es = new EventSource(`/api/events?token=${encodeURIComponent(access)}`);
  eventSource = es;

  es.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data) as SyncPayload;
      setActive(set, data.active);
      set({ today: data.today });
      persistToday(get, data.today);
    } catch {
      /* ignore malformed frame */
    }
  };

  es.onerror = () => {
    if (eventSource !== es) return;
    // A rejected/expired token closes the stream permanently — refresh and
    // reconnect. Transient drops leave readyState CONNECTING; the browser
    // auto-retries those, so we don't interfere.
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      eventSource = null;
      scheduleReconnect(set, get);
    }
  };
}

function scheduleReconnect(set: SetFn, get: GetFn) {
  if (reconnecting) return;
  reconnecting = true;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    reconnecting = false;
    if (!tokens.has()) return;
    const ok = await refreshAccessToken().catch(() => false);
    if (ok) openEventStream(set, get);
  }, 1500);
}

export const useStore = create<AppState>((set, get) => ({
  booted: false,
  phase: "splash",
  bootTarget: "auth",
  authed: false,
  settings: null,
  today: null,
  active: null,
  anchorAt: Date.now(),
  greeting: null,
  dayEnd: null,
  lastClosed: null,
  history: null,
  dayDate: null,
  cache: readCache(),

  boot: async () => {
    // No token → straight to auth. (Splash still dwells in App.)
    if (!tokens.has()) {
      set({ booted: true, authed: false, bootTarget: "auth" });
      return;
    }
    try {
      const b = await api.bootstrap();
      const cache = cacheFromBootstrap(b);
      writeCache(cache);
      set({
        booted: true,
        authed: true,
        settings: b.settings,
        today: b.today,
        active: b.active,
        anchorAt: Date.now(),
        greeting: { text: b.greeting.text, name: b.greeting.name, date: b.greeting.date },
        cache,
      });

      // A day left paused overnight is settled first: close it or keep going.
      let target: Phase = "timer";
      if (b.unclosedDay) target = "dayEnd";
      else if (b.active) target = "timer";
      else if (b.greeting.due) target = "greeting";
      set({
        bootTarget: target,
        dayEnd: b.unclosedDay
          ? {
              kind: "unclosed",
              at: Date.now(),
              day: b.today,
              unclosed: b.unclosedDay,
              closing: false,
              error: null,
              result: null,
            }
          : null,
      });

      get().connectEvents();
    } catch {
      // Token invalid/expired and refresh failed → auth screen.
      tokens.clear();
      set({ booted: true, authed: false, bootTarget: "auth" });
    }
  },

  connectEvents: () => openEventStream(set, get),
  disconnectEvents: () => closeEventStream(),

  setPhase: (phase) => set({ phase }),

  openDay: (date) => set({ dayDate: date, phase: "day" }),

  login: async (name, password) => {
    const r = await api.login(name, password);
    tokens.set(r.accessToken, r.refreshToken);
    await get().boot();
    set({ phase: get().bootTarget === "auth" ? "timer" : get().bootTarget });
  },

  register: async (name, password, timezone) => {
    const r = await api.register(name, password, timezone);
    tokens.set(r.accessToken, r.refreshToken);
    await get().boot();
    set({ phase: "greeting" });
  },

  logout: async () => {
    closeEventStream();
    await api.logout();
    tokens.clear();
    clearCache();
    set({
      authed: false,
      settings: null,
      today: null,
      active: null,
      greeting: null,
      dayEnd: null,
      lastClosed: null,
      history: null,
      cache: null,
      phase: "auth",
    });
  },

  dismissGreeting: async () => {
    set({ phase: "timer" });
    try {
      await api.greetingSeen();
    } catch {
      /* non-critical */
    }
  },

  // start / pause / resume answer with the day as well as the session, so the
  // arc's blocks follow at once instead of waiting for the event stream.
  start: async () => {
    const { active, today } = await api.start();
    setActive(set, active);
    set({ today, lastClosed: null, phase: "timer" });
  },

  pause: async () => {
    const id = get().active?.id;
    if (!id) return;
    const { active, today } = await api.pause(id);
    setActive(set, active);
    set({ today });
  },

  resume: async () => {
    const id = get().active?.id;
    if (!id) return;
    const { active, today } = await api.resume(id);
    setActive(set, active);
    set({ today });
  },

  openDayEnd: () => {
    const today = get().today;
    if (!today) return;
    set({
      phase: "dayEnd",
      dayEnd: {
        kind: "preview",
        at: Date.now(),
        day: today,
        unclosed: null,
        closing: false,
        error: null,
        result: null,
      },
    });
  },

  closeDay: async () => {
    const cur = get().dayEnd;
    if (!cur || cur.closing || cur.result) return;
    set({ dayEnd: { ...cur, closing: true, error: null } });
    try {
      const { day, today, reportSent, reportError } = await api.endDay();
      set({
        active: null,
        anchorAt: Date.now(),
        today,
        lastClosed: day,
        dayEnd: { ...cur, day, closing: false, error: null, result: { reportSent, reportError } },
      });
      persistToday(get, today);
    } catch (e) {
      set({ dayEnd: { ...cur, closing: false, error: (e as Error).message } });
    }
  },

  keepWorking: async () => {
    const cur = get().dayEnd;
    if (cur?.kind === "unclosed") {
      try {
        await api.continueDay();
      } catch {
        /* the day stays open either way; the question returns on the next entry */
      }
    }
    set({ phase: "timer", dayEnd: null });
  },

  finishDayEnd: async () => {
    if (get().dayEnd?.kind !== "unclosed") {
      set({ phase: "timer", dayEnd: null });
      return;
    }
    // Yesterday is settled — boot again for today's state and greeting.
    await get().boot();
    set({ phase: get().bootTarget });
  },

  refreshToday: async () => {
    const { today } = await api.today();
    set({ today });
  },

  loadHistory: async () => {
    const { history } = await api.history();
    set({ history });
  },

  saveSettings: async (patch) => {
    const { settings } = await api.updateSettings(patch);
    set({ settings });
  },
}));

function persistToday(get: () => AppState, today: DaySummary) {
  const cache = get().cache;
  writeCache({
    name: cache?.name ?? get().settings?.name ?? "",
    onboarded: true,
    todayDate: today.date,
    totalMs: today.totalMs,
    streak: today.streak,
  });
}

// When a refresh ultimately fails, drop straight back to the auth screen.
setLogoutHandler(() => {
  closeEventStream();
  clearCache();
  useStore.setState({
    authed: false,
    settings: null,
    today: null,
    active: null,
    greeting: null,
    dayEnd: null,
    lastClosed: null,
    history: null,
    cache: null,
    phase: "auth",
  });
});
