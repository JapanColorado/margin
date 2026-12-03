// The button beside a formula in an item's text that the calculator can take over as it
// stands ($k = 4.5$, $f(x) = 3x^2 - 2x$): one click opens the calculator with it defined.
// Which formulas qualify is decided by calc/givens.ts; that module needs the calculator's
// engine, so it is loaded only once a formula with an equals sign is on screen inside an item
// that allows the calculator.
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
  const name = given.name;
  return (
    <button
      type="button"
      className="calc-import"
      data-testid="calc-import"
      title={`Define ${name} in the calculator`}
      aria-label={`Define ${name} in the calculator`}
      onClick={() => site.current && importToCalculator(site.current, given.latex)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect width="16" height="20" x="4" y="2" rx="2" />
        <path d="M8 6h8M16 14v4M16 10h.01M12 10h.01M8 10h.01M12 14h.01M8 14h.01M12 18h.01M8 18h.01" />
      </svg>
    </button>
  );
}
