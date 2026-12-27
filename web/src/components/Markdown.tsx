import { memo, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import "katex/dist/katex.min.css";
import { CalcImport } from "./CalcImport";
import { mediaUrl, normaliseMath, richSchema, richUrl } from "../lib/markdown";
import { FIGURE_HREF, linkFigures } from "../lib/figureRefs";

export { mediaUrl, normaliseMath, richSchema, richUrl };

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

export const richRemark = [remarkGfm, remarkMath, remarkBreaks];
export const richRehype = [
  rehypeRaw,
  [rehypeSanitize, richSchema],
  [rehypeKatex, { throwOnError: false, strict: "ignore", trust: (ctx: { command?: string }) => ctx.command === "\\htmlClass" }],
] as never;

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
