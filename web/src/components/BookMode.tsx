// A book's mode (learner/ahead.py on the server): Study (concept map, questions between the
// paragraphs, practice written a section or two ahead of the reading) or Read only (the Reader,
// notes, chats and cards; units shown without stops; nothing written by a model but page text).
// `ModeSwitch` is the control on a book's page; `ReadOnlyBook` is the page of a Read-only book,
// shown in place of the concept map: where reading picks up, its chapters, and the switch.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BookMode } from "../api";
import { errText, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { Badge, ErrorNote, Modal } from "./controls";
import { ScreenIntro, Term } from "./help";
import { isActive, JobCard } from "./JobCard";
import { RenderControls } from "./RenderControls";
import { WebBookControls } from "./WebBookControls";
import "../styles/library.css";
import "../styles/reader.css";

export const MODE_NAME: Record<BookMode, string> = { study: "Study", read: "Read only" };

/** The mode as a small badge (the Library, a book's page). */
export function ModeBadge({ mode }: { mode: BookMode }) {
  return (
    <span data-testid="book-mode" data-mode={mode}>
      <Badge tone={mode === "study" ? "accent" : "neutral"}>
        <Term k={mode === "study" ? "study_mode" : "read_only"}>{MODE_NAME[mode]}</Term>
      </Badge>
    </span>
  );
}

/** Switch a book between Study and Read only, after saying what changes. */
export function ModeSwitch({ book, onChanged }: { book: Book; onChanged: (book: Book, jobId: number | null) => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to: BookMode = book.mode === "study" ? "read" : "study";
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.setBookMode(book.id, to);
      setAsking(false);
      onChanged(r.book, r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn btn-small" onClick={() => setAsking(true)} data-testid="mode-switch">
        {to === "study" ? "Switch to Study" : "Switch to Read only"}
      </button>
      {asking && (
        <Modal title={to === "study" ? "Study this book" : "Only read this book"} onClose={() => setAsking(false)}>
          {to === "study" ? (
            <p>
              Margin finds the book's concepts, puts questions between its paragraphs and writes practice problems on them, a section or two ahead of where you are reading. That
              starts now, from the section you are reading, and uses your Claude access within the daily budget. Your notes, chats and cards stay as they are.
            </p>
          ) : (
            <p>
              The book is shown as its text alone, with your notes, chats and cards: no concept map, no questions between paragraphs and no practice problems, and nothing more
              is written for it. Whatever was written already is kept, and comes back if you switch to Study again.
            </p>
          )}
          {error && <ErrorNote error={error} />}
          <div className="actions">
            <button className="btn btn-primary" disabled={busy} onClick={() => void go()} data-testid="mode-confirm">
              {to === "study" ? "Switch to Study" : "Switch to Read only"}
            </button>
            <button className="btn" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/** The page of a Read-only book: Continue reading, its chapters, and the switch to Study. */
export function ReadOnlyBook({ book, onChanged }: { book: Book; onChanged: () => void }) {
  const [jobId, setJobId] = useState<number | null>(null);
  const job = useAsync(() => (jobId !== null ? api.job(jobId) : Promise.resolve(null)), [jobId]);
  const running = !!job.data && isActive(job.data);
  useInterval(
    () => {
      job.reload();
      if (job.data && !isActive(job.data)) onChanged();
    },
    2000,
    running,
  );
  const [error, setError] = useState<string | null>(null);
  const chapters = book.chapters.filter((c) => !c.matter);
  const shown = chapters.length ? chapters : book.chapters;
  const resume = book.resume;
  const findChapters = async () => {
    setError(null);
    try {
      setJobId((await api.build(book.id, { kind: "structure" })).job_id);
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="page-narrow read-only-book" style={{ margin: "0 auto", padding: "16px 14px" }} data-testid="read-only-book">
      <div className="crumbs">
        <Link to="/">Library</Link> / {book.title}
      </div>
      <div className="page-head">
        <div>
          <h1>{book.title}</h1>
          <p className="muted">
            {book.author ? `${book.author} · ` : ""}
            {plural(chapters.length, "chapter")} · <ModeBadge mode="read" />
          </p>
        </div>
      </div>
      <ScreenIntro id="read-only-book" title="A book you read">
        <p>
          This book is <Term k="read_only">read only</Term>: its text in the Reader, a section at a time, with your notes, chats and <Term k="card">cards</Term>. It has no concept
          map and no questions between its paragraphs. To study it instead, switch it to Study below.
        </p>
      </ScreenIntro>
      {error && <ErrorNote error={error} />}
      {book.chapters.length === 0 ? (
        <div className="card" data-testid="read-only-no-chapters">
          <p>This book's file does not mark its chapters. Finding them takes one short model call; after that it can be read a section at a time.</p>
          {job.data ? (
            <JobCard job={job.data} onChanged={job.reload} />
          ) : (
            <button className="btn btn-primary" onClick={() => void findChapters()} data-testid="find-chapters">
              Find the chapters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="actions">
            {resume.unit_id !== null ? (
              <Link className="btn btn-primary btn-large" to={`/read/${resume.unit_id}`} data-testid="read-only-continue">
                Continue reading
              </Link>
            ) : resume.chapter_id !== null ? (
              <Link className="btn btn-primary btn-large" to={`/chapters/${resume.chapter_id}/read`} data-testid="read-only-continue">
                Start reading
              </Link>
            ) : null}
          </div>
          <ol className="reader-contents" data-testid="read-only-chapters">
            {shown.map((c) => (
              <li key={c.id} data-chapter={c.id}>
                <Link className="entry reader-entry" to={`/chapters/${c.id}/read`}>
                  <span className="reader-entry-main">
                    <span className="reader-entry-title">
                      {c.number !== null ? `${c.number}. ` : ""}
                      {c.title}
                    </span>
                    {c.page_start !== null && book.format !== "web" && (
                      <span className="muted small">
                        pages {c.page_start}–{c.page_end}
                      </span>
                    )}
                  </span>
                  {c.id === resume.chapter_id && <Badge tone="info">reading</Badge>}
                </Link>
              </li>
            ))}
          </ol>
        </>
      )}
      <WebBookControls book={book} onChanged={() => onChanged()} />
      <RenderControls bookId={book.id} />
      <div className="card card-flat book-mode-row" data-testid="book-mode-row">
        <div>
          <div className="stat-label">Mode</div>
          <p className="small">
            <b>Read only.</b> Studying it adds a concept map, questions between the paragraphs and practice problems, written a section or two ahead of your reading.
          </p>
        </div>
        <ModeSwitch book={book} onChanged={(_b, id) => (id !== null ? (setJobId(id), onChanged()) : onChanged())} />
      </div>
    </div>
  );
}
