import { DependencyList, RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface AsyncState<T> {
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  reload: () => void;
  setData: (d: T) => void;
}

/** Load data when deps change. Stale responses are dropped. */
export function useAsync<T>(fn: () => Promise<T>, deps: DependencyList): AsyncState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    fn().then(
      (d) => {
        if (mine !== seq.current) return;
        setData(d);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (mine !== seq.current) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setLoading(false);
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

/** Call fn every `ms` while `active`. */
export function useInterval(fn: () => void, ms: number, active = true): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => ref.current(), ms);
    return () => window.clearInterval(id);
  }, [ms, active]);
}

/** Re-render periodically (for countdowns and running timers). */
export function useNow(active = true, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), ms, active);
  return now;
}

/**
 * Counts seconds the learner is actually present: the clock stops while the tab is hidden.
 * `read()` returns seconds since the last `reset()`.
 */
export function useActiveTimer(): { read: () => number; reset: () => void } {
  const acc = useRef(0);
  const since = useRef<number | null>(document.hidden ? null : performance.now());
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) {
        if (since.current !== null) acc.current += performance.now() - since.current;
        since.current = null;
      } else if (since.current === null) {
        since.current = performance.now();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  const read = useCallback(() => {
    const live = since.current !== null ? performance.now() - since.current : 0;
    return (acc.current + live) / 1000;
  }, []);
  const reset = useCallback(() => {
    acc.current = 0;
    since.current = document.hidden ? null : performance.now();
  }, []);
  return { read, reset };
}

/** Global key handler that ignores keystrokes typed into form fields unless `inFields`. */
export function useKey(handler: (e: KeyboardEvent) => void, deps: DependencyList, inFields = false): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog over the page (a citation's text, say) keeps the page's keys: no rating or
      // answering behind it.
      if (document.querySelector(".modal-backdrop")) return;
      const t = e.target as HTMLElement | null;
      const typing =
        !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.tagName === "MATH-FIELD" || t.isContentEditable);
      if (typing && !inFields) return;
      // Enter/Space on a focused button or link already activates it natively; handling it
      // here as well would fire the action twice.
      if ((e.key === "Enter" || e.key === " ") && t && (t.tagName === "BUTTON" || t.tagName === "A")) return;
      handler(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Take the focus out of the field that has it, as a tap on the page does, so that keys reach the
 * page's own handlers (1, 2 or 3 for how sure). In a MathLive field that means blurring the
 * element inside it that holds the focus: the field's own blur() leaves MathLive believing it
 * still has the focus, and on a touch screen its keyboard then puts it back (and comes back up)
 * the next time it is shown or hidden. */
export function leaveField(): void {
  let el = document.activeElement as HTMLElement | null;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
  el?.blur();
}

/** Fit a textarea's height to its text as it is typed, up to its CSS max-height, past which it scrolls. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const borders = el.offsetHeight - el.clientHeight;
    const max = parseFloat(getComputedStyle(el).maxHeight) || Infinity;
    const want = el.scrollHeight + borders;
    el.style.height = `${Math.min(want, max)}px`;
    el.style.overflowY = want > max ? "auto" : "hidden";
  }, [ref]);
  useLayoutEffect(fit, [fit, value]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref, fit]);
}
