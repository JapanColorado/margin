// Where the calculator is offered and whether it is open. Kept apart from the engine so that
// pages can show the button without loading it: the panel (calc/Panel.tsx) is a lazy chunk.
//
// A "site" is an item's prompt on screen, with what its item allows (ItemView.calculator) and its
// book (ItemView.book_id: the panel shows that book's history). The
// panel follows the site it was opened from; when that item leaves the screen it moves to the
// one that took its place, and closes when no item that allows a calculator is left.
import { createContext, useEffect, useState, useSyncExternalStore, type RefObject } from "react";
import type { CalculatorLevel } from "../api/types";

interface State {
  open: boolean;
  site: Element | null;
  level: CalculatorLevel;
  /** The site's book (null: none, the shared history). */
  book: number | null;
  /** Goes up whenever an item's text is (re)registered: what the panel read from it may be stale. */
  version: number;
  /** Goes up whenever a formula of the page is sent to the calculator (`importToCalculator`). */
  imports: number;
}

/**
 * The site that the text below it belongs to, where its item allows a calculator: formulas
 * rendered inside it get a button that takes them over (components/CalcImport.tsx).
 */
export const CalculatorSiteContext = createContext<RefObject<Element | null> | null>(null);

interface Site {
  level: CalculatorLevel;
  book: number | null;
}
const sites = new Map<Element, Site>();
const answers = new Map<Element, (value: string) => void>();
/** Sites whose button is shown beside their answer box rather than under the question. */
const claimed = new Set<Element>();
const listeners = new Set<() => void>();
/** Lines sent from the page that the panel has not run yet. */
let pending: string[] = [];
let state: State = { open: false, site: null, level: "full", book: null, version: 0, imports: 0 };

function set(next: Partial<State>): void {
  const merged = { ...state, ...next };
  if (merged.open === state.open && merged.site === state.site && merged.level === state.level && merged.book === state.book && merged.version === state.version && merged.imports === state.imports) return;
  state = merged;
  listeners.forEach((l) => l());
}

/** Keep the open panel on a site that still exists. */
function settle(): void {
  if (!state.open) return;
  let site = state.site && sites.has(state.site) ? state.site : null;
  if (!site) for (const [el, s] of sites) if (s.level !== "none") site = el; // the newest
  const s = site ? (sites.get(site) as Site) : null;
  if (!site || !s || s.level === "none") set({ open: false, site: null });
  else set({ site, level: s.level, book: s.book });
}

export function openCalculator(site: Element): void {
  const { level, book } = sites.get(site) ?? { level: "full", book: null };
  if (level === "none") return;
  set({ open: true, site, level, book });
}

export function closeCalculator(): void {
  pending = [];
  set({ open: false, site: null });
}

/** Open the calculator at `site` (or keep it open) and have it define `latex`, a formula of the question. */
export function importToCalculator(site: Element, latex: string): void {
  const { level, book } = sites.get(site) ?? { level: "full", book: null };
  if (level === "none") return;
  pending.push(latex);
  set({ open: true, site, level, book, imports: state.imports + 1 });
}

/** The lines waiting to be run, handed over once. */
export function takeImports(): string[] {
  const lines = pending;
  pending = [];
  return lines;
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
 * text: when a new item is shown in the same place, it counts as a new site. `book` is the item's
 * book, whose history the panel shows.
 */
export function useCalculatorSite(ref: RefObject<Element | null>, level: CalculatorLevel, text = "", book: number | null = null): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    sites.set(el, { level, book });
    set({ version: state.version + 1 });
    settle();
    return () => {
      sites.delete(el);
      // The next item's prompt registers in the same commit: decide once it has.
      queueMicrotask(settle);
    };
  }, [ref, level, text, book]);
}

/** Register a numeric answer box (the element around it), so a result can be put into it. */
export function useCalculatorAnswer(ref: RefObject<Element | null>, onChange: (value: string) => void, disabled: boolean | undefined): void {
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

/** The site an answer box belongs to: the only one in the nearest enclosing block that has one. */
function siteFor(input: Element | null): Element | null {
  for (let el = input?.parentElement ?? null; el && el.tagName !== "BODY"; el = el.parentElement) {
    const inside = Array.from(sites.keys()).filter((site) => el.contains(site));
    if (inside.length === 1) return sites.get(inside[0])?.level === "none" ? null : inside[0];
    if (inside.length > 1) return null;
    if (el.tagName === "MAIN") break;
  }
  return null;
}

/**
 * For a numeric answer box: the site whose calculator button belongs beside it. While the box is
 * on screen the site's own button (under the question) steps aside; see `useButtonBesideAnswer`.
 */
export function useAnswerSite(ref: RefObject<Element | null>): Element | null {
  const { version } = useCalculatorState();
  const [site, setSite] = useState<Element | null>(null);
  useEffect(() => setSite(siteFor(ref.current)), [ref, version]);
  useEffect(() => {
    if (!site) return;
    claimed.add(site);
    set({ version: state.version + 1 });
    return () => {
      claimed.delete(site);
      set({ version: state.version + 1 });
    };
  }, [site]);
  return site;
}

/** Whether this site's button is being shown beside its answer box instead. */
export function useButtonBesideAnswer(ref: RefObject<Element | null>): boolean {
  useCalculatorState();
  return ref.current !== null && claimed.has(ref.current);
}
