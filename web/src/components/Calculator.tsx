// The calculator's button (beside every item that allows one) and its host (once, in the app
// shell). The panel, its engine and MathLive load on first use.
import { lazy, Suspense, type RefObject } from "react";
import { closeCalculator, openCalculator, useCalculatorState } from "../calc/store";

const Panel = lazy(() => import("../calc/Panel"));

export function CalculatorButton({ site }: { site: RefObject<Element | null> }) {
  const { open, site: current } = useCalculatorState();
  const mine = open && current === site.current;
  return (
    <button
      type="button"
      className={`btn btn-small calc-open-btn${mine ? " is-on" : ""}`}
      aria-pressed={mine}
      data-testid="calc-button"
      onClick={() => (mine ? closeCalculator() : site.current && openCalculator(site.current))}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <rect x="3" y="1.5" width="10" height="13" rx="1.5" />
        <path d="M5.5 4.5h5M5.5 8h.01M8 8h.01M10.5 8h.01M5.5 11h.01M8 11h.01M10.5 11h.01" />
      </svg>
      Calculator
    </button>
  );
}

export function CalculatorHost() {
  const { open } = useCalculatorState();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <Panel />
    </Suspense>
  );
}
