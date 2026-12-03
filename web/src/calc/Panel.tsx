// The calculator panel: a sheet at the bottom of a phone, a floating panel on a desktop. It
// stays beside the question and never covers it with a backdrop.
import katex from "katex";
import { useEffect, useMemo, useRef, useState } from "react";
import { CalcError, Calculator, type Result } from "./engine_mathjs";
import { givensIn, type Given } from "./givens";
import { answerFor, closeCalculator, takeImports, useCalculatorState } from "./store";
import "../styles/calculator.css";

interface Row {
  id: number;
  tex: string | null;
  input: string;
  result: Result;
}

// One calculator for the whole visit: variables, functions and history outlive the panel.
const calc = new Calculator();
let history: Row[] = [];
let nextId = 1;
let degrees = false;

function Tex({ tex, className }: { tex: string; className?: string }) {
  const html = useMemo(() => katex.renderToString(tex, { throwOnError: false, strict: "ignore" }), [tex]);
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

const KEYS: { label: string; insert: string; full?: boolean; name: string }[] = [
  { label: "(", insert: "(", name: "open bracket" },
  { label: ")", insert: ")", name: "close bracket" },
  { label: "^", insert: "^", name: "power" },
  { label: "√", insert: "sqrt(", name: "square root" },
  { label: "π", insert: "pi", name: "pi" },
  { label: "ans", insert: "ans", name: "the last result" },
  { label: "d/dx", insert: "diff(", full: true, name: "derivative" },
  { label: "∫", insert: "integral(", full: true, name: "integral" },
  { label: "solve", insert: "solve(", full: true, name: "solve an equation" },
];

export default function CalculatorPanel() {
  const { site, level, version, imports } = useCalculatorState();
  const [rows, setRows] = useState<Row[]>(history);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deg, setDeg] = useState(degrees);
  const [placed, setPlaced] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const panel = useRef<HTMLElement>(null);
  const full = level === "full";

  calc.level = full ? "full" : "arithmetic";
  calc.degrees = deg;

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const givens = useMemo<Given[]>(() => givensIn(site), [site, version]);
  useEffect(() => setPlaced(null), [site, version]);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [rows]);
  // Room under the page for the sheet, so the question can be scrolled clear of it.
  useEffect(() => {
    document.documentElement.classList.add("calc-open");
    return () => document.documentElement.classList.remove("calc-open");
  }, []);
  // An on-screen keyboard shrinks the visual viewport, not the layout: keep the sheet above it.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const place = () => {
      const hidden = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      panel.current?.style.setProperty("--calc-lift", `${Math.round(hidden)}px`);
    };
    place();
    vv.addEventListener("resize", place);
    vv.addEventListener("scroll", place);
    return () => {
      vv.removeEventListener("resize", place);
      vv.removeEventListener("scroll", place);
    };
  }, []);

  const preview = useMemo(() => (text.trim() ? calc.preview(text) : null), [text]);
  const answer = answerFor(site);
  const last = [...rows].reverse().find((r) => r.result.kind === "value" || r.result.kind === "assign");
  const lastText = last && (last.result.kind === "value" || last.result.kind === "assign") ? last.result.text : null;

  // `typed`: the line came from the input box, which is then emptied. A formula taken from the
  // question leaves what is being typed alone.
  const run = (line: string, typed = true) => {
    if (!line.trim()) return;
    try {
      const result = calc.evaluate(line);
      const row: Row = { id: nextId++, tex: calc.preview(line), input: line, result };
      history = [...history, row].slice(-60);
      setRows(history);
      if (typed) setText("");
      setError(null);
      setPlaced(null);
    } catch (e) {
      setError(e instanceof CalcError ? e.message : "That cannot be worked out.");
    }
  };
  // Formulas sent from the page by the button beside them (components/CalcImport.tsx), also
  // the one that opened this panel.
  useEffect(() => {
    for (const line of takeImports()) run(line, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imports]);
  const insert = (piece: string) => {
    const el = input.current;
    const at = el?.selectionStart ?? text.length;
    const to = el?.selectionEnd ?? text.length;
    setText(text.slice(0, at) + piece + text.slice(to));
    setError(null);
    requestAnimationFrame(() => {
      el?.focus({ preventScroll: true });
      el?.setSelectionRange(at + piece.length, at + piece.length);
    });
  };
  const clear = () => {
    calc.reset();
    history = [];
    setRows([]);
    setError(null);
    setPlaced(null);
  };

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
        if (e.key === "Escape") closeCalculator();
      }}
    >
      <header className="calc-head">
        <strong>Calculator</strong>
        {!full && <span className="calc-limit">Arithmetic only on this question</span>}
        <span className="calc-head-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-pressed={deg}
            title="Angles in degrees or radians"
            onClick={() => {
              degrees = !deg;
              setDeg(degrees);
            }}
          >
            {deg ? "DEG" : "RAD"}
          </button>
          <button type="button" className="btn btn-small btn-ghost" onClick={clear} disabled={!rows.length}>
            Clear
          </button>
          <button type="button" className="btn btn-small btn-ghost" onClick={closeCalculator}>
            Close
          </button>
        </span>
      </header>

      {givens.length > 0 && (
        <div className="calc-givens" data-testid="calc-givens">
          <span className="calc-label">From the question</span>
          {givens.map((g) => (
            <button key={g.input} type="button" className="calc-chip" onClick={() => run(g.input, false)} title="Use this in the calculator">
              <Tex tex={g.tex} />
            </button>
          ))}
        </div>
      )}

      <ol className="calc-history" ref={list} aria-live="polite">
        {rows.length === 0 && (
          <li className="calc-empty">
            Type a line and press Enter. Results stay exact where they can: <code>1/3 + 1/6</code>, <code>v = 3.2</code>, <code>12v / ans</code>, <code>f(x) = x^3 + 2x</code>, <code>f(2)</code>
            {full ? (
              <>
                , <code>f'(2)</code>, <code>solve(x^2 = 2, x)</code>, <code>integral(x^2, x, 0, 1)</code>.
              </>
            ) : (
              "."
            )}
          </li>
        )}
        {rows.map((r) => (
          <li key={r.id} className="calc-row">
            <div className="calc-in">{r.tex ? <Tex tex={r.tex} /> : <code>{r.input}</code>}</div>
            <Outcome result={r.result} onPick={insert} />
          </li>
        ))}
      </ol>

      <div className={`calc-preview${error ? " is-bad" : ""}`} role={error ? "alert" : undefined}>
        {error ? error : preview ? <Tex tex={`\\displaystyle ${preview}`} /> : text.trim() ? <span className="muted">…</span> : null}
      </div>

      <form
        className="calc-entry"
        onSubmit={(e) => {
          e.preventDefault();
          run(text);
        }}
      >
        <input
          ref={input}
          className="input calc-input"
          type="text"
          inputMode="text"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label="Calculation"
          placeholder="12 * 3.2 / 7"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
        />
        <button type="submit" className="btn btn-primary calc-equals" aria-label="Work it out" disabled={!text.trim()}>
          =
        </button>
      </form>

      <div className="calc-keys">
        {KEYS.filter((k) => full || !k.full).map((k) => (
          <button key={k.label} type="button" className="calc-key" aria-label={k.name} onClick={() => insert(k.insert)}>
            {k.label}
          </button>
        ))}
      </div>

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
            Put {lastText} in the answer box
          </button>
          {placed === lastText && <span className="muted small">Placed. Check it, then submit.</span>}
        </div>
      )}
    </aside>
  );
}

function Outcome({ result, onPick }: { result: Result; onPick: (text: string) => void }) {
  switch (result.kind) {
    case "value":
    case "assign":
      return (
        <div className="calc-out" data-testid="calc-out">
          <span className="calc-eq">=</span> <b>{result.text}</b>
          {result.fraction && <span className="calc-frac">= {result.fraction}</span>}
        </div>
      );
    case "define":
      return (
        <div className="calc-out calc-out-quiet" data-testid="calc-out">
          <span>{result.signature} is defined</span>
          {result.derivativeTex && <Tex tex={result.derivativeTex} className="calc-derivative" />}
        </div>
      );
    case "formula":
      return (
        <div className="calc-out" data-testid="calc-out">
          <span className="calc-eq">=</span> <Tex tex={result.tex} />
        </div>
      );
    case "truth":
      return (
        <div className="calc-out" data-testid="calc-out">
          <span className="calc-eq">=</span> <b>{result.value ? "true" : "false"}</b>
        </div>
      );
    case "roots":
      return (
        <div className="calc-out calc-roots" data-testid="calc-out">
          <span className="calc-eq">{result.variable} =</span>
          {result.roots.map((r) => (
            <button key={r.text} type="button" className="calc-chip" onClick={() => onPick(r.text)} title="Use this value">
              {r.text}
            </button>
          ))}
          {result.more && <span className="muted small">and more: give a range</span>}
        </div>
      );
  }
}
