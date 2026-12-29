/**
 * Render Telegram reports to PNG files without sending anything — for checking
 * the picture and caption by eye against any FocusArc DB:
 *
 *   DB_PATH=.backup/focusarc-latest.db npx tsx src/scripts/render-report.ts <user> <out-dir> <date>...
 *
 * `<user>` is a user name or id; dates are focus-day labels (YYYY-MM-DD).
 * The DB is opened read-only in effect: nothing here writes to it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getUser, getUserByName } from "../users.js";
import { buildReport } from "../report/telegram.js";

const [who, outDir, ...dates] = process.argv.slice(2);
if (!who || !outDir || dates.length === 0) {
  console.error("usage: render-report.ts <user name|id> <out-dir> <YYYY-MM-DD>...");
  process.exit(2);
}

const user = getUserByName(who) ?? getUser(Number(who));
if (!user) {
  console.error(`no such user: ${who}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
for (const date of dates) {
  const { image, caption } = await buildReport(user.id, date);
  const file = resolve(outDir, `report-${date}.png`);
  writeFileSync(file, image);
  console.log(`${file}\n${caption}\n`);
}
