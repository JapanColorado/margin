// The server's rules for reading and grading a typed number, ported so that an offline session
// can grade from its bundle (and so the in-memory mock grades the way the server does).
//
//   parseNumber      crucible/util.py  parse_number
//   isCorrect        crucible/grading.py  is_correct
//   predictionVerdict  the rule stated in docs/api.md under "Offline grading rules"
//   graphCorrect     crucible/grading.py  graph_correct (docs/api.md, "Figures and graph questions")
//
// Online, the page never grades: these run only against a decoded offline bundle, after the
// attempt has been committed.
import type { Figure, GraphAnswer, GraphSpec, Verdict } from "../api/types";

export class NumberParseError extends Error {}

const unreadable = (text: string) => new NumberParseError(`Could not read “${text.trim()}” as a number. Try 0.3, 3/10 or 30%.`);

// The functions and constants an answer may use: the same list and rules as util.py (angles in
// radians, `log` base 10 and `ln` natural, as the calculator reads them).
const FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt, exp: Math.exp, ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  abs: Math.abs,
}; // prettier-ignore
const factorial = (n: number): number => {
  let v = 1;
  for (let k = 2; k <= n; k++) v *= k;
  return v;
};
const perm = (n: number, k: number): number => {
  let v = 1;
  for (let j = 0; j < k; j++) v *= n - j;
  return k > n ? 0 : v;
};
const comb = (n: number, k: number): number => {
  if (k > n) return 0;
  const m = Math.min(k, n - k);
  let v = 1;
  for (let j = 1; j <= m; j++) v = (v * (n - m + j)) / j; // stays whole at every step
  return Math.round(v);
};
const COUNTING: Record<string, ((n: number) => number) | ((n: number, k: number) => number)> = { factorial, comb, perm };
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };
const has = (table: object, name: string) => Object.prototype.hasOwnProperty.call(table, name);

/**
 * What a learner types as a numeric answer: 0.3, .3, 3/10, 30%, 1 - (5/6)^4, $1,250, 2*sqrt(3),
 * exp(-0.5), ln(2), comb(5, 2)/2^5, pi/4. Throws NumberParseError with a readable message
 * otherwise.
 */
export function parseNumber(text: string): number {
  let s = (text ?? "").trim();
  if (!s) throw new NumberParseError("Enter a number, e.g. 0.3, 3/10 or 30%.");
  s = s.replace(/[−–]/g, "-").replace(/×/g, "*").replace(/÷/g, "/").replace(/\^/g, "**").replace(/[$£€]/g, "");
  if (!s.includes("comb") && !s.includes("perm")) s = s.replace(/(\d),(?=\d{3}(?!\d))/g, "$1"); // thousands separators (there a comma separates arguments)
  const percent = s.endsWith("%");
  if (percent) s = s.slice(0, -1).trim();
  if (s.length > 80) throw new NumberParseError("That answer is too long to be a number.");

  let i = 0;
  const peek = () => s[i];
  const skip = () => {
    while (i < s.length && /\s/.test(s[i])) i++;
  };
  const fail = (): never => {
    throw unreadable(text);
  };

  function expr(): number {
    let v = term();
    for (;;) {
      skip();
      if (peek() === "+") {
        i++;
        v += term();
      } else if (peek() === "-") {
        i++;
        v -= term();
      } else return v;
    }
  }
  function term(): number {
    let v = factor();
    for (;;) {
      skip();
      if (peek() === "*" && s[i + 1] !== "*") {
        i++;
        v *= factor();
      } else if (peek() === "/") {
        i++;
        const d = factor();
        if (d === 0) throw new NumberParseError("division by zero");
        v /= d;
      } else return v;
    }
  }
  function factor(): number {
    skip();
    if (peek() === "-") {
      i++;
      return -factor();
    }
    if (peek() === "+") {
      i++;
      return factor();
    }
    return power();
  }
  function power(): number {
    const base = atom();
    skip();
    if (peek() === "*" && s[i + 1] === "*") {
      i += 2;
      const e = factor(); // right-associative, binds tighter than a leading minus on the base
      if (Math.abs(e) > 200 || Math.abs(base) > 1e6) throw new NumberParseError("exponent too large");
      return Math.pow(base, e);
    }
    return base;
  }
  function atom(): number {
    skip();
    if (peek() === "(") {
      i++;
      const v = expr();
      skip();
      if (peek() !== ")") fail();
      i++;
      return v;
    }
    const name = /^[A-Za-z_][A-Za-z_0-9]*/.exec(s.slice(i))?.[0];
    if (name) {
      i += name.length;
      skip();
      if (peek() !== "(") {
        if (has(CONSTANTS, name)) return CONSTANTS[name];
        return fail();
      }
      i++;
      const args: number[] = [];
      skip();
      if (peek() !== ")") {
        for (;;) {
          args.push(expr());
          skip();
          if (peek() !== ",") break;
          i++;
        }
      }
      if (peek() !== ")") fail();
      i++;
      if (has(FUNCTIONS, name) && args.length === 1) {
        const v = FUNCTIONS[name](args[0]);
        if (!Number.isFinite(v)) throw new NumberParseError(`${name}(${args[0]}) is not a real number`);
        return v;
      }
      if (has(COUNTING, name) && args.length === COUNTING[name].length) {
        if (args.some((a) => !Number.isInteger(a) || a < 0 || a > 170)) throw new NumberParseError(`${name} needs whole numbers from 0 to 170`);
        return (COUNTING[name] as (...a: number[]) => number)(...args);
      }
      return fail();
    }
    const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) return fail();
    i += m[0].length;
    return Number(m[0]);
  }

  const v = expr();
  skip();
  if (i < s.length) fail();
  const out = percent ? v / 100 : v;
  if (!Number.isFinite(out)) throw new NumberParseError("That is not a finite number.");
  return out;
}

/** parse_answer: a number, and for a probability one that lies in [0, 1]. */
export function parseAnswer(text: string, kind: "probability" | "number" | undefined | null): number {
  const v = parseNumber(text);
  if (kind === "probability" && !(v >= -1e-9 && v <= 1 + 1e-9)) throw new NumberParseError("A probability must be between 0 and 1 (or 0% and 100%).");
  return v;
}

export function roundSig(x: number, sig: number): number {
  if (x === 0 || !Number.isFinite(x)) return x;
  const digits = sig - 1 - Math.floor(Math.log10(Math.abs(x)));
  const f = Math.pow(10, digits);
  return Math.round(x * f) / f;
}

/**
 * Right if within 2% of the exact value, or equal to the exact value rounded to 2, 3 or 4
 * significant figures. Whole-number answers must be exact.
 */
export function isCorrect(value: number, exact: number, integer = false): boolean {
  if (integer) return Math.abs(value - exact) < 1e-9;
  if (Math.abs(value - exact) <= 0.02 * Math.abs(exact) + 1e-12) return true;
  const scale = Math.max(1, Math.abs(exact));
  return [2, 3, 4].some((s) => Math.abs(value - roundSig(exact, s)) <= 1e-9 * scale);
}

/**
 * A prediction is a hit within max(abs, rel × |exact|) of the scenario's tolerance, near within
 * max(0.07 for probabilities, 15%), else a miss.
 */
export function predictionVerdict(value: number, exact: number, tolerance: { abs: number; rel: number }, kind: "probability" | "number" | undefined | null): Verdict {
  const err = Math.abs(value - exact);
  if (err <= Math.max(tolerance.abs, tolerance.rel * Math.abs(exact)) + 1e-12) return "hit";
  const nearAbs = kind === "probability" ? 0.07 : 0;
  return err <= Math.max(nearAbs, 0.15 * Math.abs(exact)) ? "near" : "miss";
}

/** How far from the target a placed point may be, as a share of the plot (each axis scaled by its range). */
export const PLACE_TOLERANCE = 0.06;

/**
 * Has the learner marked enough to hand a graph answer in? Something tapped for regions, one
 * mark for a point or a curve, a curve and a direction for a shift, both coordinates for a place.
 */
export function graphMarked(spec: GraphSpec, a: GraphAnswer | null | undefined): boolean {
  if (!a) return false;
  switch (spec.mode) {
    case "regions":
      return (a.marks?.length ?? 0) > 0;
    case "point":
    case "curve":
      return a.marks?.length === 1;
    case "shift":
      return !!a.curve && !!a.direction;
    case "place":
      return Number.isFinite(a.x) && Number.isFinite(a.y);
  }
}

/**
 * The server's rule: regions right when the set of ids equals the key's; point and curve when
 * the one id matches; shift when curve and direction both match; place when the point is within
 * 6% of the plot of the target, each axis scaled by its range. Nothing marked is wrong.
 */
export function graphCorrect(spec: GraphSpec, figure: Pick<Figure, "x" | "y">, key: GraphAnswer, a: GraphAnswer | null | undefined): boolean {
  if (!graphMarked(spec, a)) return false;
  const ans = a as GraphAnswer;
  switch (spec.mode) {
    case "regions": {
      const got = new Set(ans.marks);
      const want = new Set(key.marks ?? []);
      return got.size === want.size && [...want].every((id) => got.has(id));
    }
    case "point":
    case "curve":
      return (ans.marks as string[])[0] === key.marks?.[0];
    case "shift":
      return ans.curve === key.curve && ans.direction === key.direction;
    case "place": {
      if (!Number.isFinite(key.x) || !Number.isFinite(key.y)) return false;
      const dx = ((ans.x as number) - (key.x as number)) / (figure.x.max - figure.x.min);
      const dy = ((ans.y as number) - (key.y as number)) / (figure.y.max - figure.y.min);
      return Math.hypot(dx, dy) <= PLACE_TOLERANCE + 1e-12;
    }
  }
}
