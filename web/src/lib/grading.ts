// The server's rules for reading and grading a typed number, ported so that an offline session
// can grade from its bundle (and so the in-memory mock grades the way the server does).
//
//   parseNumber      crucible/util.py  parse_number
//   isCorrect        crucible/grading.py  is_correct
//   predictionVerdict  the rule stated in docs/api.md under "Offline grading rules"
//
// Online, the page never grades: these run only against a decoded offline bundle, after the
// attempt has been committed.
import type { Verdict } from "../api/types";

export class NumberParseError extends Error {}

const unreadable = (text: string) => new NumberParseError(`Could not read “${text.trim()}” as a number. Try 0.3, 3/10 or 30%.`);

/**
 * What a learner types as a numeric answer: 0.3, .3, 3/10, 30%, 1 - (5/6)^4, $1,250, 2*sqrt(3).
 * Throws NumberParseError with a readable message otherwise.
 */
export function parseNumber(text: string): number {
  let s = (text ?? "").trim();
  if (!s) throw new NumberParseError("Enter a number, e.g. 0.3, 3/10 or 30%.");
  s = s.replace(/[−–]/g, "-").replace(/×/g, "*").replace(/÷/g, "/").replace(/\^/g, "**").replace(/[$£€]/g, "");
  s = s.replace(/(\d),(?=\d{3}(?!\d))/g, "$1"); // thousands separators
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
    if (s.startsWith("sqrt", i)) {
      i += 4;
      skip();
      if (peek() !== "(") fail();
      i++;
      const v = expr();
      skip();
      if (peek() !== ")") fail();
      i++;
      return Math.sqrt(v);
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
