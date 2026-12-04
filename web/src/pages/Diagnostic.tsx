import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, ChapterSummary, Confidence, DiagnosticNext, DiagnosticProgress, GraphAnswer, MasteryState } from "../api";
import { AnswerInput, ChoiceList, ConfidenceTap, ErrorNote, ItemPrompt, Spinner, Stat } from "../components/controls";
import { GraphField } from "../components/FigureView";
import { graphMarked } from "../lib/grading";
import { ScreenIntro, Term } from "../components/help";
import { STATUS_NAME, STATUS_TERM } from "../lib/glossary";
import { errText, fmtClock, plural } from "../lib/format";
import { useAsync, useInterval, useKey, useNow } from "../lib/hooks";

const STATES: MasteryState[] = ["cleared", "borderline", "not_mastered", "unknown"];

const chapterLabel = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `Chapter ${c.number}` : `“${c.title}”`);
/** "Chapter 9", "Chapters 9 and 10", "Chapters 9, 10 and 11". */
function chapterList(cs: ChapterSummary[]): string {
  if (cs.length === 1) return chapterLabel(cs[0]);
  const names = cs.map((c) => (c.number !== null ? String(c.number) : `“${c.title}”`));
  return `Chapters ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
const sameScope = (a: number[] | null | undefined, b: number[] | null) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());

type Finish = { progress: DiagnosticProgress; check_test_id: number | null };

export function DiagnosticPage() {
  const bookId = Number(useParams().id);
  const [params] = useSearchParams();
  const scopeIds = (params.get("chapters") ?? "")
    .split(",")
    .map((x) => Number(x))
    .filter((x) => Number.isInteger(x) && x > 0);
  const scope = scopeIds.length ? scopeIds : null;
  const book = useAsync(() => api.book(bookId), [bookId]);
  const latest = useAsync(() => api.latestDiagnostic(bookId), [bookId]);
  const [progress, setProgress] = useState<DiagnosticProgress | null>(null);
  const [finish, setFinish] = useState<Finish | null>(null);
  const [budget, setBudget] = useState(scope ? 10 : 30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const b = book.data;
  const scoped = scope && b ? scope.map((id) => b.chapters.find((c) => c.id === id)).filter((c): c is ChapterSummary => !!c) : [];
  const excluded = scoped.filter((c) => c.placement?.status === "excluded");
  const bank = b?.diagnostic_bank;
  const hasQuestions = !b ? false : scope ? scoped.some((c) => (c.placement?.n_nodes_covered ?? 0) > 0) : (bank?.n_items ?? 0) > 0;
  const preparing = !!b && bank?.status === "building" && !hasQuestions;
  // While questions are being written, look again every few seconds; Begin turns on when they are there.
  useInterval(() => book.reload(), 3000, preparing);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      setFinish(null);
      setProgress(await api.startDiagnostic(bookId, { time_budget_min: budget, ...(scope ? { chapter_ids: scope } : {}) }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const build = async (body: Parameters<typeof api.build>[1]) => {
    setBusy(true);
    setError(null);
    try {
      await api.build(bookId, body);
      book.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const title = scoped.length ? `Placement quiz: ${chapterList(scoped)}` : "Placement quiz";
  const head = (
    <>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}`}>{b?.title ?? "Book"}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
        </div>
      </div>
      <ScreenIntro id="placement" title="Find out where to start" help="placement">
        <p>
          A short quiz that works out what you already know in this book, so you are not taught it again. It takes as long as you choose below, 10 to 40 minutes, and you
          can finish early.
        </p>
        <ul>
          <li>Each question is picked to tell the most: getting an advanced idea right also counts for the ideas it builds on.</li>
          <li>You are not told whether each answer was right. A wrong answer costs nothing; the quiz only decides where you start.</li>
          <li>If you do not know, say so. A lucky guess only puts you in the wrong place.</li>
        </ul>
      </ScreenIntro>
      {scoped.length > 0 && (
        <p className="muted" data-testid="placement-scope">
          A short top-up for {chapterList(scoped)}, prepared after you took the placement quiz. It asks only about {scoped.length === 1 ? "this chapter" : "these chapters"} and
          keeps what the earlier quiz found for the rest of the book.
        </p>
      )}
    </>
  );

  if ((latest.loading && !latest.data) || (book.loading && !b)) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {head}
        <Spinner />
      </div>
    );
  }

  if (finish) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {head}
        <Summary
          bookId={bookId}
          finish={finish}
          onBack={() => {
            // Leave the finished run: the quiz page as it is now, not the runner again.
            setFinish(null);
            setProgress(null);
            latest.reload();
            book.reload();
          }}
        />
      </div>
    );
  }

  if (progress && progress.status === "running") {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {head}
        <Runner key={progress.run_id} initial={progress} onFinished={setFinish} />
      </div>
    );
  }

  const prior = latest.data;
  const inProgress = prior && prior.status === "running" ? prior : null;
  const priorScope = prior?.chapter_ids?.length ? (b?.chapters.filter((c) => prior.chapter_ids?.includes(c.id)) ?? []) : [];
  // The next thing to do when there are no questions yet, as a button that does it.
  const firstUnprepared = (scoped.length ? scoped : (b?.chapters ?? [])).find(
    (c) => !c.matter && c.stage0.status !== "ready" && c.placement?.status !== "excluded" && c.condition !== "baseline",
  );
  const canWriteBank = !scope && (bank?.n_nodes_total ?? 0) > 0;

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      {head}
      {error && <ErrorNote error={error} />}
      {excluded.length > 0 ? (
        <div className="note note-warn" data-testid="placement-excluded">
          <span>
            {chapterList(excluded)} {excluded.length === 1 ? "is" : "are"}{" "}
            {excluded.every((c) => c.placement?.excluded_reason === "experiment") ? "part of your experiment" : "not part of the placement quiz"}, so{" "}
            {excluded.length === 1 ? "it is" : "they are"} never in the placement quiz.
          </span>
        </div>
      ) : preparing ? (
        <div className="note note-info" data-testid="placement-preparing">
          <span>
            The placement questions {scoped.length ? `for ${chapterList(scoped)}` : "for this book"} are being written and checked now. This page looks again every few seconds,
            and Begin turns on when they are ready.
          </span>
        </div>
      ) : !hasQuestions ? (
        <div className="card" data-testid="placement-none">
          <h2>No placement questions yet</h2>
          {firstUnprepared && !canWriteBank ? (
            <>
              <p className="muted">
                Placement questions are written when a chapter is prepared. Preparing {chapterLabel(firstUnprepared)} writes its study questions and its placement questions. It uses
                model time and runs in the background, so you can leave this page.
              </p>
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => void build({ kind: "chapter", chapter_ids: [firstUnprepared.id] })}>
                  Prepare {chapterLabel(firstUnprepared)}
                </button>
              </div>
            </>
          ) : canWriteBank ? (
            <>
              <p className="muted">
                This book’s concepts are mapped, but no placement questions have been written for them. Writing them uses model time and runs in the background, so you can leave
                this page.
              </p>
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => void build({ kind: "diagnostic_bank" })}>
                  Write the placement questions
                </button>
              </div>
            </>
          ) : (
            <p className="muted">
              Its concepts have to be mapped first: <Link to={`/books/${bookId}`}>the book's page</Link> maps them.
            </p>
          )}
        </div>
      ) : null}

      {inProgress ? (
        <div className="card" data-testid="placement-in-progress">
          <h2>A placement quiz is in progress</h2>
          <p className="muted">
            {inProgress.chapter_ids?.length && b ? `${chapterList(b.chapters.filter((c) => inProgress.chapter_ids?.includes(c.id)))} only. ` : ""}
            {inProgress.n_answered} answered, {fmtClock(inProgress.elapsed_seconds)} used of {fmtClock(inProgress.time_budget_seconds)}.
          </p>
          <div className="actions">
            <button className="btn btn-primary btn-large" onClick={() => setProgress(inProgress)}>
              Resume
            </button>
            {hasQuestions && excluded.length === 0 && (
              <button className="btn" disabled={busy} onClick={() => void start()}>
                Discard and start again
              </button>
            )}
          </div>
          {hasQuestions && excluded.length === 0 && <p className="muted small">Starting again sets this one aside: nothing it found so far is kept.</p>}
        </div>
      ) : (
        <>
          {prior && prior.status === "finished" && (
            <div className="card">
              <h2>{priorScope.length ? `Last placement quiz: ${chapterList(priorScope)}` : "Last placement quiz"}</h2>
              <StateSummary progress={prior} />
              <div className="actions">
                <Link className="btn" to={`/books/${bookId}/graph`}>
                  Open the map
                </Link>
              </div>
            </div>
          )}
          {excluded.length === 0 && (
            <div className="card">
              <h2>{prior && prior.status === "finished" && sameScope(prior.chapter_ids, scope) ? "Take the placement quiz again" : "Start the placement quiz"}</h2>
              <p className="muted">Answer without notes or tools. “I don't know” tells Margin more than a guess.</p>
              <label className="field" style={{ maxWidth: 260 }}>
                <span>How long, at most</span>
                <select className="input" value={budget} onChange={(e) => setBudget(Number(e.target.value))}>
                  {[10, 20, 30, 40].map((m) => (
                    <option key={m} value={m}>
                      {m} minutes
                    </option>
                  ))}
                </select>
              </label>
              <div className="actions">
                <button className="btn btn-primary btn-large" disabled={busy || !hasQuestions} onClick={() => void start()}>
                  Begin
                </button>
                {!hasQuestions && <span className="muted small">{preparing ? "Waiting for the questions." : "There are no questions to ask yet."}</span>}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StateSummary({ progress }: { progress: DiagnosticProgress }) {
  const total = STATES.reduce((s, k) => s + (progress.counts[k] ?? 0), 0) || 1;
  // "Not seen yet" only when there is any: after a quiz, every concept has a place.
  const shown = STATES.filter((s) => s !== "unknown" || (progress.counts.unknown ?? 0) > 0);
  return (
    <>
      <div className="state-bar" role="img" aria-label={STATES.map((s) => `${STATUS_NAME[s]} ${progress.counts[s] ?? 0}`).join(", ")}>
        {STATES.map((s) => (
          <span key={s} className={`state-${s}`} style={{ width: `${((progress.counts[s] ?? 0) / total) * 100}%` }} />
        ))}
      </div>
      <div className="state-legend">
        {shown.map((s) => (
          <span key={s}>
            <i className={`legend-dot state-${s}`} />
            <Term k={STATUS_TERM[s]} /> <b>{progress.counts[s] ?? 0}</b>
          </span>
        ))}
      </div>
    </>
  );
}

function Runner({ initial, onFinished }: { initial: DiagnosticProgress; onFinished: (f: { progress: DiagnosticProgress; check_test_id: number | null }) => void }) {
  const runId = initial.run_id;
  const [cur, setCur] = useState<DiagnosticNext | null>(null);
  const [progress, setProgress] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<number | null>(null);
  const [graph, setGraph] = useState<GraphAnswer | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [nudge, setNudge] = useState(false);
  const shownAt = useRef(performance.now());
  // Elapsed time is the server's; tick locally between responses.
  const base = useRef({ at: performance.now(), elapsed: initial.elapsed_seconds });
  useNow(true);
  const elapsed = base.current.elapsed + (performance.now() - base.current.at) / 1000;

  const sync = (p: DiagnosticProgress) => {
    setProgress(p);
    base.current = { at: performance.now(), elapsed: p.elapsed_seconds };
  };

  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      onFinished(await api.diagnosticFinish(runId));
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const n = await api.diagnosticNext(runId);
      sync(n.progress);
      if (n.done || !n.item) {
        await finish();
        return;
      }
      setCur(n);
      setText("");
      setChoice(null);
      setGraph(null);
      setConfidence(null);
      setFieldError(null);
      setNudge(false);
      shownAt.current = performance.now();
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  };

  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const item = cur?.item ?? null;
  const isChoice = item?.kind === "choice";
  const isGraph = item?.kind === "graph";
  const answered = isChoice ? choice !== null : isGraph ? !!item?.graph && graphMarked(item.graph, graph) : text.trim().length > 0;

  const send = async (dontKnow: boolean) => {
    if (!item || busy) return;
    if (!dontKnow) {
      if (!answered) {
        setFieldError(isChoice ? "Pick an option, or say you don't know." : isGraph ? "Mark your answer on the drawing, or say you don't know." : "Enter an answer, or say you don't know.");
        return;
      }
      if (confidence === null) {
        (document.activeElement as HTMLElement | null)?.blur();
        setNudge(true);
        return;
      }
    }
    setBusy(true);
    setFieldError(null);
    try {
      const r = await api.diagnosticAnswer(runId, {
        item_id: item.item_id,
        ...(dontKnow ? { dont_know: true } : isChoice ? { choice_index: choice as number } : isGraph ? { graph: graph as GraphAnswer } : { text: text.trim() }),
        confidence: dontKnow ? 1 : (confidence as Confidence),
        latency_ms: Math.round(performance.now() - shownAt.current),
      });
      sync(r.progress);
      setBusy(false);
      window.scrollTo({ top: 0 });
      await load();
    } catch (e) {
      // 422 = unparseable answer: keep the question up and say why.
      setFieldError(errText(e));
      setBusy(false);
    }
  };

  useKey((e) => e.key === "Enter" && void send(false), [item, text, choice, graph, confidence, busy]);

  const overBudget = elapsed >= progress.time_budget_seconds;

  return (
    <>
      <div className="stats">
        <Stat label="answered" value={progress.n_answered} sub={progress.expected_remaining > 0 ? `about ${progress.expected_remaining} to go` : undefined} />
        <Stat label={`of ${fmtClock(progress.time_budget_seconds)}`} value={fmtClock(elapsed)} sub={overBudget ? "time is up: finish when ready" : undefined} />
        <div className="stat" style={{ gridColumn: "span 2" }}>
          <div className="stat-label" style={{ marginBottom: 8 }}>
            What Margin thinks you know so far
          </div>
          <StateSummary progress={progress} />
        </div>
      </div>

      {error && <ErrorNote error={error} onRetry={() => void load()} />}

      {loading && !item ? (
        <Spinner label="Choosing the next question…" />
      ) : item ? (
        <div className="card" data-diagnostic-item={item.item_id}>
          <ItemPrompt item={item} showTitle={false} />
          <div className="commit">
            {isChoice ? (
              <ChoiceList options={item.options_md ?? []} value={choice} onChange={setChoice} disabled={busy} />
            ) : isGraph ? (
              <GraphField
                key={item.item_id}
                item={item}
                value={graph}
                onChange={(g) => {
                  setGraph(g);
                  setFieldError(null);
                }}
                disabled={busy}
              />
            ) : (
              <AnswerInput
                spec={item.answer}
                value={text}
                onChange={(v) => {
                  setText(v);
                  setFieldError(null);
                }}
                onEnter={() => void send(false)}
                error={fieldError}
                disabled={busy}
                autoFocus
              />
            )}
            {(isChoice || isGraph) && fieldError && <div className="field-error">{fieldError}</div>}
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
              <button className="btn btn-primary btn-large" disabled={busy || !answered || confidence === null} onClick={() => void send(false)}>
                Submit
              </button>
              <button className="btn btn-large" disabled={busy} onClick={() => void send(true)}>
                I don't know
              </button>
              <span style={{ flex: 1 }} />
              <button className="btn btn-ghost" disabled={busy} onClick={() => void finish()}>
                Finish now
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function Summary({ bookId, finish, onBack }: { bookId: number; finish: Finish; onBack: () => void }) {
  const { progress, check_test_id: checkTestId } = finish;
  const known = progress.counts.cleared ?? 0;
  // What daily sessions will not teach: the concepts placed as known (the server's count).
  const notTaught = progress.n_not_taught ?? known;
  const shaky = progress.counts.borderline ?? 0;
  return (
    <div className="card" data-testid="diagnostic-summary">
      <h2>Placement quiz finished</h2>
      <p className="muted">
        {plural(progress.n_answered, "question")} in {fmtClock(progress.elapsed_seconds)}. The concept map now shows what you know.
      </p>
      <StateSummary progress={progress} />
      <p style={{ marginTop: 14 }} data-testid="not-taught">
        {notTaught === 0 ? (
          "Every concept will be taught, starting where you are."
        ) : (
          <>
            Today will not ask you to read for the {notTaught === 1 ? "concept" : `${notTaught} concepts`} marked <Term k="known" />.
          </>
        )}
        {shaky > 0 && (
          <>
            {" "}
            {shaky === 1 ? "The one marked" : "Those marked"} <Term k="shaky" /> {shaky === 1 ? "gets" : "get"} two questions in Practice first, or {shaky === 1 ? "is" : "are"} taught,
            and nothing that builds on {shaky === 1 ? "it" : "them"} opens until then.
          </>
        )}
      </p>
      <p className="muted">
        {checkTestId !== null
          ? "A short placement check, on questions you have not seen, measures how accurate this placement was. Its result changes nothing about what you are taught."
          : "There was no spare unseen question for a placement check this time."}
      </p>
      <div className="actions">
        <Link className="btn btn-primary" to={`/books/${bookId}/today`}>
          Open Today
        </Link>
        {checkTestId !== null && (
          <Link className="btn" to={`/tests/${checkTestId}`}>
            Take the placement check
          </Link>
        )}
        <Link className="btn" to={`/books/${bookId}/graph`}>
          Open the map
        </Link>
        <button className="btn btn-ghost" onClick={onBack}>
          Back
        </button>
      </div>
    </div>
  );
}
