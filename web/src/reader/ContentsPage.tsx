// /chapters/:chapterId/read — a chapter's sittings in order: how long each takes, which have
// been read, and which the daily sessions pass over because everything in them is known. A chapter
// whose text has not been prepared yet starts a job for it (`job_id`); the page waits for it.
// Beside each section: "Read up to here" (it and every section before it in the book marked read)
// or, once read, Mark unread (components/MarkRead.tsx).
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { doneText, MarkButton, MarkReport } from "../components/MarkRead";
import { fmtDate } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { api } from "../api";
import { ReaderIntro } from "./ReaderPage";
import { unitFacts } from "./UnitView";
import "../styles/reader.css";

export function ContentsPage() {
  const params = useParams();
  const chapterId = Number(params.chapterId ?? params.id);
  const contents = useAsync(() => api.readerContents(chapterId), [chapterId]);
  const preparing = !!contents.data && contents.data.units.length === 0 && contents.data.job_id !== null;
  useInterval(() => contents.reload(), 3000, preparing);
  const [marked, setMarked] = useState<string | null>(null);
  const onMarked = (m: MarkReport) => {
    setMarked(doneText(m));
    contents.reload();
  };

  if (contents.loading && !contents.data) return <Spinner label="Loading the chapter…" />;
  if (contents.error || !contents.data) return <ErrorNote error={contents.error ?? "Chapter not found"} onRetry={contents.reload} />;
  const c = contents.data;
  const next = c.units.find((u) => u.read_at === null && !u.passed_over);

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/chapters/${c.chapter_id}`}>{c.title}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>{c.title}</h1>
          <p className="muted">The chapter in the book's own words, a section at a time.</p>
        </div>
      </div>
      <ReaderIntro />
      {c.units.length === 0 ? (
        <div className="empty" data-testid="reader-contents-empty">
          {preparing ? <Spinner label="Preparing this chapter's text for reading. It takes a moment…" /> : "This chapter has no text to read yet."}
        </div>
      ) : (
        <>
          <ol className="reader-contents" data-testid="reader-contents">
            {c.units.map((u) => (
              <li key={u.id} data-unit={u.id} className={`reader-contents-item${u.read_at ? " is-read" : u.passed_over ? " is-passed" : ""}`}>
                <Link className="entry reader-entry" to={`/read/${u.id}`}>
                  <span className="reader-entry-main">
                    <span className="reader-entry-title">{u.title}</span>
                    <span className="muted small">{unitFacts({ ...u, paged: u.page_start !== null })}</span>
                    {u.passed_over && <span className="muted small reader-entry-passed">Already known, skipped on Today</span>}
                  </span>
                  {u.read_at ? (
                    <Badge tone="ok">read {fmtDate(u.read_at)}</Badge>
                  ) : u.status === "text" && !c.plain ? (
                    <Badge>text only</Badge>
                  ) : null}
                </Link>
                {!c.experiment &&
                  (u.read_at ? (
                    <MarkButton
                      bookId={c.book_id}
                      request={{ kind: "unread", body: { unit_ids: [u.id] } }}
                      label="Mark unread"
                      title={`Mark “${u.title}” unread?`}
                      className="btn btn-small btn-ghost reader-mark"
                      testid="unit-mark-unread"
                      onDone={onMarked}
                    />
                  ) : (
                    <MarkButton
                      bookId={c.book_id}
                      request={{ kind: "read", body: { through_unit_id: u.id } }}
                      label="Read up to here"
                      title="Mark read up to here?"
                      className="btn btn-small btn-ghost reader-mark"
                      testid="unit-read-up-to"
                      onDone={onMarked}
                    />
                  ))}
              </li>
            ))}
          </ol>
          {marked && (
            <div className="note note-ok" role="status" data-testid="mark-done">
              {marked}
            </div>
          )}
          {next && (
            <div className="actions">
              <Link className="btn btn-primary btn-large" to={`/read/${next.id}`}>
                {c.units.some((u) => u.read_at) ? "Read the next section" : "Start reading"}
              </Link>
            </div>
          )}
        </>
      )}
    </div>
  );
}
