// /books/:id — a book's own page (the Library's rows, Today's book titles and the crumbs of its
// map, plan and placement quiz lead here). Every control for the book is in view, in
// sections from top to bottom: the header (title, format, the mode and its switch, the main
// actions), then for a Study book: setting up (the trail and the next step, while it is set up),
// jobs, chapters (one table: status, numbers, Open, Mark read or unread), the concept
// map, the placement quiz, the plan and preparing ahead; for a Read-only book: jobs and its
// chapters. A Study chapter that comes after one not read yet on the map says so ("After
// Chapter 5") in place of Open; it can still be opened from its title. Then, for either: a web
// book's page (Fetch a fresh copy) and Read aloud (Render on Colab).
// Delete this book ends both. The concept map itself is /books/:id/graph. Without the server the
// page is the book as last seen (components/LastSeen.tsx), with nothing that changes it and no Read aloud.
//
// A section is a component that takes the page's `BookCtx` and renders a <BookSection> (or
// nothing); adding one is a line in BookPage's list.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, Book, BuildRequest, ChapterSummary, TodayBook } from "../api";
import { ModeBadge, ModeSwitch } from "../components/BookMode";
import { MaterialCard, PlanLine } from "../components/BookStanding";
import { bookState, BookState, chapterLabel, chapterState, ChapterState, readingLink, readWhole, STATE_NAME, waitingFor, webHost } from "../components/bookState";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { OfflineLine, useLastSeen, useOpenable } from "../components/LastSeen";
import { chapterList, doneText, MarkReport, useMarkDialog } from "../components/MarkRead";
import { useMapAgain } from "../components/MapAgain";
import { MenuItem, useContextMenu } from "../components/ContextMenu";
import { useDeleteBook } from "../components/DeleteBook";
import { RenderControls } from "../components/RenderControls";
import { WebBookControls } from "../components/WebBookControls";
import { rememberBook } from "../lib/book";
import { errText, fmtMinutes, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { OfflineMode } from "../lib/mode";
import { KeepReading } from "../offline/KeepReading";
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
  /** A build is being asked for, or the page is offline: buttons that change the book are off. */
  busy: boolean;
  /** Without the server: the book as last seen, read-only. */
  offline: boolean;
  /** Whether a link opens (offline, a section only if it is kept on this device). */
  openable: (to: string | null) => boolean;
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
  const { offline, since } = useLastSeen(reload, book);
  const openable = useOpenable(offline);
  // Poll quickly while one of the book's jobs is in flight, slowly otherwise (one may be started
  // from the CLI or by reading); read the book again when one settles or starts.
  const active = (jobs.data ?? []).filter((j) => j.book_id === bookId && isActive(j)).length;
  useInterval(() => jobs.reload(), active > 0 ? 2000 : 10_000, !offline);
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
  if ((book.error && !(offline && book.data)) || !book.data) return <ErrorNote error={book.error ?? "Book not found"} onRetry={book.reload} />;
  const b = book.data;
  const entry = b.mode === "study" ? (today.data?.books.find((x) => x.book_id === b.id) ?? null) : null;
  const todayPending = b.mode === "study" && today.data === undefined && today.loading;
  const ctx: BookCtx = { book: b, s: bookState(b, jobs.data ?? []), today: entry, todayPending, busy: busy || offline, offline, openable, build, reload };

  return (
    <OfflineMode.Provider value={offline}>
      <div className="book-page" data-testid="book-page" data-book-id={b.id} data-mode={b.mode} data-offline={offline ? "1" : undefined}>
        <BookHead ctx={ctx} />
        {offline && <OfflineLine since={since} />}
        {error && <ErrorNote error={error} />}
        {/* The sections, top to bottom: each takes `ctx` and shows itself only when it applies. */}
        <SetupSection ctx={ctx} />
        <JobsSection ctx={ctx} />
        <ChaptersSection ctx={ctx} />
        <MapSection ctx={ctx} />
        <PlacementSection ctx={ctx} />
        <PlanSection ctx={ctx} />
        <PreparingSection ctx={ctx} />
        <OfflineReadingSection ctx={ctx} />
        <WebPageSection ctx={ctx} />
        <ReadAloudSection ctx={ctx} />
        <DeleteSection ctx={ctx} />
      </div>
    </OfflineMode.Provider>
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
function BookTitle({ book: b, offline, onRenamed }: { book: Book; offline: boolean; onRenamed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(b.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = () => {
    if (offline) return;
    setValue(b.title);
    setError(null);
    setEditing(true);
  };
  const menu = useContextMenu(() => [!offline && { label: "Rename", onSelect: start, testid: "book-rename" }], { title: b.title });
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
        <h1 {...menu} onDoubleClick={start} title={offline ? undefined : "Double-click to rename"} data-testid="book-title">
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
          <BookTitle book={b} offline={ctx.offline} onRenamed={ctx.reload} />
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

/** The next step of a book being set up (or Continue reading), and the Map. */
function MainActions({ ctx }: { ctx: BookCtx }) {
  const { book: b, s, busy, build } = ctx;
  const reading = readingLink(b);
  // Offline, a section not kept on this device cannot open: the button stays, turned off.
  const continueBtn = (cls: string, label: string) =>
    reading && ctx.openable(reading) ? (
      <Link className={cls} to={reading} data-testid="book-continue">
        {label}
      </Link>
    ) : (
      <button className={cls} disabled data-testid="book-continue">
        {label}
      </button>
    );
  if (b.mode === "read") {
    return (
      <div className="book-head-actions" data-testid="book-next" data-next="read">
        {b.chapters.length > 0 && reading && continueBtn("btn btn-primary", s.started ? "Continue reading" : "Open")}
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
      ) : next.kind === "quiz" ? (
        <>
          <Link className="btn btn-primary" to={`/books/${b.id}/diagnostic`}>
            Take the placement quiz
          </Link>
          {reading && continueBtn("btn", s.started ? "Continue reading" : "Start reading")}
        </>
      ) : next.kind === "study" ? (
        reading && continueBtn("btn btn-primary", s.started ? "Continue reading" : "Start reading")
      ) : null}
      {b.graph.n_nodes > 0 && (
        <Link className="btn" to={`/books/${b.id}/graph`} data-testid="book-open-map">
          Map
        </Link>
      )}
    </div>
  );
}

// ---------- setting up ----------

type Step = "added" | "mapped" | "placement" | "studying";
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
 * job is marking it (the row says so instead).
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
  if (ctx.offline) return { item: null, marking: null, dialog };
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

/** One table of the book's chapters: what each holds, Open (or where its preparing stands, or what it comes after), and Mark read. */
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
              <th className="num">Sections read</th>
              <th className="num">Time</th>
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
}: {
  chapter: ChapterSummary;
  to: string | null;
  reading: boolean;
  studied?: boolean;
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

/** Sections read ("3 of 7", "3 of 7 sections read" on a phone, where the table's head is out of sight) and time spent. */
function ReadingCells({ chapter: c }: { chapter: ChapterSummary }) {
  const units = c.reading?.n_units ?? 0;
  const minutes = c.study.total_seconds > 0 ? Math.max(1, Math.round(c.study.total_seconds / 60)) : 0;
  return (
    <>
      <td className={`num nowrap chapter-fact${units > 0 ? "" : " stack-hide"}`} data-label="Sections read" data-testid="chapter-sections">
        {units > 0 ? (
          <>
            {c.reading?.n_read ?? 0} of {units}
            <span className="stack-only"> sections read</span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className={`num muted nowrap chapter-fact${minutes > 0 ? "" : " stack-hide"}`} data-label="Time">
        {minutes > 0 ? fmtMinutes(minutes) : "–"}
      </td>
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

/** What a chapter shows beside its numbers: where its preparing stands, or what it comes after. Open is its title (and its menu). */
function StudyAction({ chapter: c, state }: { chapter: ChapterSummary; state: ChapterState }) {
  if (state === "building") return <span className="muted small">{STATE_NAME[state]}</span>;
  if (waitingFor(c).length) return <AfterNote chapter={c} />;
  return null;
}

/** A Read-only book's chapter: its title opens it; sections read and time; its menu has Open and Mark read or unread. */
function ReadRow({ ctx, chapter: c, reading, paged, onMarked }: { ctx: BookCtx; chapter: ChapterSummary; reading: boolean; paged: boolean; onMarked: (m: MarkReport) => void }) {
  const navigate = useNavigate();
  const mark = useChapterMark(ctx, c, onMarked);
  const to = `/chapters/${c.id}`;
  const menu = useContextMenu(() => [{ label: "Open", onSelect: () => navigate(to) }, mark.item], { title: chapterLabel(c) });
  return (
    <tr data-chapter-id={c.id} data-chapter={c.id} {...menu}>
      <td className="stack-head">
        <ChapterTitle chapter={c} to={to} reading={reading} />
      </td>
      {paged && <PagesCell chapter={c} />}
      <ReadingCells chapter={c} />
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

/** A Study book's chapter: sections read, time, how its preparing stands, and a menu with Open and Mark read or unread. */
function StudyRow({
  ctx,
  chapter: c,
  reading,
  paged,
  onMarked,
}: {
  ctx: BookCtx;
  chapter: ChapterSummary;
  reading: boolean;
  paged: boolean;
  onMarked: (m: MarkReport) => void;
}) {
  const navigate = useNavigate();
  const state = chapterState(c);
  // Every chapter opens: one not prepared yet is prepared as reading reaches it.
  const to = `/chapters/${c.id}`;
  const mark = useChapterMark(ctx, c, onMarked);
  // Map again: offered on a mapped chapter that looks untouched (the server checks the rest).
  const remap = useMapAgain({ bookId: ctx.book.id, chapterIds: [c.id], title: `Map ${chapterLabel(c)} again?`, onDone: ctx.reload });
  const untouched = c.graph.n_nodes > 0 && !c.reading?.n_read && !c.study.completed_at && c.study.total_seconds === 0 && c.placement?.status !== "taken";
  const remapItem: MenuItem = untouched && ctx.s.active.length === 0 && !ctx.offline ? { label: "Map again", onSelect: remap.ask, testid: "chapter-remap" } : null;
  const menu = useContextMenu(() => [{ label: "Open", onSelect: () => navigate(to) }, "-", mark.item, remapItem], { title: chapterLabel(c) });
  return (
    <tr data-chapter-id={c.id} data-chapter-state={state} {...menu}>
      <td className="stack-head">
        <ChapterTitle chapter={c} to={to} reading={reading} studied={state === "studied"} />
      </td>
      {paged && <PagesCell chapter={c} />}
      <ReadingCells chapter={c} />
      <td className="chapter-action">
        <div className="table-actions">
          <StudyAction chapter={c} state={state} />
          {mark.marking}
        </div>
        {mark.dialog}
        {remap.dialog}
      </td>
    </tr>
  );
}

// ---------- the concept map ----------

function MapSection({ ctx }: { ctx: BookCtx }) {
  const { book: b, s, busy, build, reload } = ctx;
  const remap = useMapAgain({ bookId: b.id, chapterIds: null, title: "Map the book again?", onDone: reload });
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
            <button className="btn btn-small" disabled={busy} onClick={s.mapped ? remap.ask : () => void build({ kind: "graph" })} data-testid="map-build">
              {s.mapped ? "Map the book again" : s.partlyMapped ? "Map the rest of the book" : b.graph.status === "error" ? "Try mapping again" : "Map its concepts"}
            </button>
          )}
        </span>
      </div>
      {remap.dialog}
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
/** Keep the next sections for reading without a connection (offline/KeepReading.tsx). */
function OfflineReadingSection({ ctx }: { ctx: BookCtx }) {
  if (ctx.book.chapters.length === 0) return null;
  return (
    <BookSection title="Offline reading" testid="book-offline-reading">
      <KeepReading bookId={ctx.book.id} />
    </BookSection>
  );
}

function ReadAloudSection({ ctx }: { ctx: BookCtx }) {
  if (ctx.book.chapters.length === 0 || ctx.offline) return null;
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
      <button className="btn btn-ghost btn-small btn-danger" disabled={ctx.offline} onClick={del.ask}>
        Delete this book
      </button>
      {del.dialog}
    </div>
  );
}
