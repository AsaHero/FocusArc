/**
 * Ad-hoc integrity check for `session_spans`. Run against any FocusArc DB:
 *
 *   DB_PATH=.backup/focusarc-latest.db npx tsx src/scripts/check-spans.ts
 *
 * Verifies, per done session, that the spans sum to `accumulated_ms` (the
 * Phase 1 invariant). Backfilled rows (`approx = 1`) are exact by construction;
 * measured rows are allowed a small tolerance for clock jitter.
 */
import { db, migrate } from "../db.js";

migrate();

const TOL_MS = 2000;

interface Row {
  id: number;
  accumulated_ms: number;
  span_sum: number | null;
  open_spans: number;
  approx_spans: number;
  total_spans: number;
}

const rows = db
  .prepare(
    `SELECT s.id,
            s.accumulated_ms,
            (SELECT SUM(ended_at - started_at) FROM session_spans sp
              WHERE sp.session_id = s.id AND sp.ended_at IS NOT NULL) AS span_sum,
            (SELECT COUNT(*) FROM session_spans sp
              WHERE sp.session_id = s.id AND sp.ended_at IS NULL) AS open_spans,
            (SELECT COUNT(*) FROM session_spans sp
              WHERE sp.session_id = s.id AND sp.approx = 1) AS approx_spans,
            (SELECT COUNT(*) FROM session_spans sp
              WHERE sp.session_id = s.id) AS total_spans
       FROM sessions s
      WHERE s.state = 'done' AND s.user_id IS NOT NULL
      ORDER BY s.id ASC`
  )
  .all() as Row[];

let checked = 0;
let mismatches = 0;
let missing = 0;

for (const r of rows) {
  checked++;
  if (r.total_spans === 0) {
    missing++;
    console.warn(`session ${r.id}: no spans`);
    continue;
  }
  if (r.open_spans > 0) {
    mismatches++;
    console.warn(`session ${r.id}: done but ${r.open_spans} open span(s)`);
    continue;
  }
  const sum = r.span_sum ?? 0;
  const tol = r.approx_spans === r.total_spans ? 0 : TOL_MS;
  if (Math.abs(sum - r.accumulated_ms) > tol) {
    mismatches++;
    console.warn(
      `session ${r.id}: Σspans=${sum} accumulated_ms=${r.accumulated_ms} (diff ${sum - r.accumulated_ms})`
    );
  }
}

console.log(
  `\nchecked ${checked} done sessions — ${mismatches} mismatch(es), ${missing} without spans`
);
process.exit(mismatches + missing > 0 ? 1 : 0);
