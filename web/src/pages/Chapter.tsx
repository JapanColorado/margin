import { Link, useNavigate, useParams } from "react-router-dom";
import { api, ChapterDetail, SealedTestSummary } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { waitingFor } from "../components/bookState";
import { Term } from "../components/help";
import { chapterList } from "../components/MarkRead";
import { fmtDate, fmtMinutes, fmtPct, fmtUntil, plural } from "../lib/format";
import { useAsync, useInterval, useNow } from "../lib/hooks";
import "../styles/library.css";

export function ChapterPage() {
  const id = Number(useParams().id);
  const ch = useAsync(() => api.chapter(id), [id]);
  const building = ch.data?.stage0.status === "building";
  useInterval(() => ch.reload(), 3000, building);

  if (ch.loading && !ch.data) return <Spinner />;
  if (ch.error || !ch.data) return <ErrorNote error={ch.error ?? "Chapter not found"} onRetry={ch.reload} />;
  const c = ch.data;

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
          {c.study.completed_at && (
            <p className="muted chapter-sub">
              <span>reading completed {fmtDate(c.study.completed_at)}</span>
            </p>
          )}
        </div>
        <div data-testid="chapter-read">
          <Link className="btn btn-primary btn-large" to={`/chapters/${c.id}/read`}>
            Read the chapter
          </Link>
        </div>
      </div>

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
          <h2>{c.stage0.status === "building" ? "Being prepared" : c.stage0.status === "error" ? "Preparing this chapter failed" : "Not prepared yet"}</h2>
          <p className="muted" style={{ marginTop: 8 }}>
            {c.stage0.status === "building" ? "Its questions are being written and checked." : "Its questions are written as your reading reaches it."}
          </p>
        </div>
      ) : (
        <div className="card">
          <ConceptList chapter={c} />
          <ChapterNumbers chapter={c} />
        </div>
      )}

      <SealedTests tests={c.sealed_tests} completed={!!c.study.completed_at} />
    </div>
  );
}

type ConceptStatus = "known" | "read" | "unread";

/** The chapter's concepts as a status list: known, read, or not read yet. */
function ConceptList({ chapter: c }: { chapter: ChapterDetail }) {
  // What the learner model holds about each concept (known: placed or learned well enough).
  const graph = useAsync(() => api.graph(c.book_id), [c.book_id]);
  const stateOf = new Map((graph.data?.nodes ?? []).map((n) => [n.id, n.state]));
  const status = (k: ChapterDetail["concepts"][number]): ConceptStatus => (stateOf.get(k.node_id) === "cleared" ? "known" : k.studied_at ? "read" : "unread");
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
            <ConceptRow key={k.node_id} concept={k} index={i} status={status(k)} />
          ))}
        </ol>
      )}
    </>
  );
}

/** One concept: its name, what it is, and its status. */
function ConceptRow({ concept: k, index, status: st }: { concept: ChapterDetail["concepts"][number]; index: number; status: ConceptStatus }) {
  return (
    <li data-node={k.node_id} data-status={st}>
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
                ? "not in it"
                : c.placement.status === "taken"
                  ? "taken"
                  : c.placement.status === "ready"
                    ? "ready"
                    : "no questions yet"}
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

const TEST_STATUS: Record<SealedTestSummary["status"], string> = { taken: "taken", available: "ready to take", locked: "not open yet" };

/** The chapter's unseen tests; one not open yet opens once the chapter is read. */
function SealedTests({ tests, completed }: { tests: SealedTestSummary[]; completed: boolean }) {
  const now = useNow(tests.some((t) => t.status === "locked" && !!t.available_at), 30_000);
  if (!tests.length) return null;
  return (
    <div className="card" data-testid="chapter-tests">
      <h2>Unseen tests</h2>
      <table className="stack chapter-tests">
        <tbody>
          {tests.map((t) => (
            <ChapterTestRow key={t.id} test={t} completed={completed} now={now} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A test: its name (opening it, until taken), where it stands, and Take test once it is ready; its menu has Take test or Details. */
function ChapterTestRow({ test: t, completed, now }: { test: SealedTestSummary; completed: boolean; now: number }) {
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
        ) : (
          <span className="muted">opens once the chapter is read</span>
        )}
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
