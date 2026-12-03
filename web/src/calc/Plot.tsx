// The plot under a defined function of one variable: the function (accent) and its derivative
// (dashed), drawn on a canvas as in Study Reader. Drag to pan, Ctrl+scroll (or pinch) to zoom,
// double-click to go back to −10 … 10. Samples are worked out here, for the range in view.
import { useEffect, useRef } from "react";
import { type Calculator, type Fn } from "./engine";
import { floatOf } from "./num";

const HOME: [number, number] = [-10, 10];
const PLOT_POINTS = 800;

interface Samples {
  xmin: number;
  xmax: number;
  f: (number | null)[];
  df: (number | null)[] | null;
}

function niceStep(span: number, count: number): number {
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * mag;
}

function tick(v: number, step: number): string {
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const text = Math.abs(v) < step / 2 ? "0" : Math.abs(v) >= 1e5 || Math.abs(v) < 1e-4 ? v.toExponential(1) : v.toFixed(digits);
  return text.replace("-", "−");
}

function yRange(values: (number | null)[]): [number, number] {
  const finite = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (!finite.length) return [-1, 1];
  const q = (f: number) => finite[Math.min(finite.length - 1, Math.max(0, Math.round(f * (finite.length - 1))))];
  let lo = q(0.02);
  let hi = q(0.98);
  if (finite.length < 20) {
    lo = finite[0];
    hi = finite[finite.length - 1];
  }
  if (hi - lo < 1e-12 * Math.max(1, Math.abs(hi))) {
    lo -= 1;
    hi += 1;
  }
  const pad = (hi - lo) * 0.1;
  return [lo - pad, hi + pad];
}

/** fn's values at n points across [xmin, xmax]; null where it has none. */
function sample(calc: Calculator, fn: Fn, xmin: number, xmax: number, n: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let i = 0; i < n; i++) {
    const x = xmin + ((xmax - xmin) * i) / (n - 1);
    let y: number | null = null;
    try {
      y = floatOf(calc.call(fn, [x]));
    } catch {
      y = null;
    }
    out.push(y !== null && Number.isFinite(y) ? y : null);
  }
  return out;
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue("--" + name).trim();

export function Plot({ calc, fn, derived, name, version }: { calc: Calculator; fn: Fn; derived: Fn | null; name: string; version: number }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  const view = useRef({ xmin: HOME[0], xmax: HOME[1], hover: null as number | null, data: null as Samples | null, frame: 0, stale: true });
  const latest = useRef({ calc, fn, derived, name });
  latest.current = { calc, fn, derived, name };

  useEffect(() => {
    const el = box.current;
    const cv = canvas.current;
    if (!el || !cv) return;
    const v = view.current;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = cv.clientWidth;
      const h = cv.clientHeight;
      if (!w || !h) return;
      if (v.stale || !v.data || v.data.xmin !== v.xmin || v.data.xmax !== v.xmax) {
        const { calc: c, fn: f, derived: d } = latest.current;
        const n = Math.max(2, Math.min(PLOT_POINTS, Math.round(w * 1.5)));
        v.data = { xmin: v.xmin, xmax: v.xmax, f: sample(c, f, v.xmin, v.xmax, n), df: d && d.body ? sample(c, d, v.xmin, v.xmax, n) : null };
        v.stale = false;
      }
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const d = v.data;
      const [ylo, yhi] = yRange(d.f); // the derivative may run off the top or bottom
      const X = (x: number) => ((x - v.xmin) / (v.xmax - v.xmin)) * w;
      const Y = (y: number) => h - ((y - ylo) / (yhi - ylo)) * h;
      const font = getComputedStyle(el).fontFamily;
      ctx.font = `10px ${font}`;
      ctx.lineWidth = 1;
      const xs = niceStep(v.xmax - v.xmin, Math.max(2, w / 70));
      const ys = niceStep(yhi - ylo, Math.max(2, h / 40));
      ctx.strokeStyle = css("border");
      for (let x = Math.ceil(v.xmin / xs) * xs; x <= v.xmax; x += xs) {
        ctx.beginPath();
        ctx.moveTo(X(x) + 0.5, 0);
        ctx.lineTo(X(x) + 0.5, h);
        ctx.stroke();
      }
      for (let y = Math.ceil(ylo / ys) * ys; y <= yhi; y += ys) {
        ctx.beginPath();
        ctx.moveTo(0, Y(y) + 0.5);
        ctx.lineTo(w, Y(y) + 0.5);
        ctx.stroke();
      }
      ctx.strokeStyle = css("border-strong");
      const ax = Math.min(Math.max(X(0), 0), w - 1);
      const ay = Math.min(Math.max(Y(0), 0), h - 1);
      ctx.beginPath();
      ctx.moveTo(0, ay + 0.5);
      ctx.lineTo(w, ay + 0.5);
      ctx.moveTo(ax + 0.5, 0);
      ctx.lineTo(ax + 0.5, h);
      ctx.stroke();
      const curve = (values: (number | null)[] | null, stroke: string, dash: number[]) => {
        if (!values) return;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2;
        ctx.setLineDash(dash);
        ctx.beginPath();
        let pen = false;
        let last: number | null = null;
        const n = values.length;
        const span = yhi - ylo;
        for (let i = 0; i < n; i++) {
          const y = values[i];
          if (y === null || (last !== null && Math.abs(y - last) > 3 * span)) {
            pen = false;
            last = y;
            if (y === null) continue;
          }
          const px = X(d.xmin + ((d.xmax - d.xmin) * i) / (n - 1));
          const py = Math.max(-1e4, Math.min(1e4, Y(y)));
          if (pen) ctx.lineTo(px, py);
          else ctx.moveTo(px, py);
          pen = true;
          last = y;
        }
        ctx.stroke();
        ctx.setLineDash([]);
      };
      curve(d.df, css("muted"), [4, 3]);
      curve(d.f, css("accent"), []);
      // Tick labels over the curves, each on a halo of the background so a curve never hides a minus sign.
      ctx.lineWidth = 3;
      ctx.strokeStyle = css("surface");
      ctx.fillStyle = css("muted");
      ctx.lineJoin = "round";
      const text = (t: string, x: number, y: number) => {
        ctx.strokeText(t, x, y);
        ctx.fillText(t, x, y);
      };
      ctx.textBaseline = "top";
      for (let x = Math.ceil(v.xmin / xs) * xs; x <= v.xmax; x += xs) {
        if (Math.abs(x) < xs / 2) continue;
        text(tick(x, xs), X(x) + 2, Math.min(ay + 2, h - 12));
      }
      ctx.textBaseline = "middle";
      for (let y = Math.ceil(ylo / ys) * ys; y <= yhi; y += ys) {
        if (Math.abs(y) < ys / 2) continue;
        text(tick(y, ys), Math.min(ax + 3, w - 30), Math.min(Math.max(Y(y), 7), h - 7));
      }
      let said = "";
      if (v.hover !== null) {
        const x = v.xmin + v.hover * (v.xmax - v.xmin);
        const n = d.f.length;
        const i = Math.round(((x - d.xmin) / (d.xmax - d.xmin)) * (n - 1));
        if (i >= 0 && i < n) {
          const at = d.xmin + ((d.xmax - d.xmin) * i) / (n - 1);
          const fmt = (y: number | null) => (y === null ? "—" : String(+y.toPrecision(5)).replace("-", "−"));
          ctx.strokeStyle = css("border-strong");
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(X(at) + 0.5, 0);
          ctx.lineTo(X(at) + 0.5, h);
          ctx.stroke();
          const fy = d.f[i];
          if (fy !== null) {
            ctx.fillStyle = css("accent");
            ctx.beginPath();
            ctx.arc(X(at), Y(fy), 3, 0, 7);
            ctx.fill();
          }
          const nm = latest.current.name;
          said = `x = ${fmt(at)} · ${nm} = ${fmt(fy)}` + (d.df ? ` · ${nm}′ = ${fmt(d.df[i])}` : "");
        }
      }
      if (readout.current) readout.current.textContent = said;
    };
    const redraw = () => {
      if (v.frame) return;
      v.frame = requestAnimationFrame(() => {
        v.frame = 0;
        draw();
      });
    };
    (el as HTMLDivElement & { redraw?: () => void }).redraw = () => {
      v.stale = true;
      redraw();
    };

    let drag: { x: number; xmin: number; xmax: number } | null = null;
    const pointers = new Map<number, number>();
    let pinch: { span: number; xmin: number; xmax: number; at: number } | null = null;
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      pointers.set(e.pointerId, e.clientX);
      el.setPointerCapture(e.pointerId);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const rect = el.getBoundingClientRect();
        pinch = { span: Math.abs(a - b) || 1, xmin: v.xmin, xmax: v.xmax, at: v.xmin + (((a + b) / 2 - rect.left) / rect.width) * (v.xmax - v.xmin) };
        drag = null;
      } else {
        drag = { x: e.clientX, xmin: v.xmin, xmax: v.xmax };
        el.classList.add("is-dragging");
      }
    };
    const move = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, e.clientX);
      if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const k = pinch.span / (Math.abs(a - b) || 1);
        v.xmin = pinch.at - (pinch.at - pinch.xmin) * k;
        v.xmax = pinch.at + (pinch.xmax - pinch.at) * k;
      } else if (drag) {
        const dx = ((e.clientX - drag.x) / rect.width) * (drag.xmax - drag.xmin);
        v.xmin = drag.xmin - dx;
        v.xmax = drag.xmax - dx;
      }
      v.hover = (e.clientX - rect.left) / rect.width;
      redraw();
    };
    const up = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      drag = null;
      el.classList.remove("is-dragging");
    };
    const leave = () => {
      v.hover = null;
      redraw();
    };
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return; // plain scrolling scrolls the history
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const at = v.xmin + ((e.clientX - rect.left) / rect.width) * (v.xmax - v.xmin);
      const k = Math.exp(Math.sign(e.deltaY) * 0.15);
      v.xmin = at - (at - v.xmin) * k;
      v.xmax = at + (v.xmax - at) * k;
      redraw();
    };
    const reset = () => {
      v.xmin = HOME[0];
      v.xmax = HOME[1];
      redraw();
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("pointerleave", leave);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("dblclick", reset);
    const ro = new ResizeObserver(() => {
      v.stale = true;
      redraw();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (v.frame) cancelAnimationFrame(v.frame);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("dblclick", reset);
    };
  }, []);

  // A variable or function it uses may have changed, or the angle unit.
  useEffect(() => {
    (box.current as (HTMLDivElement & { redraw?: () => void }) | null)?.redraw?.();
  }, [version, fn, derived]);

  return (
    <div className="calc-plot" ref={box} title="Drag to pan · Ctrl+scroll to zoom · double-click to reset" data-testid="calc-plot">
      <canvas ref={canvas} />
      <div className="calc-readout" ref={readout} />
    </div>
  );
}
