import { DateTime } from "luxon";
import { getUser, currentFocusDate } from "../users.js";
import { daySpans, computeStreak } from "../sessions.js";
import { durationLabel, layoutDay, HOUR_MS, type ArcLayout } from "../shape/arc.js";
import { dayAnchor } from "../time.js";
import { renderReportImage, factsLine, shortDate } from "./render.js";

export interface DayReport {
  image: Buffer;
  caption: string;
}

/**
 * The post's caption — the day's facts as text, so they can be searched,
 * copied and survive a channel export:
 *
 *   Sun, Dec 27 · 10h 0m · 🔥 9
 *   09:18 – 00:17 · 9 blocks · longest 2h 7m
 *   #dec2026 #sunday #10h
 *
 * The first line is what a notification shows. Tags: month, weekday, and the
 * number of whole hours focused.
 */
export function buildCaption(date: string, tz: string, layout: ArcLayout, streak: number): string {
  const day = DateTime.fromISO(date).setLocale("en");
  const head = [shortDate(date), durationLabel(layout.totalMs)];
  if (streak > 0) head.push(`🔥 ${streak}`);

  const lines = [head.join(" · ")];
  const facts = factsLine(layout, tz);
  if (facts) lines.push(`${facts} · longest ${durationLabel(layout.longestMs)}`);
  lines.push(
    [
      `#${day.toFormat("LLLyyyy").toLowerCase()}`,
      `#${day.toFormat("cccc").toLowerCase()}`,
      `#${Math.floor(layout.totalMs / HOUR_MS)}h`,
    ].join(" ")
  );
  return lines.join("\n");
}

/** Build a user's report for a focus day: the arc image and its caption. */
export async function buildReport(
  userId: number,
  date?: string,
  now: number = Date.now()
): Promise<DayReport> {
  const u = getUser(userId);
  if (!u) throw new Error("User not found");
  const d = date ?? currentFocusDate(u, now);
  const layout = layoutDay(daySpans(u.id, d, now), dayAnchor(d, u.timezone), now);
  const streak = computeStreak(u, now);
  return {
    image: await renderReportImage({ date: d, tz: u.timezone, layout, streak }),
    caption: buildCaption(d, u.timezone, layout, streak),
  };
}

async function tg(token: string, method: string, body: FormData) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = await fetch(url, { method: "POST", body });
  const json = (await res.json()) as { ok: boolean; description?: string };
  if (!json.ok) {
    throw new Error(`Telegram ${method} failed: ${json.description ?? res.statusText}`);
  }
  return json;
}

/**
 * Send a user's daily report to their channel as one post: the arc image with
 * the caption. Throws if Telegram is not configured or the API rejects it.
 */
export async function sendReport(userId: number, date?: string): Promise<void> {
  const u = getUser(userId);
  if (!u) throw new Error("User not found");
  if (!u.telegram_bot_token || !u.telegram_channel_id) {
    throw new Error("Telegram is not configured. Add a bot token and channel ID in Settings.");
  }

  const report = await buildReport(userId, date);

  const form = new FormData();
  form.append("chat_id", u.telegram_channel_id);
  form.append(
    "photo",
    new Blob([new Uint8Array(report.image)], { type: "image/png" }),
    "focusarc.png"
  );
  form.append("caption", report.caption);
  await tg(u.telegram_bot_token, "sendPhoto", form);
}
