/**
 * Ad-hoc check for the History chronotype scalar. Run against any FocusArc DB:
 *
 *   DB_PATH=.backup/focusarc-latest.db npx tsx src/scripts/check-chronotype.ts
 */
import { migrate } from "../db.js";
import { computeChronotype, history } from "../sessions.js";
import { getUser } from "../users.js";

migrate();

const fmt = (m: number) => {
  const t = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

for (const id of [1, 2, 3]) {
  const u = getUser(id);
  if (!u) continue;
  const c = computeChronotype(u.id, u.timezone, Date.now());
  const h = history(u);
  console.log(`user ${id} (${u.name}, ${u.timezone}) — ${h.days.length} focus days`);
  if (!c) {
    console.log("  chronotype: null\n");
    continue;
  }
  console.log(
    `  window ${fmt(c.startMin)}–${fmt(c.endMin)} · peak ${fmt(c.peakMin)} · ${c.sampleDays} days\n`
  );
}
