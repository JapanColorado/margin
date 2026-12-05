// The calculator panel, after Study Reader's (calculator.html with its CalculatorPanel): a history
// of rows above a MathLive input, results typeset with KaTeX, a decimal / fraction switch on each
// result, a plot under each function of one variable, solutions to click, and ↑ for earlier lines.
// A sheet at the bottom of a phone, a floating panel on a desktop; it never covers the question with
// a backdrop. The history is the book's (calc/history.ts); the engine is calc/engine.ts, which never
// sees an answer.
import katex from "katex";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ASSIGNMENT,
  CalcError,
  Calculator,
  DEFINITION,
  FORMULA_VALUE,
  FUNCTION_VALUE,
  Fn,
  Formula,
  HELP,
  PREVIEW_STEPS,
  Roots,
  formatValue,
  nameLatex,
  rootsText,
  signatureLatex,
  valueKind,
  type Value,
} from "./engine";
import { parseValue, storeValue } from "./format";
import { loadDegrees, loadHistory, saveDegrees, saveHistory, type Saved } from "./history";
import { exprToLatex, fractionLatex, fractionOf, latexToExpr, LatexError, numberLatex } from "./latex";
import MathField, { setFieldValue } from "./MathField";
import { touchScreen, watchKeyboard, type MathfieldElement } from "./mathlive";
import { PRIME, SPECIAL } from "./names";
import { isQ, type Num } from "./num";
import { walk } from "./parse";
import { Plot } from "./Plot";
import { answerFor, closeCalculator, takeImports, useCalculatorState } from "./store";
import "../styles/calculator.css";

interface Entry extends Saved {
  key: number;
  fn?: Fn | null;
}

// One calculator for the visit; its history is the book's and is read again when the book changes.
const calc = new Calculator(loadDegrees());
let entries: Entry[] = [];
let loaded: number | null | undefined; // the book `entries` belongs to (undefined: none read yet)
let nextKey = 1;

/** Rebuild `ans`, variables and functions from a saved row: numbers by their saved values rather than
 * by working them out again (the angle unit may differ now); definitions are read again. */
function restore(e: Entry): void {
  const kind = valueKind(e.value);
  if (kind === "function") {
    e.fn = null;
    const m = DEFINITION.exec(e.expr);
    if (m) {
      try {
        e.fn = calc.define(m[1], m[2].split(",").map((p) => p.trim()), m[3]);
      } catch (err) {
        if (!(err instanceof CalcError)) throw err;
      }
    }
    return;
  }
  if (kind !== "number") return;
  const value = parseValue(e.value);
  const m = ASSIGNMENT.exec(e.expr);
  if (m) calc.store(m[1], value);
  calc.ans = value;
}

function showBook(book: number | null): void {
  if (loaded === book) return;
  calc.reset();
  entries = loadHistory(book).map((s) => {
    const e: Entry = { ...s, key: nextKey++ };
    restore(e);
    return e;
  });
  loaded = book;
}

function persist(): void {
  if (loaded === undefined) return;
  saveHistory(
    loaded,
    entries.map(({ expr, latex, result, value }) => ({ expr, latex, result, value })),
  );
}

function replay(): void {
  calc.reset();
  for (const e of entries) restore(e);
}

/** The result and value columns for an evaluated row. */
function stored(value: Value | Fn): { result: string; value: string } {
  if (value instanceof Fn) return { result: value.signature, value: FUNCTION_VALUE };
  if (value instanceof Formula) return { result: value.latex, value: FORMULA_VALUE };
  if (value instanceof Roots) return { result: rootsText(value), value: JSON.stringify({ var: value.variable, roots: value.values.map(storeValue), more: value.more }) };
  return { result: formatValue(value), value: storeValue(value) };
}

const OFF = "Derivatives, integrals, sums and solve are switched off for this question";

/** Whether an expression uses what an "arithmetic" item leaves out: d/dx, f', ∫, Σ, Π, solve. */
function offHere(expr: string): boolean {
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

/** Thousands separators as Desmos shows them: 12,345 and 1,234,567.5, but 1234. */
function grouped(latex: string): string {
  return latex.replace(/(?<![\d.])\d{5,}/g, (run) => run.replace(/\B(?=(\d{3})+$)/g, "{,}"));
}

/** A typed line's long numbers grouped the same way for reading, with thin spaces (12 345): a comma
 * there would read as between arguments, f(1,234). Not after a decimal point, nor in a subscript
 * (x_{12345}); only what is shown, never what is kept, edited or copied. */
function groupedTyped(latex: string): string {
  return latex.replace(/(?<![\d.]|_\{?)\d{5,}/g, (run) => run.replace(/\B(?=(\d{3})+$)/g, "\\,"));
}

function Tex({ tex, className }: { tex: string; className?: string }) {
  const html = useMemo(() => katex.renderToString(tex, { throwOnError: false, strict: "ignore" }), [tex]);
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

interface Preview {
  result?: string;
  fraction?: string | null;
  error?: string;
  plain?: boolean;
}

interface View {
  kind: "function" | "formula" | "roots" | "number";
  latex: string;
  fn?: Fn | null;
  derivative?: string | null;
  signature?: string;
  args?: number;
  variable?: string;
  roots?: string[];
  rootValues?: Num[];
  exact?: boolean;
  more?: boolean;
  result?: string;
  fraction?: string | null;
  decimalLabel?: string | null;
  fractionLabel?: string | null;
}

function view(e: Entry, full: boolean): View {
  const kind = valueKind(e.value);
  const latex = e.latex || exprToLatex(e.expr);
  if (kind === "function") {
    const fn = e.fn ?? null;
    return { kind, latex, fn, signature: fn ? signatureLatex(fn) : "", args: fn ? fn.params.length : 0, derivative: fn && full ? calc.derivativeLatex(fn) : null };
  }
  if (kind === "formula") return { kind, latex, result: e.result };
  if (kind === "roots") {
    const data = JSON.parse(e.value) as { var: string; roots: string[]; more?: boolean };
    const values = data.roots.map(parseValue);
    return { kind, latex, variable: nameLatex(data.var), roots: values.map((v) => numberLatex(formatValue(v))), rootValues: values, more: !!data.more, exact: values.every((v) => isQ(v)) };
  }
  const fraction = fractionOf(parseValue(e.value));
  return {
    kind,
    latex,
    result: numberLatex(e.result),
    fraction: fraction ? fractionLatex(fraction) : null,
    // Labels for the decimal / fraction switch: a preview of the form it switches to.
    decimalLabel: fraction ? (Number(fraction.n) / Number(fraction.d)).toFixed(1).replace("-0.0", "0.0") : null,
    fractionLabel: fraction ? (fraction.n < 10n && fraction.n > -10n && fraction.d < 10n ? fractionLatex(fraction) : "\\frac{a}{b}") : null,
  };
}

const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => undefined);

export default function CalculatorPanel() {
  const { site, level, book, imports } = useCalculatorState();
  const full = level === "full";
  showBook(book);
  const [, setTick] = useState(0);
  const rerender = () => setTick((t) => t + 1);
  const [preview, setPreview] = useState<Preview>({});
  const [fractions, setFractions] = useState<Set<number>>(() => new Set());
  const [placed, setPlaced] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const [menu, setMenu] = useState<{ key: number; x: number; y: number } | null>(null);
  const [plots, setPlots] = useState(0); // goes up when what a plot uses may have changed
  const [degrees, setDegrees] = useState(calc.degrees);
  const field = useRef<MathfieldElement | null>(null);
  const draft = useRef(""); // what the input holds
  const recall = useRef({ at: entries.length, draft: "" }); // walking back with ↑: at = entries.length is the draft
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);

  // A new book: its own history, an empty input.
  useLayoutEffect(() => {
    recall.current = { at: entries.length, draft: "" };
    setFractions(new Set());
    setPlaced(null);
    if (field.current) setInput("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book]);
  useEffect(() => {
    if (!touchScreen()) field.current?.focus();
  }, []);
  // The newest row in view, when one is added and when a book's history is shown; and kept in
  // view while the input or the preview grows, unless the history was scrolled up.
  const pinned = useRef(true);
  useLayoutEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
    pinned.current = true;
  }, [entries.length, book]);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const onScroll = () => {
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    };
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    el.addEventListener("scroll", onScroll);
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  });
  // Room under the page for the sheet, so the question can be scrolled clear of it.
  useEffect(() => {
    document.documentElement.classList.add("calc-open");
    return () => document.documentElement.classList.remove("calc-open");
  }, []);
  // An on-screen keyboard (the phone's own, which shrinks the visual viewport, or MathLive's) must
  // not cover the sheet: lift it above whichever is up.
  useEffect(() => {
    const vv = window.visualViewport;
    let system = 0;
    let math = 0;
    const place = () => panel.current?.style.setProperty("--calc-lift", `${Math.max(system, math)}px`);
    const onViewport = () => {
      if (vv) system = Math.round(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
      place();
    };
    onViewport();
    vv?.addEventListener("resize", onViewport);
    vv?.addEventListener("scroll", onViewport);
    const stop = watchKeyboard((h) => {
      math = h;
      place();
    });
    return () => {
      vv?.removeEventListener("resize", onViewport);
      vv?.removeEventListener("scroll", onViewport);
      stop();
    };
  }, []);

  const answer = answerFor(site);
  // The last number, as it is shown: a fraction when its switch is on.
  const last = [...entries].reverse().find((e) => valueKind(e.value) === "number");
  const lastFraction = last && fractions.has(last.key) ? fractionOf(parseValue(last.value)) : null;
  const lastText = last ? (lastFraction ? `${lastFraction.n}/${lastFraction.d}` : last.result) : null;

  function setInput(latex: string, focus = false): void {
    const mf = field.current;
    if (!mf) return;
    setFieldValue(mf, latex); // its input event refreshes the preview
    draft.current = latex;
    if (focus) {
      mf.focus();
      mf.executeCommand("moveToMathfieldEnd");
    }
  }

  /** The live result while typing; unfinished input shows nothing (errors show on Enter). A definition shows its derivative. */
  function refresh(latex: string): void {
    draft.current = latex;
    let value: Value | null = null;
    try {
      let expr = latexToExpr(latex, calc.functionNames());
      if (!full && offHere(expr)) return setPreview({});
      const d = DEFINITION.exec(expr);
      if (d) {
        const fn = calc.makeFunction(d[1], d[2].split(",").map((p) => p.trim()), d[3]);
        return setPreview({ result: (full && calc.derivativeLatex(fn)) || "", plain: true });
      }
      const a = ASSIGNMENT.exec(expr);
      if (a) expr = a[2];
      value = expr.trim() ? calc.compute(expr, PREVIEW_STEPS, true) : null;
    } catch (e) {
      if (!(e instanceof LatexError || e instanceof CalcError)) throw e;
      value = null;
    }
    if (value === null) setPreview({});
    else if (value instanceof Formula) setPreview({ result: value.latex });
    else if (value instanceof Roots) {
      const v = view({ key: -1, expr: "", latex: " ", ...stored(value) }, full);
      setPreview({ result: `${v.variable}${v.exact ? "=" : "\\approx"}` + (v.roots ?? []).join(",\;") + (v.more ? ",\;\\ldots" : ""), plain: true });
    } else {
      const fraction = fractionOf(value);
      setPreview({ result: numberLatex(formatValue(value)), fraction: fraction ? fractionLatex(fraction) : null });
    }
  }

  /** Works out what was typed; on success it joins the history and the input clears. Returns the error, or null. */
  function submit(latex: string): string | null {
    if (!latex.trim()) return "";
    let entry: Entry;
    try {
      const expr = latexToExpr(latex, calc.functionNames());
      if (!full && offHere(expr)) throw new CalcError(OFF);
      const [, value] = calc.evaluate(expr);
      entry = { key: nextKey++, expr, latex, ...stored(value), fn: value instanceof Fn ? value : undefined };
    } catch (e) {
      if (!(e instanceof LatexError || e instanceof CalcError)) throw e;
      setPreview({ error: e.message });
      return e.message;
    }
    entries = [...entries, entry];
    persist();
    recall.current = { at: entries.length, draft: "" };
    setPlaced(null);
    setInput("");
    setPreview({});
    setPlots((n) => n + 1); // a variable or function they use may have changed
    rerender();
    return null;
  }

  /** Define a formula of the question (components/CalcImport.tsx), keeping what was being typed. */
  function importMath(latex: string): void {
    const typed = draft.current;
    const error = submit(latex);
    if (error === null) {
      if (typed) setInput(typed);
      return;
    }
    setInput(latex, true);
    setPreview({ error });
  }
  useEffect(() => {
    for (const latex of takeImports()) importMath(latex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imports]);

  function insert(latex: string, selectionMode: "after" | "placeholder" = "after"): void {
    const mf = field.current;
    if (!mf) return;
    mf.focus();
    mf.insert(latex, { insertionMode: "replaceSelection", selectionMode });
    refresh(mf.value);
  }

  function remove(key: number): void {
    entries = entries.filter((e) => e.key !== key);
    persist();
    replay();
    recall.current = { at: entries.length, draft: "" };
    setPlots((n) => n + 1);
    refresh(draft.current);
    rerender();
  }

  function clear(): void {
    entries = [];
    persist();
    calc.reset();
    recall.current = { at: 0, draft: "" };
    setPlaced(null);
    setInput("");
    rerender();
  }

  function toggleDegrees(): void {
    calc.degrees = !calc.degrees;
    saveDegrees(calc.degrees);
    setDegrees(calc.degrees); // derivatives of sin and the like change with the unit
    setPlots((n) => n + 1);
    refresh(draft.current);
  }

  const views = entries.map((e) => [e, view(e, full)] as const);
  const menuEntry = menu ? entries.find((e) => e.key === menu.key) : undefined;

  return (
    <aside
      ref={panel}
      className="calc"
      role="dialog"
      aria-label="Calculator"
      data-testid="calculator"
      data-level={level}
      onKeyDown={(e) => {
        // The page's own shortcuts (Enter to check, 1-3 for confidence) must not fire from here.
        e.stopPropagation();
        if (e.key === "Escape") {
          if (menu) setMenu(null);
          else closeCalculator();
        }
      }}
    >
      <header className="calc-head">
        <strong>Calculator</strong>
        {!full && (
          <span className="calc-limit" title={OFF}>
            Arithmetic only
          </span>
        )}
        <span className="calc-head-actions">
          <button type="button" className="calc-tool calc-angle" aria-pressed={degrees} title="Angle unit for trigonometry: radians or degrees" onClick={toggleDegrees}>
            {degrees ? "DEG" : "RAD"}
          </button>
          <button type="button" className="calc-tool" aria-pressed={help} aria-label="How to type" title="How to type" onClick={() => setHelp(!help)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
              <path d="M12 17h.01" />
            </svg>
          </button>
          <button type="button" className="calc-tool" aria-label="Clear the history" title={book === null ? "Clear the history of questions with no book" : "Clear this book's calculator history"} onClick={clear} disabled={!entries.length}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18" />
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
              <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            </svg>
          </button>
          <button type="button" className="calc-tool" aria-label="Close the calculator" title="Close the calculator" onClick={closeCalculator}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </span>
      </header>

      {help && (
        <div className="calc-help" role="note" data-testid="calc-help">
          {full ? HELP : HELP.split("\n").filter((l) => !/^(Derivatives|int for|solve\()/.test(l)).join("\n")}
        </div>
      )}

      <div className="calc-history" ref={list} aria-live="polite" data-testid="calc-history">
        {entries.length === 0 ? (
          <div className="calc-empty">
            <div>
              <Tex tex="\frac{\sqrt{2}}{3}\sin\left(\frac{\pi}{4}\right)+3^2" />
              <br />
              <b>/</b> for a fraction, <b>^</b> a power, <b>sqrt</b> a root; → steps out.
              <br />
              <Tex tex="f(x)=x^3+2x" />, then <Tex tex="f(2)" />
              {full ? (
                <>
                  , <Tex tex="f^{\prime}(2)" />; <b>ddx</b> for <Tex tex="\frac{d}{dx}" />, <b>int</b> for <Tex tex="\int" />.
                </>
              ) : (
                "."
              )}
            </div>
          </div>
        ) : (
          views.map(([e, v]) => (
            <div
              key={e.key}
              className="calc-row"
              data-testid="calc-row"
              data-kind={v.kind}
              onClick={(ev) => {
                const t = ev.target as Element;
                if (t.closest(".calc-toggle") || t.closest(".calc-plot") || ev.detail > 1) return; // part of a double-click
                if (v.kind === "function") {
                  if (v.signature) insert(v.signature.replace(/\\left\((.*)\\right\)$/, () => `\\left(${Array(v.args).fill("#?").join(",")}\\right)`), "placeholder");
                } else if (v.kind === "roots") {
                  const chip = t.closest<HTMLElement>(".calc-root");
                  insert((v.roots ?? [])[chip ? Number(chip.dataset.i) : 0]);
                } else insert(v.kind === "formula" ? (v.result ?? "") : fractions.has(e.key) && v.fraction ? v.fraction : (v.result ?? ""));
              }}
              onDoubleClick={(ev) => {
                const t = ev.target as Element;
                if (!t.closest(".calc-toggle") && !t.closest(".calc-plot")) setInput(v.latex, true);
              }}
              onContextMenu={(ev) => {
                ev.preventDefault();
                const box = panel.current?.getBoundingClientRect();
                setMenu({ key: e.key, x: ev.clientX - (box?.left ?? 0), y: ev.clientY - (box?.top ?? 0) });
              }}
            >
              <div className="calc-expr">
                <Tex tex={groupedTyped(v.latex)} />
              </div>
              {v.kind === "function" && (
                <>
                  {v.derivative && (
                    <div className="calc-deriv" data-testid="calc-derivative">
                      <Tex tex={v.derivative} />
                    </div>
                  )}
                  {v.fn && v.fn.params.length === 1 && (
                    <Plot calc={calc} fn={v.fn} derived={full ? derivedOf(v.fn) : null} name={v.fn.label} version={plots} />
                  )}
                </>
              )}
              {v.kind === "formula" && (
                <div className="calc-result" data-testid="calc-out" data-result={e.result}>
                  <Tex className="calc-value" tex={"=" + (v.result ?? "")} />
                </div>
              )}
              {v.kind === "roots" && (
                <div className="calc-roots" data-testid="calc-out" data-result={e.result}>
                  <Tex tex={(v.variable ?? "") + (v.exact ? "=" : "\\approx")} />
                  {(v.roots ?? []).map((r, i) => (
                    <button key={i} type="button" className="calc-root" data-i={i} title="Put this solution in the input">
                      <Tex tex={grouped(r)} />
                    </button>
                  ))}
                  {v.more && (
                    <span className="calc-more" title="There are more: give limits, as in solve(…, x, 0, 10)">
                      and more
                    </span>
                  )}
                </div>
              )}
              {v.kind === "number" && (
                <div className="calc-result" data-testid="calc-out" data-result={e.result}>
                  <Tex className="calc-value" tex={"=" + grouped(fractions.has(e.key) && v.fraction ? v.fraction : (v.result ?? ""))} />
                  {v.fraction && (
                    <button
                      type="button"
                      className="calc-toggle"
                      data-testid="calc-toggle"
                      title={fractions.has(e.key) ? "Show as a decimal" : "Show as a fraction"}
                      aria-label={fractions.has(e.key) ? "Show as a decimal" : "Show as a fraction"}
                      onClick={() => {
                        const next = new Set(fractions);
                        if (next.has(e.key)) next.delete(e.key);
                        else next.add(e.key);
                        setFractions(next);
                      }}
                    >
                      {fractions.has(e.key) ? v.decimalLabel : <Tex tex={v.fractionLabel ?? ""} />}
                    </button>
                  )}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className="calc-composer">
        <MathField
          shortcuts={full ? "calc" : "answer"}
          field={field}
          label="Calculation"
          className="calc-input"
          hostClassName="calc-field"
          placeholder="Calculate…"
          testId="calc-input"
          onInput={(latex) => {
            setPlaced(null);
            refresh(latex);
          }}
          onKeyDown={(e) => {
            const mf = field.current;
            if (!mf) return;
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              if (mf.value.trim()) submit(mf.value);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (mf.value) {
                mf.mode = "math"; // also leaves LaTeX mode, entered with \
                setInput("");
              } else closeCalculator();
            }
          }}
          onCommit={() => {
            const mf = field.current;
            if (mf && mf.value.trim()) submit(mf.value);
          }}
          onMoveOut={(e) => {
            const dir = e.detail.direction;
            if ((dir !== "upward" && dir !== "downward") || !entries.length) return;
            e.preventDefault();
            const r = recall.current;
            if (r.at === entries.length) r.draft = draft.current;
            r.at = Math.max(0, Math.min(entries.length, r.at + (dir === "upward" ? -1 : 1)));
            setInput(r.at < entries.length ? entries[r.at].latex : r.draft);
            field.current?.executeCommand("moveToMathfieldEnd");
          }}
        />
        <div className={`calc-preview${preview.error ? " is-bad" : ""}`} role={preview.error ? "alert" : undefined} data-testid="calc-preview">
          {preview.error ? (
            preview.error
          ) : preview.result ? (
            <>
              <Tex tex={(preview.plain ? "" : "=") + grouped(preview.result)} />
              {preview.fraction && <Tex className="calc-alt" tex={"=" + preview.fraction} />}
            </>
          ) : null}
        </div>
      </div>
      <div className="calc-hint">Enter to calculate · ↑ for earlier lines</div>

      {answer && lastText && (
        <div className="calc-use">
          <button
            type="button"
            className="btn"
            data-testid="calc-use"
            onClick={() => {
              answer(lastText);
              setPlaced(lastText);
            }}
          >
            Use {lastText} as the answer
          </button>
          {placed === lastText && <span className="muted small">Placed.</span>}
        </div>
      )}

      {menu && menuEntry && (
        <RowMenu
          entry={menuEntry}
          v={view(menuEntry, full)}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onEdit={(latex) => setInput(latex, true)}
          onDelete={() => remove(menuEntry.key)}
        />
      )}
    </aside>
  );
}

function derivedOf(fn: Fn): Fn | null {
  try {
    const d = calc.derived(fn, [...fn.params]);
    return d.body ? d : null;
  } catch (e) {
    if (e instanceof CalcError) return null;
    throw e;
  }
}

/** A row's menu (right-click, or a long press on a phone), as Study Reader's. */
function RowMenu({ entry, v, x, y, onClose, onEdit, onDelete }: { entry: Entry; v: View; x: number; y: number; onClose: () => void; onEdit: (latex: string) => void; onDelete: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [onClose]);
  const items: [string, () => void][] = [];
  if (v.kind === "number") {
    items.push(["Copy result", () => copy(entry.result)]);
    const f = fractionOf(parseValue(entry.value));
    if (f) items.push(["Copy as fraction", () => copy(`${f.n}/${f.d}`)]);
  } else if (v.kind === "formula") items.push(["Copy formula (LaTeX)", () => copy(entry.result)]);
  else if (v.kind === "roots") items.push(["Copy solutions", () => copy(entry.result)]);
  else if (v.derivative) items.push(["Copy derivative (LaTeX)", () => copy(v.derivative as string)]);
  items.push([v.kind === "function" ? "Copy definition" : "Copy expression", () => copy(entry.expr)]);
  items.push(["Copy LaTeX", () => copy(v.latex)]);
  items.push([v.kind === "function" ? "Edit definition" : "Edit expression", () => onEdit(v.latex)]);
  items.push(["Delete", onDelete]);
  return (
    <div className="calc-menu" role="menu" ref={ref} style={{ left: Math.max(4, x - 8), top: Math.max(4, y - 8) }} data-testid="calc-menu">
      {items.map(([label, act]) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          className={label === "Delete" ? "calc-menu-danger" : undefined}
          onClick={() => {
            act();
            onClose();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

