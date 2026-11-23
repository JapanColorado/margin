// Answering one item and reading what came back: used by the daily session's recall, practice
// and oral blocks and by the pre-sleep queue. Also the pieces shared by everything a model
// grades (rubric marks, the spot-check) and the quiet note on what an answer did to the
// learner model.
import { ReactNode, useRef, useState } from "react";
import { AnswerContext, AnswerResult, api, Confidence, FreeGrade, ItemView, LearnerDelta, LearnerView, RubricMark } from "../api";
import { errText, fmtDue, fmtNum, fmtPct } from "../lib/format";
import { useKey } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { AnswerInput, Badge, ChoiceList, Citations, ConfidenceTap, ItemPrompt, PercentInput } from "./controls";
import { Markdown } from "./Markdown";
import { TranscriptSource, typedSource } from "./transcript";
import "../styles/learn.css";

const PASS_MARK = 0.6;

// ---------- what an answer did to the learner model ----------

/**
 * `delta.node_name` is shown unless `anonymous` is set: naming the concept can give the method
 * away (the first situation of a mission), so the caller says when it must stay unnamed.
 */
export function LearnerNote({ delta, name, anonymous }: { delta: LearnerDelta | null | undefined; name?: string | null; anonymous?: boolean }) {
  if (!delta) return null;
  const moved = Math.round(delta.p_mastery * 100) - Math.round(delta.p_before * 100);
  const shownName = anonymous ? null : (name ?? delta.node_name ?? null);
  return (
    <div className="learner-note" data-testid="learner-note">
      {shownName && <span className="learner-name">{shownName}</span>}
      <span className="learner-bar" aria-hidden="true">
        <i style={{ width: `${Math.round(delta.p_mastery * 100)}%` }} />
        <b style={{ left: `${Math.round(delta.p_before * 100)}%` }} />
      </span>
      <span>
        mastery {fmtPct(delta.p_before)} → {fmtPct(delta.p_mastery)}
        {moved === 0 ? " (no change)" : ""}
      </span>
      {delta.newly_mastered ? <Badge tone="ok">mastered</Badge> : delta.mastered ? <span>· mastered</span> : null}
      {delta.due_at && <span>· next review {fmtDue(delta.due_at)}</span>}
    </div>
  );
}

/** The node's state after a corrected grade was replayed through the learner model. */
function LearnerStateNote({ state }: { state: LearnerView }) {
  return (
    <div className="learner-note" data-testid="learner-after-check">
      <span className="learner-bar" aria-hidden="true">
        <i style={{ width: `${Math.round(state.p_mastery * 100)}%` }} />
      </span>
      <span>
        With your score counted: mastery {fmtPct(state.p_mastery)}
        {state.recall !== null ? ` · recall now ${fmtPct(state.recall)}` : ""}
      </span>
      {state.mastered && <span>· mastered</span>}
      {state.due_at && <span>· next review {fmtDue(state.due_at)}</span>}
    </div>
  );
}

// ---------- a model-graded answer ----------

/**
 * The learner's check on a model's grade. Optional when the grade exists; required when the
 * grader could not be reached (`pending`), because then there is no grade but their own.
 */
export function SpotCheck({ attemptId, pending, onDone }: { attemptId: number; pending: boolean; onDone?: (score: number) => void }) {
  const offline = useOfflineMode();
  const [mode, setMode] = useState<"ask" | "own">(pending ? "own" : "ask");
  const [own, setOwn] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ agree: boolean; score: number; learner: LearnerView | null } | null>(null);

  const send = async (agree: boolean) => {
    if (busy || (!agree && own === null)) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.spotCheck(attemptId, agree ? { agree: true } : { agree: false, score: (own as number) / 100 });
      setSaved({ agree, score: r.score, learner: r.learner ?? null });
      onDone?.(r.score);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (saved) {
    return (
      <div className="spot-check is-done" data-testid="spot-check-done">
        {saved.agree
          ? "Recorded: you agree with the grade."
          : offline
            ? `Recorded: your own score of ${fmtPct(saved.score)}. It is provisional; the grader's score is set beside it when this session is synced.`
            : `Recorded: your score of ${fmtPct(saved.score)} ${pending ? "is the grade" : "replaces the grade"}.`}
        {saved.learner && <LearnerStateNote state={saved.learner} />}
      </div>
    );
  }
  return (
    <div className={`spot-check${pending ? " is-required" : ""}`} data-testid="spot-check">
      {pending ? (
        <p className="spot-check-lead">
          {offline ? (
            <>
              <b>Free-text answers cannot be graded without the server.</b> Compare what you wrote with the model answer and the key points, and give it a provisional score. The real grade arrives when you sync.
            </>
          ) : (
            <>
              <b>The grader could not be reached, so this answer has no grade yet.</b> Compare what you wrote with the model answer and the key points, and score it yourself.
            </>
          )}
        </p>
      ) : (
        mode === "ask" && (
          <div className="row">
            <span className="muted small">A model graded this. Check it:</span>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => void send(true)}>
              Grade looks right
            </button>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setMode("own")}>
              I disagree
            </button>
          </div>
        )
      )}
      {mode === "own" && (
        <>
          <div className="block-label">Your own score for this answer</div>
          <PercentInput value={own} onChange={setOwn} onEnter={() => void send(false)} disabled={busy} label="Your own score" />
          <div className="field-hint">The share of the key points your answer really contains. {fmtPct(PASS_MARK)} or more counts as correct.</div>
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={busy || own === null} onClick={() => void send(false)}>
              Save my score
            </button>
            {!pending && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setMode("ask")}>
                Cancel
              </button>
            )}
          </div>
        </>
      )}
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}

/** Key points met or missed, wrong claims, and the grader's feedback: whatever a model graded against a rubric. */
export function RubricMarks({ points, wrongClaims, feedback }: { points: RubricMark[]; wrongClaims: string[]; feedback: string }) {
  return (
    <>
      {points.length > 0 && (
        <div className="block" style={{ marginTop: 0 }}>
          <div className="block-label">Key points</div>
          <ul className="rubric">
            {points.map((p, i) => (
              <li key={i} className={p.met === null ? "is-open" : p.met ? "is-met" : "is-missed"}>
                <span className="rubric-mark" aria-label={p.met === null ? "not graded" : p.met ? "met" : "not met"}>
                  {p.met === null ? "–" : p.met ? "✓" : "✗"}
                </span>
                <div>
                  <Markdown inline>{p.point_md}</Markdown>
                  {p.note && <div className="rubric-note">{p.note}</div>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {wrongClaims.length > 0 && (
        <div className="block">
          <div className="block-label">Wrong in your answer</div>
          <ul className="wrong-claims">
            {wrongClaims.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {feedback && (
        <div className="block">
          <div className="block-label">Feedback</div>
          <Markdown>{feedback}</Markdown>
        </div>
      )}
    </>
  );
}

/** Rubric marks, wrong claims, feedback, the model answer and the spot-check. */
export function FreeGradeView({ grade, modelLabel = "Model answer", onChecked }: { grade: FreeGrade; modelLabel?: string; onChecked?: (score: number) => void }) {
  // In a session run from an offline bundle the real grade comes when it is synced.
  const offline = useOfflineMode();
  const passed = grade.score !== null && grade.score >= PASS_MARK;
  return (
    <div className="free-grade" data-testid="free-grade">
      {grade.pending ? (
        <div className="result-line is-pending" data-testid="answer-result">
          {offline ? "Graded when you sync" : "Not graded"}
        </div>
      ) : (
        <div className={`result-line ${passed ? "is-right" : "is-wrong"}`} data-testid="answer-result">
          Score {fmtPct(grade.score)}
          <span className="muted">{passed ? "counts as correct" : `below the ${fmtPct(PASS_MARK)} pass mark`}</span>
        </div>
      )}
      <RubricMarks points={grade.points} wrongClaims={grade.wrong_claims} feedback={grade.feedback_md} />
      {grade.model_answer_md && (
        <div className="block">
          <div className="block-label">{modelLabel}</div>
          <div className="callout">
            <Markdown>{grade.model_answer_md}</Markdown>
          </div>
        </div>
      )}
      <SpotCheck attemptId={grade.attempt_id} pending={grade.pending} onDone={onChecked} />
    </div>
  );
}

/** A free-text AnswerResult in the shape every other model-graded answer has. */
export const gradeOfAnswer = (res: AnswerResult): FreeGrade => ({
  attempt_id: res.attempt_id,
  pending: !!res.pending,
  score: res.score ?? null,
  points: res.points ?? [],
  wrong_claims: res.wrong_claims ?? [],
  feedback_md: res.feedback_md ?? "",
  model_answer_md: res.solution_md,
});

// ---------- one item: answer, then what came back ----------

interface ItemAnswerProps {
  item: ItemView;
  /** Omitted for the micro and pre-sleep queues. */
  sessionId?: number;
  context: AnswerContext;
  bookId: number | null;
  /** A row above the question: position, why the item is here, report. */
  head?: ReactNode;
  /** Shown with the result, e.g. the concept's name (which could give the method away earlier). */
  conceptName?: string | null;
  nextLabel: string;
  /** Called when the learner moves on; may save something first (a rejected promise is shown). */
  onNext: (res: AnswerResult) => void | Promise<void>;
  /** Where a free-text answer comes from. */
  source?: TranscriptSource;
}

export function ItemAnswer({ item, sessionId, context, bookId, head, conceptName, nextLabel, onNext, source = typedSource }: ItemAnswerProps) {
  const offline = useOfflineMode();
  const [text, setText] = useState("");
  // Whether the text in the field is a speech transcript (a speech source says so as it goes).
  const [spoken, setSpoken] = useState(false);
  const [choice, setChoice] = useState<number | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [res, setRes] = useState<AnswerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(false);
  const [selfScored, setSelfScored] = useState(false);
  const [moving, setMoving] = useState(false);
  const shownAt = useRef(performance.now());
  const kind = item.kind;
  // A micro answer states no confidence: none is asked for and none is sent.
  const askConfidence = context !== "micro";
  const answered = kind === "choice" ? choice !== null : text.trim().length > 0;
  // A pending free-text answer has no grade until the learner gives one.
  const mustScore = !!res?.pending && !selfScored;

  const check = async () => {
    if (busy || res) return;
    if (!answered) {
      setError(kind === "choice" ? "Pick an option first." : kind === "free" ? "Write an answer first." : "Enter an answer first.");
      return;
    }
    if (askConfidence && confidence === null) {
      // Leave the field so 1/2/3 pick a confidence instead of typing digits.
      (document.activeElement as HTMLElement | null)?.blur();
      setNudge(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.answer(item.item_id, {
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(kind === "choice" ? { choice_index: choice as number } : { text: text.trim() }),
        ...(askConfidence && confidence !== null ? { confidence } : {}),
        latency_ms: Math.round(performance.now() - shownAt.current),
        context,
        // true only when the text is a speech transcript
        ...(kind === "free" ? { spoken: source.spoken && spoken } : {}),
      });
      setRes(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const next = async () => {
    if (!res || mustScore || moving) return;
    setMoving(true);
    setError(null);
    try {
      await onNext(res);
    } catch (e) {
      setError(errText(e));
      setMoving(false);
    }
  };

  useKey(
    (e) => {
      if (e.key !== "Enter") return;
      if (res) void next();
      else void check();
    },
    [res, text, choice, confidence, busy, mustScore, moving],
  );

  const Input = source.Input;
  return (
    <div className="card item-answer" data-item-id={item.item_id} data-item-kind={kind}>
      {head && <div className="item-head">{head}</div>}
      <ItemPrompt item={item} />

      <div className="commit">
        {kind === "choice" ? (
          <ChoiceList options={item.options_md ?? []} value={choice} onChange={(c) => !res && setChoice(c)} disabled={!!res || busy} correctIndex={res ? res.correct_index : null} />
        ) : kind === "free" ? (
          <Input
            value={text}
            onChange={(v) => {
              setText(v);
              setError(null);
            }}
            disabled={!!res || busy}
            seconds={item.free?.seconds ?? null}
            onSubmit={() => void check()}
            onSpoken={setSpoken}
            autoFocus
          />
        ) : (
          <AnswerInput
            spec={item.answer}
            value={text}
            onChange={(v) => {
              setText(v);
              setError(null);
            }}
            onEnter={() => void check()}
            error={res ? null : error}
            disabled={!!res || busy}
            autoFocus
          />
        )}
        {kind !== "numeric" && error && !res && <div className="field-error">{error}</div>}
        {askConfidence && (
          <ConfidenceTap
            value={confidence}
            onChange={(c) => {
              setConfidence(c);
              setNudge(false);
            }}
            disabled={!!res || busy}
            hotkeys={!res}
          />
        )}
        {nudge && !res && <div className="field-hint">How sure are you? Press 1, 2 or 3, then Enter.</div>}

        {!res ? (
          <div className="actions">
            <button className="btn btn-primary btn-large" disabled={busy || !answered || (askConfidence && confidence === null)} onClick={() => void check()}>
              {busy ? (kind === "free" ? "Grading…" : "Checking…") : "Check"}
            </button>
            {busy && kind === "free" && !offline && (
              <span className="muted small" role="status" data-testid="grading">
                A separate model is reading your answer against the key points. This takes a few seconds.
              </span>
            )}
          </div>
        ) : (
          <>
            {kind === "free" ? (
              <FreeGradeView grade={gradeOfAnswer(res)} onChecked={() => setSelfScored(true)} />
            ) : (
              <>
                <div className={`result-line ${res.correct ? "is-right" : "is-wrong"}`} data-testid="answer-result">
                  {res.correct ? "Correct" : "Not quite"}
                  {kind === "numeric" && (
                    <span className="muted">
                      you answered {fmtNum(res.value, 5)} · exact {fmtNum(res.exact, 5)}
                    </span>
                  )}
                </div>
                {res.solution_md && (
                  <div className="block" style={{ marginTop: 0 }}>
                    <div className="block-label">Solution</div>
                    <Markdown>{res.solution_md}</Markdown>
                  </div>
                )}
              </>
            )}
            <Citations citations={res.citations} bookId={bookId} />
            <LearnerNote delta={res.learner} name={conceptName} />
            {!res.learner && conceptName && <div className="learner-note">{conceptName}</div>}
            {error && <div className="field-error">{error}</div>}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={mustScore || moving} onClick={() => void next()} autoFocus={kind !== "free"}>
                {nextLabel}
              </button>
              {mustScore && <span className="muted small">Score your answer first.</span>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
