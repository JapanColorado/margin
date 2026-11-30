// Where the calculator is offered and whether it is open. Kept apart from the engine so that
// pages can show the button without loading mathjs: the panel (calc/Panel.tsx) is a lazy chunk.
//
// A "site" is an item's prompt on screen, with what its item allows (ItemView.calculator). The
// panel follows the site it was opened from; when that item leaves the screen it moves to the
// one that took its place, and closes when no item that allows a calculator is left.
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import type { CalculatorLevel } from "../api/types";

interface State {
  open: boolean;
  site: Element | null;
  level: CalculatorLevel;
  /** Goes up whenever an item's text is (re)registered: what the panel read from it may be stale. */
  version: number;
}

const sites = new Map<Element, CalculatorLevel>();
const answers = new Map<HTMLInputElement, (value: string) => void>();
const listeners = new Set<() => void>();
let state: State = { open: false, site: null, level: "full", version: 0 };

function set(next: Partial<State>): void {
  const merged = { ...state, ...next };
  if (merged.open === state.open && merged.site === state.site && merged.level === state.level && merged.version === state.version) return;
  state = merged;
  listeners.forEach((l) => l());
}

/** Keep the open panel on a site that still exists. */
function settle(): void {
  if (!state.open) return;
  let site = state.site && sites.has(state.site) ? state.site : null;
  if (!site) for (const [el, level] of sites) if (level !== "none") site = el; // the newest
  const level = site ? (sites.get(site) as CalculatorLevel) : "none";
  if (!site || level === "none") set({ open: false, site: null });
  else set({ site, level });
}

export function openCalculator(site: Element): void {
  const level = sites.get(site) ?? "full";
  if (level === "none") return;
  set({ open: true, site, level });
}

export function closeCalculator(): void {
  set({ open: false, site: null });
}

export function useCalculatorState(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/**
 * Register an item's prompt as a place the calculator can be opened from. `text` is the item's
 * text: when a new item is shown in the same place, the panel reads its givens again.
 */
export function useCalculatorSite(ref: RefObject<Element | null>, level: CalculatorLevel, text = ""): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    sites.set(el, level);
    set({ version: state.version + 1 });
    settle();
    return () => {
      sites.delete(el);
      // The next item's prompt registers in the same commit: decide once it has.
      queueMicrotask(settle);
    };
  }, [ref, level, text]);
}

/** Register a numeric answer box, so a result can be put into it. */
export function useCalculatorAnswer(ref: RefObject<HTMLInputElement | null>, onChange: (value: string) => void, disabled: boolean | undefined): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || disabled) return;
    answers.set(el, onChange);
    return () => {
      answers.delete(el);
    };
  }, [ref, onChange, disabled]);
}

/** The answer box that belongs to a site: the one in the nearest enclosing block that has one. */
export function answerFor(site: Element | null): ((value: string) => void) | null {
  for (let el = site?.parentElement ?? null; el && el.tagName !== "BODY"; el = el.parentElement) {
    const inside = Array.from(answers.keys()).filter((input) => el.contains(input));
    if (inside.length === 1) return answers.get(inside[0]) ?? null;
    if (inside.length > 1) return null; // a page of several items: none is "the" answer box
    if (el.tagName === "MAIN") break;
  }
  return null;
}
