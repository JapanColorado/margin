import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BuildRequest, ChapterSummary, Job } from "../api";
import { BookUpload } from "../components/BookUpload";
import { Badge, ErrorNote, Modal, Spinner } from "../components/controls";
import { MoreDetails, ScreenIntro, Term } from "../components/help";
import { chapterName, isActive, JobCard } from "../components/JobCard";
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
  const chaptersOf = (id: number) => books.data?.find((b) => b.id === id)?.chapters;
  const recentFailed = (jobs.data ?? []).filter((j) => j.status === "error").slice(0, 2);
  // A book's own jobs sit on its card; this section keeps the rest (a profile import, say).
  const loose = active.filter((j) => !books.data?.some((b) => b.id === j.book_id));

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
          written and <Term k="checked" />) before you can study it. You start that yourself, a chapter at a time; it uses model time and runs in the background.
        </p>
        <p>Each book shows its next step. After a daily session, Crucible also writes material for the next few concepts by itself, within a daily budget.</p>
      </ScreenIntro>

      {prominent && (
        <section className="section starter-section" aria-labelledby="starters-head">
          <h2 id="starters-head">Start with a starter textbook</h2>
          <p className="muted">Free textbooks that come with their concept map and checked questions, so you can begin straight away. Or add a textbook of your own below.</p>
          {starters.loading && !starters.data ? <Spinner /> : starters.error ? <ErrorNote error={starters.error} onRetry={starters.reload} /> : <StarterShelf starters={starters.data ?? []} {...shelfProps} />}
        </section>
      )}

      <BookUpload onUploaded={refresh} primary={!prominent} title={prominent ? "Or add a textbook of your own" : undefined} />

      {(loose.length > 0 || recentFailed.length > 0) && (
        <section className="section" style={{ marginTop: 20 }}>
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
type ChapterState = "none" | "queued" | "building" | "error" | "ready" | "studied";
const chapterState = (c: ChapterSummary): ChapterState => (c.stage0.status === "ready" ? (c.study.completed_at ? "studied" : "ready") : c.stage0.status);
const STATE_NAME: Record<ChapterState, string> = { none: "Not prepared", queued: "Waiting to prepare", building: "Preparing", error: "Preparing failed", ready: "Ready", studied: "Studied" };
const STATE_TONE: Record<ChapterState, "neutral" | "info" | "bad" | "ok" | "accent"> = { none: "neutral", queued: "neutral", building: "info", error: "bad", ready: "accent", studied: "ok" };

/** "Chapter 3" (or the title, for a chapter without a number), for buttons and offers. */
const chapterLabel = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `Chapter ${c.number}` : `“${c.title}”`);
/** Chapters of the self-experiment are never offered a placement quiz, nor prepared from here. */
const inExperiment = (c: ChapterSummary) => c.placement?.excluded_reason === "experiment";
/** Build jobs whose result the next step waits for. */
const BUILD_KINDS: Job["kind"][] = ["structure", "graph", "chapter", "diagnostic_bank"];

type Step = "added" | "mapped" | "chapter" | "placement" | "studying";
type StepState = "done" | "partial" | "todo";

/** Where a book stands, as a trail of steps. */
function Trail({ steps }: { steps: { key: Step; label: string; state: StepState; note?: string }[] }) {
  return (
    <ol className="book-trail" data-testid="book-trail" aria-label="Where this book stands">
      {steps.map((st) => (
        <li key={st.key} data-step={st.key} data-state={st.state}>
          <span className="book-trail-mark" aria-hidden="true">
            {st.state === "done" ? "✓" : st.state === "partial" ? "½" : ""}
          </span>
          <span>
            {st.label}
            {st.note && <span className="muted"> ({st.note})</span>}
            <span className="sr-only">{st.state === "done" ? ", done" : st.state === "partial" ? ", partly done" : ", not yet"}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function BookCard({ book, jobs, onChanged }: { book: Book; jobs: Job[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAll, setShowAll] = useState(false);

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

  // The list is the book's chapters. Covers, contents pages and indexes are never listed;
  // appendices and other unnumbered sections wait behind "Show all".
  const sections = book.chapters.filter((c) => !c.matter || c.stage0.status !== "none");
  const numbered = sections.filter((c) => c.number !== null);
  const main = numbered.length > 0 ? numbered : sections;
  const many = main.length > 12 || sections.length > main.length;
  const chapters = !many || showAll ? sections : main.slice(0, 12);
  const bank = book.diagnostic_bank;
  const mine = jobs.filter((j) => j.book_id === book.id);
  const active = mine.filter(isActive);
  const running = active.filter((j) => BUILD_KINDS.includes(j.kind));
  const runningKind = (kind: Job["kind"]) => running.some((j) => j.kind === kind);
  const mapped = book.graph.status === "ready";
  // Chapters prepared one by one have their concepts, but the whole book has not been mapped.
  const partlyMapped = !mapped && book.graph.n_nodes > 0;
  const study = book.chapters.filter((c) => !c.matter);
  const ready = study.filter((c) => c.stage0.status === "ready");
  const studied = (book.n_concepts_studied ?? 0) > 0;
  const hasQuestions = bank.n_items > 0;
  const taken = !!bank.taken;
  const toPrepare = study.find((c) => c.stage0.status !== "ready" && c.condition !== "baseline" && !inExperiment(c));
  const topups = (bank.topup_chapter_ids ?? []).map((id) => book.chapters.find((c) => c.id === id)).filter((c): c is ChapterSummary => !!c);

  // The one next step. Until a chapter is ready, a running build is the next step: its card
  // takes the button's place. Once something can be studied, the button stays and the jobs
  // show beneath it.
  type Next = { kind: "job" } | { kind: "map" } | { kind: "prepare"; chapter: ChapterSummary } | { kind: "quiz" } | { kind: "study" };
  let next: Next;
  if (runningKind("structure") || (ready.length === 0 && running.length > 0)) next = { kind: "job" };
  else if (!mapped && !partlyMapped && ready.length === 0) next = { kind: "map" };
  else if (ready.length === 0 && toPrepare) next = { kind: "prepare", chapter: toPrepare };
  else if (ready.length > 0 && hasQuestions && !taken && !studied) next = { kind: "quiz" };
  else next = { kind: "study" };

  const steps: { key: Step; label: string; state: StepState; note?: string }[] = [
    { key: "added", label: "Added", state: "done" },
    { key: "mapped", label: partlyMapped ? "Concepts partly mapped" : "Concepts mapped", state: mapped ? "done" : partlyMapped ? "partial" : "todo" },
    { key: "chapter", label: "First chapter ready", state: ready.length > 0 ? "done" : "todo" },
    { key: "placement", label: "Placement quiz", state: taken ? "done" : "todo", note: "optional" },
    { key: "studying", label: "Studying", state: studied ? "done" : "todo" },
  ];

  const status = runningKind("structure")
    ? "Finding where each chapter starts and ends."
    : mapped
      ? `${ready.length} of ${plural(study.length, "chapter")} prepared · ${plural(book.graph.n_nodes, "concept")}`
      : partlyMapped
        ? `${ready.length} of ${plural(study.length, "chapter")} prepared · partly mapped: ${plural(book.graph.n_nodes, "concept")} from the chapters prepared so far`
        : runningKind("graph")
          ? "Its concepts are being mapped."
          : book.graph.status === "error"
            ? "Mapping its concepts failed. You can try again."
            : "Not mapped yet: Crucible has to read it and map its concepts first.";

  const costly = "It uses model time and runs in the background, so you can leave it running.";
  const nextStep = (
    <div className="book-next" data-testid="book-next" data-next={next.kind}>
      {next.kind === "job" ? null : next.kind === "map" ? (
        <>
          <button className="btn btn-primary" disabled={busy} onClick={() => build({ kind: "graph" })}>
            {book.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
          </button>
          <p className="muted small">Crucible reads the whole book and maps its concepts and how they build on each other. {costly}</p>
        </>
      ) : next.kind === "prepare" ? (
        <>
          <button className="btn btn-primary" disabled={busy} onClick={() => build({ kind: "chapter", chapter_ids: [next.chapter.id] })}>
            {next.chapter.stage0.status === "error" ? `Prepare ${chapterLabel(next.chapter)} again` : `Prepare ${chapterLabel(next.chapter)}`}
          </button>
          <p className="muted small">Writes and checks the questions for {chapterName(next.chapter)}, with its placement questions. {costly}</p>
        </>
      ) : next.kind === "quiz" ? (
        <>
          <div className="row">
            <Link className="btn btn-primary" to={`/books/${book.id}/diagnostic`}>
              Take the placement quiz
            </Link>
            <Link className="btn" to={`/books/${book.id}/today`}>
              Skip and start studying
            </Link>
          </div>
          <p className="muted small">
            Optional: a short quiz on what you already know in the {ready.length === 1 ? "chapter" : "chapters"} ready so far, so you are not taught it again. It uses no model
            time. <Term k="placement">What is it?</Term>
          </p>
        </>
      ) : (
        <>
          <Link className="btn btn-primary" to={`/books/${book.id}/today`}>
            Study today
          </Link>
          <p className="muted small">Opens today’s session: new concepts and reviews, in the time you set.</p>
        </>
      )}
      {active.map((j) => (
        <JobCard key={j.id} job={j} chapters={book.chapters} onChanged={onChanged} />
      ))}
      {partlyMapped && !runningKind("graph") && next.kind !== "job" && (
        <p className="small book-next-more">
          Only the chapters you prepared are on the map.{" "}
          <button className="btn btn-small" disabled={busy} onClick={() => build({ kind: "graph" })}>
            Map the rest of the book
          </button>
        </p>
      )}
    </div>
  );

  return (
    <div className="card" data-book-id={book.id}>
      <div className="card-head">
        <div>
          <h2>{book.title}</h2>
          <p className="muted small book-status" data-testid="book-status">
            {status}
          </p>
        </div>
        <div className="book-actions">
          {book.graph.n_nodes > 0 && (
            <Link className="btn btn-small" to={`/books/${book.id}/graph`}>
              Map
            </Link>
          )}
          <Link className="btn btn-small" to={`/books/${book.id}/progress`}>
            Progress
          </Link>
        </div>
      </div>

      <Trail steps={steps} />
      {nextStep}

      {topups.map((c) => (
        <p className="book-suggest" data-testid="placement-topup" key={c.id}>
          {chapterLabel(c)} is ready. <Link to={`/books/${book.id}/diagnostic?chapters=${c.id}`}>Check what you already know in it</Link>, so you are not taught it again.
        </p>
      ))}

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
              <ChapterRow key={c.id} chapter={c} busy={busy} onBuild={() => build({ kind: "chapter", chapter_ids: [c.id] })} />
            ))}
          </tbody>
        </table>
      </div>
      {many && (
        <button className="btn btn-ghost btn-small" style={{ marginTop: 8 }} onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Show fewer" : main.length > 12 ? `Show all ${main.length} chapters${sections.length > main.length ? " and the appendices" : ""}` : "Show appendices and other sections"}
        </button>
      )}

      <div className="book-folds">
        <MoreDetails label="Chapter details" testid="chapter-details">
          <ChapterDetails chapters={chapters} busy={busy} onBaseline={(id) => build({ kind: "chapter", chapter_ids: [id], baseline: true })} />
        </MoreDetails>
        <MoreDetails label="Manage this book" testid="manage-book">
          <div className="book-manage">
            <div className="muted small">
              {book.author ? `${book.author} · ` : ""}
              {book.format.toUpperCase()} · {book.n_pages} {book.format === "pdf" ? "pages" : "sections"} · {plural(main.length, "chapter")}
            </div>
            <div className="book-manage-row" data-testid="manage-map">
              <div>
                <div className="stat-label">Concept map</div>
                <div className="small">
                  {runningKind("graph") ? (
                    <span className="muted">being drawn now</span>
                  ) : mapped ? (
                    <>
                      {plural(book.graph.n_nodes, "concept")} · {plural(book.graph.n_edges, "link")}
                    </>
                  ) : partlyMapped ? (
                    <>partly mapped: {plural(book.graph.n_nodes, "concept")} from the chapters prepared so far</>
                  ) : (
                    <span className="muted">{book.graph.status === "error" ? "mapping failed" : "not drawn yet"}</span>
                  )}
                </div>
              </div>
              {!runningKind("graph") && (
                <button className="btn btn-small" disabled={busy} onClick={() => build({ kind: "graph" })}>
                  {mapped ? "Map the book again" : partlyMapped ? "Map the rest of the book" : book.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
                </button>
              )}
            </div>
            <div className="book-manage-row" data-testid="manage-placement">
              <div>
                <div className="stat-label">
                  <Term k="placement">Placement quiz</Term>
                </div>
                <div className="small">
                  {bank.n_nodes_total > 0 ? (
                    <>
                      {bank.n_nodes_covered} of {plural(bank.n_nodes_total, "concept")} have placement questions
                      {taken ? " · taken" : ""}
                    </>
                  ) : (
                    <span className="muted">no concepts yet: map the book or prepare a chapter first</span>
                  )}
                  {bank.status === "building" && <span className="muted"> · questions being written now</span>}
                  {bank.status === "error" && <span className="is-bad"> · writing them failed last time</span>}
                </div>
              </div>
              <div className="row">
                {taken && hasQuestions && (
                  <Link className="btn btn-small" to={`/books/${book.id}/diagnostic`}>
                    Take it again
                  </Link>
                )}
                {bank.n_nodes_total > 0 && bank.n_nodes_covered < bank.n_nodes_total && bank.status !== "building" && (
                  <button className="btn btn-small" disabled={busy} onClick={() => build({ kind: "diagnostic_bank" })}>
                    {bank.status === "error" ? "Try again" : hasQuestions ? "Write questions for the rest" : "Prepare the quiz"}
                  </button>
                )}
              </div>
            </div>
            {bank.n_nodes_total > 0 && bank.n_nodes_covered < bank.n_nodes_total && bank.status !== "building" && (
              <p className="muted small">
                Placement questions come with each chapter you prepare. Writing them for the rest covers concepts in chapters that are mapped but not prepared; it uses model time
                and runs in the background.
              </p>
            )}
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
          ) : state === "none" || state === "error" ? (
            <button className="btn btn-small" disabled={busy} onClick={onBuild}>
              {state === "error" ? "Try again" : "Prepare"}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

/** Is a chapter in the placement quiz, in plain words. */
function placementWords(c: ChapterSummary): string {
  const p = c.placement;
  if (!p) return "–";
  if (p.status === "excluded")
    return p.excluded_reason === "experiment" ? "not in it (part of the experiment)" : p.excluded_reason === "textbook_only" ? "not in it (textbook only)" : "–";
  if (p.status === "taken") return "in it, taken";
  if (p.status === "ready") return "in it";
  return c.stage0.status === "ready" ? "no questions yet" : "once prepared";
}

/** The numbers behind each chapter, and the experiment's textbook-only option. */
function ChapterDetails({ chapters, busy, onBaseline }: { chapters: ChapterSummary[]; busy: boolean; onBaseline: (id: number) => void }) {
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
              <th>Placement quiz</th>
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
                  <td data-label="Placement quiz" className={c.matter ? "stack-hide" : ""} data-testid="chapter-placement">
                    {c.matter ? <span className="muted">–</span> : placementWords(c)}
                  </td>
                  <td className={`num muted nowrap${c.study.total_seconds > 0 ? "" : " stack-hide"}`} data-label="Time">
                    {c.study.total_seconds > 0 ? fmtDuration(c.study.total_seconds) : "–"}
                  </td>
                  <td>
                    {(s.status === "none" || s.status === "error") && !inExperiment(c) && (
                      <div className="table-actions">
                        <button className="btn btn-small btn-ghost" disabled={busy} onClick={() => onBaseline(c.id)}>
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
