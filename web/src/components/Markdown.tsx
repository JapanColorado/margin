import { memo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import "katex/dist/katex.min.css";
import { CalcImport } from "./CalcImport";
import { katexCompat } from "../lib/tex";
import { FIGURE_HREF, linkFigures } from "../lib/figureRefs";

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
      const body = katexCompat(moneyInMath(s.slice(i + 2, close).trim()), true);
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
      out += "$" + katexCompat(moneyInMath(s.slice(i + 1, j)), false) + "$";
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
  /**
   * A card's text (Study Reader's and Anki's): inline HTML kept but sanitized to formatting only,
   * a line break is a break, a bare image name is a media file (/api/media/<name>), and a fill-in
   * blank inside math (\htmlClass{cloze}{…}) is marked.
   */
  rich?: boolean;
  /** The book's text in the Reader: each figure number it names that `has` is tappable, and `open` shows it (lib/figureRefs.ts). */
  figures?: FigureLinks;
}

export interface FigureLinks {
  has: (key: string) => boolean;
  open: (key: string) => void;
}

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [[rehypeKatex, { throwOnError: false, strict: "ignore" }]] as never;

// Card HTML can come from shared Anki decks: keep formatting, drop anything that could run code or
// reach outside the page (Study Reader's allowlist, markdown.js).
const RICH_TAGS = (
  "a b i u s em strong small big mark sub sup code kbd samp var pre span div p br hr wbr ul ol li dl dt dd blockquote " +
  "h1 h2 h3 h4 h5 h6 img table thead tbody tfoot tr td th caption colgroup col font center ruby rt rp details summary " +
  "figure figcaption abbr cite q del ins"
).split(" ");
const RICH_ATTRS = ["className", "style", "title", "align", "valign", "colSpan", "rowSpan", "width", "height", "color", "size", "face", "start", "type", "alt", "open", "dir", "lang"];
export const richSchema = {
  ...defaultSchema,
  tagNames: RICH_TAGS,
  strip: ["script", "style", "iframe", "object", "embed", "form", "input", "button", "textarea", "select", "template", "svg", "math", "audio", "video", "canvas"],
  clobberPrefix: "",
  attributes: { "*": RICH_ATTRS, a: [...RICH_ATTRS, "href"], img: [...RICH_ATTRS, "src"] },
  protocols: { href: ["http", "https", "mailto"], src: ["http", "https", "data"] },
};
export const richRemark = [remarkGfm, remarkMath, remarkBreaks];
export const richRehype = [
  rehypeRaw,
  [rehypeSanitize, richSchema],
  [rehypeKatex, { throwOnError: false, strict: "ignore", trust: (ctx: { command?: string }) => ctx.command === "\\htmlClass" }],
] as never;

/** Where a card's image lives: a bare name (as Study Reader and Anki store them) is a media file. */
export function mediaUrl(src: string): string {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("/")) return src;
  return "/api/media/" + src.split("/").map(encodeURIComponent).join("/");
}

/** A card's link or image address as the page uses it (ReactMarkdown's urlTransform for card text). */
export function richUrl(url: string, key: string): string {
  if (key === "src") {
    if (/^data:image\/(png|jpe?g|gif|webp);/i.test(url)) return url;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("/")) return mediaUrl(url);
  }
  return defaultUrlTransform(url);
}

function MarkdownImpl({ children, className, inline, rich, figures }: Props) {
  if (!children) return null;
  const cls = `prose${inline ? " prose-inline" : ""}${rich ? " prose-card" : ""}${className ? ` ${className}` : ""}`;
  return (
    <div className={cls}>
      <ReactMarkdown
        remarkPlugins={rich ? richRemark : remarkPlugins}
        rehypePlugins={rich ? richRehype : rehypePlugins}
        urlTransform={rich ? richUrl : undefined}
        components={{
          a: ({ node: _node, ...props }) =>
            figures && props.href?.startsWith(FIGURE_HREF) ? (
              <FigureRef refKey={props.href.slice(FIGURE_HREF.length)} open={figures.open}>
                {props.children}
              </FigureRef>
            ) : (
              <a {...props} target="_blank" rel="noreferrer noopener" />
            ),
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
        {normaliseMath(figures ? linkFigures(children, figures.has) : children)}
      </ReactMarkdown>
    </div>
  );
}

/** A figure number in the book's text: text that can still be selected, which shows the figure when tapped. */
function FigureRef({ refKey, open, children }: { refKey: string; open: (key: string) => void; children: ReactNode }) {
  return (
    <span
      role="button"
      tabIndex={0}
      className="figure-ref"
      data-figure={refKey}
      onClick={(e) => {
        if (window.getSelection()?.isCollapsed === false) return;
        e.stopPropagation();
        open(refKey);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open(refKey);
        }
      }}
    >
      {children}
    </span>
  );
}

export const Markdown = memo(MarkdownImpl);
