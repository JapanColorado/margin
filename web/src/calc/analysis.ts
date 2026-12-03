// Numerical analysis for the calculator: definite integrals and the roots of an equation, ported
// line for line from src/margin/calc/analysis.py so both reach the same numbers.
//
// Both take a plain float function f(x); the calculator builds it from an expression. A function
// that is undefined somewhere returns null there (for roots) or throws (for integrals).
import { fsum } from "./num.ts";

// 15-point Gauss–Kronrod rule with its embedded 7-point Gauss rule, on [-1, 1].
const XK = [
  0.991455371120812639206854697526329, 0.949107912342758524526189684047851, 0.864864423359769072789712788640926,
  0.741531185599394439863864773280788, 0.586087235467691130294144845693013, 0.405845151377397166906606412076961,
  0.207784955007898467600689403773245, 0.0,
];
const WK = [
  0.02293532201052922496373200805897, 0.063092092629978553290700663189204, 0.104790010322250183839876322541518,
  0.140653259715525918745189590510238, 0.16900472663926790282658342659855, 0.190350578064785409913256402421014,
  0.204432940075298892414161999234649, 0.209482141084727828012999174891714,
];
const WG = [0.129484966168869693270611432679082, 0.27970539148927666790146777142378, 0.381830050505118944950369775488975, 0.417959183673469387755102040816327];

const MAX_INTERVALS = 300;
export const MAX_ROOTS = 12;

export class AnalysisError extends Error {}

function gk15(f: (x: number) => number, a: number, b: number): [number, number] {
  const c = (a + b) / 2;
  const h = (b - a) / 2;
  const fc = f(c);
  let kronrod = fc * WK[7];
  let gauss = fc * WG[3];
  for (let j = 0; j < 7; j++) {
    const dx = h * XK[j];
    const pair = f(c - dx) + f(c + dx);
    kronrod += WK[j] * pair;
    if (j % 2 === 1) gauss += WG[Math.floor(j / 2)] * pair;
  }
  return [kronrod * h, Math.abs((kronrod - gauss) * h)];
}

/** An interval waiting to be split, ordered as Python orders the tuple (-err, x0, x1, v). */
type Piece = [number, number, number, number];
const before = (p: Piece, q: Piece): boolean => {
  for (let i = 0; i < 4; i++) if (p[i] !== q[i]) return p[i] < q[i];
  return false;
};

class Heap {
  items: Piece[] = [];
  push(p: Piece): void {
    const a = this.items;
    a.push(p);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(a[i], a[parent])) break;
      [a[i], a[parent]] = [a[parent], a[i]];
      i = parent;
    }
  }
  pop(): Piece {
    const a = this.items;
    const top = a[0];
    const last = a.pop() as Piece;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && before(a[l], a[m])) m = l;
        if (r < a.length && before(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

/** ∫ₐᵇ f(x) dx by adaptive Gauss–Kronrod; either limit may be infinite. */
export function integrate(f: (x: number) => number, a: number, b: number): number {
  if (a === b) return 0.0;
  if (a > b) return -integrate(f, b, a);
  let g = f;
  let lo = a;
  let hi = b;
  // An infinite limit is mapped to the end of a finite range; a point that rounds onto that end stands for infinity.
  if (!Number.isFinite(a) && !Number.isFinite(b)) {
    g = (t) => (Math.abs(t) === 1 ? 0.0 : (f(t / (1 - t * t)) * (1 + t * t)) / (1 - t * t) ** 2);
    lo = -1.0;
    hi = 1.0;
  } else if (!Number.isFinite(b)) {
    g = (t) => (t === 1 ? 0.0 : f(a + t / (1 - t)) / (1 - t) ** 2);
    lo = 0.0;
    hi = 1.0;
  } else if (!Number.isFinite(a)) {
    g = (t) => (t === 0 ? 0.0 : f(b - (1 - t) / t) / (t * t));
    lo = 0.0;
    hi = 1.0;
  }
  const checked = (x: number): number => {
    const y = g(x);
    if (!Number.isFinite(y)) throw new AnalysisError("The integrand is infinite inside the limits");
    return y;
  };
  const [value, err] = gk15(checked, lo, hi);
  const heap = new Heap();
  heap.push([-err, lo, hi, value]);
  let total = value;
  let totalErr = err;
  while (totalErr > Math.max(1e-13, 1e-11 * Math.abs(total)) && heap.items.length < MAX_INTERVALS) {
    const piece = heap.pop();
    const [negErr, x0, x1, v] = piece;
    const mid = (x0 + x1) / 2;
    if (mid === x0 || mid === x1) {
      heap.push(piece);
      break;
    }
    const [v1, e1] = gk15(checked, x0, mid);
    const [v2, e2] = gk15(checked, mid, x1);
    total += v1 + v2 - v;
    totalErr += e1 + e2 + negErr;
    heap.push([-e1, x0, mid, v1]);
    heap.push([-e2, mid, x1, v2]);
  }
  total = fsum(heap.items.map((p) => p[3]));
  totalErr = 0;
  for (const p of heap.items) totalErr += -p[0];
  // Splitting toward a point where the integral diverges keeps adding about as much each time.
  const tiny = fsum(heap.items.filter((p) => p[2] - p[1] < 1e-9 * (hi - lo)).map((p) => Math.abs(p[3])));
  const pilesUp = tiny > 1e-3 * Math.abs(total);
  if (totalErr > 1e-6 * Math.max(1.0, Math.abs(total)) || pilesUp) throw new AnalysisError("The integral doesn't settle on a value (it may diverge)");
  return total;
}

// -- roots ------------------------------------------------------------------------------------
type G = (x: number) => number | null;

function grid(lo: number | null, hi: number | null): number[] {
  if (lo !== null && hi !== null) {
    const n = 4000;
    const out: number[] = [];
    for (let i = 0; i <= n; i++) out.push(lo + ((hi - lo) * i) / n);
    return out;
  }
  const near: number[] = [];
  for (let i = -1000; i <= 1000; i++) near.push(i / 100); // −10 … 10
  const far: number[] = [];
  for (let i = 1; i <= 300; i++) far.push(10 * 10 ** ((5 * i) / 300)); // 10 … 10⁶
  const all = new Set([...near, ...far, ...far.map((x) => -x)]);
  all.delete(-0);
  if (near.includes(0)) all.add(0);
  return [...all].sort((p, q) => p - q);
}

function bisect(g: G, a: number, b: number, ga: number): number | null {
  for (let k = 0; k < 200; k++) {
    const m = (a + b) / 2;
    if (m === a || m === b) break;
    const gm = g(m);
    if (gm === null) return null;
    if (gm === 0) return m;
    if (gm < 0 === ga < 0) {
      a = m;
      ga = gm;
    } else b = m;
  }
  return (a + b) / 2;
}

/** Where |g| is smallest in [a, b] (for a root the curve only touches). */
function goldenMin(g: G, a: number, b: number): number {
  const r = (Math.sqrt(5) - 1) / 2;
  const size = (x: number) => {
    const v = g(x);
    return v === null ? Infinity : Math.abs(v);
  };
  let c = b - r * (b - a);
  let d = a + r * (b - a);
  let fc = size(c);
  let fd = size(d);
  for (let k = 0; k < 120; k++) {
    if (fc < fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - r * (b - a);
      fc = size(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + r * (b - a);
      fd = size(d);
    }
    if (b - a < 1e-15 * Math.max(1.0, Math.abs(a))) break;
  }
  return (a + b) / 2;
}

function accept(g: G, x: number, scale: number, tol = 1e-8): boolean {
  const v = g(x);
  return v !== null && Math.abs(v) <= tol * Math.max(1.0, scale);
}

/** Real roots of g between lo and hi (default: a search out to ±10⁶, densest near zero), nearest
 * zero first when there are more than MAX_ROOTS. Returns [roots in increasing order, whether more were found than are listed]. */
export function findRoots(g: G, lo: number | null = null, hi: number | null = null): [number[], boolean] {
  const xs = grid(lo, hi);
  const ys = xs.map(g);
  const found: number[] = [];
  for (let i = 0; i < xs.length - 1; i++) {
    const [a, b, ga, gb] = [xs[i], xs[i + 1], ys[i], ys[i + 1]];
    if (ga === null || gb === null) continue;
    if (ga === 0) found.push(a);
    else if (gb !== 0 && ga < 0 !== gb < 0) {
      const r = bisect(g, a, b, ga);
      if (r !== null && accept(g, r, Math.max(Math.abs(ga), Math.abs(gb)))) found.push(r); // a pole changes sign too
    }
  }
  if (ys[ys.length - 1] === 0) found.push(xs[xs.length - 1]);
  for (let i = 1; i < xs.length - 1; i++) {
    // roots where the curve touches zero without crossing
    const [ga, gm, gb] = [ys[i - 1], ys[i], ys[i + 1]];
    if (ga === null || gm === null || gb === null || gm === 0 || ga < 0 !== gm < 0 || gm < 0 !== gb < 0) continue;
    if (Math.abs(gm) <= Math.abs(ga) && Math.abs(gm) <= Math.abs(gb)) {
      const r = goldenMin(g, xs[i - 1], xs[i + 1]);
      if (accept(g, r, Math.max(Math.abs(ga), Math.abs(gb)), 1e-10)) found.push(r);
    }
  }
  let roots: number[] = [];
  for (const r of [...found].sort((p, q) => p - q)) {
    if (roots.length && Math.abs(r - roots[roots.length - 1]) <= 1e-7 * Math.max(1.0, Math.abs(r))) continue;
    roots.push(r);
  }
  const more = roots.length > MAX_ROOTS;
  if (more) {
    const byAbs = [...roots].sort((p, q) => Math.abs(p) - Math.abs(q)); // stable, as Python's sort
    roots = byAbs.slice(0, MAX_ROOTS).sort((p, q) => p - q);
  }
  return [roots, more];
}

/** The root nearest a guess: Newton's method (numerical slope), else the nearest sign change. */
export function rootNear(g: G, guess: number): number | null {
  let x = guess;
  for (let k = 0; k < 60; k++) {
    const v = g(x);
    if (v === null) break;
    if (v === 0) return x;
    const h = 1e-7 * Math.max(1.0, Math.abs(x));
    const up = g(x + h);
    const down = g(x - h);
    if (up === null || down === null || up === down) break;
    const step = (v * 2 * h) / (up - down);
    x -= step;
    if (!Number.isFinite(x)) break;
    if (Math.abs(step) <= 1e-14 * Math.max(1.0, Math.abs(x))) return accept(g, x, Math.abs(v) + 1, 1e-8) ? x : null;
  }
  let width = 1e-3 * Math.max(1.0, Math.abs(guess));
  const gv = g(guess);
  while (width < 1e7 * Math.max(1.0, Math.abs(guess))) {
    // outward until the sign changes
    for (const side of [guess - width, guess + width]) {
      const gs = g(side);
      if (gs !== null && gv !== null && gs !== 0 && gs < 0 !== gv < 0) {
        const [a, b] = guess <= side ? [guess, side] : [side, guess];
        const r = bisect(g, a, b, a === guess ? gv : gs);
        if (r !== null && accept(g, r, Math.max(Math.abs(gs), Math.abs(gv)))) return r;
      } else if (gs === 0) return side;
    }
    width *= 2;
  }
  return null;
}
