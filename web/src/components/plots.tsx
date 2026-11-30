// Canvas charts for the Progress screens, in the manner of SimView / CurveView: colours come
// from the theme's CSS variables (readTheme), so they follow light and dark; grids and axes
// stay quiet; no chart library.
//
// One colour language throughout, the same one the simulation charts use:
//   blue   (--chart-estimate)    what the model predicted
//   green  (--chart-exact)       what actually happened
//   orange (--chart-prediction)  what the learner said would happen
import { FONT, niceTicks, Theme, useCanvas } from "./chart";

const SMALL = "11px 'DM Sans Variable', system-ui, -apple-system, 'Segoe UI', sans-serif";
const pct = (v: number) => `${Math.round(v * 100)}%`;

interface Frame {
  l: number;
  t: number;
  pw: number;
  ph: number;
}

function frame(w: number, h: number, m: { l: number; r: number; t: number; b: number }): Frame {
  return { l: m.l, t: m.t, pw: Math.max(10, w - m.l - m.r), ph: Math.max(10, h - m.t - m.b) };
}

function hGrid(ctx: CanvasRenderingContext2D, theme: Theme, f: Frame, ticks: number[], Y: (v: number) => number, fmt: (v: number) => string) {
  ctx.font = FONT;
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const t of ticks) {
    const y = Math.round(Y(t)) + 0.5;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ctx.moveTo(f.l, y);
    ctx.lineTo(f.l + f.pw, y);
    ctx.stroke();
    ctx.fillStyle = theme.muted;
    ctx.fillText(fmt(t), f.l - 8, y);
  }
}

function box(ctx: CanvasRenderingContext2D, theme: Theme, f: Frame) {
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.strokeRect(f.l + 0.5, f.t + 0.5, f.pw, f.ph);
}

/** A vertical interval with small caps. */
function whisker(ctx: CanvasRenderingContext2D, x: number, y1: number, y2: number, color: string) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y1);
  ctx.lineTo(x, y2);
  ctx.moveTo(x - 4, y1);
  ctx.lineTo(x + 4, y1);
  ctx.moveTo(x - 4, y2);
  ctx.lineTo(x + 4, y2);
  ctx.stroke();
}

/** A filled point with a ring in the surface colour, so overlapping marks stay separate. */
function dot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, surface: string) {
  ctx.beginPath();
  ctx.arc(x, y, r + 1.5, 0, Math.PI * 2);
  ctx.fillStyle = surface;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function surfaceOf(el: Element | null): string {
  return (el && getComputedStyle(el).getPropertyValue("--surface").trim()) || "#fff";
}

// ---------- retention: recall against time since the last review ----------

export interface RetentionPoint {
  label: string;
  n: number;
  observed: number;
  lo: number;
  hi: number;
  predicted: number;
}

export function RetentionChart({ points, target }: { points: RetentionPoint[]; target: number }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const f = frame(w, h, { l: 46, r: 14, t: 12, b: 46 });
      const lowest = Math.min(target, ...points.map((p) => Math.min(p.lo, p.predicted)));
      const lo = Math.max(0, Math.floor((lowest - 0.04) * 10) / 10);
      const hi = 1;
      const Y = (v: number) => f.t + (1 - (v - lo) / (hi - lo)) * f.ph;
      const X = (i: number) => f.l + ((i + 0.5) / points.length) * f.pw;
      const surface = surfaceOf(ctx.canvas);

      hGrid(ctx, theme, f, niceTicks(lo, hi, 5), Y, pct);

      // the review threshold: a concept comes up when its predicted recall falls to it
      const ty = Math.round(Y(target)) + 0.5;
      ctx.strokeStyle = theme.muted;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(f.l, ty);
      ctx.lineTo(f.l + f.pw, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = SMALL;
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(`review threshold ${pct(target)}`, f.l + f.pw - 4, ty - 2);

      // x labels: the bin, and how many reviews it holds
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const tight = f.pw / points.length < 58; // a phone: smaller type, no inner spaces
      points.forEach((p, i) => {
        ctx.font = tight ? SMALL : FONT;
        ctx.fillStyle = theme.muted;
        ctx.fillText(tight ? p.label.replace(/\s/g, "") : p.label, X(i), f.t + f.ph + 7);
        ctx.font = SMALL;
        ctx.fillText(tight ? String(p.n) : `n ${p.n}`, X(i), f.t + f.ph + 24);
      });
      if (tight) {
        ctx.textAlign = "right";
        ctx.fillText("n", f.l - 8, f.t + f.ph + 24);
      }

      // the model's predicted recall
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.beginPath();
      points.forEach((p, i) => (i === 0 ? ctx.moveTo(X(i), Y(p.predicted)) : ctx.lineTo(X(i), Y(p.predicted))));
      ctx.stroke();
      points.forEach((p, i) => dot(ctx, X(i), Y(p.predicted), 3, theme.accent, surface));

      // what was observed, with its interval
      points.forEach((p, i) => {
        whisker(ctx, X(i), Y(p.hi), Y(p.lo), theme.exact);
        dot(ctx, X(i), Y(p.observed), 5, theme.exact, surface);
      });
      box(ctx, theme, f);
    },
    [points, target],
  );
  return <canvas ref={ref} className="chart chart-retention" role="img" aria-label="Observed recall and the model's predicted recall, by time since the last review" />;
}

// ---------- calibration: stated or predicted probability against what happened ----------

export interface CalibrationPoint {
  x: number; // the stated / predicted probability
  y: number; // the observed rate
  lo: number;
  hi: number;
  n: number;
}

export function CalibrationChart({ points, xLabel, yLabel, tone }: { points: CalibrationPoint[]; xLabel: string; yLabel: string; tone: "model" | "learner" }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const f = frame(w, h, { l: 46, r: 16, t: 24, b: 40 });
      const X = (v: number) => f.l + v * f.pw;
      const Y = (v: number) => f.t + (1 - v) * f.ph;
      const surface = surfaceOf(ctx.canvas);
      const ticks = [0, 0.25, 0.5, 0.75, 1];

      hGrid(ctx, theme, f, ticks, Y, pct);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = theme.muted;
      for (const t of ticks) ctx.fillText(pct(t), X(t), f.t + f.ph + 7);
      ctx.font = SMALL;
      ctx.textAlign = "right";
      ctx.fillText(xLabel, f.l + f.pw, f.t + f.ph + 24);
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(yLabel, f.l, f.t - 8);

      // the diagonal: said p, happened p
      ctx.strokeStyle = theme.muted;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(X(0), Y(0));
      ctx.lineTo(X(1), Y(1));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = theme.muted;
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.fillText(tone === "learner" ? "less sure than warranted" : "model too cautious", f.l + 8, f.t + 12);
      ctx.textAlign = "right";
      ctx.fillText(tone === "learner" ? "overconfident" : "model too confident", f.l + f.pw - 8, f.t + f.ph - 12);

      const color = tone === "learner" ? theme.prediction : theme.accent;
      const most = Math.max(1, ...points.map((p) => p.n));
      for (const p of points) {
        whisker(ctx, X(p.x), Y(p.hi), Y(p.lo), color);
        dot(ctx, X(p.x), Y(p.y), 4 + 4 * Math.sqrt(p.n / most), color, surface);
      }
      box(ctx, theme, f);
    },
    [points, xLabel, yLabel, tone],
  );
  return <canvas ref={ref} className="chart chart-calibration" role="img" aria-label={`${yLabel} against ${xLabel}, with the diagonal of perfect calibration`} />;
}

// ---------- bars: reviews falling due ----------

export function BarsChart({ bars, label }: { bars: { label: string; value: number; strong?: boolean }[]; label: string }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const f = frame(w, h, { l: 34, r: 8, t: 18, b: 26 });
      const top = Math.max(4, ...bars.map((b) => b.value));
      const ticks = niceTicks(0, top, 4).filter((t) => Number.isInteger(t));
      const hi = Math.max(top, ticks[ticks.length - 1] ?? top);
      const Y = (v: number) => f.t + (1 - v / hi) * f.ph;
      hGrid(ctx, theme, f, ticks, Y, (v) => String(v));
      const slot = f.pw / bars.length;
      const bw = Math.max(3, Math.min(26, slot - 2));
      const every = slot < 24 ? 2 : 1; // thin the labels on a narrow screen
      bars.forEach((b, i) => {
        const cx = f.l + (i + 0.5) * slot;
        const y = Y(b.value);
        const base = f.t + f.ph;
        if (b.value > 0) {
          const r = Math.min(4, bw / 2, base - y);
          ctx.fillStyle = b.strong ? theme.accent : theme.bar;
          ctx.beginPath();
          ctx.moveTo(cx - bw / 2, base);
          ctx.lineTo(cx - bw / 2, y + r);
          ctx.quadraticCurveTo(cx - bw / 2, y, cx - bw / 2 + r, y);
          ctx.lineTo(cx + bw / 2 - r, y);
          ctx.quadraticCurveTo(cx + bw / 2, y, cx + bw / 2, y + r);
          ctx.lineTo(cx + bw / 2, base);
          ctx.closePath();
          ctx.fill();
          ctx.font = SMALL;
          ctx.fillStyle = theme.text;
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(String(b.value), cx, y - 2);
        }
        if (i % every === 0) {
          ctx.font = SMALL;
          ctx.fillStyle = theme.muted;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillText(b.label, cx, base + 7);
        }
      });
      ctx.strokeStyle = theme.muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(f.l, Math.round(f.t + f.ph) + 0.5);
      ctx.lineTo(f.l + f.pw, Math.round(f.t + f.ph) + 0.5);
      ctx.stroke();
    },
    [bars],
  );
  return <canvas ref={ref} className="chart chart-bars" role="img" aria-label={label} />;
}

// ---------- a trend over a few points in time ----------

export function TrendChart({ points, label, fmt, zero, tone = "learner" }: { points: { label: string; value: number | null }[]; label: string; fmt: (v: number) => string; zero?: boolean; tone?: "learner" | "model" }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const f = frame(w, h, { l: 50, r: 16, t: 12, b: 28 });
      const vals = points.map((p) => p.value).filter((v): v is number => v !== null);
      let lo = Math.min(...vals, zero ? 0 : Infinity);
      let hi = Math.max(...vals, zero ? 0 : -Infinity);
      if (!isFinite(lo) || !isFinite(hi)) return;
      const pad = (hi - lo || Math.abs(hi) || 0.1) * 0.18;
      lo -= zero && lo === 0 ? pad * 0.5 : pad;
      hi += pad;
      const Y = (v: number) => f.t + (1 - (v - lo) / (hi - lo)) * f.ph;
      const X = (i: number) => f.l + (points.length === 1 ? 0.5 : i / (points.length - 1)) * (f.pw - 20) + 10;
      const surface = surfaceOf(ctx.canvas);
      hGrid(ctx, theme, f, niceTicks(lo, hi, 4), Y, fmt);
      if (zero) {
        const zy = Math.round(Y(0)) + 0.5;
        ctx.strokeStyle = theme.muted;
        ctx.beginPath();
        ctx.moveTo(f.l, zy);
        ctx.lineTo(f.l + f.pw, zy);
        ctx.stroke();
      }
      ctx.font = SMALL;
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const every = Math.ceil(points.length / Math.max(1, Math.floor(f.pw / 58)));
      points.forEach((p, i) => {
        if (i % every === 0 || i === points.length - 1) ctx.fillText(p.label, X(i), f.t + f.ph + 8);
      });
      const color = tone === "learner" ? theme.prediction : theme.accent;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.beginPath();
      let open = false;
      points.forEach((p, i) => {
        if (p.value === null) {
          open = false;
          return;
        }
        if (open) ctx.lineTo(X(i), Y(p.value));
        else ctx.moveTo(X(i), Y(p.value));
        open = true;
      });
      ctx.stroke();
      points.forEach((p, i) => p.value !== null && dot(ctx, X(i), Y(p.value), 4, color, surface));
      box(ctx, theme, f);
    },
    [points, zero, tone],
  );
  return <canvas ref={ref} className="chart chart-trend" role="img" aria-label={label} />;
}

// ---------- forecast against outcome, session by session ----------

export function ForecastChart({ rows }: { rows: { label: string; forecast: number; actual: number }[] }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const f = frame(w, h, { l: 46, r: 14, t: 12, b: 28 });
      const all = rows.flatMap((r) => [r.forecast, r.actual]);
      const lo = Math.max(0, Math.floor((Math.min(...all) - 0.08) * 10) / 10);
      const Y = (v: number) => f.t + (1 - (v - lo) / (1 - lo)) * f.ph;
      const X = (i: number) => f.l + ((i + 0.5) / rows.length) * f.pw;
      const surface = surfaceOf(ctx.canvas);
      hGrid(ctx, theme, f, niceTicks(lo, 1, 4), Y, pct);
      ctx.font = SMALL;
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const every = Math.ceil(rows.length / Math.max(1, Math.floor(f.pw / 52)));
      rows.forEach((r, i) => {
        if (i % every === 0 || i === rows.length - 1) ctx.fillText(r.label, X(i), f.t + f.ph + 8);
      });
      rows.forEach((r, i) => {
        // the gap between what was forecast and what happened
        ctx.strokeStyle = theme.muted;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(X(i), Y(r.forecast));
        ctx.lineTo(X(i), Y(r.actual));
        ctx.stroke();
        // forecast: a diamond; score: a dot
        const fx = X(i);
        const fy = Y(r.forecast);
        ctx.fillStyle = surface;
        ctx.beginPath();
        ctx.moveTo(fx, fy - 8);
        ctx.lineTo(fx + 8, fy);
        ctx.lineTo(fx, fy + 8);
        ctx.lineTo(fx - 8, fy);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = theme.prediction;
        ctx.beginPath();
        ctx.moveTo(fx, fy - 6);
        ctx.lineTo(fx + 6, fy);
        ctx.lineTo(fx, fy + 6);
        ctx.lineTo(fx - 6, fy);
        ctx.closePath();
        ctx.fill();
        dot(ctx, X(i), Y(r.actual), 5, theme.exact, surface);
      });
      box(ctx, theme, f);
    },
    [rows],
  );
  return <canvas ref={ref} className="chart chart-trend" role="img" aria-label="Forecast and actual score, session by session" />;
}

// ---------- rates with intervals, one row each (the A/B arms) ----------

export interface IntervalRow {
  label: string;
  sub: string;
  rate: number | null;
  lo: number | null;
  hi: number | null;
  tone: "a" | "b";
}

export function IntervalChart({ rows, label }: { rows: IntervalRow[]; label: string }) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const left = Math.min(150, Math.max(96, w * 0.3));
      const f = frame(w, h, { l: left, r: 18, t: 8, b: 26 });
      const X = (v: number) => f.l + v * f.pw;
      const rowH = f.ph / rows.length;
      const surface = surfaceOf(ctx.canvas);
      ctx.font = SMALL;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.round(X(t)) + 0.5;
        ctx.strokeStyle = theme.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, f.t);
        ctx.lineTo(x, f.t + f.ph);
        ctx.stroke();
        ctx.fillStyle = theme.muted;
        ctx.fillText(pct(t), x, f.t + f.ph + 7);
      }
      rows.forEach((r, i) => {
        const cy = f.t + (i + 0.5) * rowH;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.font = FONT;
        ctx.fillStyle = theme.text;
        ctx.fillText(r.label, f.l - 10, cy - 7);
        ctx.font = SMALL;
        ctx.fillStyle = theme.muted;
        ctx.fillText(r.sub, f.l - 10, cy + 8);
        if (r.rate === null) {
          ctx.textAlign = "left";
          ctx.fillText("no data yet", f.l + 8, cy);
          return;
        }
        const color = r.tone === "a" ? theme.accent : theme.prediction;
        if (r.lo !== null && r.hi !== null) {
          ctx.strokeStyle = color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(X(r.lo), cy);
          ctx.lineTo(X(r.hi), cy);
          ctx.moveTo(X(r.lo), cy - 5);
          ctx.lineTo(X(r.lo), cy + 5);
          ctx.moveTo(X(r.hi), cy - 5);
          ctx.lineTo(X(r.hi), cy + 5);
          ctx.stroke();
        }
        dot(ctx, X(r.rate), cy, 5.5, color, surface);
      });
      box(ctx, theme, f);
    },
    [rows],
  );
  return <canvas ref={ref} className="chart" style={{ height: 34 + rows.length * 46 }} role="img" aria-label={label} />;
}
