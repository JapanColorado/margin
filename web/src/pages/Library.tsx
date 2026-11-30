import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BuildRequest, ChapterSummary, Job } from "../api";
import { BookUpload } from "../components/BookUpload";
import { Badge, ErrorNote, Modal, Spinner } from "../components/controls";
import { MoreDetails, ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { StarterShelf } from "../components/StarterShelf";
import { errText, fmtDuration, plural } from "../lib/format";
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
  // An empty library shows the shelf first. It stays there after a starter is imported from it,
  // so the card can say how the import went.
  const [wasEmpty, setWasEmpty] = useState(false);
  useEffect(() => {
    if (empty) setWasEmpty(true);
  }, [empty]);
  const prominent = empty || (wasEmpty && imported.length > 0);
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
  const recentFailed = (jobs.data ?? []).filter((j) => j.status === "error").slice(0, 2);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Library</h1>
          <p className="muted">Add a textbook, and Crucible turns it into daily study sessions.</p>
        </div>
      </div>
      <ScreenIntro id="library" title="Your textbooks" help="prepared">
        <p>
          Crucible reads each book here and draws a <Term k="map" /> of its <Term k="concept">concepts</Term>. A chapter has to be <Term k="prepared" /> (its questions
          written and <Term k="checked" />) before you can study it. That normally happens by itself, a little ahead of where you are.
        </p>
        <p>To study, press Study today on a book. Prepare starts a chapter early.</p>
      </ScreenIntro>

      {prominent && (
        <section className="section starter-section" aria-labelledby="starters-head">
          <h2 id="starters-head">Start with a starter textbook</h2>
          <p className="muted">Free textbooks that come with their concept map and checked questions, so you can begin straight away. Or add a textbook of your own below.</p>
          {starters.loading && !starters.data ? <Spinner /> : starters.error ? <ErrorNote error={starters.error} onRetry={starters.reload} /> : <StarterShelf starters={starters.data ?? []} {...shelfProps} />}
        </section>
      )}

      <BookUpload onUploaded={refresh} primary={!prominent} title={prominent ? "Or add a textbook of your own" : undefined} />

      {(anyActive || recentFailed.length > 0) && (
        <section className="section" style={{ marginTop: 20 }}>
          <h4>
            <Term k="job">Working in the background</Term>
          </h4>
          {active.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={refresh} />
          ))}
          {recentFailed.map((j) => (
            <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={refresh} />
          ))}
        </section>
      )}

      <section className="section" style={{ marginTop: 20 }}>
        {books.loading && !books.data ? (
          <Spinner />
        ) : books.error ? (
          <ErrorNote error={books.error} onRetry={books.reload} />
        ) : empty ? null : (
          books.data?.map((b) => <BookCard key={b.id} book={b} jobs={jobs.data ?? []} onChanged={refresh} />)
        )}
      </section>

      {!prominent && books.data && shelf.length > 0 && (
        <details className="card more-card starter-more" data-testid="starter-more">
          <summary>
            Starter textbooks{notYet > 0 && <span className="muted"> · {notYet} not in your library yet</span>}
          </summary>
          <p className="muted small">Free textbooks that come with their concept map and checked questions, so they can be studied straight away.</p>
          <StarterShelf starters={shelf} {...shelfProps} />
        </details>
      )}
    </>
  );
}

/** A chapter's state for the learner, in plain words. */
type ChapterState = "none" | "building" | "error" | "ready" | "studied";
const chapterState = (c: ChapterSummary): ChapterState => (c.stage0.status === "ready" ? (c.study.completed_at ? "studied" : "ready") : c.stage0.status);
const STATE_NAME: Record<ChapterState, string> = { none: "Not prepared", building: "Preparing", error: "Preparing failed", ready: "Ready", studied: "Studied" };
const STATE_TONE: Record<ChapterState, "neutral" | "info" | "bad" | "ok" | "accent"> = { none: "neutral", building: "info", error: "bad", ready: "accent", studied: "ok" };

function BookCard({ book, jobs, onChanged }: { book: Book; jobs: Job[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const quizReady = book.diagnostic_bank.status === "ready";
  // The placement quiz is suggested only until it has been taken once.
  const placement = useAsync(() => (quizReady ? api.latestDiagnostic(book.id).catch(() => null) : Promise.resolve(null)), [book.id, quizReady]);
  const placementTaken = placement.data?.status === "finished";

  const building = (chapterId?: number) =>
    jobs.some((j) => isActive(j) && j.book_id === book.id && (chapterId === undefined ? j.kind !== "chapter" : j.chapter_ids.includes(chapterId)));

  const build = async (body: BuildRequest) => {
    setBusy(true);
    setError(null);
    try {
      await api.build(book.id, body);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteBook(book.id);
      setConfirmDelete(false);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const many = book.chapters.length > 12;
  const chapters = many && !showAll ? book.chapters.slice(0, 12) : book.chapters;
  const graphReady = book.graph.status === "ready";
  const study = book.chapters.filter((c) => !c.matter);
  const prepared = study.filter((c) => c.stage0.status === "ready").length;

  return (
    <div className="card" data-book-id={book.id}>
      <div className="card-head">
        <div>
          <h2>{book.title}</h2>
          <p className="muted small book-status" data-testid="book-status">
            {graphReady ? (
              <>
                {prepared} of {plural(study.length, "chapter")} <Term k="prepared" /> · {plural(book.graph.n_nodes, "concept")}
              </>
            ) : book.graph.status === "building" ? (
              "Its concepts are being mapped. This takes a few minutes."
            ) : book.graph.status === "error" ? (
              "Mapping its concepts failed. Try again below."
            ) : (
              "Not mapped yet: Crucible has to read it and map its concepts first."
            )}
          </p>
        </div>
        <div className="book-actions">
          {!graphReady && book.graph.status !== "building" && (
            <button className="btn btn-small btn-primary" disabled={busy || building()} onClick={() => build({ kind: "graph" })}>
              {book.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
            </button>
          )}
          <Link className={`btn btn-small${graphReady ? " btn-primary" : ""}`} to={`/books/${book.id}/today`}>
            Study today
          </Link>
          {graphReady && (
            <Link className="btn btn-small" to={`/books/${book.id}/graph`}>
              Map
            </Link>
          )}
          <Link className="btn btn-small" to={`/books/${book.id}/progress`}>
            Progress
          </Link>
        </div>
      </div>

      {quizReady && placement.data !== undefined && !placementTaken && (
        <p className="book-suggest" data-testid="placement-suggest">
          New to this book? <Link to={`/books/${book.id}/diagnostic`}>Take the placement quiz</Link> so you are not taught what you already know. <Term k="placement">What is it?</Term>
        </p>
      )}

      {error && <ErrorNote error={error} />}

      <div className="table-scroll">
        <table className="stack book-chapters">
          <thead>
            <tr>
              <th>Chapter</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {chapters.map((c) => (
              <ChapterRow key={c.id} chapter={c} busy={busy || building(c.id)} onBuild={() => build({ kind: "chapter", chapter_ids: [c.id] })} />
            ))}
          </tbody>
        </table>
      </div>
      {many && (
        <button className="btn btn-ghost btn-small" style={{ marginTop: 8 }} onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Show fewer" : `Show all ${book.chapters.length} chapters`}
        </button>
      )}

      <div className="book-folds">
        <MoreDetails label="Chapter details" testid="chapter-details">
          <ChapterDetails chapters={chapters} busy={busy} building={building} onBaseline={(id) => build({ kind: "chapter", chapter_ids: [id], baseline: true })} />
        </MoreDetails>
        <MoreDetails label="Manage this book" testid="manage-book">
          <div className="book-manage">
            <div className="muted small">
              {book.author ? `${book.author} · ` : ""}
              {book.format.toUpperCase()} · {book.n_pages} {book.format === "pdf" ? "pages" : "sections"} · {plural(book.chapters.length, "chapter")}
            </div>
            <div className="book-manage-row">
              <div>
                <div className="stat-label">Concept map</div>
                <div className="small">
                  {graphReady ? (
                    <>
                      {plural(book.graph.n_nodes, "concept")} · {plural(book.graph.n_edges, "link")}
                    </>
                  ) : (
                    <span className="muted">{book.graph.status === "building" ? "being drawn" : book.graph.status === "error" ? "failed" : "not drawn yet"}</span>
                  )}
                </div>
              </div>
              <button className="btn btn-small" disabled={busy || building()} onClick={() => build({ kind: "graph" })}>
                {graphReady ? "Map the book again" : "Map its concepts"}
              </button>
            </div>
            <div className="book-manage-row">
              <div>
                <div className="stat-label">Placement quiz</div>
                <div className="small">
                  {quizReady ? (
                    <>
                      {plural(book.diagnostic_bank.n_items, "question")} · {plural(book.diagnostic_bank.n_nodes_covered, "concept")} covered{placementTaken ? " · taken" : ""}
                    </>
                  ) : (
                    <span className="muted">
                      {book.diagnostic_bank.status === "building" ? "being prepared" : book.diagnostic_bank.status === "error" ? "failed" : graphReady ? "not prepared yet" : "needs the concept map first"}
                    </span>
                  )}
                </div>
              </div>
              <div className="row">
                {quizReady && placementTaken && (
                  <Link className="btn btn-small" to={`/books/${book.id}/diagnostic`}>
                    Take it again
                  </Link>
                )}
                <button className="btn btn-small" disabled={busy || building() || !graphReady} onClick={() => build({ kind: "diagnostic_bank" })}>
                  {quizReady ? "Prepare it again" : "Prepare the quiz"}
                </button>
              </div>
            </div>
            <div>
              <button className="btn btn-ghost btn-small btn-danger" onClick={() => setConfirmDelete(true)}>
                Delete this book
              </button>
            </div>
          </div>
        </MoreDetails>
      </div>

      {confirmDelete && (
        <Modal title={`Delete “${book.title}”?`} onClose={() => setConfirmDelete(false)}>
          <p>This removes the book, its questions, the concept map and all your study records for it. It cannot be undone.</p>
          <div className="actions actions-end">
            <button className="btn" onClick={() => setConfirmDelete(false)}>
              Keep it
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={remove}>
              Delete book
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function ChapterRow({ chapter: c, busy, onBuild }: { chapter: ChapterSummary; busy: boolean; onBuild: () => void }) {
  const state = chapterState(c);
  const ready = c.stage0.status === "ready";
  return (
    <tr data-chapter-id={c.id} data-chapter-state={state}>
      <td className="stack-head">
        {c.number !== null && <span className="muted">{c.number}.&nbsp;</span>}
        {ready ? <Link to={`/chapters/${c.id}`}>{c.title}</Link> : c.title}
      </td>
      <td data-label="Status" className="chapter-status">
        <Badge tone={STATE_TONE[state]}>{STATE_NAME[state]}</Badge>
        {ready && c.condition === "baseline" && (
          <Badge>
            <Term k="textbook_only" />
          </Badge>
        )}
      </td>
      <td>
        <div className="table-actions">
          {ready ? (
            <Link className="btn btn-small" to={`/chapters/${c.id}`}>
              Open
            </Link>
          ) : state !== "building" ? (
            <button className="btn btn-small" disabled={busy} onClick={onBuild}>
              {state === "error" ? "Try again" : "Prepare"}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

/** The numbers behind each chapter, and the experiment's textbook-only option. */
function ChapterDetails({ chapters, busy, building, onBaseline }: { chapters: ChapterSummary[]; busy: boolean; building: (id: number) => boolean; onBaseline: (id: number) => void }) {
  return (
    <>
      <p className="muted small">
        Questions the checker turned down are counted as rejected; none of them reach you. For the <Term k="experiment" />, a chapter can be prepared as <Term k="textbook_only" /> instead.
      </p>
      <div className="table-scroll">
        <table className="stack">
          <thead>
            <tr>
              <th>Chapter</th>
              <th>Pages</th>
              <th className="num">Concepts</th>
              <th className="num">Questions</th>
              <th className="num">Rejected</th>
              <th>Studied as</th>
              <th className="num">Time</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {chapters.map((c) => {
              const s = c.stage0;
              const ready = s.status === "ready";
              return (
                <tr key={c.id}>
                  <td className="stack-head">
                    {c.number !== null && <span className="muted">{c.number}.&nbsp;</span>}
                    {c.title}
                  </td>
                  <td className="muted nowrap" data-label="Pages">
                    {c.page_start}–{c.page_end}
                  </td>
                  <td className={`num${ready ? "" : " stack-hide"}`} data-label="Concepts">
                    {ready ? s.n_concepts : "–"}
                  </td>
                  <td className={`num${ready ? "" : " stack-hide"}`} data-label={c.condition === "baseline" ? "Unseen-test questions" : "Questions"}>
                    {ready ? s.n_items : "–"}
                  </td>
                  <td className={`num${s.n_rejected > 0 ? "" : " stack-hide"}`} data-label="Rejected">
                    {ready ? s.n_rejected : "–"}
                  </td>
                  <td data-label="Studied as" className={c.condition ? "" : "stack-hide"}>
                    {c.condition === "baseline" ? "from the textbook only" : c.condition === "crucible" ? "with Crucible" : <span className="muted">–</span>}
                  </td>
                  <td className={`num muted nowrap${c.study.total_seconds > 0 ? "" : " stack-hide"}`} data-label="Time">
                    {c.study.total_seconds > 0 ? fmtDuration(c.study.total_seconds) : "–"}
                  </td>
                  <td>
                    {s.status !== "ready" && s.status !== "building" && (
                      <div className="table-actions">
                        <button className="btn btn-small btn-ghost" disabled={busy || building(c.id)} onClick={() => onBaseline(c.id)}>
                          Prepare as textbook only
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
