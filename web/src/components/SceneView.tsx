import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Param, SimSpec } from "../api";
import { fmtNum } from "../lib/format";
import { defaultsOf, sameParams } from "../lib/params";
import { DrawnScene, SceneFrame, SimSandbox } from "../sim/sandbox";
import { FONT, Theme, useCanvas } from "./chart";
import {
  clipToPlot,
  colourIn,
  curveColours,
  drawAxes,
  drawCurves,
  drawDot,
  drawFrame,
  drawLabel,
  drawLeader,
  drawRegions,
  ease,
  fmt,
  makeLabeller,
  Plot,
  plotAttr,
  pointerOn,
  polygonArea,
  regionMiddle,
  seriesVar,
  snapToAxis,
  summarise,
  TEXT_H,
  tracePath,
} from "./drawing";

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
//
// When the answer is a marked point's coordinate, the withheld frame says which axis it is read
// on (`mark`, nothing else). With `onMark`, the learner can then tap or drag on the drawing in
// predict mode to set a guide on that axis; the value marked goes to the caller, which puts it
// in the prediction box (the typed path stays). `marked` is the value to draw the guide at.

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
  /** Predict mode: the learner marked a value on the drawing (rounded to the axis). */
  onMark?: (v: number) => void;
  /** Predict mode: the prediction as it stands (marked or typed), drawn as a guide; null for none. */
  marked?: number | null;
}

type Status = "starting" | "done" | "error";

const REVEAL_MS = 1100;
const TIMEOUT_MS = 6000;

export function SceneView({ sim, params, values, mode, prediction = null, exact = null, exactNote = null, onDone, onMark, marked = null }: Props) {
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
  // Prediction by marking the drawing: only before the prediction, only when the sandbox says
  // the answer is read on an axis, and only when the caller takes the value.
  const markAxis = mode === "predict" && withheld && onMark ? (frame?.mark?.coord ?? null) : null;
  const guide = useMemo(() => (markAxis && marked !== null && Number.isFinite(marked) ? { axis: markAxis, value: marked } : null), [markAxis, marked]);
  const markAxisLabel = markAxis && scene ? (markAxis === "x" ? scene.x.label : scene.y.label) : "";
  const markHow = markAxis ? `Tap or drag on the drawing to mark your prediction of ${markAxisLabel}; the value goes into the box below.` : "";

  return (
    <div className="sim sim-scene" data-sim-status={status} data-sim-kind="scene" data-scene-mode={mode} data-scene-withheld={withheld ? "1" : "0"} data-scene-settled={settled ? "1" : "0"} data-scene-mark={markAxis ?? ""} data-evals={evals}>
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
            label={[summarise(listed, { coords: true, heldBack: withheld }), markHow].filter(Boolean).join(" ")}
            guide={guide}
            markAxis={markAxis}
            onMark={onMark}
          />
          {markAxis && (
            <p className="field-hint scene-mark-hint" data-testid="scene-mark-hint">
              {markHow}
            </p>
          )}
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

/** The learner's own mark of a prediction, on the axis the answer is read on. */
interface Guide {
  axis: "x" | "y";
  value: number;
}

function SceneCanvas({
  scene,
  ghost,
  reveal,
  fresh,
  showAnswer,
  prediction,
  colours,
  label,
  guide,
  markAxis,
  onMark,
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
  guide: Guide | null;
  /** Set when the prediction may be marked on the drawing: the axis it is read on. */
  markAxis: "x" | "y" | null;
  onMark?: (v: number) => void;
}) {
  const plot = useRef<Plot | null>(null);
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      plot.current = drawScene(ctx, w, h, theme, { scene, ghost, reveal, fresh, showAnswer, prediction, colours, guide });
      // Where the plot is, for a test (or a tool) that taps a value: not React's to manage.
      ctx.canvas.dataset.plot = plotAttr(plot.current, scene);
    },
    [scene, ghost, reveal, fresh, showAnswer, prediction, colours, guide],
  );
  const dragging = useRef(false);
  const markAt = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const P = plot.current;
    if (!P || !markAxis || !onMark) return;
    const at = pointerOn(e.currentTarget, e);
    const axis = markAxis === "x" ? scene.x : scene.y;
    onMark(snapToAxis(markAxis === "x" ? P.fromX(at.x) : P.fromY(at.y), axis));
  };
  const interactive = !!markAxis && !!onMark;
  return (
    <canvas
      ref={ref}
      className={`chart chart-scene${interactive ? " is-markable" : ""}`}
      role="img"
      aria-label={label}
      data-testid="scene-canvas"
      onPointerDown={
        interactive
          ? (e) => {
              dragging.current = true;
              e.currentTarget.setPointerCapture?.(e.pointerId);
              markAt(e);
            }
          : undefined
      }
      onPointerMove={interactive ? (e) => dragging.current && markAt(e) : undefined}
      onPointerUp={interactive ? () => (dragging.current = false) : undefined}
      onPointerCancel={interactive ? () => (dragging.current = false) : undefined}
    />
  );
}

interface DrawArgs {
  scene: DrawnScene;
  ghost: DrawnScene | null;
  reveal: number;
  fresh: { points: Set<string>; regions: Set<string> } | null;
  showAnswer: boolean;
  prediction: number | null;
  colours: Map<string, number>;
  guide: Guide | null;
}

function drawScene(ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme, a: DrawArgs): Plot {
  const { scene, ghost, fresh } = a;
  const P = drawAxes(ctx, w, h, theme, scene);
  const { X, Y, m, pw, ph } = P;
  const colourOf = (id: string) => colourIn(theme, a.colours, id);
  // How far a mark that was held back has faded in (1 for everything else).
  const alphaOf = (kind: "points" | "regions", id: string) => (fresh && !fresh[kind].has(id) ? ease(a.reveal) : 1);

  clipToPlot(ctx, P);

  // ---- shaded regions (under everything else)
  drawRegions(ctx, P, scene.regions, (r) => {
    const al = alphaOf("regions", r.id);
    return { alpha: al, fill: theme.band, stroke: theme.accent, strokeAlpha: 0.55, lineWidth: 1 };
  });

  // ---- the ghost: where the curves were at the starting values
  if (ghost) {
    const now = new Map(scene.curves.map((c) => [c.id, JSON.stringify(c.points)]));
    ctx.strokeStyle = theme.muted;
    ctx.lineWidth = 1.25;
    ctx.globalAlpha = 0.45;
    for (const c of ghost.curves) {
      if (now.get(c.id) === JSON.stringify(c.points)) continue; // it has not moved
      ctx.setLineDash(c.style === "dashed" ? [5, 5] : []);
      tracePath(ctx, P, c.points);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // ---- curves
  drawCurves(ctx, P, scene.curves, colourOf);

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
  // A dashed line across the plot at a value on one axis: the learner's prediction (it comes
  // in during the second half of the reveal, after the truth has appeared), or, before the
  // prediction is committed, the mark the learner is placing.
  const across = (value: number, horizontal: boolean, alpha: number) => {
    const lo = horizontal ? scene.y.min : scene.x.min;
    const hi = horizontal ? scene.y.max : scene.x.max;
    if (!(value >= lo && value <= hi) || alpha <= 0) return null;
    const px = Math.round(horizontal ? Y(value) : X(value)) + 0.5;
    ctx.globalAlpha = alpha;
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
    return { horizontal, px };
  };
  const predAlpha = a.prediction !== null && at ? ease((a.reveal - 0.45) / 0.55) : 0;
  let predLine: { horizontal: boolean; px: number } | null = null;
  if (a.prediction !== null && at && predAlpha > 0) predLine = across(a.prediction, at.axis === "y", predAlpha);
  const guideLine = a.guide ? across(a.guide.value, a.guide.axis === "y", 1) : null;
  ctx.restore();

  // ---- marked points and their labels (not clipped: a label may sit on the frame)
  const lineBox = (l: { horizontal: boolean; px: number }) => (l.horizontal ? { x: m.l, y: l.px - 2, w: pw, h: 4 } : { x: l.px - 2, y: m.t, w: 4, h: ph });
  const lab = makeLabeller(P, scene, [predLine, guideLine].filter((l): l is { horizontal: boolean; px: number } => !!l).map(lineBox));
  // The answer's own label is placed first, so it gets the best spot.
  const order = scene.points.map((p, i) => ({ p, i })).sort((u, v) => Number(v.p.id === ap?.id) - Number(u.p.id === ap?.id));
  for (const { p, i } of order) {
    const al = alphaOf("points", p.id);
    if (al <= 0) continue;
    const isAnswer = ap?.id === p.id;
    const cx = X(p.x);
    const cy = Y(p.y);
    ctx.font = isAnswer ? `600 ${FONT}` : FONT;
    const tw = ctx.measureText(p.label).width;
    const spot = lab.point(cx, cy, tw, i);
    if (spot.leader) drawLeader(ctx, theme, cx, cy, spot.box, al);
    drawLabel(ctx, theme, spot.box, p.label, al);
    drawDot(ctx, theme, cx, cy, isAnswer ? 5.5 : 4.5, isAnswer ? theme.exact : theme.text, al);
  }
  ctx.font = FONT;
  ctx.globalAlpha = 1;

  // A curve-height answer has no marked point of its own: draw its dot.
  if (at && !ap && answerAlpha > 0) {
    drawDot(ctx, theme, X(at.x), Y(at.y), 5.5, theme.exact, answerAlpha);
    lab.dots.push({ x: X(at.x) - 7, y: Y(at.y) - 7, w: 14, h: 14 });
  }

  // ---- region labels, at the middle of each region, moved off anything already placed
  for (const r of scene.regions) {
    const al = alphaOf("regions", r.id);
    if (al <= 0) continue;
    const isAnswer = a.showAnswer && !!af && "region" in af && af.region === r.id;
    const text = isAnswer && scene.answer !== null && a.reveal >= 1 ? `${r.label}: ${fmt(polygonArea(r.polygon))}` : r.label;
    const mid = regionMiddle(P, r.polygon);
    const box = lab.region(mid.x, mid.y, ctx.measureText(text).width);
    drawLabel(ctx, theme, box, text, al, 3);
  }
  ctx.globalAlpha = 1;

  // ---- the numbers on the guides: the truth at the axis it is read on, the prediction at the
  // far end of its line, so that a near miss does not stack them on each other
  const tag = (text: string, x: number, y: number, alignRight: boolean, alpha: number) => {
    if (alpha <= 0) return;
    ctx.font = `600 ${FONT}`;
    const tw = ctx.measureText(text).width;
    const bx = Math.min(Math.max(alignRight ? x - tw - 6 : x, m.l + 1), m.l + pw - tw - 7);
    const by = Math.min(Math.max(y, m.t + 1), m.t + ph - TEXT_H - 3);
    ctx.globalAlpha = alpha * 0.88;
    ctx.fillStyle = theme.surface;
    ctx.fillRect(bx, by, tw + 6, TEXT_H + 2);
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
    if (at.axis === "y") tag(fmt(v), m.l + 3, Y(at.y) - TEXT_H - 5, false, answerAlpha);
    else tag(fmt(v), X(at.x) + 5, m.t + ph - TEXT_H - 5, false, answerAlpha);
  }
  for (const [line, value, alpha] of [
    [predLine, a.prediction, predAlpha],
    [guideLine, a.guide?.value ?? null, 1],
  ] as const) {
    if (!line || value === null) continue;
    if (line.horizontal) tag(fmt(value), m.l + pw - 3, line.px - TEXT_H - 5, true, alpha);
    else tag(fmt(value), line.px + 5, m.t + 3, false, alpha);
  }

  drawFrame(ctx, P, theme);
  return P;
}
