import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { CalcImport } from "./CalcImport";

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";

/**
 * Make model-written Markdown safe for remark-math:
 *  - \( … \) and \[ … \] become $ … $ and $$ … $$;
 *  - inline `$$ … $$` is lifted onto its own lines so it renders as display math;
 *  - a `$` that cannot open/close inline math under pandoc's rules ("a $5 fee") is escaped,
 *    so currency never swallows the rest of a sentence into a formula.
 * Code spans and fenced blocks are left untouched.
 */
export function normaliseMath(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g);
  return parts.map((seg, i) => (i % 2 === 1 ? seg : fixSegment(seg))).join("");
}

/**
 * A currency sign inside a formula ("$130/8 = \$16.25$"): remark-math ends the formula at the
 * first `$` it meets, escaped or not, so write the dollar in a form that contains none.
 */
function moneyInMath(body: string): string {
  return body.replace(/\\\$/g, "\\text{\\textdollar}");
}

function fixSegment(input: string): string {
  const s = input
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `$$${body}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body}$`);
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      out += c + s[i + 1];
      i += 2;
      continue;
    }
    if (c !== "$") {
      out += c;
      i++;
      continue;
    }
    if (s[i + 1] === "$") {
      const close = s.indexOf("$$", i + 2);
      if (close === -1) {
        out += "\\$\\$";
        i += 2;
        continue;
      }
      const body = moneyInMath(s.slice(i + 2, close).trim());
      out += `\n\n$$\n${body}\n$$\n\n`;
      i = close + 2;
      continue;
    }
    // single $: find a valid closer
    let j = -1;
    if (!isSpace(s[i + 1])) {
      for (let k = i + 1; k < s.length; k++) {
        if (s[k] === "\\") {
          k++;
          continue;
        }
        if (s[k] === "\n" && s[k + 1] === "\n") break;
        if (s[k] === "$") {
          if (s[k + 1] !== "$" && !isSpace(s[k - 1]) && !isDigit(s[k + 1])) j = k;
          break;
        }
      }
    }
    if (j === -1) {
      out += "\\$";
      i++;
    } else {
      out += "$" + moneyInMath(s.slice(i + 1, j)) + "$";
      i = j + 1;
    }
  }
  return out;
}

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

/** The TeX source KaTeX keeps beside what it rendered (its <annotation>), or "". */
function texOf(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.tagName === "annotation") return (node.children || []).map((c) => c.value || "").join("");
  for (const c of node.children || []) {
    const t = texOf(c);
    if (t) return t;
  }
  return "";
}

interface Props {
  children: string | null | undefined;
  className?: string;
  inline?: boolean;
}

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [[rehypeKatex, { throwOnError: false, strict: "ignore" }]] as never;

function MarkdownImpl({ children, className, inline }: Props) {
  if (!children) return null;
  const cls = `prose${inline ? " prose-inline" : ""}${className ? ` ${className}` : ""}`;
  return (
    <div className={cls}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
          // A rendered formula, followed (inside an item that allows the calculator) by the
          // button that takes it over there.
          span: ({ node, ...props }) =>
            props.className === "katex" ? (
              <>
                <span {...props} />
                <CalcImport tex={texOf(node as HastNode)} />
              </>
            ) : (
              <span {...props} />
            ),
          table: ({ node: _node, ...props }) => (
            <div className="table-scroll">
              <table {...props} />
            </div>
          ),
        }}
      >
        {normaliseMath(children)}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(MarkdownImpl);
