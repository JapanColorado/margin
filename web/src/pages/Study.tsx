import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AnswerResult, api, ApiError, ChapterDetail, Confidence, Instruction, ItemView, Param, PredictResult, ScenarioView } from "../api";
import { AnswerInput, ChoiceList, Citations, ConfidenceTap, ErrorNote, ItemPrompt, ReportButton, Spinner } from "../components/controls";
import { Markdown } from "../components/Markdown";
import { CurveView } from "../components/CurveView";
import { SimView } from "../components/SimView";
import { errText, fmtClock, fmtDuration, fmtNum } from "../lib/format";
import { useActiveTimer, useAsync, useKey, useNow } from "../lib/hooks";
import { defaultsOf, fillParams, fmtParam, sameParams } from "../lib/params";
import { pickSweepParam, simKindOf } from "../lib/sim";

type Phase = "predict" | "collide" | "explain" | "learn" | "practise";
const STEPS: { key: Phase; label: string }[] = [
  { key: "predict", label: "Predict" },
  { key: "collide", label: "Collide" },
  { key: "explain", label: "Explain" },
  { key: "learn", label: "Learn" },
  { key: "practise", label: "Practise" },
];

interface DoneConcept {
  nodeId: number;
  name: string;
  seconds: number;
  skipped: boolean;
}

export function StudyPage() {
  const chapterId = Number(useParams().id);
  const [search] = useSearchParams();
  const onlyNode = search.get("node") ? Number(search.get("node")) : null;

  const chapter = useAsync(() => api.chapter(chapterId), [chapterId]);
  const [session, setSession] = useState<{ session_id: number; queue: number[] } | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [finished, setFinished] = useState<DoneConcept[]>([]);
  const [ended, setEnded] = useState(false);
  const started = useRef(false);
  const sessionTimer = useActiveTimer();
  const conceptTimer = useActiveTimer();

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; one session only
    started.current = true;
    api.startSession({ kind: "study", chapter_id: chapterId, node_ids: onlyNode !== null ? [onlyNode] : undefined }).then(
      (s) => {
        setSession(s);
        sessionTimer.reset();
        conceptTimer.reset();
      },
      (e) => setStartError(errText(e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving mid-session loses the phase state; ask first.
  const inProgress = !!session && !ended && index < session.queue.length;
  useEffect(() => {
    if (!inProgress) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [inProgress]);

  const nameOf = useCallback((nodeId: number) => chapter.data?.concepts.find((c) => c.node_id === nodeId)?.name ?? "Concept", [chapter.data]);

  if (startError) return <ErrorNote error={startError} />;
  if (!session || (chapter.loading && !chapter.data)) return <Spinner label="Starting session…" />;

  const total = session.queue.length;
  const nodeId = session.queue[index];
  const allDone = index >= total;

  const advance = (d: DoneConcept) => {
    setFinished((f) => [...f, d]);
    setIndex((i) => i + 1);
    conceptTimer.reset();
    window.scrollTo({ top: 0 });
  };

  if (total === 0) {
    return (
      <div className="study" style={{ margin: "0 auto" }}>
        <div className="empty">
          Nothing left to study here: every concept with a verified scenario has been studied.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to={`/chapters/${chapterId}`}>
              Back to the chapter
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (allDone || ended) {
    return <SessionEnd chapterId={chapterId} sessionId={session.session_id} finished={finished} activeSeconds={sessionTimer.read} />;
  }

  return (
    <div className="study" style={{ margin: "0 auto" }}>
      <ConceptFlow
        key={nodeId}
        nodeId={nodeId}
        sessionId={session.session_id}
        chapter={chapter.data ?? null}
        position={index + 1}
        total={total}
        conceptName={nameOf(nodeId)}
        readSeconds={conceptTimer.read}
        onEndSession={() => setEnded(true)}
        onComplete={(seconds, skipped) => advance({ nodeId, name: nameOf(nodeId), seconds, skipped })}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

interface FlowProps {
  nodeId: number;
  sessionId: number;
  chapter: ChapterDetail | null;
  position: number;
  total: number;
  conceptName: string;
  readSeconds: () => number;
  onEndSession: () => void;
  onComplete: (seconds: number, skipped: boolean) => void;
}

function ConceptFlow({ nodeId, sessionId, chapter, position, total, conceptName, readSeconds, onEndSession, onComplete }: FlowProps) {
  const scenario = useAsync(() => api.scenario(nodeId), [nodeId]);
  const [phase, setPhase] = useState<Phase>("predict");
  const [values, setValues] = useState<Record<string, number>>({});
  const [result, setResult] = useState<PredictResult | null>(null);
  const [simDone, setSimDone] = useState(false);
  const [attemptText, setAttemptText] = useState("");
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const bookId = chapter?.book_id ?? null;
  const sc = scenario.data;

  useEffect(() => {
    if (sc) setValues(defaultsOf(sc.params));
  }, [sc]);

  const finish = async (skipped: boolean) => {
    setCompleting(true);
    setCompleteError(null);
    const seconds = Math.round(readSeconds());
    try {
      if (!skipped) await api.completeConcept(nodeId, { session_id: sessionId, seconds });
      onComplete(seconds, skipped);
    } catch (e) {
      setCompleteError(errText(e));
      setCompleting(false);
    }
  };

  if (scenario.loading && !sc) return <Spinner label="Loading scenario…" />;
  if (scenario.error || !sc) {
    const missing = scenario.error instanceof ApiError && scenario.error.status === 404;
    return (
      <div className="card">
        <h2>{missing ? "No verified scenario for this concept" : "Could not load this concept"}</h2>
        <p className="muted">{missing ? "Its generated scenario did not pass verification, so there is nothing safe to show. Skipping it." : errText(scenario.error)}</p>
        <div className="actions">
          <button className="btn btn-primary" onClick={() => void finish(true)}>
            Skip to the next concept
          </button>
          {!missing && (
            <button className="btn" onClick={scenario.reload}>
              Retry
            </button>
          )}
        </div>
      </div>
    );
  }

  const stepIndex = STEPS.findIndex((s) => s.key === phase);
  const revealed = phase === "learn" || phase === "practise";
  const prompt = { title: sc.title, setup_md: fillParams(sc.setup_md, values), question_md: fillParams(sc.question_md, values) };

  return (
    <>
      <div className="study-bar">
        <div>
          <div className="crumbs" style={{ marginBottom: 2 }}>
            <Link to={chapter ? `/chapters/${chapter.id}` : "/"}>{chapter ? chapter.title : "Chapter"}</Link>
          </div>
          <b>
            Concept {position} of {total}
          </b>
          {/* The concept's name can give the answer away, so it appears only after the attempt. */}
          {revealed && <span className="muted"> · {conceptName}</span>}
        </div>
        <div className="row">
          <ElapsedClock read={readSeconds} />
          <ReportButton itemId={sc.item_id} onReported={() => void finish(true)} />
          <button className="btn btn-ghost btn-small" onClick={onEndSession}>
            End session
          </button>
        </div>
      </div>

      <ol className="steps" aria-label="Progress through this concept">
        {STEPS.map((s, i) => (
          <li key={s.key} className={i < stepIndex ? "is-done" : i === stepIndex ? "is-current" : ""} aria-current={i === stepIndex ? "step" : undefined}>
            {s.label}
          </li>
        ))}
      </ol>

      {phase !== "practise" && (
        <div className="card">
          <ItemPrompt item={prompt} />
          {sc.params.length > 0 && phase !== "learn" && <ParamSliders params={sc.params} values={values} disabled />}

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
              {simKindOf(sc.sim) === "model" ? (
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
              {simDone && (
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
              onContinue={() => {
                setPhase("practise");
                window.scrollTo({ top: 0 });
              }}
            />
          )}
        </div>
      )}

      {phase === "practise" && (
        <Practise nodeId={nodeId} sessionId={sessionId} bookId={bookId} busy={completing} error={completeError} onFinished={() => void finish(false)} />
      )}
    </>
  );
}

/** The value of the parameter a model scenario sweeps, or null if it has no parameters. */
function sweptValue(sc: ScenarioView, values: Record<string, number>): number | null {
  const p = pickSweepParam(sc.sim, sc.params);
  return p ? (values[p.name] ?? null) : null;
}

function ElapsedClock({ read }: { read: () => number }) {
  useNow(true);
  return (
    <span className="countdown small" title="Active time on this concept (pauses when the tab is hidden)">
      {fmtClock(read())}
    </span>
  );
}

function ParamSliders({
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
      setError("Enter a prediction first — a guess is fine.");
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
      <div className="block-label">Your prediction — before you are told anything</div>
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
          {busy ? "Committing…" : "Commit and run"}
        </button>
        <span className="muted small">Your prediction is locked in before the simulation runs.</span>
      </div>
    </div>
  );
}

// ---------- 2. Collide ----------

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
          Propose any model that explains the result
        </div>
        <span className="countdown" aria-label="Time remaining">
          {left > 0 ? fmtClock(left) : "time's up — wrap up when ready"}
        </span>
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        You predicted {fmtNum(result.value, 5)}; the answer is {fmtNum(result.exact, 5)}. What would have to be true for that to be the answer? A rough or wrong idea is
        useful: the explanation that follows is built on your attempt.
      </p>
      {result.confident_miss && (
        <div className="note note-info">
          <span>You were certain and it came out differently. Errors made with high confidence are the ones most reliably corrected by what comes next.</span>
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

function LearnPanel({
  scenario,
  sessionId,
  result,
  attemptText,
  bookId,
  values,
  setValues,
  onContinue,
}: {
  scenario: ScenarioView;
  sessionId: number;
  result: PredictResult;
  attemptText: string;
  bookId: number | null;
  values: Record<string, number>;
  setValues: (v: Record<string, number>) => void;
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
  const isModel = simKindOf(scenario.sim) === "model";
  const sweepParam = isModel ? pickSweepParam(scenario.sim, scenario.params) : null;
  const [runParams, setRunParams] = useState(values);
  const [runKey, setRunKey] = useState(0);
  // A model's curve is cheap and deterministic, so it is simply there; a random simulation
  // only re-runs when asked.
  const [exploring, setExploring] = useState(isModel);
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
      setExact(result.exact);
      return;
    }
    setExact(null);
    const mine = ++reqSeq.current;
    api.exact(scenario.item_id, { session_id: sessionId, params: next }).then(
      (r) => mine === reqSeq.current && setExact(r.exact),
      () => undefined,
    );
  };

  const onSlide = (name: string, v: number) => {
    const next = { ...values, [name]: v };
    setValues(next);
    if (isModel) setExact(null); // the number for the new setting is on its way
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
              <div className="block-label">A common wrong turn — and the one you took</div>
              <div className="callout callout-misconception">
                <Markdown>{inst.data.misconception_md}</Markdown>
              </div>
            </div>
          )}
          <div className="block">
            <div className="block-label">Explanation</div>
            <Markdown>{inst.data.explanation_md}</Markdown>
          </div>
          {inst.data.worked_example_md && (
            <div className="block">
              <div className="block-label">Worked example</div>
              <div className="callout">
                <Markdown>{inst.data.worked_example_md}</Markdown>
              </div>
            </div>
          )}
          <Citations citations={inst.data.citations} bookId={bookId} />
        </>
      )}

      <div className="block">
        <div className="block-label">Explore</div>
        {scenario.params.length > 0 ? (
          <>
            <p className="muted small" style={{ marginBottom: 0 }}>
              {isModel && sweepParam
                ? scenario.params.length > 1
                  ? `The sliders are unlocked. Move “${sweepParam.label}” to travel along the curve; changing another value redraws it. The wording above follows the sliders.`
                  : `The slider is unlocked. Move it to travel along the curve; the wording above follows it.`
                : "The sliders are unlocked. Change a value and the simulation re-runs; the wording above follows the sliders."}
            </p>
            <ParamSliders params={scenario.params} values={values} onChange={onSlide} />
          </>
        ) : (
          <p className="muted small">
            {isModel ? "This scenario has no adjustable values." : "This scenario has no adjustable parameters. You can run it again with fresh random trials."}
          </p>
        )}
        {isModel ? (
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
      </div>

      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={!inst.data} onClick={onContinue}>
          Practise
        </button>
      </div>
    </div>
  );
}

/** Are all sliders except the swept one still where they were when the prediction was made? */
function othersAtDefault(params: Param[], swept: string | null, values: Record<string, number>, defaults: Record<string, number>): boolean {
  return params.every((p) => p.name === swept || Math.abs((values[p.name] ?? p.default) - defaults[p.name]) < 1e-12);
}

// ---------- 5. Practise ----------

function Practise({
  nodeId,
  sessionId,
  bookId,
  busy,
  error,
  onFinished,
}: {
  nodeId: number;
  sessionId: number;
  bookId: number | null;
  busy: boolean;
  error: string | null;
  onFinished: () => void;
}) {
  const variants = useAsync(() => api.variants(nodeId), [nodeId]);
  const [i, setI] = useState(0);
  const [score, setScore] = useState({ right: 0, done: 0 });

  if (variants.loading && !variants.data) return <Spinner label="Loading practice problems…" />;
  if (variants.error) return <ErrorNote error={variants.error} onRetry={variants.reload} />;
  const list = variants.data ?? [];

  if (list.length === 0 || i >= list.length) {
    return (
      <div className="card">
        <h2>{list.length === 0 ? "No practice problems for this concept" : "Concept complete"}</h2>
        <p className="muted">
          {list.length === 0
            ? "None of its generated variants passed verification."
            : `You answered ${score.right} of ${score.done} practice problems correctly. Each one will come back later in a different form.`}
        </p>
        {error && <div className="field-error">{error}</div>}
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy} onClick={onFinished} autoFocus>
            Next concept
          </button>
        </div>
      </div>
    );
  }

  const next = (correct: boolean | null) => {
    if (correct !== null) setScore((s) => ({ right: s.right + (correct ? 1 : 0), done: s.done + 1 }));
    setI((k) => k + 1);
    window.scrollTo({ top: 0 });
  };

  return <VariantCard key={list[i].item_id} item={list[i]} n={i + 1} total={list.length} sessionId={sessionId} bookId={bookId} onNext={next} />;
}

function VariantCard({
  item,
  n,
  total,
  sessionId,
  bookId,
  onNext,
}: {
  item: ItemView;
  n: number;
  total: number;
  sessionId: number;
  bookId: number | null;
  onNext: (correct: boolean | null) => void;
}) {
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<number | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [res, setRes] = useState<AnswerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(false);
  const shownAt = useRef(performance.now());
  const isChoice = item.kind === "choice";
  const answered = isChoice ? choice !== null : text.trim().length > 0;

  const check = async () => {
    if (busy || res) return;
    if (!answered) {
      setError(isChoice ? "Pick an option first." : "Enter an answer first.");
      return;
    }
    if (confidence === null) {
      (document.activeElement as HTMLElement | null)?.blur();
      setNudge(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.answer(item.item_id, {
        session_id: sessionId,
        ...(isChoice ? { choice_index: choice as number } : { text: text.trim() }),
        confidence,
        latency_ms: Math.round(performance.now() - shownAt.current),
      });
      setRes(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useKey(
    (e) => {
      if (e.key !== "Enter") return;
      if (res) onNext(res.correct);
      else void check();
    },
    [res, text, choice, confidence, busy],
  );

  return (
    <div className="card">
      <div className="row row-between" style={{ marginBottom: 8 }}>
        <span className="muted small">
          Practice {n} of {total}
        </span>
        <ReportButton itemId={item.item_id} onReported={() => onNext(null)} />
      </div>
      <ItemPrompt item={item} />

      <div className="commit">
        {isChoice ? (
          <ChoiceList options={item.options_md ?? []} value={choice} onChange={(c) => !res && setChoice(c)} disabled={!!res || busy} correctIndex={res ? res.correct_index : null} />
        ) : (
          <AnswerInput
            spec={item.answer}
            value={text}
            onChange={(v) => {
              setText(v);
              setError(null);
            }}
            onEnter={() => void check()}
            error={error}
            disabled={!!res || busy}
            autoFocus
          />
        )}
        {isChoice && error && <div className="field-error">{error}</div>}
        <ConfidenceTap
          value={confidence}
          onChange={(c) => {
            setConfidence(c);
            setNudge(false);
          }}
          disabled={!!res || busy}
          hotkeys={!res}
        />
        {nudge && !res && <div className="field-hint">How sure are you? Press 1, 2 or 3, then Enter.</div>}

        {!res ? (
          <div className="actions">
            <button className="btn btn-primary btn-large" disabled={busy || !answered || confidence === null} onClick={() => void check()}>
              Check
            </button>
          </div>
        ) : (
          <>
            <div className={`result-line ${res.correct ? "is-right" : "is-wrong"}`} data-testid="answer-result">
              {res.correct ? "Correct" : "Not quite"}
              {!isChoice && (
                <span className="muted">
                  you answered {fmtNum(res.value, 5)} · exact {fmtNum(res.exact, 5)}
                </span>
              )}
            </div>
            <div className="block" style={{ marginTop: 0 }}>
              <div className="block-label">Solution</div>
              <Markdown>{res.solution_md}</Markdown>
            </div>
            <Citations citations={res.citations} bookId={bookId} />
            <div className="actions">
              <button className="btn btn-primary btn-large" onClick={() => onNext(res.correct)} autoFocus>
                {n === total ? "Finish concept" : "Next problem"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- session end ----------

function SessionEnd({
  chapterId,
  sessionId,
  finished,
  activeSeconds,
}: {
  chapterId: number;
  sessionId: number;
  finished: DoneConcept[];
  activeSeconds: () => number;
}) {
  const [rating, setRating] = useState<1 | 2 | 3 | 4 | 5 | null>(null);
  const [note, setNote] = useState("");
  const [state, setState] = useState<"open" | "saving" | "saved">("open");
  const [error, setError] = useState<string | null>(null);
  const seconds = useRef(Math.round(activeSeconds()));
  const studied = finished.filter((f) => !f.skipped);

  const save = async () => {
    setState("saving");
    setError(null);
    try {
      await api.endSession(sessionId, { active_seconds: seconds.current, want_to_return: rating ?? undefined, note: note.trim() || undefined });
      setState("saved");
    } catch (e) {
      setError(errText(e));
      setState("open");
    }
  };

  return (
    <div className="study" style={{ margin: "0 auto" }}>
      <div className="card">
        <h1>Session finished</h1>
        <p className="muted">
          {studied.length} {studied.length === 1 ? "concept" : "concepts"} studied in {fmtDuration(seconds.current)} of active time.
        </p>
        {studied.length > 0 && (
          <table>
            <tbody>
              {studied.map((f) => (
                <tr key={f.nodeId}>
                  <td>{f.name}</td>
                  <td className="num muted">{fmtDuration(f.seconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {state === "saved" ? (
          <>
            <div className="note note-ok" style={{ marginTop: 16 }}>
              <span>Saved.</span>
            </div>
            <div className="actions">
              <Link className="btn btn-primary" to={`/chapters/${chapterId}`}>
                Back to the chapter
              </Link>
            </div>
          </>
        ) : (
          <div className="commit">
            <div className="block-label">How much do you want to come back tomorrow?</div>
            <div className="rating" role="radiogroup" aria-label="How much do you want to come back tomorrow?">
              {([1, 2, 3, 4, 5] as const).map((r) => (
                <button key={r} type="button" role="radio" aria-checked={rating === r} className={rating === r ? "is-on" : ""} onClick={() => setRating(r)}>
                  {r}
                </button>
              ))}
            </div>
            <div className="rating-scale">
              <span>not at all</span>
              <span>very much</span>
            </div>
            <label className="field" style={{ marginTop: 14 }}>
              <span>Anything worth noting about this session? (optional)</span>
              <textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            {error && <div className="field-error">{error}</div>}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={state === "saving"} onClick={() => void save()}>
                Save and close session
              </button>
              <span className="muted small">An honest answer is one of the things this app is measuring.</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
