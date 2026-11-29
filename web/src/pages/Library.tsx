import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BuildRequest, ChapterSummary, Job } from "../api";
import { BookUpload } from "../components/BookUpload";
import { Badge, ErrorNote, Modal, Spinner } from "../components/controls";
import { BuildBadge, isActive, JobCard } from "../components/JobCard";
import { StarterShelf } from "../components/StarterShelf";
import { errText, fmtDuration } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";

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
          <p className="muted">A textbook is the specification. Crucible compiles it into predictions to make, a map of what you know, and sealed tests.</p>
        </div>
      </div>

      {prominent && (
        <section className="section starter-section" aria-labelledby="starters-head">
          <h2 id="starters-head">Start with a starter textbook</h2>
          <p className="muted">Open textbooks whose knowledge map and study material are already written and verified, so you can begin studying straight away. Or add a textbook of your own below.</p>
          {starters.loading && !starters.data ? <Spinner /> : starters.error ? <ErrorNote error={starters.error} onRetry={starters.reload} /> : <StarterShelf starters={starters.data ?? []} {...shelfProps} />}
        </section>
      )}

      <BookUpload onUploaded={refresh} primary={!prominent} title={prominent ? "Or add a textbook of your own" : undefined} />

      {(anyActive || recentFailed.length > 0) && (
        <section className="section" style={{ marginTop: 20 }}>
          <h4>Builds</h4>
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
          <p className="muted small">Open textbooks whose knowledge map and study material are already written and verified, so they can be studied straight away.</p>
          <StarterShelf starters={shelf} {...shelfProps} />
        </details>
      )}
    </>
  );
}

function BookCard({ book, jobs, onChanged }: { book: Book; jobs: Job[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAll, setShowAll] = useState(false);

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

  return (
    <div className="card" data-book-id={book.id}>
      <div className="card-head">
        <div>
          <h2>{book.title}</h2>
          <div className="muted small">
            {book.author ? `${book.author} · ` : ""}
            {book.format.toUpperCase()} · {book.n_pages} {book.format === "pdf" ? "pages" : "sections"} · {book.chapters.length} chapters
          </div>
        </div>
        <div className="row">
          <Link className={`btn btn-small${graphReady ? " btn-primary" : ""}`} to={`/books/${book.id}/today`}>
            Today
          </Link>
          <Link className="btn btn-small" to={`/books/${book.id}/progress`}>
            Progress
          </Link>
          <button className="btn btn-ghost btn-small btn-danger" onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        </div>
      </div>

      <div className="stats" style={{ marginBottom: 12 }}>
        <div className="stat">
          <div className="row row-between">
            <div>
              <div className="stat-label">Knowledge graph</div>
              <div style={{ marginTop: 2 }}>
                {graphReady ? (
                  <>
                    <b>{book.graph.n_nodes}</b> concepts · <b>{book.graph.n_edges}</b> links
                  </>
                ) : (
                  <BuildBadge status={book.graph.status} />
                )}
              </div>
            </div>
            <div className="row">
              {graphReady && (
                <Link className="btn btn-small" to={`/books/${book.id}/graph`}>
                  Open map
                </Link>
              )}
              <button className="btn btn-small" disabled={busy || building()} onClick={() => build({ kind: "graph" })} title="Extract concepts and prerequisite links for the whole book">
                {graphReady ? "Rebuild" : "Build graph"}
              </button>
            </div>
          </div>
        </div>
        <div className="stat">
          <div className="row row-between">
            <div>
              <div className="stat-label">Diagnostic</div>
              <div style={{ marginTop: 2 }}>
                {book.diagnostic_bank.status === "ready" ? (
                  <>
                    <b>{book.diagnostic_bank.n_items}</b> items · <b>{book.diagnostic_bank.n_nodes_covered}</b> concepts covered
                  </>
                ) : (
                  <BuildBadge status={book.diagnostic_bank.status} />
                )}
              </div>
            </div>
            <div className="row">
              {book.diagnostic_bank.status === "ready" && (
                <Link className="btn btn-small" to={`/books/${book.id}/diagnostic`}>
                  Take diagnostic
                </Link>
              )}
              <button
                className="btn btn-small"
                disabled={busy || building() || !graphReady}
                onClick={() => build({ kind: "diagnostic_bank" })}
                title={graphReady ? "Generate and verify a diagnostic item per concept" : "Build the knowledge graph first"}
              >
                {book.diagnostic_bank.status === "ready" ? "Rebuild" : "Build bank"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {error && <ErrorNote error={error} />}

      <div className="table-scroll">
        <table className="stack">
          <thead>
            <tr>
              <th>#</th>
              <th>Chapter</th>
              <th>Pages</th>
              <th>Study build</th>
              <th>Arm</th>
              <th className="num">Studied</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {chapters.map((c) => (
              <ChapterRow key={c.id} chapter={c} busy={busy || building(c.id)} onBuild={(baseline) => build({ kind: "chapter", chapter_ids: [c.id], baseline })} />
            ))}
          </tbody>
        </table>
      </div>
      {many && (
        <button className="btn btn-ghost btn-small" style={{ marginTop: 8 }} onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Show fewer" : `Show all ${book.chapters.length} chapters`}
        </button>
      )}

      {confirmDelete && (
        <Modal title={`Delete “${book.title}”?`} onClose={() => setConfirmDelete(false)}>
          <p>This removes the book, its generated items, the knowledge graph and all study records for it. It cannot be undone.</p>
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

function ChapterRow({ chapter: c, busy, onBuild }: { chapter: ChapterSummary; busy: boolean; onBuild: (baseline: boolean) => void }) {
  const s = c.stage0;
  return (
    <tr>
      <td className="muted mono stack-hide">{c.number ?? "–"}</td>
      <td className="stack-head">
        {c.number !== null && <span className="stack-only muted">{c.number}.&nbsp;</span>}
        {s.status === "ready" ? <Link to={`/chapters/${c.id}`}>{c.title}</Link> : c.title}
      </td>
      <td className="muted nowrap" data-label="Pages">
        {c.page_start}–{c.page_end}
      </td>
      <td data-label="Study build" className={s.status === "none" ? "stack-hide" : ""}>
        <div className="row">
          <BuildBadge status={s.status} />
          {s.status === "ready" && (
            <span className="muted small">
              {c.condition === "baseline" ? `${s.n_items} sealed items` : `${s.n_concepts} concepts · ${s.n_items} items`}
              {s.n_rejected > 0 ? ` · ${s.n_rejected} rejected` : ""}
            </span>
          )}
        </div>
      </td>
      <td data-label="Arm" className={c.condition ? "" : "stack-hide"}>
        {c.condition ? <Badge tone={c.condition === "crucible" ? "accent" : "neutral"}>{c.condition}</Badge> : <span className="muted">–</span>}
      </td>
      <td className={`num muted nowrap${c.study.total_seconds > 0 ? "" : " stack-hide"}`} data-label="Studied">
        {c.study.total_seconds > 0 ? fmtDuration(c.study.total_seconds) : "–"}
      </td>
      <td>
        <div className="table-actions">
          {s.status === "ready" ? (
            <Link className="btn btn-small" to={`/chapters/${c.id}`}>
              Open
            </Link>
          ) : (
            <>
              <button className="btn btn-small" disabled={busy || s.status === "building"} onClick={() => onBuild(false)} title="Concepts, verified prediction scenarios, practice variants and a sealed test">
                {s.status === "error" ? "Retry build" : "Build"}
              </button>
              <button
                className="btn btn-small btn-ghost"
                disabled={busy || s.status === "building"}
                onClick={() => onBuild(true)}
                title="Textbook-only arm of the self-experiment: builds only the sealed test"
              >
                As baseline
              </button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}
