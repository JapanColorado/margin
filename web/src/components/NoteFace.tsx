// One side of a card of the learner's own note type (cards/notetypes.py, lib/noteTemplate.ts),
// drawn safely. The browser runs no model-written code: a template is HTML only.
//
//   <NoteFace html={card.prompt.question} css={noteType.css} scopeKey={`nt${noteType.id}`} />
//   scopeCss(css, ".scope")  -> the style sheet confined to the element with class "scope"
//   noteFaceContent(html)    -> the React nodes NoteFace draws (no style sheet)
//
// `html` is a rendered side: the template's HTML with each field value between FIELD_OPEN and
// FIELD_CLOSE (U+E040, U+E041). A field value is card text, rendered by the same pipeline as
// `<Markdown rich>` (GFM, math, line breaks, inline HTML kept to the card allowlist, KaTeX); a value
// alone in one paragraph is drawn inline, as Anki draws a field. A value inside a tag (an
// attribute) is put in as plain, escaped text. The template's own HTML is kept to the same allowlist
// (`richSchema`): no script, style element, form, frame or event handler; links and images go
// through the card text's address rules, and a style attribute's url() that is not a media file
// (/api/media/…) is dropped.
//
// The note type's style sheet applies inside the face only (scopeCss): every selector is anchored
// on the face; `.card`, `html`, `body`, `:root` and `#qa` (and a compound holding `.night_mode` /
// `.nightMode`) stand for the face itself, as they do for Anki's card body. @media, @supports and
// @container are kept with their rules scoped; @keyframes are kept under a name of the face's own
// (animation names follow); every other at-rule (@import, @font-face, @namespace, @page, @layer,
// @property, …) is dropped, and so is any declaration with a url() that is not a media file. In
// the dark scheme the face has the classes `night_mode` and `nightMode`. The face sits in a box
// with `contain: layout paint`, so nothing in it (position: fixed included) is drawn outside it,
// and the face is that box's only child, so a sibling selector finds nothing outside.
//
// Faces with the same scopeKey and style sheet share one adopted sheet (give the note type's id);
// without a key each face gets its own. The face's own look (components/../styles/noteface.css)
// is of the lowest weight, so the note type's style wins inside it; the page around it (a card's
// deck line, border and shadow) is not the face's and stays.
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { useId, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { Element, ElementContent, Root, RootContent } from "hast";
import { fromHtml } from "hast-util-from-html";
import { sanitize, type Schema } from "hast-util-sanitize";
import { toJsxRuntime, type Components, type Jsx } from "hast-util-to-jsx-runtime";
import { unified, type PluggableList } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { normaliseMath, richRehype, richRemark, richSchema, richUrl } from "./Markdown";
import { FIELD_CLOSE, FIELD_OPEN, stripMarks } from "../lib/noteTemplate";
import { onSchemeChange, shownScheme } from "../lib/theme";
import "katex/dist/katex.min.css";
import "../styles/noteface.css";

// ---------------------------------------------------------------- the content

const fieldProcessor = unified()
  .use(remarkParse)
  .use(richRemark as PluggableList)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(richRehype as PluggableList);

const SENTINEL = /\ue040(\d+)\ue041/;

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The template's HTML with each field value set aside (a numbered sentinel in its place), and a
 * value inside a tag put in as escaped text. */
function setAside(html: string): { tpl: string; values: string[] } {
  const values: string[] = [];
  let tpl = "";
  let inTag = false;
  let quote: string | null = null;
  for (let i = 0; i < html.length; i++) {
    const c = html[i];
    if (c === FIELD_OPEN) {
      const end = html.indexOf(FIELD_CLOSE, i + 1);
      if (end < 0) continue; // an unmatched mark is dropped
      const value = html.slice(i + 1, end);
      if (inTag) tpl += escapeText(stripMarks(value));
      else {
        tpl += `${FIELD_OPEN}${values.length}${FIELD_CLOSE}`;
        values.push(value);
      }
      i = end;
      continue;
    }
    if (c === FIELD_CLOSE) continue;
    if (!inTag) {
      if (c === "<" && /[A-Za-z/!?]/.test(html[i + 1] ?? "")) inTag = true;
    } else if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") inTag = false;
    tpl += c;
  }
  return { tpl, values };
}

const fieldCache = new Map<string, ElementContent[]>();

/** A field value as card text: `<Markdown rich>`'s pipeline; a lone paragraph is unwrapped. */
function fieldNodes(md: string): ElementContent[] {
  const hit = fieldCache.get(md);
  if (hit) return structuredClone(hit);
  const tree = fieldProcessor.runSync(fieldProcessor.parse(normaliseMath(md))) as Root;
  const kids = tree.children.filter((c): c is ElementContent => c.type === "element" || c.type === "text");
  const solid = kids.filter((c) => !(c.type === "text" && !c.value.trim()));
  const out = solid.length === 1 && solid[0].type === "element" && solid[0].tagName === "p" ? solid[0].children : kids;
  if (fieldCache.size > 400) fieldCache.clear();
  fieldCache.set(md, out);
  return structuredClone(out);
}

/** Each sentinel replaced by its field's nodes. */
function fillIn(node: Root | Element, values: string[]): void {
  const out: RootContent[] = [];
  for (const child of node.children) {
    if (child.type === "text" && SENTINEL.test(child.value)) {
      child.value.split(new RegExp(SENTINEL.source, "g")).forEach((part, k) => {
        if (k % 2 === 0) {
          if (part) out.push({ type: "text", value: part });
        } else out.push(...fieldNodes(values[Number(part)] ?? ""));
      });
    } else {
      if (child.type === "element") fillIn(child, values);
      out.push(child);
    }
  }
  node.children = out as Element["children"];
}

const URL_IN_CSS = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
/** Whether a CSS value reaches only media files (every url() under /api/media/, no image-set()). */
function cssUrlsOk(value: string): boolean {
  if (/image-set\(/i.test(value)) return false;
  for (const m of value.matchAll(URL_IN_CSS)) if (!m[2].trim().startsWith("/api/media/")) return false;
  return true;
}

/** Links and images by the card text's rules; a style attribute's foreign url() dropped. */
function fixAddresses(node: Root | Element): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    const p = child.properties;
    for (const key of ["src", "href"] as const) {
      if (typeof p[key] === "string") {
        const url = richUrl(p[key] as string, key);
        if (url) p[key] = url;
        else delete p[key];
      }
    }
    if (typeof p.style === "string" && /url\(|image-set\(/i.test(p.style)) {
      p.style = p.style
        .split(";")
        .filter((decl) => cssUrlsOk(decl))
        .join(";");
    }
    fixAddresses(child);
  }
}

const components: Partial<Components> = {
  a: (props) => <a {...(props as object)} target="_blank" rel="noreferrer noopener" />,
  table: (props) => (
    <div className="table-scroll">
      <table {...(props as object)} />
    </div>
  ),
};

/** What NoteFace draws of a rendered side, without its style sheet. */
export function noteFaceContent(html: string): ReactNode {
  try {
    const { tpl, values } = setAside(html || "");
    const tree = sanitize(fromHtml(tpl, { fragment: true }), richSchema as unknown as Schema) as Root;
    fillIn(tree, values);
    fixAddresses(tree);
    return toJsxRuntime(tree, { Fragment, jsx: jsx as Jsx, jsxs: jsxs as Jsx, components, ignoreInvalidStyle: true, passKeys: true });
  } catch {
    return stripMarks(html || "").replace(/<[^>]*>/g, " ");
  }
}

// ---------------------------------------------------------------- the style sheet

const ROOT_WORDS = /^(?:html|body)(?![\w-])|:root(?![\w-])|\.card(?![\w-])|#qa(?![\w-])|\.night_?mode(?![\w-])|\.nightMode(?![\w-])/i;
const ROOT_STRIP = /^(?:html|body)(?![\w-])|:root(?![\w-])|\.card(?![\w-])|#qa(?![\w-])/gi;

/** Split at top-level occurrences of `sep` (not inside (), [] or quotes). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "\\") i++;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

/** A complex selector as [compound, combinator before it] pairs. */
function compounds(sel: string): [string, string][] {
  const out: [string, string][] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  let comb = "";
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (quote) {
      cur += c;
      if (c === "\\") cur += sel[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "\\") {
      cur += c + (sel[++i] ?? "");
      continue;
    } else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    if (depth === 0 && /[\s>+~]/.test(c)) {
      if (cur) {
        out.push([cur, comb]);
        cur = "";
        comb = " ";
      }
      if (c !== " " && !/\s/.test(c)) comb = c;
      continue;
    }
    cur += c;
  }
  if (cur) out.push([cur, comb]);
  return out;
}

/** One selector anchored on the face (`scope`, e.g. ".nf-12"). */
function scopeOne(sel: string, scope: string): string {
  const parts = compounds(sel.trim());
  if (!parts.length) return "";
  let last = -1;
  parts.forEach(([c], i) => {
    if (ROOT_WORDS.test(c)) last = i;
  });
  if (last < 0) return `${scope} ${sel.trim()}`;
  const extras: string[] = [];
  const pseudo: string[] = [];
  for (const [c] of parts.slice(0, last + 1)) {
    const rest = c.replace(ROOT_STRIP, "");
    const m = /::.*$/.exec(rest);
    if (m) pseudo.push(m[0]);
    if (rest.slice(0, m ? m.index : undefined) !== "*") extras.push(rest.slice(0, m ? m.index : undefined));
  }
  const tail = parts
    .slice(last + 1)
    .map(([c, comb]) => (comb.trim() ? ` ${comb.trim()} ` : " ") + c)
    .join("");
  return `${scope}${extras.join("")}${pseudo.join("")}${tail}`;
}

/** A selector list anchored on the face. */
export function scopeSelector(selectorText: string, scope: string): string {
  return splitTop(selectorText, ",")
    .map((s) => scopeOne(s, scope))
    .filter(Boolean)
    .join(", ");
}

/** Every part of a selector list begins with the scope. */
function anchored(selectorText: string, scope: string): boolean {
  return splitTop(selectorText, ",").every((s) => {
    const t = s.trim();
    return t.startsWith(scope) && !/[\w-]/.test(t[scope.length] ?? "");
  });
}

/** A nested rule's selector, kept below its parent (each part starts at "&"). */
function nestedSelector(selectorText: string): string {
  return splitTop(selectorText, ",")
    .map((s) => (s.trim().startsWith("&") ? s.trim() : `& ${s.trim()}`))
    .join(", ");
}

function cleanStyle(style: CSSStyleDeclaration, names: Map<string, string>): void {
  for (let i = style.length - 1; i >= 0; i--) {
    const prop = style[i];
    if (!cssUrlsOk(style.getPropertyValue(prop))) style.removeProperty(prop);
  }
  if (names.size && style.animationName && style.animationName !== "none")
    style.animationName = style.animationName
      .split(",")
      .map((n) => names.get(n.trim()) ?? n.trim())
      .join(", ");
}

type RuleList = { cssRules: CSSRuleList; deleteRule(i: number): void };

function keyframeNames(list: CSSRuleList, prefix: string, names: Map<string, string>): void {
  for (const r of Array.from(list)) {
    if (r instanceof CSSKeyframesRule) names.set(r.name, `${prefix}-${r.name}`);
    else if (r instanceof CSSGroupingRule) keyframeNames(r.cssRules, prefix, names);
  }
}

const isCondition = (r: CSSRule) => r instanceof CSSMediaRule || r instanceof CSSSupportsRule || (typeof CSSContainerRule !== "undefined" && r instanceof CSSContainerRule);

function scopeRules(container: RuleList, scope: string, names: Map<string, string>, nested: boolean): void {
  for (let i = container.cssRules.length - 1; i >= 0; i--) {
    const r = container.cssRules[i];
    if (r instanceof CSSStyleRule) {
      const want = nested ? nestedSelector(r.selectorText) : scopeSelector(r.selectorText, scope);
      if (want) r.selectorText = want;
      const held = nested ? splitTop(r.selectorText, ",").every((s) => s.trim().startsWith("&")) : anchored(r.selectorText, scope);
      if (!want || !held) {
        container.deleteRule(i);
        continue;
      }
      cleanStyle(r.style, names);
      if (r.cssRules?.length) scopeRules(r, scope, names, true);
    } else if (isCondition(r)) {
      scopeRules(r as CSSGroupingRule, scope, names, nested);
    } else if (r instanceof CSSKeyframesRule && !nested) {
      r.name = names.get(r.name) ?? r.name;
      for (const k of Array.from(r.cssRules)) if (k instanceof CSSKeyframeRule) cleanStyle(k.style, new Map());
    } else if (nested && "style" in r && !(r instanceof CSSGroupingRule)) {
      cleanStyle((r as CSSRule & { style: CSSStyleDeclaration }).style, names); // nested declarations
    } else container.deleteRule(i);
  }
}

/** The note type's style sheet confined to the element matching `scope` (a class selector such as ".nf-3"). */
function scopedSheet(css: string, scope: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync((css || "").replace(/@import[^;]*;?/gi, ""));
    const names = new Map<string, string>();
    keyframeNames(sheet.cssRules, scope.replace(/[^\w-]/g, ""), names);
    scopeRules(sheet, scope, names, false);
  } catch {
    sheet.replaceSync("");
  }
  return sheet;
}

/** The note type's style sheet confined to `scope` (a class selector such as ".nf-3"), as text. */
export function scopeCss(css: string, scope: string): string {
  return Array.from(scopedSheet(css, scope).cssRules, (r) => r.cssText).join("\n");
}

const adopted = new Map<string, { sheet: CSSStyleSheet; refs: number }>();

function useScopedSheet(css: string, scope: string): void {
  useLayoutEffect(() => {
    if (!css.trim()) return;
    const key = `${scope}\n${css}`;
    let entry = adopted.get(key);
    if (!entry) {
      entry = { sheet: scopedSheet(css, scope), refs: 0 };
      adopted.set(key, entry);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, entry.sheet];
    }
    entry.refs++;
    const held = entry;
    return () => {
      held.refs--;
      if (held.refs > 0) return;
      adopted.delete(key);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== held.sheet);
    };
  }, [css, scope]);
}

// ---------------------------------------------------------------- the face

export interface NoteFaceProps {
  /** A rendered side (prompt.question, or the answer once shown): HTML with marked field values. */
  html: string;
  /** The note type's style sheet. */
  css?: string;
  /** Faces with the same key and style sheet share one sheet: the note type's id, say. */
  scopeKey?: string;
  /** More classes on the face (Anki's card1, card2…, for instance). */
  className?: string;
  /** For tests: which side this is. */
  side?: "front" | "back";
}

export function NoteFace({ html, css = "", scopeKey, className, side }: NoteFaceProps) {
  const id = useId();
  const scope = `nf-${(scopeKey ?? id).replace(/[^\w-]/g, "")}`;
  useScopedSheet(css, `.${scope}`);
  const dark = useSyncExternalStore(onSchemeChange, shownScheme) === "dark";
  const content = useMemo(() => noteFaceContent(html), [html]);
  return (
    <div className="note-face-box" data-testid="note-face" data-side={side}>
      <div className={`note-face ${scope}${dark ? " night_mode nightMode" : ""}${className ? ` ${className}` : ""}`}>{content}</div>
    </div>
  );
}
