// The calculator's engine: what a learner types, read and worked out in the page.
//
// It exists so that arithmetic, routine algebra and routine calculus are not what an item
// tests. It never sees an item's answer: it works only on what is typed into it.
//
// mathjs does the parsing, the arithmetic and the symbolic derivatives. Everything else is
// here, because mathjs's own evaluator is too permissive for this job (an unset `m` is a
// metre, `i` is the imaginary unit, `import` and `evaluate` are functions):
//
//   - only a fixed list of node types, functions and constants is accepted (`ALLOWED`);
//   - what is typed is first made canonical (`canonical`): `ln` is the natural logarithm and
//     `log` the base-10 one, as on a calculator's keys and as an answer box reads them
//     (lib/grading.ts); in degrees, sin(u) becomes sin(u·π/180) and asin(u) becomes
//     asin(u)·180/π, so that everything after this step is in radians and a derivative taken
//     in degrees is right;
//   - user functions, primes (f'(x)) and diff(expr, x) are resolved on the tree (`resolve`):
//     a call is replaced by the function's body, a derivative by mathjs's derivative of it.
//     What is left holds only numbers, variables and plain functions, plus the numeric forms
//     integral / sum / prod / solve, which are evaluated here;
//   - an expression whose variables have no value is shown as a formula when it came from a
//     derivative or a function, and is an error otherwise.
//
// `level` "arithmetic" leaves out derivatives, integrals and equation solving: an item whose
// point is to carry one of those out says so (ItemView.calculator).
import { all, create, type MathNode } from "mathjs";

const math = create(all, { predictable: true });
const nodes = math as unknown as {
  ConstantNode: new (v: number) => MathNode;
  SymbolNode: new (name: string) => MathNode;
  OperatorNode: new (op: string, fn: string, args: MathNode[], implicit?: boolean) => MathNode;
  FunctionNode: new (fn: string | MathNode, args: MathNode[]) => MathNode;
  ParenthesisNode: new (content: MathNode) => MathNode;
};

export type Level = "arithmetic" | "full";

export class CalcError extends Error {}
/** A name with no value: the expression may still be a formula. */
class Unset extends CalcError {
  name_: string;
  constructor(name: string) {
    super(`${display(name)} has no value yet. Set it first, for example ${display(name)} = 2.`);
    this.name_ = name;
  }
}

export interface UserFunction {
  name: string;
  params: string[];
  body: string; // as typed (after `prepare`), read again each time it is used
}

export type Result =
  | { kind: "value"; value: number; text: string; fraction: string | null }
  | { kind: "assign"; name: string; value: number; text: string; fraction: string | null }
  | { kind: "define"; name: string; signature: string; derivativeTex: string | null }
  | { kind: "formula"; tex: string }
  | { kind: "roots"; variable: string; roots: { value: number; text: string }[]; more: boolean }
  | { kind: "truth"; value: boolean };

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI, inf: Infinity };
// name as typed -> mathjs function, and the number of arguments it takes
const PLAIN: Record<string, [string, number, number]> = {
  sqrt: ["sqrt", 1, 1], cbrt: ["cbrt", 1, 1], exp: ["exp", 1, 1], log2: ["log2", 1, 1], log10: ["log10", 1, 1],
  abs: ["abs", 1, 1], floor: ["floor", 1, 1], ceil: ["ceil", 1, 1], round: ["round", 1, 2], sign: ["sign", 1, 1],
  sinh: ["sinh", 1, 1], cosh: ["cosh", 1, 1], tanh: ["tanh", 1, 1], asinh: ["asinh", 1, 1], acosh: ["acosh", 1, 1], atanh: ["atanh", 1, 1],
  factorial: ["factorial", 1, 1], comb: ["combinations", 2, 2], perm: ["permutations", 2, 2], gcd: ["gcd", 2, 9], lcm: ["lcm", 2, 9],
  min: ["min", 1, 99], max: ["max", 1, 99], mod: ["mod", 2, 2], hypot: ["hypot", 1, 9], root: ["nthRoot", 2, 2],
}; // prettier-ignore
const TRIG = new Set(["sin", "cos", "tan", "sec", "csc", "cot"]);
const INVERSE_TRIG = new Set(["asin", "acos", "atan", "atan2"]);
const NUMERIC_FORMS = new Set(["integral", "sum", "prod", "solve", "solve_eq"]);
const SYMBOLIC_FORMS = new Set(["diff"]);
const DERIVED = /^d(\d+)_(.+)$/; // f''(x) is read as d2_f(x)

const MAX_DEPTH = 30; // functions calling functions
const MAX_ORDER = 6;
const MAX_TERMS = 1_000_000;
const MAX_ROOTS = 12;

export const reserved = (name: string): boolean =>
  name in CONSTANTS || name in PLAIN || TRIG.has(name) || INVERSE_TRIG.has(name) || NUMERIC_FORMS.has(name) || SYMBOLIC_FORMS.has(name) || name === "ln" || name === "log" || name === "ans" || DERIVED.test(name);

/** f'(x) for d1_f, otherwise the name. */
function display(name: string): string {
  const m = DERIVED.exec(name);
  return m ? m[2] + "'".repeat(Number(m[1])) : name;
}

// ---------------------------------------------------------------- reading what was typed

/** Typed text into something mathjs parses: signs, primes, and the `=` inside solve(...). */
export function prepare(input: string): string {
  let s = input
    .replace(/[−–]/g, "-")
    .replace(/[×·]/g, "*")
    .replace(/÷/g, "/")
    .replace(/π/g, "pi")
    .replace(/√/g, "sqrt")
    .replace(/∞/g, "inf")
    .replace(/\*\*/g, "^")
    .replace(/[’ʹ′]/g, "'")
    .trim();
  s = s.replace(/([A-Za-z_][A-Za-z_0-9]*)('+)(?=\s*\()/g, (_m, name: string, primes: string) => `d${primes.length}_${name}`);
  // solve(lhs = rhs, x) is not an assignment: split the equation into two arguments.
  let out = "";
  let i = 0;
  for (;;) {
    const at = s.indexOf("solve(", i);
    if (at < 0 || (at > 0 && /[A-Za-z_0-9]/.test(s[at - 1]))) {
      if (at < 0) {
        out += s.slice(i);
        break;
      }
      out += s.slice(i, at + 6);
      i = at + 6;
      continue;
    }
    let depth = 0;
    let eq = -1;
    let end = -1;
    for (let j = at + 6; j < s.length; j++) {
      const c = s[j];
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) {
          end = j;
          break;
        }
        depth--;
      } else if (depth === 0 && c === "," && eq < 0) {
        end = j;
        break;
      } else if (depth === 0 && c === "=" && s[j + 1] !== "=" && !"<>!=".includes(s[j - 1])) {
        eq = j;
      }
    }
    if (eq < 0 || end < 0) {
      out += s.slice(i, at + 6);
      i = at + 6;
      continue;
    }
    out += s.slice(i, at) + "solve_eq(" + s.slice(at + 6, eq) + ", " + s.slice(eq + 1, end);
    i = end;
  }
  return out;
}

const isNode = (n: MathNode, type: string): boolean => (n as unknown as { type: string }).type === type;
const fnName = (n: MathNode): string => (n as unknown as { fn: { name?: string } | string; name?: string }).name ?? "";
const argsOf = (n: MathNode): MathNode[] => (n as unknown as { args: MathNode[] }).args;
const symbolName = (n: MathNode): string => (n as unknown as { name: string }).name;

function parse(text: string): MathNode {
  try {
    return math.parse(text);
  } catch (e) {
    const m = /\(char (\d+)\)/.exec(String((e as Error).message));
    throw new CalcError(m ? `That cannot be read (near position ${m[1]}).` : "That cannot be read.");
  }
}

/** Rebuild a tree from the leaves up: `fn` sees each node after its children have been replaced. */
function mapUp(node: MathNode, fn: (n: MathNode, callee: boolean) => MathNode, callee = false): MathNode {
  return fn(
    node.map((child, path) => mapUp(child, fn, path === "fn" && isNode(node, "FunctionNode"))),
    callee,
  );
}

const num = (v: number) => new nodes.ConstantNode(v);
const sym = (name: string) => new nodes.SymbolNode(name);
const call = (name: string, args: MathNode[]) => new nodes.FunctionNode(sym(name), args);
const paren = (n: MathNode) => new nodes.ParenthesisNode(n);
const times = (a: MathNode, b: MathNode) => new nodes.OperatorNode("*", "multiply", [a, b]);
const over = (a: MathNode, b: MathNode) => new nodes.OperatorNode("/", "divide", [a, b]);

// ---------------------------------------------------------------- the calculator

export class Calculator {
  degrees = false;
  level: Level = "full";
  variables = new Map<string, number>();
  functions = new Map<string, UserFunction>();

  reset(): void {
    this.variables.clear();
    this.functions.clear();
  }

  /** Work out one line. Assignments and definitions change the calculator's state. */
  evaluate(input: string): Result {
    const text = prepare(input);
    if (!text) throw new CalcError("Type something to work out.");
    if (text.length > 400) throw new CalcError("That is too long.");
    const tree = parse(text);

    if (isNode(tree, "FunctionAssignmentNode")) {
      const t = tree as unknown as { name: string; params: string[]; expr: MathNode };
      this.checkName(t.name);
      if (new Set(t.params).size !== t.params.length) throw new CalcError("A function's inputs need different names.");
      for (const p of t.params) if (reserved(p)) throw new CalcError(`${p} is a built-in name and cannot be an input.`);
      const fn: UserFunction = { name: t.name, params: t.params, body: t.expr.toString() };
      const before = this.functions.get(t.name);
      this.functions.set(t.name, fn);
      let derivativeTex: string | null = null;
      try {
        const body = this.resolve(this.canonical(t.expr)); // also checks the body
        if (t.params.length === 1 && this.level === "full") {
          try {
            derivativeTex = `${texName(t.name)}'(${texName(t.params[0])}) = ${this.tex(derivative(body, t.params[0]))}`;
          } catch {
            derivativeTex = null;
          }
        }
      } catch (e) {
        if (before) this.functions.set(t.name, before);
        else this.functions.delete(t.name);
        if (!(e instanceof Unset)) throw e; // a variable set later is fine: it is looked up when the function is used
      }
      this.variables.delete(t.name);
      return { kind: "define", name: t.name, signature: `${t.name}(${t.params.join(", ")})`, derivativeTex };
    }

    if (isNode(tree, "AssignmentNode")) {
      const t = tree as unknown as { object: MathNode; index: unknown; value: MathNode };
      if (!isNode(t.object, "SymbolNode") || t.index) throw new CalcError("Only a name can be given a value: x = 3.");
      const name = symbolName(t.object);
      this.checkName(name);
      const value = this.number(this.resolve(this.canonical(t.value)));
      this.variables.set(name, value);
      this.functions.delete(name);
      this.variables.set("ans", value);
      return { kind: "assign", name, value, ...shown(value) };
    }

    const canon = this.canonical(tree);
    if (isNode(canon, "FunctionNode") && (fnName(canon) === "solve" || fnName(canon) === "solve_eq")) {
      const out = this.solve(canon);
      if (out.roots.length) this.variables.set("ans", out.roots[0].value);
      return out;
    }
    const resolved = this.resolve(canon);
    let value: unknown;
    try {
      value = this.raw(resolved, new Map());
    } catch (e) {
      if (e instanceof Unset && this.symbolic(tree)) return { kind: "formula", tex: this.tex(resolved) };
      throw e;
    }
    if (typeof value === "boolean") return { kind: "truth", value };
    const v = finite(value);
    this.variables.set("ans", v);
    return { kind: "value", value: v, ...shown(v) };
  }

  /** The line as it will be read, typeset, or null while it cannot be read yet. */
  preview(input: string): string | null {
    try {
      const text = prepare(input);
      return text ? texOf(math.parse(text)) : null;
    } catch {
      return null;
    }
  }

  private checkName(name: string): void {
    if (reserved(name)) throw new CalcError(`${display(name)} is a built-in name. Choose another.`);
  }

  /** Does the line involve a derivative or one of the user's functions? Then unset variables make it a formula. */
  private symbolic(tree: MathNode): boolean {
    let found = false;
    tree.traverse((n) => {
      if (isNode(n, "FunctionNode")) {
        const name = fnName(n);
        if (name === "diff" || DERIVED.test(name) || this.functions.has(name)) found = true;
      }
    });
    return found;
  }

  // ---- canonical form: allowed nodes only, mathjs's function names, radians

  private canonical(tree: MathNode): MathNode {
    return mapUp(tree, (n) => {
      const type = (n as unknown as { type: string }).type;
      if (type === "ConstantNode") {
        if (typeof (n as unknown as { value: unknown }).value !== "number") throw new CalcError("Only numbers can be used.");
        return n;
      }
      if (type === "SymbolNode" || type === "ParenthesisNode" || type === "ConditionalNode" || type === "RelationalNode") return n;
      if (type === "OperatorNode") {
        const fn = (n as unknown as { fn: string }).fn;
        if (["add", "subtract", "multiply", "divide", "pow", "unaryMinus", "unaryPlus", "factorial", "mod", "smaller", "larger", "smallerEq", "largerEq", "equal", "unequal", "and", "or", "not"].includes(fn)) return n;
        if (fn === "percentage" || (n as unknown as { op: string }).op === "%") return n;
        throw new CalcError(`The operator ${(n as unknown as { op: string }).op} is not available.`);
      }
      if (type === "FunctionNode") {
        const name = fnName(n);
        const args = argsOf(n);
        if (!name) throw new CalcError("That cannot be read.");
        if (name === "ln") {
          arity(name, args, 1, 1);
          return call("log", args);
        }
        if (name === "log") {
          arity(name, args, 1, 2);
          return args.length === 1 ? call("log10", args) : call("log", args);
        }
        if (name in PLAIN) {
          const [to, lo, hi] = PLAIN[name];
          arity(name, args, lo, hi);
          return to === name ? n : call(to, args);
        }
        if (TRIG.has(name)) {
          arity(name, args, 1, 1);
          return this.degrees ? call(name, [times(paren(args[0]), over(sym("pi"), num(180)))]) : n;
        }
        if (INVERSE_TRIG.has(name)) {
          arity(name, args, name === "atan2" ? 2 : 1, name === "atan2" ? 2 : 1);
          return this.degrees ? paren(times(n, over(num(180), sym("pi")))) : n;
        }
        return n; // the user's functions and the special forms: checked when resolved
      }
      throw new CalcError("Only numbers, names, operators and functions can be used.");
    });
  }

  // ---- resolving: user functions inlined, derivatives taken

  private resolve(tree: MathNode, depth = 0): MathNode {
    if (depth > MAX_DEPTH) throw new CalcError("These functions call each other without end.");
    return mapUp(tree, (n) => {
      if (!isNode(n, "FunctionNode")) return n;
      const name = fnName(n);
      const args = argsOf(n);
      if (name === "diff") {
        this.needFull("Derivatives are");
        if (args.length < 2 || args.length > 3 || !isNode(args[1], "SymbolNode")) throw new CalcError("Write diff(expression, x), or diff(expression, x, 2) for the second derivative.");
        const order = args.length === 3 ? this.count(args[2], "The order of a derivative") : 1;
        return paren(derivative(args[0], symbolName(args[1]), order));
      }
      const derived = DERIVED.exec(name);
      const fn = this.functions.get(derived ? derived[2] : name);
      if (derived) {
        this.needFull("Derivatives are");
        if (!fn) throw new CalcError(`${derived[2]} is not a function you have defined. Define it first: ${derived[2]}(x) = x^2.`);
        if (fn.params.length !== 1) throw new CalcError(`${fn.name} has several inputs: use diff(${fn.name}(${fn.params.join(", ")}), ${fn.params[0]}).`);
        if (args.length !== 1) throw new CalcError(`${display(name)} takes one input.`);
        const body = this.resolve(this.canonical(parse(fn.body)), depth + 1);
        return paren(substitute(derivative(body, fn.params[0], Number(derived[1])), fn.params, args));
      }
      if (fn) {
        if (args.length !== fn.params.length) throw new CalcError(`${fn.name} takes ${fn.params.length === 1 ? "one input" : `${fn.params.length} inputs`}.`);
        const body = this.resolve(this.canonical(parse(fn.body)), depth + 1);
        return paren(substitute(body, fn.params, args));
      }
      if (NUMERIC_FORMS.has(name)) {
        if (name === "integral") this.needFull("Integrals are");
        if (name === "solve" || name === "solve_eq") {
          this.needFull("Equation solving is");
          throw new CalcError("solve(...) gives a list of solutions, so it stands on a line of its own.");
        }
        if (args.length !== 4 || !isNode(args[1], "SymbolNode")) {
          throw new CalcError(name === "integral" ? "Write integral(expression, x, from, to)." : `Write ${name}(expression, n, from, to).`);
        }
        return n;
      }
      if (name in math && (Object.values(PLAIN).some(([to]) => to === name) || TRIG.has(name) || INVERSE_TRIG.has(name) || name === "log")) return n;
      throw new CalcError(`${name} is not a function here. Define it first: ${name}(x) = x^2.`);
    });
  }

  private needFull(what: string): void {
    if (this.level !== "full") throw new CalcError(`${what} switched off for this question: working that out is what it asks of you.`);
  }

  private count(n: MathNode, what: string): number {
    const v = this.number(n);
    if (!Number.isInteger(v) || v < 1 || v > MAX_ORDER) throw new CalcError(`${what} is a whole number from 1 to ${MAX_ORDER}.`);
    return v;
  }

  // ---- evaluating a resolved tree

  private number(tree: MathNode, local: Map<string, number> = new Map()): number {
    return finite(this.raw(tree, local));
  }

  /** The value of a resolved tree, with `local` (a sum's index, an integral's variable) over the variables. */
  private raw(tree: MathNode, local: Map<string, number>): unknown {
    const scope: Record<string, unknown> = {};
    let prepared = tree;
    // The numeric forms are worked out first and put in as numbers, innermost first.
    prepared = tree.transform((n) => {
      if (!isNode(n, "FunctionNode") || !NUMERIC_FORMS.has(fnName(n))) return n;
      return num(this.form(fnName(n), argsOf(n), local));
    });
    prepared.traverse((n, _path, parent) => {
      if (!isNode(n, "SymbolNode")) return;
      if (parent && isNode(parent, "FunctionNode") && (parent as unknown as { fn: MathNode }).fn === n) return;
      const name = symbolName(n);
      if (local.has(name)) scope[name] = local.get(name);
      else if (this.variables.has(name)) scope[name] = this.variables.get(name);
      else if (name in CONSTANTS) scope[name] = CONSTANTS[name];
      else throw new Unset(name);
    });
    try {
      return prepared.evaluate(scope);
    } catch (e) {
      if (e instanceof CalcError) throw e;
      throw new CalcError(friendly(e as Error));
    }
  }

  /** A function of one variable from an expression, NaN where it has no value. */
  private fnOf(body: MathNode, variable: string, local: Map<string, number>): (x: number) => number {
    const inner = new Map(local);
    // Unset names are reported once, up front, not swallowed as NaN.
    inner.set(variable, 0.5);
    try {
      this.raw(body, inner);
    } catch (e) {
      if (e instanceof Unset) throw e;
    }
    return (x: number) => {
      inner.set(variable, x);
      try {
        const v = this.raw(body, inner);
        return typeof v === "number" ? v : NaN;
      } catch {
        return NaN;
      }
    };
  }

  private form(name: string, args: MathNode[], local: Map<string, number>): number {
    const variable = symbolName(args[1]);
    if (reserved(variable)) throw new CalcError(`${variable} is a built-in name and cannot be the variable.`);
    const a = this.bound(args[2], local);
    const b = this.bound(args[3], local);
    if (name === "integral") {
      const v = integrate(this.fnOf(args[0], variable, local), a, b);
      if (!Number.isFinite(v)) throw new CalcError("That integral does not settle on a value.");
      return v;
    }
    if (!Number.isInteger(a) || !Number.isInteger(b)) throw new CalcError(`A ${name === "sum" ? "sum" : "product"} runs between whole numbers.`);
    if (b - a + 1 > MAX_TERMS) throw new CalcError("That has too many terms.");
    const f = this.fnOf(args[0], variable, local);
    let acc = name === "sum" ? 0 : 1;
    for (let k = a; k <= b; k++) acc = name === "sum" ? acc + f(k) : acc * f(k);
    if (Number.isNaN(acc)) throw new CalcError("One of the terms has no value.");
    return acc;
  }

  /** A limit of an integral or a sum: a number, possibly infinite. */
  private bound(n: MathNode, local: Map<string, number>): number {
    const v = this.raw(n, local);
    if (typeof v !== "number" || Number.isNaN(v)) throw new CalcError("A limit must be a number.");
    return v;
  }

  private solve(tree: MathNode): Result & { kind: "roots" } {
    this.needFull("Equation solving is");
    const args = argsOf(tree).slice();
    let equation: MathNode;
    if (fnName(tree) === "solve_eq") {
      const [lhs, rhs] = args.splice(0, 2);
      equation = new nodes.OperatorNode("-", "subtract", [paren(lhs), paren(rhs)]);
    } else {
      equation = args.shift() as MathNode;
    }
    if (!equation || !args.length || args.length > 3 || !isNode(args[0], "SymbolNode")) {
      throw new CalcError("Write solve(x^2 = 2, x). Add a guess, solve(…, x, 1), or a range, solve(…, x, 0, 5).");
    }
    const variable = symbolName(args[0]);
    if (reserved(variable)) throw new CalcError(`${variable} is a built-in name and cannot be the unknown.`);
    const extra = args.slice(1).map((a) => this.number(this.resolve(a)));
    if (extra.some((v) => !Number.isFinite(v))) throw new CalcError("A guess or a range must be a number.");
    const f = this.fnOf(this.resolve(equation), variable, new Map());
    let found: number[];
    let more = false;
    if (extra.length === 1) {
      const r = rootNear(f, extra[0]);
      found = r === null ? [] : [r];
    } else {
      const all_ = extra.length === 2 ? rootsBetween(f, Math.min(extra[0], extra[1]), Math.max(extra[0], extra[1])) : rootsAnywhere(f);
      more = all_.length > MAX_ROOTS;
      found = all_.slice(0, MAX_ROOTS);
    }
    if (!found.length) throw new CalcError(extra.length === 1 ? "No solution was found near that guess." : extra.length === 2 ? "No solution was found in that range." : "No solution was found. Try a range: solve(…, x, 0, 5).");
    return { kind: "roots", variable, roots: found.map((r) => snap(f, r)).map((value) => ({ value, text: format(value) })), more };
  }

  /** A resolved tree as a formula, simplified, with the names a learner types (ln, log). */
  private tex(tree: MathNode): string {
    let out = tree;
    try {
      out = math.simplify(tree, {}, { exactFractions: true });
    } catch {
      out = tree;
    }
    return texOf(
      mapUp(out, (n) => {
        if (!isNode(n, "FunctionNode")) return n;
        const name = fnName(n);
        if (name === "log" && argsOf(n).length === 1) return call("ln", argsOf(n));
        if (name === "log10") return call("log", argsOf(n));
        return n;
      }),
    );
  }
}

// ---------------------------------------------------------------- pieces

function arity(name: string, args: MathNode[], lo: number, hi: number): void {
  if (args.length < lo || args.length > hi) throw new CalcError(`${name} takes ${lo === hi ? (lo === 1 ? "one input" : `${lo} inputs`) : `${lo} to ${hi} inputs`}.`);
}

function derivative(body: MathNode, variable: string, order = 1): MathNode {
  if (order > MAX_ORDER) throw new CalcError(`Derivatives up to order ${MAX_ORDER} only.`);
  let out = body;
  try {
    for (let k = 0; k < order; k++) out = math.derivative(out, variable);
  } catch (e) {
    const m = /Function "?([A-Za-z_0-9]+)"? (?:is )?not supported/.exec(String((e as Error).message));
    throw new CalcError(m ? `The derivative of ${m[1]} cannot be worked out here.` : "That derivative cannot be worked out here.");
  }
  return out;
}

/** `body` with each parameter replaced by its argument. */
function substitute(body: MathNode, params: string[], args: MathNode[]): MathNode {
  return mapUp(body, (n, callee) => {
    if (callee || !isNode(n, "SymbolNode")) return n;
    const at = params.indexOf(symbolName(n));
    return at < 0 ? n : paren(args[at]);
  });
}

function finite(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "number") throw new CalcError("The result is not a number.");
  if (Number.isNaN(value)) throw new CalcError("The result is not a real number.");
  if (!Number.isFinite(value)) throw new CalcError("The result is too large.");
  return value;
}

function friendly(e: Error): string {
  const m = String(e.message || e);
  if (/Undefined symbol (\S+)/.test(m)) return `${/Undefined symbol (\S+)/.exec(m)?.[1]} has no value yet.`;
  if (/Undefined function (\S+)/.test(m)) return `${/Undefined function (\S+)/.exec(m)?.[1]} is not a function here.`;
  if (/Unexpected type of argument/.test(m)) return "That function cannot take this input.";
  if (/integer/i.test(m)) return "That needs whole numbers.";
  return "That cannot be worked out.";
}

/** 12 significant figures, without the binary noise of 0.1 + 0.2. */
export function format(value: number): string {
  if (value === 0) return "0";
  return math.format(value, { notation: "auto", precision: 12, lowerExp: -7, upperExp: 15 });
}

/** A fraction with a small denominator that equals the value to the last figure, or null. */
export function fractionOf(value: number): string | null {
  if (!Number.isFinite(value) || Number.isInteger(value) || Math.abs(value) > 1e7 || Math.abs(value) < 1e-7) return null;
  const x = Math.abs(value);
  let [h0, h1, k0, k1] = [0, 1, 1, 0];
  let r = x;
  for (let step = 0; step < 24; step++) {
    const a = Math.floor(r);
    [h0, h1] = [h1, a * h1 + h0];
    [k0, k1] = [k1, a * k1 + k0];
    if (k1 > 100_000) return null;
    if (Math.abs(x - h1 / k1) <= 4e-15 * Math.max(1, x)) return k1 === 1 ? null : `${value < 0 ? "-" : ""}${h1}/${k1}`;
    const frac = r - a;
    if (frac < 1e-13) return null;
    r = 1 / frac;
  }
  return null;
}

const shown = (value: number) => ({ text: format(value), fraction: fractionOf(value) });

// ---- typesetting

const GREEK = new Set(["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu", "nu", "xi", "rho", "sigma", "tau", "phi", "chi", "psi", "omega", "Gamma", "Delta", "Theta", "Lambda", "Xi", "Pi", "Sigma", "Phi", "Psi", "Omega"]);

export function texName(name: string): string {
  const m = /^([A-Za-z]+?)_?(\d+|(?<=_)[A-Za-z0-9]+)?$/.exec(name);
  if (!m) return `\\mathrm{${name.replace(/_/g, "\\_")}}`;
  const head = GREEK.has(m[1]) ? `\\${m[1]}` : m[1] === "pi" ? "\\pi" : m[1] === "inf" ? "\\infty" : m[1].length > 1 ? `\\mathrm{${m[1]}}` : m[1];
  return m[2] ? `${head}_{${m[2]}}` : head;
}

function texOf(tree: MathNode): string {
  const handler = (n: MathNode, options: object): string | undefined => {
    const t = (o: MathNode) => o.toTex(options);
    if (isNode(n, "SymbolNode")) return ` ${texName(symbolName(n))}`;
    if (isNode(n, "FunctionAssignmentNode")) {
      const f = n as unknown as { name: string; params: string[]; expr: MathNode };
      return `${texName(f.name)}(${f.params.map(texName).join(", ")}) = ${t(f.expr)}`;
    }
    if (!isNode(n, "FunctionNode")) return undefined;
    const name = fnName(n);
    const a = argsOf(n);
    const derived = DERIVED.exec(name);
    if (derived) return `${texName(derived[2])}${"'".repeat(Number(derived[1]))}\\left(${a.map(t).join(", ")}\\right)`;
    if (name === "diff" && a.length >= 2) {
      const order = a.length > 2 ? `^{${t(a[2])}}` : "";
      return `\\frac{d${order}}{d${t(a[1])}${order}}\\left(${t(a[0])}\\right)`;
    }
    if (name === "integral" && a.length === 4) return `\\int_{${t(a[2])}}^{${t(a[3])}} ${t(a[0])}\\,d${t(a[1])}`;
    if ((name === "sum" || name === "prod") && a.length === 4) return `\\${name}_{${t(a[1])}=${t(a[2])}}^{${t(a[3])}} ${t(a[0])}`;
    if (name === "solve_eq" && a.length >= 3) return `\\text{solve } ${t(a[0])} = ${t(a[1])} \\text{ for } ${t(a[2])}`;
    if (name === "solve" && a.length >= 2) return `\\text{solve } ${t(a[0])} = 0 \\text{ for } ${t(a[1])}`;
    if (name === "sqrt" && a.length === 1) return `\\sqrt{${t(a[0])}}`;
    if (name === "abs" && a.length === 1) return `\\left|${t(a[0])}\\right|`;
    if (name === "exp" && a.length === 1) return `e^{${t(a[0])}}`;
    if (name === "comb" || name === "combinations") return a.length === 2 ? `\\binom{${t(a[0])}}{${t(a[1])}}` : undefined;
    if (name === "log" && a.length === 2) return `\\log_{${t(a[1])}}\\left(${t(a[0])}\\right)`;
    const known = ["sin", "cos", "tan", "sec", "csc", "cot", "ln", "log", "sinh", "cosh", "tanh", "min", "max", "gcd"].includes(name);
    const arc = /^a(sin|cos|tan)$/.exec(name);
    if (arc) return `\\arc${arc[1]}\\left(${a.map(t).join(", ")}\\right)`;
    return `${known ? `\\${name}` : name.length > 1 ? `\\mathrm{${name.replace(/_/g, "\\_")}}` : name}\\left(${a.map(t).join(", ")}\\right)`;
  };
  return tree.toTex({ parenthesis: "keep", implicit: "hide", handler });
}

// ---------------------------------------------------------------- numerics

// Gauss–Kronrod 7/15: nodes and weights on [-1, 1]. The end points are never evaluated, so an
// integrand that is infinite there (1/sqrt(x) at 0) is still integrated.
const XK = [0.991455371120813, 0.949107912342759, 0.864864423359769, 0.741531185599394, 0.586087235467691, 0.405845151377397, 0.207784955007898, 0];
const WK = [0.022935322010529, 0.063092092629979, 0.104790010322250, 0.140653259715525, 0.169004726639267, 0.190350578064785, 0.204432940075298, 0.209482141084728];
const WG = [0.129484966168870, 0.279705391489277, 0.381830050505119, 0.417959183673469];

function kronrod(f: (x: number) => number, a: number, b: number): [number, number] {
  const c = (a + b) / 2;
  const h = (b - a) / 2;
  const fc = f(c);
  let k = WK[7] * fc;
  let g = WG[3] * fc;
  for (let i = 0; i < 7; i++) {
    const d = h * XK[i];
    const s = f(c - d) + f(c + d);
    k += WK[i] * s;
    if (i % 2 === 1) g += WG[(i - 1) / 2] * s;
  }
  return [k * h, Math.abs((k - g) * h)];
}

/** The integral of f from a to b; either limit may be infinite. NaN when it does not converge. */
export function integrate(f: (x: number) => number, a: number, b: number): number {
  if (a === b) return 0;
  if (a > b) return -integrate(f, b, a);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    if (!Number.isFinite(a) && !Number.isFinite(b)) {
      // x = t / (1 - t^2), t in (-1, 1)
      return integrate((t) => {
        const q = 1 - t * t;
        return (f(t / q) * (1 + t * t)) / (q * q);
      }, -1, 1);
    }
    if (Number.isFinite(a)) {
      // x = a + t / (1 - t), t in (0, 1)
      return integrate((t) => f(a + t / (1 - t)) / ((1 - t) * (1 - t)), 0, 1);
    }
    return integrate((t) => f(b - t / (1 - t)) / ((1 - t) * (1 - t)), 0, 1);
  }
  // Globally adaptive: the piece with the largest error estimate is halved until the total
  // error is small. A singular end point (1/sqrt(x) at 0) draws the splitting toward itself.
  type Piece = { lo: number; hi: number; value: number; err: number };
  const make = (lo: number, hi: number): Piece => {
    const [value, err] = kronrod(f, lo, hi);
    return { lo, hi, value, err };
  };
  const pieces: Piece[] = [make(a, b)];
  let total = pieces[0].value;
  let error = pieces[0].err;
  for (let k = 0; k < 600; k++) {
    if (Number.isNaN(total)) return NaN;
    if (error <= Math.max(1e-13, 1e-10 * Math.abs(total))) return total;
    let worst = 0;
    for (let i = 1; i < pieces.length; i++) if (pieces[i].err > pieces[worst].err) worst = i;
    const p = pieces[worst];
    const mid = (p.lo + p.hi) / 2;
    if (mid === p.lo || mid === p.hi) break;
    const [left, right] = [make(p.lo, mid), make(mid, p.hi)];
    pieces[worst] = left;
    pieces.push(right);
    total += left.value + right.value - p.value;
    error += left.err + right.err - p.err;
  }
  return error <= Math.max(1e-9, 1e-6 * Math.abs(total)) ? total : NaN;
}

function bisect(f: (x: number) => number, lo: number, hi: number): number {
  let flo = f(lo);
  for (let k = 0; k < 200 && hi - lo > 1e-15 * Math.max(1, Math.abs(lo), Math.abs(hi)); k++) {
    const mid = (lo + hi) / 2;
    const fm = f(mid);
    if (fm === 0) return mid;
    if (flo < 0 !== fm < 0) hi = mid;
    else {
      lo = mid;
      flo = fm;
    }
  }
  return (lo + hi) / 2;
}

/** Solutions among the sample points `xs` (in order): sign changes, and places where f touches zero. */
function rootsOn(f: (x: number) => number, xs: number[]): number[] {
  const out: number[] = [];
  const add = (r: number) => {
    const scale = Math.max(1, Math.abs(r));
    if (!out.some((o) => Math.abs(o - r) <= 1e-7 * scale)) out.push(r);
  };
  const ys = xs.map(f);
  for (let i = 0; i < xs.length; i++) {
    if (ys[i] === 0) add(xs[i]);
    if (i === 0 || !Number.isFinite(ys[i]) || !Number.isFinite(ys[i - 1])) continue;
    if (ys[i - 1] < 0 !== ys[i] < 0 && ys[i - 1] !== 0 && ys[i] !== 0) {
      const r = bisect(f, xs[i - 1], xs[i]);
      // A pole (1/x) also changes sign: keep only places where f is really small.
      const near = Math.abs(f(r));
      if (near <= 1e-6 * Math.max(1, Math.abs(ys[i - 1]), Math.abs(ys[i]))) add(r);
    } else if (i >= 2 && Number.isFinite(ys[i - 2])) {
      // A touching root (x^2 = 0): |f| dips between its neighbours.
      const [p, q, r] = [Math.abs(ys[i - 2]), Math.abs(ys[i - 1]), Math.abs(ys[i])];
      if (q < p && q <= r) {
        const t = rootNear(f, xs[i - 1]);
        if (t !== null && t >= xs[i - 2] && t <= xs[i]) add(t);
      }
    }
  }
  return out.sort((a, b) => a - b);
}

export function rootsBetween(f: (x: number) => number, a: number, b: number): number[] {
  const n = 4000;
  return rootsOn(f, Array.from({ length: n + 1 }, (_v, i) => a + ((b - a) * i) / n));
}

/** Without a range: a fine grid near zero and an ever coarser one out to about ±10^6. */
export function rootsAnywhere(f: (x: number) => number): number[] {
  const n = 6000;
  const top = Math.asinh(1e6 / 0.05);
  return rootsOn(f, Array.from({ length: 2 * n + 1 }, (_v, i) => 0.05 * Math.sinh((top * (i - n)) / n)));
}

/** The solution a secant search reaches from `guess`, or null. */
export function rootNear(f: (x: number) => number, guess: number): number | null {
  let x0 = guess;
  let x1 = guess === 0 ? 1e-3 : guess * (1 + 1e-3);
  let f0 = f(x0);
  let f1 = f(x1);
  if (f0 === 0) return x0;
  for (let k = 0; k < 100; k++) {
    if (!Number.isFinite(f0) || !Number.isFinite(f1)) return null;
    if (f1 === 0) return x1;
    if (f1 === f0) break;
    const x2 = x1 - (f1 * (x1 - x0)) / (f1 - f0);
    if (!Number.isFinite(x2)) return null;
    [x0, f0, x1] = [x1, f1, x2];
    f1 = f(x1);
    if (Math.abs(x1 - x0) <= 1e-14 * Math.max(1, Math.abs(x1))) break;
  }
  const scale = Math.max(1, Math.abs(f(guess)));
  return Number.isFinite(f1) && Math.abs(f1) <= 1e-8 * scale ? x1 : null;
}

/** A root a hair off a round number (1.9999999999) is the round number, when that is at least as good. */
function snap(f: (x: number) => number, root: number): number {
  for (const digits of [6, 9]) {
    const rounded = Number(root.toPrecision(digits));
    if (rounded !== root && Math.abs(f(rounded)) <= Math.abs(f(root))) return rounded;
  }
  return Math.abs(root) < 1e-12 ? 0 : root;
}
