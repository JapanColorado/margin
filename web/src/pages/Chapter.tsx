import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, ChapterDetail, SealedTestSummary } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { waitingFor } from "../components/bookState";
import { Term } from "../components/help";
import { chapterList } from "../components/MarkRead";
import { errText, fmtDate, fmtMinutes, fmtPct, fmtUntil, plural } from "../lib/format";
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

  // Its arm in a running experiment: reading only means read in the Reader with no questions.
  const readingOnly = c.condition === "baseline";
  const inExperiment = c.placement?.excluded_reason === "experiment" || c.condition !== null;
  // Not open to read yet: it comes after chapters on the map not read yet (it can be read all the same).
  const after = waitingFor(c);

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
          {after.length > 0 && (
            <p className="muted chapter-sub" data-testid="chapter-after">
              Comes after {chapterList(after)}, not read yet.
            </p>
          )}
          {(readingOnly || c.study.completed_at) && (
            <p className="muted chapter-sub">
              {readingOnly && (
                <Badge>
                  <Term k="reading_only" />
                </Badge>
              )}
              {c.study.completed_at && <span>reading completed {fmtDate(c.study.completed_at)}</span>}
            </p>
          )}
        </div>
        {(c.stage0.status === "ready" || !inExperiment) && (
          <div data-testid="chapter-read">
            <Link className="btn btn-primary btn-large" to={`/chapters/${c.id}/read`}>
              Read the chapter
            </Link>
          </div>
        )}
      </div>

      {error && <ErrorNote error={error} />}

      {c.placement?.check && (
        <p className="note note-info" data-testid="chapter-check">
          <span>
            {c.number !== null ? `Chapter ${c.number}` : "This chapter"} is marked read. <Link to={`/books/${c.book_id}/diagnostic?chapters=${c.id}`}>Check what you already know in it</Link>.
          </span>
        </p>
      )}

      {c.placement?.topup && (
        <p className="note note-info" data-testid="chapter-topup">
          <span>
            {c.number !== null ? `Chapter ${c.number}` : "This chapter"} is ready. <Link to={`/books/${c.book_id}/diagnostic?chapters=${c.id}`}>Check what you already know in it</Link>.
          </span>
        </p>
      )}

      {c.stage0.status !== "ready" ? (
        <div className="card" data-testid="chapter-unprepared">
          <h2>
            {c.stage0.status === "building" ? "Being prepared" : c.stage0.status === "queued" ? "Waiting to prepare" : c.stage0.status === "error" ? "Preparing this chapter failed" : "Not prepared yet"}
          </h2>
          <p className="muted" style={{ marginTop: 8 }}>
            {c.stage0.status === "building"
              ? "Its questions are being written and checked."
              : c.stage0.status === "queued"
                ? "Queued behind other work on this book."
                : "Preparing writes and checks its questions. Uses model time and runs in the background."}
          </p>
          {(c.stage0.status === "none" || c.stage0.status === "error") &&
            (inExperiment ? (
              <p className="small" data-testid="chapter-in-experiment">
                Your experiment prepares it. <Link to={`/books/${c.book_id}/experiment`}>Open the experiment</Link>
              </p>
            ) : (
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => run(() => api.build(c.book_id, { kind: "chapter", chapter_ids: [c.id] }))}>
                  {c.stage0.status === "error" ? "Try again" : "Prepare this chapter"}
                </button>
              </div>
            ))}
        </div>
      ) : readingOnly ? (
        <>
          <div className="card" data-testid="chapter-reading-only">
            <p className="muted" style={{ marginTop: 0 }}>
              In your experiment, its questions and practice are off. Make no cards on it and do not study it elsewhere until its last unseen test.{" "}
              <Link to={`/books/${c.book_id}/experiment`}>Open the experiment</Link>
            </p>
            <ChapterNumbers chapter={c} />
          </div>
          <CompletePanel chapter={c} busy={busy} run={run} />
        </>
      ) : (
        <>
          <div className="card">
            <ConceptList chapter={c} />
            <ChapterNumbers chapter={c} />
          </div>
          <CompletePanel chapter={c} busy={busy} run={run} />
        </>
      )}

      <SealedTests tests={c.sealed_tests} completed={!!c.study.completed_at} untilRead={c.condition === null} />
    </div>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

type ConceptStatus = "known" | "read" | "unread";

/**
 * The chapter's concepts as a status list: known, read, or not read yet. What to do with each is
 * in its right-click menu (a long press on a phone): a concept read or known, with practice
 * problems, can be practised, argued over with the apprentice, or tried in a mission; any can be
 * read in the section of the book that introduces it, or found on the concept map.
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
          {c.concepts.map((k, i) => (
            <ConceptRow key={k.node_id} chapter={c} concept={k} index={i} status={status(k)} unit={unitOf(k.node_id)} />
          ))}
        </ol>
      )}
    </>
  );
}

/** One concept: its name, what it is, and its status; the rest is in its menu. */
function ConceptRow({ chapter: c, concept: k, index, status: st, unit }: { chapter: ChapterDetail; concept: ChapterDetail["concepts"][number]; index: number; status: ConceptStatus; unit: { id: number } | null }) {
  const navigate = useNavigate();
  const practised = st !== "unread" && k.n_variants > 0;
  const menu = useContextMenu(
    () => [
      practised && { label: "Practise this concept", onSelect: () => navigate(`/practice?node=${k.node_id}`), testid: "concept-practise" },
      practised && { label: "Argue with the apprentice", onSelect: () => navigate(`/concepts/${k.node_id}/apprentice`), testid: "concept-apprentice" },
      practised && { label: "Try a mission", onSelect: () => navigate(`/concepts/${k.node_id}/mission`), testid: "concept-mission" },
      "-",
      unit && { label: "Read its section", onSelect: () => navigate(`/read/${unit.id}`), testid: "concept-read" },
      { label: "Show on the concept map", onSelect: () => navigate(`/books/${c.book_id}/graph?chapter=${c.id}&node=${k.node_id}`) },
    ],
    { title: k.name },
  );
  return (
    <li data-node={k.node_id} data-status={st} {...menu}>
      <span className="concept-idx">{index + 1}</span>
      <div>
        <div className="concept-name">{k.name}</div>
        <div className="concept-desc">{k.description}</div>
      </div>
      <div className="concept-side">
        {st === "known" ? <Badge tone="ok">known</Badge> : st === "read" ? <Badge tone="info">read</Badge> : <Badge>not read yet</Badge>}
      </div>
    </li>
  );
}

/** Pages, counts and time spent, under the concepts (each concept's own time is in its row). */
function ChapterNumbers({ chapter: c }: { chapter: ChapterDetail }) {
  return (
    <div className="block chapter-numbers" data-testid="chapter-numbers">
      <dl className="kv">
        <dt>Pages</dt>
        <dd>
          {c.page_start}–{c.page_end}
        </dd>
        {(c.stage0.n_items > 0 || c.stage0.n_rejected > 0) && (
          <>
            <dt>Questions</dt>
            <dd>
              {c.stage0.n_items}
              {c.stage0.n_rejected > 0 && <span className="muted"> · {c.stage0.n_rejected} turned down</span>}
            </dd>
          </>
        )}
        <dt>Time studied</dt>
        <dd>{c.study.total_seconds > 0 ? fmtMinutes(Math.max(1, Math.round(c.study.total_seconds / 60))) : "–"}</dd>
        {c.placement && (
          <>
            <dt>
              <Term k="placement">Placement quiz</Term>
            </dt>
            <dd data-testid="chapter-placement">
              {c.placement.status === "excluded"
                ? c.placement.excluded_reason === "experiment"
                  ? "not in it (experiment)"
                  : "not in it"
                : c.placement.status === "taken"
                  ? "taken"
                  : c.placement.status === "ready"
                    ? "ready"
                    : "no questions yet"}
            </dd>
          </>
        )}
        {c.condition === "margin" && (
          <>
            <dt>Experiment</dt>
            <dd>read with Margin</dd>
          </>
        )}
      </dl>
    </div>
  );
}

/**
 * Finished reading? Only on a chapter of a self-experiment, whose arm decides when its reading is
 * complete: any other Study chapter is complete once every section of it is read.
 */
function CompletePanel({ chapter: c, busy, run }: { chapter: ChapterDetail; busy: boolean; run: Run }) {
  if (c.study.completed_at || c.condition === null) return null;
  return (
    <div className="card card-flat chapter-complete">
      <div>
        <h3>Finished reading?</h3>
        <p className="muted small">
          Stops its study clock; its <Term k="unseen_test">unseen tests</Term> open after a delay.
        </p>
      </div>
      <button className="btn" disabled={busy} onClick={() => run(() => api.studyComplete(c.id))}>
        Mark reading complete
      </button>
    </div>
  );
}

const TEST_STATUS: Record<SealedTestSummary["status"], string> = { taken: "taken", available: "ready to take", locked: "not open yet" };

/** `untilRead`: a test not open yet opens once the chapter is read (not one of a self-experiment, which is marked complete by hand). */
function SealedTests({ tests, completed, untilRead }: { tests: SealedTestSummary[]; completed: boolean; untilRead: boolean }) {
  const now = useNow(tests.some((t) => t.status === "locked" && !!t.available_at), 30_000);
  if (!tests.length) return null;
  return (
    <div className="card" data-testid="chapter-tests">
      <h2>Unseen tests</h2>
      <table className="stack chapter-tests">
        <tbody>
          {tests.map((t) => (
            <ChapterTestRow key={t.id} test={t} completed={completed} untilRead={untilRead} now={now} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A test: its name (opening it, until taken), where it stands, and Take test once it is ready; its menu has Take test or Details. */
function ChapterTestRow({ test: t, completed, untilRead, now }: { test: SealedTestSummary; completed: boolean; untilRead: boolean; now: number }) {
  const navigate = useNavigate();
  const to = `/tests/${t.id}`;
  const menu = useContextMenu(() => [t.status !== "taken" && { label: t.status === "available" ? "Take test" : "Details", onSelect: () => navigate(to) }], { title: t.label });
  return (
    <tr data-test-id={t.id} {...menu}>
      <td className="stack-head">
        <span>
          {t.status === "taken" ? <b>{t.label}</b> : <Link to={to}><b>{t.label}</b></Link>}&nbsp;<span className="muted">· {plural(t.n_items, "question")}</span>
        </span>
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
        ) : t.available_at || completed ? (
          <span className="muted">{t.available_at ? `opens ${fmtDate(t.available_at)} (${fmtUntil(t.available_at, now) || "now"})` : TEST_STATUS.locked}</span>
        ) : untilRead ? (
          <span className="muted">opens once the chapter is read</span>
        ) : null}
      </td>
      <td className="right">
        {t.status === "available" && (
          <Link className="btn btn-small btn-primary" to={to}>
            Take test
          </Link>
        )}
      </td>
    </tr>
  );
}
