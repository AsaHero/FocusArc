# FocusArc

A minimal, premium daily focus timer with a split-flap flip clock, per-user
accounts, day-based focus streaks, and an on-demand Telegram daily report.

Dark, quiet, focused — the timer is the product.

## Stack

- **client/** — React + TypeScript + Vite. Flip-clock UI, Framer Motion screen
  transitions, zustand state, `localStorage` mirror for instant reads.
- **server/** — minimal Node + Express backend: the source of truth in SQLite
  (`better-sqlite3`), username/password auth (scrypt + JWT access/refresh tokens),
  a server-authoritative pause/refresh-safe timer, server-side report image
  rendering (`@napi-rs/canvas`), and Telegram delivery.

## Accounts & streaks

- **Sign up with a unique name + password.** Each user gets private sessions,
  streak, and Telegram config. Tokens live in `localStorage`.
- **Focus days, not calendar days.** Work counts toward the *focus day* you
  started — late-night work that crosses midnight stays on the same day.
- **A day has two events: start and end.** In between there is only pause and
  resume, and the clock shows the day's total. **End day** opens a preview —
  the day's arc unfolds, nothing is closed yet; **Close day** ends the day and
  sends the report, **Still working** goes back. Starting again on the same
  calendar date continues that day.
- **Unclosed days are asked about, not closed silently.** If a day is still
  open and paused when you come back on a later date (paused 6h+), the app asks
  first: close it and send the report, or continue it. A closed paused day ends
  at its last block, not at the moment it was closed. A focus day open for >24h
  with nothing to ask about still auto-closes as a safety net.
- **Streak** = consecutive focus days with at least one completed session.
- **History** screen: a focus-hours heatmap plus current streak, longest streak,
  and lifetime total.

## Run

```bash
pnpm install        # first time
pnpm dev            # starts backend (:4000) + client (:5173) together
```

Open http://localhost:5173 — Vite proxies `/api` to the backend.

Production build: `pnpm build`, then `pnpm start` (serve `client/dist` separately
or behind any static host; the backend serves the API on `:4000`).

## Telegram daily report (optional)

1. Create a bot with [@BotFather](https://t.me/BotFather), copy the token.
2. Add the bot to your channel as an admin; get the channel ID (`@name` or `-100…`).
3. In the app: **Settings → Bot token + Channel ID → Save**.
4. **Send report now** to verify. After that, reports are **manual**: tapping
   closing the day on the **End day** screen (or **Send report now**) delivers
   the current focus day's report.
   There is no automatic scheduler.

The report is **one post**: a generated image with a caption. The image shows
the day as an arc from 06:00 to 06:00 — every focus block in its place, taller
the longer it ran (full height at 3 hours), the longest one lit and labelled,
total hours in the centre, start–finish, block count and streak below. The
caption repeats the facts as text and adds tags (`#dec2026 #sunday #10h`).

To eyeball reports against a DB without sending anything:

```bash
cd server
DB_PATH=../.backup/focusarc-latest.db npx tsx src/scripts/render-report.ts <user> <out-dir> 2026-12-27 2026-12-17
```

## Configuration (env, server)

| Var          | Default                | Notes                                          |
| ------------ | ---------------------- | ---------------------------------------------- |
| `PORT`       | `4000`                 | Backend port                                   |
| `DB_PATH`    | `server/focusarc.db`   | SQLite file (gitignored)                       |
| `JWT_SECRET` | dev default (insecure) | Signs access tokens — set in production         |

## Data

SQLite is the source of truth (`users`, `sessions`, `refresh_tokens`). Passwords
are scrypt-hashed; per-user Telegram credentials live only in the local DB and
are never committed. `localStorage` holds the auth tokens and a mirror of the
latest totals for instant first paint.
