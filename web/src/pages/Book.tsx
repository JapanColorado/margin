// /books/:id — a book's own page (the Library's rows, Today's book titles and the crumbs of its
// map, plan, Progress and placement quiz lead here). Every control for the book is in view, in
// sections from top to bottom: the header (title, format, the mode and its switch, the main
// actions), then for a Study book: setting up (the trail and the next step, while it is set up),
// jobs, chapters (one table: status, numbers, Open and Prepare, Mark read or unread), the concept
// map, the placement quiz, the plan and preparing ahead; for a Read-only book: jobs and its
// chapters. A Study chapter that comes after one not read yet on the map says so ("After
// Chapter 5") in place of Open and Prepare; it can still be opened from its title. Then, for
// either: the self-experiment, a web book's page (Fetch a fresh copy) and Read aloud (Render on Colab).
// Delete this book ends both. The concept map itself is /books/:id/graph.
//
// A section is a component that takes the page's `BookCtx` and renders a <BookSection> (or
// nothing); adding one is a line in BookPage's list.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, Book, BuildRequest, ChapterSummary, TodayBook } from "../api";
import { ModeBadge, ModeSwitch } from "../components/BookMode";
import { BookExperimentControls } from "../components/BookExperiment";
import { MaterialCard, PlanLine } from "../components/BookStanding";
import { bookState, BookState, chapterLabel, chapterState, ChapterState, inExperiment, readingLink, readSome, readWhole, STATE_NAME, waitingFor, webHost } from "../components/bookState";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { chapterList, doneText, MarkReport, useMarkDialog } from "../components/MarkRead";
import { MenuItem, useContextMenu } from "../components/ContextMenu";
import { useDeleteBook } from "../components/DeleteBook";
import { RenderControls } from "../components/RenderControls";
import { WebBookControls } from "../components/WebBookControls";
import { rememberBook } from "../lib/book";
import { errText, fmtMinutes, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import "../styles/library.css";

/** What every section of the page is given. */
export interface BookCtx {
  book: Book;
  s: BookState;
  /** The book's entry on Today (its plan and preparing ahead): null for a Read-only book, or one with no text to read yet. */
  today: TodayBook | null;
  /** Today has not answered yet (the first time): until it has, a Study book's preparing is not shown
   *  among the jobs, since Today's entry shows it once here and it would flash up and go. */
  todayPending: boolean;
  /** A build is being asked for. */
  busy: boolean;
  build: (body: BuildRequest) => Promise<void>;
  /** Read the book, its jobs and its entry on Today again. */
  reload: () => void;
}

export function BookPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const jobs = useAsync(() => api.jobs(), [bookId]);
  const today = useAsync(() => api.today().catch(() => null), [bookId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => rememberBook(bookId), [bookId]);

  const reload = () => {
    book.reload();
    jobs.reload();
    today.reload();
  };
  // Poll quickly while one of the book's jobs is in flight, slowly otherwise (one may be started
  // from the CLI or by reading); read the book again when one settles or starts.
  const active = (jobs.data ?? []).filter((j) => j.book_id === bookId && isActive(j)).length;
  useInterval(() => jobs.reload(), active > 0 ? 2000 : 10_000);
  const prevActive = useRef(0);
  useEffect(() => {
    if (active !== prevActive.current) {
      book.reload();
      if (active < prevActive.current) today.reload();
    }
    prevActive.current = active;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const build = async (body: BuildRequest) => {
    setBusy(true);
    setError(null);
    try {
      await api.build(bookId, body);
      book.reload();
      jobs.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (book.loading && !book.data) return <Spinner label="Loading the book…" />;
  if (book.error || !book.data) return <ErrorNote error={book.error ?? "Book not found"} onRetry={book.reload} />;
  const b = book.data;
  const entry = b.mode === "study" ? (today.data?.books.find((x) => x.book_id === b.id) ?? null) : null;
  const todayPending = b.mode === "study" && today.data === undefined && today.loading;
  const ctx: BookCtx = { book: b, s: bookState(b, jobs.data ?? []), today: entry, todayPending, busy, build, reload };

  return (
    <div className="book-page" data-testid="book-page" data-book-id={b.id} data-mode={b.mode}>
      <BookHead ctx={ctx} />
      {error && <ErrorNote error={error} />}
      {/* The sections, top to bottom: each takes `ctx` and shows itself only when it applies. */}
      <SetupSection ctx={ctx} />
      <JobsSection ctx={ctx} />
      <ChaptersSection ctx={ctx} />
      <MapSection ctx={ctx} />
      <PlacementSection ctx={ctx} />
      <PlanSection ctx={ctx} />
      <PreparingSection ctx={ctx} />
      <ExperimentSection ctx={ctx} />
      <WebPageSection ctx={ctx} />
      <ReadAloudSection ctx={ctx} />
      <DeleteSection ctx={ctx} />
    </div>
  );
}

/** A titled block of the book's page. */
export function BookSection({ title, testid, aside, children }: { title: ReactNode; testid: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="card book-section" data-testid={testid}>
      <div className="book-section-head">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

// ---------- the header ----------

/** The title: a double-click (or Rename in its menu, a long press on a phone) turns it into an inline form (Enter saves, Escape cancels). */
function BookTitle({ book: b, onRenamed }: { book: Book; onRenamed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(b.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = () => {
    setValue(b.title);
    setError(null);
    setEditing(true);
  };
  const menu = useContextMenu([{ label: "Rename", onSelect: start, testid: "book-rename" }], { title: b.title });
  const save = async () => {
    if (value.trim() === b.title) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.renameBook(b.id, value);
      setEditing(false);
      onRenamed();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };
  if (!editing)
    return (
      <div className="book-title-line">
        <h1 {...menu} onDoubleClick={start} title="Double-click to rename" data-testid="book-title">
          {b.title}
        </h1>
      </div>
    );
  return (
    <form
      className="book-rename"
      data-testid="book-rename-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        className="input"
        value={value}
        maxLength={300}
        autoFocus
        aria-label="The book's title"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false);
        }}
        data-testid="book-rename-input"
      />
      <div className="actions">
        <button className="btn btn-primary" type="submit" disabled={saving || !value.trim()}>
          Save
        </button>
        <button className="btn" type="button" onClick={() => setEditing(false)} disabled={saving}>
          Cancel
        </button>
      </div>
      {error && <div className="field-error">{error}</div>}
    </form>
  );
}

function BookHead({ ctx }: { ctx: BookCtx }) {
  const { book: b, s } = ctx;
  return (
    <>
      <div className="crumbs">
        <Link to="/">Library</Link> / {b.title}
      </div>
      <div className="book-head">
        <div className="book-head-main">
          <BookTitle book={b} onRenamed={ctx.reload} />
          <p className="muted book-meta" data-testid="book-meta">
            {b.author ? `${b.author} · ` : ""}
            {b.format === "web" && b.source_url ? (
              <>
                Web page ·{" "}
                <a href={b.source_url} target="_blank" rel="noreferrer noopener" data-testid="book-source">
                  {webHost(b.source_url)}
                </a>
              </>
            ) : (
              <>
                {b.format.toUpperCase()} · {plural(b.n_pages, b.format === "pdf" ? "page" : "section")}
              </>
            )}
            {b.chapters.length > 0 ? ` · ${plural(s.main.length, "chapter")}` : ""}
          </p>
          <div className="book-mode-line" data-testid="book-mode-line">
            <ModeBadge mode={b.mode} />
            <ModeSwitch book={b} onChanged={() => ctx.reload()} />
          </div>
          {(ctx.today?.practice.new_later ?? 0) > 0 && (
            <p className="muted small" data-testid="book-later">
              {ctx.today!.practice.new_later} more read, not practised yet
            </p>
          )}
        </div>
        <MainActions ctx={ctx} />
      </div>
    </>
  );
}

/** The next step of a book being set up (or Continue reading), Map and Progress. */
function MainActions({ ctx }: { ctx: BookCtx }) {
  const { book: b, s, busy, build } = ctx;
  const reading = readingLink(b);
  if (b.mode === "read") {
    return (
      <div className="book-head-actions" data-testid="book-next" data-next="read">
        {b.chapters.length > 0 && reading && (
          <Link className="btn btn-primary" to={reading} data-testid="book-continue">
            {s.started ? "Continue reading" : "Open"}
          </Link>
        )}
      </div>
    );
  }
  const next = s.next;
  return (
    <div className="book-head-actions" data-testid="book-next" data-next={next.kind}>
      {next.kind === "map" ? (
        <button className="btn btn-primary" disabled={busy} onClick={() => void build({ kind: "graph" })}>
          {b.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
        </button>
      ) : next.kind === "prepare" ? (
        <button className="btn btn-primary" disabled={busy} onClick={() => void build({ kind: "chapter", chapter_ids: [next.chapter.id] })}>
          {next.chapter.stage0.status === "error" ? `Prepare ${chapterLabel(next.chapter)} again` : `Prepare ${chapterLabel(next.chapter)}`}
        </button>
      ) : next.kind === "quiz" ? (
        <>
          <Link className="btn btn-primary" to={`/books/${b.id}/diagnostic`}>
            Take the placement quiz
          </Link>
          {reading && (
            <Link className="btn" to={reading} data-testid="book-continue">
              {s.started ? "Continue reading" : "Start reading"}
            </Link>
          )}
        </>
      ) : next.kind === "study" ? (
        reading && (
          <Link className="btn btn-primary" to={reading} data-testid="book-continue">
            {s.started ? "Continue reading" : "Start reading"}
          </Link>
        )
      ) : null}
      {b.graph.n_nodes > 0 && (
        <Link className="btn" to={`/books/${b.id}/graph`} data-testid="book-open-map">
          Map
        </Link>
      )}
      <Link className="btn" to={`/books/${b.id}/progress`}>
        Progress
      </Link>
    </div>
  );
}

// ---------- setting up ----------

type Step = "added" | "mapped" | "chapter" | "placement" | "studying";
type StepState = "done" | "partial" | "todo";

/** Where a book being set up stands, as a trail of steps. */
function Trail({ steps }: { steps: { key: Step; label: ReactNode; state: StepState; note?: string }[] }) {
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

const COSTLY = "uses model time and runs in the background.";

/** A Study book being set up: the trail, and what its next step does. */
function SetupSection({ ctx }: { ctx: BookCtx }) {
  const { book: b, s } = ctx;
  if (!s.settingUp) return null;
  const steps: { key: Step; label: ReactNode; state: StepState; note?: string }[] = [
    { key: "added", label: "Added", state: "done" },
    { key: "mapped", label: s.partlyMapped ? "Concepts partly mapped" : "Concepts mapped", state: s.mapped ? "done" : s.partlyMapped ? "partial" : "todo" },
    { key: "chapter", label: "First chapter ready", state: s.ready.length > 0 ? "done" : "todo" },
    { key: "placement", label: <Term k="placement">Placement quiz</Term>, state: b.diagnostic_bank.taken ? "done" : "todo", note: "optional" },
    { key: "studying", label: "Reading", state: s.studied ? "done" : "todo" },
  ];
  const next = s.next;
  return (
    <BookSection title="Setting up" testid="book-setup">
      <Trail steps={steps} />
      <div className="book-next-note" data-testid="book-next-note">
        {next.kind === "map" ? (
          <p className="muted small">Mapping its concepts {COSTLY}</p>
        ) : next.kind === "prepare" ? (
          <p className="muted small">
            Preparing {chapterLabel(next.chapter)} {COSTLY}
          </p>
        ) : next.kind === "quiz" ? (
          <p className="muted small">The quiz uses no model time.</p>
        ) : null}
      </div>
    </BookSection>
  );
}

// ---------- jobs ----------

/** The book's jobs in flight. Preparing ahead shows its own job in its section. */
function JobsSection({ ctx }: { ctx: BookCtx }) {
  const shown = ctx.s.active.filter((j) => !((ctx.today || ctx.todayPending) && j.kind === "prepare"));
  if (!shown.length) return null;
  return (
    <BookSection title="Working in the background" testid="book-jobs">
      <div className="book-jobs">
        {shown.map((j) => (
          <JobCard key={j.id} job={j} chapters={ctx.book.chapters} onChanged={ctx.reload} />
        ))}
      </div>
    </BookSection>
  );
}

// ---------- chapters ----------

/**
 * A chapter's Mark read, or Mark unread once every section of it is read (or, in a Study book, its
 * reading is complete), as an item of its row's menu with the confirmation it opens. None while a
 * job is marking it (the row says so instead), nor on a chapter of a self-experiment.
 */
function useChapterMark(ctx: BookCtx, c: ChapterSummary, onDone: (m: MarkReport) => void): { item: MenuItem; marking: ReactNode; dialog: ReactNode } {
  const { book: b, s } = ctx;
  const undo = readWhole(c) || (b.mode === "study" && !!c.study.completed_at);
  const name = chapterLabel(c);
  const { ask, dialog } = useMarkDialog({
    bookId: b.id,
    request: undo ? { kind: "unread", body: { chapter_ids: [c.id] } } : { kind: "read", body: { chapter_ids: [c.id] } },
    title: undo ? `Mark ${name} unread?` : `Mark ${name} read?`,
    onDone,
  });
  if (c.condition !== null || inExperiment(c)) return { item: null, marking: null, dialog: null };
  if (s.active.some((j) => j.kind === "mark_read" && j.chapter_ids.includes(c.id)))
    return {
      item: null,
      marking: (
        <span className="muted small nowrap chapter-mark" data-testid="chapter-marking">
          Marking read…
        </span>
      ),
      dialog,
    };
  return { item: { label: undo ? "Mark unread" : "Mark read", onSelect: ask, testid: undo ? "chapter-mark-unread" : "chapter-mark-read" }, marking: null, dialog };
}

/** One table of the book's chapters: what each holds, Open or Prepare (or where its preparing stands, or what it comes after), and Mark read. */
function ChaptersSection({ ctx }: { ctx: BookCtx }) {
  const { book: b, s, busy, build, reload } = ctx;
  const [showAll, setShowAll] = useState(false);
  const [marked, setMarked] = useState<string | null>(null);
  const onMarked = (m: MarkReport) => {
    setMarked(doneText(m));
    reload();
  };
  if (b.chapters.length === 0) {
    return (
      <BookSection title="Chapters" testid="book-chapters">
        <p data-testid="book-no-chapters">The file does not mark its chapters.{s.building("structure") ? "" : " Finding them takes one short model call."}</p>
        {!s.building("structure") && (
          <button className="btn btn-primary" disabled={busy} onClick={() => void build({ kind: "structure" })} data-testid="find-chapters">
            Find its chapters
          </button>
        )}
      </BookSection>
    );
  }
  // Covers, contents pages and indexes are never listed (unless something was built for them);
  // appendices and other unnumbered sections are shown on request.
  const sections = b.chapters.filter((c) => !c.matter || c.stage0.status !== "none");
  const numbered = sections.filter((c) => c.number !== null);
  const main = numbered.length > 0 ? numbered : sections;
  const extras = sections.length - main.length;
  const chapters = showAll ? sections : main;
  const study = b.mode === "study";
  const paged = b.format !== "web"; // a web page's "pages" are its parts: no use to the reader
  const readingId = s.started ? b.resume.chapter_id : null;
  return (
    <BookSection title="Chapters" testid="book-chapters">
      <div className="table-scroll">
        <table className="stack book-chapters">
          <thead>
            <tr>
              <th>Chapter</th>
              {paged && <th>Pages</th>}
              {study && (
                <>
                  <th className="num">Concepts</th>
                  <th className="num">Questions</th>
                  <th className="num">Time</th>
                </>
              )}
              <th />
            </tr>
          </thead>
          <tbody>
            {chapters.map((c) =>
              study ? (
                <StudyRow
                  key={c.id}
                  ctx={ctx}
                  chapter={c}
                  reading={c.id === readingId}
                  paged={paged}
                  busy={busy}
                  onBuild={() => void build({ kind: "chapter", chapter_ids: [c.id] })}
                  onMarked={onMarked}
                />
              ) : (
                <ReadRow key={c.id} ctx={ctx} chapter={c} reading={c.id === readingId} paged={paged} onMarked={onMarked} />
              ),
            )}
          </tbody>
        </table>
      </div>
      {extras > 0 && (
        <button className="btn btn-ghost btn-small" style={{ marginTop: 8 }} onClick={() => setShowAll((x) => !x)} data-testid="show-appendices">
          {showAll ? "Hide the appendices" : `Show the ${extras === 1 ? "appendix" : `${extras} appendices and other sections`}`}
        </button>
      )}
      {marked && (
        <div className="note note-ok" role="status" data-testid="mark-done">
          {marked}
        </div>
      )}
    </BookSection>
  );
}

function ChapterTitle({
  chapter: c,
  to,
  reading,
  studied = false,
  readingOnly = false,
}: {
  chapter: ChapterSummary;
  to: string | null;
  reading: boolean;
  studied?: boolean;
  readingOnly?: boolean;
}) {
  return (
    <span className="chapter-title">
      {c.number !== null && <span className="muted">{c.number}.&nbsp;</span>}
      {to ? <Link to={to}>{c.title}</Link> : c.title}
      {studied && (
        <span className="chapter-studied" title="Studied">
          {" "}
          <span aria-hidden="true">✓</span>
          <span className="sr-only">studied</span>
        </span>
      )}
      {reading && (
        <>
          {" "}
          <Badge tone="info">reading</Badge>
        </>
      )}
      {readingOnly && (
        <>
          {" "}
          <Badge>
            <Term k="reading_only" />
          </Badge>
        </>
      )}
    </span>
  );
}

function PagesCell({ chapter: c }: { chapter: ChapterSummary }) {
  return (
    <td className="muted nowrap chapter-fact" data-label="Pages">
      <span className="stack-only">pp. </span>
      {c.page_start}–{c.page_end}
    </td>
  );
}

/** A count with its noun on a phone, where the table's head is out of sight ("4 concepts"). */
function Count({ n, noun }: { n: number; noun: string }) {
  return (
    <>
      {n}
      <span className="stack-only"> {n === 1 ? noun : `${noun}s`}</span>
    </>
  );
}

/** "After Chapter 5": what a chapter not open to read yet comes after, in place of Open. */
function AfterNote({ chapter: c }: { chapter: ChapterSummary }) {
  const after = waitingFor(c);
  return (
    <span className="muted small chapter-after" data-testid="chapter-after">
      After {chapterList(after)}
    </span>
  );
}

/** Whether a Study chapter offers Prepare (or Try again, after a failure). */
const preparable = (c: ChapterSummary, state: ChapterState) =>
  !(state === "building" || state === "queued" || state === "ready" || state === "studied" || state === "read") && !waitingFor(c).length && !inExperiment(c);

/** What a chapter shows beside its numbers: where its preparing stands, what it comes after, or Prepare. Open is its title (and its menu). */
function StudyAction({ chapter: c, state, busy, onBuild }: { chapter: ChapterSummary; state: ChapterState; busy: boolean; onBuild: () => void }) {
  if (state === "building" || state === "queued") return <span className="muted small">{STATE_NAME[state]}</span>;
  if (waitingFor(c).length) return <AfterNote chapter={c} />;
  if (!preparable(c, state)) return null;
  return (
    <>
      {state === "error" && <span className="is-bad small chapter-failed">Failed</span>}
      <button className="btn btn-small" disabled={busy} onClick={onBuild}>
        {state === "error" ? "Try again" : "Prepare"}
      </button>
    </>
  );
}

/** A Read-only book's chapter: its title opens it; its menu has Open and Mark read or unread. */
function ReadRow({ ctx, chapter: c, reading, paged, onMarked }: { ctx: BookCtx; chapter: ChapterSummary; reading: boolean; paged: boolean; onMarked: (m: MarkReport) => void }) {
  const navigate = useNavigate();
  const mark = useChapterMark(ctx, c, onMarked);
  const to = `/chapters/${c.id}/read`;
  const menu = useContextMenu(() => [{ label: "Open", onSelect: () => navigate(to) }, mark.item], { title: chapterLabel(c) });
  return (
    <tr data-chapter-id={c.id} data-chapter={c.id} {...menu}>
      <td className="stack-head">
        <ChapterTitle chapter={c} to={to} reading={reading} />
      </td>
      {paged && <PagesCell chapter={c} />}
      <td className="chapter-action">
        <div className="table-actions">
          {waitingFor(c).length > 0 && <AfterNote chapter={c} />}
          {mark.marking}
        </div>
        {mark.dialog}
      </td>
    </tr>
  );
}

/** A Study book's chapter: its numbers, Prepare (or how its preparing stands), and a menu with Open, Read, Prepare and Mark read or unread. */
function StudyRow({
  ctx,
  chapter: c,
  reading,
  paged,
  busy,
  onBuild,
  onMarked,
}: {
  ctx: BookCtx;
  chapter: ChapterSummary;
  reading: boolean;
  paged: boolean;
  busy: boolean;
  onBuild: () => void;
  onMarked: (m: MarkReport) => void;
}) {
  const navigate = useNavigate();
  const state = chapterState(c);
  const ready = c.stage0.status === "ready";
  const s = c.stage0;
  const concepts = ready ? s.n_concepts : c.graph.n_nodes;
  const minutes = c.study.total_seconds > 0 ? Math.max(1, Math.round(c.study.total_seconds / 60)) : 0;
  // A reading-only chapter of an experiment has no questions by design: no count of nothing.
  const counted = ready && (s.n_items > 0 || c.condition !== "baseline");
  const to = ready || readSome(c) || waitingFor(c).length > 0 ? `/chapters/${c.id}` : null;
  const mark = useChapterMark(ctx, c, onMarked);
  const menu = useContextMenu(
    () => [
      to && { label: "Open", onSelect: () => navigate(to) },
      ready && !waitingFor(c).length && { label: "Read", onSelect: () => navigate(`/chapters/${c.id}/read`) },
      preparable(c, state) && { label: state === "error" ? "Prepare again" : "Prepare", onSelect: onBuild, disabled: busy },
      "-",
      mark.item,
    ],
    { title: chapterLabel(c) },
  );
  return (
    <tr data-chapter-id={c.id} data-chapter-state={state} {...menu}>
      <td className="stack-head">
        <ChapterTitle chapter={c} to={to} reading={reading} studied={state === "studied"} readingOnly={c.condition === "baseline"} />
      </td>
      {paged && <PagesCell chapter={c} />}
      <td className={`num chapter-fact${concepts > 0 ? "" : " stack-hide"}`} data-label="Concepts">
        {concepts > 0 ? <Count n={concepts} noun="concept" /> : "–"}
      </td>
      <td className={`num nowrap chapter-fact${counted ? "" : " stack-hide"}`} data-label="Questions">
        {counted ? <Count n={s.n_items} noun="question" /> : "–"}
        {counted && s.n_rejected > 0 && <span className="muted small"> ({s.n_rejected} turned down)</span>}
      </td>
      <td className={`num muted nowrap chapter-fact${minutes > 0 ? "" : " stack-hide"}`} data-label="Time">
        {minutes > 0 ? fmtMinutes(minutes) : "–"}
      </td>
      <td className="chapter-action">
        <div className="table-actions">
          <StudyAction chapter={c} state={state} busy={busy} onBuild={onBuild} />
          {mark.marking}
        </div>
        {mark.dialog}
      </td>
    </tr>
  );
}

// ---------- the concept map ----------

function MapSection({ ctx }: { ctx: BookCtx }) {
  const { book: b, s, busy, build } = ctx;
  if (b.mode !== "study") return null;
  const drawing = s.building("graph");
  // A book whose next step is mapping has that button in its header already.
  const offer = !drawing && s.next.kind !== "map";
  return (
    <BookSection title="Concept map" testid="book-map">
      <div className="book-control">
        <p className="small" data-testid="map-state">
          {drawing ? (
            <span className="muted">Being drawn now</span>
          ) : s.mapped ? (
            <>
              {plural(b.graph.n_nodes, "concept")} · {plural(b.graph.n_edges, "link")}
            </>
          ) : s.partlyMapped ? (
            <>Partly mapped: {plural(b.graph.n_nodes, "concept")}, from the chapters prepared so far</>
          ) : b.graph.status === "error" ? (
            <span className="is-bad">Mapping failed</span>
          ) : (
            <span className="muted">Not drawn yet</span>
          )}
        </p>
        <span className="book-control-actions">
          {offer && (
            <button className="btn btn-small" disabled={busy} onClick={() => void build({ kind: "graph" })} data-testid="map-build">
              {s.mapped ? "Map the book again" : s.partlyMapped ? "Map the rest of the book" : b.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
            </button>
          )}
        </span>
      </div>
    </BookSection>
  );
}

// ---------- the placement quiz ----------

function PlacementSection({ ctx }: { ctx: BookCtx }) {
  const { book: b, busy, build } = ctx;
  if (b.mode !== "study") return null;
  const bank = b.diagnostic_bank;
  const hasQuestions = bank.n_items > 0;
  const rest = bank.n_nodes_total > 0 && bank.n_nodes_covered < bank.n_nodes_total && bank.status !== "building";
  const topups = (bank.topup_chapter_ids ?? []).map((id) => b.chapters.find((c) => c.id === id)).filter((c): c is ChapterSummary => !!c);
  const checks = (bank.check_chapter_ids ?? []).map((id) => b.chapters.find((c) => c.id === id)).filter((c): c is ChapterSummary => !!c);
  return (
    <BookSection title="Placement quiz" testid="book-placement">
      <div className="book-control">
        <p className="small" data-testid="placement-state">
          {bank.n_nodes_total > 0 ? (
            <>
              {bank.n_nodes_covered} of {plural(bank.n_nodes_total, "concept")} have placement questions
              {bank.taken ? " · taken" : ""}
            </>
          ) : (
            <span className="muted">No concepts yet</span>
          )}
          {bank.status === "building" && <span className="muted"> · more being written</span>}
          {bank.status === "error" && <span className="is-bad"> · writing more failed</span>}
        </p>
        <div className="row">
          {hasQuestions && ctx.s.next.kind !== "quiz" && (
            <Link className="btn btn-small" to={`/books/${b.id}/diagnostic`}>
              {bank.taken ? "Take it again" : "Take it"}
            </Link>
          )}
          {rest && (
            <button className="btn btn-small" disabled={busy} onClick={() => void build({ kind: "diagnostic_bank" })} data-testid="placement-write">
              {bank.status === "error" ? "Try again" : hasQuestions ? "Write the rest" : "Write the quiz"}
            </button>
          )}
        </div>
      </div>
      {checks.length > 0 && (
        <p className="book-suggest" data-testid="placement-check">
          {chapterList(checks)} {checks.length === 1 ? "is" : "are"} marked read.{" "}
          <Link to={`/books/${b.id}/diagnostic?chapters=${checks.map((c) => c.id).join(",")}`}>Check what you already know in {checks.length === 1 ? "it" : "them"}</Link>.
        </p>
      )}
      {topups.map((c) => (
        <p className="book-suggest" data-testid="placement-topup" key={c.id}>
          {chapterLabel(c)} is ready. <Link to={`/books/${b.id}/diagnostic?chapters=${c.id}`}>Check what you already know in it</Link>.
        </p>
      ))}
    </BookSection>
  );
}

// ---------- the plan and preparing ahead (components/BookStanding.tsx) ----------

/** Before a book has concepts (none mapped, no chapter prepared) there is nothing to plan or prepare ahead. */
const nothingToPlan = (ctx: BookCtx) => ctx.book.graph.n_nodes === 0 && ctx.s.ready.length === 0;

function PlanSection({ ctx }: { ctx: BookCtx }) {
  if (nothingToPlan(ctx) || !ctx.today) return null;
  return (
    <BookSection title="Plan" testid="book-plan">
      <PlanLine book={ctx.today} />
    </BookSection>
  );
}

function PreparingSection({ ctx }: { ctx: BookCtx }) {
  if (nothingToPlan(ctx) || !ctx.today) return null;
  return (
    <BookSection title="Preparing ahead" testid="book-preparing">
      <MaterialCard key={ctx.today.book_id} book={ctx.today} onChanged={ctx.reload} />
    </BookSection>
  );
}

// ---------- the experiment ----------

/** The self-experiment (pages/Experiment.tsx), on any book with chapters: where it stands, the
 * way in to set one up or open it, Withdraw behind its confirmation, and the withdrawn ones. */
function ExperimentSection({ ctx }: { ctx: BookCtx }) {
  const { book: b } = ctx;
  if (b.chapters.length === 0) return null;
  return (
    <BookSection title="Self-experiment" testid="book-experiment">
      <BookExperimentControls bookId={b.id} onChanged={ctx.reload} />
    </BookSection>
  );
}

// ---------- a web page, and reading aloud ----------

/** A web book: where it came from, and Fetch a fresh copy with its report. */
function WebPageSection({ ctx }: { ctx: BookCtx }) {
  const { book: b } = ctx;
  if (b.format !== "web" || !b.source_url) return null;
  return (
    <BookSection title="Web page" testid="book-web">
      <WebBookControls book={b} onChanged={() => ctx.reload()} />
    </BookSection>
  );
}

/** Read aloud: Render on Colab, its progress and Stop rendering, or what blocks it. */
function ReadAloudSection({ ctx }: { ctx: BookCtx }) {
  if (ctx.book.chapters.length === 0) return null;
  return (
    <BookSection title="Read aloud" testid="book-read-aloud">
      <RenderControls bookId={ctx.book.id} />
    </BookSection>
  );
}

// ---------- delete ----------

function DeleteSection({ ctx }: { ctx: BookCtx }) {
  const { book: b } = ctx;
  const navigate = useNavigate();
  const del = useDeleteBook(b, () => navigate("/", { replace: true }));
  return (
    <div className="book-delete" data-testid="book-delete">
      <button className="btn btn-ghost btn-small btn-danger" onClick={del.ask}>
        Delete this book
      </button>
      {del.dialog}
    </div>
  );
}
