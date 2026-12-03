// The functions the calculator offers, as Python's math module and builtins compute them on the
// engine's numbers (num.ts): the same types out (math.floor gives a whole number, sqrt a float), the
// same overflow and domain errors, and the same TypeError and ValueError texts, which engine.ts turns
// into its messages as engine.py does.
import {
  PyOverflow, PyType, PyValue, PyZeroDivision, Q, type Num, babs, bitLength, domainError, exactQ, floatOf, floorDiv, gcd as bgcd,
  intOfFloat, isQ, lt, typeName, wrongCount,
} from "./num.ts";

export const MAX_INT_BITS = 14_000;
export const MAX_FACTORIAL = 1_000;

/** The calculator's own errors (CalcError in engine.py): their text is what the user sees. */
export class CalcError extends Error {}

/** math_1 in CPython: one float in, NaN from a number is a domain error, an infinity from a finite number an overflow (or a domain error). */
function m1(fn: (x: number) => number, canOverflow: boolean) {
  return (args: Num[]): Num => {
    if (args.length !== 1) wrongCount();
    const x = floatOf(args[0]);
    const r = fn(x);
    if (Number.isNaN(r) && !Number.isNaN(x)) domainError();
    if (!Number.isFinite(r) && !Number.isNaN(r) && Number.isFinite(x)) {
      if (canOverflow) throw new PyOverflow("math range error");
      domainError();
    }
    return r;
  };
}

/** CPython's loghelper: ints of any size (by their mantissa and exponent), else a float through math_1. */
function logHelper(x: Num, fn: (v: number) => number): number {
  if (isQ(x) && x.isInt) {
    if (x.n <= 0n) domainError();
    let v: number;
    try {
      v = floatOf(x);
    } catch {
      // Too large for a float: log(m · 2^e) = log(m) + log(2)·e, with m in [0.5, 1).
      const e = bitLength(x.n);
      const m = floatOf(Q.of(x.n, 1n << BigInt(e)));
      return fn(m) + fn(2) * e;
    }
    return fn(v);
  }
  const v = floatOf(x);
  const r = fn(v);
  if (Number.isNaN(r) && !Number.isNaN(v)) domainError();
  if (!Number.isFinite(r) && !Number.isNaN(r) && Number.isFinite(v)) domainError();
  return r;
}

const mLog = (v: number) => (v > 0 || !Number.isFinite(v) ? Math.log(v) : v === 0 ? -Infinity : NaN);
const mLog10 = (v: number) => (v > 0 || !Number.isFinite(v) ? Math.log10(v) : v === 0 ? -Infinity : NaN);
const mLog2 = (v: number) => (v > 0 || !Number.isFinite(v) ? Math.log2(v) : v === 0 ? -Infinity : NaN);

function trueDivide(a: number, b: number): number {
  if (b === 0) throw new PyZeroDivision("float division by zero");
  return a / b;
}

/** math.log(x[, base]) */
function mathLog(args: Num[]): Num {
  if (args.length < 1 || args.length > 2) wrongCount();
  const num = logHelper(args[0], mLog);
  if (args.length === 1) return num;
  return trueDivide(num, logHelper(args[1], mLog));
}

/** log is the base-10 logarithm, as on a calculator's key; ln is the natural one. */
function calcLog(args: Num[]): Num {
  if (args.length < 1 || args.length > 2) wrongCount();
  if (args.length === 1) return logHelper(args[0], mLog10);
  return mathLog(args);
}

/** PyNumber_Index: a whole number, or the TypeError Python gives. */
function index(x: Num): bigint {
  if (isQ(x) && x.isInt) return x.n;
  throw new PyType(`'${typeName(x)}' object cannot be interpreted as an integer`);
}

function pyAbs(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  const x = args[0];
  return isQ(x) ? (x.n < 0n ? Q.of(-x.n, x.d) : x) : Math.abs(x);
}

function floorQ(x: Q): Q {
  return Q.of(floorDiv(x.n, x.d));
}

function pyFloor(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  const x = args[0];
  return isQ(x) ? floorQ(x) : intOfFloat(Math.floor(x));
}

function pyCeil(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  const x = args[0];
  return isQ(x) ? Q.of(-floorDiv(-x.n, x.d)) : intOfFloat(Math.ceil(x));
}

function pyTrunc(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  const x = args[0];
  return isQ(x) ? Q.of(x.n / x.d) : intOfFloat(Math.trunc(x));
}

function factorialBig(n: bigint): bigint {
  let r = 1n;
  for (let i = 2n; i <= n; i++) r *= i;
  return r;
}

/** _factorial in engine.py */
export function calcFactorial(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  let n = args[0];
  if (!isQ(n)) {
    if (Number.isFinite(n) && n === Math.trunc(n)) n = exactQ(n);
    else if (!Number.isFinite(n)) n = intOfFloat(n); // int(inf) or int(nan): Python's own error
  }
  if (!isQ(n) || !n.isInt || n.n < 0n) throw new CalcError("factorial needs a non-negative whole number");
  if (n.n > BigInt(MAX_FACTORIAL)) throw new CalcError("Result is too large");
  return Q.of(factorialBig(n.n));
}

function combIndex(n: Num, k: Num): [bigint, bigint] {
  const ni = index(n);
  const ki = index(k);
  if (ni < 0n) throw new PyValue("n must be a non-negative integer");
  if (ki < 0n) throw new PyValue("k must be a non-negative integer");
  return [ni, ki];
}

function calcComb(args: Num[]): Num {
  if (args.length !== 2) wrongCount();
  const [n, k] = args;
  if (isQ(n) && n.isInt && isQ(k) && k.isInt && k.n >= 0n && k.n <= n.n) {
    const m = k.n < n.n - k.n ? k.n : n.n - k.n;
    if (Number(m) * bitLength(n.n) > 40 * MAX_INT_BITS) throw new CalcError("Result is too large");
  }
  const [ni, ki0] = combIndex(n, k);
  if (ki0 > ni) return Q.int(0);
  const ki = ki0 < ni - ki0 ? ki0 : ni - ki0;
  let r = 1n;
  for (let i = 1n; i <= ki; i++) r = (r * (ni - ki + i)) / i;
  return Q.of(r);
}

function calcPerm(args: Num[]): Num {
  if (args.length < 1 || args.length > 2) wrongCount();
  if (args.length === 1) return calcFactorial(args);
  const [n, k] = args;
  if (isQ(n) && n.isInt && isQ(k) && k.isInt && k.n >= 0n && k.n <= n.n) {
    if (Number(k.n) * bitLength(n.n) > 40 * MAX_INT_BITS) throw new CalcError("Result is too large");
  }
  const [ni, ki] = combIndex(n, k);
  if (ki > ni) return Q.int(0);
  let r = 1n;
  for (let i = 0n; i < ki; i++) r *= ni - i;
  return Q.of(r);
}

function pyGcd(args: Num[]): Num {
  let g = 0n;
  for (const a of args) g = bgcd(g, index(a));
  return Q.of(g);
}

function pyLcm(args: Num[]): Num {
  let l = 1n;
  for (const a of args) {
    const v = index(a);
    if (l === 0n || v === 0n) {
      l = 0n;
      continue;
    }
    l = babs((l / bgcd(l, v)) * v);
  }
  return Q.of(l);
}

function pyHypot(args: Num[]): Num {
  const xs = args.map(floatOf);
  if (!xs.length) return 0;
  return Math.hypot(...xs);
}

function minMax(name: "min" | "max") {
  return (args: Num[]): Num => {
    if (!args.length) throw new PyType(`${name} expected at least 1 argument, got 0`);
    if (args.length === 1) throw new PyType(`'${typeName(args[0])}' object is not iterable`);
    let best = args[0];
    for (const a of args.slice(1)) if (name === "min" ? lt(a, best) : lt(best, a)) best = a;
    return best;
  };
}

function pySign(args: Num[]): Num {
  if (args.length !== 1) wrongCount();
  const x = args[0];
  const pos = lt(Q.int(0), x) ? 1 : 0;
  const neg = lt(x, Q.int(0)) ? 1 : 0;
  return Q.int(pos - neg);
}

const RAD_TO_DEG = 180.0 / Math.PI;
const DEG_TO_RAD = Math.PI / 180.0;

export function degrees(x: Num): number {
  return floatOf(x) * RAD_TO_DEG;
}
export function radians(x: Num): number {
  return floatOf(x) * DEG_TO_RAD;
}

/** x to the nearest whole number, halves away from zero (2.5 → 3, −2.5 → −3). */
function halfAway(x: Q): bigint {
  const ax = x.n < 0n ? Q.of(-x.n, x.d) : x;
  const whole = floorDiv(2n * ax.n + ax.d, 2n * ax.d);
  return x.n < 0n ? -whole : whole;
}

/** _round in engine.py */
function calcRound(args: Num[]): Num {
  if (args.length < 1 || args.length > 2) wrongCount();
  const x = args[0];
  let digits: Num | undefined = args[1];
  if (digits !== undefined && isQ(digits) && digits.isInt && babs(digits.n) > 1000n) throw new CalcError("That is too many digits to round to");
  const digitsInt = digits === undefined || (isQ(digits) && digits.isInt);
  if ((!isQ(x) && !Number.isFinite(x)) || !digitsInt) return pyRound(x, digits);
  if (digits === undefined) return Q.of(halfAway(isQ(x) ? x : exactQ(x)));
  const d = Number((digits as Q).n);
  if (!isQ(x)) {
    if (d > 323) return x;
    if (d < -308) return 0.0 * x;
    const shift = d >= 0 ? Q.of(10n ** BigInt(d)) : Q.of(1n, 10n ** BigInt(-d));
    const scaled = exactQ(x);
    const r = Q.of(halfAway(Q.of(scaled.n * shift.n, scaled.d * shift.d)) * shift.d, shift.n);
    const rounded = floatOf(r);
    return rounded === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : rounded;
  }
  const shift = d >= 0 ? Q.of(10n ** BigInt(d)) : Q.of(1n, 10n ** BigInt(-d));
  return Q.of(halfAway(Q.of(x.n * shift.n, x.d * shift.d)) * shift.d, shift.n);
}

/** Python's round() itself, for what _round leaves to it (infinities, NaN, digits that aren't whole). */
function pyRound(x: Num, digits: Num | undefined): Num {
  if (digits === undefined) return intOfFloat(x as number); // round(inf), round(nan): Python's errors
  if (!isQ(x) || x.isInt) {
    index(digits); // round(2.5, 1.5): Python's TypeError
    return x;
  }
  // Fraction.__round__ with digits that aren't whole: 10 ** |digits| is a float
  const shift = Math.pow(10, Math.abs(floatOf(digits)));
  if (lt(Q.int(0), digits)) {
    halfEven(floatOf(x) * shift);
    throw new PyType("both arguments should be Rational instances");
  }
  return exactQ(Number(halfEven(floatOf(x) / shift)) * shift);
}

/** round(v) of a float: the nearest whole number, halves to even. */
function halfEven(v: number): bigint {
  const f = Math.floor(v);
  const diff = v - f;
  const whole = intOfFloat(f).n;
  if (diff > 0.5 || (diff === 0.5 && whole % 2n !== 0n)) return whole + 1n;
  return whole;
}

type Fn = (args: Num[]) => Num;

export const FUNCTIONS: Record<string, Fn> = {
  sqrt: m1(Math.sqrt, false),
  cbrt: m1(Math.cbrt, false),
  exp: m1(Math.exp, true),
  ln: mathLog,
  log: calcLog,
  log10: (a) => (a.length !== 1 ? wrongCount() : logHelper(a[0], mLog10)),
  log2: (a) => (a.length !== 1 ? wrongCount() : logHelper(a[0], mLog2)),
  abs: pyAbs,
  floor: pyFloor,
  ceil: pyCeil,
  round: calcRound,
  trunc: pyTrunc,
  factorial: calcFactorial,
  gcd: pyGcd,
  lcm: pyLcm,
  comb: calcComb,
  perm: calcPerm,
  hypot: pyHypot,
  min: minMax("min"),
  max: minMax("max"),
  sign: pySign,
  sinh: m1(Math.sinh, true),
  cosh: m1(Math.cosh, true),
  tanh: m1(Math.tanh, false),
  asinh: m1(Math.asinh, false),
  acosh: m1(Math.acosh, false),
  atanh: m1(Math.atanh, false),
  deg: (a) => (a.length !== 1 ? wrongCount() : degrees(a[0])),
  rad: (a) => (a.length !== 1 ? wrongCount() : radians(a[0])),
};

export const TRIG: Record<string, Fn> = { sin: m1(Math.sin, false), cos: m1(Math.cos, false), tan: m1(Math.tan, false) };

export const INVERSE_TRIG: Record<string, Fn> = {
  asin: m1(Math.asin, false),
  acos: m1(Math.acos, false),
  atan: m1(Math.atan, false),
  atan2: (a) => (a.length !== 2 ? wrongCount() : Math.atan2(floatOf(a[0]), floatOf(a[1]))),
};

export const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI, inf: Infinity };

