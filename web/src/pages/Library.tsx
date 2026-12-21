// The Library: one short row per book, the book read last first (books never opened after, the
// one added last first). A row says where the owner is with the book, a job's state in a word or
// two, and has one main button (Continue or Start reading, Open, or a new book's next step);
// tapping it anywhere else opens the book's page (pages/Book.tsx), where every control for the
// book is. Its right-click menu (a long press on a phone) has Open, reading, the map
// and Delete. Adding a book is a button at the top that opens the drop zone and the starters (the
// drop zone itself while the library is empty). Jobs that belong to no book, and recent
// failures, are listed above the books. Without the server it shows the books as last seen
// (components/LastSeen.tsx), with nothing that changes them.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, Book, BuildRequest, Job } from "../api";
import { MODE_NAME } from "../components/BookMode";
import { useContextMenu } from "../components/ContextMenu";
import { useDeleteBook } from "../components/DeleteBook";
import { bookState, byRecentlyRead, jobWord, readingLink, whereLine } from "../components/bookState";
import { BookUpload } from "../components/BookUpload";
import { OpenWebPage } from "../components/OpenWebPage";
import { Badge, ErrorNote, Modal, Spinner } from "../components/controls";
import { isActive, JobCard } from "../components/JobCard";
import { OfflineLine, useLastSeen, useOpenable } from "../components/LastSeen";
import { StarterShelf } from "../components/StarterShelf";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { OfflineMode } from "../lib/mode";
import "../styles/library.css";

export function LibraryPage() {
  const books = useAsync(() => api.books(), []);
  const jobs = useAsync(() => api.jobs(), []);
  const starters = useAsync(() => api.starters(), []);
  // Starters imported on this visit stay on the shelf, so their card can say how it went.
  const [imported, setImported] = useState<string[]>([]);
  const active = (jobs.data ?? []).filter(isActive);
  const anyActive = active.length > 0;
  const { offline, since } = useLastSeen(() => (books.reload(), jobs.reload(), starters.reload()), books);
  const openable = useOpenable(offline);

  // Poll quickly while anything is in flight, slowly otherwise (a build may have been started
  // from the CLI); refresh the books when a job settles. Not while offline.
  useInterval(() => jobs.reload(), anyActive ? 2000 : 10_000, !offline);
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
    <OfflineMode.Provider value={offline}>
      <div className="page-head library-head">
        <h1>Library</h1>
        {!empty && books.data && (
          <button className="btn" disabled={offline && !adding} onClick={() => setAdding((x) => !x)} aria-expanded={adding} data-testid="add-book">
            {adding ? "Close" : "Add book"}
          </button>
        )}
      </div>
      {offline && books.data && <OfflineLine since={since} />}

      {(empty || adding) && (
        <div className="library-add" data-testid="library-add">
          <BookUpload
            onUploaded={refresh}
            primary={!empty}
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
            {starters.error ? <ErrorNote error={starters.error} onRetry={starters.reload} /> : <StarterShelf starters={shelf} {...shelfProps} />}
          </div>
        </Modal>
      )}

      {(loose.length > 0 || recentFailed.length > 0) && (
        <section className="section library-jobs" data-testid="library-jobs">
          {loose.length > 0 && <h4>Working in the background</h4>}
          {loose.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={refresh} />
          ))}
          {recentFailed.length > 0 && <h4>Stopped by an error</h4>}
          {recentFailed.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} chapters={chaptersOf(j.book_id)} onChanged={refresh} />
          ))}
        </section>
      )}

      <section className="section library-books">
        {books.loading && !books.data ? (
          <Spinner />
        ) : books.error && !(offline && books.data) ? (
          <ErrorNote error={books.error} onRetry={books.reload} />
        ) : empty ? null : (
          <ul className="book-list" data-testid="book-list">
            {list.map((b, i) => (
              <BookRow key={b.id} book={b} jobs={jobs.data ?? []} first={i === 0} offline={offline} openable={openable} onChanged={refresh} />
            ))}
          </ul>
        )}
      </section>
    </OfflineMode.Provider>
  );
}

/**
 * A book in the Library: its title (author muted) and mode, where the owner is, a running job in
 * a word or two, and one main button (filled on the first row, the book read last, so that a long
 * list stays calm). The title's link covers the row, so a tap anywhere but the button opens the
 * book's page; the row's menu has the rest.
 */
function BookRow({
  book: b,
  jobs,
  first,
  offline,
  openable,
  onChanged,
}: {
  book: Book;
  jobs: Job[];
  first: boolean;
  offline: boolean;
  openable: (to: string | null) => boolean;
  onChanged: () => void;
}) {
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
  // Offline, a section not kept on this device cannot open: its button stays, turned off.
  const readingBtn = (label: string) =>
    reading && openable(reading) ? (
      <Link className={btn} to={reading}>
        {label}
      </Link>
    ) : (
      <button className={btn} disabled>
        {label}
      </button>
    );
  const navigate = useNavigate();
  const del = useDeleteBook(b, onChanged);
  let kind: string;
  let action: ReactNode = null;
  if (b.mode === "read") {
    if (b.chapters.length === 0) {
      kind = "find";
      if (!s.building("structure"))
        action = (
          <button className={btn} disabled={busy || offline} onClick={() => void build({ kind: "structure" })}>
            Find its chapters
          </button>
        );
    } else {
      kind = "read";
      if (reading) action = readingBtn(s.started ? "Continue reading" : "Open");
    }
  } else {
    const next = s.next;
    kind = next.kind;
    if (next.kind === "map")
      action = (
        <button className={btn} disabled={busy || offline} onClick={() => void build({ kind: "graph" })}>
          {b.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
        </button>
      );
    else if (next.kind === "quiz")
      action = (
        <Link className={btn} to={`/books/${b.id}/diagnostic`}>
          Take the placement quiz
        </Link>
      );
    else if (next.kind === "study" && reading) action = readingBtn(s.started ? "Continue reading" : "Start reading");
  }
  const menu = useContextMenu(
    () => [
      { label: "Open", onSelect: () => navigate(`/books/${b.id}`) },
      reading && openable(reading) && b.chapters.length > 0 && { label: s.started ? "Continue reading" : "Start reading", onSelect: () => navigate(reading) },
      b.mode === "study" && b.graph.n_nodes > 0 && { label: "Concept map", onSelect: () => navigate(`/books/${b.id}/graph`) },
      "-",
      !offline && { label: "Delete…", danger: true, onSelect: del.ask, testid: "book-delete" },
    ],
    { title: b.title },
  );
  return (
    <li className="lib-row" data-book-id={b.id} data-mode={b.mode} {...menu}>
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
      {del.dialog}
    </li>
  );
}
