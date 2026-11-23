import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, Confidence, DiagnosticNext, DiagnosticProgress, MasteryState } from "../api";
import { AnswerInput, ChoiceList, ConfidenceTap, ErrorNote, ItemPrompt, Spinner, Stat } from "../components/controls";
import { errText, fmtClock } from "../lib/format";
import { useAsync, useKey, useNow } from "../lib/hooks";

const STATES: MasteryState[] = ["cleared", "borderline", "not_mastered", "unknown"];
const LABEL: Record<MasteryState, string> = { cleared: "cleared", borderline: "borderline", not_mastered: "not mastered", unknown: "unknown" };

export function DiagnosticPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const latest = useAsync(() => api.latestDiagnostic(bookId), [bookId]);
  const [progress, setProgress] = useState<DiagnosticProgress | null>(null);
  const [finish, setFinish] = useState<{ progress: DiagnosticProgress; check_test_id: number | null } | null>(null);
  const [budget, setBudget] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      setFinish(null);
      setProgress(await api.startDiagnostic(bookId, { time_budget_min: budget }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <>
      <div className="crumbs">
        <Link to="/">Library</Link> / {book.data?.title ?? "Book"}
      </div>
      <div className="page-head">
        <div>
          <h1>Diagnostic</h1>
          <p className="muted">
            Each question is chosen to tell the most about the whole map: getting an advanced idea right also clears what it depends on. There is no right-or-wrong
            feedback here, on purpose.
          </p>
        </div>
      </div>
    </>
  );

  if ((latest.loading && !latest.data) || (book.loading && !book.data)) {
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
        <Summary bookId={bookId} progress={finish.progress} checkTestId={finish.check_test_id} onRestart={() => setFinish(null)} />
      </div>
    );
  }

  const running = progress ?? (latest.data && latest.data.status === "running" ? latest.data : null);
  if (running && progress) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        {head}
        <Runner key={running.run_id} initial={running} onFinished={setFinish} />
      </div>
    );
  }

  const bankReady = book.data?.diagnostic_bank.status === "ready";
  const prior = latest.data;

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      {head}
      {error && <ErrorNote error={error} />}
      {!bankReady && (
        <div className="note note-warn">
          <span>
            The diagnostic item bank for this book is not built yet. Build the knowledge graph and then the bank from the <Link to="/">library</Link>.
          </span>
        </div>
      )}
      {prior && prior.status === "running" && (
        <div className="card">
          <h2>A diagnostic is in progress</h2>
          <p className="muted">
            {prior.n_answered} answered, {fmtClock(prior.elapsed_seconds)} used of {fmtClock(prior.time_budget_seconds)}.
          </p>
          <div className="actions">
            <button className="btn btn-primary btn-large" onClick={() => setProgress(prior)}>
              Resume
            </button>
          </div>
        </div>
      )}
      {prior && prior.status === "finished" && (
        <div className="card">
          <h2>Last diagnostic</h2>
          <StateSummary progress={prior} />
          <div className="actions">
            <Link className="btn" to={`/books/${bookId}/graph`}>
              Open the map
            </Link>
          </div>
        </div>
      )}
      <div className="card">
        <h2>{prior ? "Run a new diagnostic" : "Start the diagnostic"}</h2>
        <p className="muted">
          Answer without notes or tools. If you do not know, say so — “I don't know” is more informative than a guess, and guessing right only makes the map wrong about
          you.
        </p>
        <label className="field" style={{ maxWidth: 260 }}>
          <span>Time budget</span>
          <select className="input" value={budget} onChange={(e) => setBudget(Number(e.target.value))}>
            {[10, 20, 30, 40].map((m) => (
              <option key={m} value={m}>
                {m} minutes
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy || !bankReady} onClick={() => void start()}>
            Begin
          </button>
        </div>
      </div>
    </div>
  );
}

function StateSummary({ progress }: { progress: DiagnosticProgress }) {
  const total = STATES.reduce((s, k) => s + (progress.counts[k] ?? 0), 0) || 1;
  return (
    <>
      <div className="state-bar" aria-hidden="true">
        {STATES.map((s) => (
          <span key={s} className={`state-${s}`} style={{ width: `${((progress.counts[s] ?? 0) / total) * 100}%` }} />
        ))}
      </div>
      <div className="state-legend">
        {STATES.map((s) => (
          <span key={s}>
            <i className={`legend-dot state-${s}`} />
            {LABEL[s]} <b>{progress.counts[s] ?? 0}</b>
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
  const answered = isChoice ? choice !== null : text.trim().length > 0;

  const send = async (dontKnow: boolean) => {
    if (!item || busy) return;
    if (!dontKnow) {
      if (!answered) {
        setFieldError(isChoice ? "Pick an option, or say you don't know." : "Enter an answer, or say you don't know.");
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
        ...(dontKnow ? { dont_know: true } : isChoice ? { choice_index: choice as number } : { text: text.trim() }),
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

  useKey((e) => e.key === "Enter" && void send(false), [item, text, choice, confidence, busy]);

  const overBudget = elapsed >= progress.time_budget_seconds;

  return (
    <>
      <div className="stats">
        <Stat label={`answered (max ${progress.max_items})`} value={progress.n_answered} sub={progress.expected_remaining > 0 ? `about ${progress.expected_remaining} to go` : undefined} />
        <Stat label={`of ${fmtClock(progress.time_budget_seconds)} budget`} value={fmtClock(elapsed)} sub={overBudget ? "budget reached — finish when ready" : undefined} />
        <div className="stat" style={{ gridColumn: "span 2" }}>
          <div className="stat-label" style={{ marginBottom: 8 }}>
            Current picture of the map
          </div>
          <StateSummary progress={progress} />
        </div>
      </div>

      {error && <ErrorNote error={error} onRetry={() => void load()} />}

      {loading && !item ? (
        <Spinner label="Choosing the most informative question…" />
      ) : item ? (
        <div className="card" data-diagnostic-item={item.item_id}>
          <ItemPrompt item={item} showTitle={false} />
          <div className="commit">
            {isChoice ? (
              <ChoiceList options={item.options_md ?? []} value={choice} onChange={setChoice} disabled={busy} />
            ) : (
              <AnswerInput
                spec={item.answer}
                value={text}
                onChange={(v) => {
                  setText(v);
                  setFieldError(null);
                }}
                onEnter={() => void send(false)}
                error={isChoice ? null : fieldError}
                disabled={busy}
                autoFocus
              />
            )}
            {isChoice && fieldError && <div className="field-error">{fieldError}</div>}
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

function Summary({
  bookId,
  progress,
  checkTestId,
  onRestart,
}: {
  bookId: number;
  progress: DiagnosticProgress;
  checkTestId: number | null;
  onRestart: () => void;
}) {
  return (
    <div className="card" data-testid="diagnostic-summary">
      <h2>Diagnostic finished</h2>
      <p className="muted">
        {progress.n_answered} questions in {fmtClock(progress.elapsed_seconds)}. The estimates are now on the map.
      </p>
      <StateSummary progress={progress} />
      <p style={{ marginTop: 14 }}>
        <b>{progress.counts.cleared ?? 0}</b> concepts were cleared without studying them. That claim is checkable:{" "}
        {checkTestId !== null
          ? "a sealed check quiz samples the cleared concepts with items you have not seen. If you pass it, the diagnostic can be trusted to skip them."
          : "no check quiz could be built (no cleared concepts with a spare sealed item)."}
      </p>
      <div className="actions">
        <Link className="btn btn-primary" to={`/books/${bookId}/graph`}>
          Open the map
        </Link>
        {checkTestId !== null && (
          <Link className="btn" to={`/tests/${checkTestId}`}>
            Take the diagnostic check
          </Link>
        )}
        <button className="btn btn-ghost" onClick={onRestart}>
          Back
        </button>
      </div>
    </div>
  );
}
