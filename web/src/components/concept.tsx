// The Predict → See what happens → Explain → Learn flow for one concept, shared by the per-chapter study
// page (which adds its own practice problems) and the daily session's concept block (whose
// practice arrives in a later block).
import { useEffect, useMemo, useRef, useState } from "react";
import { api, Confidence, Instruction, Param, PredictResult, Scaffold, ScenarioView } from "../api";
import { errText, fmtClock, fmtNum } from "../lib/format";
import { useAsync, useKey, useNow } from "../lib/hooks";
import { defaultsOf, fillParams, fmtParam, sameParams } from "../lib/params";
import { pickSweepParam, simDrawable, simKindOf } from "../lib/sim";
import { AnswerInput, Citations, ConfidenceTap, ErrorNote, ItemPrompt, Spinner } from "./controls";
import { CurveView } from "./CurveView";
import { Hint } from "./help";
import { Markdown } from "./Markdown";
import { SceneView } from "./SceneView";
import { SimView } from "./SimView";
import { ApiError } from "../api";
import { useOfflineMode } from "../lib/mode";
import "../styles/learn.css";

// "collide" is the step the learner sees as "See what happens" (short: "Result").
export type ConceptPhase = "predict" | "collide" | "explain" | "learn";

export interface Step<K extends string> {
  key: K;
  label: string;
  /** A longer name for wide screens. */
  long?: string;
}

export const CONCEPT_STEPS: Step<ConceptPhase>[] = [
  { key: "predict", label: "Predict" },
  { key: "collide", label: "Result", long: "See what happens" },
  { key: "explain", label: "Explain" },
  { key: "learn", label: "Learn" },
];

/** The row of step labels above a concept; `current` may be a step the caller added (e.g. "practise"). */
export function StepsBar<K extends string>({ steps, current }: { steps: Step<K>[]; current: K }) {
  const at = steps.findIndex((s) => s.key === current);
  return (
    <ol className="steps" aria-label="Progress through this concept">
      {steps.map((s, i) => (
        <li key={s.key} className={i < at ? "is-done" : i === at ? "is-current" : ""} aria-current={i === at ? "step" : undefined}>
          {s.long ? (
            <>
              <span className="step-long">{s.long}</span>
              <span className="step-short">{s.label}</span>
            </>
          ) : (
            s.label
          )}
        </li>
      ))}
    </ol>
  );
}

interface CoreProps {
  scenario: ScenarioView;
  sessionId: number;
  bookId: number | null;
  /** Label of the button that leaves the Learn step. */
  continueLabel: string;
  /** The caller is saving after "continue" was pressed. */
  busy?: boolean;
  error?: string | null;
  onPhase?: (phase: ConceptPhase) => void;
  onContinue: () => void;
}

/** One scenario, from the committed prediction to the end of the instruction. */
export function ConceptCore({ scenario: sc, sessionId, bookId, continueLabel, busy, error, onPhase, onContinue }: CoreProps) {
  const [phase, setPhaseState] = useState<ConceptPhase>("predict");
  const [values, setValues] = useState<Record<string, number>>(() => defaultsOf(sc.params));
  const [result, setResult] = useState<PredictResult | null>(null);
  const [simDone, setSimDone] = useState(false);
  const [attemptText, setAttemptText] = useState("");
  const setPhase = (p: ConceptPhase) => {
    setPhaseState(p);
    onPhase?.(p);
  };
  const prompt = { title: sc.title, setup_md: fillParams(sc.setup_md, values), question_md: fillParams(sc.question_md, values) };
  const drawable = simDrawable(sc.sim);
  const kind = simKindOf(sc.sim);

  return (
    <div className="card">
      <ItemPrompt item={prompt} />
      {sc.params.length > 0 && phase !== "learn" && <ParamSliders params={sc.params} values={values} disabled />}

      {/* A scene is part of the question: it is on show before the prediction, with the answer
          held back, and the same drawing then reveals it. */}
      {kind === "scene" && (phase === "predict" || phase === "collide") && (
        <SceneView sim={sc.sim} params={sc.params} values={values} mode={phase === "predict" ? "predict" : "reveal"} prediction={result?.value ?? null} exact={result?.exact ?? null} onDone={() => setSimDone(true)} />
      )}

      {phase === "predict" && (
        <PredictForm
          scenario={sc}
          sessionId={sessionId}
          values={values}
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
          {(simDone || !drawable) && (
            <CollideResult
              result={result}
              onContinue={() => setPhase(result.verdict === "hit" ? "learn" : "explain")}
            />
          )}
        </>
      )}

      {phase === "explain" && result && (
        <ExplainForm
          result={result}
          onDone={(text) => {
            setAttemptText(text);
            setPhase("learn");
          }}
        />
      )}

      {phase === "learn" && result && (
        <LearnPanel
          scenario={sc}
          sessionId={sessionId}
          result={result}
          attemptText={attemptText}
          bookId={bookId}
          values={values}
          setValues={setValues}
          continueLabel={continueLabel}
          busy={busy}
          error={error}
          onContinue={onContinue}
        />
      )}
    </div>
  );
}

/** The value of the parameter a model scenario sweeps, or null if it has no parameters. */
function sweptValue(sc: ScenarioView, values: Record<string, number>): number | null {
  const p = pickSweepParam(sc.sim, sc.params);
  return p ? (values[p.name] ?? null) : null;
}

/** A running clock of active time, with a "?" that says what it counts. */
export function ElapsedClock({ read, explain }: { read: () => number; explain?: string }) {
  useNow(true);
  return (
    <span className="elapsed">
      <span className="countdown small" aria-label="Active time">
        {fmtClock(read())}
      </span>
      <Hint text={explain ?? "Time spent on this concept. It pauses while the tab is hidden."} label="What does this clock count?" />
    </span>
  );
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
  onCommitted,
}: {
  scenario: ScenarioView;
  sessionId: number;
  values: Record<string, number>;
  onCommitted: (r: PredictResult) => void;
}) {
  const [text, setText] = useState("");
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
      <div className="block-label">Your prediction, before you are told anything</div>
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
        autoFocus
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

function CollideResult({ result, onContinue }: { result: PredictResult; onContinue: () => void }) {
  useKey((e) => e.key === "Enter" && onContinue(), [onContinue]);
  return (
    <>
      <div className={`verdict verdict-${result.verdict}`} data-testid="verdict">
        <div className="verdict-word">{VERDICT_WORD[result.verdict]}</div>
        <div className="verdict-nums">
          You predicted <b>{fmtNum(result.value, 5)}</b>. The exact value is <b>{fmtNum(result.exact, 5)}</b>.
        </div>
        <div className="muted small">Off by {fmtNum(result.abs_error, 3)}.</div>
      </div>
      <div className="actions">
        <button className="btn btn-primary btn-large" onClick={onContinue} autoFocus>
          {result.verdict === "hit" ? "See why it works" : "Explain the gap"}
        </button>
      </div>
    </>
  );
}

// ---------- 3. Explain ----------

const EXPLAIN_SECONDS = 180;
const EXPLAIN_MIN_WAIT = 20;

function ExplainForm({ result, onDone }: { result: PredictResult; onDone: (text: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedAt = useRef(performance.now());
  useNow(true);
  const elapsed = (performance.now() - startedAt.current) / 1000;
  const left = Math.max(0, EXPLAIN_SECONDS - elapsed);
  const canContinue = text.trim().length > 0 || elapsed >= EXPLAIN_MIN_WAIT;

  const submit = async () => {
    if (!canContinue || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.explain(result.attempt_id, { text: text.trim(), seconds: Math.round(elapsed) });
      onDone(text.trim());
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <div className="commit">
      <div className="row row-between">
        <div className="block-label" style={{ margin: 0 }}>
          What could explain it?
        </div>
        <span className="countdown" aria-label="Time remaining">
          {left > 0 ? fmtClock(left) : "Time is up. Finish when ready."}
        </span>
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        You predicted {fmtNum(result.value, 5)} and the answer is {fmtNum(result.exact, 5)}. What would have to be true for that to be the answer? A rough or wrong idea is fine: the
        explanation that follows starts from it.
      </p>
      {result.confident_miss && (
        <div className="note note-info">
          <span>You were certain and it came out differently. Errors made with high confidence are the ones best corrected by what comes next.</span>
        </div>
      )}
      <textarea
        className="input"
        rows={6}
        autoFocus
        value={text}
        placeholder="Maybe it works like this…"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
        }}
      />
      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={!canContinue || busy} onClick={() => void submit()}>
          Continue to the explanation
        </button>
        <span className="muted small">
          {canContinue ? (
            <>
              <kbd>Ctrl</kbd> + <kbd>Enter</kbd>
            </>
          ) : (
            `Write something, or wait ${Math.ceil(EXPLAIN_MIN_WAIT - elapsed)}s to move on without it.`
          )}
        </span>
      </div>
    </div>
  );
}

// ---------- 4. Learn ----------

const EXACT_NEEDS_SERVER = "The exact check for this setting needs the server, which cannot be reached. The number shown is the simulation's own.";

function LearnPanel({
  scenario,
  sessionId,
  result,
  attemptText,
  bookId,
  values,
  setValues,
  continueLabel,
  busy,
  error,
  onContinue,
}: {
  scenario: ScenarioView;
  sessionId: number;
  result: PredictResult;
  attemptText: string;
  bookId: number | null;
  values: Record<string, number>;
  setValues: (v: Record<string, number>) => void;
  continueLabel: string;
  busy?: boolean;
  error?: string | null;
  onContinue: () => void;
}) {
  const inst = useAsync<Instruction>(() => api.instruction(scenario.item_id, sessionId), [scenario.item_id, sessionId]);
  const [bridge, setBridge] = useState<string | null>(null);
  const bridged = useRef(false);

  // The live bridge ties the instruction to this learner's attempt. It is optional: if the
  // model is unavailable the pre-verified explanation stands on its own.
  useEffect(() => {
    if (bridged.current) return;
    bridged.current = true;
    api.bridge(scenario.item_id, { attempt_id: result.attempt_id }).then(
      (b) => b?.bridge_md && setBridge(b.bridge_md),
      () => undefined,
    );
  }, [scenario.item_id, result.attempt_id]);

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
      {attemptText && (
        <div className="block" style={{ marginTop: 0 }}>
          <div className="block-label">Your attempt</div>
          <div className="your-attempt">{attemptText}</div>
        </div>
      )}

      {inst.loading && !inst.data ? (
        <Spinner label="Loading the explanation…" />
      ) : inst.error || !inst.data ? (
        <ErrorNote error={inst.error} onRetry={inst.reload} />
      ) : (
        <>
          {bridge && (
            <div className="block">
              <div className="block-label">About your attempt</div>
              <div className="callout callout-bridge" data-testid="bridge">
                <Markdown>{bridge}</Markdown>
              </div>
            </div>
          )}
          {inst.data.misconception_md && (
            <div className="block">
              <div className="block-label">A common mistake</div>
              <div className="callout callout-misconception">
                <Markdown>{inst.data.misconception_md}</Markdown>
              </div>
            </div>
          )}
          <div className="block">
            <div className="block-label">Explanation</div>
            <Markdown>{inst.data.explanation_md}</Markdown>
          </div>
          {inst.data.worked_example_md && <WorkedExample md={inst.data.worked_example_md} scaffold={inst.data.scaffold ?? "full"} />}
          <Citations citations={inst.data.citations} bookId={bookId} />
        </>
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

      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={!inst.data || busy} onClick={onContinue}>
          {continueLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * The worked example fades as the learner's recent solve rate rises (expertise reversal):
 * shown in full, collapsed behind "try it first", or offered only on request.
 */
function WorkedExample({ md, scaffold }: { md: string; scaffold: Scaffold }) {
  const [open, setOpen] = useState(scaffold === "full");
  return (
    <div className="block" data-scaffold={scaffold}>
      <div className="block-label">Worked example{scaffold === "none" ? " (optional)" : ""}</div>
      {open ? (
        <div className="callout">
          <Markdown>{md}</Markdown>
        </div>
      ) : (
        <div className="callout scaffold-closed">
          <span>
            {scaffold === "faded" ? "You have been solving these, so try it yourself first." : "You have been getting these right, so you probably do not need one."}
          </span>
          <button type="button" className="btn btn-small" onClick={() => setOpen(true)}>
            Show the worked example
          </button>
        </div>
      )}
    </div>
  );
}

/** Are all sliders except the swept one still where they were when the prediction was made? */
function othersAtDefault(params: Param[], swept: string | null, values: Record<string, number>, defaults: Record<string, number>): boolean {
  return params.every((p) => p.name === swept || Math.abs((values[p.name] ?? p.default) - defaults[p.name]) < 1e-12);
}

