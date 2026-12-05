// The calculator's engine: a port of Margin's src/margin/calc/engine.py (Study Reader's calculator),
// kept in step with it by the fixtures in tests/calc_cases.json, which both are checked against
// (tests/test_calc_parity.py). Exact arithmetic on whole numbers, decimals and fractions, variables,
// user functions and their derivatives, integrals, sums, products and solve.
//
// Every function and method here mirrors the Python one of the same name; where the two languages
// differ, num.ts and pymath.ts supply Python's behaviour. The calculator never sees an answer.
import { AnalysisError, findRoots, integrate, rootNear } from "./analysis.ts";
import { formatValue } from "./format.ts";
import { NAME_START, greekLatex } from "./latex.ts";
import { BY_LENGTH, CALLABLE, PRIME, RESERVED, SPECIAL, label, stripPrimes } from "./names.ts";
import {
  ONE, PyError, PyOverflow, PyRecursion, PyType, PyValue, PyZeroDivision, Q, ZERO, add, bits, div, eq, exactQ, floatOf, floatPow, floordiv,
  isQ, limitDenominator, lt, mod, mul, neg, qabs, sub, type Num,
} from "./num.ts";
import { type Node, parsePython, SyntaxErr, dump, pyStrip, walk } from "./parse.ts";
import { CONSTANTS, CalcError, FUNCTIONS, INVERSE_TRIG, MAX_INT_BITS, TRIG, degrees, radians } from "./pymath.ts";
import { Converter, MAX_ORDER, type S, SymbolicError, differentiate, dummy, formulaLatex, fromSym, integratePolynomial, numS, plain, subst, sym, symName } from "./symbolic.ts";

export { CalcError, MAX_INT_BITS, formatValue };

export const STEPS = 1_000_000; // nodes evaluated at most for one calculation (sums, integrals and solve add up)
export const PREVIEW_STEPS = 100_000; // while typing
export const ANSWER_STEPS = PREVIEW_STEPS;
const MAX_TERMS = 1_000_000;
const MAX_DEPTH = 30; // functions calling functions
const EXACT_SERIES_BITS = 256; // a sum or product's fractions turn into floats past this
const MAX_EVAL_DEPTH = 450; // about where Python's recursion limit stops engine.py

export class UnknownName extends CalcError {
  readonly unknown: string;
  constructor(name: string) {
    super(`Unknown name '${name}'`);
    this.unknown = name;
  }
}

/** A function the user defined, f(x, y) = body, or a derivative of one (worked out symbolically:
 * `sym` is the derivative over `symParams`, `body` its calculator form, in radians). */
export class Fn {
  readonly name: string;
  readonly params: string[];
  readonly body: Node | null;
  readonly source: string;
  readonly sym: S | null;
  readonly symParams: S[];
  readonly radians: boolean;
  readonly error: string;
  constructor(name: string, params: string[], body: Node | null, source = "", symExpr: S | null = null, symParams: S[] = [], inRadians = false, error = "") {
    this.name = name;
    this.params = params;
    this.body = body;
    this.source = source;
    this.sym = symExpr;
    this.symParams = symParams;
    this.radians = inRadians;
    this.error = error;
  }
  get label(): string {
    return label(this.name);
  }
  get signature(): string {
    return `${this.label}(${this.params.join(", ")})`;
  }
}

/** A result with variables that hold no value: f'(x) with x unset is 3x² + 2. */
export class Formula {
  readonly latex: string;
  readonly text: string;
  constructor(latex: string, text: string) {
    this.latex = latex;
    this.text = text;
  }
}

/** solve(…) with more than one solution. */
export class Roots {
  readonly variable: string;
  readonly values: Num[];
  readonly more: boolean;
  constructor(variable: string, values: Num[], more = false) {
    this.variable = variable;
    this.values = values;
    this.more = more;
  }
}

export type Value = Num | Formula | Roots;
export const isNum = (v: unknown): v is Num => typeof v === "number" || isQ(v);

const W = "\\p{L}\\p{N}_";
const NAME = `[${NAME_START}][${W}]*`; // Greek letters too: λ = 0.5, f(θ) = sin(θ)
export const ASSIGNMENT = new RegExp(`^\\s*(${NAME})\\s*=(?!=)(.*)$`, "u");
export const DEFINITION = new RegExp(`^\\s*(${NAME})\\s*\\(\\s*(${NAME}(?:\\s*,\\s*${NAME})*)\\s*\\)\\s*=(?!=)(.*)$`, "u");
const PRIMES = new RegExp(`(?<=[${W}])('+)(?=\\s*\\()`, "gu");
const SOLVE = new RegExp(`(?<![${W}])solve\\s*\\(`, "u");

export function prepare(expr: string): string {
  expr = pyStrip(expr).replaceAll("^", "**").replaceAll("×", "*").replaceAll("÷", "/").replaceAll("−", "-");
  expr = expr.replace(PRIMES, (m) => PRIME.repeat(m.length)); // f'(x)
  if (SOLVE.test(expr)) expr = expr.replace(/(?<![=<>!])=(?!=)/g, "=="); // solve(x^2 = 2, x)
  return expr;
}

/** Python's message for an error the engine let through, as _friendly words it. */
function friendly(e: PyError): string {
  const text = e.message;
  if (text.includes("math domain error")) return "Outside the function's domain";
  if (text.includes("argument") || text.includes("expected")) return "Wrong number of values for that function";
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

function isDerivative(node: Node): boolean {
  if (node.k !== "call") return false;
  if (node.f.k === "call") return true;
  return node.f.k === "name" && (node.f.id === "diff" || node.f.id.endsWith(PRIME));
}

function pow(a: Num, b: Num): Num {
  if (isQ(a) && isQ(b) && b.isInt) {
    const absB = b.n < 0n ? -b.n : b.n;
    const absA = qabs(a);
    if (absB > 1n && !eq(absA, ZERO) && !eq(absA, ONE) && BigInt(bits(a)) * absB > BigInt(MAX_INT_BITS)) throw new CalcError("Result is too large");
    // Fraction(a) ** b, exact, negative powers included
    if (b.n >= 0n) return Q.of(a.n ** b.n, a.d ** b.n);
    if (a.n === 0n) throw new PyZeroDivision(`Fraction(${a.d ** absB}, 0)`);
    return Q.of(a.d ** absB, a.n ** absB);
  }
  const value = floatPow(floatOf(a), floatOf(b));
  if (value === "complex") throw new CalcError("Result is not a real number");
  return value;
}

const BINARY: Record<string, (a: Num, b: Num) => Num> = { "+": add, "-": sub, "*": mul, "/": div, "//": floordiv, "%": mod, "**": pow };

export type Scope = Map<string, Num>;

export class Calculator {
  degrees: boolean;
  variables = new Map<string, Num>();
  functions = new Map<string, Fn>();
  ans: Num | null = null;
  private derivedCache = new Map<string, Fn>();
  private inlineCache = new Map<string, Node>();
  private fnIds = new WeakMap<Fn, number>();
  private nextFnId = 1;

  constructor(degrees = false) {
    this.degrees = degrees;
  }

  // -- state -------------------------------------------------------------------------------
  private changed(): void {
    this.derivedCache.clear();
    this.inlineCache.clear();
  }

  reset(): void {
    this.variables.clear();
    this.functions.clear();
    this.ans = null;
    this.changed();
  }

  store(name: string, value: Num): void {
    if (!this.variables.has(name) || this.functions.has(name)) this.changed(); // a new name changes how xy splits into x·y
    this.functions.delete(name);
    this.variables.set(name, value);
  }

  functionNames(): Set<string> {
    return new Set(this.functions.keys());
  }

  isFunction(name: string): boolean {
    return this.functions.has(stripPrimes(name));
  }

  /** A defined function, or with primes (fʹʹ) its derivative of that order. */
  function(name: string): Fn {
    const base = stripPrimes(name);
    const fn = this.functions.get(base);
    if (!fn) throw new CalcError(`Unknown function '${label(name)}'`);
    const order = name.length - base.length;
    if (!order) return fn;
    if (fn.params.length !== 1) throw new CalcError(`${base} has ${fn.params.length} variables: use ∂${base}/∂${fn.params[0]} for a derivative`);
    return this.derived(fn, Array(order).fill(fn.params[0]));
  }

  define(name: string, params: string[], body: string): Fn {
    const fn = this.makeFunction(name, params, body);
    this.variables.delete(name);
    this.functions.set(name, fn);
    this.changed();
    return fn;
  }

  /** A checked definition, not yet stored (the preview shows its derivative). */
  makeFunction(name: string, params: string[], body: string): Fn {
    if (RESERVED.has(name) || name.includes(PRIME)) throw new CalcError(`'${name}' is a built-in name`);
    for (const p of params) {
      if (RESERVED.has(p) || p.includes(PRIME)) throw new CalcError(`'${p}' is a built-in name, not a variable`);
      if (p === name) throw new CalcError(`'${p}' can't be both the function and its variable`);
    }
    if (new Set(params).size !== params.length) throw new CalcError("Each variable can appear only once");
    const tree = this.parse(body);
    for (const n of walk(tree)) if (n.k === "cmp") throw new CalcError("A function's formula can't hold another =");
    return new Fn(name, params, tree, pyStrip(body));
  }

  // -- evaluation ----------------------------------------------------------------------------
  /** [assigned or defined name or null, value]: a number, a Fn (a definition), a Formula or Roots. Throws CalcError. */
  evaluate(text: string): [string | null, Value | Fn] {
    const d = DEFINITION.exec(text);
    if (d) {
      const params = d[2].split(",").map((p) => p.trim());
      return [d[1], this.define(d[1], params, d[3])];
    }
    let name: string | null = null;
    let expr = text;
    const a = ASSIGNMENT.exec(text);
    if (a) {
      name = a[1];
      expr = a[2];
      if (RESERVED.has(name) || name.includes(PRIME)) throw new CalcError(`'${name}' is a built-in name`);
    }
    const value = this.compute(expr, STEPS, true);
    if (name) {
      if (!isNum(value)) throw new CalcError("Only a number can be stored in a variable");
      this.store(name, value);
    }
    if (isNum(value)) this.ans = value;
    return [name, value];
  }

  /** Value of an expression, without updating `ans` or variables. Only a number unless `rich`,
   * which also allows a Formula (variables without values, around a derivative or a defined function) or Roots. */
  compute(expr: string, steps?: number, rich?: false): Num;
  compute(expr: string, steps: number, rich: true): Value;
  compute(expr: string, steps = STEPS, rich = false): Value {
    const tree = this.parse(expr);
    let value: Value;
    try {
      value = new Evaluation(this, steps, tree).eval(tree, new Map());
    } catch (e) {
      if (e instanceof UnknownName) {
        if (rich && this.symbolic(tree)) {
          try {
            return this.formula(tree);
          } catch (s) {
            if (!(s instanceof SymbolicError)) throw s;
            for (const n of walk(tree)) if (isDerivative(n)) throw new CalcError(s.message);
          }
        }
        throw e;
      }
      throw toCalcError(e);
    }
    if (value instanceof Roots && !rich) throw new CalcError(`There are several solutions: give a guess, as in solve(…, ${value.variable}, 1)`);
    if (typeof value === "number" && Number.isNaN(value)) throw new CalcError("Result is not a number");
    if (isQ(value) && bits(value) > MAX_INT_BITS) throw new CalcError("Result is too large");
    return value;
  }

  parse(expr: string): Node {
    expr = prepare(expr);
    if (!pyStrip(expr)) throw new CalcError("Nothing to calculate");
    try {
      return parsePython(expr);
    } catch (e) {
      if (e instanceof SyntaxErr) throw new CalcError("Couldn't read that expression");
      throw e;
    }
  }

  /** A number for a parsed expression, with `scope`'s names bound (the symbolic side uses it). */
  valueOf(node: Node, scope: Scope, steps = STEPS): Num {
    const value = new Evaluation(this, steps, node).eval(node, scope);
    if (!isNum(value)) throw new CalcError("Not a single number");
    return value;
  }

  /** fn applied to numbers (for plots). */
  call(fn: Fn, args: Num[], steps = PREVIEW_STEPS): Num {
    const value = new Evaluation(this, steps, null).apply(fn, args);
    if (!isNum(value)) throw new CalcError("Not a single number");
    return value;
  }

  /** Whether a derivative or a defined function is in it, so a formula is the answer when a variable has no value. */
  symbolic(node: Node): boolean {
    for (const n of walk(node)) {
      if (isDerivative(n) || (n.k === "call" && n.f.k === "name" && this.isFunction(n.f.id))) return true;
    }
    return false;
  }

  formula(node: Node): Formula {
    const expr = new Converter(this, true).convert(node);
    let text: string;
    try {
      text = plain(expr);
    } catch {
      text = formulaLatex(expr);
    }
    return new Formula(formulaLatex(expr), text);
  }

  // -- derivatives -----------------------------------------------------------------------------
  /** diff's target (a function's name, or an expression's tree) and variables, in order: diff(f, x, 2) is ["f", [x, x]]. */
  diffArgs(args: Node[]): [string | Node, string[]] {
    if (args.length < 2) throw new CalcError("diff needs a formula and a variable, as in diff(x^2, x)");
    let target: string | Node = args[0];
    if (target.k === "name" && this.isFunction(target.id)) target = target.id;
    const variables: string[] = [];
    for (const a of args.slice(1)) {
      if (a.k === "name" && !RESERVED.has(a.id) && !a.id.includes(PRIME)) variables.push(a.id);
      else if (a.k === "num" && isIntLiteral(a.src) && isQ(a.v) && variables.length && a.v.n >= 1n && a.v.n <= BigInt(MAX_ORDER)) {
        for (let i = 1n; i < a.v.n; i++) variables.push(variables[variables.length - 1]);
      } else throw new CalcError("diff's variables must be names, as in diff(x^2, x)");
    }
    if (variables.length > MAX_ORDER) throw new CalcError(`Derivatives go up to order ${MAX_ORDER}`);
    return [target, variables];
  }

  derivativeTarget(args: Node[]): [Fn, string[]] {
    const [target, variables] = this.diffArgs(args);
    if (typeof target !== "string") throw new CalcError("Only a function's derivative takes values, as in diff(f, x)(2)");
    return [this.function(target), variables];
  }

  private fnId(fn: Fn): number {
    let id = this.fnIds.get(fn);
    if (id === undefined) {
      id = this.nextFnId++;
      this.fnIds.set(fn, id);
    }
    return id;
  }

  /** The derivative of fn over its variables, in order, as a function of the same variables. */
  derived(fn: Fn, variables: string[]): Fn {
    const key = `${this.fnId(fn)}|${variables.join(",")}|${this.degrees}`;
    const cached = this.derivedCache.get(key);
    if (cached) return cached;
    if (this.derivedCache.size > 512) this.derivedCache.clear();
    for (const v of variables) if (!fn.params.includes(v)) throw new CalcError(`${fn.signature} has no variable ${v}`);
    const dummies = fn.params.map((p) => dummy(p));
    let expr: S;
    try {
      const base = new Converter(this).inline(fn, dummies);
      expr = differentiate(base, variables.map((v) => dummies[fn.params.indexOf(v)]));
    } catch (e) {
      if (e instanceof SymbolicError) throw new CalcError(e.message);
      if (e instanceof CalcError) throw e;
      throw new CalcError(`Couldn't work out the derivative of ${fn.label}`);
    }
    let name: string;
    if (fn.params.length === 1) name = fn.name + PRIME.repeat(variables.length);
    else name = variables.length === 1 ? `∂${fn.name}/∂${variables.join("")}` : `∂^${variables.length}${fn.name}/∂${variables.join("")}`;
    let body: Node | null = null;
    let error = "";
    try {
      body = fromSym(subst(expr, new Map(dummies.map((d, i) => [symName(d), sym(fn.params[i])]))));
    } catch (e) {
      if (!(e instanceof SymbolicError)) throw e;
      error = e.message;
    }
    const derived = new Fn(name, fn.params, body, "", expr, dummies, true, error);
    this.derivedCache.set(key, derived);
    return derived;
  }

  /** f'(x) = … for a function of one variable, or null when it has no derivative to show. */
  derivativeLatex(fn: Fn): string | null {
    if (fn.params.length !== 1) return null;
    try {
      const d = this.derived(fn, [...fn.params]);
      const expr = subst(d.sym as S, new Map(d.symParams.map((dm, i) => [symName(dm), sym(d.params[i])])));
      return `${nameLatex(d.name)}\\left(${nameLatex(fn.params[0])}\\right)=${formulaLatex(expr)}`;
    } catch (e) {
      if (e instanceof CalcError || e instanceof SymbolicError) return null;
      throw e;
    }
  }

  /** diff(expr, x, …) as an expression tree to evaluate where it stands (in radians). */
  inlineDerivative(node: Node, scopeNames: Iterable<string>): Node {
    const names = [...new Set(scopeNames)].sort();
    const key = `${dump(node)}|${names.join(",")}|${this.degrees}`;
    let out = this.inlineCache.get(key);
    if (!out) {
      if (this.inlineCache.size > 256) this.inlineCache.clear();
      try {
        const expr = new Converter(this).convert(node, new Map(names.map((n) => [n, sym(n)])));
        out = fromSym(expr);
      } catch (e) {
        if (e instanceof SymbolicError) throw new CalcError(e.message);
        throw e;
      }
      this.inlineCache.set(key, out);
    }
    return out;
  }

  /** ∫ of a polynomial with exact limits, exactly; null otherwise. */
  exactIntegral(body: Node, variable: string, a: Num, b: Num, scope: Scope): Num | null {
    if (!isQ(a) || !isQ(b)) return null;
    try {
      const x = dummy(variable);
      const bound = new Map<string, S>();
      for (const [n, v] of scope) bound.set(n, numS(v));
      bound.set(variable, x);
      const expr = new Converter(this, true).convert(body, bound);
      return integratePolynomial(expr, x, a, b);
    } catch (e) {
      if (e instanceof SymbolicError || e instanceof CalcError || e instanceof PyError) return null;
      throw e;
    }
  }
}

/** A Python int literal (ast.Constant with an int), not a float such as 2.0. */
function isIntLiteral(src: string): boolean {
  return /^0[xXoObB]/.test(src) || !/[.eEjJ]/.test(src);
}

/** What compute turns an error into, as engine.py's except clauses do. */
function toCalcError(e: unknown): unknown {
  if (e instanceof CalcError) return e;
  if (e instanceof SymbolicError || e instanceof AnalysisError) return new CalcError(e.message);
  if (e instanceof PyZeroDivision) return new CalcError("Division by zero");
  if (e instanceof PyOverflow) return new CalcError("Result is too large");
  if (e instanceof PyRecursion || e instanceof RangeError) return new CalcError("That expression is too long");
  if (e instanceof PyValue || e instanceof PyType) return new CalcError(friendly(e));
  return e;
}

/** One calculation: a budget of steps, the angle unit (derivatives run in radians) and the functions being called, so one that calls itself is caught. */
class Evaluation {
  readonly calc: Calculator;
  steps: number;
  readonly top: Node | null;
  degrees: boolean;
  stack: string[] = [];
  depth = 0;
  constructor(calc: Calculator, steps: number, top: Node | null) {
    this.calc = calc;
    this.steps = steps;
    this.top = top;
    this.degrees = calc.degrees;
  }

  eval(node: Node, scope: Scope): Value {
    this.steps -= 1;
    if (this.steps < 0) throw new CalcError("That takes too long to work out");
    if (++this.depth > MAX_EVAL_DEPTH) {
      this.depth--;
      throw new PyRecursion();
    }
    let value: Value;
    try {
      value = this.node(node, scope);
    } finally {
      this.depth--;
    }
    if (value instanceof Roots && node !== this.top) throw new CalcError(`solve found several solutions: give a guess, as in solve(…, ${value.variable}, 1)`);
    return value;
  }

  /** A child's value where a number is needed (Roots can only stand at the top, and Formula never comes from eval). */
  num(node: Node, scope: Scope): Num {
    return this.eval(node, scope) as Num;
  }

  node(node: Node, scope: Scope): Value {
    switch (node.k) {
      case "num":
        return node.v;
      case "bin":
        return BINARY[node.op](this.num(node.l, scope), this.num(node.r, scope));
      case "un": {
        const v = this.num(node.x, scope);
        return node.neg ? neg(v) : v;
      }
      case "name":
        return this.lookup(node.id, scope);
      case "call": {
        if (node.kws.length) break;
        const f = node.f;
        if (f.k === "name" && SPECIAL.has(f.id) && !scope.has(f.id)) return this.special(f.id, node, node.args, scope);
        if (f.k === "call" && f.f.k === "name" && f.f.id === "diff" && !f.kws.length) {
          const [fn, variables] = this.calc.derivativeTarget(f.args);
          const derived = this.calc.derived(fn, variables);
          return this.apply(derived, node.args.map((a) => this.num(a, scope)));
        }
        if (f.k === "name") {
          const values = node.args.map((a) => this.num(a, scope));
          if (this.calc.isFunction(f.id) && !scope.has(f.id)) return this.apply(this.calc.function(f.id), values);
          return this.builtin(f.id, values);
        }
        break;
      }
    }
    throw new CalcError("Couldn't read that expression");
  }

  lookup(name: string, scope: Scope): Num {
    const calc = this.calc;
    const bound = scope.get(name);
    if (bound !== undefined) return bound;
    if (name === "ans") {
      if (calc.ans === null) throw new CalcError("No previous answer yet");
      return calc.ans;
    }
    const v = calc.variables.get(name);
    if (v !== undefined) return v;
    if (Object.hasOwn(CONSTANTS, name)) return CONSTANTS[name];
    if (calc.isFunction(name)) {
      const l = label(name);
      throw new CalcError(`'${l}' is a function — try ${l}(…)`);
    }
    if (CALLABLE.has(name) || SPECIAL.has(name)) throw new CalcError(`'${name}' is a function — try ${name}(…)`);
    const chars = Array.from(name);
    if (chars.length > 1 && !name.includes(PRIME)) {
      // sinx is sin(x): a function name, then what it is applied to, the longest name first.
      for (const func of BY_LENGTH) {
        if (name.startsWith(func) && name.length > func.length) {
          let arg: Num;
          try {
            arg = this.lookup(name.slice(func.length), scope);
          } catch (e) {
            if (e instanceof CalcError) break;
            throw e;
          }
          return this.builtin(func, [arg]);
        }
      }
      const known = (c: string) => scope.has(c) || calc.variables.has(c) || Object.hasOwn(CONSTANTS, c);
      if (chars.every(known)) {
        const func = BY_LENGTH.find((f) => name.includes(f));
        if (func) throw new CalcError(`'${name}' holds the function ${func} without a value — try ${func}(…), or * between letters to multiply`);
        let product: Num = ONE;
        for (const c of chars) product = mul(product, this.lookup(c, scope));
        return product; // xy is x times y, as written in math
      }
    }
    throw new UnknownName(name);
  }

  builtin(name: string, args: Num[]): Num {
    if (!args.length && CALLABLE.has(name)) throw new CalcError(`'${name}' needs a value — try ${name}(…)`);
    if (Object.hasOwn(TRIG, name)) {
      if (args.length !== 1) throw new CalcError(`${name} takes one value`);
      const x = this.degrees ? radians(args[0]) : args[0];
      const value = TRIG[name]([x]) as number;
      return Math.abs(value) < 1e-15 ? 0.0 : value; // sin(pi) is 1.2e-16, not a meaningful answer
    }
    if (Object.hasOwn(INVERSE_TRIG, name)) {
      const value = INVERSE_TRIG[name](args);
      return this.degrees ? degrees(value) : value;
    }
    if (Object.hasOwn(FUNCTIONS, name)) return FUNCTIONS[name](args);
    throw new CalcError(`Unknown function '${label(name)}'`);
  }

  apply(fn: Fn, args: Num[]): Value {
    if (args.length !== fn.params.length) {
      const n = fn.params.length;
      throw new CalcError(`${fn.signature} takes ${n} value${n !== 1 ? "s" : ""}`);
    }
    if (fn.body === null) throw new CalcError(fn.error || `Can't work out ${fn.label}`);
    if (this.stack.includes(fn.name)) throw new CalcError(`${fn.label} can't call itself`);
    if (this.stack.length >= MAX_DEPTH) throw new CalcError("Functions call each other too deeply");
    this.stack.push(fn.name);
    const saved = this.degrees;
    if (fn.radians) this.degrees = false;
    try {
      return this.eval(fn.body, new Map(fn.params.map((p, i) => [p, args[i]])));
    } finally {
      this.stack.pop();
      this.degrees = saved;
    }
  }

  inRadians(node: Node, scope: Scope): Value {
    const saved = this.degrees;
    this.degrees = false;
    try {
      return this.eval(node, scope);
    } finally {
      this.degrees = saved;
    }
  }

  // -- diff, integral, sum, prod, solve ------------------------------------------------------
  special(name: string, node: Node, args: Node[], scope: Scope): Value {
    if (name === "diff") {
      const [target, variables] = this.calc.diffArgs(args);
      if (typeof target === "string") {
        const derived = this.calc.derived(this.calc.function(target), variables);
        if (derived.body === null) throw new CalcError(derived.error);
        return this.inRadians(derived.body, scope);
      }
      return this.inRadians(this.calc.inlineDerivative(node, scope.keys()), scope);
    }
    if (name === "solve") return this.solve(args, scope);
    const v = args[1];
    if (args.length !== 4 || v.k !== "name") {
      const example = name === "integral" ? "integral(x^2, x, 0, 1)" : `${name}(n^2, n, 1, 10)`;
      throw new CalcError(`${name} takes a formula, a variable and two limits, as in ${example}`);
    }
    const body = args[0];
    const variable = v.id;
    if (RESERVED.has(variable)) throw new CalcError(`'${variable}' is a built-in name, not a variable`);
    const a = this.num(args[2], scope);
    const b = this.num(args[3], scope);
    if (name === "integral") return this.integral(body, variable, a, b, scope);
    return this.series(name, body, variable, a, b, scope);
  }

  floatFunction(body: Node, variable: string, scope: Scope, quiet: boolean): (t: number) => number | null {
    return (t: number) => {
      let value: Value;
      try {
        value = this.eval(body, new Map([...scope, [variable, t]]));
      } catch (e) {
        if (e instanceof UnknownName) throw e;
        if (e instanceof CalcError) {
          if (quiet && e.message !== "That takes too long to work out") return null; // undefined here
          throw e;
        }
        if (quiet && (e instanceof PyZeroDivision || e instanceof PyOverflow || e instanceof PyValue || e instanceof PyType)) return null;
        throw e;
      }
      if (!isNum(value)) throw new CalcError("Not a single number");
      return floatOf(value);
    };
  }

  integral(body: Node, variable: string, a: Num, b: Num, scope: Scope): Num {
    const exact = this.calc.exactIntegral(body, variable, a, b, scope);
    if (exact !== null) return exact;
    const f = this.floatFunction(body, variable, scope, false) as (t: number) => number;
    try {
      return integrate(f, floatOf(a), floatOf(b));
    } catch (e) {
      if (e instanceof PyZeroDivision || ((e instanceof PyValue || e instanceof PyOverflow) && e.message.includes("domain"))) {
        throw new CalcError("The formula is undefined somewhere between the limits");
      }
      throw e;
    }
  }

  series(name: string, body: Node, variable: string, a: Num, b: Num, scope: Scope): Num {
    if (typeof b === "number" && !Number.isFinite(b) && !Number.isNaN(b)) {
      throw new CalcError(`${name === "sum" ? "A sum" : "A product"} needs a finite upper limit`);
    }
    if (!isQ(a) || !a.isInt || !isQ(b) || !b.isInt) throw new CalcError("The limits must be whole numbers");
    if (b.n - a.n + 1n > BigInt(MAX_TERMS)) throw new CalcError("That is too many terms");
    let total: Num = name === "sum" ? ZERO : ONE;
    for (let n = a.n; n <= b.n; n++) {
      const term = this.num(body, new Map([...scope, [variable, Q.of(n)]]));
      total = name === "sum" ? add(total, term) : mul(total, term);
      if (isQ(total) && !total.isInt && total.d.toString(2).length > EXACT_SERIES_BITS) total = floatOf(total); // 1/n² summed exactly grows a thousand-digit denominator
      if (isQ(total) && bits(total) > MAX_INT_BITS) throw new CalcError("Result is too large");
    }
    return total;
  }

  solve(args: Node[], scope: Scope): Value {
    const v = args[1];
    if (![2, 3, 4].includes(args.length) || v.k !== "name") {
      throw new CalcError("solve takes an equation and its variable, as in solve(x^2 = 2, x); add a guess, or two limits to search between");
    }
    let eqn = args[0];
    const variable = v.id;
    if (RESERVED.has(variable)) throw new CalcError(`'${variable}' is a built-in name, not a variable`);
    if (eqn.k === "cmp") {
      if (eqn.ops.length !== 1 || eqn.ops[0] !== "==") throw new CalcError("solve takes one equation, as in solve(x^2 = 2, x)");
      eqn = { k: "bin", op: "-", l: eqn.l, r: eqn.rs[0] };
    }
    const limits = args.slice(2).map((a) => this.num(a, scope));
    const g = this.floatFunction(eqn, variable, scope, true);
    if (limits.length === 1) {
      const root = rootNear(g, floatOf(limits[0]));
      if (root === null) throw new CalcError(`No solution found near ${formatValue(limits[0])}`);
      return this.snap(eqn, variable, root, scope);
    }
    let lo: number | null = null;
    let hi: number | null = null;
    if (limits.length) {
      const [p, q] = limits;
      lo = floatOf(lt(q, p) ? q : p);
      hi = floatOf(lt(p, q) ? q : p);
    }
    const [roots, more] = findRoots(g, lo, hi);
    if (!roots.length) {
      const where = limits.length ? `between ${formatValue(limits[0])} and ${formatValue(limits[1])}` : "between −10⁶ and 10⁶";
      throw new CalcError(`No solution found ${where}`);
    }
    const values = roots.map((r) => this.snap(eqn, variable, r, scope));
    return values.length === 1 && !more ? values[0] : new Roots(variable, values, more);
  }

  /** A root that is exactly a simple fraction, as that fraction (2.0000000001 → 2). */
  snap(eqn: Node, variable: string, root: number, scope: Scope): Num {
    const r = exactQ(root);
    for (const limit of [1n, 1000n]) {
      const c = limitDenominator(r, limit);
      const diff = qabs(sub(c, r) as Q);
      const scale = lt(ONE, qabs(c)) ? qabs(c) : ONE;
      if (!lt(mul(Q.of(1n, 10n ** 9n), scale), diff)) {
        try {
          const value = this.eval(eqn, new Map([...scope, [variable, c]]));
          if (isNum(value) && eq(value, ZERO)) return c;
        } catch (e) {
          if (!(e instanceof CalcError || e instanceof PyError)) throw e;
        }
      }
    }
    return root === 0 ? 0.0 : root;
  }
}

/** An answer as typed, read with the calculator's language (util.parse_number and lib/grading.ts):
 * a fresh calculator, so no `ans`, variables or functions, and none of the forms that do the work a
 * question may ask for (derivatives, integrals, sums, products, solve). Throws CalcError. */
export function answerValue(expr: string): Num {
  const calc = new Calculator();
  const tree = calc.parse(expr);
  for (const n of walk(tree)) {
    if (n.k === "call" && n.f.k === "name" && SPECIAL.has(n.f.id)) throw new CalcError(`An answer can't use ${n.f.id}(…): work it out first`);
  }
  return calc.compute(expr, ANSWER_STEPS);
}

export const HELP = [
  "Type / for a fraction, ^ for a power, sqrt, cbrt or nthroot for a root,",
  "  abs, floor and ceil for brackets; → steps out of them. 2x means 2 × x",
  "Operators: + − * / % (mod) and ! (factorial)",
  "Constants: pi, e, tau, inf · ans = the last result",
  "Variables: x = 2.5, then use x; Greek letters too (type lambda for λ, sigma_1 for σ₁)",
  "Functions: sqrt cbrt exp ln log (base 10; log(x, base) for another) log2 abs floor ceil round trunc",
  "  sin cos tan asin acos atan atan2 sinh cosh tanh asinh acosh atanh",
  "  factorial gcd lcm comb perm hypot min max sign deg rad",
  "Your own functions: f(x) = x^3 + 2x (or g(x, y) = …), then f(2), f'(2), f''(x); a plot comes with each",
  "  (drag to pan, Ctrl+scroll to zoom, double-click to reset). With x unset, f'(x) is shown as a formula",
  "Derivatives: type ddx for d/dx (d/dx (x^2 sin x)), or partial for ∂ (∂g/∂x, ∂²g/∂x∂y)",
  "int for ∫ with limits, ending in dx · sum and prod for Σ and Π (n=1 below, 10 above)",
  "solve(x^2 = 2, x) for every solution, solve(…, x, 1) for the one near 1, solve(…, x, 0, 5) between 0 and 5",
  "Whole numbers and decimals stay exact: click a result's ½ button to see it as a fraction",
].join("\n");

/** What a history row holds, by its stored value: a number, a definition, a formula or solve's roots. */
export const FUNCTION_VALUE = "function";
export const FORMULA_VALUE = "formula";
export type ValueKind = "function" | "formula" | "roots" | "number";

export function valueKind(value: string): ValueKind {
  if (value === FUNCTION_VALUE) return "function";
  if (value === FORMULA_VALUE) return "formula";
  if (value.startsWith("{")) return "roots";
  return "number";
}

/** f_1 → f_{1}, fʹ → f^{\prime}, λ → \lambda. */
export function nameLatex(name: string): string {
  let base = stripPrimes(name);
  const primes = name.length - base.length;
  if (base.includes("_")) {
    const i = base.indexOf("_");
    base = `${base.slice(0, i)}_{${base.slice(i + 1)}}`;
  }
  return greekLatex(base) + (primes ? `^{${"\\prime".repeat(primes)}}` : "");
}

export function signatureLatex(fn: Fn): string {
  return `${nameLatex(fn.name)}\\left(${fn.params.map(nameLatex).join(",")}\\right)`;
}

export function rootsText(roots: Roots): string {
  const exact = roots.values.every((v) => isQ(v));
  const text = `${roots.variable} ${exact ? "=" : "≈"} ` + roots.values.map(formatValue).join(", ");
  return text + (roots.more ? ", …" : "");
}
