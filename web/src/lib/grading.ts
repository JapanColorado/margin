// The server's rules for reading and grading a typed number, ported so that an offline session
// can grade from its bundle (and so the in-memory mock grades the way the server does).
//
//   parseNumber      margin/util.py  parse_number (both on the calculator's engine)
//   isCorrect        margin/grading.py  is_correct
//   predictionVerdict  the rule stated in docs/api.md under "Offline grading rules"
//   graphCorrect     margin/grading.py  graph_correct (docs/api.md, "Figures and graph questions")
//
// Online, the page never grades: these run only against a decoded offline bundle, after the
// attempt has been committed.
import type { Figure, GraphAnswer, GraphSpec, Verdict } from "../api/types";
import { CalcError, UnknownName, answerValue } from "../calc/engine.ts";
import { floatOf, type Num } from "../calc/num.ts";
import { pyStrip } from "../calc/parse.ts";

export class NumberParseError extends Error {}

// A comma inside these is between arguments, not a thousands separator.
const SEVERAL_ARGUMENTS = /(?<![\p{L}\p{N}_])(?:comb|perm|gcd|lcm|hypot|min|max|atan2)\s*\(/u;
const THOUSANDS = /(?<=\p{Nd}),(?=\p{Nd}{3}(?![0-9A-Za-z_]))/gu;
const UNREADABLE = new Set(["Couldn't read that expression", "Nothing to calculate"]);
const MAX_ANSWER_CHARS = 200;

/**
 * What a learner types as a numeric answer, read with the calculator's language (calc/engine.ts,
 * the same as the server's util.parse_number on margin.calc): 0.3, .3, 3/10, 30%, 1 - (5/6)^4,
 * $1,250, 2*sqrt(3), exp(-0.5), ln(2), comb(5, 2)/2^5, pi/4, 2.5e-3. Throws NumberParseError with a
 * readable message otherwise. tests/test_calc_parity.py holds the two to the same answers.
 */
export function parseNumber(text: string): number {
  const typed = pyStrip(text ?? "");
  let s = typed;
  if (!s) throw new NumberParseError("Enter a number, e.g. 0.3, 3/10 or 30%.");
  s = s.replaceAll("−", "-").replaceAll("–", "-").replaceAll("×", "*").replaceAll("÷", "/");
  s = s.replace(/[$£€¥]/g, "");
  if (!SEVERAL_ARGUMENTS.test(s)) s = s.replace(THOUSANDS, "");
  const percent = s.endsWith("%");
  if (percent) s = pyStrip(s.slice(0, -1));
  if (Array.from(s).length > MAX_ANSWER_CHARS) throw new NumberParseError("That answer is too long to be a number.");
  let value: Num;
  try {
    value = answerValue(s);
  } catch (e) {
    if (!(e instanceof CalcError)) throw e;
    if (e instanceof UnknownName || UNREADABLE.has(e.message)) throw new NumberParseError(`Could not read “${typed}” as a number. Try 0.3, 3/10 or 30%.`);
    throw new NumberParseError(e.message);
  }
  let out: number;
  try {
    out = floatOf(value);
  } catch {
    throw new NumberParseError("Result is too large");
  }
  if (percent) out /= 100.0;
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
