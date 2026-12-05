// The formulas in an item's text that the calculator can take over as they stand, so that nobody
// has to retype $k = 4.5\,\text{N/m}$ or $f(x) = 3x^2 - 2x$ (components/CalcImport.tsx puts a small
// button beside each).
//
// Two shapes are offered, as in Study Reader: a name set to a number (units after it are left
// out), and a function of single-letter variables. Each is then tried on a fresh calculator, and
// offered only when it reads, the variables of a function are all used in its formula, and every
// other name in it is something the calculator knows: an equation to solve, a probability
// statement or a formula with unknowns in it is left alone, since a wrong import would be worse
// than none. A letter may be Greek ($\lambda = 0.5$), but not $\Delta t = 0.1$, which the
// calculator reads as Δ times t.
import { Calculator, Fn, isNum } from "./engine";
import { GREEK, latexToExpr } from "./latex";
import { RESERVED } from "./names";
import { walk } from "./parse";

export interface Given {
  tex: string; // as printed in the question
  latex: string; // what the calculator is given (LaTeX, as if typed)
  name: string; // what it defines, for the button's label
}

const LETTER = String.raw`(?:[A-Za-z]|\\(?:${Object.keys(GREEK).join("|")})(?![A-Za-z]))`;
const NAME = String.raw`${LETTER}(?:_(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9]))?`;
const FUNCTION = new RegExp(String.raw`^(${NAME})\s*(?:\\left)?\(\s*(${NAME}(?:\s*,\s*${NAME})*)\s*(?:\\right)?\)\s*=\s*\S`);
const VARIABLE = new RegExp(String.raw`^(${NAME})\s*=\s*(.+)$`, "s");
const UNITS = /(?:\\[,;:! ]|\\quad|~|\s)*\\(?:text|textrm|mathrm|mathit|operatorname)\s*\{.*$/s;

/** f_{1} or f_1 → f_1, \lambda → λ, as the calculator names it. */
const plainName = (tex: string): string => tex.replace(/_\{?([A-Za-z0-9]+)\}?/, "_$1").replace(/^\\([A-Za-z]+)/, (m, cmd: string) => GREEK[cmd] ?? m);

/** The given in one formula, or null. */
export function givenFrom(tex: string): Given | null {
  const body = tex.trim().replace(/(?:\\[,;:! ]|\s)*[.,;]$/, ""); // a sentence's comma or full stop inside the math
  if (!body || body.length > 160) return null;
  try {
    if (FUNCTION.test(body)) {
      const probe = new Calculator();
      const [name, fn] = probe.evaluate(latexToExpr(body, []));
      if (!name || !(fn instanceof Fn) || !fn.body) return null;
      const used = new Set<string>();
      for (const n of walk(fn.body)) if (n.k === "name") used.add(n.id);
      if (!fn.params.every((p) => used.has(p))) return null;
      // Nothing else in it is unknown: f at 0.5, 0.5, … is a number.
      if (!isNum(probe.compute(`${name}(${fn.params.map(() => "0.5").join(", ")})`, 100_000, true))) return null;
      return { tex: body, latex: body, name: fn.label };
    }
    const v = VARIABLE.exec(body);
    if (!v) return null;
    const name = plainName(v[1]);
    const value = v[2].replace(UNITS, "").trim();
    // Only a given: a number, not a formula (letters other than in commands like \frac or \pi).
    if (!value || value.includes("=") || /[A-Za-z]/.test(value.replace(/\\[A-Za-z]+/g, ""))) return null;
    if (RESERVED.has(name)) return null;
    const latex = `${v[1]}=${value}`;
    const [, stored] = new Calculator().evaluate(latexToExpr(latex, []));
    return isNum(stored) ? { tex: body, latex, name } : null;
  } catch {
    return null;
  }
}
