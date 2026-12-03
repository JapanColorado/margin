// Python's numbers, as the calculator engine (src/margin/calc/engine.py) uses them: whole numbers
// and fractions exact (a `Q` of two BigInts, normalised, an int when d is 1), floats as JS numbers.
// The arithmetic, comparisons and conversions follow CPython's, so that the page's calculator and
// the server's reach the same answers and the same errors (tests/calc_cases.json).
//
// Python's exceptions are modelled as the `Py*` errors below; engine.ts turns them into the
// calculator's messages exactly where engine.py does.

export class Q {
  readonly n: bigint;
  readonly d: bigint;
  private constructor(n: bigint, d: bigint) {
    this.n = n;
    this.d = d;
  }
  /** n / d, normalised (d > 0, lowest terms). Division by zero raises PyZeroDivision. */
  static of(n: bigint, d: bigint = 1n): Q {
    if (d === 0n) throw new PyZeroDivision();
    if (d === 1n) return new Q(n, 1n);
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n < 0n ? -n : n, d);
    return g === 1n ? new Q(n, d) : new Q(n / g, d / g);
  }
  static int(v: number | bigint): Q {
    return new Q(BigInt(v), 1n);
  }
  get isInt(): boolean {
    return this.d === 1n;
  }
}

export type Num = Q | number;

export const isQ = (x: unknown): x is Q => x instanceof Q;
export const ZERO = Q.int(0);
export const ONE = Q.int(1);

// ---------------------------------------------------------------- Python's exceptions

export class PyError extends Error {}
export class PyZeroDivision extends PyError {
  constructor(message = "division by zero") {
    super(message);
  }
}
export class PyOverflow extends PyError {
  constructor(message = "math range error") {
    super(message);
  }
}
export class PyValue extends PyError {}
export class PyType extends PyError {}
/** Python's RecursionError: an expression nested too deeply. */
export class PyRecursion extends PyError {
  constructor() {
    super("maximum recursion depth exceeded");
  }
}

export const domainError = (): never => {
  throw new PyValue("math domain error");
};
export const wrongCount = (): never => {
  throw new PyType("wrong number of arguments");
};

// ---------------------------------------------------------------- bigint helpers

export function gcd(a: bigint, b: bigint): bigint {
  if (a < 0n) a = -a;
  if (b < 0n) b = -b;
  while (b) [a, b] = [b, a % b];
  return a;
}

export const babs = (a: bigint): bigint => (a < 0n ? -a : a);

export function bitLength(a: bigint): number {
  if (a < 0n) a = -a;
  if (a === 0n) return 0;
  return a.toString(2).length;
}

/** Floor division of BigInts, as Python's // on ints. */
export function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return (a % b !== 0n && (a < 0n) !== (b < 0n)) ? q - 1n : q;
}

export function floorMod(a: bigint, b: bigint): bigint {
  const r = a % b;
  return r !== 0n && (r < 0n) !== (b < 0n) ? r + b : r;
}

export function bigPow(base: bigint, e: bigint): bigint {
  if (e === 0n) return 1n;
  if (base === 0n || base === 1n) return base;
  if (base === -1n) return e % 2n === 0n ? 1n : -1n;
  return base ** e;
}

// ---------------------------------------------------------------- floats

const F64 = new Float64Array(1);
const U64 = new BigUint64Array(F64.buffer);

/** The exact value of a finite double as a fraction (Fraction.from_float). */
export function exactQ(v: number): Q {
  if (!Number.isFinite(v)) throw new PyOverflow("cannot convert Infinity to integer ratio");
  if (v === 0) return ZERO;
  F64[0] = v;
  const bits = U64[0];
  const neg = bits >> 63n === 1n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & 0xfffffffffffffn;
  let e: number;
  if (exp === 0) e = -1074;
  else {
    mant |= 1n << 52n;
    e = exp - 1075;
  }
  const n = neg ? -mant : mant;
  return e >= 0 ? Q.of(n << BigInt(e)) : Q.of(n, 1n << BigInt(-e));
}

/** n / d correctly rounded to a double, like Python's int true division; PyOverflow past the range. */
export function ratToFloat(n: bigint, d: bigint): number {
  if (n === 0n) return 0;
  const neg = n < 0n;
  const a = neg ? -n : n;
  const shift = 55 - (bitLength(a) - bitLength(d));
  let q: bigint, r: bigint;
  if (shift >= 0) {
    q = (a << BigInt(shift)) / d;
    r = (a << BigInt(shift)) % d;
  } else {
    q = a / (d << BigInt(-shift));
    r = a % (d << BigInt(-shift));
  }
  if (r !== 0n) q |= 1n; // sticky bit: the rounding of the conversion below is then correct
  // q has 55 or 56 bits; scale by 2^-shift with a single rounding.
  const value = scaleB(q, -shift);
  if (!Number.isFinite(value)) throw new PyOverflow("integer division result too large for a float");
  return neg ? -value : value;
}

/** q × 2^e as the nearest double (q < 2^57), rounding once, subnormals included. */
function scaleB(q: bigint, e: number): number {
  const bl = bitLength(q);
  // The double's exponent of the result: q in [2^(bl-1), 2^bl) so value in [2^(bl-1+e), ...).
  const top = bl - 1 + e;
  let keep = 53;
  if (top < -1022) keep = 53 - (-1022 - top); // subnormal: fewer bits of precision
  if (keep <= 0) {
    // Below half the smallest subnormal unless it rounds up to it.
    if (keep === 0 && q > 1n << BigInt(bl - 1)) return Math.pow(2, -1074);
    return 0;
  }
  let drop = bl - keep;
  let m = q;
  if (drop > 0) {
    const half = 1n << BigInt(drop - 1);
    const rest = m & ((1n << BigInt(drop)) - 1n);
    m >>= BigInt(drop);
    if (rest > half || (rest === half && (m & 1n) === 1n)) m += 1n;
  } else drop = 0;
  return Number(m) * Math.pow(2, e + drop);
}

export function toFloat(x: Num): number {
  return typeof x === "number" ? x : ratToFloat(x.n, x.d);
}

/** Python's float(x) for ints beyond the double range: "int too large to convert to float". */
export function floatOf(x: Num): number {
  if (typeof x === "number") return x;
  try {
    return ratToFloat(x.n, x.d);
  } catch {
    throw new PyOverflow(x.isInt ? "int too large to convert to float" : "integer division result too large for a float");
  }
}

/** The shortest decimal that reads back as `v` (Python's repr digits), as an exact fraction. */
export function decimalQ(v: number): Q {
  return parseDecimal(String(v));
}

/** An exact fraction for a decimal literal such as "-1.25e-3" (digits only, no underscores). */
export function parseDecimal(text: string): Q {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) throw new PyValue(`could not convert string to number: '${text}'`);
  const digits = (m[2] || "") + (m[3] || "");
  let exp = (m[4] ? parseInt(m[4], 10) : 0) - (m[3] || "").length;
  let n = BigInt(digits || "0");
  if (m[1] === "-") n = -n;
  if (exp >= 0) return Q.of(n * 10n ** BigInt(exp));
  exp = -exp;
  return Q.of(n, 10n ** BigInt(exp));
}

/** Python's repr(float): shortest round-trip digits, exponent form outside 1e-4 ≤ |v| < 1e16. */
export function floatRepr(v: number): string {
  if (Number.isNaN(v)) return "nan";
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const [digits, exp] = shortestDigits(Math.abs(v)); // value = 0.d1d2... × 10^exp
  const sign = v < 0 ? "-" : "";
  const decExp = exp - 1; // exponent in d1.d2... × 10^decExp
  if (decExp < -4 || decExp >= 16) {
    const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${mant}e${decExp < 0 ? "-" : "+"}${String(Math.abs(decExp)).padStart(2, "0")}`;
  }
  if (exp <= 0) return `${sign}0.${"0".repeat(-exp)}${digits}`;
  if (exp >= digits.length) return `${sign}${digits}${"0".repeat(exp - digits.length)}.0`;
  return `${sign}${digits.slice(0, exp)}.${digits.slice(exp)}`;
}

/** The shortest round-trip digits of a positive finite double, and the exponent: v = 0.DIGITS × 10^exp. */
export function shortestDigits(v: number): [string, number] {
  const s = v.toExponential(); // shortest digits that round-trip, as JS defines them
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s) as RegExpExecArray;
  const digits = (m[1] + (m[2] || "")).replace(/0+$/, "") || "0";
  return [digits, parseInt(m[3], 10) + 1];
}

// ---------------------------------------------------------------- arithmetic (Python semantics)

export function add(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) return Q.of(a.n * b.d + b.n * a.d, a.d * b.d);
  return floatOf(a) + floatOf(b);
}

export function sub(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) return Q.of(a.n * b.d - b.n * a.d, a.d * b.d);
  return floatOf(a) - floatOf(b);
}

export function mul(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) return Q.of(a.n * b.n, a.d * b.d);
  return floatOf(a) * floatOf(b);
}

/** calculator._div: exact for ints and fractions. */
export function div(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) {
    if (b.n === 0n) throw new PyZeroDivision();
    return Q.of(a.n * b.d, a.d * b.n);
  }
  const x = floatOf(a);
  const y = floatOf(b);
  if (y === 0) throw new PyZeroDivision("float division by zero");
  return x / y;
}

export function floordiv(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) {
    if (b.n === 0n) throw new PyZeroDivision();
    return Q.of(floorDiv(a.n * b.d, a.d * b.n));
  }
  const x = floatOf(a);
  const y = floatOf(b);
  if (y === 0) throw new PyZeroDivision("float floor division by zero");
  return floatDivMod(x, y)[0];
}

export function mod(a: Num, b: Num): Num {
  if (a instanceof Q && b instanceof Q) {
    if (b.n === 0n) throw new PyZeroDivision();
    return Q.of(floorMod(a.n * b.d, b.n * a.d), a.d * b.d);
  }
  const x = floatOf(a);
  const y = floatOf(b);
  if (y === 0) throw new PyZeroDivision("float modulo by zero");
  let m = x % y;
  if (m !== 0) {
    if (y < 0 !== m < 0) m += y;
  } else m = y < 0 ? -0 : 0;
  return m;
}

/** CPython's float divmod: (floor quotient, modulus). */
function floatDivMod(vx: number, wx: number): [number, number] {
  let m = vx % wx;
  let d = (vx - m) / wx;
  if (m !== 0 || Number.isNaN(m)) {
    if (wx < 0 !== m < 0) {
      m += wx;
      d -= 1;
    }
  } else m = wx < 0 ? -0 : 0;
  let fd: number;
  if (d !== 0 || Number.isNaN(d)) {
    fd = Math.floor(d);
    if (d - fd > 0.5) fd += 1;
  } else fd = Math.sign(vx / wx) < 0 || Object.is(vx / wx, -0) ? -0 : 0;
  return [fd, m];
}

export function neg(x: Num): Num {
  return x instanceof Q ? Q.of(-x.n, x.d) : -x;
}

export function bits(x: Num): number {
  return x instanceof Q ? Math.max(bitLength(x.n), bitLength(x.d)) : 0;
}

const isOddInteger = (x: number) => Math.abs(x) % 2 === 1;

/** CPython's float_pow. A complex result (a negative base to a fractional power) is "complex". */
export function floatPow(iv: number, iw: number): number | "complex" {
  if (iw === 0) return 1;
  if (Number.isNaN(iv)) return iv;
  if (Number.isNaN(iw)) return iv === 1 ? 1 : iw;
  if (!Number.isFinite(iw)) {
    iv = Math.abs(iv);
    if (iv === 1) return 1;
    return iw > 0 === iv > 1 ? Math.abs(iw) : 0;
  }
  if (!Number.isFinite(iv)) {
    const odd = isOddInteger(iw);
    if (iw > 0) return odd ? iv : Math.abs(iv);
    return odd ? (iv < 0 ? -0 : 0) : 0;
  }
  if (iv === 0) {
    const odd = isOddInteger(iw);
    if (iw < 0) throw new PyZeroDivision("0.0 cannot be raised to a negative power");
    return odd ? iv : 0;
  }
  let negate = false;
  if (iv < 0) {
    if (iw !== Math.floor(iw)) {
      // Python answers with complex pow, which overflows when the magnitude does.
      if (!Number.isFinite(Math.pow(-iv, iw))) throw new PyOverflow("Numerical result out of range");
      return "complex";
    }
    iv = -iv;
    negate = isOddInteger(iw);
  }
  if (iv === 1) return negate ? -1 : 1;
  let ix = Math.pow(iv, iw);
  if (negate) ix = -ix;
  if (!Number.isFinite(ix)) throw new PyOverflow("Numerical result out of range");
  return ix;
}

/** Python's a < b across ints, fractions and floats: exact, and false with a NaN. */
export function lt(a: Num, b: Num): boolean {
  const x = typeof a === "number" ? a : null;
  const y = typeof b === "number" ? b : null;
  if ((x !== null && Number.isNaN(x)) || (y !== null && Number.isNaN(y))) return false;
  if ((x !== null && !Number.isFinite(x)) || (y !== null && !Number.isFinite(y))) {
    if (x !== null && y !== null) return x < y;
    if (x !== null) return x < 0; // -inf < finite
    return (y as number) > 0;
  }
  const p = a instanceof Q ? a : exactQ(x as number);
  const q = b instanceof Q ? b : exactQ(y as number);
  return p.n * q.d < q.n * p.d;
}

export function eq(a: Num, b: Num): boolean {
  if (a instanceof Q && b instanceof Q) return a.n === b.n && a.d === b.d;
  if (typeof a === "number" && typeof b === "number") return a === b;
  const f = typeof a === "number" ? a : (b as number);
  const r = a instanceof Q ? a : (b as Q);
  if (!Number.isFinite(f)) return false;
  const e = exactQ(f);
  return e.n === r.n && e.d === r.d;
}

export function isZero(x: Num): boolean {
  return x instanceof Q ? x.n === 0n : x === 0;
}

/** The sign of x: -1, 0 or 1 (0 for NaN). */
export function signOf(x: Num): number {
  if (x instanceof Q) return x.n > 0n ? 1 : x.n < 0n ? -1 : 0;
  return x > 0 ? 1 : x < 0 ? -1 : 0;
}

/** Python's type name, for its error messages. */
export function typeName(x: Num): string {
  return x instanceof Q ? (x.isInt ? "int" : "Fraction") : "float";
}

/** int(v) for a whole double (PyLong_FromDouble), raising for infinities and NaN as Python does. */
export function intOfFloat(v: number): Q {
  if (Number.isNaN(v)) throw new PyValue("cannot convert float NaN to integer");
  if (!Number.isFinite(v)) throw new PyOverflow("cannot convert float infinity to integer");
  return exactQ(Math.trunc(v));
}

/** Fraction.limit_denominator: the closest fraction with a denominator at most `max`. */
export function limitDenominator(x: Q, max: bigint): Q {
  if (x.d <= max) return x;
  let [p0, q0, p1, q1] = [0n, 1n, 1n, 0n];
  let n = x.n;
  let d = x.d;
  for (;;) {
    const a = floorDiv(n, d);
    const q2 = q0 + a * q1;
    if (q2 > max) break;
    [p0, q0, p1, q1] = [p1, q1, p0 + a * p1, q2];
    [n, d] = [d, n - a * d];
  }
  const k = floorDiv(max - q0, q1);
  // The nearer of (p0 + k p1)/(q0 + k q1) and p1/q1, as CPython decides it.
  return 2n * d * (q0 + k * q1) <= x.d ? Q.of(p1, q1) : Q.of(p0 + k * p1, q0 + k * q1);
}

export const qabs = (x: Q): Q => (x.n < 0n ? Q.of(-x.n, x.d) : x);

/** Python's math.fsum over finite values: the correctly rounded sum (CPython's msum). */
export function fsum(values: number[]): number {
  const p: number[] = [];
  for (let x of values) {
    let i = 0;
    for (let j = 0; j < p.length; j++) {
      let y = p[j];
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const hi = x + y;
      const lo = y - (hi - x);
      if (lo !== 0) p[i++] = lo;
      x = hi;
    }
    p.length = i;
    if (x !== 0) p.push(x);
  }
  let n = p.length;
  let hi = 0;
  if (n > 0) {
    hi = p[--n];
    let lo = 0;
    while (n > 0) {
      const x = hi;
      const y = p[--n];
      hi = x + y;
      lo = y - (hi - x);
      if (lo !== 0) break;
    }
    if (n > 0 && ((lo < 0 && p[n - 1] < 0) || (lo > 0 && p[n - 1] > 0))) {
      const y = lo * 2;
      const x = hi + y;
      if (y === x - hi) hi = x;
    }
  }
  return hi;
}
