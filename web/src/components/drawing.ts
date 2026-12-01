// The canvas code shared by the two kinds of drawing: a scene (SceneView: a scenario whose
// answer is a feature of the picture) and a figure (FigureView: the diagram shown with a
// question, and the surface a graph question is answered on). Both are the same data: axes,
// curves, marked points and shaded regions. Each view layers its own marks on top of these
// pieces (a scene's answer and prediction; a figure's selection and key).
import { fmtNum } from "../lib/format";
import { FONT, niceTicks, Theme } from "./chart";

/** What both a scene and a figure draw. */
export interface Drawing {
  x: { label: string; min: number; max: number };
  y: { label: string; min: number; max: number };
  curves: { id: string; label: string; points: [number, number][]; style: "solid" | "dashed"; group: string | null }[];
  points: { id: string; label: string; x: number; y: number }[];
  regions: { id: string; label: string; polygon: [number, number][] }[];
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Where the plot sits on the canvas, and the maps between data and pixels. */
export interface Plot {
  m: { l: number; r: number; t: number; b: number };
  pw: number;
  ph: number;
  X: (v: number) => number;
  Y: (v: number) => number;
  /** Pixel to data (not clamped). */
  fromX: (px: number) => number;
  fromY: (py: number) => number;
}

export const TEXT_H = 14;

export const fmt = (v: number) => fmtNum(v, 4);
export const ease = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.pow(1 - t, 3));

// ---------- words and colours ----------

export const seriesVar = (i: number) => (i < 4 ? `var(--scene-${i + 1})` : "var(--text)");

/** Curves that share a `group` share a hue (their dash style tells them apart). */
export function curveColours(d: Pick<Drawing, "curves">): Map<string, number> {
  const byKey = new Map<string, number>();
  const out = new Map<string, number>();
  for (const c of d.curves) {
    const key = c.group ?? `#${c.id}`;
    if (!byKey.has(key)) byKey.set(key, byKey.size);
    out.set(c.id, byKey.get(key) as number);
  }
  return out;
}

export const colourIn = (theme: Theme, colours: Map<string, number>, id: string) => {
  const i = colours.get(id) ?? 0;
  return i < theme.series.length ? theme.series[i] : theme.text;
};

export function polygonArea(poly: [number, number][]): number {
  let s2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s2 += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s2) / 2;
}

/**
 * One sentence per kind of mark: the text alternative of a canvas. `coords: false` names the
 * marked points without their coordinates (a figure states no values: reading them off the
 * drawing may be the question).
 */
export function summarise(d: Drawing, opts: { coords: boolean; heldBack?: boolean }): string {
  const curves = d.curves.map((c) => `${c.label}${c.style === "dashed" ? " (dashed)" : ""}`).join("; ");
  const points = d.points.map((p) => (opts.coords ? `${p.label} at ${d.x.label} ${fmt(p.x)}, ${d.y.label} ${fmt(p.y)}` : p.label)).join("; ");
  const regions = d.regions.map((r) => r.label).join("; ");
  return [
    `A drawing with ${d.x.label} from ${fmt(d.x.min)} to ${fmt(d.x.max)} across and ${d.y.label} from ${fmt(d.y.min)} to ${fmt(d.y.max)} up.`,
    `Curves: ${curves}.`,
    points ? `Marked points: ${points}.` : "",
    regions ? `Shaded areas: ${regions}.` : "",
    opts.heldBack ? "The answer is held back until the prediction is committed." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The step a value read off an axis is rounded to: a tenth of the spacing between its ticks. */
export function axisStep(axis: { min: number; max: number }): number {
  const t = niceTicks(axis.min, axis.max, 5);
  const spacing = t.length > 1 ? t[1] - t[0] : (axis.max - axis.min) / 5 || 1;
  return spacing / 10;
}

/** A value read off an axis by a tap: inside the axis, rounded to its step. */
export function snapToAxis(v: number, axis: { min: number; max: number }): number {
  const step = axisStep(axis);
  const clamped = Math.min(axis.max, Math.max(axis.min, v));
  return Number((Math.round(clamped / step) * step).toPrecision(12));
}

// ---------- the pieces of a drawing ----------

/** Grid, ticks and axis names; returns where the plot sits. */
export function drawAxes(ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme, d: Pick<Drawing, "x" | "y">): Plot {
  const narrow = w < 420;
  ctx.font = FONT;
  const yTicks = niceTicks(d.y.min, d.y.max, narrow ? 4 : 5);
  const xTicks = niceTicks(d.x.min, d.x.max, narrow ? 4 : 6);
  const widest = Math.max(...yTicks.map((t) => ctx.measureText(fmtNum(t, 3)).width), 12);
  const m = { l: Math.ceil(widest) + 14, r: 16, t: 26, b: 44 };
  const pw = Math.max(10, w - m.l - m.r);
  const ph = Math.max(10, h - m.t - m.b);
  const X = (v: number) => m.l + ((v - d.x.min) / (d.x.max - d.x.min)) * pw;
  const Y = (v: number) => m.t + (1 - (v - d.y.min) / (d.y.max - d.y.min)) * ph;
  const fromX = (px: number) => d.x.min + ((px - m.l) / pw) * (d.x.max - d.x.min);
  const fromY = (py: number) => d.y.min + (1 - (py - m.t) / ph) * (d.y.max - d.y.min);

  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const t of yTicks) {
    const y = Math.round(Y(t)) + 0.5;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ctx.moveTo(m.l, y);
    ctx.lineTo(m.l + pw, y);
    ctx.stroke();
    ctx.fillStyle = theme.muted;
    ctx.fillText(fmtNum(t, 3), m.l - 8, y);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const t of xTicks) {
    const x = Math.round(X(t)) + 0.5;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ctx.moveTo(x, m.t + ph);
    ctx.lineTo(x, m.t + ph + 4);
    ctx.stroke();
    ctx.fillStyle = theme.muted;
    ctx.fillText(fmtNum(t, 3), x, m.t + ph + 7);
  }
  const clipText = (s: string, max: number) => {
    if (ctx.measureText(s).width <= max) return s;
    let out = s;
    while (out.length > 4 && ctx.measureText(out + "…").width > max) out = out.slice(0, -1);
    return out + "…";
  };
  ctx.fillStyle = theme.muted;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(clipText(d.y.label, w - 8), 4, 5);
  ctx.textAlign = "center";
  ctx.fillText(clipText(d.x.label, pw), m.l + pw / 2, m.t + ph + 24);
  return { m, pw, ph, X, Y, fromX, fromY };
}

/** Clip what follows to the plot (curves and shading stay inside the frame). */
export function clipToPlot(ctx: CanvasRenderingContext2D, P: Plot) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(P.m.l, P.m.t, P.pw, P.ph);
  ctx.clip();
}

export function tracePath(ctx: CanvasRenderingContext2D, P: Plot, pts: [number, number][]) {
  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(P.X(p[0]), P.Y(p[1])) : ctx.lineTo(P.X(p[0]), P.Y(p[1]))));
}

export interface RegionStyle {
  alpha: number;
  fill: string;
  /** Opacity of the fill on top of `alpha` (1 by default). */
  fillAlpha?: number;
  stroke: string;
  strokeAlpha: number;
  lineWidth: number;
  dash?: number[];
  /** Diagonal lines over the fill, in this colour. */
  hatch?: string;
}

/** Shaded regions, under everything else. `style` returns null to leave a region out. */
export function drawRegions(ctx: CanvasRenderingContext2D, P: Plot, regions: Drawing["regions"], style: (r: Drawing["regions"][number]) => RegionStyle | null) {
  for (const r of regions) {
    const s = style(r);
    if (!s || s.alpha <= 0) continue;
    ctx.globalAlpha = s.alpha * (s.fillAlpha ?? 1);
    tracePath(ctx, P, r.polygon);
    ctx.closePath();
    ctx.fillStyle = s.fill;
    ctx.fill();
    if (s.hatch) {
      ctx.save();
      ctx.clip();
      ctx.globalAlpha = s.alpha * 0.7;
      ctx.strokeStyle = s.hatch;
      ctx.lineWidth = 1.25;
      const xs = r.polygon.map((q) => P.X(q[0]));
      const ys = r.polygon.map((q) => P.Y(q[1]));
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      ctx.beginPath();
      for (let k = x0 - (y1 - y0); k < x1; k += 7) {
        ctx.moveTo(k, y1);
        ctx.lineTo(k + (y1 - y0), y0);
      }
      ctx.stroke();
      ctx.restore();
    }
    ctx.globalAlpha = s.alpha * s.strokeAlpha;
    tracePath(ctx, P, r.polygon);
    ctx.closePath();
    ctx.strokeStyle = s.stroke;
    ctx.lineWidth = s.lineWidth;
    ctx.setLineDash(s.dash ?? []);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = 1;
}

/** Curves in their colours; a dashed curve keeps its dashes. */
export function drawCurves(ctx: CanvasRenderingContext2D, P: Plot, curves: Drawing["curves"], colourOf: (id: string) => string, widthOf: (id: string) => number = () => 2) {
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const c of curves) {
    ctx.strokeStyle = colourOf(c.id);
    ctx.lineWidth = widthOf(c.id);
    ctx.setLineDash(c.style === "dashed" ? [7, 6] : []);
    tracePath(ctx, P, c.points);
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

/** A wide translucent band under a curve: how a chosen (or right, or wrong) curve stands out. */
export function drawHalo(ctx: CanvasRenderingContext2D, P: Plot, pts: [number, number][], colour: string, width: number, alpha: number, dash: number[] = []) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.setLineDash(dash);
  tracePath(ctx, P, pts);
  ctx.stroke();
  ctx.restore();
}

/** A dot ringed in the surface colour, so it stays distinct where curves cross. */
export function drawDot(ctx: CanvasRenderingContext2D, theme: Theme, cx: number, cy: number, r: number, colour: string, alpha = 1) {
  ctx.globalAlpha = alpha;
  ctx.fillStyle = theme.surface;
  ctx.beginPath();
  ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = colour;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

/** A ring around a mark (a chosen point, the right one, a wrong pick). */
export function drawRing(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, colour: string, width = 3, dash: number[] = []) {
  ctx.save();
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** A label on a soft backing, so it reads over curves and shading. */
export function drawLabel(ctx: CanvasRenderingContext2D, theme: Theme, box: Box, text: string, alpha = 1, pad = 2, colour?: string) {
  ctx.globalAlpha = alpha * 0.82;
  ctx.fillStyle = theme.surface;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = colour ?? theme.text;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(text, box.x + pad, box.y + 1);
  ctx.globalAlpha = 1;
}

export function drawLeader(ctx: CanvasRenderingContext2D, theme: Theme, cx: number, cy: number, box: Box, alpha = 1) {
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = theme.muted;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(Math.max(box.x, Math.min(cx, box.x + box.w)), Math.max(box.y, Math.min(cy, box.y + box.h)));
  ctx.stroke();
  ctx.globalAlpha = 1;
}

export function drawFrame(ctx: CanvasRenderingContext2D, P: Plot, theme: Theme) {
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.strokeRect(P.m.l + 0.5, P.m.t + 0.5, P.pw, P.ph);
}

/**
 * Places labels so that they keep off the curves, the marked points and each other: a point's
 * label beside its dot (with a leader when it has to stand further off), a region's label near
 * its middle. `obstacles` are further boxes a point's label should avoid (a prediction line).
 */
export function makeLabeller(P: Plot, d: Pick<Drawing, "curves" | "points">, obstacles: Box[] = []) {
  const { X, Y, m, pw, ph } = P;
  const placed: Box[] = [];
  const dots: Box[] = d.points.map((p) => ({ x: X(p.x) - 6, y: Y(p.y) - 6, w: 12, h: 12 }));
  const inside: Box = { x: m.l + 2, y: m.t + 2, w: pw - 4, h: ph - 4 };
  // Points along every curve, a few pixels apart: a label should not sit on a line.
  const ink: [number, number][] = [];
  for (const c of d.curves) {
    for (let i = 0; i + 1 < c.points.length; i++) {
      const [x0, y0, x1, y1] = [X(c.points[i][0]), Y(c.points[i][1]), X(c.points[i + 1][0]), Y(c.points[i + 1][1])];
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 7));
      for (let k = 0; k <= n; k++) ink.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
    }
  }
  const onInk = (b: Box) => ink.reduce((n, q) => n + (q[0] >= b.x && q[0] <= b.x + b.w && q[1] >= b.y && q[1] <= b.y + b.h ? 1 : 0), 0);
  const gap = (b: Box, px: number, py: number) => Math.hypot(Math.max(b.x - px, 0, px - b.x - b.w), Math.max(b.y - py, 0, py - b.y - b.h));

  /** The label of marked point `skipDot` (its index), centred at (cx, cy), `tw` wide. */
  const point = (cx: number, cy: number, tw: number, skipDot: number): { box: Box; leader: boolean } => {
    let best: { box: Box; leader: boolean; cost: number } | null = null;
    for (const [dist, leader] of [
      [9, false],
      [24, true],
      [40, true],
    ] as const) {
      for (const [dx, dy] of [
        [1, -1],
        [1, 1],
        [-1, -1],
        [-1, 1],
        [1, 0],
        [-1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const bx = dx > 0 ? cx + dist : dx < 0 ? cx - dist - tw : cx - tw / 2;
        const by = dy > 0 ? cy + dist * 0.6 : dy < 0 ? cy - dist * 0.6 - TEXT_H : cy - TEXT_H / 2;
        const box = { x: bx - 2, y: by - 1, w: tw + 4, h: TEXT_H + 2 };
        let cost = 0;
        // outside the plot
        cost += (box.w * box.h - overlap(box, inside)) * 4;
        for (const o of placed) cost += overlap(box, o) * 3;
        const ownGap = gap(box, cx, cy);
        dots.forEach((dd, i) => {
          if (i === skipDot) return;
          cost += overlap(box, dd) * 3;
          // a label that sits nearer to another point than to its own reads as that point's
          if (gap(box, dd.x + dd.w / 2, dd.y + dd.h / 2) < ownGap + 6) cost += 80;
        });
        cost += onInk(box) * 9;
        for (const o of obstacles) cost += overlap(box, o);
        cost += dist * 0.2; // nearer is better, all else equal
        if (!best || cost < best.cost) best = { box, leader, cost };
      }
      if (best && best.cost < 14) break;
    }
    const out = best as { box: Box; leader: boolean };
    placed.push(out.box);
    return out;
  };

  /** A region's label near (cx, cy), its middle, moved off anything already placed. */
  const region = (cx: number, cy: number, tw: number): Box => {
    let best: { box: Box; cost: number } | null = null;
    for (const dy of [0, -16, 16, -32, 32]) {
      for (const dx of [0, -tw / 2 - 6, tw / 2 + 6]) {
        const box = { x: cx - tw / 2 - 3 + dx, y: cy - TEXT_H / 2 - 1 + dy, w: tw + 6, h: TEXT_H + 2 };
        let cost = (box.w * box.h - overlap(box, inside)) * 4 + Math.abs(dy) * 0.3 + Math.abs(dx) * 0.1 + onInk(box) * 3;
        for (const o of placed) cost += overlap(box, o) * 3;
        for (const dd of dots) cost += overlap(box, dd) * 3;
        if (!best || cost < best.cost) best = { box, cost };
      }
    }
    const box = (best as { box: Box }).box;
    placed.push(box);
    return box;
  };

  return { placed, dots, point, region };
}

/** The middle of a region, in pixels (the mean of its corners). */
export const regionMiddle = (P: Plot, poly: [number, number][]) => ({
  x: poly.reduce((s, q) => s + P.X(q[0]), 0) / poly.length,
  y: poly.reduce((s, q) => s + P.Y(q[1]), 0) / poly.length,
});

// ---------- hit testing (in pixels) ----------

export function insidePolygon(px: number, py: number, P: Plot, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = [P.X(poly[i][0]), P.Y(poly[i][1])];
    const [xj, yj] = [P.X(poly[j][0]), P.Y(poly[j][1])];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function distanceToPath(px: number, py: number, P: Plot, pts: [number, number][]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay, bx, by] = [P.X(pts[i][0]), P.Y(pts[i][1]), P.X(pts[i + 1][0]), P.Y(pts[i + 1][1])];
    const vx = bx - ax;
    const vy = by - ay;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
    best = Math.min(best, Math.hypot(px - (ax + t * vx), py - (ay + t * vy)));
  }
  if (pts.length === 1) best = Math.hypot(px - P.X(pts[0][0]), py - P.Y(pts[0][1]));
  return best;
}

/** Where the plot is on the canvas and what it spans (JSON, set as the canvas's data-plot): lets a test tap a value. */
export const plotAttr = (P: Plot, d: Pick<Drawing, "x" | "y">) => JSON.stringify({ l: P.m.l, t: P.m.t, w: P.pw, h: P.ph, x0: d.x.min, x1: d.x.max, y0: d.y.min, y1: d.y.max });

/** The pointer's position on a canvas, in the canvas's own (CSS) pixels. */
export function pointerOn(el: HTMLElement, e: { clientX: number; clientY: number }) {
  const r = el.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
