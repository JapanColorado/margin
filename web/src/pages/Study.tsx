import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AnswerResult, api, ApiError, ChapterDetail, Confidence, GraphAnswer, ItemView } from "../api";
import { GraphField } from "../components/FigureView";
import { graphMarked } from "../lib/grading";
import { CONCEPT_STEPS, ConceptCore, ConceptPhase, ElapsedClock, Step, StepsBar } from "../components/concept";
import { AnswerInput, BookPassage, ChoiceList, ConfidenceTap, ErrorNote, ItemPrompt, ReportButton, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { Markdown } from "../components/Markdown";
import { errText, fmtDuration, fmtNum } from "../lib/format";
import { useActiveTimer, useAsync, useKey } from "../lib/hooks";

// The concept flow itself (predict, see what happens, explain, learn) lives in
// components/concept.tsx; this page adds the practice questions that follow each concept.
type Phase = ConceptPhase | "practise";
const STEPS: Step<Phase>[] = [...CONCEPT_STEPS, { key: "practise", label: "Practise" }];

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
          Nothing left to study here: every concept with a checked scenario has been studied.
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
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const bookId = chapter?.book_id ?? null;
  const sc = scenario.data;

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
        <h2>{missing ? "No checked scenario for this concept" : "Could not load this concept"}</h2>
        <p className="muted">{missing ? "Its scenario did not pass the checks, so there is nothing safe to show. Skip to the next one." : errText(scenario.error)}</p>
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

  const revealed = phase === "learn" || phase === "practise";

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
          <ElapsedClock read={readSeconds} explain="Your active time on this concept. It pauses while the tab is hidden." />
          <ReportButton itemId={sc.item_id} onReported={() => void finish(true)} />
          <button className="btn btn-ghost btn-small" onClick={onEndSession}>
            End session
          </button>
        </div>
      </div>

      <ScreenIntro id="study" title="Studying a chapter" help="predict">
        <p>
          Each concept goes in steps: you <Term k="predict">predict</Term> the answer to a question, see what really happens, then read the book's own passage on it and
          explore the simulation. A few practice questions follow. To read a chapter straight through, use Read the chapter on its page.
        </p>
        <p>A wrong prediction is useful, not a failure. Leaving partway loses only the concept you are on; End session keeps what you finished.</p>
      </ScreenIntro>

      <StepsBar steps={STEPS} current={phase} />

      {phase !== "practise" && (
        <ConceptCore
          key={sc.item_id}
          scenario={sc}
          sessionId={sessionId}
          bookId={bookId}
          continueLabel="Practise"
          onPhase={setPhase}
          onContinue={() => {
            setPhase("practise");
            window.scrollTo({ top: 0 });
          }}
        />
      )}

      {phase === "practise" && (
        <Practise nodeId={nodeId} sessionId={sessionId} bookId={bookId} busy={completing} error={completeError} onFinished={() => void finish(false)} />
      )}
    </>
  );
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

  if (variants.loading && !variants.data) return <Spinner label="Loading practice questions…" />;
  if (variants.error) return <ErrorNote error={variants.error} onRetry={variants.reload} />;
  const list = variants.data ?? [];

  if (list.length === 0 || i >= list.length) {
    return (
      <div className="card">
        <h2>{list.length === 0 ? "No practice questions for this concept" : "Concept complete"}</h2>
        <p className="muted">
          {list.length === 0
            ? "None of its practice questions passed the checks."
            : `You answered ${score.right} of ${score.done} practice questions correctly. The concept will come back for review in a different form.`}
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
  const [graph, setGraph] = useState<GraphAnswer | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [res, setRes] = useState<AnswerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(false);
  const shownAt = useRef(performance.now());
  const isChoice = item.kind === "choice";
  const isGraph = item.kind === "graph";
  const answered = isChoice ? choice !== null : isGraph ? !!item.graph && graphMarked(item.graph, graph) : text.trim().length > 0;

  const check = async () => {
    if (busy || res) return;
    if (!answered) {
      setError(isChoice ? "Pick an option first." : isGraph ? "Mark your answer on the drawing first." : "Enter an answer first.");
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
        ...(isChoice ? { choice_index: choice as number } : isGraph ? { graph: graph as GraphAnswer } : { text: text.trim() }),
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
    [res, text, choice, graph, confidence, busy],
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
        ) : isGraph ? (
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
        {(isChoice || isGraph) && error && <div className="field-error">{error}</div>}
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
              {!isChoice && !isGraph && (
                <span className="muted">
                  you answered {fmtNum(res.value, 5)} · exact {fmtNum(res.exact, 5)}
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
            <BookPassage citations={res.citations} bookId={bookId} />
            <div className="actions">
              <button className="btn btn-primary btn-large" onClick={() => onNext(res.correct)} autoFocus>
                {n === total ? "Finish concept" : "Next question"}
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
              <span className="muted small">An honest answer helps: it is one of the things Crucible measures.</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
