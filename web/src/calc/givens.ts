// "From the question": the formulas in an item's text that the calculator can take over as
// they stand, so that nobody has to retype $k = 4.5$ or $f(x) = 3x^2 - 2x$.
//
// A given is read from the TeX source of a formula that KaTeX rendered (its
// <annotation encoding="application/x-tex">). Only two shapes are offered, and only when the
// calculator can read the result: a name set to a number, and a function of lower-case inputs
// that are used in its formula. Anything else (an equation to solve, a probability statement,
// a formula with units mixed into it) is left alone: a wrong import would be worse than none.
import { Calculator, prepare, reserved } from "./engine_mathjs";

export interface Given {
  tex: string; // as printed in the question
  input: string; // what the calculator is given
}

const GREEK = "alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|kappa|lambda|mu|nu|xi|rho|sigma|tau|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega";

/** The braced group that starts at `at` (which holds "{"): [contents, index after "}"]. */
function group(s: string, at: number): [string, number] | null {
  if (s[at] !== "{") return null;
  let depth = 0;
  for (let i = at; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth === 0) return [s.slice(at + 1, i), i + 1];
  }
  return null;
}

/** TeX into what the calculator reads, or null when it holds something this does not cover. */
export function texToInput(tex: string): string | null {
  let s = tex
    .replace(/\\(?:left|right|displaystyle|textstyle|,|;|!|:|quad|qquad)(?![A-Za-z])/g, " ")
    .replace(/\\ /g, " ")
    .replace(/\\\$/g, "")
    .replace(/(\d)\{,\}(?=\d{3})/g, "$1")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/~/g, " ");
  // Units and words set in upright type say what a number measures: they are not part of it.
  for (;;) {
    const m = /\\(?:text|mathrm|textrm|mathit|operatorname)\s*\{/.exec(s);
    if (!m) break;
    const g = group(s, m.index + m[0].length - 1);
    if (!g) return null;
    s = s.slice(0, m.index) + " " + s.slice(g[1]);
  }
  let out = "";
  let i = 0;
  const take = (): string | null => {
    // one TeX argument: a braced group, or a single character
    while (s[i] === " ") i++;
    if (s[i] === "{") {
      const g = group(s, i);
      if (!g) return null;
      i = g[1];
      return texToInput(g[0]);
    }
    if (i >= s.length || s[i] === "\\") return null;
    return s[i++];
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      const m = /^\\([A-Za-z]+|%)/.exec(s.slice(i));
      if (!m) return null;
      i += m[0].length;
      const name = m[1];
      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const a = take();
        const b = take();
        if (a === null || b === null) return null;
        out += `((${a})/(${b}))`;
      } else if (name === "sqrt") {
        while (s[i] === " ") i++;
        if (s[i] === "[") {
          const end = s.indexOf("]", i);
          const n = end < 0 ? null : texToInput(s.slice(i + 1, end));
          i = end + 1;
          const a = take();
          if (n === null || a === null || end < 0) return null;
          out += `root(${a}, ${n})`;
        } else {
          const a = take();
          if (a === null) return null;
          out += `sqrt(${a})`;
        }
      } else if (name === "cdot" || name === "times") out += "*";
      else if (name === "div") out += "/";
      else if (name === "pi") out += " pi ";
      else if (name === "infty") out += " inf ";
      else if (name === "%") out += "%";
      else if (["sin", "cos", "tan", "sec", "csc", "cot", "ln", "log", "exp", "sinh", "cosh", "tanh"].includes(name)) out += ` ${name}`;
      else if (name === "arcsin" || name === "arccos" || name === "arctan") out += ` a${name.slice(3)}`;
      else if (new RegExp(`^(?:${GREEK})$`).test(name)) out += ` ${name.replace(/^var/, "")}`;
      else return null;
    } else if (c === "^") {
      i++;
      const a = take();
      if (a === null) return null;
      out += `^(${a})`;
    } else if (c === "_") {
      i++;
      const a = take();
      if (a === null || !/^[A-Za-z0-9]+$/.test(a.trim())) return null;
      out = out.trimEnd() + `_${a.trim()}`;
    } else if (c === "{") {
      const g = group(s, i);
      const inner = g && texToInput(g[0]);
      if (!g || inner === null) return null;
      out += `(${inner})`;
      i = g[1];
    } else if (/[0-9A-Za-z.+\-*/()=,' ]/.test(c)) {
      out += c;
      i++;
    } else return null;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** A function applied without brackets ("sin x") is ambiguous to a machine: not imported. */
const bareFunction = /\b(?:a?sin|a?cos|a?tan|sec|csc|cot|ln|log|exp|sinh|cosh|tanh)\b(?!\s*\()/;

/** The given in one formula, or null. */
export function givenFrom(tex: string): Given | null {
  const body = tex.trim().replace(/[.,;]$/, "");
  if (body.length > 160 || (body.match(/(?<![<>!=\\])=(?!=)/g) || []).length !== 1) return null;
  const input = texToInput(body);
  if (!input || bareFunction.test(input)) return null;
  const [lhs, rhs] = input.split("=").map((p) => p.trim());
  if (!lhs || !rhs) return null;
  const probe = new Calculator();
  const fn = /^([A-Za-z][A-Za-z_0-9]*)\s*\(\s*([a-z](?:\s*,\s*[a-z])*)\s*\)$/.exec(lhs);
  try {
    if (fn) {
      const params = fn[2].split(",").map((p) => p.trim());
      if (reserved(fn[1]) || !params.every((p) => new RegExp(`(?<![A-Za-z_])${p}(?![A-Za-z_])`).test(rhs))) return null;
      probe.evaluate(`${fn[1]}(${params.join(", ")}) = ${rhs}`);
      // Every other name in the formula must be a number the calculator knows: try it.
      for (const p of params) probe.evaluate(`${p} = 0.5`);
      const r = (() => {
        try {
          return probe.evaluate(`${fn[1]}(${params.join(", ")})`);
        } catch (e) {
          return /has no value yet/.test(String((e as Error).message)) ? null : { kind: "value" as const };
        }
      })();
      if (!r || r.kind === "formula") return null;
      return { tex: body, input: prepare(`${fn[1]}(${params.join(", ")}) = ${rhs}`) };
    }
    if (!/^[A-Za-z][A-Za-z_0-9]*$/.test(lhs) || reserved(lhs)) return null;
    const r = probe.evaluate(`${lhs} = ${rhs}`);
    return r.kind === "assign" ? { tex: body, input: `${lhs} = ${rhs}` } : null;
  } catch {
    return null;
  }
}

/** The givens in the formulas under `root`, in reading order, each once. */
export function givensIn(root: Element | null): Given[] {
  if (!root) return [];
  const out: Given[] = [];
  for (const a of Array.from(root.querySelectorAll('annotation[encoding="application/x-tex"]'))) {
    const g = givenFrom(a.textContent || "");
    if (g && !out.some((o) => o.input === g.input)) out.push(g);
    if (out.length >= 8) break;
  }
  return out;
}
