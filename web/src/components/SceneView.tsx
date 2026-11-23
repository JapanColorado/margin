import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Param, SimSpec } from "../api";
import { fmtNum } from "../lib/format";
import { defaultsOf, sameParams } from "../lib/params";
import { DrawnScene, SceneFrame, SimSandbox } from "../sim/sandbox";
import { FONT, niceTicks, Theme, useCanvas } from "./chart";

// The third simulation form. A "scene" scenario is a picture with several moving parts: its
// code returns curves, marked points and shaded regions, and the answer is a feature of that
// picture (a point's coordinate, a region's area, a curve's height). The code runs only in the
// sandbox; this component draws what comes back.
//
//   predict  the drawing is shown before the prediction, with the answer held back: the
//            sandbox itself strips it, so the page does not hold it early
//   reveal   after the prediction: what was held back fades in, the learner's prediction is
//            drawn against it, then onDone fires
//   explore  everything shown; the drawing follows the sliders (re-evaluated at most once per
//            animation frame), over a faint ghost of the drawing at the starting values
//   plain    everything shown at once, no ghost (the audit page)

export type SceneMode = "predict" | "reveal" | "explore" | "plain";

interface Props {
  sim: SimSpec;
  params: Param[];
  /** Current parameter values. */
  values: Record<string, number>;
  mode: SceneMode;
  /** The learner's prediction, when it was made for the values now shown; else null. */
  prediction?: number | null;
  /** The server's exact value at `values`; null while it is being asked (or cannot be). */
  exact?: number | null;
  /** Said under the drawing when `exact` cannot be had (an offline session). */
  exactNote?: string | null;
  onDone?: () => void;
}

type Status = "starting" | "done" | "error";

const REVEAL_MS = 1100;
const TIMEOUT_MS = 6000;

const fmt = (v: number) => fmtNum(v, 4);
const ease = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.pow(1 - t, 3));

export function SceneView({ sim, params, values, mode, prediction = null, exact = null, exactNote = null, onDone }: Props) {
  const [frame, setFrame] = useState<SceneFrame | null>(null);
  const [ghost, setGhost] = useState<DrawnScene | null>(null);
  const [status, setStatus] = useState<Status>("starting");
  const [error, setError] = useState<string | null>(null);
  const [reveal, setReveal] = useState(mode === "explore" || mode === "plain" ? 1 : 0);
  const [evals, setEvals] = useState(0);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const defaults = useMemo(() => defaultsOf(params), [params]);
  const valuesKey = JSON.stringify(params.map((p) => values[p.name] ?? p.default));

  // ---- talking to the sandbox: one request in flight, the newest one waiting behind it ----
  const sandbox = useRef<SimSandbox | null>(null);
  const inFlight = useRef(false);
  const want = useRef<{ params: Record<string, number>; withhold: boolean; ghost: boolean } | null>(null);
  const wantGhost = useRef(false);
  const raf = useRef<number | null>(null);
  const watchdog = useRef<number | null>(null);
  const alive = useRef(true);
  // What the drawing showed while the answer was held back: anything not in here fades in.
  const before = useRef<{ points: Set<string>; regions: Set<string> } | null>(null);
  const revealRaf = useRef<number | null>(null);
  const revealStarted = useRef(false);

  const pump = useCallback(() => {
    raf.current = null;
    if (!alive.current || inFlight.current) return;
    const req = wantGhost.current ? { params: defaults, withhold: false, ghost: true } : want.current;
    if (!req) return;
    if (req.ghost) wantGhost.current = false;
    else want.current = null;
    inFlight.current = true;
    if (!sandbox.current) sandbox.current = new SimSandbox();
    const settle = () => {
      if (watchdog.current !== null) window.clearTimeout(watchdog.current);
      watchdog.current = null;
      inFlight.current = false;
      if ((want.current || wantGhost.current) && raf.current === null) raf.current = requestAnimationFrame(pump);
    };
    // A scene that never returns (a loop in its code) must not hang the page's drawing for good.
    watchdog.current = window.setTimeout(() => {
      sandbox.current?.dispose();
      sandbox.current = null;
      setError("the drawing took too long to compute");
      setStatus("error");
      settle();
    }, TIMEOUT_MS);
    void sandbox.current.scene(
      { code: sim.js, params: req.params, withhold: req.withhold },
      {
        onScene: (f) => {
          if (!alive.current) return;
          if (req.ghost) setGhost(f.scene);
          else {
            if (f.withheld) before.current = { points: new Set(f.scene.points.map((p) => p.id)), regions: new Set(f.scene.regions.map((r) => r.id)) };
            setFrame(f);
            setEvals((n) => n + 1);
            setError(null);
            setStatus("done");
          }
          settle();
        },
        onError: (m) => {
          if (!alive.current) return;
          if (!req.ghost) {
            setError(m);
            setStatus("error");
          }
          settle();
        },
      },
    );
  }, [sim.js, defaults]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      if (revealRaf.current !== null) cancelAnimationFrame(revealRaf.current);
      if (watchdog.current !== null) window.clearTimeout(watchdog.current);
      sandbox.current?.dispose();
      sandbox.current = null;
      inFlight.current = false;
    };
  }, []);

  // Ask for the drawing whenever the mode or a slider changes.
  useEffect(() => {
    want.current = { params: values, withhold: mode === "predict", ghost: false };
    if (mode === "explore" && ghost === null) wantGhost.current = true;
    if (raf.current === null) raf.current = requestAnimationFrame(pump);
    // `values` is covered by valuesKey; the ghost is asked for once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, valuesKey, pump]);

  // The reveal: once the full drawing has arrived, what was held back fades in.
  const full = frame !== null && !frame.withheld;
  useEffect(() => {
    if (mode === "explore" || mode === "plain") {
      setReveal(1);
      return;
    }
    if (mode === "predict") {
      setReveal(0);
      return;
    }
    if (!full || revealStarted.current) return;
    revealStarted.current = true;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setReveal(1);
      onDoneRef.current?.();
      return;
    }
    const t0 = performance.now() + 250; // a beat before anything moves
    const step = (t: number) => {
      const f = Math.min(1, Math.max(0, (t - t0) / REVEAL_MS));
      setReveal(f);
      if (f < 1) revealRaf.current = requestAnimationFrame(step);
      else {
        revealRaf.current = null;
        onDoneRef.current?.();
      }
    };
    revealRaf.current = requestAnimationFrame(step);
  }, [mode, full]);

  const scene = frame?.scene ?? null;
  const withheld = !!frame?.withheld;
  const settled = full && reveal >= 1;
  const fresh = mode === "reveal" && full && before.current ? before.current : null;
  // What the key and the screen-reader summary list: while the reveal is running, only what
  // was already on show.
  const listed = useMemo(() => {
    if (!scene) return null;
    if (!fresh || settled) return scene;
    return { ...scene, points: scene.points.filter((p) => fresh.points.has(p.id)), regions: scene.regions.filter((r) => fresh.regions.has(r.id)) };
  }, [scene, fresh, settled]);

  const own = settled && scene ? scene.answer : null;
  const shown = settled ? (exact ?? own) : null;
  const disagree = settled && exact !== null && own !== null && Math.abs(exact - own) > 1e-6 * Math.max(1, Math.abs(exact));
  const showPrediction = settled && prediction !== null;
  const ghostDiffers = mode === "explore" && ghost !== null && scene !== null && !sameParams(values, defaults);
  const colours = useMemo(() => (scene ? curveColours(scene) : new Map<string, number>()), [scene]);

  return (
    <div className="sim sim-scene" data-sim-status={status} data-sim-kind="scene" data-scene-mode={mode} data-scene-withheld={withheld ? "1" : "0"} data-scene-settled={settled ? "1" : "0"} data-evals={evals}>
      <div className="sim-head">
        <div className="sim-readout">
          <span className="sim-readout-label">Drawing</span>
          <span className="sim-readout-value" data-testid="sim-estimate">
            {status === "error" ? "–" : withheld || mode === "predict" ? "?" : shown !== null ? fmtNum(shown, 5) : "…"}
          </span>
          {scene && settled && status !== "error" && <span className="sim-readout-se scene-what">{describeAnswer(scene)}</span>}
        </div>
        <div className="sim-progress" data-testid="scene-status">
          {status === "error" ? (
            <span className="field-error">The drawing failed: {error}</span>
          ) : !scene ? (
            <span>Drawing…</span>
          ) : withheld ? (
            <span>{heldBackSentence(frame as SceneFrame)}</span>
          ) : mode === "explore" ? (
            <span>{params.length > 0 ? "The drawing follows the sliders." : "This drawing has no adjustable values."}</span>
          ) : null}
        </div>
      </div>

      {scene && listed && status !== "error" && (
        <>
          <SceneCanvas
            scene={scene}
            ghost={ghostDiffers ? ghost : null}
            reveal={withheld ? 0 : reveal}
            fresh={fresh}
            showAnswer={!withheld}
            prediction={showPrediction || (mode === "reveal" && full && prediction !== null) ? prediction : null}
            colours={colours}
            label={summarise(listed, withheld)}
          />
          <div className="sim-legend scene-legend">
            {scene.curves.map((c) => (
              <span key={c.id} data-curve={c.id}>
                <i className={`swatch scene-swatch${c.style === "dashed" ? " is-dashed" : ""}`} style={{ borderTopColor: seriesVar(colours.get(c.id) ?? 0) }} /> {c.label}
              </span>
            ))}
            {showPrediction && (
              <span>
                <i className="swatch swatch-prediction" /> your prediction {fmtNum(prediction, 4)}
              </span>
            )}
            {settled && shown !== null && (
              <span>
                <i className="swatch-dot swatch-dot-exact" /> true value {fmtNum(shown, 5)}
              </span>
            )}
            {ghostDiffers && (
              <span>
                <i className="swatch scene-swatch is-ghost" /> where the drawing started
              </span>
            )}
          </div>
          <SceneKey scene={listed} withheld={withheld} />
        </>
      )}
      {disagree && (
        <p className="field-error small" data-testid="scene-disagree">
          The drawing gives {fmtNum(own, 6)} here but the exact answer is {fmtNum(exact, 6)}. Report this item.
        </p>
      )}
      {exactNote && settled && exact === null && (
        <p className="muted small" data-testid="scene-exact-note">
          {exactNote}
        </p>
      )}
    </div>
  );
}

// ---------- words ----------

const seriesVar = (i: number) => (i < 4 ? `var(--scene-${i + 1})` : "var(--text)");

/** Curves that share a `group` share a hue (their dash style tells them apart). */
function curveColours(scene: DrawnScene): Map<string, number> {
  const byKey = new Map<string, number>();
  const out = new Map<string, number>();
  for (const c of scene.curves) {
    const key = c.group ?? `#${c.id}`;
    if (!byKey.has(key)) byKey.set(key, byKey.size);
    out.set(c.id, byKey.get(key) as number);
  }
  return out;
}

function answerPoint(scene: DrawnScene) {
  const af = scene.answer_from;
  return af && "point" in af ? (scene.points.find((p) => p.id === af.point) ?? null) : null;
}

/** What the number above the drawing is, once it may be said. */
function describeAnswer(scene: DrawnScene): string {
  const af = scene.answer_from;
  if (!af) return "";
  if ("point" in af) {
    const p = answerPoint(scene);
    return `${p?.label ?? "the marked point"}: ${af.coord === "x" ? scene.x.label : scene.y.label}`;
  }
  if ("region" in af) return `area of “${scene.regions.find((r) => r.id === af.region)?.label ?? "the shaded region"}”`;
  return `${scene.curves.find((c) => c.id === af.curve)?.label ?? "the curve"} at ${scene.x.label} = ${fmt(af.at_x)}`;
}

function heldBackSentence(f: SceneFrame): string {
  const { points, regions } = f.hidden;
  const parts = [points > 0 ? `${points} marked ${points === 1 ? "point" : "points"}` : "", regions > 0 ? `${regions} shaded ${regions === 1 ? "area" : "areas"}` : ""].filter(Boolean);
  const af = f.scene.answer_from;
  if (parts.length) return `${parts.join(" and ")} ${points + regions === 1 ? "is" : "are"} held back until you commit: the answer is among them.`;
  if (af && "region" in af) return "The answer is the size of a shaded area. It is not printed until you commit.";
  if (af && "curve" in af) return "The answer is a height on one of the curves. It is not marked until you commit.";
  return "The answer is not shown until you commit.";
}

/** One sentence per kind of mark: the text alternative of the canvas. */
function summarise(scene: DrawnScene, withheld: boolean): string {
  const curves = scene.curves.map((c) => `${c.label}${c.style === "dashed" ? " (dashed)" : ""}`).join("; ");
  const points = scene.points.map((p) => `${p.label} at ${scene.x.label} ${fmt(p.x)}, ${scene.y.label} ${fmt(p.y)}`).join("; ");
  const regions = scene.regions.map((r) => r.label).join("; ");
  return [
    `A drawing with ${scene.x.label} from ${fmt(scene.x.min)} to ${fmt(scene.x.max)} across and ${scene.y.label} from ${fmt(scene.y.min)} to ${fmt(scene.y.max)} up.`,
    `Curves: ${curves}.`,
    points ? `Marked points: ${points}.` : "",
    regions ? `Shaded areas: ${regions}.` : "",
    withheld ? "The answer is held back until the prediction is committed." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function polygonArea(poly: [number, number][]): number {
  let s2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s2 += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s2) / 2;
}

/** The marked points and shaded areas in words and numbers, under the drawing. */
function SceneKey({ scene, withheld }: { scene: DrawnScene; withheld: boolean }) {
  const af = scene.answer_from;
  const ap = withheld ? null : answerPoint(scene);
  if (scene.points.length === 0 && scene.regions.length === 0) return <div className="scene-key" data-testid="scene-summary" hidden />;
  return (
    <div className="scene-key" data-testid="scene-summary">
      {scene.points.length > 0 && (
        <table className="scene-table">
          <thead>
            <tr>
              <th scope="col">Marked point</th>
              <th scope="col" className="num">
                {scene.x.label}
              </th>
              <th scope="col" className="num">
                {scene.y.label}
              </th>
            </tr>
          </thead>
          <tbody>
            {scene.points.map((p) => (
              <tr key={p.id} data-point={p.id} className={ap?.id === p.id ? "is-answer" : ""}>
                <th scope="row">
                  <i className="scene-dot" aria-hidden="true" />
                  {p.label}
                </th>
                <td className="num">{fmt(p.x)}</td>
                <td className="num">{fmt(p.y)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {scene.regions.length > 0 && (
        <table className="scene-table">
          <thead>
            <tr>
              <th scope="col">Shaded area</th>
              <th scope="col" className="num">
                Size
              </th>
            </tr>
          </thead>
          <tbody>
            {scene.regions.map((r) => {
              const isAnswer = !!af && "region" in af && af.region === r.id;
              return (
                <tr key={r.id} data-region={r.id} className={isAnswer && !withheld ? "is-answer" : ""}>
                  <th scope="row">
                    <i className="scene-patch" aria-hidden="true" />
                    {r.label}
                  </th>
                  <td className="num">{isAnswer && withheld ? "not shown yet" : fmt(polygonArea(r.polygon))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------- the canvas ----------

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

function SceneCanvas({
  scene,
  ghost,
  reveal,
  fresh,
  showAnswer,
  prediction,
  colours,
  label,
}: {
  scene: DrawnScene;
  ghost: DrawnScene | null;
  /** 0..1: how far what was held back has faded in. */
  reveal: number;
  /** What was on show before the reveal; null when nothing is fading in. */
  fresh: { points: Set<string>; regions: Set<string> } | null;
  showAnswer: boolean;
  prediction: number | null;
  colours: Map<string, number>;
  label: string;
}) {
  const ref = useCanvas(
    (ctx, w, h, theme) => drawScene(ctx, w, h, theme, { scene, ghost, reveal, fresh, showAnswer, prediction, colours }),
    [scene, ghost, reveal, fresh, showAnswer, prediction, colours],
  );
  return <canvas ref={ref} className="chart chart-scene" role="img" aria-label={label} data-testid="scene-canvas" />;
}

interface DrawArgs {
  scene: DrawnScene;
  ghost: DrawnScene | null;
  reveal: number;
  fresh: { points: Set<string>; regions: Set<string> } | null;
  showAnswer: boolean;
  prediction: number | null;
  colours: Map<string, number>;
}

function drawScene(ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme, a: DrawArgs) {
  const { scene, ghost, fresh } = a;
  const narrow = w < 420;
  ctx.font = FONT;
  const yTicks = niceTicks(scene.y.min, scene.y.max, narrow ? 4 : 5);
  const xTicks = niceTicks(scene.x.min, scene.x.max, narrow ? 4 : 6);
  const widest = Math.max(...yTicks.map((t) => ctx.measureText(fmtNum(t, 3)).width), 12);
  const m = { l: Math.ceil(widest) + 14, r: 16, t: 26, b: 44 };
  const pw = Math.max(10, w - m.l - m.r);
  const ph = Math.max(10, h - m.t - m.b);
  const X = (v: number) => m.l + ((v - scene.x.min) / (scene.x.max - scene.x.min)) * pw;
  const Y = (v: number) => m.t + (1 - (v - scene.y.min) / (scene.y.max - scene.y.min)) * ph;
  const colourOf = (id: string) => {
    const i = a.colours.get(id) ?? 0;
    return i < theme.series.length ? theme.series[i] : theme.text;
  };
  // How far a mark that was held back has faded in (1 for everything else).
  const alphaOf = (kind: "points" | "regions", id: string) => (fresh && !fresh[kind].has(id) ? ease(a.reveal) : 1);

  // ---- grid, ticks, axis names
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const t of yTicks) {
    const y = Math.round(Y(t)) + 0.5;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ctx.moveTo(m.l, y);
    ctx.lineTo(m.l + pw, y);
    ctx.stroke();
    ctx.fillStyle = theme.muted;
    ctx.fillText(fmtNum(t, 3), m.l - 8, y);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const t of xTicks) {
    const x = Math.round(X(t)) + 0.5;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ctx.moveTo(x, m.t + ph);
    ctx.lineTo(x, m.t + ph + 4);
    ctx.stroke();
    ctx.fillStyle = theme.muted;
    ctx.fillText(fmtNum(t, 3), x, m.t + ph + 7);
  }
  const clipText = (s: string, max: number) => {
    if (ctx.measureText(s).width <= max) return s;
    let out = s;
    while (out.length > 4 && ctx.measureText(out + "…").width > max) out = out.slice(0, -1);
    return out + "…";
  };
  ctx.fillStyle = theme.muted;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(clipText(scene.y.label, w - 8), 4, 5);
  ctx.textAlign = "center";
  ctx.fillText(clipText(scene.x.label, pw), m.l + pw / 2, m.t + ph + 24);

  ctx.save();
  ctx.beginPath();
  ctx.rect(m.l, m.t, pw, ph);
  ctx.clip();

  const trace = (pts: [number, number][]) => {
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(X(p[0]), Y(p[1])) : ctx.lineTo(X(p[0]), Y(p[1]))));
  };

  // ---- shaded regions (under everything else)
  for (const r of scene.regions) {
    const al = alphaOf("regions", r.id);
    if (al <= 0) continue;
    ctx.globalAlpha = al;
    trace(r.polygon);
    ctx.closePath();
    ctx.fillStyle = theme.band;
    ctx.fill();
    ctx.strokeStyle = theme.accent;
    ctx.globalAlpha = al * 0.55;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // ---- the ghost: where the curves were at the starting values
  if (ghost) {
    const now = new Map(scene.curves.map((c) => [c.id, JSON.stringify(c.points)]));
    ctx.strokeStyle = theme.muted;
    ctx.lineWidth = 1.25;
    ctx.globalAlpha = 0.45;
    for (const c of ghost.curves) {
      if (now.get(c.id) === JSON.stringify(c.points)) continue; // it has not moved
      ctx.setLineDash(c.style === "dashed" ? [5, 5] : []);
      trace(c.points);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // ---- curves
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.lineWidth = 2;
  for (const c of scene.curves) {
    ctx.strokeStyle = colourOf(c.id);
    ctx.setLineDash(c.style === "dashed" ? [7, 6] : []);
    trace(c.points);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // ---- the answer and the prediction
  const af = scene.answer_from;
  const answerAlpha = a.showAnswer ? ease(a.reveal) : 0;
  const ap = a.showAnswer && af && "point" in af ? (scene.points.find((p) => p.id === af.point) ?? null) : null;
  // The point the answer is read at: a marked point, or a curve's height at an x.
  let at: { x: number; y: number; axis: "x" | "y" } | null = null;
  if (ap && af && "point" in af) at = { x: ap.x, y: ap.y, axis: af.coord };
  else if (a.showAnswer && af && "curve" in af && scene.answer !== null) at = { x: af.at_x, y: scene.answer, axis: "y" };
  if (at && answerAlpha > 0) {
    // dotted guides from the point to the axis its value is read on
    ctx.globalAlpha = answerAlpha;
    ctx.strokeStyle = theme.exact;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    if (at.axis === "y") {
      ctx.moveTo(m.l, Math.round(Y(at.y)) + 0.5);
      ctx.lineTo(X(at.x), Math.round(Y(at.y)) + 0.5);
    } else {
      ctx.moveTo(Math.round(X(at.x)) + 0.5, m.t + ph);
      ctx.lineTo(Math.round(X(at.x)) + 0.5, Y(at.y));
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }
  // The learner's prediction: a dashed line across the plot at the predicted coordinate. It
  // comes in during the second half of the reveal, after the truth has appeared.
  const predAlpha = a.prediction !== null && at ? ease((a.reveal - 0.45) / 0.55) : 0;
  let predLine: { horizontal: boolean; px: number } | null = null;
  if (a.prediction !== null && at && predAlpha > 0) {
    const horizontal = at.axis === "y";
    const lo = horizontal ? scene.y.min : scene.x.min;
    const hi = horizontal ? scene.y.max : scene.x.max;
    if (a.prediction >= lo && a.prediction <= hi) {
      const px = Math.round(horizontal ? Y(a.prediction) : X(a.prediction)) + 0.5;
      predLine = { horizontal, px };
      ctx.globalAlpha = predAlpha;
      ctx.strokeStyle = theme.prediction;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      if (horizontal) {
        ctx.moveTo(m.l, px);
        ctx.lineTo(m.l + pw, px);
      } else {
        ctx.moveTo(px, m.t);
        ctx.lineTo(px, m.t + ph);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
  }
  ctx.restore();

  // ---- marked points and their labels (not clipped: a label may sit on the frame)
  const placed: Box[] = [];
  const dots: Box[] = scene.points.map((p) => ({ x: X(p.x) - 6, y: Y(p.y) - 6, w: 12, h: 12 }));
  const inside: Box = { x: m.l + 2, y: m.t + 2, w: pw - 4, h: ph - 4 };
  const textH = 14;
  // Points along every curve, a few pixels apart: a label should not sit on a line.
  const ink: [number, number][] = [];
  for (const c of scene.curves) {
    for (let i = 0; i + 1 < c.points.length; i++) {
      const [x0, y0, x1, y1] = [X(c.points[i][0]), Y(c.points[i][1]), X(c.points[i + 1][0]), Y(c.points[i + 1][1])];
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 7));
      for (let k = 0; k <= n; k++) ink.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
    }
  }
  const onInk = (b: Box) => ink.reduce((n, q) => n + (q[0] >= b.x && q[0] <= b.x + b.w && q[1] >= b.y && q[1] <= b.y + b.h ? 1 : 0), 0);
  const gap = (b: Box, px: number, py: number) => Math.hypot(Math.max(b.x - px, 0, px - b.x - b.w), Math.max(b.y - py, 0, py - b.y - b.h));
  const place = (cx: number, cy: number, tw: number, skipDot: number): { box: Box; leader: boolean } => {
    let best: { box: Box; leader: boolean; cost: number } | null = null;
    for (const [dist, leader] of [
      [9, false],
      [24, true],
      [40, true],
    ] as const) {
      for (const [dx, dy] of [
        [1, -1],
        [1, 1],
        [-1, -1],
        [-1, 1],
        [1, 0],
        [-1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const bx = dx > 0 ? cx + dist : dx < 0 ? cx - dist - tw : cx - tw / 2;
        const by = dy > 0 ? cy + dist * 0.6 : dy < 0 ? cy - dist * 0.6 - textH : cy - textH / 2;
        const box = { x: bx - 2, y: by - 1, w: tw + 4, h: textH + 2 };
        let cost = 0;
        // outside the plot
        cost += (box.w * box.h - overlap(box, inside)) * 4;
        for (const o of placed) cost += overlap(box, o) * 3;
        const ownGap = gap(box, cx, cy);
        dots.forEach((d, i) => {
          if (i === skipDot) return;
          cost += overlap(box, d) * 3;
          // a label that sits nearer to another point than to its own reads as that point's
          if (gap(box, d.x + d.w / 2, d.y + d.h / 2) < ownGap + 6) cost += 80;
        });
        cost += onInk(box) * 9;
        if (predLine) cost += overlap(box, predLine.horizontal ? { x: m.l, y: predLine.px - 2, w: pw, h: 4 } : { x: predLine.px - 2, y: m.t, w: 4, h: ph });
        cost += dist * 0.2; // nearer is better, all else equal
        if (!best || cost < best.cost) best = { box, leader, cost };
      }
      if (best && best.cost < 14) break;
    }
    return best as { box: Box; leader: boolean };
  };

  // The answer's own label is placed first, so it gets the best spot.
  const order = scene.points.map((p, i) => ({ p, i })).sort((u, v) => Number(v.p.id === ap?.id) - Number(u.p.id === ap?.id));
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  for (const { p, i } of order) {
    const al = alphaOf("points", p.id);
    if (al <= 0) continue;
    const isAnswer = ap?.id === p.id;
    const cx = X(p.x);
    const cy = Y(p.y);
    ctx.globalAlpha = al;
    ctx.font = isAnswer ? `600 ${FONT}` : FONT;
    const tw = ctx.measureText(p.label).width;
    const spot = place(cx, cy, tw, i);
    placed.push(spot.box);
    if (spot.leader) {
      ctx.strokeStyle = theme.muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(Math.max(spot.box.x, Math.min(cx, spot.box.x + spot.box.w)), Math.max(spot.box.y, Math.min(cy, spot.box.y + spot.box.h)));
      ctx.stroke();
    }
    // a soft backing so the label reads over curves and shading
    ctx.fillStyle = theme.surface;
    ctx.globalAlpha = al * 0.82;
    ctx.fillRect(spot.box.x, spot.box.y, spot.box.w, spot.box.h);
    ctx.globalAlpha = al;
    ctx.fillStyle = theme.text;
    ctx.fillText(p.label, spot.box.x + 2, spot.box.y + 1);
    // the dot, ringed in the surface colour so it stays distinct where curves cross
    ctx.fillStyle = theme.surface;
    ctx.beginPath();
    ctx.arc(cx, cy, (isAnswer ? 5.5 : 4.5) + 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = isAnswer ? theme.exact : theme.text;
    ctx.beginPath();
    ctx.arc(cx, cy, isAnswer ? 5.5 : 4.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.font = FONT;
  ctx.globalAlpha = 1;

  // A curve-height answer has no marked point of its own: draw its dot.
  if (at && !ap && answerAlpha > 0) {
    ctx.globalAlpha = answerAlpha;
    ctx.fillStyle = theme.surface;
    ctx.beginPath();
    ctx.arc(X(at.x), Y(at.y), 7.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = theme.exact;
    ctx.beginPath();
    ctx.arc(X(at.x), Y(at.y), 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    dots.push({ x: X(at.x) - 7, y: Y(at.y) - 7, w: 14, h: 14 });
  }

  // ---- region labels, at the middle of each region, moved off anything already placed
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  for (const r of scene.regions) {
    const al = alphaOf("regions", r.id);
    if (al <= 0) continue;
    const isAnswer = a.showAnswer && !!af && "region" in af && af.region === r.id;
    const text = isAnswer && scene.answer !== null && a.reveal >= 1 ? `${r.label}: ${fmt(polygonArea(r.polygon))}` : r.label;
    const cx = r.polygon.reduce((s, q) => s + X(q[0]), 0) / r.polygon.length;
    const cy = r.polygon.reduce((s, q) => s + Y(q[1]), 0) / r.polygon.length;
    const tw = ctx.measureText(text).width;
    let best: { box: Box; cost: number } | null = null;
    for (const dy of [0, -16, 16, -32, 32]) {
      for (const dx of [0, -tw / 2 - 6, tw / 2 + 6]) {
        const box = { x: cx - tw / 2 - 3 + dx, y: cy - textH / 2 - 1 + dy, w: tw + 6, h: textH + 2 };
        let cost = (box.w * box.h - overlap(box, inside)) * 4 + Math.abs(dy) * 0.3 + Math.abs(dx) * 0.1 + onInk(box) * 3;
        for (const o of placed) cost += overlap(box, o) * 3;
        for (const d of dots) cost += overlap(box, d) * 3;
        if (!best || cost < best.cost) best = { box, cost };
      }
    }
    const box = (best as { box: Box }).box;
    placed.push(box);
    ctx.globalAlpha = al * 0.82;
    ctx.fillStyle = theme.surface;
    ctx.fillRect(box.x, box.y, box.w, box.h);
    ctx.globalAlpha = al;
    ctx.fillStyle = theme.text;
    ctx.fillText(text, box.x + 3, box.y + 1);
  }
  ctx.globalAlpha = 1;

  // ---- the two numbers on the guides: the truth at the axis it is read on, the prediction
  // at the far end of its line, so that a near miss does not stack them on each other
  const tag = (text: string, x: number, y: number, alignRight: boolean, alpha: number) => {
    if (alpha <= 0) return;
    ctx.font = `600 ${FONT}`;
    const tw = ctx.measureText(text).width;
    const bx = Math.min(Math.max(alignRight ? x - tw - 6 : x, m.l + 1), m.l + pw - tw - 7);
    const by = Math.min(Math.max(y, m.t + 1), m.t + ph - textH - 3);
    ctx.globalAlpha = alpha * 0.88;
    ctx.fillStyle = theme.surface;
    ctx.fillRect(bx, by, tw + 6, textH + 2);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = theme.text;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(text, bx + 3, by + 1);
    ctx.globalAlpha = 1;
    ctx.font = FONT;
  };
  if (at && answerAlpha > 0) {
    const v = at.axis === "y" ? at.y : at.x;
    if (at.axis === "y") tag(fmt(v), m.l + 3, Y(at.y) - textH - 5, false, answerAlpha);
    else tag(fmt(v), X(at.x) + 5, m.t + ph - textH - 5, false, answerAlpha);
  }
  if (predLine && a.prediction !== null) {
    if (predLine.horizontal) tag(fmt(a.prediction), m.l + pw - 3, predLine.px - textH - 5, true, predAlpha);
    else tag(fmt(a.prediction), predLine.px + 5, m.t + 3, false, predAlpha);
  }

  // ---- frame
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.strokeRect(m.l + 0.5, m.t + 0.5, pw, ph);
}
