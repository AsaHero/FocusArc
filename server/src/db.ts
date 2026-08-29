import Database from "better-sqlite3";
import { DB_PATH } from "./config.js";

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

/** True if `table` already has a column named `column`. */
function hasColumn(table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

/** True if `table` has no rows (used to guard one-shot backfills). */
function tableIsEmpty(table: string): boolean {
  const row = db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
  return row === undefined;
}

/** Create tables and run lightweight migrations. Idempotent. */
export function migrate(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      name                 TEXT    NOT NULL UNIQUE,
      password_hash        TEXT    NOT NULL,
      timezone             TEXT    NOT NULL DEFAULT 'UTC',
      telegram_bot_token   TEXT    NOT NULL DEFAULT '',
      telegram_channel_id  TEXT    NOT NULL DEFAULT '',
      onboarded            INTEGER NOT NULL DEFAULT 1,
      last_greeting_date   TEXT    NOT NULL DEFAULT '',
      open_focus_date      TEXT    NOT NULL DEFAULT '',
      open_focus_opened_ts INTEGER,
      created_at           INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token       TEXT    PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at  INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
      local_date      TEXT    NOT NULL,
      start_ts        INTEGER NOT NULL,
      end_ts          INTEGER,
      accumulated_ms  INTEGER NOT NULL DEFAULT 0,
      last_resumed_at INTEGER,
      state           TEXT    NOT NULL DEFAULT 'running'
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_state ON sessions(state);
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);

    -- One row per contiguous run of focus within a session. A span opens on
    -- start/resume and closes on pause/stop; the pause holes between spans are
    -- the structure the Day Shape arc needs and sessions throws away.
    -- accumulated_ms on sessions stays the authoritative cache; spans are
    -- additive detail, cross-checked by the invariant
    -- sum(ended_at - started_at) ~= accumulated_ms for a done session.
    CREATE TABLE IF NOT EXISTS session_spans (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id     INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER,                    -- NULL while the span is open (running)
      end_reason  TEXT,                       -- NULL for now; forward-compat for pause taxonomy
      approx      INTEGER NOT NULL DEFAULT 0  -- 1 = backfilled estimate, not measured
    );

    CREATE INDEX IF NOT EXISTS idx_spans_session ON session_spans(session_id);
    CREATE INDEX IF NOT EXISTS idx_spans_user    ON session_spans(user_id);
  `);

  // Migrate a pre-auth `sessions` table that predates the user_id column.
  if (!hasColumn("sessions", "user_id")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_user_date ON sessions(user_id, local_date)`);

  backfillSpans();
}

/**
 * Seed `session_spans` from existing history exactly once (guarded by the table
 * being empty). Pre-existing rows have no recoverable pause structure, so each
 * session gets a single span carrying its *active* time — start_ts →
 * start_ts + accumulated_ms — flagged `approx = 1`. This keeps the invariant
 * true for history and satisfies the "approximate, visually marked" decision.
 *
 * A `running` session at migration time (none expected, but be safe) also gets
 * an open span from `last_resumed_at` so the next pause/stop closes cleanly.
 *
 * Legacy pre-auth sessions (`user_id IS NULL`) are skipped — they can't be
 * attributed to a user and `session_spans.user_id` is NOT NULL by design.
 */
function backfillSpans(): void {
  if (!tableIsEmpty("session_spans")) return;

  const run = db.transaction(() => {
    db.exec(`
      -- One closed span per session carrying the accumulated active time.
      INSERT INTO session_spans (session_id, user_id, started_at, ended_at, approx)
      SELECT id, user_id, start_ts, start_ts + accumulated_ms, 1
        FROM sessions
       WHERE user_id IS NOT NULL AND accumulated_ms > 0;

      -- Any session still running keeps an open span so the next pause/stop closes it.
      INSERT INTO session_spans (session_id, user_id, started_at, ended_at, approx)
      SELECT id, user_id, last_resumed_at, NULL, 1
        FROM sessions
       WHERE user_id IS NOT NULL AND state = 'running' AND last_resumed_at IS NOT NULL;
    `);
  });
  run();
}
