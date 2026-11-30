import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, Confidence, ItemView, SealedTestSummary, TestAnswer, TestResult } from "../api";
import { AnswerInput, Badge, ChoiceList, ConfidenceTap, ErrorNote, ItemPrompt, Modal, Spinner } from "../components/controls";
import { CumulativeExam } from "../components/CumulativeExam";
import { MoreDetails, ScreenIntro, Term } from "../components/help";
import { lastBook } from "../lib/book";
import { errText, fmtClock, fmtDate, fmtPct, fmtUntil } from "../lib/format";
import { useActiveTimer, useAsync, useNow } from "../lib/hooks";
import "../styles/learn.css";

function statusBadge(t: SealedTestSummary) {
  if (t.status === "taken") return <Badge tone="ok">taken</Badge>;
  if (t.status === "available") return <Badge tone="info">available</Badge>;
  return <Badge>locked</Badge>;
}

/** What an unseen test covers, in a word: its chapter, or the whole book. */
const KIND_NOTE: Record<SealedTestSummary["kind"], string> = { chapter: "", diagnostic_check: "check of the placement quiz", cumulative: "" };

/** A test's name in words: the server's "+7d" becomes "7 days after study". */
export function testName(t: Pick<SealedTestSummary, "label" | "kind">): string {
  const m = /^\+(\d+)d$/.exec(t.label.trim());
  if (m) {
    const n = Number(m[1]);
    return `${n} ${n === 1 ? "day" : "days"} after study`;
  }
  if (t.kind === "diagnostic_check") return "placement check";
  if (t.kind === "cumulative") return "cumulative exam";
  return t.label;
}

/** The experiment's two conditions, in plain words. */
const CONDITION_NAME: Record<string, string> = { crucible: "studied with Crucible", baseline: "read from the textbook only" };

export function TestsPage() {
  const tests = useAsync(() => api.sealedTests(), []);
  const books = useAsync(() => api.books(), []);
  const [examBook, setExamBook] = useState<number | null>(null);
  const now = useNow(true, 30_000);
  // The cumulative exam is written for one book: the one last worked in, unless another is picked.
  const bookList = books.data ?? [];
  const bookId = examBook ?? bookList.find((b) => b.id === lastBook())?.id ?? bookList[0]?.id ?? null;

  if (tests.loading && !tests.data) return <Spinner />;
  if (tests.error) return <ErrorNote error={tests.error} onRetry={tests.reload} />;
  const list = tests.data ?? [];
  const order = { available: 0, locked: 1, taken: 2 } as const;
  const sorted = [...list].sort((a, b) => order[a.status] - order[b.status] || (a.available_at ?? "").localeCompare(b.available_at ?? ""));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Unseen tests</h1>
        </div>
      </div>
      <ScreenIntro id="tests" title="Tests on questions you have never seen" help="unseen_test">
        <p>
          When a chapter is prepared, some of its questions are set aside and never used for practice. An <Term k="unseen_test" /> is made of those, so its score is an
          honest measure of what you learned.
        </p>
        <ul>
          <li>You take each test once, in one sitting, without notes.</li>
          <li>You see only your score, not the answers, so the questions stay unseen and can keep measuring.</li>
          <li>Most open a set number of days after you finish studying a chapter. The wait is deliberate: it shows what you still know later, not what is fresh in your mind.</li>
        </ul>
      </ScreenIntro>
      {bookId !== null && (
        <details className="card card-flat more-card" data-testid="cumulative-card">
          <summary>Write a cumulative exam</summary>
          {bookList.length > 1 && (
            <label className="field" style={{ maxWidth: 420 }}>
              <span>Book</span>
              <select className="input" value={bookId} onChange={(e) => setExamBook(Number(e.target.value))} aria-label="Book for the cumulative exam">
                {bookList.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <CumulativeExam key={bookId} bookId={bookId} onReady={tests.reload} />
        </details>
      )}
      {sorted.length === 0 ? (
        <div className="empty">No unseen tests yet. They are set aside when a chapter is prepared.</div>
      ) : (
        <div className="card">
          <div className="table-scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th>Test</th>
                  <th>Chapter</th>
                  <th>Status</th>
                  <th className="num">Score</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sorted.map((t) => {
                  const until = fmtUntil(t.available_at, now);
                  return (
                    <tr key={t.id} data-test-kind={t.kind}>
                      <td className="stack-head">
                        <b>{testName(t)}</b>
                      </td>
                      <td data-label="Chapter">
                        {t.chapter_id !== null ? <Link to={`/chapters/${t.chapter_id}`}>{t.chapter_title}</Link> : <span className="muted">whole book</span>}
                        <div className="muted small">
                          {t.book_title}
                          {KIND_NOTE[t.kind] ? ` · ${KIND_NOTE[t.kind]}` : ""}
                        </div>
                      </td>
                      <td data-label="Status">
                        {statusBadge(t)}{" "}
                        <span className="muted small">
                          {t.status === "taken"
                            ? fmtDate(t.taken_at)
                            : t.status === "locked"
                              ? t.available_at
                                ? `opens ${fmtDate(t.available_at)}${until ? ` (${until})` : ""}`
                                : "a set time after you finish studying the chapter"
                              : ""}
                        </span>
                      </td>
                      <td className={`num${t.score !== null ? "" : " stack-hide"}`} data-label="Score">
                        {t.score !== null ? (
                          <>
                            <b>{fmtPct(t.score)}</b>{" "}
                            <span className="muted small">
                              {t.n_correct}/{t.n_items}
                            </span>
                          </>
                        ) : (
                          <span className="muted">–</span>
                        )}
                      </td>
                      <td>
                        <div className="table-actions">
                          {t.status !== "taken" && (
                            <Link className={`btn btn-small${t.status === "available" ? " btn-primary" : ""}`} to={`/tests/${t.id}`}>
                              {t.status === "available" ? "Take test" : "Details"}
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <MoreDetails label="Questions per test, and the experiment">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Test</th>
                    <th className="num">Questions</th>
                    <th>Experiment</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((t) => (
                    <tr key={t.id}>
                      <td>
                        {t.chapter_title ?? t.book_title} <span className="muted">· {testName(t)}</span>
                      </td>
                      <td className="num">{t.n_items}</td>
                      <td>{t.condition ? <Badge tone={t.condition === "crucible" ? "accent" : "neutral"}>{CONDITION_NAME[t.condition] ?? t.condition}</Badge> : <span className="muted">not part of it</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              A chapter in the <Term k="experiment" /> is either studied with Crucible or read from the textbook only, and its unseen tests compare the two.
            </p>
          </MoreDetails>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

interface Draft {
  text: string;
  choice: number | null;
  confidence: Confidence | null;
  ms: number;
}

export function TestTakePage() {
  const id = Number(useParams().id);
  const tests = useAsync(() => api.sealedTests(), []);
  const test = tests.data?.find((t) => t.id === id) ?? null;
  const [run, setRun] = useState<{ session_id: number; items: ItemView[] } | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmEarly, setConfirmEarly] = useState(false);
  const now = useNow(!run && !!test && test.status === "locked", 30_000);

  const start = async (force: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setRun(await api.startTest(id, { force: force || undefined }));
      setConfirmEarly(false);
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (tests.loading && !tests.data) return <Spinner />;
  if (tests.error) return <ErrorNote error={tests.error} onRetry={tests.reload} />;
  if (!test) return <div className="empty">This unseen test does not exist.</div>;

  const heading = (
    <>
      <div className="crumbs">
        <Link to="/tests">Unseen tests</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>
            {test.chapter_title ?? test.book_title} — {test.kind === "cumulative" ? "cumulative exam" : testName(test)}
          </h1>
          <p className="muted">
            {test.book_title} · {test.n_items} questions
            {test.kind === "cumulative" ? " · new questions across everything studied so far" : ""}
          </p>
        </div>
      </div>
    </>
  );

  if (result) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {heading}
        <div className="card">
          <div className="block-label">Score</div>
          <div className="score-big" data-testid="test-score">
            {fmtPct(result.score)}
          </div>
          <p className="muted">
            {result.n_correct} of {result.n_items} right. The answers are not shown: these questions stay unseen so they can keep measuring what you remember.
          </p>
          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
            {result.per_item.map((p, i) => (
              <Badge key={p.item_id} tone={p.correct ? "ok" : "bad"}>
                {i + 1} {p.correct ? "✓" : "✗"}
              </Badge>
            ))}
          </div>
          <div className="actions">
            <Link className="btn btn-primary" to="/tests">
              All unseen tests
            </Link>
            {test.condition && (
              <Link className="btn" to="/experiment">
                See the experiment report
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!run) {
    const until = fmtUntil(test.available_at, now);
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {heading}
        {error && <ErrorNote error={error} />}
        <div className="card">
          {test.status === "taken" ? (
            <>
              <h2>Already taken</h2>
              <p>
                Score <b>{fmtPct(test.score)}</b> ({test.n_correct}/{test.n_items}) on {fmtDate(test.taken_at)}.
              </p>
            </>
          ) : test.status === "available" ? (
            <>
              <h2>Ready when you are</h2>
              <p className="muted">
                One sitting, no notes, no textbook, no AI. Answer every question and say how sure you are of each. You hand it in once and see only your score.
              </p>
              <div className="actions">
                <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void start(false)}>
                  Start the test
                </button>
              </div>
            </>
          ) : (
            <>
              <h2>Locked</h2>
              <p className="muted">
                {test.available_at
                  ? `This test opens ${fmtDate(test.available_at)}${until ? ` (${until})` : ""}. The wait is deliberate: it measures what you still know later, not what is fresh.`
                  : "This test opens a set number of days after you mark the chapter's study complete."}
              </p>
              <div className="actions">
                <button className="btn" disabled={busy} onClick={() => setConfirmEarly(true)}>
                  Start early…
                </button>
              </div>
            </>
          )}
          {test.condition && (
            <MoreDetails label="Details">
              <p className="muted small">
                Part of the <Term k="experiment" />: this chapter was {CONDITION_NAME[test.condition] ?? test.condition}.
              </p>
            </MoreDetails>
          )}
        </div>
        {confirmEarly && (
          <Modal title="Start this unseen test early?" onClose={() => setConfirmEarly(false)}>
            <p>
              An unseen test can be taken only once. Taken before the wait is over, it measures fresh memory rather than what lasts, so its score will not be comparable with
              tests taken on time.
            </p>
            <div className="actions actions-end">
              <button className="btn btn-primary" onClick={() => setConfirmEarly(false)}>
                Wait
              </button>
              <button className="btn btn-danger" disabled={busy} onClick={() => void start(true)}>
                Start early anyway
              </button>
            </div>
          </Modal>
        )}
      </div>
    );
  }

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      {heading}
      <TestForm testId={id} sessionId={run.session_id} items={run.items} onResult={setResult} />
    </div>
  );
}

function TestForm({ testId, sessionId, items, onResult }: { testId: number; sessionId: number; items: ItemView[]; onResult: (r: TestResult) => void }) {
  const [drafts, setDrafts] = useState<Record<number, Draft>>(() =>
    Object.fromEntries(items.map((it) => [it.item_id, { text: "", choice: null, confidence: null, ms: 0 }])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const timer = useActiveTimer();
  useNow(true);
  // Time on each item = time with keyboard focus inside its card.
  const focus = useRef<{ id: number; since: number } | null>(null);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  const patch = (id: number, p: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...d[id], ...p } }));
  const leave = () => {
    const f = focus.current;
    if (!f) return;
    const spent = performance.now() - f.since;
    setDrafts((d) => ({ ...d, [f.id]: { ...d[f.id], ms: d[f.id].ms + spent } }));
    focus.current = null;
  };
  const enter = (id: number) => {
    if (focus.current?.id === id) return;
    leave();
    focus.current = { id, since: performance.now() };
  };

  const isAnswered = (it: ItemView) => {
    const d = drafts[it.item_id];
    return it.kind === "choice" ? d.choice !== null : d.text.trim().length > 0;
  };
  const unanswered = items.filter((it) => !isAnswered(it)).length;
  const noConfidence = items.filter((it) => isAnswered(it) && drafts[it.item_id].confidence === null).length;

  const submit = async () => {
    leave();
    setBusy(true);
    setError(null);
    const answers: TestAnswer[] = items.map((it) => {
      const d = drafts[it.item_id];
      return {
        item_id: it.item_id,
        ...(it.kind === "choice" ? (d.choice !== null ? { choice_index: d.choice } : {}) : d.text.trim() ? { text: d.text.trim() } : {}),
        confidence: d.confidence ?? 1,
        latency_ms: Math.round(d.ms),
      };
    });
    try {
      onResult(await api.submitTest(testId, { session_id: sessionId, seconds: Math.round(timer.read()), answers }));
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(errText(e));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="note">
        <span>No notes, no textbook, no AI. Hand it in once at the end.</span>
        <span className="countdown">{fmtClock(timer.read())}</span>
      </div>
      <div className="card">
        {items.map((it, i) => {
          const d = drafts[it.item_id];
          return (
            <div className="test-item" key={it.item_id} onFocusCapture={() => enter(it.item_id)} onPointerDownCapture={() => enter(it.item_id)}>
              <div className="test-num">
                {i + 1} / {items.length}
              </div>
              <ItemPrompt item={it} showTitle={false} />
              {it.kind === "choice" ? (
                <ChoiceList options={it.options_md ?? []} value={d.choice} onChange={(c) => patch(it.item_id, { choice: c })} disabled={busy} />
              ) : (
                <div style={{ marginTop: 14 }}>
                  <AnswerInput spec={it.answer} value={d.text} onChange={(v) => patch(it.item_id, { text: v })} disabled={busy} />
                </div>
              )}
              <ConfidenceTap value={d.confidence} onChange={(c) => patch(it.item_id, { confidence: c })} disabled={busy} hotkeys={false} />
            </div>
          );
        })}
        {error && <div className="field-error">{error}</div>}
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy} onClick={() => (unanswered > 0 || noConfidence > 0 ? setConfirm(true) : void submit())}>
            Submit test
          </button>
          <span className="muted small">
            {unanswered > 0 ? `${unanswered} unanswered` : "All questions answered"}
            {noConfidence > 0 ? ` · ${noConfidence} without how sure you are` : ""}
          </span>
        </div>
      </div>
      {confirm && (
        <Modal title="Submit with gaps?" onClose={() => setConfirm(false)}>
          <p>
            {unanswered > 0 && `${unanswered} ${unanswered === 1 ? "question is" : "questions are"} unanswered and will count as wrong. `}
            {noConfidence > 0 && `${noConfidence} ${noConfidence === 1 ? "answer does" : "answers do"} not say how sure you are; they will be recorded as “unsure”. `}
            An unseen test can be handed in only once.
          </p>
          <div className="actions actions-end">
            <button className="btn btn-primary" onClick={() => setConfirm(false)}>
              Keep working
            </button>
            <button className="btn" disabled={busy} onClick={() => void submit()}>
              Submit anyway
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
