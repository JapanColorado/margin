// A figure: the diagram the textbook draws for a question (a supply-and-demand cross, cost
// curves, a density), sent as data and drawn with the same canvas pieces as a scene
// (drawing.ts). It states no values: no number tags on the drawing, no table of coordinates
// or areas, and a text alternative that names the marks without their coordinates, because
// reading them off the drawing may be the question.
//
// Three uses:
//   static    `graph` absent: the drawing shown with any question (ItemPrompt)
//   answer    `graph` and `onChange`: a graph question is answered on it. Tapping the canvas
//             and the buttons under it do the same thing (the buttons are the way for a
//             keyboard, a screen reader, or a finger that missed); "place" also has two number
//             boxes. The parent holds the GraphAnswer.
//   reveal    `reveal` set (after grading; the audit view): no pointer handling; the right
//             marks are shown, the learner's wrong picks set apart, and for shift and place the
//             figure afterwards (`figure_after`) is drawn instead.
import { useMemo, useRef, useState } from "react";
import type { Figure, GraphAnswer, GraphDirection, GraphReveal, GraphSpec } from "../api";
import { fmtNum } from "../lib/format";
import { FONT, Theme, useCanvas } from "./chart";
import {
  clipToPlot,
  colourIn,
  curveColours,
  distanceToPath,
  drawAxes,
  drawCurves,
  drawDot,
  drawFrame,
  drawHalo,
  drawLabel,
  drawLeader,
  drawRegions,
  drawRing,
  insidePolygon,
  makeLabeller,
  Plot,
  plotAttr,
  pointerOn,
  polygonArea,
  regionMiddle,
  seriesVar,
  snapToAxis,
  summarise,
} from "./drawing";

export interface FigureViewProps {
  figure: Figure;
  /** How the learner answers on it; absent for a figure that is only shown. */
  graph?: GraphSpec | null;
  /** The answer as it stands (held by the parent). */
  value?: GraphAnswer | null;
  onChange?: (a: GraphAnswer) => void;
  /** No changes (a request is out, or the answer is in). */
  disabled?: boolean;
  /** After grading, or in the audit: the key. Turns pointer handling off. */
  reveal?: GraphReveal | null;
}

const HOW: Record<GraphSpec["mode"], string> = {
  regions: "Tap every shaded area that answers the question. Tap one again to take it back.",
  point: "Tap the marked point that answers the question.",
  curve: "Tap the curve that answers the question.",
  shift: "Tap the curve that moves, then choose which way it moves.",
  place: "Tap the plot to put your point, drag it to move it, or type its coordinates.",
};
const DIRECTION_WORD: Record<GraphDirection, string> = { left: "Moves left", right: "Moves right", up: "Moves up", down: "Moves down" };
const DIRECTION_SHORT: Record<GraphDirection, string> = { left: "to the left", right: "to the right", up: "up", down: "down" };

// How far from a mark a tap still counts as on it, in CSS pixels: generous, for a finger.
const POINT_REACH = 30;
const CURVE_REACH = 24;

export function FigureView({ figure, graph = null, value = null, onChange, disabled = false, reveal = null }: FigureViewProps) {
  const mode = graph?.mode ?? null;
  const revealed = !!reveal;
  const interactive = !!mode && !revealed && !!onChange && !disabled;
  // shift and place: afterwards the figure with the curve moved / the point marked.
  const shown = revealed && reveal?.figure_after ? reveal.figure_after : figure;
  const colours = useMemo(() => curveColours(shown), [shown]);
  const servedColours = useMemo(() => curveColours(figure), [figure]);
  const picked = useMemo(() => new Set(value?.marks ?? []), [value]);
  const right = useMemo(() => new Set(reveal?.correct.marks ?? []), [reveal]);

  const set = (a: GraphAnswer) => interactive && onChange?.(a);
  const toggleRegion = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set({ marks: figure.regions.filter((r) => next.has(r.id)).map((r) => r.id) });
  };
  const choose = (id: string) => {
    if (mode === "regions") toggleRegion(id);
    else if (mode === "point" || mode === "curve") set({ marks: [id] });
    else if (mode === "shift") set({ ...(value?.direction ? { direction: value.direction } : {}), curve: id });
  };

  const how = mode ? HOW[mode] : "";
  const label = [summarise(shown, { coords: false }), interactive ? `${how} The buttons under the drawing do the same.` : ""].filter(Boolean).join(" ");

  return (
    <div className="figure" data-testid="figure" data-figure-mode={mode ?? "static"} data-revealed={revealed ? "1" : "0"}>
      {interactive && <p className="field-hint figure-how">{how}</p>}
      <FigureCanvas
        figure={shown}
        mode={mode}
        colours={colours}
        value={value}
        picked={picked}
        reveal={reveal}
        right={right}
        label={label}
        onPick={interactive ? choose : undefined}
        onPlace={interactive && mode === "place" ? (x, y) => set({ x, y }) : undefined}
      />
      {/* Curves the buttons do not already name (after a shift, the figure has one more). */}
      {((mode !== "curve" && mode !== "shift") || (revealed && mode === "shift")) && (
        <div className="sim-legend scene-legend figure-legend">
          {shown.curves.map((c) => (
            <span key={c.id} data-curve={c.id}>
              <i className={`swatch scene-swatch${c.style === "dashed" ? " is-dashed" : ""}`} style={{ borderTopColor: seriesVar(colours.get(c.id) ?? 0) }} /> {c.label}
            </span>
          ))}
        </div>
      )}
      {(mode === "regions" || mode === "point" || mode === "curve" || mode === "shift") && (
        <MarkChips
          mode={mode}
          figure={figure}
          colours={servedColours}
          picked={mode === "shift" ? new Set(value?.curve ? [value.curve] : []) : picked}
          right={mode === "shift" ? new Set(reveal?.correct.curve ? [reveal.correct.curve] : []) : right}
          revealed={revealed}
          disabled={!interactive}
          onChoose={choose}
        />
      )}
      {mode === "shift" && graph?.directions && (
        <div className="fig-chips" role="group" aria-label="Which way it moves" data-testid="figure-directions">
          {graph.directions.map((d) => {
            const on = value?.direction === d;
            const isRight = revealed && reveal?.correct.direction === d;
            return (
              <button
                key={d}
                type="button"
                className={`fig-chip${on ? " is-on" : ""}${isRight ? " is-right" : revealed && on ? " is-wrong" : ""}`}
                aria-pressed={on}
                data-direction={d}
                disabled={!interactive}
                onClick={(e) => {
                  set({ ...(value?.curve ? { curve: value.curve } : {}), direction: d });
                  releaseAfterTap(e);
                }}
              >
                {DIRECTION_WORD[d]}
                {revealed && <ChipNote on={on} right={!!isRight} />}
              </button>
            );
          })}
        </div>
      )}
      {mode === "shift" && revealed && reveal && <ShiftNote figure={figure} reveal={reveal} value={value} />}
      {mode === "place" && <PlaceInputs figure={figure} value={value} reveal={reveal} disabled={!interactive} onChange={(x, y) => set({ ...(x !== null ? { x } : {}), ...(y !== null ? { y } : {}) })} />}
    </div>
  );
}

/**
 * After a tap or a click (not a key press), hand focus back to the page, so that Enter then
 * hands the answer in rather than pressing the button again (as ChoiceList does).
 */
const releaseAfterTap = (e: React.MouseEvent<HTMLButtonElement>) => {
  if (e.detail > 0) e.currentTarget.blur();
};

/** "right answer", "your answer", or both, on a button after the reveal. */
function ChipNote({ on, right }: { on: boolean; right: boolean }) {
  if (!on && !right) return null;
  return <span className="fig-chip-note">{right ? (on ? "your answer, right" : "right answer") : "your answer"}</span>;
}

function MarkChips({
  mode,
  figure,
  colours,
  picked,
  right,
  revealed,
  disabled,
  onChoose,
}: {
  mode: "regions" | "point" | "curve" | "shift";
  figure: Figure;
  colours: Map<string, number>;
  picked: Set<string>;
  right: Set<string>;
  revealed: boolean;
  disabled: boolean;
  onChoose: (id: string) => void;
}) {
  const marks = mode === "regions" ? figure.regions : mode === "point" ? figure.points : figure.curves;
  const group = mode === "regions" ? "Shaded areas" : mode === "point" ? "Marked points" : "Curves";
  return (
    <div className="fig-chips" role="group" aria-label={group} data-testid="figure-chips">
      {marks.map((mk) => {
        const on = picked.has(mk.id);
        const isRight = revealed && right.has(mk.id);
        const curve = mode === "curve" || mode === "shift" ? figure.curves.find((c) => c.id === mk.id) : null;
        return (
          <button
            key={mk.id}
            type="button"
            className={`fig-chip${on ? " is-on" : ""}${isRight ? " is-right" : revealed && on ? " is-wrong" : ""}`}
            aria-pressed={on}
            data-mark={mk.id}
            disabled={disabled}
            onClick={(e) => {
              onChoose(mk.id);
              releaseAfterTap(e);
            }}
          >
            {curve ? (
              <i className={`swatch scene-swatch${curve.style === "dashed" ? " is-dashed" : ""}`} style={{ borderTopColor: seriesVar(colours.get(curve.id) ?? 0) }} aria-hidden="true" />
            ) : mode === "regions" ? (
              <i className="scene-patch" aria-hidden="true" />
            ) : (
              <i className="scene-dot" aria-hidden="true" />
            )}
            {mk.label}
            {revealed && <ChipNote on={on} right={isRight} />}
          </button>
        );
      })}
    </div>
  );
}

function ShiftNote({ figure, reveal, value }: { figure: Figure; reveal: GraphReveal; value: GraphAnswer | null }) {
  const name = (id: string | undefined) => figure.curves.find((c) => c.id === id)?.label ?? "a curve";
  const c = reveal.correct;
  return (
    <p className="figure-note" data-testid="figure-note">
      {name(c.curve)} moves {c.direction ? DIRECTION_SHORT[c.direction] : ""}
      {value?.curve ? `. You said: ${name(value.curve)}, ${value.direction ? DIRECTION_SHORT[value.direction] : "no direction"}.` : "."}
    </p>
  );
}

/** The keyboard's way to place a point: two number boxes, kept in step with taps on the plot. */
function PlaceInputs({
  figure,
  value,
  reveal,
  disabled,
  onChange,
}: {
  figure: Figure;
  value: GraphAnswer | null;
  reveal: GraphReveal | null;
  disabled: boolean;
  onChange: (x: number | null, y: number | null) => void;
}) {
  const vx = value?.x ?? null;
  const vy = value?.y ?? null;
  const read = (t: string) => (t.trim() !== "" && Number.isFinite(Number(t)) ? Number(t) : null);
  // What is typed is kept while it still reads as the point's coordinate ("4." while typing
  // 4.5); a tap on the plot moves the point, and the boxes then show where it is.
  const [draft, setDraft] = useState<{ x?: string; y?: string }>({});
  const shownText = (typed: string | undefined, v: number | null) => (typed !== undefined && read(typed) === v ? typed : v === null ? (typed ?? "") : String(v));
  const tx = shownText(draft.x, vx);
  const ty = shownText(draft.y, vy);
  const target = reveal?.correct;
  return (
    <div className="figure-place" data-testid="figure-place">
      <div className="figure-coords">
        <label className="figure-coord">
          <span>{figure.x.label}</span>
          <input
            className="input"
            type="number"
            inputMode="decimal"
            step="any"
            value={tx}
            disabled={disabled}
            data-testid="place-x"
            onChange={(e) => {
              setDraft({ x: e.target.value, y: ty });
              onChange(read(e.target.value), read(ty));
            }}
          />
        </label>
        <label className="figure-coord">
          <span>{figure.y.label}</span>
          <input
            className="input"
            type="number"
            inputMode="decimal"
            step="any"
            value={ty}
            disabled={disabled}
            data-testid="place-y"
            onChange={(e) => {
              setDraft({ x: tx, y: e.target.value });
              onChange(read(tx), read(e.target.value));
            }}
          />
        </label>
      </div>
      <p className="figure-note" data-testid="figure-readout">
        {vx !== null && vy !== null ? `Your point: ${figure.x.label} ${fmtNum(vx, 5)}, ${figure.y.label} ${fmtNum(vy, 5)}.` : reveal ? "" : "No point placed yet."}
        {target && Number.isFinite(target.x) && Number.isFinite(target.y) ? `${vx !== null && vy !== null ? " " : ""}Where it belongs: ${figure.x.label} ${fmtNum(target.x, 5)}, ${figure.y.label} ${fmtNum(target.y, 5)}.` : ""}
      </p>
    </div>
  );
}

// ---------- the canvas ----------

interface CanvasProps {
  figure: Figure;
  mode: GraphSpec["mode"] | null;
  colours: Map<string, number>;
  value: GraphAnswer | null;
  picked: Set<string>;
  reveal: GraphReveal | null;
  right: Set<string>;
  label: string;
  onPick?: (id: string) => void;
  onPlace?: (x: number, y: number) => void;
}

function FigureCanvas(props: CanvasProps) {
  const { figure, mode, colours, value, picked, reveal, right, label, onPick, onPlace } = props;
  const plot = useRef<Plot | null>(null);
  const ref = useCanvas(
    (ctx, w, h, theme) => {
      plot.current = drawFigure(ctx, w, h, theme, props);
      ctx.canvas.dataset.plot = plotAttr(plot.current, figure);
    },
    [figure, mode, colours, value, picked, reveal, right],
  );

  // A tap on the canvas: the mark under it, by mode. Regions overlap rarely; when they do, the
  // smallest one under the finger is meant.
  const hit = (px: number, py: number): string | null => {
    const P = plot.current;
    if (!P) return null;
    if (mode === "regions") {
      const under = figure.regions.filter((r) => insidePolygon(px, py, P, r.polygon)).sort((a, b) => polygonArea(a.polygon) - polygonArea(b.polygon));
      return under[0]?.id ?? null;
    }
    if (mode === "point") {
      let best: { id: string; d: number } | null = null;
      for (const p of figure.points) {
        const d = Math.hypot(P.X(p.x) - px, P.Y(p.y) - py);
        if (d <= POINT_REACH && (!best || d < best.d)) best = { id: p.id, d };
      }
      return best?.id ?? null;
    }
    if (mode === "curve" || mode === "shift") {
      let best: { id: string; d: number } | null = null;
      for (const c of figure.curves) {
        const d = distanceToPath(px, py, P, c.points);
        if (d <= CURVE_REACH && (!best || d < best.d)) best = { id: c.id, d };
      }
      return best?.id ?? null;
    }
    return null;
  };

  const dragging = useRef(false);
  const placeAt = (el: HTMLCanvasElement, e: { clientX: number; clientY: number }) => {
    const P = plot.current;
    if (!P || !onPlace) return;
    const at = pointerOn(el, e);
    // A tap a little outside the frame still lands on its edge.
    if (at.x < P.m.l - 12 || at.x > P.m.l + P.pw + 12 || at.y < P.m.t - 12 || at.y > P.m.t + P.ph + 12) return;
    onPlace(snapToAxis(P.fromX(at.x), figure.x), snapToAxis(P.fromY(at.y), figure.y));
  };

  const cls = `chart chart-scene chart-figure${onPick ? " is-pickable" : ""}${onPlace ? " is-placeable" : ""}`;
  return (
    <canvas
      ref={ref}
      className={cls}
      role="img"
      aria-label={label}
      data-testid="figure-canvas"
      onClick={
        onPick
          ? (e) => {
              const at = pointerOn(e.currentTarget, e);
              const id = hit(at.x, at.y);
              if (id) onPick(id);
            }
          : undefined
      }
      onPointerDown={
        onPlace
          ? (e) => {
              dragging.current = true;
              e.currentTarget.setPointerCapture?.(e.pointerId);
              placeAt(e.currentTarget, e);
            }
          : undefined
      }
      onPointerMove={onPlace ? (e) => dragging.current && placeAt(e.currentTarget, e) : undefined}
      onPointerUp={onPlace ? () => (dragging.current = false) : undefined}
      onPointerCancel={onPlace ? () => (dragging.current = false) : undefined}
    />
  );
}

function drawFigure(ctx: CanvasRenderingContext2D, w: number, h: number, theme: Theme, a: CanvasProps): Plot {
  const { figure: d, mode, picked, right, reveal } = a;
  const revealed = !!reveal;
  const P = drawAxes(ctx, w, h, theme, d);
  const { X, Y, m, ph } = P;
  const chosen = theme.accent; // the learner's selection
  const good = theme.exact; // the key
  const bad = theme.prediction; // a wrong pick
  // In shift mode the "mark" is the curve.
  const sel = mode === "shift" ? new Set(a.value?.curve ? [a.value.curve] : []) : picked;
  const key = mode === "shift" ? new Set(reveal?.correct.curve ? [reveal.correct.curve] : []) : right;
  const state = (id: string): "right" | "wrong" | "on" | null => {
    if (revealed) return key.has(id) ? "right" : sel.has(id) ? "wrong" : null;
    return sel.has(id) ? "on" : null;
  };

  clipToPlot(ctx, P);
  drawRegions(ctx, P, d.regions, (r) => {
    const s = mode === "regions" ? state(r.id) : null;
    if (s === "on") return { alpha: 1, fill: chosen, fillAlpha: 0.55, stroke: chosen, strokeAlpha: 1, lineWidth: 2.5 };
    if (s === "right") return { alpha: 1, fill: good, fillAlpha: 0.38, stroke: good, strokeAlpha: 1, lineWidth: 3 };
    if (s === "wrong") return { alpha: 1, fill: bad, fillAlpha: 0.14, stroke: bad, strokeAlpha: 1, lineWidth: 2.5, dash: [6, 4], hatch: bad };
    return { alpha: 1, fill: theme.band, stroke: theme.accent, strokeAlpha: 0.55, lineWidth: 1 };
  });
  // Halos under the curves that are chosen, right, or a wrong pick.
  if (mode === "curve" || mode === "shift") {
    for (const c of d.curves) {
      const s = state(c.id);
      if (s === "on") drawHalo(ctx, P, c.points, chosen, 11, 0.3);
      else if (s === "right") drawHalo(ctx, P, c.points, good, 11, 0.35);
      else if (s === "wrong") drawHalo(ctx, P, c.points, bad, 9, 0.35, [8, 6]);
    }
  }
  const thick = (id: string) => ((mode === "curve" || mode === "shift") && state(id) !== null ? 3.5 : 2);
  drawCurves(ctx, P, d.curves, (id) => colourIn(theme, a.colours, id), thick);

  // place: the learner's point, with guides to both axes.
  const placed = mode === "place" && Number.isFinite(a.value?.x) && Number.isFinite(a.value?.y) ? { x: a.value?.x as number, y: a.value?.y as number } : null;
  if (placed) {
    ctx.strokeStyle = revealed ? bad : chosen;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(m.l, Math.round(Y(placed.y)) + 0.5);
    ctx.lineTo(X(placed.x), Math.round(Y(placed.y)) + 0.5);
    ctx.moveTo(Math.round(X(placed.x)) + 0.5, m.t + ph);
    ctx.lineTo(Math.round(X(placed.x)) + 0.5, Y(placed.y));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();

  // ---- marked points and their labels
  const lab = makeLabeller(P, d);
  d.points.forEach((p, i) => {
    const cx = X(p.x);
    const cy = Y(p.y);
    const s = mode === "point" ? state(p.id) : null;
    ctx.font = s ? `600 ${FONT}` : FONT;
    const spot = lab.point(cx, cy, ctx.measureText(p.label).width, i);
    if (spot.leader) drawLeader(ctx, theme, cx, cy, spot.box);
    drawLabel(ctx, theme, spot.box, p.label);
    if (s === "on") drawRing(ctx, cx, cy, 11, chosen, 3);
    else if (s === "right") drawRing(ctx, cx, cy, 11, good, 3);
    else if (s === "wrong") drawRing(ctx, cx, cy, 11, bad, 2.5, [4, 3]);
    drawDot(ctx, theme, cx, cy, s ? 5.5 : 4.5, s === "on" ? chosen : s === "right" ? good : s === "wrong" ? bad : theme.text);
  });
  ctx.font = FONT;

  // ---- region labels (letters), at the middle of each region
  for (const r of d.regions) {
    const mid = regionMiddle(P, r.polygon);
    const s = mode === "regions" ? state(r.id) : null;
    ctx.font = s ? `600 ${FONT}` : FONT;
    const box = lab.region(mid.x, mid.y, ctx.measureText(r.label).width);
    drawLabel(ctx, theme, box, r.label, 1, 3);
  }
  ctx.font = FONT;

  // ---- place: the learner's point; after the reveal, where it belongs
  if (placed) drawDot(ctx, theme, X(placed.x), Y(placed.y), 6, revealed ? bad : chosen);
  const target = mode === "place" && reveal && Number.isFinite(reveal.correct.x) && Number.isFinite(reveal.correct.y) ? { x: reveal.correct.x as number, y: reveal.correct.y as number } : null;
  if (target) {
    drawRing(ctx, X(target.x), Y(target.y), 11, good, 3);
    drawDot(ctx, theme, X(target.x), Y(target.y), 4.5, good);
  }

  drawFrame(ctx, P, theme);
  return P;
}

/**
 * The answer field of a graph item: its figure, answered on. The same component in every place
 * an item is answered (a session, a chapter's practice, the queues, an unseen test, the
 * placement quiz) and, with `reveal`, where the key is shown.
 */
export function GraphField({
  item,
  value,
  onChange,
  disabled,
  reveal = null,
}: {
  item: { figure?: Figure | null; graph?: GraphSpec | null };
  value: GraphAnswer | null;
  onChange?: (a: GraphAnswer) => void;
  disabled?: boolean;
  reveal?: GraphReveal | null;
}) {
  if (!item.figure || !item.graph) {
    return (
      <div className="note note-bad" data-testid="figure-missing">
        <span>This question is answered on a drawing that did not arrive. Report it, or skip it.</span>
      </div>
    );
  }
  return (
    <div className="graph-field">
      <FigureView figure={item.figure} graph={item.graph} value={value} onChange={onChange} disabled={disabled} reveal={reveal} />
    </div>
  );
}
