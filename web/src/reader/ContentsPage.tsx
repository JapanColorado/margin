// /chapters/:chapterId/read — a chapter's sittings in order: how long each takes, which have
// been read, and which the daily sessions pass over because everything in them is known. A chapter
// whose text has not been prepared yet starts a job for it (`job_id`); the page waits for it.
// A section's right-click menu (a long press on a phone): Open, and Mark read or, once read, Mark
// unread (components/MarkRead.tsx), which act at once. A chapter that comes after one not read yet on the map (`after`) says so in a line in
// place of Start reading; its sections are listed and open all the same.
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { chapterList, doneText, MarkReport, markNow } from "../components/MarkRead";
import { useContextMenu } from "../components/ContextMenu";
import { errText, fmtDay } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { api, type ReaderContents } from "../api";
import { unitFacts } from "./UnitView";
import "../styles/reader.css";

export function ContentsPage() {
  const params = useParams();
  const chapterId = Number(params.chapterId ?? params.id);
  const contents = useAsync(() => api.readerContents(chapterId), [chapterId]);
  const preparing = !!contents.data && contents.data.units.length === 0 && contents.data.job_id !== null;
  useInterval(() => contents.reload(), 3000, preparing);
  const [marked, setMarked] = useState<string | null>(null);
  const [markError, setMarkError] = useState<string | null>(null);
  const onMarked = (m: MarkReport) => {
    setMarked(doneText(m));
    setMarkError(null);
    contents.reload();
  };
  const onMarkError = (message: string) => {
    setMarked(null);
    setMarkError(message);
  };

  if (contents.loading && !contents.data) return <Spinner label="Loading the chapter…" />;
  if (contents.error || !contents.data) return <ErrorNote error={contents.error ?? "Chapter not found"} onRetry={contents.reload} />;
  const c = contents.data;
  const next = c.units.find((u) => u.read_at === null && !u.passed_over);
  const after = c.after ?? [];

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/chapters/${c.chapter_id}`}>{c.title}</Link>
      </div>
      <div className="page-head">
        <h1>{c.title}</h1>
      </div>
      {c.units.length === 0 ? (
        <div className="empty" data-testid="reader-contents-empty">
          {preparing ? <Spinner label="Preparing the chapter's text…" /> : "No text to read yet."}
        </div>
      ) : (
        <>
          <ol className="reader-contents" data-testid="reader-contents">
            {c.units.map((u) => (
              <UnitRow key={u.id} unit={u} bookId={c.book_id} plain={c.plain} markable={!c.experiment} onMarked={onMarked} onMarkError={onMarkError} />
            ))}
          </ol>
          {marked && (
            <div className="note note-ok" role="status" data-testid="mark-done">
              {marked}
            </div>
          )}
          {markError && <ErrorNote error={markError} />}
          {next && after.length > 0 ? (
            <p className="muted" data-testid="chapter-after">
              Comes after {chapterList(after)}, not read yet.
            </p>
          ) : next ? (
            <div className="actions">
              <Link className="btn btn-primary btn-large" to={`/read/${next.id}`}>
                {c.units.some((u) => u.read_at) ? "Next section" : "Start reading"}
              </Link>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** A section: its title opens it; its menu has Open and Mark read or unread. */
function UnitRow({
  unit: u,
  bookId,
  plain,
  markable,
  onMarked,
  onMarkError,
}: {
  unit: ReaderContents["units"][number];
  bookId: number;
  plain: boolean;
  markable: boolean;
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
      { label: "Open", onSelect: () => navigate(`/read/${u.id}`) },
      markable && { label: u.read_at ? "Mark unread" : "Mark read", onSelect: () => void mark(), disabled: busy, testid: u.read_at ? "unit-mark-unread" : "unit-mark-read" },
    ],
    { title: u.title },
  );
  return (
    <li data-unit={u.id} className={`reader-contents-item${u.read_at ? " is-read" : u.passed_over ? " is-passed" : ""}`} {...menu}>
      <Link className="reader-entry" to={`/read/${u.id}`}>
        <span className="reader-entry-main">
          <span className="reader-entry-title">{u.title}</span>
          <span className="muted small">{unitFacts({ ...u, paged: u.page_start !== null })}</span>
          {u.passed_over && <span className="muted small reader-entry-passed">Already known, skipped on Today</span>}
        </span>
        {u.read_at ? (
          <Badge tone="ok">read {fmtDay(u.read_at, false)}</Badge>
        ) : u.status === "text" && !plain ? (
          <Badge>text only</Badge>
        ) : null}
      </Link>
    </li>
  );
}
