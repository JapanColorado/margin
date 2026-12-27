// A calculator row, for the web panel (Panel.tsx) and the Kindle app (kindle/core): what is kept of its result, and
// what a question with "arithmetic" as its calculator leaves out.
import { ASSIGNMENT, DEFINITION, FORMULA_VALUE, FUNCTION_VALUE, Fn, Formula, Roots, formatValue, rootsText, type Calculator, type Value } from "./engine";
import { storeValue } from "./format";
import { PRIME, SPECIAL } from "./names";
import { walk } from "./parse";

/** The result and value columns for an evaluated row. */
export function stored(value: Value | Fn): { result: string; value: string } {
  if (value instanceof Fn) return { result: value.signature, value: FUNCTION_VALUE };
  if (value instanceof Formula) return { result: value.latex, value: FORMULA_VALUE };
  if (value instanceof Roots) return { result: rootsText(value), value: JSON.stringify({ var: value.variable, roots: value.values.map(storeValue), more: value.more }) };
  return { result: formatValue(value), value: storeValue(value) };
}

export const OFF = "Derivatives, integrals, sums and solve are switched off for this question";

/** Whether an expression uses what an "arithmetic" item leaves out: d/dx, f', ∫, Σ, Π, solve. */
export function offHere(calc: Calculator, expr: string): boolean {
  const d = DEFINITION.exec(expr);
  const a = d ? null : ASSIGNMENT.exec(expr);
  let tree;
  try {
    tree = calc.parse(d ? d[3] : a ? a[2] : expr);
  } catch {
    return false; // working it out says what is wrong
  }
  for (const n of walk(tree)) {
    if (n.k === "call" && n.f.k === "name" && SPECIAL.has(n.f.id)) return true;
    if (n.k === "call" && n.f.k === "call") return true; // diff(f, x)(2)
    if (n.k === "name" && n.id.includes(PRIME)) return true;
  }
  return false;
}
