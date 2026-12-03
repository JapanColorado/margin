// Runs the page's calculator (web/src/calc, lib/grading.ts) on tests/calc_cases.json and prints
// what it gives, in the fixture's own shape, for tests/test_calc_parity.py to compare.
//   node tests/calc_parity.mjs <web/src dir URL> <cases.json path>
import { readFileSync } from "node:fs";

const [srcUrl, casesPath] = process.argv.slice(2);
const engine = await import(new URL("calc/engine.ts", srcUrl));
const latex = await import(new URL("calc/latex.ts", srcUrl));
const format = await import(new URL("calc/format.ts", srcUrl));
const grading = await import(new URL("lib/grading.ts", srcUrl));
const { Calculator, CalcError, Formula, Roots, Fn, isNum } = engine;
const cases = JSON.parse(readFileSync(casesPath, "utf8"));

const enc = (v) => (Number.isNaN(v) ? "nan" : v === Infinity ? "inf" : v === -Infinity ? "-inf" : v);
const number = (v) => {
  const out = { value: format.storeValue(v), text: format.formatValue(v) };
  if (typeof v === "number") out.float = true;
  return out;
};
const result = (v) => {
  if (v instanceof Fn) return { function: v.signature };
  if (v instanceof Formula) return { formula: v.text };
  if (v instanceof Roots) return { roots: v.values.map(format.storeValue), more: v.more };
  if (isNum(v)) return number(v);
  return { unknown: String(v) };
};
const guard = (f) => {
  try {
    return f();
  } catch (e) {
    if (e instanceof CalcError) return { error: e.message };
    return { crash: `${e?.constructor?.name}: ${e?.message}` };
  }
};
const computed = (expr, degrees = false) => guard(() => result(new Calculator(degrees).compute(expr)));

const out = {};
out.latex = cases.latex.map((c) => {
  const row = { latex: c.latex };
  for (const [mode, fns] of [["quiz", null], ["calc", []]]) {
    try {
      row[mode] = latex.latexToExpr(c.latex, fns);
    } catch (e) {
      row[mode] = e instanceof latex.LatexError ? { error: e.message } : { crash: `${e?.constructor?.name}: ${e?.message}` };
    }
  }
  if (typeof row.quiz === "string") row.value = computed(row.quiz);
  return row;
});
out.compute = cases.compute.map((c) => ({ expr: c.expr, ...computed(c.expr) }));
out.degrees = cases.degrees.map((c) => ({ expr: c.expr, ...computed(c.expr, true) }));
out.answers = cases.answers.map((c) => {
  try {
    return { text: c.text, value: enc(grading.parseNumber(c.text)) };
  } catch (e) {
    return e instanceof grading.NumberParseError ? { text: c.text, error: e.message } : { text: c.text, crash: `${e?.constructor?.name}: ${e?.message}` };
  }
});
out.sessions = cases.sessions.map((s) => {
  const calc = new Calculator(s.degrees);
  return {
    degrees: s.degrees,
    steps: s.steps.map((step) => ({
      input: step.input,
      ...guard(() => {
        const [name, value] = calc.evaluate(step.input);
        const row = { name, ...result(value) };
        if (value instanceof Fn) row.derivative = calc.derivativeLatex(value) !== null;
        return row;
      }),
    })),
  };
});
out.values = cases.values.map((c) => {
  const v = format.parseValue(c.value);
  const row = { value: format.storeValue(v), text: format.formatValue(v) };
  if (typeof v === "number") row.float = true;
  const f = latex.fractionOf(v);
  row.fraction = f === null ? null : `${f.n}/${f.d}`;
  if (f !== null) row.fraction_latex = latex.fractionLatex(f);
  row.latex = latex.numberLatex(row.text);
  return row;
});
process.stdout.write(JSON.stringify(out));
