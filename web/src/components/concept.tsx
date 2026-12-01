// One concept's verified simulation on the Reader's "Try it" card: predict, see what happens,
// then explore it. The learner has just read the book's passage, so it is not shown again, and
// nothing model-written follows the prediction: the result, and a note only when the
// prediction is the tempting answer the author foresaw.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, Confidence, Param, PredictResult, ScenarioView } from "../api";
import { errText, fmtNum } from "../lib/format";
import { useKey } from "../lib/hooks";
import { defaultsOf, fillParams, fmtParam, sameParams } from "../lib/params";
import { pickSweepParam, simDrawable, simKindOf } from "../lib/sim";
import { AnswerInput, ConfidenceTap, ItemPrompt } from "./controls";
import { CurveView } from "./CurveView";
import { Markdown } from "./Markdown";
import { SceneView } from "./SceneView";
import { SimView } from "./SimView";
import { ApiError } from "../api";
import { useOfflineMode } from "../lib/mode";
import "../styles/learn.css";

// "collide" is the step the learner sees as "See what happens".
type Phase = "predict" | "collide" | "learn";

interface CoreProps {
  scenario: ScenarioView;
  /** The daily session's; omitted outside a sitting. */
  sessionId?: number;
  /** Label of the button that leaves the last step. */
  continueLabel: string;
  onContinue: () => void;
}

/** One scenario, from the committed prediction to the exploration. */
export function ConceptCore({ scenario: sc, sessionId, continueLabel, onContinue }: CoreProps) {
  const [phase, setPhase] = useState<Phase>("predict");
  const [values, setValues] = useState<Record<string, number>>(() => defaultsOf(sc.params));
  const [result, setResult] = useState<PredictResult | null>(null);
  const [simDone, setSimDone] = useState(false);
  // The prediction as typed, or as marked on a scene's drawing (which writes it into the box).
  const [predText, setPredText] = useState("");
  const prompt = { title: sc.title, setup_md: fillParams(sc.setup_md, values), question_md: fillParams(sc.question_md, values) };
  const drawable = simDrawable(sc.sim);
  const kind = simKindOf(sc.sim);

  return (
    <div className="concept-core">
      <ItemPrompt item={prompt} />
      {sc.params.length > 0 && phase !== "learn" && <ParamSliders params={sc.params} values={values} disabled />}

      {/* A scene is part of the question: it is on show before the prediction, with the answer
          held back, and the same drawing then reveals it. */}
      {kind === "scene" && (phase === "predict" || phase === "collide") && (
        <SceneView
          sim={sc.sim}
          params={sc.params}
          values={values}
          mode={phase === "predict" ? "predict" : "reveal"}
          prediction={result?.value ?? null}
          exact={result?.exact ?? null}
          onDone={() => setSimDone(true)}
          onMark={(v) => setPredText(fmtNum(v, 6))}
          marked={markedValue(predText)}
        />
      )}

      {phase === "predict" && (
        <PredictForm
          scenario={sc}
          sessionId={sessionId}
          values={values}
          text={predText}
          setText={setPredText}
          autoFocus={false}
          onCommitted={(r) => {
            setResult(r);
            setPhase("collide");
          }}
        />
      )}

      {phase === "collide" && result && (
        <>
          {!drawable ? (
            <div className="note" data-testid="sim-unsupported">
              <span>This scenario comes with a drawing that this version of the app cannot show yet. Your prediction is checked against the exact value all the same.</span>
            </div>
          ) : kind === "scene" ? null : kind === "model" ? (
            <CurveView
              sim={sc.sim}
              params={sc.params}
              values={values}
              runKey="collide"
              prediction={result.value}
              predictionAt={sweptValue(sc, values)}
              exact={result.exact}
              animate
              onDone={() => setSimDone(true)}
            />
          ) : (
            <SimView sim={sc.sim} params={values} runKey="collide" prediction={result.value} exact={result.exact} onDone={() => setSimDone(true)} />
          )}
          {(simDone || !drawable) && <CollideResult result={result} label="Explore it" onContinue={() => setPhase("learn")} />}
        </>
      )}

      {phase === "learn" && result && (
        <LearnPanel
          scenario={sc}
          sessionId={sessionId}
          result={result}
          values={values}
          setValues={setValues}
          continueLabel={continueLabel}
          onContinue={onContinue}
        />
      )}
    </div>
  );
}

/** A typed prediction as a plain number, for the guide on a scene's drawing; null when it is not one. */
function markedValue(text: string): number | null {
  const t = text.trim();
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  return Number(t);
}

/** The value of the parameter a model scenario sweeps, or null if it has no parameters. */
function sweptValue(sc: ScenarioView, values: Record<string, number>): number | null {
  const p = pickSweepParam(sc.sim, sc.params);
  return p ? (values[p.name] ?? null) : null;
}

export function ParamSliders({
  params,
  values,
  disabled,
  onChange,
}: {
  params: Param[];
  values: Record<string, number>;
  disabled?: boolean;
  onChange?: (name: string, v: number) => void;
}) {
  return (
    <div className="params">
      {params.map((p) => {
        const v = values[p.name] ?? p.default;
        return (
          <div className="param" key={p.name}>
            <label htmlFor={`param-${p.name}`}>
              <span>{p.label}</span>
              <output>{fmtParam(v)}</output>
            </label>
            <input
              id={`param-${p.name}`}
              type="range"
              min={p.min}
              max={p.max}
              step={p.step}
              value={v}
              disabled={disabled}
              onChange={(e) => {
                const raw = Number(e.target.value);
                onChange?.(p.name, p.integer ? Math.round(raw) : raw);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

// ---------- 1. Predict ----------

function PredictForm({
  scenario,
  sessionId,
  values,
  text,
  setText,
  autoFocus = true,
  onCommitted,
}: {
  scenario: ScenarioView;
  sessionId?: number;
  values: Record<string, number>;
  /** Held by the caller: a scene's drawing can fill it too. */
  text: string;
  setText: (t: string) => void;
  /** Not inside the Reader: there the card sits below the text the learner is reading. */
  autoFocus?: boolean;
  onCommitted: (r: PredictResult) => void;
}) {
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(false);
  const shownAt = useRef(performance.now());

  const commit = async () => {
    if (busy) return;
    if (!text.trim()) {
      setError("Enter a prediction first. A guess is fine.");
      return;
    }
    if (confidence === null) {
      // Leave the field so 1/2/3 pick a confidence instead of typing digits.
      (document.activeElement as HTMLElement | null)?.blur();
      setNudge(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.predict(scenario.item_id, {
        session_id: sessionId,
        text: text.trim(),
        confidence,
        params: values,
        latency_ms: Math.round(performance.now() - shownAt.current),
      });
      onCommitted(r);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  useKey((e) => e.key === "Enter" && void commit(), [text, confidence, busy, values]);

  return (
    <div className="commit">
      <div className="block-label">Your prediction</div>
      <AnswerInput
        spec={scenario.answer}
        value={text}
        onChange={(v) => {
          setText(v);
          setError(null);
        }}
        onEnter={() => void commit()}
        error={error}
        disabled={busy}
        autoFocus={autoFocus}
      />
      <ConfidenceTap
        value={confidence}
        onChange={(c) => {
          setConfidence(c);
          setNudge(false);
        }}
        disabled={busy}
      />
      {nudge && <div className="field-hint">How sure are you? Press 1, 2 or 3, then Enter.</div>}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy || !text.trim() || confidence === null} onClick={() => void commit()}>
          {busy ? "Locking in…" : "Lock in and see"}
        </button>
      </div>
    </div>
  );
}

// ---------- 2. See what happens ----------

const VERDICT_WORD = { hit: "Hit", near: "Near", miss: "Miss" } as const;

function CollideResult({ result, label, onContinue }: { result: PredictResult; label: string; onContinue: () => void }) {
  useKey((e) => e.key === "Enter" && onContinue(), [onContinue]);
  return (
    <>
      <div className={`verdict verdict-${result.verdict}`} data-testid="verdict">
        <div className="verdict-word">{VERDICT_WORD[result.verdict]}</div>
        <div className="verdict-nums">
          You predicted <b>{fmtNum(result.value, 5)}</b>. The exact value is <b>{fmtNum(result.exact, 5)}</b>.
        </div>
        <div className="muted small">Off by {fmtNum(result.abs_error, 3)}.</div>
        {result.confident_miss && <div className="muted small">You were certain, and it came out differently.</div>}
      </div>
      <div className="actions">
        <button className="btn btn-primary btn-large" onClick={onContinue} autoFocus>
          {label}
        </button>
      </div>
    </>
  );
}

// ---------- 3. The book, and exploring ----------

const EXACT_NEEDS_SERVER = "The exact check for this setting needs the server, which cannot be reached. The number shown is the simulation's own.";

function LearnPanel({
  scenario,
  sessionId,
  result,
  values,
  setValues,
  continueLabel,
  onContinue,
}: {
  scenario: ScenarioView;
  sessionId?: number;
  result: PredictResult;
  values: Record<string, number>;
  setValues: (v: Record<string, number>) => void;
  continueLabel: string;
  onContinue: () => void;
}) {
  // What follows a prediction comes with it: the note on the tempting answer, only when the
  // prediction is it. Nothing model-written; the book's passage was just read.

  // --- exploration: sliders unlock here ---
  const defaults = useMemo(() => defaultsOf(scenario.params), [scenario.params]);
  const kind = simKindOf(scenario.sim);
  const isModel = kind === "model";
  const isScene = kind === "scene";
  // Offline there is no server to ask for the exact value at a new slider setting.
  const offline = useOfflineMode();
  const [exactUnavailable, setExactUnavailable] = useState(false);
  const sweepParam = isModel ? pickSweepParam(scenario.sim, scenario.params) : null;
  const [runParams, setRunParams] = useState(values);
  const [runKey, setRunKey] = useState(0);
  // A model's curve and a scene are cheap and deterministic, so they are simply there; a random
  // simulation only re-runs when asked.
  const [exploring, setExploring] = useState(isModel || isScene);
  const [exact, setExact] = useState<number | null>(result.exact);
  const debounce = useRef<number | null>(null);
  const reqSeq = useRef(0);

  const launch = (next: Record<string, number>) => {
    setRunParams(next);
    // A random simulation re-runs from scratch. A model's curve stays up: the view itself
    // moves the marker, or redraws when a slider other than the swept one changed.
    if (!isModel) setRunKey((k) => k + 1);
    setExploring(true);
    if (sameParams(next, defaults)) {
      ++reqSeq.current;
      setExact(result.exact);
      setExactUnavailable(false);
      return;
    }
    setExact(null);
    const mine = ++reqSeq.current;
    api.exact(scenario.item_id, { session_id: sessionId, params: next }).then(
      (r) => {
        if (mine !== reqSeq.current) return;
        setExact(r.exact);
        setExactUnavailable(false);
      },
      // No answer at all (status 0: offline, or the server is down): say so; the simulation's
      // own value stands in.
      (e) => mine === reqSeq.current && setExactUnavailable(offline || (e instanceof ApiError && e.status === 0)),
    );
  };

  const onSlide = (name: string, v: number) => {
    const next = { ...values, [name]: v };
    setValues(next);
    if (isModel || isScene) setExact(null); // the number for the new setting is on its way
    if (debounce.current !== null) window.clearTimeout(debounce.current);
    debounce.current = window.setTimeout(() => launch(next), 350);
  };
  useEffect(
    () => () => {
      if (debounce.current !== null) window.clearTimeout(debounce.current);
    },
    [],
  );

  return (
    <div className="commit">
      {result.misconception_md && (
        <div className="block" style={{ marginTop: 0 }} data-testid="misconception">
          <div className="block-label">About this answer</div>
          <div className="callout callout-misconception">
            <Markdown>{result.misconception_md}</Markdown>
          </div>
        </div>
      )}

      {simDrawable(scenario.sim) && (
        <div className="block">
          <div className="block-label">Explore</div>
          {scenario.params.length > 0 ? (
            <>
              <p className="muted small" style={{ marginBottom: 0 }}>
                {isScene
                  ? `Move ${scenario.params.length > 1 ? "a slider" : "the slider"} and the drawing follows. The faint lines show where it started.`
                  : isModel && sweepParam
                    ? scenario.params.length > 1
                      ? `Move “${sweepParam.label}” to travel along the curve. Changing another value redraws it.`
                      : "Move the slider to travel along the curve."
                    : "Change a value and the simulation runs again."}
              </p>
              <ParamSliders params={scenario.params} values={values} onChange={onSlide} />
            </>
          ) : (
            <p className="muted small">
              {isModel || isScene ? "This scenario has no adjustable values." : "This scenario has no adjustable values. You can run it again with fresh random trials."}
            </p>
          )}
          {isScene ? (
            <SceneView
              sim={scenario.sim}
              params={scenario.params}
              values={values}
              mode="explore"
              prediction={sameParams(values, defaults) ? result.value : null}
              exact={exact}
              exactNote={exactUnavailable ? EXACT_NEEDS_SERVER : null}
            />
          ) : isModel ? (
            <CurveView
              sim={scenario.sim}
              params={scenario.params}
              values={values}
              runKey="explore"
              // The prediction was made on the curve for the original values of the other
              // sliders; once one of those moves, it belongs to a different curve.
              prediction={othersAtDefault(scenario.params, sweepParam?.name ?? null, values, defaults) ? result.value : null}
              predictionAt={sweepParam ? defaults[sweepParam.name] : null}
              exact={exact}
            />
          ) : exploring ? (
            <SimView
              sim={scenario.sim}
              params={runParams}
              runKey={`explore-${runKey}`}
              prediction={sameParams(runParams, defaults) ? result.value : null}
              exact={exact}
              totalTrials={100_000}
            />
          ) : (
            <div className="actions" style={{ marginTop: 8 }}>
              <button className="btn btn-small" onClick={() => launch(values)}>
                Run the simulation again
              </button>
            </div>
          )}
          {exactUnavailable && !isScene && (
            <p className="muted small" data-testid="exact-unavailable">
              {EXACT_NEEDS_SERVER}
            </p>
          )}
        </div>
      )}

      <div className="actions">
        <button className="btn btn-primary btn-large" onClick={onContinue}>
          {continueLabel}
        </button>
      </div>
    </div>
  );
}

/** Are all sliders except the swept one still where they were when the prediction was made? */
function othersAtDefault(params: Param[], swept: string | null, values: Record<string, number>, defaults: Record<string, number>): boolean {
  return params.every((p) => p.name === swept || Math.abs((values[p.name] ?? p.default) - defaults[p.name]) < 1e-12);
}

