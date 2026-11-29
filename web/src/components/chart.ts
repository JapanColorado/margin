// Canvas helpers shared by the simulation views (SimView: random trials; CurveView:
// deterministic response curves; SceneView: drawn scenes).
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface Theme {
  text: string;
  muted: string;
  grid: string;
  accent: string;
  band: string;
  prediction: string;
  exact: string;
  bar: string;
  /** The card the chart sits on (rings around marks that overlap, label backing). */
  surface: string;
  /** Categorical hues for the curves of a scene, in fixed order (see styles.css, --scene-N). */
  series: string[];
}

export function readTheme(el: Element): Theme {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    text: v("--text", "#222"),
    muted: v("--muted", "#777"),
    grid: v("--border", "#ddd"),
    accent: v("--chart-estimate", "#2c5d8f"),
    band: v("--chart-band", "rgba(44,93,143,0.18)"),
    prediction: v("--chart-prediction", "#b4532a"),
    exact: v("--chart-exact", "#2f7d4f"),
    bar: v("--chart-bar", "#8fa9c4"),
    surface: v("--surface", "#fff"),
    series: [v("--scene-1", "#075a8e"), v("--scene-2", "#8d2661"), v("--scene-3", "#957f23"), v("--scene-4", "#8572bb")],
  };
}

export function useCanvas(draw: (ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme) => void, deps: unknown[]) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Re-read colours when the OS theme flips.
  const [scheme, setScheme] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => setScheme((s) => s + 1);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el || size.w === 0 || size.h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = Math.round(size.w * dpr);
    el.height = Math.round(size.h * dpr);
    const ctx = el.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    draw(ctx, size.w, size.h, readTheme(el));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h, scheme, ...deps]);
  return ref;
}

export function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
  const ticks: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + step * 1e-9; t += step) ticks.push(Number(t.toPrecision(12)));
  return ticks;
}

export const FONT = "12px system-ui, -apple-system, 'Segoe UI', sans-serif";
