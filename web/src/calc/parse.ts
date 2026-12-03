// The calculator's expressions are read with Python's expression grammar, as engine.py reads them
// with `ast.parse(mode="eval")`. This is a port of that grammar (by way of Study Reader's Kotlin
// port, Calculator.kt), keeping the node shapes the evaluator matches on: parentheses leave no
// node, `a - b - c` nests to the left, `-2**2` is -(2**2), and valid Python the calculator does not
// evaluate (strings, comparisons outside solve, lists, `x if y else z` …) becomes a node that is
// refused only when it is reached, as engine.py refuses it.
import { PyError, Q, decimalQ, floatRepr, parseDecimal, type Num } from "./num.ts";

export type BinOp = "+" | "-" | "*" | "/" | "//" | "%" | "**";

export type Node =
  /** A number as written (`src`), exact unless it is too large for a float (1e400). */
  | { k: "num"; v: Num; src: string }
  | { k: "name"; id: string }
  | { k: "bin"; op: BinOp; l: Node; r: Node }
  | { k: "un"; neg: boolean; x: Node }
  /** `kws`: the values of keyword arguments, which the calculator never reads. */
  | { k: "call"; f: Node; args: Node[]; kws: Node[] }
  /** A comparison: `ops` between `l` and each of `rs` ("==" is what solve reads). */
  | { k: "cmp"; l: Node; ops: string[]; rs: Node[] }
  /** Valid Python the calculator does not evaluate, with the expressions inside it. */
  | { k: "bad"; kids: Node[] }
  /** `*a`, as a call's argument. */
  | { k: "star"; x: Node };

const bad = (...kids: Node[]): Node => ({ k: "bad", kids });
const isStar = (n: Node) => n.k === "star";

/** A syntax error: the calculator says "Couldn't read that expression". */
export class SyntaxErr extends PyError {}
const syntax = (): never => {
  throw new SyntaxErr("invalid syntax");
};

// ---------------------------------------------------------------- Python's view of text

/** str.isspace */
export function isSpace(cp: number): boolean {
  return (cp >= 0x09 && cp <= 0x0d) || (cp >= 0x1c && cp <= 0x20) || cp === 0x85 || cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000;
}

/** str.strip() */
export function pyStrip(s: string): string {
  const cps = Array.from(s);
  let a = 0;
  let b = cps.length;
  while (a < b && isSpace(cps[a].codePointAt(0) as number)) a++;
  while (b > a && isSpace(cps[b - 1].codePointAt(0) as number)) b--;
  return cps.slice(a, b).join("");
}

// ---------------------------------------------------------------- tokens

type T = "NAME" | "NUMBER" | "STRING" | "OP" | "NEWLINE" | "END";
interface Tok {
  t: T;
  s: string;
  num?: Node;
  kw?: boolean;
  bytes?: boolean;
}

const KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
  "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
  "pass", "raise", "return", "try", "while", "with", "yield",
]); // prettier-ignore
const STRING_PREFIXES = new Set(["r", "u", "b", "br", "rb", "f", "fr", "rf"]);
const OPS3 = new Set(["**=", "//=", ">>=", "<<=", "..."]);
const OPS2 = new Set(["**", "//", "<<", ">>", "<=", ">=", "==", "!=", "->", ":=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@="]);
const OPS1 = "+-*/%@<>=|&^~()[]{},:.;";
const MAX_PAREN_LEVEL = 200;
const MAX_PARSE_DEPTH = 1000;

const isDigitCp = (c: number) => c >= 48 && c <= 57;
const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isIdentStart = (c: number) => isAsciiLetter(c) || c === 95 || c >= 128;
const isIdentChar = (c: number) => isIdentStart(c) || isDigitCp(c);
const ID_START = /^[\p{ID_Start}_]$/u;
const ID_CONTINUE = /^[\p{ID_Continue}]$/u;

function isIdentifier(s: string): boolean {
  const cps = Array.from(s);
  if (!cps.length || !ID_START.test(cps[0])) return false;
  return cps.slice(1).every((c) => ID_CONTINUE.test(c));
}

function digitValue(c: number, radix: number): number {
  let v = -1;
  if (isDigitCp(c)) v = c - 48;
  else if (c >= 97 && c <= 122) v = c - 87;
  else if (c >= 65 && c <= 90) v = c - 55;
  return v >= 0 && v < radix ? v : -1;
}

/** Python's tokenizer, as far as expressions need it. */
class Lexer {
  cps: number[];
  i = 0;
  toks: Tok[] = [];
  brackets: number[] = [];
  constructor(src: string) {
    this.cps = Array.from(src).map((c) => c.codePointAt(0) as number);
  }
  at(k = 0): number {
    return this.i + k < this.cps.length ? this.cps[this.i + k] : -1;
  }
  text(start: number, end: number): string {
    return String.fromCodePoint(...this.cps.slice(start, end));
  }

  lex(): Tok[] {
    for (;;) {
      const c = this.at();
      if (c === -1) break;
      if (c === 32 || c === 9 || c === 12) this.i++;
      else if (c === 35) {
        while (this.at() !== -1 && this.at() !== 10 && this.at() !== 13) this.i++;
      } else if (c === 92) {
        if (this.at(1) === 10) this.i += 2;
        else if (this.at(1) === 13) {
          this.i += 2;
          if (this.at() === 10) this.i++;
        } else syntax();
      } else if (c === 10 || c === 13) {
        this.i++;
        if (c === 13 && this.at() === 10) this.i++;
        if (!this.brackets.length && this.toks.length && this.toks[this.toks.length - 1].t !== "NEWLINE") this.toks.push({ t: "NEWLINE", s: "" });
      } else if (c === 0) syntax();
      else if (isDigitCp(c) || (c === 46 && isDigitCp(this.at(1)))) this.number();
      else if (isIdentStart(c)) this.nameOrString();
      else if (c === 34 || c === 39) this.string(false);
      else this.op();
    }
    if (this.brackets.length) syntax();
    this.toks.push({ t: "END", s: "" });
    return this.toks;
  }

  lookahead(s: string): boolean {
    for (let k = 0; k < s.length; k++) if (this.at(1 + k) !== s.charCodeAt(k)) return false;
    return true;
  }

  /** verify_end_of_number: a literal can't run into a name, except a keyword like `1if`. */
  verifyEnd(): void {
    const c = this.at();
    let keyword = false;
    if (c === 97) keyword = this.lookahead("nd");
    else if (c === 101) keyword = this.lookahead("lse");
    else if (c === 102) keyword = this.lookahead("or");
    else if (c === 105) keyword = this.at(1) === 102 || this.at(1) === 110 || this.at(1) === 115;
    else if (c === 111) keyword = this.lookahead("r");
    else if (c === 110) keyword = this.lookahead("ot");
    if (!keyword && c >= 0 && c <= 127 && isIdentChar(c)) syntax();
  }

  decimalTail(): void {
    while (isDigitCp(this.at())) this.i++;
    while (this.at() === 95) {
      this.i++;
      if (!isDigitCp(this.at())) syntax();
      while (isDigitCp(this.at())) this.i++;
    }
  }

  number(): void {
    const start = this.i;
    const radixChar = this.at(1) | 0x20;
    if (this.at() === 48 && (radixChar === 120 || radixChar === 111 || radixChar === 98)) {
      const radix = radixChar === 120 ? 16 : radixChar === 111 ? 8 : 2;
      this.i += 2;
      do {
        if (this.at() === 95) this.i++;
        if (digitValue(this.at(), radix) < 0) syntax();
        while (digitValue(this.at(), radix) >= 0) this.i++;
      } while (this.at() === 95);
      this.verifyEnd();
      const digits = this.text(start + 2, this.i).replace(/_/g, "");
      const prefix = radix === 16 ? "0x" : radix === 8 ? "0o" : "0b";
      this.toks.push({ t: "NUMBER", s: "", num: { k: "num", v: Q.of(BigInt(prefix + digits)), src: this.text(start, this.i) } });
      return;
    }
    let isFloat = false;
    if (this.at() === 46) {
      this.i++;
      isFloat = true;
      this.decimalTail();
    } else if (this.at() === 48) {
      for (;;) {
        if (this.at() === 95) {
          this.i++;
          if (!isDigitCp(this.at())) syntax();
        }
        if (this.at() !== 48) break;
        this.i++;
      }
      let nonzero = false;
      if (isDigitCp(this.at())) {
        nonzero = true;
        this.decimalTail();
      }
      const c = this.at();
      if (c === 46) {
        this.i++;
        isFloat = true;
        if (isDigitCp(this.at())) this.decimalTail();
      } else if (nonzero && c !== 101 && c !== 69 && c !== 106 && c !== 74) syntax(); // leading zeros
    } else {
      this.decimalTail();
      if (this.at() === 46) {
        this.i++;
        isFloat = true;
        if (isDigitCp(this.at())) this.decimalTail();
      }
    }
    if (this.at() === 101 || this.at() === 69) {
      const ePos = this.i;
      this.i++;
      if (this.at() === 43 || this.at() === 45) {
        this.i++;
        if (!isDigitCp(this.at())) syntax();
        this.decimalTail();
        isFloat = true;
      } else if (isDigitCp(this.at())) {
        this.decimalTail();
        isFloat = true;
      } else {
        this.i = ePos;
        this.verifyEnd();
        this.emitNumber(start, isFloat, false);
        return;
      }
    }
    if (this.at() === 106 || this.at() === 74) {
      this.i++;
      this.verifyEnd();
      this.emitNumber(start, isFloat, true);
      return;
    }
    this.verifyEnd();
    this.emitNumber(start, isFloat, false);
  }

  emitNumber(start: number, isFloat: boolean, imaginary: boolean): void {
    const text = this.text(start, this.i).replace(/_/g, "");
    const src = this.text(start, this.i);
    let node: Node;
    if (imaginary) node = bad();
    else if (isFloat) {
      const v = Number(text);
      // The decimal as written, as Fraction(repr(v)) reads it: 0.1 is exactly 1/10.
      node = { k: "num", v: Number.isFinite(v) ? decimalQ(v) : v, src };
    } else {
      if (text.length > 4300) syntax(); // Python's limit on converting digits to an int
      node = { k: "num", v: parseDecimal(text), src };
    }
    this.toks.push({ t: "NUMBER", s: text, num: node });
  }

  nameOrString(): void {
    const start = this.i;
    while (isIdentChar(this.at())) this.i++;
    const raw = this.text(start, this.i);
    if ((this.at() === 34 || this.at() === 39) && STRING_PREFIXES.has(raw.toLowerCase())) {
      this.string(raw.toLowerCase().includes("b"));
      return;
    }
    let id = raw;
    if (/[^\x00-\x7f]/.test(raw)) {
      // checked as written (x² is not a name), then normalised (ｘ is x)
      if (!isIdentifier(raw)) syntax();
      id = raw.normalize("NFKC");
    }
    this.toks.push({ t: "NAME", s: id, kw: KEYWORDS.has(raw) });
  }

  string(bytes: boolean): void {
    const q = this.at();
    const triple = this.at(1) === q && this.at(2) === q;
    this.i += triple ? 3 : 1;
    for (;;) {
      const c = this.at();
      if (c === -1) syntax();
      if (c === 92) {
        if (this.at(1) === -1) syntax();
        this.i += 2;
        continue;
      }
      if (!triple && (c === 10 || c === 13)) syntax();
      if (c === q && (!triple || (this.at(1) === q && this.at(2) === q))) {
        this.i += triple ? 3 : 1;
        break;
      }
      if (bytes && c >= 128) syntax();
      this.i++;
    }
    this.toks.push({ t: "STRING", s: "", bytes });
  }

  op(): void {
    const take = (n: number): string => {
      let out = "";
      for (let k = 0; k < n; k++) {
        const c = this.at(k);
        if (c === -1) return "";
        out += String.fromCodePoint(c);
      }
      return out;
    };
    let s: string;
    if (OPS3.has(take(3))) s = take(3);
    else if (OPS2.has(take(2))) s = take(2);
    else if (this.at() >= 0 && this.at() <= 127 && OPS1.includes(String.fromCharCode(this.at()))) s = take(1);
    else return syntax();
    if (s === "(" || s === "[" || s === "{") {
      if (this.brackets.length >= MAX_PAREN_LEVEL) syntax();
      this.brackets.push(this.at());
    } else if (s === ")" || s === "]" || s === "}") {
      if (!this.brackets.length) syntax();
      const open = this.brackets.pop();
      const expected = open === 40 ? ")" : open === 91 ? "]" : "}";
      if (s !== expected) syntax();
    }
    this.i += s.length;
    this.toks.push({ t: "OP", s });
  }
}

// ---------------------------------------------------------------- the grammar

const COMPARE_OPS = new Set(["<", ">", "==", ">=", "<=", "!="]);

class Parser {
  p = 0;
  depth = 0;
  readonly toks: Tok[];
  constructor(toks: Tok[]) {
    this.toks = toks;
  }

  peek(k = 0): Tok {
    return this.toks[Math.min(this.p + k, this.toks.length - 1)];
  }
  isOp(s: string, k = 0): boolean {
    const t = this.peek(k);
    return t.t === "OP" && t.s === s;
  }
  isKw(s: string, k = 0): boolean {
    const t = this.peek(k);
    return t.t === "NAME" && !!t.kw && t.s === s;
  }
  isName(k = 0): boolean {
    const t = this.peek(k);
    return t.t === "NAME" && !t.kw;
  }
  expectOp(s: string): void {
    if (!this.isOp(s)) syntax();
    this.p++;
  }
  expectKw(s: string): void {
    if (!this.isKw(s)) syntax();
    this.p++;
  }
  nested<R>(f: () => R): R {
    if (++this.depth > MAX_PARSE_DEPTH) syntax();
    try {
      return f();
    } finally {
      this.depth--;
    }
  }

  parse(): Node {
    const node = this.expressions();
    while (this.peek().t === "NEWLINE") this.p++;
    if (this.peek().t !== "END") syntax();
    return node;
  }

  atEnd(): boolean {
    return this.peek().t === "END" || this.peek().t === "NEWLINE";
  }

  expressions(): Node {
    const first = this.starOrExpression();
    if (!this.isOp(",")) {
      if (isStar(first)) syntax();
      return first;
    }
    const items = [first];
    while (this.isOp(",")) {
      this.p++;
      if (this.atEnd()) break;
      items.push(this.starOrExpression());
    }
    return bad(...items);
  }

  starOrExpression(): Node {
    if (this.isOp("*")) {
      this.p++;
      return { k: "star", x: this.bitOr() };
    }
    return this.expression();
  }

  starOrNamed(): Node {
    if (this.isOp("*")) {
      this.p++;
      return { k: "star", x: this.bitOr() };
    }
    return this.namedExpression();
  }

  expression(): Node {
    return this.nested(() => {
      if (this.isKw("lambda")) return bad(this.lambdef());
      const d = this.disjunction();
      if (this.isKw("if")) {
        this.p++;
        const test = this.disjunction();
        this.expectKw("else");
        return bad(test, d, this.expression());
      }
      return d;
    });
  }

  namedExpression(): Node {
    if (this.isName() && this.isOp(":=", 1)) {
      const target: Node = { k: "name", id: this.peek().s };
      this.p += 2;
      return bad(target, this.expression());
    }
    return this.expression();
  }

  lambdef(): Node {
    this.p++;
    let level = 0;
    for (;;) {
      const t = this.peek();
      if (t.t === "END") syntax();
      if (t.t === "OP") {
        if (t.s === "(" || t.s === "[" || t.s === "{") level++;
        else if (t.s === ")" || t.s === "]" || t.s === "}") level--;
        else if (t.s === ":" && level === 0) break;
      }
      this.p++;
    }
    this.p++;
    return this.expression();
  }

  disjunction(): Node {
    const a = this.conjunction();
    if (!this.isKw("or")) return a;
    const items = [a];
    while (this.isKw("or")) {
      this.p++;
      items.push(this.conjunction());
    }
    return bad(...items);
  }

  conjunction(): Node {
    const a = this.inversion();
    if (!this.isKw("and")) return a;
    const items = [a];
    while (this.isKw("and")) {
      this.p++;
      items.push(this.inversion());
    }
    return bad(...items);
  }

  inversion(): Node {
    return this.nested(() => {
      if (this.isKw("not")) {
        this.p++;
        return bad(this.inversion());
      }
      return this.comparison();
    });
  }

  comparison(): Node {
    const a = this.bitOr();
    const ops: string[] = [];
    const rs: Node[] = [];
    for (;;) {
      const t = this.peek();
      let op: string;
      if (t.t === "OP" && COMPARE_OPS.has(t.s)) {
        op = t.s;
        this.p++;
      } else if (this.isKw("in")) {
        op = "in";
        this.p++;
      } else if (this.isKw("not") && this.isKw("in", 1)) {
        op = "not in";
        this.p += 2;
      } else if (this.isKw("is")) {
        this.p++;
        op = "is";
        if (this.isKw("not")) {
          this.p++;
          op = "is not";
        }
      } else break;
      ops.push(op);
      rs.push(this.bitOr());
    }
    return ops.length ? { k: "cmp", l: a, ops, rs } : a;
  }

  binaryChain(ops: string[], next: () => Node): Node {
    const a = next();
    const is = () => this.peek().t === "OP" && ops.includes(this.peek().s);
    if (!is()) return a;
    let out = a;
    while (is()) {
      this.p++;
      out = bad(out, next());
    }
    return out;
  }

  bitOr(): Node {
    return this.binaryChain(["|"], () => this.bitXor());
  }
  bitXor(): Node {
    return this.binaryChain(["^"], () => this.bitAnd());
  }
  bitAnd(): Node {
    return this.binaryChain(["&"], () => this.shift());
  }
  shift(): Node {
    return this.binaryChain(["<<", ">>"], () => this.sum());
  }

  sum(): Node {
    let a = this.term();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.peek().s as BinOp;
      this.p++;
      a = { k: "bin", op, l: a, r: this.term() };
    }
    return a;
  }

  term(): Node {
    let a = this.factor();
    while (this.peek().t === "OP" && ["*", "/", "//", "%", "@"].includes(this.peek().s)) {
      const op = this.peek().s;
      this.p++;
      const b = this.factor();
      a = op === "@" ? bad(a, b) : { k: "bin", op: op as BinOp, l: a, r: b };
    }
    return a;
  }

  factor(): Node {
    return this.nested((): Node => {
      if (this.isOp("+") || this.isOp("-")) {
        const negate = this.isOp("-");
        this.p++;
        return { k: "un", neg: negate, x: this.factor() };
      }
      if (this.isOp("~")) {
        this.p++;
        return bad(this.factor());
      }
      return this.power();
    });
  }

  power(): Node {
    const a = this.awaitPrimary();
    if (this.isOp("**")) {
      this.p++;
      return { k: "bin", op: "**", l: a, r: this.factor() };
    }
    return a;
  }

  awaitPrimary(): Node {
    if (this.isKw("await")) {
      this.p++;
      return bad(this.primary());
    }
    return this.primary();
  }

  primary(): Node {
    let a = this.atom();
    for (;;) {
      if (this.isOp(".")) {
        this.p++;
        if (!this.isName()) syntax();
        this.p++;
        a = bad(a);
      } else if (this.isOp("(")) {
        this.p++;
        const call = this.arguments();
        this.expectOp(")");
        a = { k: "call", f: a, args: call.args, kws: call.kws };
      } else if (this.isOp("[")) {
        this.p++;
        const items = this.slices();
        this.expectOp("]");
        a = bad(a, ...items);
      } else return a;
    }
  }

  atom(): Node {
    const t = this.peek();
    if (t.t === "NAME") {
      if (!t.kw) {
        this.p++;
        return { k: "name", id: t.s };
      }
      if (t.s === "True" || t.s === "False" || t.s === "None") {
        this.p++;
        return bad();
      }
      return syntax();
    }
    if (t.t === "NUMBER") {
      this.p++;
      return t.num as Node;
    }
    if (t.t === "STRING") {
      const bytes = t.bytes;
      while (this.peek().t === "STRING") {
        if (this.peek().bytes !== bytes) syntax(); // can't mix bytes and str literals
        this.p++;
      }
      return bad();
    }
    if (t.t === "OP") {
      if (t.s === "...") {
        this.p++;
        return bad();
      }
      if (t.s === "(") return this.paren();
      if (t.s === "[") return this.list();
      if (t.s === "{") return this.dict();
    }
    return syntax();
  }

  isComprehension(): boolean {
    return this.isKw("for") || this.isKw("async");
  }

  paren(): Node {
    this.p++;
    if (this.isOp(")")) {
      this.p++;
      return bad();
    }
    if (this.isKw("yield")) {
      const items = this.yieldExpr();
      this.expectOp(")");
      return bad(...items);
    }
    const first = this.starOrNamed();
    if (this.isComprehension()) {
      const items = this.comprehension();
      this.expectOp(")");
      return bad(first, ...items);
    }
    if (this.isOp(",")) {
      const items = [first];
      while (this.isOp(",")) {
        this.p++;
        if (this.isOp(")")) break;
        items.push(this.starOrNamed());
      }
      this.expectOp(")");
      return bad(...items);
    }
    this.expectOp(")");
    if (isStar(first)) syntax();
    return first;
  }

  list(): Node {
    this.p++;
    if (this.isOp("]")) {
      this.p++;
      return bad();
    }
    const items = [this.starOrNamed()];
    if (this.isComprehension()) items.push(...this.comprehension());
    else {
      while (this.isOp(",")) {
        this.p++;
        if (this.isOp("]")) break;
        items.push(this.starOrNamed());
      }
    }
    this.expectOp("]");
    return bad(...items);
  }

  dict(): Node {
    this.p++;
    if (this.isOp("}")) {
      this.p++;
      return bad();
    }
    if (this.isOp("**")) {
      this.p++;
      const items = [this.bitOr()];
      items.push(...this.dictRest());
      return bad(...items);
    }
    const first = this.starOrNamed();
    if (this.isOp(":") && !isStar(first)) {
      this.p++;
      const items = [first, this.expression()];
      if (this.isComprehension()) {
        items.push(...this.comprehension());
        this.expectOp("}");
      } else items.push(...this.dictRest());
      return bad(...items);
    }
    const items = [first];
    if (this.isComprehension()) items.push(...this.comprehension());
    else {
      while (this.isOp(",")) {
        this.p++;
        if (this.isOp("}")) break;
        items.push(this.starOrNamed());
      }
    }
    this.expectOp("}");
    return bad(...items);
  }

  dictRest(): Node[] {
    const items: Node[] = [];
    while (this.isOp(",")) {
      this.p++;
      if (this.isOp("}")) break;
      if (this.isOp("**")) {
        this.p++;
        items.push(this.bitOr());
      } else {
        items.push(this.expression());
        this.expectOp(":");
        items.push(this.expression());
      }
    }
    this.expectOp("}");
    return items;
  }

  arguments(): { args: Node[]; kws: Node[] } {
    const args: Node[] = [];
    const kws: Node[] = [];
    if (this.isOp(")")) return { args, kws };
    let seenKeyword = false;
    let seenDoubleStar = false;
    let generator = false;
    let count = 0;
    for (;;) {
      count++;
      if (this.isOp("*")) {
        if (seenDoubleStar) syntax();
        this.p++;
        args.push({ k: "star", x: this.expression() });
      } else if (this.isOp("**")) {
        this.p++;
        kws.push(this.expression());
        seenDoubleStar = true;
      } else if (this.isName() && this.isOp("=", 1)) {
        this.p += 2;
        kws.push(this.expression());
        seenKeyword = true;
      } else {
        const e = this.namedExpression();
        if (this.isComprehension()) {
          args.push(bad(e, ...this.comprehension()));
          generator = true;
        } else args.push(e);
        if (seenKeyword || seenDoubleStar) syntax(); // a positional argument after a keyword one
      }
      if (!this.isOp(",")) break;
      this.p++;
      if (this.isOp(")")) break;
    }
    if (generator && count > 1) syntax();
    return { args, kws };
  }

  slices(): Node[] {
    const items = this.sliceItem();
    while (this.isOp(",")) {
      this.p++;
      if (this.isOp("]")) break;
      items.push(...this.sliceItem());
    }
    return items;
  }

  sliceItem(): Node[] {
    const items: Node[] = [];
    if (this.isOp("*")) {
      this.p++;
      items.push(this.bitOr());
      return items;
    }
    if (!this.isOp(":")) items.push(this.namedExpression());
    if (this.isOp(":")) {
      this.p++;
      if (!this.isOp(":") && !this.isOp(",") && !this.isOp("]")) items.push(this.expression());
      if (this.isOp(":")) {
        this.p++;
        if (!this.isOp(",") && !this.isOp("]")) items.push(this.expression());
      }
    }
    return items;
  }

  comprehension(): Node[] {
    const items: Node[] = [];
    do {
      if (this.isKw("async")) this.p++;
      this.expectKw("for");
      if (this.isOp("*")) this.p++;
      items.push(this.bitOr());
      while (this.isOp(",")) {
        this.p++;
        if (this.isKw("in")) break;
        if (this.isOp("*")) this.p++;
        items.push(this.bitOr());
      }
      this.expectKw("in");
      items.push(this.disjunction());
      while (this.isKw("if")) {
        this.p++;
        items.push(this.disjunction());
      }
    } while (this.isComprehension());
    return items;
  }

  yieldExpr(): Node[] {
    const items: Node[] = [];
    this.p++;
    if (this.isKw("from")) {
      this.p++;
      items.push(this.expression());
    } else if (!this.isOp(")")) {
      items.push(this.starOrExpression());
      while (this.isOp(",")) {
        this.p++;
        if (this.isOp(")")) break;
        items.push(this.starOrExpression());
      }
    }
    return items;
  }
}

/** The expression tree of `text`, read as Python's ast.parse(text, mode="eval") reads it. Raises SyntaxErr. */
export function parsePython(text: string): Node {
  return new Parser(new Lexer(text).lex()).parse();
}

/** The children of a node, in the order Python's ast.iter_child_nodes gives them. */
export function children(node: Node): Node[] {
  switch (node.k) {
    case "bin":
      return [node.l, node.r];
    case "un":
      return [node.x];
    case "call":
      return [node.f, ...node.args, ...node.kws];
    case "cmp":
      return [node.l, ...node.rs];
    case "bad":
      return node.kids;
    case "star":
      return [node.x];
    default:
      return [];
  }
}

/** All the nodes of a tree, breadth first, as Python's ast.walk visits them. */
export function* walk(node: Node): Generator<Node> {
  const queue = [node];
  for (let i = 0; i < queue.length; i++) {
    yield queue[i];
    queue.push(...children(queue[i]));
  }
}

/** A stable text for a tree (ast.dump), for caching. */
export function dump(node: Node): string {
  switch (node.k) {
    case "num":
      return typeof node.v === "number" ? `f${node.v}` : `${node.v.n}/${node.v.d}`;
    case "name":
      return node.id;
    case "bin":
      return `(${dump(node.l)}${node.op}${dump(node.r)})`;
    case "un":
      return `(${node.neg ? "-" : "+"}${dump(node.x)})`;
    case "call":
      return `${dump(node.f)}(${node.args.map(dump).join(",")}${node.kws.length ? ",**" : ""})`;
    case "cmp":
      return `cmp(${dump(node.l)}${node.ops.map((o, i) => o + dump(node.rs[i])).join("")})`;
    case "bad":
      return `?(${node.kids.map(dump).join(",")})`;
    case "star":
      return `*${dump(node.x)}`;
  }
}

// ---------------------------------------------------------------- back to text

const PREC: Record<string, number> = { "+": 2, "-": 2, "*": 3, "/": 3, "//": 3, "%": 3, "**": 5 };
const FACTOR = 4;
const ATOM = 7;

/** A number as Python's ast.unparse writes the constant: repr of its value. */
function constantText(node: { v: Num; src: string }): string {
  const src = node.src.replace(/_/g, "");
  const isInt = /^0[xXoObB]/.test(src) || !/[.eEjJ]/.test(src);
  if (isInt && typeof node.v !== "number") return node.v.n.toString();
  const v = Number(src);
  return Number.isFinite(v) ? floatRepr(v) : "1e309";
}

/** The expression written back as Python's ast.unparse writes it. */
export function unparse(node: Node, prec = 0): string {
  switch (node.k) {
    case "num":
      return constantText(node);
    case "name":
      return node.id;
    case "bin": {
      const p = PREC[node.op];
      const [lp, rp] = node.op === "**" ? [p + 1, p] : [p, p + 1];
      const text = `${unparse(node.l, lp)} ${node.op} ${unparse(node.r, rp)}`;
      return p < prec ? `(${text})` : text;
    }
    case "un": {
      const text = `${node.neg ? "-" : "+"}${unparse(node.x, FACTOR)}`;
      return FACTOR < prec ? `(${text})` : text;
    }
    case "call":
      return `${unparse(node.f, ATOM)}(${node.args.map((a) => unparse(a)).join(", ")})`;
    case "cmp": {
      const text = unparse(node.l, 2) + node.ops.map((o, i) => ` ${o} ${unparse(node.rs[i], 2)}`).join("");
      return 1 < prec ? `(${text})` : text;
    }
    case "star":
      return `*${unparse(node.x, 2)}`;
    case "bad":
      return "…";
  }
}
