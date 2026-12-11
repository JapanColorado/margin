// A figure number in the book's text ("as Figure 11.5 shows", "Figures 4.6 and 4.7", "Fig. 2-3")
// made into a link the Reader shows the figure for (components/Markdown.tsx, `figures`). The
// numbers are read as pipeline/bookfig.py reads them: "11-5" is "11.5". Mathematics is left alone.

const NUM = String.raw`(?:\d+(?:[.\-]\d+)*|[A-Z](?:[.\-]\d+)+)`;
const REF = new RegExp(String.raw`\b(Figures|FIGURES|Figs\.?|Figure|FIGURE|Fig\.?)(\s*)(${NUM}[a-z]?(?:\s*(?:,|and|&)\s*${NUM}[a-z]?)*)`, "g");
const ONE = new RegExp(NUM, "g");
// $$…$$ and $…$, a backslashed dollar being money, not mathematics.
const MATH = /((?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<!\\)\$(?:\\.|[^$\\])*?(?<!\\)\$)/;

export const FIGURE_HREF = "#figure-";

/** "11-5" → "11.5". */
export const figureKey = (n: string) => n.trim().toUpperCase().replace(/-/g, ".");

export function linkFigures(md: string, has: (key: string) => boolean): string {
  return md
    .split(MATH)
    .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(REF, (whole, word: string, gap: string, list: string) => linkList(whole, word, gap, list, has))))
    .join("");
}

function linkList(whole: string, word: string, gap: string, list: string, has: (key: string) => boolean): string {
  const plural = /^(Figures|FIGURES|Figs)/.test(word);
  const nums = list.match(ONE) ?? [];
  if (!nums.some((n) => has(figureKey(n)))) return whole;
  if (!plural && nums.length === 1) return `[${word}${gap}${list}](${FIGURE_HREF}${figureKey(nums[0])})`;
  // Each number its own link: "Figures [4.6](…) and [4.7](…)".
  return word + gap + list.replace(ONE, (n) => (has(figureKey(n)) ? `[${n}](${FIGURE_HREF}${figureKey(n)})` : n));
}
