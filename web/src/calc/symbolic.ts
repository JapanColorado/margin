// The calculator's symbolic side, in place of the SymPy that engine.py uses: expressions with
// variables (`S`), kept in a canonical form (sums and products flattened, numbers folded exactly,
// like terms and like powers collected), differentiated exactly by the rules of calculus, written as
// LaTeX for formulas, and turned back into the engine's expression trees (`fromSym`) so that a
// derivative's value is worked out by the calculator itself, with its exactness and limits.
//
// The written form of a derivative may differ from SymPy's; its value does not (the parity fixtures
// check values). `Converter` mirrors calc/symbolic.py's class of the same name, error for error.
//
// Angles: in degrees, sin(u) is converted as sin(πu/180) and asin(u) as 180·asin(u)/π, so what comes
// back is in radians throughout and is evaluated with degrees off (`Fn.radians`).
import type { Calculator, Fn, Scope } from "./engine.ts";
import { greekLatex } from "./latex.ts";
import { BY_LENGTH, PRIME, label } from "./names.ts";
import { PyError, PyRecursion, Q, type Num, babs, bitLength, decimalQ, floatOf, isQ } from "./num.ts";
import { type Node, unparse, walk } from "./parse.ts";
import { CalcError } from "./pymath.ts";

export const MAX_ORDER = 10; // derivatives of higher order grow too fast to be worth it
const MAX_FORMULA_CHARS = 6000; // longer formulas are refused rather than shown
const MAX_SERIES_TERMS = 200; // a sum or product of terms with variables in them, written out
const MAX_POWER_BITS = 14_000;
const MAX_POLY_DEGREE = 200;

export class SymbolicError extends Error {}

export type S =
  | { t: "num"; v: Q }
  | { t: "sym"; name: string; id: number }
  | { t: "const"; name: "pi" | "e" | "inf" }
  | { t: "add"; xs: S[] }
  | { t: "mul"; xs: S[] }
  | { t: "pow"; b: S; e: S }
  | { t: "fn"; name: string; args: S[] };

// Functions SymPy has and the calculator can't write (from derivatives of factorial, sign, min, max).
const OPAQUE = new Set(["gamma", "polygamma", "DiracDelta", "Heaviside"]);

// ---------------------------------------------------------------- building, in canonical form

export const num = (v: Q | bigint | number): S => ({ t: "num", v: isQ(v) ? v : Q.int(v) });
const ZERO_S = num(0);
const ONE_S = num(1);
const MINUS_ONE = num(-1);
const HALF = num(Q.of(1n, 2n));
const PI: S = { t: "const", name: "pi" };
const E: S = { t: "const", name: "e" };
const INF: S = { t: "const", name: "inf" };

let dummyCount = 0;
/** A variable named as the user wrote it. */
export const sym = (name: string): S => ({ t: "sym", name, id: 0 });
/** A variable of its own, never confused with one the user wrote (SymPy's Dummy). */
export const dummy = (name: string): S => ({ t: "sym", name, id: ++dummyCount });
export const symName = (s: S): string => (s.t === "sym" ? `${s.name}#${s.id}` : "");

const keys = new WeakMap<S, string>();
/** A canonical text for an expression: equal keys, equal expressions. */
export function key(s: S): string {
  let k = keys.get(s);
  if (k !== undefined) return k;
  switch (s.t) {
    case "num":
      k = `${s.v.n}/${s.v.d}`;
      break;
    case "sym":
      k = `$${s.name}#${s.id}`;
      break;
    case "const":
      k = `@${s.name}`;
      break;
    case "add":
      k = `+(${s.xs.map(key).join(",")})`;
      break;
    case "mul":
      k = `*(${s.xs.map(key).join(",")})`;
      break;
    case "pow":
      k = `^(${key(s.b)},${key(s.e)})`;
      break;
    case "fn":
      k = `${s.name}(${s.args.map(key).join(",")})`;
      break;
  }
  keys.set(s, k);
  return k;
}

const isNumS = (s: S): s is { t: "num"; v: Q } => s.t === "num";
const isZero = (s: S) => isNumS(s) && s.v.n === 0n;
const isOne = (s: S) => isNumS(s) && s.v.n === 1n && s.v.d === 1n;
const qadd = (a: Q, b: Q) => Q.of(a.n * b.d + b.n * a.d, a.d * b.d);
const qmul = (a: Q, b: Q) => Q.of(a.n * b.n, a.d * b.d);
const byKey = (a: S, b: S) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

/** [numeric coefficient, the rest] of a term: 3x² is [3, x²]. */
function split(s: S): [Q, S] {
  if (isNumS(s)) return [s.v, ONE_S];
  if (s.t === "mul" && isNumS(s.xs[0])) {
    const rest = s.xs.slice(1);
    return [s.xs[0].v, rest.length === 1 ? rest[0] : { t: "mul", xs: rest }];
  }
  return [Q.int(1), s];
}

export function add(...items: S[]): S {
  const flat: S[] = [];
  for (const x of items) if (x.t === "add") flat.push(...x.xs);
  else flat.push(x);
  let c = Q.int(0);
  const terms = new Map<string, [Q, S]>();
  let inf = false;
  for (const x of flat) {
    if (isNumS(x)) {
      c = qadd(c, x.v);
      continue;
    }
    if (x.t === "const" && x.name === "inf") inf = true;
    const [k, rest] = split(x);
    const id = key(rest);
    const prev = terms.get(id);
    terms.set(id, prev ? [qadd(prev[0], k), rest] : [k, rest]);
  }
  void inf;
  const out: S[] = [];
  for (const [k, rest] of terms.values()) {
    if (k.n === 0n) continue;
    out.push(k.n === 1n && k.d === 1n ? rest : mul(num(k), rest));
  }
  if (c.n !== 0n) out.push(num(c));
  if (!out.length) return ZERO_S;
  if (out.length === 1) return out[0];
  out.sort(byKey);
  return { t: "add", xs: out };
}

export function mul(...items: S[]): S {
  const flat: S[] = [];
  for (const x of items) if (x.t === "mul") flat.push(...x.xs);
  else flat.push(x);
  let c = Q.int(1);
  const powers = new Map<string, [S, S[]]>();
  for (const x of flat) {
    if (isNumS(x)) {
      c = qmul(c, x.v);
      continue;
    }
    const [b, e] = x.t === "pow" ? [x.b, x.e] : [x, ONE_S];
    const id = key(b);
    const prev = powers.get(id);
    if (prev) prev[1].push(e);
    else powers.set(id, [b, [e]]);
  }
  if (c.n === 0n) return ZERO_S;
  const out: S[] = [];
  let again = false;
  for (const [b, es] of powers.values()) {
    const p = es.length === 1 ? (es[0] === ONE_S ? b : pow(b, es[0])) : pow(b, add(...es));
    if (isNumS(p)) c = qmul(c, p.v);
    else {
      if (p.t === "mul" && es.length > 1) again = true;
      out.push(p);
    }
  }
  if (again) return mul(num(c), ...out);
  if (c.n === 0n) return ZERO_S;
  if (!out.length) return num(c);
  // 2(x + 1) is 2x + 2, as SymPy writes it
  if (out.length === 1 && out[0].t === "add" && !(c.n === 1n && c.d === 1n)) return add(...out[0].xs.map((t) => mul(num(c), t)));
  out.sort(byKey);
  if (c.n === 1n && c.d === 1n) return out.length === 1 ? out[0] : { t: "mul", xs: out };
  return { t: "mul", xs: [num(c), ...out] };
}

export const neg = (a: S): S => mul(MINUS_ONE, a);
export const sub = (a: S, b: S): S => add(a, neg(b));
export const div = (a: S, b: S): S => mul(a, pow(b, MINUS_ONE));

/** The exact n-th root of a non-negative whole number, or null. */
function intRoot(a: bigint, n: bigint): bigint | null {
  if (a < 0n) return null;
  if (a < 2n) return a;
  let x = BigInt(Math.round(Math.pow(Number(a), 1 / Number(n))));
  for (const cand of [x - 1n, x, x + 1n]) if (cand >= 0n && cand ** n === a) return cand;
  // Large: Newton
  x = 1n << BigInt(Math.ceil(bitLength(a) / Number(n)));
  for (;;) {
    const y = ((n - 1n) * x + a / x ** (n - 1n)) / n;
    if (y >= x) break;
    x = y;
  }
  return x ** n === a ? x : null;
}

export function pow(b: S, e: S): S {
  if (isZero(e)) return ONE_S;
  if (isOne(e)) return b;
  if (isOne(b)) return ONE_S;
  if (isNumS(b) && isNumS(e)) {
    const bv = b.v;
    const ev = e.v;
    if (bv.n === 0n) {
      if (ev.n > 0n) return ZERO_S;
      throw new SymbolicError("Division by zero");
    }
    if (ev.d === 1n) {
      const k = babs(ev.n);
      if (BigInt(Math.max(bitLength(bv.n), bitLength(bv.d))) * k > BigInt(MAX_POWER_BITS) && babs(bv.n) !== bv.d) throw new SymbolicError("Result is too large");
      return ev.n > 0n ? num(Q.of(bv.n ** k, bv.d ** k)) : num(Q.of(bv.d ** k, bv.n ** k));
    }
    if (bv.n > 0n && ev.d <= 64n) {
      const rn = intRoot(bv.n, ev.d);
      const rd = intRoot(bv.d, ev.d);
      if (rn !== null && rd !== null) return pow(num(Q.of(rn, rd)), num(ev.n));
    }
    return { t: "pow", b, e };
  }
  if (b.t === "const" && b.name === "e") return fn("exp", e);
  if (b.t === "fn" && b.name === "exp" && isNumS(e)) return fn("exp", mul(b.args[0], e));
  if (isNumS(e) && e.v.d === 1n) {
    if (b.t === "pow") return pow(b.b, mul(b.e, e));
    if (b.t === "mul") return mul(...b.xs.map((x) => pow(x, e)));
  }
  return { t: "pow", b, e };
}

const isPiMultiple = (s: S): Q | null => {
  if (s.t === "const" && s.name === "pi") return Q.int(1);
  if (s.t === "mul" && s.xs.length === 2 && isNumS(s.xs[0]) && s.xs[1].t === "const" && s.xs[1].name === "pi") return s.xs[0].v;
  if (isZero(s)) return Q.int(0);
  return null;
};

/** A function applied, with the values SymPy knows outright (sin 0 = 0, ln e = 1, exp(ln u) = u). */
export function fn(name: string, ...args: S[]): S {
  const [u] = args;
  const z = (v: number) => (isZero(u) ? num(v) : null);
  let r: S | null = null;
  switch (name) {
    case "exp":
      if (isZero(u)) r = ONE_S;
      else if (u.t === "fn" && u.name === "ln") r = u.args[0];
      break;
    case "ln":
      if (isOne(u)) r = ZERO_S;
      else if (u.t === "const" && u.name === "e") r = ONE_S;
      else if (u.t === "fn" && u.name === "exp") r = u.args[0];
      else if (u.t === "pow" && u.b.t === "const" && u.b.name === "e") r = u.e;
      break;
    case "sin":
    case "tan": {
      const k = isPiMultiple(u);
      if (k && k.d === 1n) r = ZERO_S;
      break;
    }
    case "cos": {
      const k = isPiMultiple(u);
      if (k && k.d === 1n) r = num(k.n % 2n === 0n ? 1 : -1);
      break;
    }
    case "sinh":
    case "tanh":
    case "asin":
    case "atan":
    case "asinh":
    case "atanh":
      r = z(0);
      break;
    case "cosh":
      r = z(1);
      break;
    case "acos":
    case "acosh":
      if (isOne(u)) r = ZERO_S;
      break;
    case "abs":
      if (isNumS(u)) r = num(u.v.n < 0n ? Q.of(-u.v.n, u.v.d) : u.v);
      else if (u.t === "mul" && isNumS(u.xs[0]) && u.xs[0].v.n < 0n) r = fn("abs", neg(u));
      break;
    case "sign":
      if (isNumS(u)) r = num(u.v.n > 0n ? 1 : u.v.n < 0n ? -1 : 0);
      break;
    case "floor":
      if (isNumS(u)) r = num(Q.of(u.v.n >= 0n ? u.v.n / u.v.d : -((-u.v.n + u.v.d - 1n) / u.v.d)));
      break;
    case "ceil":
      if (isNumS(u)) r = num(Q.of(u.v.n >= 0n ? (u.v.n + u.v.d - 1n) / u.v.d : -(-u.v.n / u.v.d)));
      break;
    case "factorial":
      if (isNumS(u) && u.v.d === 1n && u.v.n >= 0n && u.v.n <= 1000n) {
        let f = 1n;
        for (let i = 2n; i <= u.v.n; i++) f *= i;
        r = num(f);
      }
      break;
    case "min":
    case "max":
      if (args.length && args.every(isNumS)) {
        r = args.reduce((a, b) => {
          const av = (a as { v: Q }).v;
          const bv = (b as { v: Q }).v;
          const less = av.n * bv.d < bv.n * av.d;
          return name === "min" ? (less ? a : b) : less ? b : a;
        });
      }
      break;
  }
  return r ?? { t: "fn", name, args };
}

// ---------------------------------------------------------------- inspecting

export function freeSymbols(s: S, out = new Set<string>()): Set<string> {
  switch (s.t) {
    case "sym":
      out.add(symName(s));
      break;
    case "add":
    case "mul":
      for (const x of s.xs) freeSymbols(x, out);
      break;
    case "pow":
      freeSymbols(s.b, out);
      freeSymbols(s.e, out);
      break;
    case "fn":
      for (const x of s.args) freeSymbols(x, out);
      break;
  }
  return out;
}

const depends = (s: S, x: string): boolean => freeSymbols(s).has(x);

/** Every variable replaced by what `map` gives for it (by symName), rebuilt in canonical form. */
export function subst(s: S, map: Map<string, S>): S {
  switch (s.t) {
    case "sym":
      return map.get(symName(s)) ?? s;
    case "add":
      return add(...s.xs.map((x) => subst(x, map)));
    case "mul":
      return mul(...s.xs.map((x) => subst(x, map)));
    case "pow":
      return pow(subst(s.b, map), subst(s.e, map));
    case "fn":
      return fn(s.name, ...s.args.map((x) => subst(x, map)));
    default:
      return s;
  }
}

/** A calculator number as an exact symbolic one (floats as the decimal they print as). */
export function numS(value: Num): S {
  if (isQ(value)) return num(value);
  if (Number.isNaN(value)) throw new SymbolicError("Couldn't work that out");
  if (!Number.isFinite(value)) return value > 0 ? INF : neg(INF);
  return num(decimalQ(value));
}

/** A symbolic number back as a calculator number: exact when rational, else a float. */
export function toNumber(s: S): Num {
  if (freeSymbols(s).size) throw new SymbolicError("Not a number");
  if (isNumS(s)) return s.v;
  const v = evalS(s);
  if (Number.isNaN(v)) throw new SymbolicError("Result is not a real number");
  return v;
}

function evalS(s: S): number {
  switch (s.t) {
    case "num":
      return floatOf(s.v);
    case "const":
      return s.name === "pi" ? Math.PI : s.name === "e" ? Math.E : Infinity;
    case "add":
      return s.xs.reduce((a, x) => a + evalS(x), 0);
    case "mul":
      return s.xs.reduce((a, x) => a * evalS(x), 1);
    case "pow":
      return Math.pow(evalS(s.b), evalS(s.e));
    case "fn": {
      const a = s.args.map(evalS);
      const f: Record<string, (...v: number[]) => number> = {
        exp: Math.exp, ln: Math.log, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
        sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh, abs: Math.abs,
        sign: Math.sign, floor: Math.floor, ceil: Math.ceil, min: Math.min, max: Math.max, atan2: Math.atan2,
      }; // prettier-ignore
      if (!f[s.name]) throw new SymbolicError("Couldn't work that out");
      return f[s.name](...a);
    }
    default:
      throw new SymbolicError("Not a number");
  }
}

// ---------------------------------------------------------------- derivatives

const D_NAMES: Record<string, string> = { floor: "floor", ceil: "ceil" };

function d(s: S, x: string): S {
  if (!depends(s, x)) return ZERO_S;
  switch (s.t) {
    case "sym":
      return symName(s) === x ? ONE_S : ZERO_S;
    case "add":
      return add(...s.xs.map((t) => d(t, x)));
    case "mul": {
      const terms: S[] = [];
      s.xs.forEach((f, i) => {
        const df = d(f, x);
        if (!isZero(df)) terms.push(mul(df, ...s.xs.filter((_, j) => j !== i)));
      });
      return add(...terms);
    }
    case "pow": {
      const { b, e } = s;
      if (!depends(e, x)) return mul(e, pow(b, sub(e, ONE_S)), d(b, x));
      if (!depends(b, x)) return mul(s, fn("ln", b), d(e, x));
      return mul(s, add(mul(d(e, x), fn("ln", b)), mul(e, d(b, x), pow(b, MINUS_ONE))));
    }
    case "fn": {
      const u = s.args[0];
      const du = () => d(u, x);
      switch (s.name) {
        case "exp":
          return mul(s, du());
        case "ln":
          return mul(du(), pow(u, MINUS_ONE));
        case "sin":
          return mul(fn("cos", u), du());
        case "cos":
          return neg(mul(fn("sin", u), du()));
        case "tan":
          return mul(add(ONE_S, pow(fn("tan", u), num(2))), du());
        case "asin":
          return mul(du(), pow(sub(ONE_S, pow(u, num(2))), num(Q.of(-1n, 2n))));
        case "acos":
          return neg(mul(du(), pow(sub(ONE_S, pow(u, num(2))), num(Q.of(-1n, 2n)))));
        case "atan":
          return mul(du(), pow(add(ONE_S, pow(u, num(2))), MINUS_ONE));
        case "sinh":
          return mul(fn("cosh", u), du());
        case "cosh":
          return mul(fn("sinh", u), du());
        case "tanh":
          return mul(sub(ONE_S, pow(fn("tanh", u), num(2))), du());
        case "asinh":
          return mul(du(), pow(add(pow(u, num(2)), ONE_S), num(Q.of(-1n, 2n))));
        case "acosh":
          return mul(du(), pow(sub(u, ONE_S), num(Q.of(-1n, 2n))), pow(add(u, ONE_S), num(Q.of(-1n, 2n))));
        case "atanh":
          return mul(du(), pow(sub(ONE_S, pow(u, num(2))), MINUS_ONE));
        case "abs":
          return mul(fn("sign", u), du());
        case "sign":
          return mul(num(2), fn("DiracDelta", u), du());
        case "factorial":
          return mul(fn("gamma", add(u, ONE_S)), fn("polygamma", ZERO_S, add(u, ONE_S)), du());
        case "min":
        case "max": {
          const terms = s.args.map((a, i) => {
            const others = s.args.filter((_, j) => j !== i);
            const steps = others.map((o) => fn("Heaviside", s.name === "max" ? sub(a, o) : sub(o, a)));
            return mul(...steps, d(a, x));
          });
          return add(...terms);
        }
        case "atan2": {
          const [y, xx] = s.args;
          return mul(sub(mul(xx, d(y, x)), mul(y, d(xx, x))), pow(add(pow(xx, num(2)), pow(y, num(2))), MINUS_ONE));
        }
        case "floor":
        case "ceil":
          throw new SymbolicError(`Can't differentiate ${D_NAMES[s.name]}`);
      }
      throw new SymbolicError("Couldn't work out that derivative");
    }
  }
  return ZERO_S;
}

const diffCache = new Map<string, S>();

/** The derivative of expr over each variable in turn. */
export function differentiate(expr: S, variables: S[]): S {
  if (variables.length > MAX_ORDER) throw new SymbolicError(`Derivatives go up to order ${MAX_ORDER}`);
  const cacheKey = `${key(expr)}|${variables.map(symName).join(",")}`;
  const hit = diffCache.get(cacheKey);
  if (hit) return hit;
  let result = expr;
  try {
    for (const v of variables) result = d(result, symName(v));
  } catch (e) {
    if (e instanceof SymbolicError) throw e;
    if (e instanceof RangeError || e instanceof PyRecursion) throw new SymbolicError("That derivative is too long to work with");
    throw new SymbolicError("Couldn't work out that derivative");
  }
  if (key(result).length > 4 * MAX_FORMULA_CHARS) throw new SymbolicError("That derivative is too long to work with");
  if (diffCache.size > 512) diffCache.clear();
  diffCache.set(cacheKey, result);
  return result;
}

// ---------------------------------------------------------------- back to the calculator's trees

const numNode = (v: bigint): Node => ({ k: "num", v: Q.of(v), src: v.toString() });
const name = (id: string): Node => ({ k: "name", id });
const bin = (op: "+" | "*" | "/" | "**", l: Node, r: Node): Node => ({ k: "bin", op, l, r });
const callNode = (f: string, ...args: Node[]): Node => ({ k: "call", f: name(f), args, kws: [] });

/** An expression tree for the calculator to evaluate. Throws SymbolicError for what it has no way of writing. */
export function fromSym(s: S): Node {
  switch (s.t) {
    case "num":
      return s.v.d === 1n ? numNode(s.v.n) : bin("/", numNode(s.v.n), numNode(s.v.d));
    case "const":
      return name(s.name);
    case "sym":
      if (s.id) throw new SymbolicError("Couldn't work that out");
      return name(s.name);
    case "add":
      return s.xs.map(fromSym).reduce((a, b) => bin("+", a, b));
    case "mul":
      return s.xs.map(fromSym).reduce((a, b) => bin("*", a, b));
    case "pow": {
      if (isNumS(s.e) && s.e.v.n === 1n && s.e.v.d === 2n) return callNode("sqrt", fromSym(s.b));
      if (isNumS(s.e) && s.e.v.n === -1n && s.e.v.d === 2n) return bin("/", numNode(1n), callNode("sqrt", fromSym(s.b)));
      return bin("**", fromSym(s.b), fromSym(s.e));
    }
    case "fn":
      if (OPAQUE.has(s.name)) throw new SymbolicError(`The calculator can't work with ${s.name}`);
      return callNode(s.name, ...s.args.map(fromSym));
  }
}

/** The plain (copyable) form of a formula, in the calculator's own notation. */
export function plain(s: S): string {
  return unparse(fromSym(s)).replace(/\s*\*\*\s*/g, "^");
}

// ---------------------------------------------------------------- LaTeX

const GREEK = new Set(["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu", "nu", "xi", "rho", "sigma", "phi", "chi", "psi", "omega"]);

function nameTex(n: string): string {
  const [head, ...rest] = n.split("_");
  const h = Array.from(head).length === 1 ? head : GREEK.has(head) ? `\\${head}` : `\\mathrm{${head}}`;
  return rest.length ? `${h}_{${rest.join("_")}}` : h;
}

const TRIG_TEX: Record<string, string> = {
  sin: "\\sin", cos: "\\cos", tan: "\\tan", sinh: "\\sinh", cosh: "\\cosh", tanh: "\\tanh", asin: "\\arcsin", acos: "\\arccos", atan: "\\arctan",
}; // prettier-ignore
const FN_TEX: Record<string, string> = {
  ln: "\\ln", asinh: "\\operatorname{asinh}", acosh: "\\operatorname{acosh}", atanh: "\\operatorname{atanh}", sign: "\\operatorname{sign}",
  min: "\\min", max: "\\max", atan2: "\\operatorname{atan2}", gamma: "\\Gamma", polygamma: "\\operatorname{polygamma}",
  DiracDelta: "\\delta", Heaviside: "\\theta",
}; // prettier-ignore

const paren = (t: string) => `\\left(${t}\\right)`;

function negative(s: S): boolean {
  if (isNumS(s)) return s.v.n < 0n;
  return s.t === "mul" && isNumS(s.xs[0]) && s.xs[0].v.n < 0n;
}

/** How a polynomial reads, highest power first: the degree of a term in its variables. */
function degree(s: S): number {
  switch (s.t) {
    case "num":
      return -1;
    case "const":
      return 0;
    case "sym":
      return 1;
    case "mul":
      return s.xs.reduce((a, x) => a + Math.max(0, degree(x)), 0);
    case "pow":
      return isNumS(s.e) ? Math.max(0, degree(s.b)) * Number(s.e.v.n) / Number(s.e.v.d) : 1;
    default:
      return 0.5;
  }
}

function texNumber(v: Q): string {
  const a = babs(v.n);
  const body = v.d === 1n ? `${a}` : `\\frac{${a}}{${v.d}}`;
  return v.n < 0n ? `- ${body}` : body;
}

function texFactors(fs: S[]): string {
  let out = "";
  fs.forEach((f, i) => {
    let t = texAtom(f);
    if (f.t === "add") t = paren(t);
    if (i > 0) out += /^[\d.]/.test(t) || /^\\frac/.test(t) ? " \\cdot " : " ";
    out += t;
  });
  return out;
}

function texAtom(s: S): string {
  return tex(s);
}

function texMul(s: { t: "mul"; xs: S[] }): string {
  let c = Q.int(1);
  let fs = s.xs;
  if (isNumS(fs[0])) {
    c = fs[0].v;
    fs = fs.slice(1);
  }
  const sign = c.n < 0n;
  const nums: S[] = [];
  const dens: S[] = [];
  for (const f of fs) {
    if (f.t === "pow" && isNumS(f.e) && f.e.v.n < 0n) dens.push(pow(f.b, num(Q.of(-f.e.v.n, f.e.v.d))));
    else nums.push(f);
  }
  const cn = babs(c.n);
  const top = [...(cn !== 1n || !nums.length ? [num(cn)] : []), ...nums];
  const bottom = [...(c.d !== 1n ? [num(c.d)] : []), ...dens];
  const topTex = texFactors(top);
  const body = bottom.length ? `\\frac{${topTex}}{${texFactors(bottom)}}` : topTex;
  return sign ? `- ${body}` : body;
}

function texPow(s: { t: "pow"; b: S; e: S }): string {
  const { b, e } = s;
  if (isNumS(e)) {
    if (e.v.n === 1n && e.v.d === 2n) return `\\sqrt{${tex(b)}}`;
    if (e.v.n === 1n && e.v.d === 3n) return `\\sqrt[3]{${tex(b)}}`;
    if (e.v.n < 0n) return `\\frac{1}{${tex(pow(b, num(Q.of(-e.v.n, e.v.d))))}}`;
  }
  const exp = isNumS(e) ? (e.v.d === 1n ? `${e.v.n}` : `\\frac{${e.v.n}}{${e.v.d}}`) : tex(e);
  if (b.t === "fn" && TRIG_TEX[b.name] && isNumS(e) && e.v.d === 1n && e.v.n > 0n) return `${TRIG_TEX[b.name]}^{${exp}}${paren(tex(b.args[0]))}`;
  let base = tex(b);
  if (b.t === "add" || b.t === "mul" || b.t === "pow" || (isNumS(b) && (b.v.n < 0n || b.v.d !== 1n)) || (b.t === "fn" && b.name !== "abs" && b.name !== "floor" && b.name !== "ceil")) {
    base = paren(base);
  }
  return `${base}^{${exp}}`;
}

function texAdd(s: { t: "add"; xs: S[] }): string {
  const terms = [...s.xs].sort((a, b) => degree(b) - degree(a) || byKey(a, b));
  let out = "";
  terms.forEach((t, i) => {
    if (i === 0) out = tex(t);
    else if (negative(t)) out += ` - ${tex(neg(t))}`;
    else out += ` + ${tex(t)}`;
  });
  return out;
}

export function tex(s: S): string {
  switch (s.t) {
    case "num":
      return texNumber(s.v);
    case "const":
      return s.name === "pi" ? "\\pi" : s.name === "e" ? "e" : "\\infty";
    case "sym":
      return nameTex(s.name);
    case "add":
      return texAdd(s);
    case "mul":
      return texMul(s);
    case "pow":
      return texPow(s);
    case "fn": {
      const args = s.args.map(tex).join(", ");
      if (s.name === "exp") return `e^{${args}}`;
      if (s.name === "abs") return `\\left|${args}\\right|`;
      if (s.name === "floor") return `\\left\\lfloor ${args}\\right\\rfloor`;
      if (s.name === "ceil") return `\\left\\lceil ${args}\\right\\rceil`;
      if (s.name === "factorial") {
        const a = s.args[0];
        return a.t === "sym" || (isNumS(a) && a.v.d === 1n && a.v.n >= 0n) ? `${args}!` : `${paren(args)}!`;
      }
      return `${TRIG_TEX[s.name] ?? FN_TEX[s.name] ?? `\\operatorname{${s.name}}`}${paren(args)}`;
    }
  }
}

/** LaTeX for a formula, written so the calculator's math field reads it back. */
export function formulaLatex(s: S): string {
  const text = tex(s);
  if (text.length > MAX_FORMULA_CHARS) throw new SymbolicError("That formula is too long to show");
  return greekLatex(text);
}

// ---------------------------------------------------------------- exact integrals of polynomials

type Poly = Map<number, Q>;

function polyOf(s: S, x: string): Poly | null {
  if (isNumS(s)) return new Map([[0, s.v]]);
  if (s.t === "sym") return symName(s) === x ? new Map([[1, Q.int(1)]]) : null;
  if (s.t === "add") {
    const out: Poly = new Map();
    for (const t of s.xs) {
      const p = polyOf(t, x);
      if (!p) return null;
      for (const [k, v] of p) out.set(k, qadd(out.get(k) ?? Q.int(0), v));
    }
    return out;
  }
  if (s.t === "mul") {
    let out: Poly = new Map([[0, Q.int(1)]]);
    for (const f of s.xs) {
      const p = polyOf(f, x);
      if (!p) return null;
      out = polyMul(out, p);
      if (out.size && Math.max(...out.keys()) > MAX_POLY_DEGREE) return null;
    }
    return out;
  }
  if (s.t === "pow" && isNumS(s.e) && s.e.v.d === 1n && s.e.v.n >= 0n && s.e.v.n <= BigInt(MAX_POLY_DEGREE)) {
    const p = polyOf(s.b, x);
    if (!p) return null;
    let out: Poly = new Map([[0, Q.int(1)]]);
    for (let i = 0n; i < s.e.v.n; i++) {
      out = polyMul(out, p);
      if (out.size && Math.max(...out.keys()) > MAX_POLY_DEGREE) return null;
    }
    return out;
  }
  return null;
}

function polyMul(a: Poly, b: Poly): Poly {
  const out: Poly = new Map();
  for (const [i, u] of a) for (const [j, v] of b) out.set(i + j, qadd(out.get(i + j) ?? Q.int(0), qmul(u, v)));
  return out;
}

/** ∫ₐᵇ of a polynomial in x with rational coefficients, exactly; null for anything else. */
export function integratePolynomial(s: S, x: S, a: Q, b: Q): Num | null {
  const p = polyOf(s, symName(x));
  if (!p) return null;
  let total = Q.int(0);
  for (const [k, c] of p) {
    if (c.n === 0n) continue;
    const kk = BigInt(k + 1);
    const term = Q.of(c.n * (b.n ** kk * a.d ** kk - a.n ** kk * b.d ** kk), c.d * kk * (a.d * b.d) ** kk);
    total = qadd(total, term);
  }
  return total;
}

// ---------------------------------------------------------------- the calculator's trees → S

type Table = Record<string, { n: [number, number]; f: (...a: S[]) => S }>;

function functions(degrees: boolean): Table {
  const k = mul(PI, num(Q.of(1n, 180n)));
  const one = (f: (a: S) => S) => ({ n: [1, 1] as [number, number], f: (...a: S[]) => f(a[0]) });
  const table: Table = {
    sqrt: one((x) => pow(x, HALF)),
    cbrt: one((x) => pow(x, num(Q.of(1n, 3n)))),
    exp: one((x) => fn("exp", x)),
    ln: { n: [1, 2], f: (x, b) => (b ? div(fn("ln", x), fn("ln", b)) : fn("ln", x)) },
    log: { n: [1, 2], f: (x, b) => div(fn("ln", x), fn("ln", b ?? num(10))) },
    log10: one((x) => div(fn("ln", x), fn("ln", num(10)))),
    log2: one((x) => div(fn("ln", x), fn("ln", num(2)))),
    abs: one((x) => fn("abs", x)),
    sign: one((x) => fn("sign", x)),
    sinh: one((x) => fn("sinh", x)),
    cosh: one((x) => fn("cosh", x)),
    tanh: one((x) => fn("tanh", x)),
    asinh: one((x) => fn("asinh", x)),
    acosh: one((x) => fn("acosh", x)),
    atanh: one((x) => fn("atanh", x)),
    hypot: { n: [2, 2], f: (a, b) => pow(add(pow(a, num(2)), pow(b, num(2))), HALF) },
    deg: one((x) => div(mul(num(180), x), PI)),
    rad: one((x) => div(mul(x, PI), num(180))),
    floor: one((x) => fn("floor", x)),
    ceil: one((x) => fn("ceil", x)),
    min: { n: [1, 99], f: (...a) => fn("min", ...a) },
    max: { n: [1, 99], f: (...a) => fn("max", ...a) },
    factorial: one((x) => fn("factorial", x)),
  };
  for (const t of ["sin", "cos", "tan"]) table[t] = one((x) => fn(t, degrees ? mul(k, x) : x));
  for (const t of ["asin", "acos", "atan"]) table[t] = one((x) => (degrees ? div(fn(t, x), k) : fn(t, x)));
  table.atan2 = { n: [2, 2], f: (y, x) => (degrees ? div(fn("atan2", y, x), k) : fn("atan2", y, x)) };
  return table;
}

/** Turns a calculator expression into a symbolic one. `calc` supplies user functions, constants and,
 * when `values` is on, the values of variables (else every variable stays a symbol). */
export class Converter {
  readonly calc: Calculator;
  readonly values: boolean;
  readonly funcs: Table;
  stack: string[] = [];
  constructor(calc: Calculator, values = false) {
    this.calc = calc;
    this.values = values;
    this.funcs = functions(calc.degrees);
  }

  convert(node: Node, bound: Map<string, S> = new Map()): S {
    let expr: S;
    try {
      expr = this.node(node, bound);
    } catch (e) {
      if (e instanceof SymbolicError || e instanceof PyRecursion || e instanceof RangeError) throw e;
      if (e instanceof CalcError && e.constructor === CalcError) throw new SymbolicError(e.message);
      throw new SymbolicError("Couldn't work that out");
    }
    if (key(expr).length > 2 * MAX_FORMULA_CHARS) throw new SymbolicError("That formula is too long to work with");
    return expr;
  }

  node(node: Node, bound: Map<string, S>): S {
    switch (node.k) {
      case "num":
        return numS(node.v);
      case "bin": {
        if (node.op === "%" || node.op === "//") return this.numeric(node, bound);
        const a = this.node(node.l, bound);
        const b = this.node(node.r, bound);
        switch (node.op) {
          case "+":
            return add(a, b);
          case "-":
            return sub(a, b);
          case "*":
            return mul(a, b);
          case "/":
            if (isZero(b)) throw new SymbolicError("Division by zero");
            return div(a, b);
          case "**":
            return this.power(a, b);
        }
        break;
      }
      case "un":
        return node.neg ? neg(this.node(node.x, bound)) : this.node(node.x, bound);
      case "name":
        return this.name(node.id, bound);
      case "call": {
        if (node.kws.length) break;
        const f = node.f;
        if (f.k === "name" && f.id === "diff") return this.diff(node.args, bound);
        if (f.k === "call" && f.f.k === "name" && f.f.id === "diff" && !f.kws.length) {
          const [fnc, variables] = this.calc.derivativeTarget(f.args);
          return this.inline(this.calc.derived(fnc, variables), node.args.map((a) => this.node(a, bound)));
        }
        if (f.k === "name") return this.call(f.id, node.args, bound);
        break;
      }
      case "cmp":
        throw new SymbolicError("= only goes in solve(…)");
    }
    throw new SymbolicError("Couldn't read that expression");
  }

  power(base: S, exp: S): S {
    if (isNumS(base) && isNumS(exp) && exp.v.d === 1n && babs(exp.v.n) > 1n) {
      const absBase = babs(base.v.n);
      if (!(absBase === base.v.d && (absBase === 1n || absBase === 0n)) && base.v.n !== 0n) {
        const b = Math.max(bitLength(base.v.n), bitLength(base.v.d));
        if (BigInt(b) * babs(exp.v.n) > BigInt(MAX_POWER_BITS)) throw new SymbolicError("Result is too large");
      }
    }
    return pow(base, exp);
  }

  /** Something that only works on numbers (5 mod 3, gcd …), worked out by the calculator. */
  numeric(node: Node, bound: Map<string, S>): S {
    const names = new Set<string>();
    for (const n of walk(node)) if (n.k === "name") names.add(n.id);
    const scope: Scope = new Map();
    for (const nm of names) {
      const value = bound.has(nm) || this.values ? this.name(nm, bound) : null;
      if (value !== null && !freeSymbols(value).size) scope.set(nm, toNumber(value));
    }
    try {
      return numS(this.calc.valueOf(node, scope));
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (text.startsWith("Unknown name")) throw new SymbolicError(`${unparse(node).split("(")[0]} only works on numbers, not on a variable`);
      throw new SymbolicError(text);
    }
  }

  name(nm: string, bound: Map<string, S>): S {
    const calc = this.calc;
    const b = bound.get(nm);
    if (b) return b;
    if (nm === "ans") {
      if (calc.ans === null) throw new SymbolicError("No previous answer yet");
      return numS(calc.ans);
    }
    const v = calc.variables.get(nm);
    if (v !== undefined) return this.values ? numS(v) : sym(nm);
    if (nm === "pi") return PI;
    if (nm === "e") return E;
    if (nm === "tau") return mul(num(2), PI);
    if (nm === "inf") return INF;
    if (calc.isFunction(nm)) throw new SymbolicError(`'${label(nm)}' is a function — try ${label(nm)}(…)`);
    const chars = Array.from(nm);
    if (chars.length === 1 || nm.includes("_")) return sym(nm);
    for (const func of BY_LENGTH) {
      if (nm.startsWith(func) && nm.length > func.length && this.funcs[func]) return this.funcs[func].f(this.name(nm.slice(func.length), bound));
    }
    return mul(...chars.map((c) => this.name(c, bound))); // xy is x times y
  }

  call(nm: string, args: Node[], bound: Map<string, S>): S {
    const calc = this.calc;
    const node: Node = { k: "call", f: { k: "name", id: nm }, args, kws: [] };
    if ((nm === "sum" || nm === "prod") && args.length === 4 && args[1].k === "name") return this.series(nm, node, args, bound);
    if (nm === "integral" || nm === "sum" || nm === "prod" || nm === "solve") return this.numeric(node, bound);
    const values = args.map((a) => this.node(a, bound));
    if (calc.isFunction(nm)) return this.inline(calc.function(nm), values);
    const f = this.funcs[nm];
    if (f) {
      if (values.length < f.n[0] || values.length > f.n[1]) throw new SymbolicError("Wrong number of values for that function");
      return f.f(...values);
    }
    if (values.every((v) => !freeSymbols(v).size)) return this.numeric(node, bound);
    throw new SymbolicError(`${nm} only works on numbers, not on a variable`);
  }

  /** A sum or product over a variable, term by term (Σ n·x for n = 1…3 is 6x). */
  series(nm: string, node: Node, args: Node[], bound: Map<string, S>): S {
    const body = args[0];
    const variable = (args[1] as { id: string }).id;
    const lo = this.node(args[2], bound);
    const hi = this.node(args[3], bound);
    if (!(isNumS(lo) && lo.v.d === 1n && isNumS(hi) && hi.v.d === 1n)) return this.numeric(node, bound);
    if (hi.v.n - lo.v.n + 1n > BigInt(MAX_SERIES_TERMS)) {
      try {
        return this.numeric(node, bound);
      } catch (e) {
        if (e instanceof SymbolicError) throw new SymbolicError(`That ${nm} has too many terms to work with as a formula`);
        throw e;
      }
    }
    const terms: S[] = [];
    for (let n = lo.v.n; n <= hi.v.n; n++) terms.push(this.node(body, new Map([...bound, [variable, num(n)]])));
    return nm === "sum" ? add(...terms) : mul(...terms);
  }

  /** A user function applied to symbolic values: its body, with its parameters bound to them. */
  inline(f: Fn, values: S[]): S {
    if (values.length !== f.params.length) {
      const n = f.params.length;
      throw new SymbolicError(`${f.label} takes ${n} value${n !== 1 ? "s" : ""}`);
    }
    if (this.stack.includes(f.name)) throw new SymbolicError(`${f.name} can't call itself`);
    if (this.stack.length > 30) throw new SymbolicError("Functions call each other too deeply");
    if (f.sym) {
      let expr = subst(f.sym, new Map(f.symParams.map((p, i) => [symName(p), values[i]])));
      if (this.values) {
        const free = freeSymbols(f.sym);
        const map = new Map<string, S>();
        for (const [n, v] of this.calc.variables) if (free.has(symName(sym(n)))) map.set(symName(sym(n)), numS(v));
        if (map.size) expr = subst(expr, map);
      }
      return expr;
    }
    this.stack.push(f.name);
    try {
      return this.node(f.body as Node, new Map(f.params.map((p, i) => [p, values[i]])));
    } finally {
      this.stack.pop();
    }
  }

  /** diff(expr, x, …): with x's current value (or symbol) put back in after differentiating. */
  diff(args: Node[], bound: Map<string, S>): S {
    const [target, variables] = this.calc.diffArgs(args);
    if (typeof target === "string") {
      const f = this.calc.function(target);
      return this.inline(this.calc.derived(f, variables), f.params.map((p) => this.name(p, bound)));
    }
    const dummies = new Map<string, S>();
    for (const v of variables) if (!dummies.has(v)) dummies.set(v, dummy(v));
    const expr = this.node(target, new Map([...bound, ...dummies]));
    const result = differentiate(expr, variables.map((v) => dummies.get(v) as S));
    const back = new Map<string, S>();
    for (const [v, dm] of dummies) back.set(symName(dm), this.name(v, bound));
    return subst(result, back);
  }
}

export { PRIME };
void PyError;
