import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ChapterDetail, SealedTestSummary } from "../api";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { errText, fmtDate, fmtDuration, fmtPct, fmtUntil, plural } from "../lib/format";
import { useAsync, useInterval, useNow } from "../lib/hooks";
import "../styles/library.css";

export function ChapterPage() {
  const id = Number(useParams().id);
  const ch = useAsync(() => api.chapter(id), [id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const building = ch.data?.stage0.status === "building" || ch.data?.stage0.status === "queued";
  useInterval(() => ch.reload(), 3000, building);

  if (ch.loading && !ch.data) return <Spinner />;
  if (ch.error || !ch.data) return <ErrorNote error={ch.error ?? "Chapter not found"} onRetry={ch.reload} />;
  const c = ch.data;

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      ch.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const baseline = c.condition === "baseline";

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${c.book_id}`}>{c.book_title}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>
            {c.number !== null ? `${c.number}. ` : ""}
            {c.title}
          </h1>
          {(baseline || c.study.completed_at) && (
            <p className="muted chapter-sub">
              {baseline && (
                <Badge>
                  <Term k="textbook_only" />
                </Badge>
              )}
              {c.study.completed_at && <span>reading completed {fmtDate(c.study.completed_at)}</span>}
            </p>
          )}
        </div>
      </div>
      <ScreenIntro id="chapter" title="One chapter of your book">
        <p>
          Here you can <Term k="read_book">read the chapter</Term> in the book's own words, a section at a time. Questions sit between the paragraphs, and the text goes on once you
          answer. Below, each of its <Term k="concept">concepts</Term> says whether you know it, have read it, or have not read it yet. One you have read can be practised, argued over
          with <Term k="spot_mistake">the apprentice</Term>, or tried in a <Term k="apply">mission</Term>; one you have not opens the section that introduces it.
        </p>
        <p>
          When you feel ready to be tested, mark its reading complete. Its <Term k="unseen_test">unseen tests</Term> open some days later and show how much stayed with you.
        </p>
      </ScreenIntro>

      {error && <ErrorNote error={error} />}

      {!baseline && (
        <div className="card" data-testid="chapter-read">
          <div className="card-head">
            <div>
              <h2>Read the chapter</h2>
              <div className="muted small">The book's own text, a section at a time, with questions as you go.</div>
            </div>
            <Link className="btn btn-primary btn-large" to={`/chapters/${c.id}/read`}>
              Read the chapter
            </Link>
          </div>
        </div>
      )}

      {c.placement?.topup && (
        <p className="note note-info" data-testid="chapter-topup">
          <span>
            {c.number !== null ? `Chapter ${c.number}` : "This chapter"} is ready. <Link to={`/books/${c.book_id}/diagnostic?chapters=${c.id}`}>Check what you already know in it</Link>,
            so you are not taught it again.
          </span>
        </p>
      )}

      {c.stage0.status !== "ready" ? (
        <div className="card" data-testid="chapter-unprepared">
          <h2>
            {c.stage0.status === "building" ? "Being prepared" : c.stage0.status === "queued" ? "Waiting to prepare" : c.stage0.status === "error" ? "Preparing this chapter failed" : "Not prepared yet"}
          </h2>
          <p className="muted" style={{ marginTop: 8 }}>
            {c.stage0.status === "building" ? (
              "Its questions are being written and checked. The concepts appear here once they pass."
            ) : c.stage0.status === "queued" ? (
              "It is queued behind other work on this book, and starts by itself. Nothing more to do here."
            ) : (
              <>
                This chapter has to be <Term k="prepared" /> before you can study it. Preparing writes and checks its questions
                {c.placement?.status === "excluded" ? "" : ", with its placement questions"}. It uses model time and runs in the background, so you can leave this page.
              </>
            )}
          </p>
          {(c.stage0.status === "none" || c.stage0.status === "error") && (
            <>
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => run(() => api.build(c.book_id, { kind: "chapter", chapter_ids: [c.id] }))}>
                  {c.stage0.status === "error" ? "Try again" : "Prepare this chapter"}
                </button>
              </div>
              <div className="block" data-testid="experiment-options">
                <p className="muted small" style={{ marginTop: 0 }}>
                  For the <Term k="experiment" />, you can study this chapter from the book alone instead. Margin then prepares only its unseen tests, and you time your own reading.
                </p>
                <button className="btn" disabled={busy} onClick={() => run(() => api.build(c.book_id, { kind: "chapter", chapter_ids: [c.id], baseline: true }))}>
                  Prepare as textbook only
                </button>
              </div>
            </>
          )}
        </div>
      ) : baseline ? (
        <BaselinePanel chapter={c} busy={busy} run={run} />
      ) : (
        <>
          <div className="card">
            <ConceptList chapter={c} />
            <ChapterNumbers chapter={c} />
          </div>
          <CompletePanel chapter={c} busy={busy} run={run} />
        </>
      )}

      <SealedTests tests={c.sealed_tests} completed={!!c.study.completed_at} />
    </div>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

type ConceptStatus = "known" | "read" | "unread";

/**
 * The chapter's concepts as a status list: known, read, or not read yet, and what to do with each.
 * A concept read or known, with practice problems, can be practised, argued over with the
 * apprentice, or tried in a mission; one not read yet links to the section of the book that
 * introduces it.
 */
function ConceptList({ chapter: c }: { chapter: ChapterDetail }) {
  const contents = useAsync(() => api.readerContents(c.id), [c.id]);
  // What the learner model holds about each concept (known: placed or learned well enough).
  const graph = useAsync(() => api.graph(c.book_id), [c.book_id]);
  const stateOf = new Map((graph.data?.nodes ?? []).map((n) => [n.id, n.state]));
  const status = (k: ChapterDetail["concepts"][number]): ConceptStatus => (stateOf.get(k.node_id) === "cleared" ? "known" : k.studied_at ? "read" : "unread");
  const unitOf = (nodeId: number) => contents.data?.units.find((u) => u.node_ids.includes(nodeId)) ?? null;
  const tally = { known: 0, read: 0, unread: 0 };
  for (const k of c.concepts) tally[status(k)]++;

  return (
    <>
      <div className="card-head">
        <div>
          <h2>Concepts</h2>
          <div className="muted small" data-testid="concept-tally">
            {tally.known} known · {tally.read} read · {tally.unread} not read yet
          </div>
        </div>
        {tally.known + tally.read > 0 && (
          <Link className="btn btn-small" to={`/practice?chapter=${c.id}`} data-testid="practise-chapter">
            Practise this chapter
          </Link>
        )}
      </div>
      {c.concepts.length === 0 ? (
        <p className="muted">No concepts mapped in this chapter yet.</p>
      ) : (
        <ol className="concepts" data-testid="concept-list">
          {c.concepts.map((k, i) => {
            const st = status(k);
            const unit = st === "unread" ? unitOf(k.node_id) : null;
            return (
              <li key={k.node_id} data-node={k.node_id} data-status={st}>
                <span className="concept-idx">{i + 1}</span>
                <div>
                  <div className="concept-name">{k.name}</div>
                  <div className="concept-desc">{k.description}</div>
                  {st !== "unread" && k.n_variants > 0 && (
                    <div className="row concept-actions" data-testid="concept-actions">
                      <Link className="btn btn-small" to={`/practice?node=${k.node_id}`}>
                        Practise this concept
                      </Link>
                      <Link className="btn btn-small btn-ghost" to={`/concepts/${k.node_id}/apprentice`}>
                        Argue with the apprentice
                      </Link>
                      <Link className="btn btn-small btn-ghost" to={`/concepts/${k.node_id}/mission`}>
                        Try a mission
                      </Link>
                    </div>
                  )}
                </div>
                <div className="concept-side">
                  {st === "known" ? (
                    <Badge tone="ok">
                      <Term k="known" />
                    </Badge>
                  ) : st === "read" ? (
                    <Badge tone="info">read</Badge>
                  ) : (
                    <Badge>not read yet</Badge>
                  )}
                  {st !== "unread" ? null : unit ? (
                    <Link className="btn btn-small" to={`/read/${unit.id}`}>
                      Read its section
                    </Link>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

/** Pages, counts and time spent, under the concepts (each concept's own time is in its row). */
function ChapterNumbers({ chapter: c }: { chapter: ChapterDetail }) {
  return (
    <div className="block" data-testid="chapter-numbers">
      <div className="block-label">About this chapter</div>
      <dl className="kv">
        <dt>Pages</dt>
        <dd>
          {c.page_start}–{c.page_end}
        </dd>
        <dt>Questions</dt>
        <dd>
          {plural(c.stage0.n_items, "checked question")}
          {c.stage0.n_rejected > 0 && <span className="muted"> · {c.stage0.n_rejected} turned down by the checker</span>}
        </dd>
        <dt>Time studied</dt>
        <dd>{fmtDuration(c.study.total_seconds)} of active time</dd>
        {c.placement && (
          <>
            <dt>
              <Term k="placement">Placement quiz</Term>
            </dt>
            <dd data-testid="chapter-placement">
              {c.placement.status === "excluded"
                ? c.placement.excluded_reason === "experiment"
                  ? "not in it (part of the experiment)"
                  : "not in it"
                : c.placement.status === "taken"
                  ? "in it, taken"
                  : c.placement.status === "ready"
                    ? "in it"
                    : "no placement questions yet"}
            </dd>
          </>
        )}
        {c.condition && (
          <>
            <dt>
              <Term k="experiment">Experiment</Term>
            </dt>
            <dd>{c.condition === "baseline" ? "read from the textbook only" : "studied with Margin"}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

function CompletePanel({ chapter: c, busy, run }: { chapter: ChapterDetail; busy: boolean; run: Run }) {
  if (c.study.completed_at) return null;
  return (
    <div className="card card-flat">
      <h3>Finished reading this chapter?</h3>
      <p className="muted">
        Mark it complete when you feel ready to be tested. That stops the chapter’s study clock, and its <Term k="unseen_test">unseen tests</Term> open after a delay.
        <Hint text="Use the same rule for every chapter, whether you study it with Margin or from the textbook, so the experiment compares like with like." label="Why it matters for the experiment" />
      </p>
      <button className="btn" disabled={busy} onClick={() => run(() => api.studyComplete(c.id))}>
        Mark reading complete
      </button>
    </div>
  );
}

function BaselinePanel({ chapter: c, busy, run }: { chapter: ChapterDetail; busy: boolean; run: Run }) {
  const running = c.study.running_since;
  const now = useNow(!!running);
  const live = running ? Math.max(0, (now - new Date(running).getTime()) / 1000) : 0;
  const total = c.study.total_seconds + live;
  return (
    <>
      <div className="card">
        <h2>Study this chapter from the textbook</h2>
        <p className="muted">
          This chapter is <Term k="textbook_only" /> in your <Term k="experiment" />. Study it the way you normally would (read it, work the end-of-chapter problems, test yourself)
          without Margin or any AI. Run the timer while you study, so its time can be compared with chapters studied in Margin.
        </p>
        <div className="row row-between" style={{ marginTop: 12 }}>
          <div>
            <div className="timer-big" data-testid="baseline-timer">
              {fmtDuration(total)}
            </div>
            <div className="muted small">{running ? "Timer running" : "Timer stopped"}</div>
          </div>
          {!c.study.completed_at &&
            (running ? (
              <button className="btn btn-large" disabled={busy} onClick={() => run(() => api.timer(c.id, "stop"))}>
                Stop timer
              </button>
            ) : (
              <button className="btn btn-primary btn-large" disabled={busy} onClick={() => run(() => api.timer(c.id, "start"))}>
                Start timer
              </button>
            ))}
        </div>
        <div className="block">
          <div className="block-label">About this chapter</div>
          <dl className="kv">
            <dt>Pages</dt>
            <dd>
              {c.page_start}–{c.page_end}
            </dd>
            <dt>Unseen-test questions</dt>
            <dd>{c.stage0.n_items}</dd>
          </dl>
        </div>
      </div>
      <CompletePanel chapter={c} busy={busy} run={run} />
    </>
  );
}

const TEST_STATUS: Record<SealedTestSummary["status"], string> = { taken: "taken", available: "ready to take", locked: "not open yet" };

function SealedTests({ tests, completed }: { tests: SealedTestSummary[]; completed: boolean }) {
  const now = useNow(tests.some((t) => t.status === "locked" && !!t.available_at), 30_000);
  if (!tests.length) return null;
  return (
    <div className="card" data-testid="chapter-tests">
      <h2>
        <Term k="unseen_test">Unseen tests</Term>
      </h2>
      <p className="muted small">Questions kept out of practice, to measure what stayed with you. You see only your score.</p>
      <table className="stack">
        <tbody>
          {tests.map((t) => (
            <tr key={t.id}>
              <td className="stack-head">
                <b>{t.label}</b>&nbsp;<span className="muted">· {plural(t.n_items, "question")}</span>
              </td>
              <td className="stack-wide">
                {t.status === "taken" ? (
                  <>
                    <Badge tone="ok">{TEST_STATUS.taken}</Badge> <b>{fmtPct(t.score)}</b>{" "}
                    <span className="muted">
                      ({t.n_correct}/{t.n_items}) · {fmtDate(t.taken_at)}
                    </span>
                  </>
                ) : t.status === "available" ? (
                  <Badge tone="info">{TEST_STATUS.available}</Badge>
                ) : (
                  <span className="muted">
                    <Badge>{TEST_STATUS.locked}</Badge>{" "}
                    {t.available_at ? `opens ${fmtDate(t.available_at)} (${fmtUntil(t.available_at, now) || "now"})` : completed ? "" : "opens after reading is marked complete"}
                  </span>
                )}
              </td>
              <td className="right">
                {t.status !== "taken" && (
                  <Link className={`btn btn-small${t.status === "available" ? " btn-primary" : ""}`} to={`/tests/${t.id}`}>
                    {t.status === "available" ? "Take test" : "Details"}
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
