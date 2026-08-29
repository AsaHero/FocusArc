import { useMemo, useRef, useState } from "react";
import { DateTime } from "luxon";
import type { HistoryDay } from "../api";
import { humanDuration } from "../format";
import "./TrendChart.css";

const DAYS = 90; // trailing window
const W = 720;
const H = 240;
const PAD = { top: 14, right: 14, bottom: 22, left: 34 };
const PLOT_W = W - PAD.left - PAD.right;
const PLOT_H = H - PAD.top - PAD.bottom;

interface Point {
  date: string;
  hours: number; // that day's focused hours
  avg: number; // 7-day trailing mean of hours
}

/**
 * Daily focused hours (area, context) with a 7-day rolling average (line, the
 * trajectory). Single metric, single hue — emphasis form, not categorical, so
 * no palette validation needed. Dark-theme only, matching the app.
 */
export function TrendChart({ days, tz }: { days: HistoryDay[]; tz: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  const model = useMemo(() => {
    const byDate = new Map(days.map((d) => [d.date, d.totalMs]));
    const today = (tz ? DateTime.now().setZone(tz) : DateTime.now()).startOf("day");
    const start = today.minus({ days: DAYS - 1 });

    const series: Point[] = [];
    for (let i = 0; i < DAYS; i++) {
      const date = start.plus({ days: i }).toFormat("yyyy-MM-dd");
      const hours = (byDate.get(date) ?? 0) / 3_600_000;
      const from = Math.max(0, series.length - 6);
      const win = [...series.slice(from).map((p) => p.hours), hours];
      const avg = win.reduce((s, v) => s + v, 0) / win.length;
      series.push({ date, hours, avg });
    }

    const peak = Math.max(1, ...series.map((p) => Math.max(p.hours, p.avg)));
    const step = peak <= 4 ? 1 : peak <= 10 ? 2 : 4;
    const maxY = Math.ceil(peak / step) * step;
    const ticks: number[] = [];
    for (let v = 0; v <= maxY + 1e-9; v += step) ticks.push(v);

    const x = (i: number) => PAD.left + (i / (DAYS - 1)) * PLOT_W;
    const y = (v: number) => PAD.top + PLOT_H - (v / maxY) * PLOT_H;

    const areaPath =
      `M ${x(0)} ${y(0)} ` +
      series.map((p, i) => `L ${x(i)} ${y(p.hours)}`).join(" ") +
      ` L ${x(DAYS - 1)} ${y(0)} Z`;
    const topPath = "M " + series.map((p, i) => `${x(i)} ${y(p.hours)}`).join(" L ");
    const avgPath = "M " + series.map((p, i) => `${x(i)} ${y(p.avg)}`).join(" L ");

    // month boundaries for the x axis
    const months: { i: number; label: string }[] = [];
    series.forEach((p, i) => {
      const dt = DateTime.fromISO(p.date);
      if (dt.day === 1 || i === 0) months.push({ i, label: dt.toFormat("LLL") });
    });

    return { series, ticks, maxY, x, y, areaPath, topPath, avgPath, months };
  }, [days, tz]);

  const { series } = model;
  const last = series[series.length - 1];
  const hv = hover != null ? series[hover] : null;

  function onMove(e: React.PointerEvent<HTMLDivElement>) {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const rel = (e.clientX - rect.left) / rect.width; // 0..1 across the SVG
    const frac = (rel * W - PAD.left) / PLOT_W;
    const idx = Math.round(frac * (DAYS - 1));
    setHover(idx >= 0 && idx < DAYS ? idx : null);
  }

  return (
    <div className="trend">
      <div
        className="trend-plot"
        ref={wrapRef}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <svg viewBox={`0 0 ${W} ${H}`} className="trend-svg">
          {model.ticks.map((v) => (
            <g key={v}>
              <line
                className="trend-grid"
                x1={PAD.left}
                x2={W - PAD.right}
                y1={model.y(v)}
                y2={model.y(v)}
              />
              <text className="trend-axis" x={PAD.left - 6} y={model.y(v) + 3} textAnchor="end">
                {v}h
              </text>
            </g>
          ))}

          {model.months.map((m) => (
            <text
              key={m.i}
              className="trend-axis"
              x={model.x(m.i)}
              y={H - 6}
              textAnchor={m.i === 0 ? "start" : "middle"}
            >
              {m.label}
            </text>
          ))}

          <path className="trend-area" d={model.areaPath} />
          <path className="trend-area-top" d={model.topPath} vectorEffect="non-scaling-stroke" />
          <path className="trend-avg" d={model.avgPath} vectorEffect="non-scaling-stroke" />

          {hv && (
            <line
              className="trend-crosshair"
              x1={model.x(hover!)}
              x2={model.x(hover!)}
              y1={PAD.top}
              y2={PAD.top + PLOT_H}
              vectorEffect="non-scaling-stroke"
            />
          )}

          <circle
            className="trend-dot"
            cx={model.x(DAYS - 1)}
            cy={model.y(last.avg)}
            r={4}
            vectorEffect="non-scaling-stroke"
          />
        </svg>

        {hv && (
          <div
            className="trend-tip"
            style={{
              left: `${(model.x(hover!) / W) * 100}%`,
              transform: hover! > DAYS * 0.6 ? "translateX(-100%)" : "none",
            }}
          >
            <span className="trend-tip-date mono">
              {DateTime.fromISO(hv.date).toFormat("ccc, LLL d")}
            </span>
            <span className="trend-tip-row">
              <span className="muted">Focus</span>
              <span className="mono">{humanDuration(hv.hours * 3_600_000)}</span>
            </span>
            <span className="trend-tip-row">
              <span className="muted">7-day avg</span>
              <span className="mono accent">{humanDuration(hv.avg * 3_600_000)}</span>
            </span>
          </div>
        )}
      </div>

      <div className="trend-key">
        <span className="trend-key-item">
          <span className="trend-key-swatch trend-key-area" />
          Daily focus
        </span>
        <span className="trend-key-item">
          <span className="trend-key-swatch trend-key-line" />
          7-day average
        </span>
        <span className="trend-key-end mono">
          now {humanDuration(last.avg * 3_600_000)}
        </span>
      </div>
    </div>
  );
}
