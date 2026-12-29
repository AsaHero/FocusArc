import { createCanvas, GlobalFonts, type SKRSContext2D } from "@napi-rs/canvas";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DateTime } from "luxon";
import { FONTS_DIR, APP_NAME } from "../config.js";
import {
  arcAngle,
  blockThickness,
  blocksLabel,
  durationLabel,
  totalLabel,
  type ArcLayout,
} from "../shape/arc.js";
import { clockLabel } from "../time.js";

// Palette (mirrors the client theme).
const BG = "#080808";
const SURFACE = "#141414";
const TEXT = "#F5F5F5";
const ACCENT = "#C9A84C";
const ACCENT_HI = "#EBCB72";
const GLOW = "rgba(233, 196, 96, 0.7)";
const MUTED = "#6A6A6A";

const W = 1080;
const H = 1080;
const PAD = 80;

// The arc. Block positions and heights come from the shared layout; thickness
// follows the shared ratios of the inner radius, as on the client.
const CX = W / 2;
const CY = 575;
const RIN = 318;
const LABEL_GAP = 30; // longest block's duration label, outside its outer edge
const EDGE = 24; // nothing is drawn closer to the image border than this

let fontsReady = false;
let monoFamily = "monospace";
let uiFamily = "sans-serif";

function ensureFonts() {
  if (fontsReady) return;
  fontsReady = true;
  const mono = resolve(FONTS_DIR, "JetBrainsMono-Bold.ttf");
  const ui = resolve(FONTS_DIR, "Inter-Regular.ttf");
  const uiMed = resolve(FONTS_DIR, "Inter-Medium.ttf");
  if (existsSync(mono)) {
    GlobalFonts.registerFromPath(mono, "JetBrains Mono");
    monoFamily = "JetBrains Mono";
  }
  if (existsSync(ui)) {
    GlobalFonts.registerFromPath(ui, "Inter");
    uiFamily = "Inter";
  }
  if (existsSync(uiMed)) GlobalFonts.registerFromPath(uiMed, "Inter Medium");
}

export interface ReportImageInput {
  /** Focus-day label, YYYY-MM-DD. */
  date: string;
  tz: string;
  /** The day laid out by `layoutDay` — the same call the client's arc makes. */
  layout: ArcLayout;
  streak: number;
}

/** "Sun, Dec 27" for a YYYY-MM-DD focus-day label. */
export function shortDate(date: string): string {
  return DateTime.fromISO(date).setLocale("en").toFormat("ccc, LLL d");
}

/** "09:18 – 00:17 · 9 blocks", or null for a day with no focus blocks. */
export function factsLine(layout: ArcLayout, tz: string, sep = " · "): string | null {
  if (layout.firstStartTs == null || layout.lastEndTs == null) return null;
  const range = `${clockLabel(layout.firstStartTs, tz)} – ${clockLabel(layout.lastEndTs, tz)}`;
  return `${range}${sep}${blocksLabel(layout.count)}`;
}

/** Render the daily report as a 1080×1080 PNG: the day as an arc. */
export async function renderReportImage(input: ReportImageInput): Promise<Buffer> {
  ensureFonts();
  const { layout, tz, streak } = input;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, W, H);

  // App name (top-left) and date (top-right)
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = TEXT;
  ctx.font = `500 40px "${uiFamily}"`;
  ctx.textAlign = "left";
  ctx.fillText(APP_NAME, PAD, PAD + 20);
  ctx.fillStyle = MUTED;
  ctx.font = `400 30px "${uiFamily}"`;
  ctx.textAlign = "right";
  ctx.fillText(shortDate(input.date), W - PAD, PAD + 16);

  drawArc(ctx, layout);

  // Total in the centre. Five characters ("13.6h") need a smaller size to
  // stay clear of the hour labels.
  const total = totalLabel(layout.totalMs);
  ctx.textAlign = "center";
  ctx.fillStyle = TEXT;
  ctx.font = `700 ${total.length >= 5 ? 150 : 180}px "${monoFamily}"`;
  ctx.fillText(total, CX, CY + 46);
  ctx.fillStyle = MUTED;
  ctx.font = `400 28px "${uiFamily}"`;
  ctx.fillText("focused", CX, CY + 102);

  // Facts and streak under the arc
  ctx.fillStyle = TEXT;
  ctx.font = `400 30px "${uiFamily}"`;
  ctx.fillText(factsLine(layout, tz, "  ·  ") ?? "No focus blocks", CX, 930);
  if (streak > 0) {
    ctx.fillStyle = ACCENT;
    ctx.font = `700 34px "${monoFamily}"`;
    ctx.fillText(`${streak}-day streak`, CX, 995);
  }

  return canvas.toBuffer("image/png");
}

function drawArc(ctx: SKRSContext2D, layout: ArcLayout) {
  const base = blockThickness(0, RIN, 0);

  // Track — the pauses stay dark.
  ctx.lineCap = "round";
  ctx.lineWidth = base;
  ctx.strokeStyle = SURFACE;
  ctx.beginPath();
  ctx.arc(CX, CY, RIN + base / 2, arcAngle(0), arcAngle(1));
  ctx.stroke();

  // Blocks: a common inner edge, growing outward with duration.
  ctx.lineCap = "butt";
  for (const b of layout.blocks) {
    const th = blockThickness(b.height, RIN);
    ctx.save();
    ctx.lineWidth = th;
    if (b.longest) {
      ctx.shadowColor = GLOW;
      ctx.shadowBlur = 44;
      ctx.strokeStyle = ACCENT_HI;
    } else {
      ctx.strokeStyle = ACCENT;
    }
    // The longest block is stroked twice so its glow reads on a dark ground.
    for (let pass = 0; pass < (b.longest ? 2 : 1); pass++) {
      ctx.beginPath();
      ctx.arc(CX, CY, RIN + th / 2, arcAngle(b.from), arcAngle(b.to));
      ctx.stroke();
    }
    ctx.restore();
  }

  // Duration of the longest block, just outside it.
  const top = layout.longest >= 0 ? layout.blocks[layout.longest] : null;
  if (top) {
    const mid = (arcAngle(top.from) + arcAngle(top.to)) / 2;
    const r = RIN + blockThickness(top.height, RIN) + LABEL_GAP;
    const cos = Math.cos(mid);
    const label = durationLabel(top.durMs);
    ctx.fillStyle = TEXT;
    ctx.font = `700 28px "${monoFamily}"`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const width = ctx.measureText(label).width;
    // Anchor away from the arc, then keep the whole label inside the image.
    const anchorX = CX + cos * r;
    const left = cos < -0.35 ? anchorX - width : cos > 0.35 ? anchorX : anchorX - width / 2;
    ctx.fillText(label, Math.min(W - EDGE - width, Math.max(EDGE, left)), CY + Math.sin(mid) * r);
  }

  // Hour labels sit inside the arc.
  ctx.fillStyle = MUTED;
  ctx.font = `400 22px "${uiFamily}"`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const tk of layout.ticks) {
    const a = arcAngle(tk.at);
    ctx.fillText(tk.label, CX + Math.cos(a) * (RIN - 26), CY + Math.sin(a) * (RIN - 26));
  }
  ctx.textBaseline = "alphabetic";
}
