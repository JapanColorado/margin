// LaTeX from the math field → the calculator's plain expressions, and results back to LaTeX: a port
// of src/margin/calc/latex.py, checked against it by the fixtures in tests/calc_cases.json.
//
// MathLive produces LaTeX like `\frac{1}{2}\sqrt{x}+\sin\left(\pi\right)`; this turns it into
// `(1)/(2)*sqrt(x)+sin(pi)`, inserting the multiplications that written math leaves out (`2\pi`,
// `3\left(x+1\right)`, `\frac{1}{2}x`).
import { Q, exactQ, floatOf, limitDenominator, type Num, babs, isQ } from "./num.ts";

// Calculator functions, so names can be told apart from variables.
const FUNCTION_NAMES = new Set([
  "sqrt", "cbrt", "exp", "ln", "log", "log10", "log2", "abs", "floor", "ceil", "round", "trunc", "factorial", "gcd", "lcm", "comb",
  "perm", "hypot", "min", "max", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "deg", "rad", "sin", "cos", "tan", "asin", "acos",
  "atan", "atan2",
]); // prettier-ignore
// The calculator's own, beyond what a quiz answer is read with.
const CALCULUS_NAMES = new Set(["sign", "diff", "integral", "sum", "prod", "solve"]);
const COMMAND_FUNCTIONS: Record<string, string> = {
  sin: "sin", cos: "cos", tan: "tan", sinh: "sinh", cosh: "cosh", tanh: "tanh", arcsin: "asin", arccos: "acos", arctan: "atan",
  arsinh: "asinh", arcosh: "acosh", artanh: "atanh", ln: "ln", log: "log", lg: "log10", exp: "exp", min: "min", max: "max", gcd: "gcd",
  deg: "deg",
}; // prettier-ignore
const INVERSES: Record<string, string> = { sin: "asin", cos: "acos", tan: "atan", sinh: "asinh", cosh: "acosh", tanh: "atanh" };
const CONSTANT_COMMANDS: Record<string, string> = { pi: "pi", tau: "tau", infty: "inf", exponentialE: "e" };
const OPERATOR_COMMANDS: Record<string, string> = { cdot: "*", times: "*", ast: "*", div: "/", "%": "%", bmod: "%", mod: "%" };
const NAME_COMMANDS = new Set(["operatorname", "mathrm", "mathit", "mathbf", "text", "textrm", "mathnormal"]);
const NAME_COMMANDS_TOKENS = new Set([...NAME_COMMANDS].map((c) => "\\" + c));
const IGNORED = new Set([",", ":", ";", "!", " ", "quad", "qquad", "displaystyle", "textstyle", "limits", "nolimits"]);
const IGNORED_TOKENS = new Set([...IGNORED].map((c) => "\\" + c));
// Currency signs in front of an amount, which the calculator (not a quiz answer) reads past: \$8 is 8.
const CURRENCY = new Set(["\\$", "\\textdollar", "\\pounds", "\\textsterling", "\\euro", "\\texteuro", "\\yen", "£", "€", "¥"]);
// Openers of bracketed groups: [function or "", closing token].
const DELIMITERS: Record<string, [string, string]> = {
  "(": ["", ")"], "[": ["", "]"], "\\lbrack": ["", "\\rbrack"], "|": ["abs", "|"], "\\vert": ["abs", "\\vert"], "\\lvert": ["abs", "\\rvert"],
  "\\lfloor": ["floor", "\\rfloor"], "\\lceil": ["ceil", "\\rceil"],
}; // prettier-ignore
// Where a function written without brackets (`\sin 2x`) stops taking its argument.
const BARE_STOP = new Set(["+", "-", "=", ",", ")", "]", "}", "|", "*", "/", "\\right", "\\cdot", "\\times", "\\div", "\\%", "\\bmod"]);
// Where what a sum, a product or d/dx applies to stops.
const TERM_STOP = new Set(["+", "-", "=", ",", ")", "]", "}", "|", "\\right"]);
const PRIME_TOKENS: Record<string, number> = { "\\prime": 1, "'": 1, "\\doubleprime": 2, "\\tripleprime": 3 };
const OPERATORS = new Set(["+", "-", "*", "/", "^", "%", "=", ",", ")", "]", "|"]);
// Greek letters, each a name of one letter (λ, σ_1) wherever a Latin letter may stand, but never part of a
// longer name: \lambda t is λ·t. Upper-case ones that look Latin (A, B, E, …) are left out, and \pi and \tau
// stay the constants. A variant is the same letter (Python folds ϑ into θ in a name anyway), so the first
// command for a letter is the one it is written back as.
export const GREEK: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "θ",
  iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", rho: "ρ", varrho: "ρ", sigma: "σ", varsigma: "ς", upsilon: "υ",
  phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
}; // prettier-ignore
const GREEK_LETTERS = new Set(Object.values(GREEK));
const GREEK_COMMANDS = new Map<string, string>();
for (const [cmd, letter] of Object.entries(GREEK)) if (!GREEK_COMMANDS.has(letter)) GREEK_COMMANDS.set(letter, cmd);
const GREEK_CONSTANTS: Record<string, string> = { "π": "\\pi", "τ": "\\tau" }; // the letters typed as such, which are the constants
const GREEK_CHAR = new RegExp(`[${[...GREEK_LETTERS].join("")}]`, "gu");
/** A name's first letter, as the engine's ASSIGNMENT and DEFINITION read it. */
export const NAME_START = "A-Za-z_\\u0391-\\u03a9\\u03b1-\\u03c9";

export class LatexError extends Error {}

// Python's str predicates, on one token (a code point or a command).
const asciiLetter = (t: string) => t.length === 1 && /^[A-Za-z]$/.test(t);
const DIGIT = /^[\p{Nd}²³¹⁰⁴-⁹₀-₉①-⑨⑴-⑼⒈-⒐⓪⓵-⓽⓿❶-❾➀-➈➊-➒]+$/u;
const isDigit = (t: string) => DIGIT.test(t);
const isAlnum = (t: string) => /^[\p{L}\p{N}]+$/u.test(t);
const IDENT = new RegExp(`^[${NAME_START}][\\p{L}\\p{N}_]*$`, "u");
const greek = (t: string | null | undefined): boolean => t != null && GREEK_LETTERS.has(t);
/** A letter a name is made of: a Latin one, or a Greek one (a name by itself). */
const letter = (t: string | null | undefined): boolean => t != null && (asciiLetter(t) || GREEK_LETTERS.has(t));

/** A character typed as itself: a Greek letter in its plain form (ϑ is θ, µ is μ), π and τ the constants. */
function charToken(ch: string): string {
  const plain = ch.normalize("NFKC");
  if (GREEK_LETTERS.has(plain)) return plain;
  return Object.hasOwn(GREEK_CONSTANTS, plain) ? GREEK_CONSTANTS[plain] : ch;
}

/** LaTeX with the Greek letters in names written as commands: λ_{1}t → \lambda_{1}t, σx → \sigma x. */
export function greekLatex(text: string): string {
  return text.replace(GREEK_CHAR, (c, at: number) => `\\${GREEK_COMMANDS.get(c)}${asciiLetter(text.charAt(at + c.length)) ? " " : ""}`);
}

function tokenize(latex: string): string[] {
  const toks: string[] = [];
  const re = /\\([A-Za-z]+|[\s\S])|(\s+)|([\s\S])/gu;
  for (const m of latex.matchAll(re)) {
    if (m[1] !== undefined) toks.push(Object.hasOwn(GREEK, m[1]) ? GREEK[m[1]] : "\\" + m[1]);
    else if (m[3] !== undefined) toks.push(charToken(m[3]));
  }
  return toks;
}

/** Plain calculator expression for the math field's LaTeX. Throws LatexError.
 *
 * `functions` (the calculator's; null for a quiz answer) are the names of the user's own functions,
 * so f(x) is a call rather than f times x, and turns on what only the calculator reads: definitions
 * f(x) = …, f'(x), d/dx and ∂/∂x, integrals, sums and products, sign and solve. */
export function latexToExpr(latex: string, functions: Iterable<string> | null = null): string {
  return new Parser(latex, functions).parse();
}

/** Rough LaTeX for a plain expression, enough for the math field to show and edit it. */
export function exprToLatex(expr: string): string {
  expr = expr.replace(/(\*\*|\^)\s*(-?[\p{L}\p{N}_.]+)/gu, (_m, _op, p) => `^{${p}}`);
  return greekLatex(expr.replaceAll("**", "^").replaceAll("%", "\\%"));
}

function join(items: string[]): string {
  let text = "";
  let prevOperand = false;
  for (const item of items) {
    const operand = !OPERATORS.has(item);
    if (operand && prevOperand) text += "*";
    text += item;
    prevOperand = operand;
  }
  return text;
}

/** A fraction argument's tokens without braces, spacing and \mathrm/\operatorname wrappers. */
function plainTokens(toks: string[]): string[] {
  return toks.filter((t) => t !== "{" && t !== "}" && !NAME_COMMANDS_TOKENS.has(t) && !IGNORED_TOKENS.has(t)).map((t) => (t === "\\differentialD" ? "d" : t));
}

const DEPTH: Record<string, number> = { "{": 1, "}": -1 };
const INTEGRAL_DEPTH: Record<string, number> = { "{": 1, "(": 1, "[": 1, "\\left": 1, "}": -1, ")": -1, "]": -1, "\\right": -1 };

class Parser {
  calculus: boolean;
  functions: Set<string>;
  names: Set<string>;
  toks: string[];
  i = 0;

  constructor(latex: string, functions: Iterable<string> | null, toks?: string[]) {
    this.calculus = functions !== null;
    this.functions = new Set(functions ?? []);
    this.names = this.calculus ? new Set([...FUNCTION_NAMES, ...CALCULUS_NAMES]) : FUNCTION_NAMES;
    this.toks = toks ?? tokenize(latex);
  }

  /** An expression made of some of the tokens (an integral's body). */
  sub(toks: string[]): string {
    return new Parser("", this.functions, toks).parse();
  }

  parse(): string {
    const head = this.calculus ? this.definitionHead() : "";
    const out = this.seq(new Set());
    if (this.i < this.toks.length) throw new LatexError(`Unexpected ${this.toks[this.i]}`);
    return head + join(out);
  }

  /** `f(x, y) =` at the start, as `f(x,y)=`, with f taken as a function from then on. */
  definitionHead(): string {
    const toks = this.toks;
    let j = 0;
    let name = "";
    if (greek(toks[0])) name = toks[j++];
    while (!greek(name.slice(0, 1)) && j < toks.length && asciiLetter(toks[j])) name += toks[j++];
    if (!name) return "";
    if (j + 1 < toks.length && toks[j] === "_") {
      const [sub, j2] = this.raw(j + 1);
      if (!sub.length || !sub.every((t) => /^[\p{L}\p{N}_]$/u.test(t))) return "";
      name += "_" + sub.join("");
      j = j2;
    }
    if (j < toks.length && toks[j] === "\\left") j++;
    if (j >= toks.length || toks[j] !== "(") return "";
    j++;
    const params: string[] = [];
    let current = "";
    while (j < toks.length && toks[j] !== ")" && toks[j] !== "\\right") {
      const t = toks[j];
      if ((greek(t) && !current) || (asciiLetter(t) && !greek(current.slice(0, 1)))) current += t;
      else if (t === "," && current) {
        params.push(current);
        current = "";
      } else if (t === "_" && current) {
        const [sub, j2] = this.raw(j + 1);
        if (!sub.length || !sub.every((s) => /^[\p{L}\p{N}_]$/u.test(s))) return "";
        current += "_" + sub.join("");
        j = j2;
        continue;
      } else return "";
      j++;
    }
    if (!current || j >= toks.length) return "";
    params.push(current);
    j += toks[j] === "\\right" ? 2 : 1;
    if (j >= toks.length || toks[j] !== "=" || this.names.has(name)) return "";
    this.i = j + 1;
    this.functions.add(name); // it may use itself (which the calculator refuses, by name)
    return `${name}(${params.join(",")})=`;
  }

  /** The tokens of the TeX argument at j, without its braces, and the index after it. */
  raw(j: number): [string[], number] {
    const toks = this.toks;
    if (j >= toks.length) return [[], j];
    if (toks[j] !== "{") return [[toks[j]], j + 1];
    let depth = 0;
    for (let k = j; k < toks.length; k++) {
      depth += DEPTH[toks[k]] ?? 0;
      if (depth === 0) return [toks.slice(j + 1, k), k + 1];
    }
    return [toks.slice(j + 1), toks.length];
  }

  /** What a sum, product or d/dx applies to: brackets, or everything up to the next + or −. */
  term(): string {
    const parts: string[] = [];
    if (this.peek() === "+" || this.peek() === "-") parts.push(this.take());
    let tok: string | null;
    while ((tok = this.peek()) !== null && !TERM_STOP.has(tok)) this.item(parts);
    if (!parts.length || (parts.length === 1 && (parts[0] === "-" || parts[0] === "+"))) throw new LatexError("Something is missing after it");
    return join(parts);
  }

  /** `(…)` or `\left(…\right)` right here, as its inside; null if there is none. */
  callArgs(): string | null {
    if (this.peek() === "(") {
      this.i++;
      return this.group(")");
    }
    if (this.peek() === "\\left" && this.peek(1) === "(") {
      this.i++;
      const parts: string[] = [];
      this.command(parts, "left");
      return parts[0].slice(1, -1);
    }
    return null;
  }

  // -- helpers -------------------------------------------------------------------------
  peek(offset = 0): string | null {
    const j = this.i + offset;
    return j < this.toks.length ? this.toks[j] : null;
  }

  take(): string {
    return this.toks[this.i++];
  }

  /** Consume `tok` if it's next; a missing closer at the end is forgiven (the field auto-closes). */
  expect(tok: string): void {
    if (this.peek() === tok) this.i++;
    else if (this.peek() !== null) throw new LatexError(`Expected ${tok}`);
  }

  seq(stop: Set<string>): string[] {
    const out: string[] = [];
    let tok: string | null;
    while ((tok = this.peek()) !== null && !stop.has(tok)) this.item(out);
    return out;
  }

  group(closer: string): string {
    const inner = join(this.seq(new Set([closer])));
    this.expect(closer);
    return inner;
  }

  /** A TeX argument: `{...}` or a single token. */
  arg(): string {
    const tok = this.peek();
    if (tok === null) throw new LatexError("Something is missing");
    if (tok === "{") {
      this.i++;
      return this.group("}");
    }
    if (Array.from(tok).length === 1 && isAlnum(tok)) {
      this.i++;
      return tok;
    }
    const out: string[] = [];
    this.item(out);
    return join(out);
  }

  /** An argument's text as written, for names like \operatorname{comb}. */
  rawArg(): string {
    if (this.peek() !== "{") return this.peek() !== null ? this.take() : "";
    this.i++;
    let text = "";
    let depth = 1;
    let tok: string | null;
    while ((tok = this.peek()) !== null) {
      this.i++;
      depth += DEPTH[tok] ?? 0;
      if (depth === 0) break;
      if (!tok.startsWith("\\") && tok !== "{" && tok !== "}") text += tok; // the name inside \operatorname{\mathrm{atan2}}
    }
    return text;
  }

  // -- items ---------------------------------------------------------------------------
  item(out: string[]): void {
    const tok = this.take();
    if (this.calculus && CURRENCY.has(tok)) return;
    if (isDigit(tok) || tok === ".") out.push(this.number(tok));
    else if (letter(tok)) this.name(out, tok);
    else if (Object.hasOwn(DELIMITERS, tok)) {
      const [func, closer] = DELIMITERS[tok];
      out.push(`${func}(${this.group(closer)})`);
    } else if (tok === "{") out.push(`(${this.group("}")})`);
    else if (tok === "^") out.push("^", `(${this.arg()})`);
    else if (tok === "_") this.arg(); // a stray subscript carries no meaning for a calculation
    else if (tok === "!") {
      if (!out.length || OPERATORS.has(out[out.length - 1])) throw new LatexError("! needs a number before it");
      out[out.length - 1] = `factorial(${out[out.length - 1]})`;
    } else if (OPERATORS.has(tok)) out.push(tok);
    else if (tok.startsWith("\\")) this.command(out, tok.slice(1));
    else throw new LatexError(`Can't use ${tok} here`);
  }

  number(first: string): string {
    let text = first;
    let tok: string | null;
    while ((tok = this.peek()) !== null) {
      if (isDigit(tok) || tok === ".") text += this.take();
      else {
        const skip = this.calculus && !text.includes(".") ? this.thousands() : 0;
        if (skip) this.i += skip;
        else break;
      }
    }
    // Scientific notation: 1e5, 2.5e-3 (an e followed by anything else is the constant)
    if (this.peek() === "e") {
      const nxt = this.peek(1);
      const after = this.peek(2);
      if (nxt !== null && isDigit(nxt)) {
        this.i++;
        text += "e" + this.number(this.take());
      } else if ((nxt === "+" || nxt === "-") && after !== null && isDigit(after)) {
        this.i += 2;
        text += "e" + nxt + this.number(this.take());
      }
    }
    return text;
  }

  /** How many tokens of a thousands separator, 1{,}200 or 1\,200, lie ahead of exactly three digits (0 if none). */
  thousands(): number {
    for (const sep of [["{", ",", "}"], ["\\,"]]) {
      const n = sep.length;
      if (!sep.every((s, k) => this.peek(k) === s)) continue;
      const ahead = [0, 1, 2, 3].map((k) => this.peek(n + k));
      if (ahead.slice(0, 3).every((t) => t !== null && isDigit(t)) && !(ahead[3] !== null && ahead[3] !== "" && isDigit(ahead[3]))) return n;
    }
    return 0;
  }

  name(out: string[], first: string): void {
    let name = first;
    let tok: string | null;
    while (!greek(first) && asciiLetter((tok = this.peek()) ?? "")) name += this.take();
    let digits = "";
    let count = 0;
    while ((tok = this.peek(count)) !== null && isDigit(tok)) {
      digits += tok;
      count++;
    }
    if (digits && this.names.has(name + digits)) {
      // log10, log2, atan2
      this.i += count;
      name += digits;
    }
    if (this.peek() === "_" && !this.names.has(name)) {
      this.i++;
      const sub = this.arg();
      if (!/^[\p{L}\p{N}_]+$/u.test(sub)) throw new LatexError("A subscript can only hold letters and digits");
      name += "_" + sub;
    }
    const primes = this.calculus ? this.primes() : 0;
    if (this.names.has(name) && !primes) {
      this.function(out, name);
      return;
    }
    const called = this.peek() === "(" || (this.peek() === "\\left" && this.peek(1) === "(");
    if (called && this.functions.size) {
      // af(x) is a times f(x): the longest name the user defined that ends it
      let own: string | null = null;
      for (let k = 0; k < name.length; k++) {
        if (this.functions.has(name.slice(k))) {
          own = name.slice(k);
          break;
        }
      }
      if (own) {
        if (own !== name) out.push(name.slice(0, name.length - own.length));
        out.push(`${own}${"'".repeat(primes)}(${this.callArgs()})`);
        return;
      }
    }
    out.push(name + "'".repeat(primes));
  }

  /** f', f^{\prime}, f^{\prime\prime}, f^{\prime}^{\prime}: how many primes follow. */
  primes(): number {
    let count = 0;
    let tok: string | null;
    while ((tok = this.peek()) !== null) {
      if (tok === "'") {
        count++;
        this.i++;
      } else if (tok === "^") {
        const [arg, j] = this.raw(this.i + 1);
        if (!arg.length || !arg.every((t) => Object.hasOwn(PRIME_TOKENS, t))) break;
        count += arg.reduce((a, t) => a + PRIME_TOKENS[t], 0);
        this.i = j;
      } else if (Object.hasOwn(PRIME_TOKENS, tok) && tok !== "'") {
        count += PRIME_TOKENS[tok];
        this.i++;
      } else break;
    }
    return count;
  }

  command(out: string[], cmd: string): void {
    if (IGNORED.has(cmd)) return;
    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
      if (this.calculus && this.leibniz(out)) return;
      const n = this.arg();
      out.push(`(${n})/(${this.arg()})`);
    } else if ((cmd === "int" || cmd === "intop" || cmd === "intlimits") && this.calculus) this.integral(out);
    else if ((cmd === "sum" || cmd === "prod") && this.calculus) this.series(out, cmd);
    else if (cmd === "sqrt") {
      let index: string | null = null;
      if (this.peek() === "[") {
        this.i++;
        index = this.group("]");
      }
      const radicand = this.arg();
      if (index === null || index === "" || index === "2") out.push(`sqrt(${radicand})`);
      else if (index === "3") out.push(`cbrt(${radicand})`);
      else out.push(`(${radicand})^(1/(${index}))`);
    } else if (cmd === "left") {
      const opener = this.peek() !== null ? this.take() : ".";
      let func = Object.hasOwn(DELIMITERS, opener) ? DELIMITERS[opener][0] : "";
      if (opener === ".") func = "";
      const inner = join(this.seq(new Set(["\\right"])));
      if (this.peek() === "\\right") {
        this.i++;
        if (this.peek() !== null) this.i++; // the closing delimiter
      }
      out.push(`${func}(${inner})`);
    } else if (cmd === "right") {
      // unmatched
      if (this.peek() !== null) this.i++;
      out.push(")");
    } else if (Object.hasOwn(DELIMITERS, "\\" + cmd)) {
      const [func, closer] = DELIMITERS["\\" + cmd];
      out.push(`${func}(${this.group(closer)})`);
    } else if (Object.hasOwn(OPERATOR_COMMANDS, cmd)) out.push(OPERATOR_COMMANDS[cmd]);
    else if (Object.hasOwn(CONSTANT_COMMANDS, cmd)) out.push(CONSTANT_COMMANDS[cmd]);
    else if (Object.hasOwn(COMMAND_FUNCTIONS, cmd)) this.function(out, COMMAND_FUNCTIONS[cmd]);
    else if (NAME_COMMANDS.has(cmd)) {
      const text = this.rawArg();
      if (!IDENT.test(text)) throw new LatexError(`Unknown name ${pyRepr(text)}`);
      if (this.names.has(text)) this.function(out, text);
      else out.push(text);
    } else if (cmd === "placeholder") throw new LatexError("Fill in the empty box first");
    else throw new LatexError(`The calculator doesn't know \\${cmd}`);
  }

  // -- calculus ------------------------------------------------------------------------
  /** \frac{d}{dx}, \frac{d^2}{dx^2}, \frac{df}{dx}, \frac{\partial^2 g}{\partial x\partial y}: the
   * fraction's two arguments read as a derivative, or false (and nothing read) if they aren't one. */
  leibniz(out: string[]): boolean {
    const [numRaw, j] = this.raw(this.i);
    const [denRaw, k] = this.raw(j);
    const num = plainTokens(numRaw);
    const den = plainTokens(denRaw);
    if (!num.length || (num[0] !== "d" && num[0] !== "\\partial") || !den.length) return false;
    let rest = num.slice(1);
    let order: number | null = null;
    if (rest[0] === "^") {
      const digits = rest.slice(1).filter((t) => isDigit(t)).join("");
      if (!digits || rest.slice(1, 1 + digits.length).join("") !== digits || !rest.slice(1, 1 + digits.length).every((t) => t.length === 1)) return false;
      order = parseInt(digits, 10);
      rest = rest.slice(1 + digits.length);
    }
    if (!rest.every((t) => letter(t) || t === "_" || isDigit(t))) return false;
    const target = rest.join("");
    const variables: string[] = [];
    let d = 0;
    while (d < den.length) {
      if (den[d] !== "d" && den[d] !== "\\partial") return false;
      d++;
      let name = "";
      if (d < den.length && greek(den[d])) name = den[d++];
      while (!greek(name.slice(0, 1)) && d < den.length && asciiLetter(den[d]) && den[d] !== "d") name += den[d++];
      if (d + 1 < den.length && den[d] === "_") {
        name += "_" + den[d + 1];
        d += 2;
      }
      if (!name) return false;
      let times = 1;
      if (d < den.length && den[d] === "^") {
        let digits = "";
        d++;
        while (d < den.length && isDigit(den[d])) digits += den[d++];
        if (!digits) return false;
        times = parseInt(digits, 10);
      }
      for (let t = 0; t < times; t++) variables.push(name);
    }
    if (!variables.length || (order !== null && order !== variables.length) || (order === null && variables.length !== 1)) return false;
    this.i = k;
    const names = variables.join(", ");
    if (target) {
      // df/dx: f's derivative, at the values that follow if any
      const args = this.callArgs();
      out.push(`diff(${target}, ${names})` + (args !== null ? `(${args})` : ""));
    } else {
      const inner = this.callArgs();
      out.push(`diff(${inner !== null ? inner : this.term()}, ${names})`);
    }
    return true;
  }

  skipIgnored(): void {
    let tok: string | null;
    while ((tok = this.peek()) !== null && IGNORED_TOKENS.has(tok)) this.i++;
  }

  integral(out: string[]): void {
    let lo: string | null = null;
    let hi: string | null = null;
    this.skipIgnored();
    while (this.peek() === "_" || this.peek() === "^") {
      if (this.take() === "_") lo = this.arg();
      else hi = this.arg();
    }
    if (lo === null || hi === null) throw new LatexError("Give the integral its limits, as in ∫₀¹ x² dx");
    let depth = 0;
    for (let j = this.i; j < this.toks.length; j++) {
      const tok = this.toks[j];
      const end = depth === 0 ? this.differential(j) : null;
      if (end) {
        const body = this.toks.slice(this.i, j);
        if (!body.length) throw new LatexError("The integral has nothing to integrate");
        out.push(`integral(${this.sub(body)}, ${end[0]}, ${lo}, ${hi})`);
        this.i = end[1];
        return;
      }
      depth += INTEGRAL_DEPTH[tok] ?? 0;
      if (depth < 0) break;
    }
    throw new LatexError("End the integral with its variable, as in dx");
  }

  /** [variable, index after it] if a differential (dx, \mathrm{d}x, \differentialD x) starts at j and ends the integral. */
  differential(j: number): [string, number] | null {
    const toks = this.toks;
    let k: number;
    if (toks[j] === "d" || toks[j] === "\\differentialD") k = j + 1;
    else if (toks[j] === "\\mathrm" && toks[j + 1] === "{" && toks[j + 2] === "d" && toks[j + 3] === "}") k = j + 4;
    else return null;
    while (k < toks.length && ["\\,", "\\ ", "\\;", "\\:", "\\!"].includes(toks[k])) k++;
    if (k >= toks.length || !letter(toks[k])) return null;
    let variable = toks[k];
    k++;
    if (k + 1 < toks.length && toks[k] === "_") {
      const [sub, k2] = this.raw(k + 1);
      variable += "_" + sub.join("");
      k = k2;
    }
    if (k < toks.length && !TERM_STOP.has(toks[k]) && !IGNORED_TOKENS.has(toks[k])) return null;
    return [variable, k];
  }

  series(out: string[], cmd: string): void {
    let sub: string[] | null = null;
    let upper: string | null = null;
    this.skipIgnored();
    while (this.peek() === "_" || this.peek() === "^") {
      if (this.take() === "_") [sub, this.i] = this.raw(this.i);
      else upper = this.arg();
    }
    if (!sub || !sub.length || !sub.includes("=") || upper === null) {
      throw new LatexError(`Give the ${cmd === "sum" ? "sum" : "product"} its limits, as in n=1 below and 10 above`);
    }
    const eq = sub.indexOf("=");
    const variable = sub.slice(0, eq).join("");
    if (!new RegExp(`^[${NAME_START.replace("_", "")}][\\p{L}\\p{N}_]*$`, "u").test(variable)) throw new LatexError("The variable below the sign must be a name, as in n=1");
    const lower = this.sub(sub.slice(eq + 1));
    const name = cmd === "sum" ? "sum" : "prod";
    out.push(`${name}(${this.term()}, ${variable}, ${lower}, ${upper})`);
  }

  function(out: string[], name: string): void {
    let power: string | null = null;
    let base: string | null = null;
    while (this.peek() === "^" || this.peek() === "_") {
      if (this.take() === "^") power = this.arg();
      else base = this.arg();
    }
    if ((power === "-1" || power === "(-1)") && Object.hasOwn(INVERSES, name)) {
      name = INVERSES[name];
      power = null;
    }
    const tok = this.peek();
    let inner: string;
    if (tok === "(") {
      this.i++;
      inner = this.group(")");
    } else if (tok === "\\left" && this.peek(1) === "(") {
      this.i++;
      const parts: string[] = [];
      this.command(parts, "left");
      inner = parts[0].slice(1, -1);
    } else {
      // \sin 2x
      const parts: string[] = [];
      let t: string | null;
      while ((t = this.peek()) !== null && !BARE_STOP.has(t)) this.item(parts);
      inner = join(parts);
    }
    const call = base !== null ? `${name}(${inner}, ${base})` : `${name}(${inner})`;
    out.push(power !== null ? `(${call})^(${power})` : call);
  }
}

/** Python's repr() of a str, for error messages. */
function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += "\\x" + cp.toString(16).padStart(2, "0");
    else if (cp < 0x7f || /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(ch)) out += ch;
    else if (cp <= 0xff) out += "\\x" + cp.toString(16).padStart(2, "0");
    else if (cp <= 0xffff) out += "\\u" + cp.toString(16).padStart(4, "0");
    else out += "\\U" + cp.toString(16).padStart(8, "0");
  }
  return out + quote;
}

// -- results ------------------------------------------------------------------------------
const MAX_FRACTION_DIGITS = 12; // longer numerators/denominators aren't worth reading as a fraction
const APPROX_DENOMINATOR = 10_000n; // floats (from functions like sin) shown as fractions only when this simple

/** The value as a fraction worth showing (not a whole number), or null. */
export function fractionOf(value: Num): Q | null {
  let f: Q;
  if (isQ(value)) f = value;
  else if (Number.isFinite(value) && !Number.isInteger(value)) {
    f = limitDenominator(exactQ(value), APPROX_DENOMINATOR);
    if (Math.abs(floatOf(f) - value) > 1e-12 * Math.max(1.0, Math.abs(value))) return null;
  } else return null;
  if (f.d === 1n || f.d.toString().length > MAX_FRACTION_DIGITS || babs(f.n).toString().length > MAX_FRACTION_DIGITS) return null;
  return f;
}

export function fractionLatex(f: Q): string {
  const sign = f.n < 0n ? "-" : "";
  return `${sign}\\frac{${babs(f.n)}}{${f.d}}`;
}

/** LaTeX for a displayed number (formatValue output), e.g. 1.5e+20 → 1.5\times10^{20}. */
export function numberLatex(text: string): string {
  if (text === "∞" || text === "-∞") return text.replace("∞", "\\infty");
  const m = /^(-?[\d.]+)e([+-]?\d+)$/.exec(text);
  if (m) return `${m[1]}\\times10^{${parseInt(m[2], 10)}}`;
  return text;
}
