// TeX written for MathJax (Anki's and Study Reader's cards) that KaTeX refuses, rewritten into what
// KaTeX draws the same way. Only forms KaTeX rejects outright are touched, so a formula KaTeX
// already reads is left as it is.

/** The index just past the brace group that opens at `open` (s[open] is "{"), or -1. */
function groupEnd(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** `_\vec{a}`, `^\hat{x}`: a command taking arguments as a bare sub- or superscript. MathJax reads
 * it; KaTeX needs the braces, `_{\vec{a}}`. */
function braceScripts(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c !== "_" && c !== "^") {
      out += c;
      i++;
      continue;
    }
    let j = i + 1;
    while (s[j] === " ") j++;
    const cmd = /^\\[a-zA-Z]+/.exec(s.slice(j));
    if (!cmd) {
      out += c;
      i++;
      continue;
    }
    let end = j + cmd[0].length;
    let groups = 0;
    while (s[end] === "{") {
      const e = groupEnd(s, end);
      if (e < 0) break;
      end = e;
      groups++;
    }
    if (!groups) {
      out += c;
      i++;
      continue;
    }
    out += `${c}{${braceScripts(s.slice(j, end))}}`;
    i = end;
  }
  return out;
}

/** `\name{…}` replaced through `f` (its argument), for each one in `s`. */
function replaceCommand(s: string, name: string, f: (arg: string) => string): string {
  const re = new RegExp(`\\\\${name}\\s*\\{`, "g");
  let out = "";
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > 0 && s[m.index - 1] === "\\") continue;
    const open = m.index + m[0].length - 1;
    const end = groupEnd(s, open);
    if (end < 0) break;
    out += s.slice(at, m.index) + f(s.slice(open + 1, end - 1));
    at = end;
    re.lastIndex = end;
  }
  return out + s.slice(at);
}

/** The formula as KaTeX will read it. `display`: shown on its own line ($$ … $$, \[ … \]). */
export function katexCompat(tex: string, display: boolean): string {
  let s = tex;
  if (!/[_^]\s*\\|\\begin|\\tag|\\unicode|\\array/.test(s)) return s;
  // MathJax draws a display environment inside a line; KaTeX only its inline counterpart.
  if (!display) {
    s = s
      .replace(/\\(begin|end)\{align\*?\}/g, "\\$1{aligned}")
      .replace(/\\(begin|end)\{gather\*?\}/g, "\\$1{gathered}")
      .replace(/\\(begin|end)\{equation\*?\}/g, "");
    s = replaceCommand(s, "tag\\*?", (label) => `\\qquad\\text{(${label})}`);
  }
  // \unicode{x222F} (MathJax's extension): the character itself.
  s = replaceCommand(s, "unicode", (code) => {
    const t = code.trim();
    const n = /^x[0-9a-f]+$/i.test(t) ? parseInt(t.slice(1), 16) : /^\d+$/.test(t) ? parseInt(t, 10) : NaN;
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : `\\text{${t}}`;
  });
  // Plain TeX's \array{a & b \\ c & d}, which MathJax reads.
  s = replaceCommand(s, "array", (body) => `\\begin{matrix}${body}\\end{matrix}`);
  return braceScripts(s);
}
