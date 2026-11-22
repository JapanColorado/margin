import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SimSpec } from "../api";
import { fmtNum } from "../lib/format";
import { SimSandbox, SimSnapshot } from "../sim/sandbox";

interface Point {
  n: number;
  estimate: number;
  se: number | null;
}

interface Props {
  sim: SimSpec;
  params: Record<string, number>;
  /** Change this to start a fresh run (the same params can be re-run with a new key). */
  runKey: string | number;
  prediction: number | null;
  /** The exact value. It is drawn only after the run has finished, never before. */
  exact: number | null;
  totalTrials?: number;
  onDone?: (snap: SimSnapshot) => void;
}

type Status = "starting" | "running" | "done" | "error";

export function SimView({ sim, params, runKey, prediction, exact, totalTrials, onDone }: Props) {
  const sandbox = useRef<SimSandbox | null>(null);
  const [points, setPoints] = useState<Point[]>([]);
  const [snap, setSnap] = useState<SimSnapshot | null>(null);
  const [status, setStatus] = useState<Status>("starting");
  const [error, setError] = useState<string | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const sb = new SimSandbox();
    sandbox.current = sb;
    return () => {
      sb.dispose();
      sandbox.current = null;
    };
  }, []);

  useEffect(() => {
    const sb = sandbox.current;
    if (!sb) return;
    setPoints([]);
    setSnap(null);
    setError(null);
    setStatus("starting");
    const push = (s: SimSnapshot) => {
      setSnap(s);
      if (s.estimate !== null) setPoints((p) => [...p, { n: s.n, estimate: s.estimate as number, se: s.se }]);
    };
    void sb.run(
      { sim, params, totalTrials },
      {
        onProgress: (s) => {
          setStatus("running");
          push(s);
        },
        onDone: (s) => {
          push(s);
          setStatus("done");
          onDoneRef.current?.(s);
        },
        onError: (m) => {
          setError(m);
          setStatus("error");
        },
      },
    );
    // params are part of runKey by convention; re-running on every params identity change
    // would restart the sim on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey]);

  const done = status === "done";
  const shownExact = done ? exact : null;
  const bernoulli = sim.outcome === "bernoulli";
  const conditional = !!snap && snap.accepted < snap.n;
  const total = snap?.total ?? totalTrials ?? 200_000;

  return (
    <div className="sim" data-sim-status={status}>
      <div className="sim-head">
        <div className="sim-readout">
          <span className="sim-readout-label">Simulation</span>
          <span className="sim-readout-value" data-testid="sim-estimate">
            {snap && snap.estimate !== null ? fmtNum(snap.estimate, 4) : "…"}
          </span>
          {snap && snap.se !== null && snap.estimate !== null && <span className="sim-readout-se">± {fmtNum(2 * snap.se, 2)}</span>}
        </div>
        <div className="sim-progress">
          {status === "error" ? (
            <span className="field-error">Simulation failed: {error}</span>
          ) : (
            <>
              <span>
                {(snap?.n ?? 0).toLocaleString()} / {total.toLocaleString()} trials
              </span>
              <span className="sim-progress-bar">
                <span style={{ width: `${Math.min(100, ((snap?.n ?? 0) / total) * 100)}%` }} />
              </span>
            </>
          )}
        </div>
      </div>

      <ConvergenceChart points={points} total={total} prediction={prediction} exact={shownExact} clamp01={bernoulli && sim.estimand === "mean"} />

      <div className="sim-legend">
        <span>
          <i className="swatch swatch-estimate" /> running estimate (band: ±2 standard errors)
        </span>
        {prediction !== null && (
          <span>
            <i className="swatch swatch-prediction" /> your prediction {fmtNum(prediction, 4)}
          </span>
        )}
        {shownExact !== null && (
          <span>
            <i className="swatch swatch-exact" /> exact {fmtNum(shownExact, 5)}
          </span>
        )}
      </div>

      <div className="sim-lower">
        <div className="sim-samples">
          <h4>First trials</h4>
          {snap?.samples.length ? (
            <ol>
              {snap.samples.map((s, i) => (
                <li key={i} className={s.value === null ? "is-skip" : bernoulli ? (s.value ? "is-yes" : "is-no") : ""}>
                  <span className="sample-label">{s.label ?? (s.value === null ? "condition not met" : "trial")}</span>
                  <span className="sample-value">{s.value === null ? "skipped" : bernoulli ? (s.value ? "yes" : "no") : fmtNum(s.value, 4)}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted small">Waiting for the first trials…</p>
          )}
        </div>
        <div className="sim-dist">
          <h4>{bernoulli ? "Tally" : "Distribution of outcomes"}</h4>
          {bernoulli ? <Tally snap={snap} conditional={conditional} /> : <Histogram snap={snap} mark={sim.estimand === "mean" ? snap?.estimate ?? null : null} />}
        </div>
      </div>
    </div>
  );
}

function Tally({ snap, conditional }: { snap: SimSnapshot | null; conditional: boolean }) {
  if (!snap || !snap.tally || snap.accepted === 0) return <p className="muted small">No trials counted yet.</p>;
  const frac = snap.tally.success / snap.accepted;
  return (
    <div className="tally">
      <div className="tally-bar" aria-hidden="true">
        <span className="tally-yes" style={{ width: `${frac * 100}%` }} />
      </div>
      <div className="tally-text">
        The event happened in <b>{Math.round(snap.tally.success).toLocaleString()}</b> of <b>{snap.accepted.toLocaleString()}</b>{" "}
        {conditional ? "trials that met the condition" : "trials"}.
        {conditional && <span className="muted"> ({(snap.n - snap.accepted).toLocaleString()} trials did not meet the condition and are not counted.)</span>}
      </div>
    </div>
  );
}

// ---------- canvas helpers ----------

interface Theme {
  text: string;
  muted: string;
  grid: string;
  accent: string;
  band: string;
  prediction: string;
  exact: string;
  bar: string;
}

function readTheme(el: Element): Theme {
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
  };
}

function useCanvas(draw: (ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme) => void, deps: unknown[]) {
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

function niceTicks(lo: number, hi: number, count: number): number[] {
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

const FONT = "12px system-ui, -apple-system, 'Segoe UI', sans-serif";

function ConvergenceChart({
  points,
  total,
  prediction,
  exact,
  clamp01,
}: {
  points: Point[];
  total: number;
  prediction: number | null;
  exact: number | null;
  clamp01: boolean;
}) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const m = { l: 52, r: 14, t: 10, b: 30 };
      const pw = w - m.l - m.r;
      const ph = h - m.t - m.b;
      const xMin = Math.log10(10);
      const xMax = Math.log10(Math.max(100, total));
      const X = (n: number) => m.l + ((Math.log10(Math.max(10, n)) - xMin) / (xMax - xMin)) * pw;

      // y-range: settle on the later points so early noise does not flatten the picture
      const settled = points.filter((p) => p.n >= 200);
      const basis = settled.length ? settled : points;
      const vals: number[] = [];
      for (const p of basis) {
        const band = p.se !== null ? 2 * p.se : 0;
        vals.push(p.estimate - band, p.estimate + band);
      }
      if (prediction !== null) vals.push(prediction);
      if (exact !== null) vals.push(exact);
      let lo = vals.length ? Math.min(...vals) : 0;
      let hi = vals.length ? Math.max(...vals) : 1;
      if (hi - lo < 1e-9) {
        const pad = Math.abs(hi) * 0.1 || 0.1;
        lo -= pad;
        hi += pad;
      }
      const pad = (hi - lo) * 0.12;
      lo -= pad;
      hi += pad;
      if (clamp01) {
        lo = Math.max(0, lo);
        hi = Math.min(1, hi);
        if (hi - lo < 0.02) {
          lo = Math.max(0, lo - 0.01);
          hi = Math.min(1, hi + 0.01);
        }
      }
      const Y = (v: number) => m.t + (1 - (v - lo) / (hi - lo)) * ph;

      ctx.font = FONT;
      ctx.lineWidth = 1;
      // grid + y labels
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const t of niceTicks(lo, hi, 5)) {
        const y = Math.round(Y(t)) + 0.5;
        ctx.strokeStyle = theme.grid;
        ctx.beginPath();
        ctx.moveTo(m.l, y);
        ctx.lineTo(m.l + pw, y);
        ctx.stroke();
        ctx.fillStyle = theme.muted;
        ctx.fillText(fmtNum(t, 3), m.l - 8, y);
      }
      // x labels (decades)
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (let d = 1; d <= Math.floor(xMax + 1e-9); d++) {
        const n = Math.pow(10, d);
        const x = Math.round(X(n)) + 0.5;
        ctx.strokeStyle = theme.grid;
        ctx.beginPath();
        ctx.moveTo(x, m.t + ph);
        ctx.lineTo(x, m.t + ph + 4);
        ctx.stroke();
        ctx.fillStyle = theme.muted;
        ctx.fillText(n >= 1000 ? `${n / 1000}k` : String(n), x, m.t + ph + 7);
      }
      ctx.textAlign = "right";
      ctx.fillText("trials", m.l + pw, m.t + ph + 18);

      ctx.save();
      ctx.beginPath();
      ctx.rect(m.l, m.t, pw, ph);
      ctx.clip();

      const hline = (v: number, color: string, dash: number[]) => {
        const y = Math.round(Y(v)) + 0.5;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(m.l, y);
        ctx.lineTo(m.l + pw, y);
        ctx.stroke();
        ctx.setLineDash([]);
      };
      if (prediction !== null) hline(prediction, theme.prediction, [6, 4]);
      if (exact !== null) hline(exact, theme.exact, []);

      if (points.length) {
        // ±2 SE band
        const withSe = points.filter((p) => p.se !== null);
        if (withSe.length > 1) {
          ctx.fillStyle = theme.band;
          ctx.beginPath();
          withSe.forEach((p, i) => {
            const x = X(p.n);
            const y = Y(p.estimate + 2 * (p.se as number));
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          for (let i = withSe.length - 1; i >= 0; i--) {
            const p = withSe[i];
            ctx.lineTo(X(p.n), Y(p.estimate - 2 * (p.se as number)));
          }
          ctx.closePath();
          ctx.fill();
        }
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.beginPath();
        points.forEach((p, i) => {
          const x = X(p.n);
          const y = Y(p.estimate);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        const last = points[points.length - 1];
        ctx.fillStyle = theme.accent;
        ctx.beginPath();
        ctx.arc(X(last.n), Y(last.estimate), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // frame
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.strokeRect(m.l + 0.5, m.t + 0.5, pw, ph);
    },
    [points, total, prediction, exact, clamp01],
  );
  return <canvas ref={ref} className="chart chart-convergence" role="img" aria-label="Running estimate of the simulation as trials accumulate" />;
}

function Histogram({ snap, mark }: { snap: SimSnapshot | null; mark: number | null }) {
  const hist = snap?.hist ?? null;
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      if (!hist) return;
      const counts = hist.counts;
      let first = counts.findIndex((c) => c > 0);
      let last = counts.length - 1;
      while (last > 0 && counts[last] === 0) last--;
      if (first === -1) return;
      first = Math.max(0, first - 1);
      last = Math.min(counts.length - 1, last + 1);
      const shown = counts.slice(first, last + 1);
      const binW = (hist.hi - hist.lo) / hist.bins;
      const lo = hist.lo + first * binW;
      const hi = hist.lo + (last + 1) * binW;
      const maxC = Math.max(...shown);
      const m = { l: 10, r: 10, t: 8, b: 24 };
      const pw = w - m.l - m.r;
      const ph = h - m.t - m.b;
      const bw = pw / shown.length;
      ctx.fillStyle = theme.bar;
      shown.forEach((c, i) => {
        const bh = maxC > 0 ? (c / maxC) * ph : 0;
        ctx.fillRect(m.l + i * bw + 0.5, m.t + ph - bh, Math.max(1, bw - 1), bh);
      });
      ctx.strokeStyle = theme.grid;
      ctx.beginPath();
      ctx.moveTo(m.l, m.t + ph + 0.5);
      ctx.lineTo(m.l + pw, m.t + ph + 0.5);
      ctx.stroke();
      ctx.font = FONT;
      ctx.fillStyle = theme.muted;
      ctx.textBaseline = "top";
      const X = (v: number) => m.l + ((v - lo) / (hi - lo)) * pw;
      if (hist.integer && shown.length <= 24) {
        ctx.textAlign = "center";
        const every = shown.length > 14 ? 2 : 1;
        shown.forEach((_c, i) => {
          if (i % every === 0) ctx.fillText(String(Math.round(lo + (i + 0.5) * binW)), m.l + (i + 0.5) * bw, m.t + ph + 6);
        });
      } else {
        const ticks = niceTicks(lo, hi, 4);
        ctx.textAlign = "center";
        for (const t of ticks) ctx.fillText(fmtNum(t, 3), X(t), m.t + ph + 6);
      }
      if (mark !== null && mark >= lo && mark <= hi) {
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(X(mark), m.t);
        ctx.lineTo(X(mark), m.t + ph);
        ctx.stroke();
      }
    },
    [hist?.counts, mark],
  );
  if (!hist) return <p className="muted small">Collecting outcomes…</p>;
  return (
    <>
      <canvas ref={ref} className="chart chart-hist" role="img" aria-label="Histogram of simulated outcomes" />
      {mark !== null && <p className="muted small">The line marks the average outcome, {fmtNum(mark, 4)}.</p>}
    </>
  );
}
