// The Reader's text as the server's anchors read it (anchors.py): what a selection says, with its
// formulas as their TeX ($…$), so the server can find it in the book's Markdown; and where a
// stored passage or note is in the page, so it can be highlighted. Both sides are compared
// "reduced" (lower-case letters and digits, Greek letters spelled out, LaTeX commands dropped
// unless they print as a word), as anchors.py compares them.

const GREEK: Record<string, string> = {
  α: "alpha", β: "beta", γ: "gamma", δ: "delta", ε: "epsilon", ϵ: "epsilon", ζ: "zeta", η: "eta", θ: "theta", ϑ: "theta", ι: "iota", κ: "kappa", λ: "lambda",
  μ: "mu", µ: "mu", ν: "nu", ξ: "xi", ο: "omicron", π: "pi", ϖ: "pi", ρ: "rho", ϱ: "rho", σ: "sigma", ς: "sigma", τ: "tau", υ: "upsilon", φ: "phi", ϕ: "phi",
  χ: "chi", ψ: "psi", ω: "omega",
}; // prettier-ignore
const WORDS = new Set([...Object.values(GREEK), "ln", "log", "exp", "sin", "cos", "tan", "max", "min", "lim", "sup", "inf", "det", "arg"]);
const VAR: Record<string, string> = { varepsilon: "epsilon", vartheta: "theta", varpi: "pi", varrho: "rho", varsigma: "sigma", varphi: "phi" };

function foldChar(c: string): string {
  let out = "";
  for (const x of c.normalize("NFKD").toLowerCase()) {
    const g = GREEK[x] ?? x;
    for (const y of g) if (/[\p{L}\p{N}]/u.test(y) && !/\p{M}/u.test(y)) out += y;
  }
  return out;
}

/** Text (and TeX) reduced for matching. */
export function reduce(text: string): string {
  let out = "";
  const re = /\\([A-Za-z]+)|./gsu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) {
      const name = m[1];
      const w = VAR[name] ?? (WORDS.has(name) ? name : WORDS.has(name.toLowerCase()) ? name.toLowerCase() : "");
      out += w;
    } else out += foldChar(m[0]);
  }
  return out;
}

const texOf = (k: Element): string => k.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? "";

/** The book block (`[data-i]` in the Reader's flow) a node is in, or null. */
export function blockOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  const b = el?.closest<HTMLElement>(".reader-flow [data-i]") ?? null;
  return b && !b.closest(".reader-stop") ? b : null;
}

/** Is this text node part of what the page shows of the book (not a button, a page number, KaTeX's hidden copy)? */
function skipped(n: Node): boolean {
  const el = n.parentElement;
  return !el || !!el.closest("button, .reader-page, .katex-mathml, .calc-import, [aria-hidden='true']:not(.katex-html)");
}

/**
 * What a range of the Reader says, its formulas written as $TeX$ ($$…$$ for a displayed one),
 * blocks apart by a blank line. Rows of a table become a Markdown table (the first row selected
 * as its header), so a passage taken from one reads as a table in the chat; the server's anchors
 * read only letters and digits, so the pipes and rule change nothing there.
 */
export function sourceText(range: Range): string {
  const root = range.commonAncestorContainer;
  const top = root.nodeType === Node.ELEMENT_NODE ? (root as Element) : root.parentElement;
  if (!top) return "";
  const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  let out = "";
  let block: Element | null = null;
  const seen = new Set<Element>();
  // A table being read: its rows of cells, written out when it ends.
  let table: string[][] = [];
  let tableEl: Element | null = null;
  let row: Element | null = null;
  let cell: HTMLTableCellElement | null = null;
  const endTable = () => {
    if (!table.length) return;
    const width = Math.max(...table.map((r) => r.length));
    const line = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].map((x) => x.replace(/\s+/g, " ").trim()).join(" | ")} |`;
    if (out && !out.endsWith("\n\n")) out += "\n\n";
    out += [line(table[0]), `|${" --- |".repeat(width)}`, ...table.slice(1).map(line)].join("\n") + "\n\n";
    table = [];
    tableEl = null;
    row = null;
    cell = null;
  };
  const add = (text: string) => {
    if (!cell) out += text;
    else {
      const r = table[table.length - 1];
      r[r.length - 1] += text;
    }
  };
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!range.intersectsNode(n)) continue;
    const b = blockOf(n);
    const c = n.parentElement?.closest<HTMLTableCellElement>("td, th") ?? null;
    const t0 = n.parentElement?.closest("table") ?? null;
    if (b !== block || (tableEl && t0 !== tableEl)) {
      endTable();
      if (b !== block) {
        if (block && out && !out.endsWith("\n\n")) out += "\n\n";
        block = b;
      }
    }
    if (t0 && !c) continue; // the space between a table's rows and cells
    if (c && c !== cell) {
      tableEl = t0;
      const r = c.closest("tr");
      if (r !== row) {
        table.push([]);
        row = r;
        cell = null;
      }
      const cells = table[table.length - 1];
      // cells with nothing selected in them (empty, or before the selection) still take their place
      const skip = cell ? c.cellIndex - cell.cellIndex - 1 : c.cellIndex;
      for (let i = 0; i < skip; i++) cells.push("");
      cells.push("");
      cell = c;
    }
    const k = n.parentElement?.closest(".katex");
    if (k) {
      if (!seen.has(k)) {
        seen.add(k);
        let tex = texOf(k);
        // a pipe would end a Markdown table's cell
        if (cell) tex = tex.replace(/\\\|/g, "\\Vert ").replace(/\|/g, "\\vert ");
        const display = !!k.closest(".katex-display") && !cell;
        // two formulas side by side must not run into "$$", which opens a displayed one
        const last = cell ? (table[table.length - 1].at(-1) ?? "") : out;
        if (tex) add((last.endsWith("$") ? " " : "") + (display ? `$$${tex}$$` : `$${tex}$`));
      }
      continue;
    }
    if (skipped(n)) continue;
    const t = n.textContent ?? "";
    const a = n === range.startContainer ? range.startOffset : 0;
    const z = n === range.endContainer ? range.endOffset : t.length;
    add(cell ? t.slice(a, z).replace(/\|/g, "\\|") : t.slice(a, z));
  }
  endTable();
  return out.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** A point in the page. */
type Point = [Node, number];

interface Indexed {
  /** The blocks' text, reduced. */
  text: string;
  /** For each of its characters: where it starts and ends in the page. */
  starts: Point[];
  ends: Point[];
}

/** The reduced text of some of the Reader's blocks, mapped back to the page. */
export function indexBlocks(blocks: Element[]): Indexed {
  const out: Indexed = { text: "", starts: [], ends: [] };
  for (const b of blocks) {
    const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const k = n.parentElement?.closest(".katex");
      if (k) {
        if (seen.has(k)) continue;
        seen.add(k);
        const r = reduce(texOf(k));
        const parent = k.parentNode as Node;
        const at = Array.prototype.indexOf.call(parent.childNodes, k) as number;
        for (const c of r) {
          out.text += c;
          out.starts.push([parent, at]);
          out.ends.push([parent, at + 1]);
        }
        continue;
      }
      if (skipped(n)) continue;
      const t = n.textContent ?? "";
      for (let o = 0; o < t.length; o++) {
        const r = foldChar(t[o]);
        for (const c of r) {
          out.text += c;
          out.starts.push([n, o]);
          out.ends.push([n, o + 1]);
        }
      }
    }
  }
  return out;
}

/** The range of a stored quote within blocks start..end of the page; null if those blocks are not shown. */
export function findQuote(flow: Element, quote: string, startBlock: number, endBlock: number): Range | null {
  const blocks = Array.from(flow.querySelectorAll<HTMLElement>("[data-i]")).filter((b) => {
    const i = Number(b.dataset.i);
    return i >= startBlock && i <= endBlock && !b.closest(".reader-stop");
  });
  if (!blocks.length) return null;
  const idx = indexBlocks(blocks);
  if (!idx.text) return null;
  const q = reduce(quote);
  let a = q ? idx.text.indexOf(q) : -1;
  let z = a === -1 ? -1 : a + q.length - 1;
  if (a === -1 && q.length >= 30) {
    // Close enough: its beginning and its end, in order (the server accepts a close match too).
    const head = idx.text.indexOf(q.slice(0, 15));
    const tail = head === -1 ? -1 : idx.text.indexOf(q.slice(-15), head);
    if (head !== -1 && tail !== -1) [a, z] = [head, tail + 14];
  }
  const range = document.createRange();
  if (a === -1) {
    // Not found in the page's words: the blocks themselves.
    range.setStartBefore(blocks[0].firstChild ?? blocks[0]);
    range.setEndAfter(blocks[blocks.length - 1].lastChild ?? blocks[blocks.length - 1]);
    return range;
  }
  range.setStart(...idx.starts[a]);
  range.setEnd(...idx.ends[z]);
  return range;
}
