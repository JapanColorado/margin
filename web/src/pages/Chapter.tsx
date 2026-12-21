// /chapters/:id — the chapter's one page: a short Summary (its learning targets: its concepts, each
// known / shaky / not seen yet) and then its sections in order. Start or Continue reading is the
// main action, Practise this chapter beside it. A section's right-click menu (a long press on a
// phone) has Open and Mark read or, once read, Mark unread (components/MarkRead.tsx), which act at
// once. A chapter that comes after one not read yet on the map says so in place of the reading
// button; its sections open all the same. A chapter whose text is not cut into sections yet starts
// a job for it (`job_id` of GET /chapters/{id}/reader); the page waits for it. A Read-only book's
// chapter has no Summary. (/chapters/:id/read, the old sections page, redirects here.) Without
// the server the page is the chapter as last seen (components/LastSeen.tsx): nothing is marked, and
// only the sections kept on this device for offline reading open.
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, type ChapterDetail, type ReaderContents } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { OfflineLine, useLastSeen, useOpenable } from "../components/LastSeen";
import { chapterList, doneText, MarkReport, markNow } from "../components/MarkRead";
import { STATUS_NAME } from "../lib/glossary";
import { errText, fmtDay, fmtMinutes } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { OfflineMode } from "../lib/mode";
import { unitFacts } from "../reader/UnitView";
import "../styles/library.css";
import "../styles/reader.css";

export function ChapterPage() {
  const id = Number(useParams().id);
  const ch = useAsync(() => api.chapter(id), [id]);
  const contents = useAsync(() => api.readerContents(id), [id]);
  const preparing = !!contents.data && contents.data.units.length === 0 && contents.data.job_id !== null;
  const { offline, since } = useLastSeen(() => (ch.reload(), contents.reload()), ch, contents);
  const openable = useOpenable(offline);
  useInterval(() => contents.reload(), 3000, preparing && !offline);
  const [marked, setMarked] = useState<string | null>(null);
  const [markError, setMarkError] = useState<string | null>(null);
  const onMarked = (m: MarkReport) => {
    setMarked(doneText(m));
    setMarkError(null);
    contents.reload();
    ch.reload();
  };
  const onMarkError = (message: string) => {
    setMarked(null);
    setMarkError(message);
  };

  if ((ch.loading && !ch.data) || (contents.loading && !contents.data)) return <Spinner label="Loading the chapter…" />;
  if ((ch.error && !(offline && ch.data)) || !ch.data) return <ErrorNote error={ch.error ?? "Chapter not found"} onRetry={ch.reload} />;
  if ((contents.error && !(offline && contents.data)) || !contents.data) return <ErrorNote error={contents.error ?? "Chapter not found"} onRetry={contents.reload} />;
  const c = ch.data;
  const r = contents.data;
  const next = r.units.find((u) => u.read_at === null && !u.passed_over);
  const after = r.after ?? [];
  const nRead = r.units.filter((u) => u.read_at).length;
  const minutes = c.study.total_seconds > 0 ? Math.max(1, Math.round(c.study.total_seconds / 60)) : 0;
  // Practice has something here once a concept is read or known.
  const practisable = !r.plain && c.concepts.some((k) => k.studied_at || k.state === "cleared");
  const quizWaiting = !r.plain && !!(c.placement?.check || c.placement?.topup);
  const facts = [r.units.length > 0 && `${nRead} of ${r.units.length} sections read`, minutes > 0 && fmtMinutes(minutes)].filter(Boolean).join(" · ");

  const nextTo = next ? `/read/${next.id}` : null;

  return (
    <OfflineMode.Provider value={offline}>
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
            {facts && (
              <p className="muted chapter-sub" data-testid="chapter-facts">
                {facts}
              </p>
            )}
            {next && after.length > 0 && (
              <p className="muted chapter-sub" data-testid="chapter-after">
                Comes after {chapterList(after)}, not read yet.
              </p>
            )}
            {offline && <OfflineLine since={since} />}
          </div>
          {((next && after.length === 0) || practisable) && (
            <div className="actions chapter-actions" data-testid="chapter-read">
              {next && after.length === 0 &&
                (openable(nextTo) ? (
                  <Link className="btn btn-primary btn-large" to={`/read/${next.id}`}>
                    {nRead > 0 ? "Continue reading" : "Start reading"}
                  </Link>
                ) : (
                  <button className="btn btn-primary btn-large" disabled data-testid="chapter-continue-off">
                    {nRead > 0 ? "Continue reading" : "Start reading"}
                  </button>
                ))}
              {practisable && (
                <Link className={next && after.length === 0 ? "btn btn-large" : "btn btn-primary btn-large"} to={`/practice?chapter=${c.id}`} data-testid="practise-chapter">
                  Practise this chapter
                </Link>
              )}
            </div>
          )}
        </div>

        {quizWaiting && (
          <p className="muted" data-testid="chapter-placement">
            <Link to={`/books/${c.book_id}/diagnostic?chapters=${c.id}`}>Placement quiz</Link> waiting for this chapter.
          </p>
        )}

        {!r.plain && c.concepts.length > 0 && <ChapterSummary chapter={c} />}

        {r.units.length === 0 ? (
          <div className="empty" data-testid="reader-contents-empty">
            {preparing ? <Spinner label="Preparing the chapter's text…" /> : "No text to read yet."}
          </div>
        ) : (
          <>
            <h2 className="chapter-sections-head">Sections</h2>
            <ol className="reader-contents" data-testid="reader-contents">
              {r.units.map((u) => (
                <UnitRow key={u.id} unit={u} bookId={r.book_id} plain={r.plain} offline={offline} openable={openable(`/read/${u.id}`)} onMarked={onMarked} onMarkError={onMarkError} />
              ))}
            </ol>
            {marked && (
              <div className="note note-ok" role="status" data-testid="mark-done">
                {marked}
              </div>
            )}
            {markError && <ErrorNote error={markError} />}
          </>
        )}

      </div>
    </OfflineMode.Provider>
  );
}

const STATE_TONE = { cleared: "ok", borderline: "warn", not_mastered: "bad", unknown: "neutral" } as const;

/** The chapter's learning targets: its concepts, each with where the learner stands. Nothing to act on here (the concept map is where concepts are explored). */
function ChapterSummary({ chapter: c }: { chapter: ChapterDetail }) {
  return (
    <section className="chapter-summary" data-testid="chapter-summary">
      <h2>Summary</h2>
      <ul data-testid="concept-list">
        {c.concepts.map((k) => (
          <li key={k.node_id} data-node={k.node_id} data-status={k.state}>
            <span className="chapter-summary-name">{k.name}</span>
            <Badge tone={STATE_TONE[k.state]}>{STATUS_NAME[k.state]}</Badge>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A section: its title opens it; its menu has Open and Mark read or unread. Offline, nothing is
 * marked, and a section not kept on this device does not open. */
function UnitRow({
  unit: u,
  bookId,
  plain,
  offline,
  openable,
  onMarked,
  onMarkError,
}: {
  unit: ReaderContents["units"][number];
  bookId: number;
  plain: boolean;
  offline: boolean;
  openable: boolean;
  onMarked: (m: MarkReport) => void;
  onMarkError: (message: string) => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const mark = async () => {
    setBusy(true);
    try {
      onMarked(await markNow(bookId, u.read_at ? { kind: "unread", body: { unit_ids: [u.id] } } : { kind: "read", body: { unit_ids: [u.id] } }));
    } catch (e) {
      onMarkError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const menu = useContextMenu(
    () => [
      openable && { label: "Open", onSelect: () => navigate(`/read/${u.id}`) },
      !offline && { label: u.read_at ? "Mark unread" : "Mark read", onSelect: () => void mark(), disabled: busy, testid: u.read_at ? "unit-mark-unread" : "unit-mark-read" },
    ],
    { title: u.title },
  );
  const body = (
    <>
      <span className="reader-entry-main">
        <span className="reader-entry-title">{u.title}</span>
        <span className="muted small">{unitFacts({ ...u, paged: u.page_start !== null })}</span>
        {u.passed_over && <span className="muted small reader-entry-passed">Known, skipped</span>}
        {!openable && (
          <span className="muted small" data-testid="unit-not-kept">
            Not kept for offline
          </span>
        )}
      </span>
      {u.read_at ? <Badge tone="ok">read {fmtDay(u.read_at, false)}</Badge> : u.status === "text" && !plain ? <Badge>text only</Badge> : null}
    </>
  );
  return (
    <li data-unit={u.id} data-kept={offline ? (openable ? "1" : "0") : undefined} className={`reader-contents-item${u.read_at ? " is-read" : u.passed_over ? " is-passed" : ""}`} {...menu}>
      {openable ? (
        <Link className="reader-entry" to={`/read/${u.id}`}>
          {body}
        </Link>
      ) : (
        <div className="reader-entry is-off" aria-disabled="true">
          {body}
        </div>
      )}
    </li>
  );
}
