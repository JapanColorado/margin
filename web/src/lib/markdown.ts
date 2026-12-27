// The app's Markdown rules without React: what is mathematics and what is money, which of a card's HTML is
// kept, and where its images live. Used by components/Markdown.tsx and by the Kindle app (kindle/core).
import { defaultSchema } from "rehype-sanitize";
import { katexCompat } from "./tex";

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
const SAFE_URL = /^(https?|ircs?|mailto|xmpp)$/i;

/** react-markdown's defaultUrlTransform: a relative address or a safe protocol, else nothing. */
function safeUrl(url: string): string {
  const colon = url.indexOf(":");
  const cut = [url.indexOf("?"), url.indexOf("#"), url.indexOf("/")].filter((i) => i !== -1);
  return colon === -1 || cut.some((i) => colon > i) || SAFE_URL.test(url.slice(0, colon)) ? url : "";
}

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
  return safeUrl(url);
}
