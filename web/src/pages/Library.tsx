// The Library: one short row per book, the book read last first (books never opened after, the
// one added last first). A row says where the owner is with the book, a job's state in a word or
// two, and has one main button (Study today, Continue reading, Open, or a new book's next step);
// tapping it anywhere else opens the book's page (pages/Book.tsx), where every control for the
// book is. Adding a book is a button at the top that opens the drop zone and the starters (the
// drop zone itself while the library is empty). Jobs that belong to no book, and recent
// failures, are listed above the books.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BuildRequest, Job } from "../api";
import { MODE_NAME } from "../components/BookMode";
import { bookState, byRecentlyRead, chapterLabel, jobWord, readingLink, whereLine } from "../components/bookState";
import { BookUpload } from "../components/BookUpload";
import { OpenWebPage } from "../components/OpenWebPage";
import { Badge, ErrorNote, Modal, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { StarterShelf } from "../components/StarterShelf";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import "../styles/library.css";

export function LibraryPage() {
  const books = useAsync(() => api.books(), []);
  const jobs = useAsync(() => api.jobs(), []);
  const starters = useAsync(() => api.starters(), []);
  // Starters imported on this visit stay on the shelf, so their card can say how it went.
  const [imported, setImported] = useState<string[]>([]);
  const active = (jobs.data ?? []).filter(isActive);
  const anyActive = active.length > 0;

  // Poll quickly while anything is in flight, slowly otherwise (a build may have been started
  // from the CLI); refresh the books when a job settles.
  useInterval(() => jobs.reload(), anyActive ? 2000 : 10_000);
  const prevActive = useRef(0);
  useEffect(() => {
    if (prevActive.current > 0 && active.length < prevActive.current) books.reload();
    if (anyActive && active.length !== prevActive.current) books.reload();
    prevActive.current = active.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.length]);

  const refresh = () => {
    books.reload();
    jobs.reload();
  };
  const empty = !!books.data && books.data.length === 0;
  // Adding a book takes the whole drop zone in an empty library; otherwise it opens from a button.
  const [adding, setAdding] = useState(false);
  // The starter textbooks open from a button beside the file button. In an empty library that
  // button is the main one.
  const [choosing, setChoosing] = useState(false);
  // With books in the library, the shelf lists what is not in it yet (and any whose PDF is missing).
  const shelf = (starters.data ?? []).filter((s) => s.book_id === null || s.file_missing || imported.includes(s.slug));
  const notYet = shelf.filter((s) => s.book_id === null).length;
  const shelfProps = {
    onImported: (_r: unknown, s: { slug: string }) => {
      setImported((x) => (x.includes(s.slug) ? x : [...x, s.slug]));
      books.reload();
      starters.reload();
    },
  };
  const titleOf = (id: number) => books.data?.find((b) => b.id === id)?.title;
  const chaptersOf = (id: number) => books.data?.find((b) => b.id === id)?.chapters;
  // Both wait for the books: until they are here every job would look like no book's, and the
  // section would flash up before the list loads.
  const recentFailed = books.data ? (jobs.data ?? []).filter((j) => j.status === "error").slice(0, 2) : [];
  // A book's own jobs show on its row; this section keeps the rest (a profile import, say).
  const loose = books.data ? active.filter((j) => !books.data?.some((b) => b.id === j.book_id)) : [];
  const list = [...(books.data ?? [])].sort(byRecentlyRead);

  return (
    <>
      <div className="page-head library-head">
        <div>
          <h1>Library</h1>
          <p className="muted">Your books, the one you read last first. Open one for its chapters and everything else about it.</p>
        </div>
        {!empty && books.data && (
          <button className="btn" onClick={() => setAdding((x) => !x)} aria-expanded={adding} data-testid="add-book">
            {adding ? "Close" : "Add book"}
          </button>
        )}
      </div>
      <ScreenIntro id="library" title="Your books" help="prepared">
        <p>
          Margin teaches from each book you add here. A <Term k="study_mode">Study</Term> book has a <Term k="map" /> of its <Term k="concept">concepts</Term> and questions
          between its paragraphs, <Term k="prepared" /> a section or two ahead of your reading, within a daily budget. A <Term k="read_only">Read-only</Term> book is its text,
          with your notes, chats and cards.
        </p>
        <p>Each row says where you are and has one main button. Tap anywhere else on it for the book's page: its chapters, map, placement quiz, plan, and the switch between the two modes.</p>
      </ScreenIntro>

      {(empty || adding) && (
        <div className="library-add" data-testid="library-add">
          <BookUpload
            onUploaded={refresh}
            primary={!empty}
            hint={shelf.length > 0 ? "Drop a PDF or EPUB here; it is kept on your Margin server. Or pick a free starter textbook, which comes with its concept map, practice problems and unseen tests." : undefined}
            extra={
              <>
                <OpenWebPage onOpened={refresh} />
                {shelf.length > 0 && (
                  <button className={empty ? "btn btn-primary" : "btn"} onClick={() => setChoosing(true)} data-testid="choose-starter">
                    Choose starter
                  </button>
                )}
              </>
            }
          />
        </div>
      )}
      {choosing && (
        <Modal title="Starter textbooks" onClose={() => setChoosing(false)} wide>
          <div data-testid="starter-more">
            <p className="muted small" style={{ marginTop: 0 }}>
              Free textbooks that come with their concept map, practice problems and unseen tests, so they can be studied straight away. The questions inside the reading are written on your machine as each chapter comes up, before you reach it.
              {notYet > 0 ? ` ${notYet} not in your library yet.` : ""}
            </p>
            {starters.error ? <ErrorNote error={starters.error} onRetry={starters.reload} /> : <StarterShelf starters={shelf} {...shelfProps} />}
          </div>
        </Modal>
      )}

      {(loose.length > 0 || recentFailed.length > 0) && (
        <section className="section" style={{ marginTop: 20 }} data-testid="library-jobs">
          <h4>
            <Term k="job">{loose.length > 0 ? "Working in the background" : "Stopped by an error"}</Term>
          </h4>
          {loose.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={refresh} />
          ))}
          {recentFailed.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} chapters={chaptersOf(j.book_id)} onChanged={refresh} />
          ))}
        </section>
      )}

      <section className="section library-books">
        {books.loading && !books.data ? (
          <Spinner />
        ) : books.error ? (
          <ErrorNote error={books.error} onRetry={books.reload} />
        ) : empty ? null : (
          <ul className="book-list" data-testid="book-list">
            {list.map((b, i) => (
              <BookRow key={b.id} book={b} jobs={jobs.data ?? []} first={i === 0} onChanged={refresh} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * A book in the Library: its title (author muted) and mode, where the owner is, a running job in
 * a word or two, and one main button (filled on the first row, the book read last, so that a long
 * list stays calm). The title's link covers the row, so a tap anywhere but the button opens the
 * book's page.
 */
function BookRow({ book: b, jobs, first, onChanged }: { book: Book; jobs: Job[]; first: boolean; onChanged: () => void }) {
  const s = bookState(b, jobs);
  const btn = first ? "btn btn-small btn-primary" : "btn btn-small";
  const job = jobWord(s.active);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const build = async (body: BuildRequest) => {
    setBusy(true);
    setError(null);
    try {
      await api.build(b.id, body);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const reading = readingLink(b);
  let kind: string;
  let action: ReactNode = null;
  if (b.mode === "read") {
    if (b.chapters.length === 0) {
      kind = "find";
      if (!s.building("structure"))
        action = (
          <button className={btn} disabled={busy} onClick={() => void build({ kind: "structure" })}>
            Find its chapters
          </button>
        );
    } else {
      kind = "read";
      if (reading)
        action = (
          <Link className={btn} to={reading}>
            {s.started ? "Continue reading" : "Open"}
          </Link>
        );
    }
  } else {
    const next = s.next;
    kind = next.kind;
    if (next.kind === "map")
      action = (
        <button className={btn} disabled={busy} onClick={() => void build({ kind: "graph" })}>
          {b.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
        </button>
      );
    else if (next.kind === "prepare")
      action = (
        <button className={btn} disabled={busy} onClick={() => void build({ kind: "chapter", chapter_ids: [next.chapter.id] })}>
          {next.chapter.stage0.status === "error" ? `Prepare ${chapterLabel(next.chapter)} again` : `Prepare ${chapterLabel(next.chapter)}`}
        </button>
      );
    else if (next.kind === "quiz")
      action = (
        <Link className={btn} to={`/books/${b.id}/diagnostic`}>
          Take the placement quiz
        </Link>
      );
    else if (next.kind === "study")
      action = (
        <Link className={btn} to={`/books/${b.id}/today`}>
          Study today
        </Link>
      );
  }
  return (
    <li className="lib-row" data-book-id={b.id} data-mode={b.mode}>
      <div className="lib-row-main">
        <div className="lib-row-title">
          <Link className="lib-row-link" to={`/books/${b.id}`} title={b.title} data-testid="book-open">
            {b.title}
          </Link>
          {b.author && <span className="muted lib-row-author"> · {b.author}</span>}
        </div>
        <div className="lib-row-where" data-testid="book-where">
          <span data-testid="book-mode" data-mode={b.mode}>
            <Badge tone={b.mode === "study" ? "accent" : "neutral"}>{MODE_NAME[b.mode]}</Badge>
          </span>
          <span className="muted">{whereLine(b, s)}</span>
        </div>
        {error && <div className="field-error">{error}</div>}
      </div>
      {job && (
        <span className="lib-row-job" data-testid="book-job">
          <Badge tone={job.tone}>{job.word}</Badge>
        </span>
      )}
      <div className="lib-row-action" data-testid="book-next" data-next={kind}>
        {action}
      </div>
    </li>
  );
}
