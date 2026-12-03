// Answering one item and reading what came back: used by Practice (online and offline). Also the
// pieces shared by everything a model grades (rubric marks, the second look) and the quiet note
// on what an answer did to the learner model.
import { ReactNode, useEffect, useRef, useState } from "react";
import { AnswerContext, AnswerResult, api, Confidence, FreeGrade, GraphAnswer, ItemView, LearnerDelta, LearnerView, MarkUnknownResult, RubricMark } from "../api";
import { graphMarked } from "../lib/grading";
import { errText, fmtDue, fmtNum, fmtPct } from "../lib/format";
import { useKey } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { setLastMarked } from "../lib/unknown";
import { AnswerInput, Badge, BookPassage, ChoiceList, ConfidenceTap, ItemPrompt, MarkUnknownButton, PercentInput } from "./controls";
import { GraphField } from "./FigureView";
import { Hint, Term } from "./help";
import { Markdown } from "./Markdown";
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
  // The consequence first (when it comes back); the belief behind it behind the "?".
  return (
    <div className="learner-note" data-testid="learner-note">
      {shownName && <span className="learner-name">{shownName}</span>}
      <span>{delta.due_at ? nextReview(delta.due_at) : "Counted"}</span>
      {delta.newly_mastered ? (
        <Badge tone="ok">
          {/* a span: the badge is a flex box, which would drop the space */}
          <span>
            newly <Term k="mastered" />
          </span>
        </Badge>
      ) : delta.mastered ? (
        <span>
          · <Term k="mastered" />
        </span>
      ) : null}
      <Hint
        label="What changed?"
        text={
          <>
            <MasteryBar now={delta.p_mastery} before={delta.p_before} />
            How sure Margin is that you know this concept: mastery {fmtPct(delta.p_before)} → {fmtPct(delta.p_mastery)}
            {moved === 0 ? " (no change)" : ""}.
          </>
        }
      />
    </div>
  );
}

/** "Next review in 3 days". */
const nextReview = (dueAt: string) => {
  const when = fmtDue(dueAt);
  return when === "now" ? "Due for review now" : `Next review ${when}`;
};

function MasteryBar({ now, before }: { now: number; before?: number }) {
  return (
    <span className="learner-bar" aria-hidden="true">
      <i style={{ width: `${Math.round(now * 100)}%` }} />
      {before !== undefined && <b style={{ left: `${Math.round(before * 100)}%` }} />}
    </span>
  );
}

/** The node's state after a corrected grade was replayed through the learner model. */
function LearnerStateNote({ state }: { state: LearnerView }) {
  return (
    <div className="learner-note" data-testid="learner-after-check">
      <span>With your score counted: {state.due_at ? nextReview(state.due_at).replace(/^./, (c) => c.toLowerCase()) : "recorded"}</span>
      {state.mastered && (
        <span>
          · <Term k="mastered" />
        </span>
      )}
      <Hint
        label="What changed?"
        text={
          <>
            <MasteryBar now={state.p_mastery} />
            How sure Margin is that you know this concept: mastery {fmtPct(state.p_mastery)}
            {state.recall !== null ? `. Recall chance now ${fmtPct(state.recall)}` : ""}.
          </>
        }
      />
    </div>
  );
}

// ---------- a model-graded answer ----------

/**
 * The learner's second look at a model's grade. Optional when the grade exists; required when
 * the grader could not be reached (`pending`), because then there is no grade but their own.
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
            ? `Recorded: your own score of ${fmtPct(saved.score)}. It is provisional; the grader's score is set beside it when your offline answers are synced.`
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
            <span className="muted small spot-check-ask">
              <b>
                Second look
                <Hint k="second_look" />
              </b>{" "}
              A model marked this. If you disagree, your own score replaces its mark.
            </span>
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
      <KeyPoints points={points} wrongClaims={wrongClaims} first />
      {feedback && <Feedback md={feedback} />}
    </>
  );
}

function Feedback({ md }: { md: string }) {
  return (
    <div className="block">
      <div className="block-label">Feedback</div>
      <Markdown>{md}</Markdown>
    </div>
  );
}

/** The marks against each key point, and anything the answer got wrong. */
function KeyPoints({ points, wrongClaims, first }: { points: RubricMark[]; wrongClaims: string[]; first?: boolean }) {
  return (
    <>
      {points.length > 0 && (
        <div className="block" style={first ? { marginTop: 0 } : undefined}>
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
    </>
  );
}

/** The score, the feedback and the model answer; the marks against each key point; then the second look. */
export function FreeGradeView({
  grade,
  modelLabel = "Model answer",
  passage,
  onChecked,
}: {
  grade: FreeGrade;
  modelLabel?: string;
  /** Shown where the model answer goes: the book's passage, for what is checked against the book. */
  passage?: ReactNode;
  onChecked?: (score: number) => void;
}) {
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
      {grade.feedback_md && <Feedback md={grade.feedback_md} />}
      {grade.model_answer_md && (
        <div className="block">
          <div className="block-label">{modelLabel}</div>
          <div className="callout">
            <Markdown>{grade.model_answer_md}</Markdown>
          </div>
        </div>
      )}
      {passage}
      <KeyPoints points={grade.points} wrongClaims={grade.wrong_claims} />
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
  /** Omitted: the day's ambient session. */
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
  /** The answer was recorded (before the learner moves on): Practice fetches what it earned. */
  onAnswered?: (res: AnswerResult) => void;
  /**
   * The learner marked the item's concept as not known (offered only when the item allows it,
   * before or after the answer): the caller moves on without this question.
   */
  onUnknown?: (r: MarkUnknownResult) => void;
}

export function ItemAnswer({ item, sessionId, context, bookId, head, conceptName, nextLabel, onNext, onAnswered, onUnknown }: ItemAnswerProps) {
  const offline = useOfflineMode();
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<number | null>(null);
  const [graph, setGraph] = useState<GraphAnswer | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [res, setRes] = useState<AnswerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(false);
  const [selfScored, setSelfScored] = useState(false);
  const [moving, setMoving] = useState(false);
  // "I have no idea": an answer, counted wrong, with nothing to grade.
  const [gaveUp, setGaveUp] = useState(false);
  const shownAt = useRef(performance.now());
  const kind = item.kind;
  const answered = kind === "choice" ? choice !== null : kind === "graph" ? !!item.graph && graphMarked(item.graph, graph) : text.trim().length > 0;
  // A pending free-text answer has no grade until the learner gives one.
  const mustScore = !!res?.pending && !selfScored;
  // Needs the server, like reporting an item: an offline session does not offer it.
  const unknown = onUnknown && item.can_mark_unknown && item.node_id !== null && !offline ? <MarkUnknownButton nodeId={item.node_id} onMarked={onUnknown} /> : null;

  const check = async (unknown = false) => {
    if (busy || res) return;
    if (unknown) {
      setBusy(true);
      setError(null);
      setLastMarked(null);
      try {
        const r = await api.answer(item.item_id, {
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          unknown: true,
          latency_ms: Math.round(performance.now() - shownAt.current),
          context,
        });
        setGaveUp(true);
        setRes(r);
        onAnswered?.(r);
      } catch (e) {
        setError(errText(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!answered) {
      setError(kind === "choice" ? "Pick an option first." : kind === "free" ? "Write an answer first." : kind === "graph" ? "Mark your answer on the drawing first." : "Enter an answer first.");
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
    setLastMarked(null); // moving on: the undo offered on this screen for an earlier mark goes
    try {
      const r = await api.answer(item.item_id, {
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(kind === "choice" ? { choice_index: choice as number } : kind === "graph" ? { graph: graph as GraphAnswer } : { text: text.trim() }),
        ...(confidence !== null ? { confidence } : {}),
        latency_ms: Math.round(performance.now() - shownAt.current),
        context,
      });
      setRes(r);
      onAnswered?.(r);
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
    [res, text, choice, graph, confidence, busy, mustScore, moving],
  );

  return (
    <div className="card item-answer" data-item-id={item.item_id} data-item-kind={kind}>
      {head && <div className="item-head">{head}</div>}
      <ItemPrompt item={item} />

      <div className="commit">
        {kind === "choice" ? (
          <ChoiceList options={item.options_md ?? []} value={choice} onChange={(c) => !res && setChoice(c)} disabled={!!res || busy} correctIndex={res ? res.correct_index : null} />
        ) : kind === "graph" ? (
          <GraphField
            item={item}
            value={graph}
            onChange={(g) => {
              setGraph(g);
              setError(null);
            }}
            disabled={!!res || busy}
            reveal={res ? (res.graph ?? null) : null}
          />
        ) : kind === "free" ? (
          <FreeTextInput
            value={text}
            onChange={(v) => {
              setText(v);
              setError(null);
            }}
            disabled={!!res || busy}
            onSubmit={() => void check()}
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
              {busy ? (kind === "free" ? "Grading…" : "Checking…") : "Check"}
            </button>
            {busy && kind === "free" && !offline && (
              <span className="muted small" role="status" data-testid="grading">
                A model is marking your answer against the key points. This takes a few seconds.
              </span>
            )}
            {!busy && (
              <button type="button" className="btn btn-ghost" data-testid="no-idea" onClick={() => void check(true)}>
                I have no idea
              </button>
            )}
            {!busy && unknown}
          </div>
        ) : (
          <>
            {kind === "free" ? (
              <FreeGradeView grade={gradeOfAnswer(res)} onChecked={() => setSelfScored(true)} />
            ) : (
              <>
                <div className={`result-line ${res.correct ? "is-right" : gaveUp ? "is-open" : "is-wrong"}`} data-testid="answer-result">
                  {res.correct ? "Correct" : gaveUp ? "No answer given" : "Not quite"}
                  {kind === "numeric" && (
                    <span className="muted">
                      {gaveUp || res.value === null ? "" : `you answered ${fmtNum(res.value, 5)} · `}exact {fmtNum(res.exact, 5)}
                    </span>
                  )}
                </div>
                {res.note_md && (
                  <div className="block" style={{ marginTop: 0 }} data-testid="answer-note">
                    <div className="block-label">About this answer</div>
                    <Markdown>{res.note_md}</Markdown>
                  </div>
                )}
                {res.solution_md && (
                  <div className="block" style={{ marginTop: res.note_md ? undefined : 0 }}>
                    <div className="block-label">Working</div>
                    <Markdown>{res.solution_md}</Markdown>
                  </div>
                )}
              </>
            )}
            <BookPassage citations={res.citations} bookId={bookId} />
            <LearnerNote delta={res.learner} name={conceptName} />
            {!res.learner && conceptName && <div className="learner-note">{conceptName}</div>}
            {error && <div className="field-error">{error}</div>}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={mustScore || moving} onClick={() => void next()} autoFocus={kind !== "free"}>
                {nextLabel}
              </button>
              {mustScore && <span className="muted small">Score your answer first.</span>}
              {unknown}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** A written answer: a plain textarea; Ctrl/Cmd + Enter hands it in. */
function FreeTextInput({ value, onChange, disabled, onSubmit }: { value: string; onChange: (v: string) => void; disabled: boolean; onSubmit: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="transcript">
      <textarea
        ref={ref}
        className="input"
        rows={6}
        value={value}
        disabled={disabled}
        placeholder="In your own words…"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onSubmit();
        }}
      />
    </div>
  );
}
