// The part of Margin's text handling that the Kindle app shares with the web app, run on the device by a small
// JavaScript interpreter (app/core.go) with no browser: Markdown to a flat list of blocks (the web app's own
// rules, web/src/lib/markdown.ts), and TeX to outlines. Everything returns JSON; nothing here draws.
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import remarkRehype from "remark-rehype";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";
import { FIGURE_HREF, linkFigures } from "../../web/src/lib/figureRefs";
import { CalcError, Calculator, Fn, Formula, Roots, formatValue, nameLatex } from "../../web/src/calc/engine";
import { LatexError, fractionLatex, fractionOf, numberLatex } from "../../web/src/calc/latex";
import { PRIME } from "../../web/src/calc/names";
import { OFF, offHere, stored } from "../../web/src/calc/rows";
import { normaliseMath, richSchema, richUrl } from "../../web/src/lib/markdown";

// ---------- Markdown ----------

interface Run {
  /** Text; or a formula (`tex`), an image (`img`) or a line break (`br`). */
  s?: string;
  tex?: string;
  img?: string;
  br?: 1;
  b?: 1;
  i?: 1;
  u?: 1;
  code?: 1;
  /** 1 superscript, -1 subscript */
  sup?: number;
  /** A figure's key ("11.5"), when the text names one that can be shown. */
  fig?: string;
}
interface Block {
  k: "p" | "h" | "math" | "code" | "table" | "hr";
  runs?: Run[];
  tex?: string;
  /** Heading level, list and quote depth, a list item's bullet or number. */
  level?: number;
  depth?: number;
  quote?: number;
  mark?: string;
  centre?: 1;
  rows?: Run[][][];
}
interface Node {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

const plain = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkRehype);
const rich = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkBreaks)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw)
  .use(rehypeSanitize, richSchema as never);

const INLINE = new Set("a b i u s em strong small big mark sub sup code kbd samp var span br wbr font ruby rt rp abbr cite q del ins img input".split(" "));
const classes = (n: Node) => ([] as unknown[]).concat(n.properties?.className ?? []).map(String);
const textOf = (n: Node): string => n.value ?? (n.children ?? []).map(textOf).join("");

/** Undo what the web app writes for KaTeX alone. */
const forMathJax = (tex: string) => tex.replace(/\\text\{\\textdollar\}/g, "\\$").replace(/\\htmlClass(?=\s*\{)/g, "\\class");

function inline(nodes: Node[], style: Run, out: Run[]): void {
  for (const n of nodes) {
    if (n.type === "text") {
      const s = (n.value ?? "").replace(/\s+/g, " ");
      if (s) out.push({ ...style, s });
      continue;
    }
    if (n.type !== "element") continue;
    const cls = classes(n);
    if (cls.includes("math-inline") || cls.includes("math-display")) {
      out.push({ tex: forMathJax(textOf(n)) });
      continue;
    }
    const kids = n.children ?? [];
    switch (n.tagName) {
      case "br":
        out.push({ br: 1 });
        break;
      case "img":
        if (n.properties?.src) out.push({ img: richUrl(String(n.properties.src), "src") });
        break;
      case "b":
      case "strong":
      case "mark":
      case "th":
        inline(kids, { ...style, b: 1 }, out);
        break;
      case "i":
      case "em":
      case "var":
      case "cite":
        inline(kids, { ...style, i: 1 }, out);
        break;
      case "u":
      case "ins":
        inline(kids, { ...style, u: 1 }, out);
        break;
      case "code":
      case "kbd":
      case "samp":
        inline(kids, { ...style, code: 1 }, out);
        break;
      case "sup":
        inline(kids, { ...style, sup: 1 }, out);
        break;
      case "sub":
        inline(kids, { ...style, sup: -1 }, out);
        break;
      case "a": {
        const href = String(n.properties?.href ?? "");
        inline(kids, href.startsWith(FIGURE_HREF) ? { ...style, fig: href.slice(FIGURE_HREF.length) } : style, out);
        break;
      }
      case "span":
        inline(kids, cls.includes("cloze") ? { ...style, b: 1 } : style, out);
        break;
      case "input": // a task list's box
        out.push({ ...style, s: n.properties?.checked ? "☑ " : "☐ " });
        break;
      default:
        inline(kids, style, out);
    }
  }
}

interface Where {
  depth: number;
  quote: number;
  mark?: string;
  centre?: 1;
}

function blocks(nodes: Node[], at: Where, out: Block[]): void {
  let pending: Node[] = [];
  const base = () => {
    const b: Partial<Block> = {};
    if (at.depth) b.depth = at.depth;
    if (at.quote) b.quote = at.quote;
    if (at.centre) b.centre = 1;
    if (at.mark) {
      b.mark = at.mark;
      at.mark = undefined; // only an item's first block carries it
    }
    return b;
  };
  const flush = () => {
    const runs: Run[] = [];
    inline(pending, {}, runs);
    pending = [];
    if (runs.some((r) => r.tex !== undefined || r.img || (r.s ?? "").trim())) out.push({ k: "p", ...base(), runs });
  };
  for (const n of nodes) {
    if (n.type === "text" || (n.type === "element" && INLINE.has(n.tagName ?? ""))) {
      pending.push(n);
      continue;
    }
    if (n.type !== "element") continue;
    flush();
    const tag = n.tagName ?? "";
    const kids = n.children ?? [];
    const centre = n.tagName === "center" || n.properties?.align === "center" || /text-align:\s*center/.test(String(n.properties?.style ?? "")) ? 1 : at.centre;
    const only = kids.length === 1 ? kids[0] : null;
    if (tag === "pre") {
      if (only && classes(only).includes("math-display")) out.push({ k: "math", ...base(), tex: forMathJax(textOf(only).trim()) });
      else out.push({ k: "code", ...base(), runs: textOf(n).replace(/\n$/, "").split("\n").map((s) => ({ s, code: 1 as const })) });
    } else if (/^h[1-6]$/.test(tag)) {
      const runs: Run[] = [];
      inline(kids, {}, runs);
      out.push({ k: "h", ...base(), level: Number(tag[1]), runs });
    } else if (tag === "hr") out.push({ k: "hr" });
    else if (tag === "ul" || tag === "ol") {
      let i = Number(n.properties?.start ?? 1);
      for (const li of kids) if (li.type === "element") blocks(li.children ?? [], { ...at, depth: at.depth + 1, mark: tag === "ol" ? `${i++}.` : "•", centre: undefined }, out);
    } else if (tag === "blockquote") blocks(kids, { ...at, quote: at.quote + 1 }, out);
    else if (tag === "table") {
      const rows: Run[][][] = [];
      const walk = (x: Node) => {
        if (x.tagName === "tr")
          rows.push(
            (x.children ?? [])
              .filter((c) => c.tagName === "td" || c.tagName === "th")
              .map((c) => {
                const r: Run[] = [];
                inline([c.tagName === "th" ? c : { ...c, tagName: "span", properties: {} }], {}, r);
                return r;
              }),
          );
        else (x.children ?? []).forEach(walk);
      };
      walk(n);
      if (rows.length) out.push({ k: "table", ...base(), rows });
    } else blocks(kids, { ...at, centre }, out);
  }
  flush();
}

/** Markdown to blocks. figs: the figure numbers the text may link to; html: a card's text (sanitized HTML). */
function markdown(md: string, html: boolean, figs: string[]): string {
  const has = new Set(figs);
  const src = normaliseMath(has.size ? linkFigures(md, (k) => has.has(k)) : md);
  const p = (html ? rich : plain) as typeof plain;
  const out: Block[] = [];
  blocks(((p.runSync(p.parse(src)) as unknown as Node).children ?? []) as Node[], { depth: 0, quote: 0 }, out);
  return JSON.stringify(out);
}

// ---------- TeX ----------

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const doc = mathjax.document("", { InputJax: new TeX({ packages: AllPackages.filter((p) => p !== "bussproofs"), formatError: (_: unknown, e: Error) => { throw e; } }), OutputJax: new SVG({ fontCache: "none" }) });

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];

function transform(t: string): Matrix {
  let m: Matrix = [1, 0, 0, 1, 0, 0];
  for (const [, fn, args] of t.matchAll(/(\w+)\(([^)]*)\)/g)) {
    const a = args.split(/[\s,]+/).filter(Boolean).map(Number);
    if (fn === "translate") m = mul(m, [1, 0, 0, 1, a[0], a[1] ?? 0]);
    else if (fn === "scale") m = mul(m, [a[0], 0, 0, a[1] ?? a[0], 0, 0]);
    else if (fn === "matrix") m = mul(m, a as unknown as Matrix);
    else if (fn === "rotate") {
      const r = (a[0] * Math.PI) / 180;
      m = mul(m, [1, 0, 0, 1, a[1] ?? 0, a[2] ?? 0]);
      m = mul(m, [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]);
      m = mul(m, [1, 0, 0, 1, -(a[1] ?? 0), -(a[2] ?? 0)]);
    }
  }
  return m;
}

interface Op {
  m: Matrix;
  /** An outline, a box (x, y, w, h), or text no font of MathJax's has (its size in thousandths of an em). */
  p?: string;
  r?: number[];
  t?: string;
  /** Only what falls inside this box (x0, y0, x1, y1, in the picture's units) is drawn. */
  c?: number[];
}

/** TeX as outlines in thousandths of an em, y down from the baseline: {w, h (above), d (below), ops}, or {err}. */
function tex(src: string, display: boolean): string {
  try {
    const root = adaptor.firstChild(doc.convert(src, { display, em: 16, ex: 8, containerWidth: 80 * 16 })) as never;
    const box = String(adaptor.getAttribute(root, "viewBox")).split(" ").map(Number);
    const ops: Op[] = [];
    const num = (n: never, a: string) => parseFloat(adaptor.getAttribute(n, a) || "0") || 0;
    const walk = (n: never, m: Matrix, clip?: number[]) => {
      const kind = adaptor.kind(n);
      if (kind.startsWith("#")) return;
      const t = adaptor.getAttribute(n, "transform");
      if (t) m = mul(m, transform(t));
      if (kind === "path") {
        const d = adaptor.getAttribute(n, "d");
        if (d) ops.push({ m, p: d, c: clip });
      } else if (kind === "rect") {
        // A box drawn as an outline or left empty (\bbox, \boxed's frame) is four thin sides.
        const [x, y, w, h] = ["x", "y", "width", "height"].map((a) => num(n, a));
        if (adaptor.getAttribute(n, "fill") === "none") {
          const s = num(n, "stroke-width") || 60;
          for (const r of [[x, y, w, s], [x, y + h - s, w, s], [x, y, s, h], [x + w - s, y, s, h]]) ops.push({ m, r, c: clip });
        } else if (w && h && adaptor.getAttribute(n, "data-hitbox") !== "true") ops.push({ m, r: [x, y, w, h], c: clip });
      } else if (kind === "line") {
        const [x1, y1, x2, y2] = ["x1", "y1", "x2", "y2"].map((a) => num(n, a));
        const s = (num(n, "stroke-width") || 60) / 2;
        const len = Math.hypot(x2 - x1, y2 - y1) || 1;
        const [nx, ny] = [(-(y2 - y1) / len) * s, ((x2 - x1) / len) * s];
        ops.push({ m, p: `M${x1 + nx} ${y1 + ny}L${x2 + nx} ${y2 + ny}L${x2 - nx} ${y2 - ny}L${x1 - nx} ${y1 - ny}Z`, c: clip });
      } else if (kind === "text") ops.push({ m, t: adaptor.textContent(n), c: clip });
      else {
        if (kind === "svg" && n !== root) {
          const vb = String(adaptor.getAttribute(n, "viewBox") || "").split(" ").map(Number);
          const [x, y, w, h] = ["x", "y", "width", "height"].map((a) => num(n, a));
          const at = [0, 0].map((_, i) => [m[0] * (x + i * w) + m[2] * (y + i * h) + m[4], m[1] * (x + i * w) + m[3] * (y + i * h) + m[5]]);
          clip = [Math.min(at[0][0], at[1][0]), Math.min(at[0][1], at[1][1]), Math.max(at[0][0], at[1][0]), Math.max(at[0][1], at[1][1])];
          if (vb.length === 4) m = mul(m, [w / (vb[2] || 1), 0, 0, h / (vb[3] || 1), x - (vb[0] * w) / (vb[2] || 1), y - (vb[1] * h) / (vb[3] || 1)]);
        }
        for (const c of adaptor.childNodes(n)) walk(c as never, m, clip);
      }
    };
    walk(root, [1, 0, 0, 1, 0, 0]);
    return JSON.stringify({ x: box[0], w: box[2], h: -box[1], d: box[3] + box[1], ops });
  } catch (e) {
    return JSON.stringify({ err: String((e as Error).message ?? e) });
  }
}

// ---------- the calculator ----------

const calcs = new Map<number, Calculator>(); // one per book, as in the web app; 0 for questions of no book

function calculator(book: number, degrees: boolean): Calculator {
  let c = calcs.get(book);
  if (!c) calcs.set(book, (c = new Calculator()));
  c.degrees = degrees;
  return c;
}

/** What is typed as on paper, written out for the engine: 2x, 3(4 + 1), 10!, f'(2). (On the web the line is typed as
 * mathematics and calc/latex.ts does this.) */
function writtenOut(line: string): string {
  const tokens = line.replace(/√/g, "sqrt").match(/\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+|[\p{L}_][\p{L}\d_]*'*|\s+|./gu) ?? [];
  const out: string[] = [];
  let last = ""; // the last thing that is not a space
  for (const t of tokens) {
    if (!t.trim()) {
      out.push(t);
      continue;
    }
    if (t === "!" && last) {
      // The factorial of the number, name or brackets (with their function's name) before it.
      let i = out.length - 1;
      while (i > 0 && !out[i].trim()) i--;
      if (out[i] === ")") {
        let depth = 0;
        for (; i >= 0; i--) {
          if (out[i] === ")") depth++;
          else if (out[i] === "(" && --depth === 0) break;
        }
        if (i > 0 && /^[\p{L}_]/u.test(out[i - 1])) i--;
      }
      const of = out.splice(Math.max(i, 0)).join("");
      out.push("factorial", "(", of, ")");
      last = ")";
      continue;
    }
    const number = /^[\d.]/.test(last);
    if ((number && /^[\p{L}_(]/u.test(t)) || (last === ")" && /^[\p{L}_(\d.]/u.test(t))) out.push("*");
    out.push(t.replace(/'/g, PRIME));
    last = t;
  }
  return out.join("");
}

/** A line worked out: {out: its result, frac?: as a fraction, text?: to put in an answer}, or {err}. */
function calculate(book: number, level: string, typed: string, degrees = false): string {
  const calc = calculator(book, degrees);
  const line = writtenOut(typed);
  try {
    if (level !== "full" && offHere(calc, line)) throw new CalcError(OFF);
    const [, value] = calc.evaluate(line);
    if (value instanceof Fn) return JSON.stringify({ out: (level === "full" && calc.derivativeLatex(value)) || "" });
    if (value instanceof Formula) return JSON.stringify({ out: value.latex });
    if (value instanceof Roots)
      return JSON.stringify({ out: value.values.length ? `${nameLatex(value.variable)}=` + value.values.map((v) => numberLatex(formatValue(v))).join(",\\;") + (value.more ? ",\\;\\ldots" : "") : "\\text{no solution}" });
    const frac = fractionOf(value);
    return JSON.stringify({ out: numberLatex(formatValue(value)), frac: frac ? fractionLatex(frac) : "", text: stored(value).result });
  } catch (e) {
    if (e instanceof CalcError || e instanceof LatexError) return JSON.stringify({ err: e.message });
    throw e;
  }
}

Object.assign(globalThis, {
  marginMarkdown: markdown,
  marginTex: tex,
  marginCalc: calculate,
  marginCalcReset: (book: number) => void calcs.delete(book),
});
