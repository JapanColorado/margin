// The button beside a formula in an item's text that the calculator can take over as it
// stands ($k = 4.5$, $f(x) = 3x^2 - 2x$): one click opens the calculator with it defined.
// Which formulas qualify is decided by calc/givens.ts, the same reading as the panel's
// "From the question" chips; that module needs mathjs, so it is loaded only once a formula
// with an equals sign is on screen inside an item that allows the calculator.
import { useContext, useEffect, useState } from "react";
import { CalculatorSiteContext, importToCalculator } from "../calc/store";
import type { Given } from "../calc/givens";
import "../styles/calculator.css";

let givens: Promise<typeof import("../calc/givens")> | null = null;
const loadGivens = () => (givens ??= import("../calc/givens"));

export function CalcImport({ tex }: { tex: string }) {
  const site = useContext(CalculatorSiteContext);
  const [given, setGiven] = useState<Given | null>(null);
  const wanted = site !== null && tex.includes("=");
  useEffect(() => {
    setGiven(null);
    if (!wanted) return;
    let live = true;
    loadGivens().then(
      (m) => live && setGiven(m.givenFrom(tex)),
      () => undefined, // offline before the calculator was ever loaded: no button
    );
    return () => {
      live = false;
    };
  }, [wanted, tex]);
  if (!site || !given) return null;
  const name = given.input.split(/\s*=/)[0];
  return (
    <button
      type="button"
      className="calc-import"
      data-testid="calc-import"
      title={`Use ${name} in the calculator`}
      aria-label={`Use ${name} in the calculator`}
      onClick={() => site.current && importToCalculator(site.current, given.input)}
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <rect x="3" y="1.5" width="10" height="13" rx="1.5" />
        <path d="M5.5 4.5h5M5.5 8h.01M8 8h.01M10.5 8h.01M5.5 11h.01M8 11h.01M10.5 11h.01" />
      </svg>
    </button>
  );
}
