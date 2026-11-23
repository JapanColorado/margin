import { useEffect, useMemo, useRef, useState } from "react";
import type { Param, SimSpec } from "../api";
import { fmtNum } from "../lib/format";
import { fmtParam } from "../lib/params";
import { curveAt, describeCurve, pickSweepParam, sweepValues } from "../lib/sim";
import { SimCurve, SimSandbox } from "../sim/sandbox";
import { FONT, niceTicks, useCanvas } from "./chart";

// The deterministic counterpart of SimView. A "model" scenario has no randomness, so there is
// nothing to converge: instead the model is evaluated along a sweep of one parameter and drawn
// as a response curve, revealed left to right. The learner sees where they guessed, where the
// truth is, and how the answer moves when the parameter moves.

interface Props {
  sim: SimSpec;
  params: Param[];
  /** Current parameter values: the marker's position, and the fixed values of the other sliders. */
  values: Record<string, number>;
  /** Change this to draw from scratch (and replay the reveal when `animate` is set). */
  runKey: string | number;
  prediction: number | null;
  /** The swept parameter's value when the prediction was made; null hides the prediction. */
  predictionAt: number | null;
  /** The exact value at the current parameter values; null while the server is being asked. */
  exact: number | null;
  /** Reveal the curve left to right. Without it the curve appears at once. */
  animate?: boolean;
  onDone?: () => void;
}

type Status = "starting" | "running" | "done" | "error";

const REVEAL_MS = 2400;
const RESWEEP_DEBOUNCE_MS = 250;

export function CurveView({ sim, params, values, runKey, prediction, predictionAt, exact, animate, onDone }: Props) {
  const sandbox = useRef<SimSandbox | null>(null);
  const [curve, setCurve] = useState<SimCurve | null>(null);
  const [status, setStatus] = useState<Status>("starting");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [sweeps, setSweeps] = useState(0);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const valuesRef = useRef(values);
  valuesRef.current = values;

  const sweepParam = useMemo(() => pickSweepParam(sim, params), [sim, params]);
  const sweepName = sweepParam?.name ?? null;
  // Everything the curve depends on except the swept parameter itself: moving that slider
  // travels along the curve, moving any other one changes the curve.
  const othersKey = useMemo(
    () =>
      JSON.stringify(
        params
          .filter((p) => p.name !== sweepName)
          .map((p) => [p.name, values[p.name]]),
      ),
    [params, values, sweepName],
  );

  useEffect(() => {
    const sb = new SimSandbox();
    sandbox.current = sb;
    return () => {
      sb.dispose();
      sandbox.current = null;
    };
  }, []);

  const lastRunKey = useRef<string | number | null>(null);
  const raf = useRef<number | null>(null);

  useEffect(() => {
    const sb = sandbox.current;
    if (!sb) return;
    const fresh = lastRunKey.current !== runKey;
    lastRunKey.current = runKey;
    const reveal = fresh && !!animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let cancelled = false;
    let started = false;

    const stopAnimation = () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      raf.current = null;
    };

    const start = () => {
      started = true;
      if (fresh) {
        stopAnimation();
        setCurve(null);
        setProgress(0);
        setStatus("starting");
      }
      setError(null);
      const now = valuesRef.current;
      void sb.sweep(
        { code: sim.js, params: now, name: sweepName, values: sweepParam ? sweepValues(sweepParam, now[sweepParam.name]) : [] },
        {
          onCurve: (c) => {
            if (cancelled) return;
            setCurve(c);
            setSweeps((n) => n + 1);
            if (!reveal) {
              setProgress(1);
              setStatus("done");
              if (fresh) onDoneRef.current?.();
              return;
            }
            setStatus("running");
            const t0 = performance.now();
            const step = (t: number) => {
              const f = Math.min(1, (t - t0) / REVEAL_MS);
              setProgress(f);
              if (f < 1) {
                raf.current = requestAnimationFrame(step);
              } else {
                raf.current = null;
                setStatus("done");
                onDoneRef.current?.();
              }
            };
            raf.current = requestAnimationFrame(step);
          },
          onError: (m) => {
            if (cancelled) return;
            stopAnimation();
            setError(m);
            setStatus("error");
          },
        },
      );
    };

    // A new run starts at once; a change to another slider waits for the drag to settle.
    const timer = window.setTimeout(start, fresh ? 0 : RESWEEP_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      // Torn down before it began (React re-running effects): the next pass is still a new run.
      if (fresh && !started) lastRunKey.current = null;
    };
    // sim.js and the swept parameter belong to the scenario, which changes only with runKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, othersKey]);

  useEffect(
    () => () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
    },
    [],
  );

  const done = status === "done";
  const current = sweepName !== null ? values[sweepName] : null;
  // The model's own value at the marker: on the curve when there is one, else the single value.
  const modelValue = curve ? (sweepParam && current !== null ? curveAt(curve.xs, curve.ys, current) : curve.value) : null;
  // The number shown is the server's exact value; while it is on its way, the model's own.
  const shown = done ? (exact ?? modelValue) : null;
  const disagree = done && exact !== null && modelValue !== null && Math.abs(exact - modelValue) > 1e-6 * Math.max(1, Math.abs(exact));
  const showPrediction = prediction !== null && predictionAt !== null;

  return (
    <div className="sim sim-model" data-sim-status={status} data-sim-kind="model" data-sweeps={sweeps}>
      <div className="sim-head">
        <div className="sim-readout">
          <span className="sim-readout-label">Model</span>
          <span className="sim-readout-value" data-testid="sim-estimate">
            {shown !== null ? fmtNum(shown, 5) : "…"}
          </span>
          {done && sweepParam && current !== null && (
            <span className="sim-readout-se">
              at {sweepParam.label} = {fmtParam(current)}
            </span>
          )}
        </div>
        <div className="sim-progress">
          {status === "error" ? (
            <span className="field-error">The model failed: {error}</span>
          ) : sweepParam ? (
            <span>{done ? "No randomness here: the model gives one answer for each setting." : "Working through the range…"}</span>
          ) : null}
        </div>
      </div>

      {sweepParam && current !== null ? (
        <>
          <ResponseChart
            param={sweepParam}
            curve={curve}
            progress={progress}
            current={current}
            truth={done ? modelValue : null}
            prediction={showPrediction ? { x: predictionAt as number, y: prediction as number } : null}
          />
          <div className="sim-legend">
            <span>
              <i className="swatch swatch-estimate" /> how the answer moves with {sweepParam.label}
            </span>
            {showPrediction && (
              <span>
                <i className="swatch-dot swatch-dot-prediction" /> your prediction {fmtNum(prediction, 4)}
              </span>
            )}
            {done && shown !== null && (
              <span>
                <i className="swatch-dot swatch-dot-exact" /> true value {fmtNum(shown, 5)}
              </span>
            )}
          </div>
          {done && curve && <CurveReadout param={sweepParam} curve={curve} current={current} currentValue={shown} />}
        </>
      ) : (
        done && <p className="muted small curve-single">This model has no adjustable values, so there is no curve to draw: its answer is the single number above.</p>
      )}
      {disagree && (
        <p className="field-error small" data-testid="curve-disagree">
          The model gives {fmtNum(modelValue, 6)} here but the exact answer is {fmtNum(exact, 6)}. Report this item.
        </p>
      )}
    </div>
  );
}

function CurveReadout({ param, curve, current, currentValue }: { param: Param; curve: SimCurve; current: number; currentValue: number | null }) {
  const lo = Math.min(param.min, param.max);
  const hi = Math.max(param.min, param.max);
  const sentence = describeCurve(curve.xs, curve.ys, param.label);
  const cells: { x: number; y: number | null; here: boolean }[] = [
    { x: lo, y: curveAt(curve.xs, curve.ys, lo), here: false },
    { x: current, y: currentValue, here: true },
    { x: hi, y: curveAt(curve.xs, curve.ys, hi), here: false },
  ];
  // The current value may itself be an end of the range: show each setting once.
  const seen = new Set<number>();
  const shownCells = [...cells].sort((a, b) => Number(b.here) - Number(a.here)).filter((c) => (seen.has(c.x) ? false : (seen.add(c.x), true)));
  shownCells.sort((a, b) => a.x - b.x);
  return (
    <div className="curve-lower">
      <div className="curve-stats" data-testid="curve-stats">
        {shownCells.map((c) => (
          <div key={c.x} className={c.here ? "curve-stat is-here" : "curve-stat"}>
            <div className="curve-stat-x">
              {param.label} = {fmtParam(c.x)}
              {c.here && <span className="curve-stat-tag"> (now)</span>}
            </div>
            <div className="curve-stat-y">{c.y !== null ? fmtNum(c.y, 5) : "–"}</div>
          </div>
        ))}
      </div>
      {sentence && (
        <p className="curve-sentence" data-testid="curve-sentence">
          {sentence}
        </p>
      )}
    </div>
  );
}

function ResponseChart({
  param,
  curve,
  progress,
  current,
  truth,
  prediction,
}: {
  param: Param;
  curve: SimCurve | null;
  /** 0..1: how much of the range has been revealed, left to right. */
  progress: number;
  current: number;
  /** The curve's value at `current`; drawn only once the reveal has finished. */
  truth: number | null;
  prediction: { x: number; y: number } | null;
}) {
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      const m = { l: 56, r: 30, t: 12, b: 36 }; // r leaves room for the last x tick label
      const pw = w - m.l - m.r;
      const ph = h - m.t - m.b;
      const xLo = Math.min(param.min, param.max);
      const xHi = Math.max(param.min, param.max);
      const X = (v: number) => m.l + (xHi > xLo ? (v - xLo) / (xHi - xLo) : 0.5) * pw;

      // y-range: the whole curve and the learner's prediction, so nothing jumps during the reveal.
      const vals: number[] = [];
      if (curve) for (const y of curve.ys) if (y !== null && isFinite(y)) vals.push(y);
      if (prediction) vals.push(prediction.y);
      let lo = vals.length ? Math.min(...vals) : 0;
      let hi = vals.length ? Math.max(...vals) : 1;
      if (hi - lo < 1e-9 * Math.max(1, Math.abs(hi))) {
        const pad = Math.abs(hi) * 0.1 || 0.1;
        lo -= pad;
        hi += pad;
      }
      const pad = (hi - lo) * 0.12;
      lo -= pad;
      hi += pad;
      const Y = (v: number) => m.t + (1 - (v - lo) / (hi - lo)) * ph;

      ctx.font = FONT;
      ctx.lineWidth = 1;
      // grid + y labels
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const t of niceTicks(lo, hi, 4)) {
        const y = Math.round(Y(t)) + 0.5;
        ctx.strokeStyle = theme.grid;
        ctx.beginPath();
        ctx.moveTo(m.l, y);
        ctx.lineTo(m.l + pw, y);
        ctx.stroke();
        ctx.fillStyle = theme.muted;
        ctx.fillText(fmtNum(t, 3), m.l - 8, y);
      }
      // x labels
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const t of niceTicks(xLo, xHi, 6)) {
        const x = Math.round(X(t)) + 0.5;
        ctx.strokeStyle = theme.grid;
        ctx.beginPath();
        ctx.moveTo(x, m.t + ph);
        ctx.lineTo(x, m.t + ph + 4);
        ctx.stroke();
        ctx.fillStyle = theme.muted;
        ctx.fillText(fmtNum(t, 3), x, m.t + ph + 7);
      }
      ctx.textAlign = "right";
      const label = param.label.length > 60 ? param.label.slice(0, 59) + "…" : param.label;
      ctx.fillText(label, m.l + pw, m.t + ph + 21);

      ctx.save();
      ctx.beginPath();
      ctx.rect(m.l, m.t, pw, ph);
      ctx.clip();

      // where "now" is on the swept parameter
      const cx = Math.round(X(current)) + 0.5;
      ctx.strokeStyle = theme.muted;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(cx, m.t);
      ctx.lineTo(cx, m.t + ph);
      ctx.stroke();
      ctx.setLineDash([]);

      // the learner's prediction: a short dashed guide from the axis, ending in a point
      if (prediction) {
        const px = X(prediction.x);
        const py = Y(prediction.y);
        ctx.strokeStyle = theme.prediction;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(m.l, Math.round(py) + 0.5);
        ctx.lineTo(px, Math.round(py) + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // the curve, revealed up to the front
      if (curve && curve.xs.length) {
        const front = xLo + progress * (xHi - xLo);
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        let open = false;
        let tip: { x: number; y: number } | null = null;
        ctx.beginPath();
        for (let i = 0; i < curve.xs.length; i++) {
          const x = curve.xs[i];
          const y = curve.ys[i];
          if (y === null || !isFinite(y)) {
            open = false; // a gap: the model has no answer here
            continue;
          }
          if (x <= front + 1e-12) {
            if (open) ctx.lineTo(X(x), Y(y));
            else ctx.moveTo(X(x), Y(y));
            open = true;
            tip = { x, y };
          } else {
            // the segment that crosses the front is drawn part of the way
            const y0 = i > 0 ? curve.ys[i - 1] : null;
            if (open && y0 !== null && i > 0 && front > curve.xs[i - 1]) {
              const f = (front - curve.xs[i - 1]) / (x - curve.xs[i - 1]);
              const yf = y0 + (y - y0) * f;
              ctx.lineTo(X(front), Y(yf));
              tip = { x: front, y: yf };
            }
            break;
          }
        }
        ctx.stroke();
        // a lone computed point (a one-value range, or a point between two gaps) still shows
        if (curve.xs.length === 1 && curve.ys[0] !== null && progress > 0) {
          ctx.fillStyle = theme.accent;
          ctx.beginPath();
          ctx.arc(X(curve.xs[0]), Y(curve.ys[0] as number), 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
        if (tip && progress < 1) {
          ctx.fillStyle = theme.accent;
          ctx.beginPath();
          ctx.arc(X(tip.x), Y(tip.y), 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (prediction) {
        ctx.fillStyle = theme.prediction;
        ctx.beginPath();
        ctx.arc(X(prediction.x), Y(prediction.y), 5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (truth !== null) {
        const tx = X(current);
        const ty = Y(truth);
        // the gap between the guess and the truth, when both sit at the same setting
        if (prediction && Math.abs(prediction.x - current) < 1e-9 && Math.abs(Y(prediction.y) - ty) > 12) {
          ctx.strokeStyle = theme.exact;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(tx, Y(prediction.y) + (ty > Y(prediction.y) ? 6 : -6));
          ctx.lineTo(tx, ty + (ty > Y(prediction.y) ? -7 : 7));
          ctx.stroke();
        }
        ctx.fillStyle = theme.exact;
        ctx.beginPath();
        ctx.arc(tx, ty, 5.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // frame
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.strokeRect(m.l + 0.5, m.t + 0.5, pw, ph);
    },
    [param, curve, progress, current, truth, prediction?.x, prediction?.y],
  );
  return <canvas ref={ref} className="chart chart-curve" role="img" aria-label={`How the answer changes as ${param.label} varies`} />;
}
