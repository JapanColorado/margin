import { Fragment, memo, useMemo } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { katexCompat } from "../lib/tex";

// One line of a card's text as a browser row gives it (cards/model.py `plain(math=True)`): plain
// text with each formula as \(…\). Formulas are drawn by KaTeX at text size (MathJax's forms
// rewritten, lib/tex.ts); one KaTeX still can't read is shown as written, without its delimiters.
const FORMULA = /\\\(([\s\S]+?)\\\)/g;

type Part = string | { tex: string; html: string | null };

function draw(tex: string): string | null {
  try {
    return katex.renderToString(katexCompat(tex, false), { throwOnError: true, strict: "ignore", output: "html" });
  } catch {
    return null;
  }
}

function parts(text: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of text.matchAll(FORMULA)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ tex: m[1], html: draw(m[1]) });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** The text with its formulas as their TeX: for an aria-label or a title. */
export function mathSource(text: string): string {
  return text.replace(FORMULA, "$1");
}

function MathTextImpl({ text }: { text: string }) {
  const shown = useMemo(() => parts(text), [text]);
  return (
    <>
      {shown.map((p, i) =>
        typeof p === "string" ? (
          <Fragment key={i}>{p}</Fragment>
        ) : p.html === null ? (
          <Fragment key={i}>{p.tex}</Fragment>
        ) : (
          <span key={i} className="math-inline" role="img" aria-label={p.tex} dangerouslySetInnerHTML={{ __html: p.html }} />
        ),
      )}
    </>
  );
}

export const MathText = memo(MathTextImpl);
