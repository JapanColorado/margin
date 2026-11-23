// Helpers for the three simulation contracts (see docs/api.md, ScenarioView.sim):
//   "trial": one random trial, averaged over many runs (SimView)
//   "model": a deterministic model, drawn as a response curve (CurveView)
//   "scene": a drawing that follows the sliders (SceneView)
import type { Param, SimSpec } from "../api";
import { fmtParam } from "./params";
import { fmtNum } from "./format";

/** Scenarios stored before `kind` existed omit it: a missing kind means "trial". */
export function simKindOf(sim: Pick<SimSpec, "kind"> | null | undefined): "trial" | "model" | "scene" {
  return sim?.kind === "model" ? "model" : sim?.kind === "scene" ? "scene" : "trial";
}

/**
 * Can this build show the simulation? All three kinds it knows, and a missing kind (a trial).
 * A kind a newer server might add is taken through without its picture.
 */
export function simDrawable(sim: Pick<SimSpec, "kind"> | null | undefined): boolean {
  const kind = sim?.kind as string | undefined;
  return kind === undefined || kind === "trial" || kind === "model" || kind === "scene";
}

/**
 * What the code itself declares, for payloads that carry code but no spec (audit, old servers).
 * The same order as SimCore.simKind: trial, then scene, then model.
 */
export function simKindOfCode(js: string | null | undefined): "trial" | "model" | "scene" {
  const code = js ?? "";
  if (/function\s+trial\s*\(/.test(code)) return "trial";
  if (/function\s+scene\s*\(/.test(code)) return "scene";
  return /function\s+model\s*\(/.test(code) ? "model" : "trial";
}

/** The parameter a model scenario sweeps: the author's choice, else the first slider, else none. */
export function pickSweepParam(sim: Pick<SimSpec, "sweep_param">, params: Param[]): Param | null {
  return params.find((p) => p.name === sim.sweep_param) ?? params[0] ?? null;
}

const MAX_INTEGER_POINTS = 80;
const EVEN_POINTS = 60;

/**
 * The x-values of a response curve. An integer parameter whose range holds at most 80 values
 * gets every integer; anything else gets about 60 evenly spaced points. The current value is
 * always included, so the marker sits on a computed point rather than between two.
 */
export function sweepValues(p: Param, current: number): number[] {
  const lo = Math.min(p.min, p.max);
  const hi = Math.max(p.min, p.max);
  const out = new Set<number>();
  if (p.integer && Math.floor(hi) - Math.ceil(lo) + 1 <= MAX_INTEGER_POINTS) {
    for (let v = Math.ceil(lo); v <= Math.floor(hi); v++) out.add(v);
  } else {
    for (let i = 0; i < EVEN_POINTS; i++) {
      const v = lo + ((hi - lo) * i) / (EVEN_POINTS - 1);
      out.add(p.integer ? Math.round(v) : Number(v.toPrecision(12)));
    }
  }
  if (isFinite(current) && current >= lo && current <= hi) out.add(current);
  return [...out].sort((a, b) => a - b);
}

/** The curve's value at x: the computed point if there is one, else linear interpolation. */
export function curveAt(xs: number[], ys: (number | null)[], x: number): number | null {
  let before = -1;
  for (let i = 0; i < xs.length; i++) {
    if (Math.abs(xs[i] - x) < 1e-9) return ys[i];
    if (xs[i] < x) before = i;
  }
  const after = before + 1;
  if (before < 0 || after >= xs.length) return null;
  const y0 = ys[before];
  const y1 = ys[after];
  if (y0 === null || y1 === null) return null;
  return y0 + ((y1 - y0) * (x - xs[before])) / (xs[after] - xs[before]);
}

/** "Demand slope b" -> "demand slope b"; leaves symbols and acronyms ("Q", "GDP") alone. */
function inSentence(label: string): string {
  return /^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label;
}

/** One plain sentence saying what the curve does over the swept range, or null if unknown. */
export function describeCurve(xs: number[], ys: (number | null)[], label: string): string | null {
  const pts: { x: number; y: number }[] = [];
  xs.forEach((x, i) => {
    const y = ys[i];
    if (y !== null && isFinite(y)) pts.push({ x, y });
  });
  if (pts.length < 2) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  let lo = first;
  let hi = first;
  for (const p of pts) {
    if (p.y < lo.y) lo = p;
    if (p.y > hi.y) hi = p;
  }
  const name = inSentence(label);
  const span = `As ${name} goes from ${fmtParam(first.x)} to ${fmtParam(last.x)}`;
  const range = hi.y - lo.y;
  if (range <= 1e-9 * Math.max(1, Math.abs(hi.y), Math.abs(lo.y))) {
    return `${span}, the answer does not change: it stays at ${fmtNum(first.y, 4)}.`;
  }
  // Direction of each step, ignoring steps too small to be more than rounding.
  const eps = range * 1e-6;
  const dirs: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i].y - pts[i - 1].y;
    const dir = d > eps ? 1 : d < -eps ? -1 : 0;
    if (dir !== 0 && dirs[dirs.length - 1] !== dir) dirs.push(dir);
  }
  if (dirs.length === 1) {
    return `${span}, the answer ${dirs[0] > 0 ? "rises" : "falls"} from ${fmtNum(first.y, 4)} to ${fmtNum(last.y, 4)}.`;
  }
  if (dirs.length === 2 && dirs[0] > 0) {
    return `${span}, the answer rises to a peak of ${fmtNum(hi.y, 4)} near ${fmtParam(hi.x)}, then falls to ${fmtNum(last.y, 4)}.`;
  }
  if (dirs.length === 2 && dirs[0] < 0) {
    return `${span}, the answer falls to a low of ${fmtNum(lo.y, 4)} near ${fmtParam(lo.x)}, then rises to ${fmtNum(last.y, 4)}.`;
  }
  return `${span}, the answer goes up and down, between ${fmtNum(lo.y, 4)} and ${fmtNum(hi.y, 4)}.`;
}
