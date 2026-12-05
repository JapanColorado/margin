// Where a book stands, worked out from GET /api/books and the jobs: the Library's row and the
// book's page (pages/Book.tsx) say it the same way. A Study book being set up has one next step
// (map its concepts, prepare its first chapter, the optional placement quiz); after that it is
// studied. A Read-only book is opened, or continued where reading stopped.
import { Book, ChapterRef, ChapterSummary, Job } from "../api";
import { fmtAgo, plural } from "../lib/format";
import { isActive } from "./JobCard";

/** Every section of the chapter is read (in the Reader, or marked read). */
export const readWhole = (c: ChapterSummary) => (c.reading?.n_units ?? 0) > 0 && c.reading?.n_read === c.reading?.n_units;
/** Some section of the chapter is read. */
export const readSome = (c: ChapterSummary) => (c.reading?.n_read ?? 0) > 0;
/**
 * The chapters a chapter not read yet comes after on the map, not read yet themselves: while there
 * are any it is not open to read (Continue reading passes it over; its sections can still be
 * opened). Never any in a Read-only book.
 */
export const waitingFor = (c: ChapterSummary): ChapterRef[] => (c.reading && !c.reading.read ? (c.reading.after ?? []) : []);

/** A chapter's state for the learner, in plain words. A chapter read whole (marked read, too) is
 * Read, or Studied once its reading is complete, whether or not its questions were prepared. */
export type ChapterState = "none" | "queued" | "building" | "error" | "ready" | "read" | "studied";
export const chapterState = (c: ChapterSummary): ChapterState =>
  c.stage0.status === "ready" || readWhole(c) ? (c.study.completed_at ? "studied" : readWhole(c) ? "read" : "ready") : c.stage0.status;
export const STATE_NAME: Record<ChapterState, string> = { none: "Not prepared", queued: "Waiting to prepare", building: "Preparing", error: "Preparing failed", ready: "Ready", read: "Read", studied: "Studied" };

/** "Chapter 3" (or the title, for a chapter without a number), for buttons and offers. */
export const chapterLabel = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `Chapter ${c.number}` : `“${c.title}”`);
/** Chapters of a drafted or running self-experiment are not offered a placement quiz, nor prepared from here (the experiment prepares them). */
export const inExperiment = (c: ChapterSummary) => c.placement?.excluded_reason === "experiment";
/** Build jobs whose result a new book's next step waits for. */
const BUILD_KINDS: Job["kind"][] = ["structure", "graph", "chapter", "diagnostic_bank"];

/** A Study book's one next step while it is set up; "study" once it can be studied. */
export type NextStep = { kind: "job" } | { kind: "map" } | { kind: "prepare"; chapter: ChapterSummary } | { kind: "quiz" } | { kind: "study" };

export interface BookState {
  /** The book's chapters: covers, contents pages and indexes left out. */
  study: ChapterSummary[];
  /** The numbered ones (all of `study` when none is numbered): what "Chapter 3 of 21" counts. */
  main: ChapterSummary[];
  ready: ChapterSummary[];
  mapped: boolean;
  /** Chapters prepared one by one have their concepts, but the whole book has not been mapped. */
  partlyMapped: boolean;
  studied: boolean;
  /** The book's jobs that are queued, running or paused. */
  active: Job[];
  /** Is a build of this kind running? */
  building: (kind: Job["kind"]) => boolean;
  next: NextStep;
  /** Still being set up: the trail and the next step show on its page. */
  settingUp: boolean;
  /** The chapter reading picks up in. */
  reading: ChapterSummary | null;
  /** Read in Margin or (an imported book) left somewhere past its start in the other app. */
  started: boolean;
}

export function bookState(book: Book, jobs: Job[]): BookState {
  const study = book.chapters.filter((c) => !c.matter);
  const numbered = study.filter((c) => c.number !== null);
  const main = numbered.length > 0 ? numbered : study;
  const ready = study.filter((c) => c.stage0.status === "ready");
  const active = jobs.filter((j) => j.book_id === book.id && isActive(j));
  const running = active.filter((j) => BUILD_KINDS.includes(j.kind));
  const building = (kind: Job["kind"]) => running.some((j) => j.kind === kind);
  const mapped = book.graph.status === "ready";
  const partlyMapped = !mapped && book.graph.n_nodes > 0;
  // Sections read, or being marked read (a book read elsewhere is being read, not set up).
  const read = study.some(readSome) || active.some((j) => j.kind === "mark_read");
  const studied = (book.n_concepts_studied ?? 0) > 0 || read;
  const bank = book.diagnostic_bank;
  const toPrepare = study.find((c) => c.stage0.status !== "ready" && !readWhole(c) && !inExperiment(c));
  // Until a chapter is ready (or read), a running build is the next step. Once something can be
  // studied, studying is, with the optional quiz first.
  let next: NextStep;
  if (building("structure") || (ready.length === 0 && !read && running.length > 0)) next = { kind: "job" };
  else if (!mapped && !partlyMapped && ready.length === 0 && !read) next = { kind: "map" };
  else if (ready.length === 0 && !read && toPrepare) next = { kind: "prepare", chapter: toPrepare };
  else if (ready.length > 0 && bank.n_items > 0 && !bank.taken && !studied) next = { kind: "quiz" };
  else next = { kind: "study" };
  const reading = book.chapters.find((c) => c.id === book.resume.chapter_id) ?? null;
  // Not `resume.unit_id`: it names the first section of a book never opened once its text is cut.
  const started = book.last_read_at !== null || studied || (reading !== null && study.length > 0 && reading.id !== study[0].id);
  return { study, main, ready, mapped, partlyMapped, studied, active, building, next, settingUp: book.mode === "study" && next.kind !== "study", reading, started };
}

/** Where reading stands, as "Chapter 3 of 21" (a book of one chapter has no such line). */
function chapterOf(s: BookState): string | null {
  if (!s.reading || s.study.length < 2) return null;
  return s.reading.number !== null ? `Chapter ${s.reading.number} of ${s.main.length}` : `“${s.reading.title}”`;
}

/**
 * The Library's one line on where the owner is with a book: "Chapter 3 of 21 · 18 prepared ·
 * read today", "Chapter 2 of 26 · read 2 days ago", "Not started", or how far a new book is set up.
 */
export function whereLine(book: Book, s: BookState, now = Date.now()): string {
  const read = book.last_read_at ? `read ${fmtAgo(book.last_read_at, now)}` : null;
  const join = (parts: (string | null)[]) => {
    const line = parts.filter(Boolean).join(" · ");
    return line.charAt(0).toUpperCase() + line.slice(1);
  };
  if (book.mode === "read") {
    if (book.chapters.length === 0) return "No chapters found yet";
    // A web book not started yet says which site it came from ("From lesswrong.com · not started");
    // once it is, the row is about where reading is, as any book's (its page names the site).
    const site = book.format === "web" && book.source_url ? `from ${webHost(book.source_url)}` : null;
    if (!s.started) return join([site, "not started", s.study.length > 1 ? plural(s.study.length, "chapter") : null]);
    return join([chapterOf(s), read]) || "Started";
  }
  switch (s.next.kind) {
    case "job":
      return join(["new", "being set up"]);
    case "map":
      return join(["new", `${plural(s.study.length, "chapter")}, not mapped yet`]);
    case "prepare":
      return join(["new", `${plural(book.graph.n_nodes, "concept")} mapped`]);
  }
  const prepared = `${s.ready.length} prepared`;
  if (!s.started) return join(["not started", `${s.ready.length} of ${plural(s.study.length, "chapter")} prepared`]);
  return join([chapterOf(s), prepared, read]);
}

/** A web book's site, for its row and page ("lesswrong.com"). */
export function webHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const JOB_WORD: Record<Job["kind"], string> = {
  chapter: "Preparing",
  graph: "Mapping",
  diagnostic_bank: "Writing the quiz",
  structure: "Finding chapters",
  prepare: "Preparing ahead",
  more: "Writing practice",
  apprentice: "Writing",
  mission: "Writing",
  cards_draft: "Writing cards",
  cards_import: "Importing",
  experiment: "Preparing the experiment",
  render: "Rendering audio",
  mark_read: "Marking read",
};

/** A running job's state in a word or two ("Mapping 40%", "Paused", "Waiting"), for the Library's row. */
export function jobWord(active: Job[]): { word: string; tone: "info" | "warn" | "neutral" } | null {
  const j = active.find((x) => BUILD_KINDS.includes(x.kind)) ?? active[0];
  if (!j) return null;
  if (j.status === "paused") return { word: "Paused", tone: "warn" };
  if (j.status === "queued") return { word: "Waiting", tone: "neutral" };
  const { done, total } = j.progress;
  return { word: total > 0 && done > 0 ? `${JOB_WORD[j.kind] ?? "Working"} ${Math.round((done / total) * 100)}%` : JOB_WORD[j.kind] ?? "Working", tone: "info" };
}

/** Where "Continue reading" (or "Open", for a book not started) goes: the unit Book.resume names, else the chapter reading picks up in. */
export function readingLink(book: Book): string | null {
  if (book.resume.unit_id !== null) return `/read/${book.resume.unit_id}`;
  if (book.resume.chapter_id !== null) return `/chapters/${book.resume.chapter_id}/read`;
  return null;
}

/**
 * The order of the Library: the book read last first; books never opened after them, the one
 * added last first.
 */
export function byRecentlyRead(a: Book, b: Book): number {
  const t = (iso: string | null) => (iso ? Date.parse(iso) || 0 : null);
  const ra = t(a.last_read_at);
  const rb = t(b.last_read_at);
  if (ra !== null && rb !== null) return rb - ra || b.id - a.id;
  if (ra !== null) return -1;
  if (rb !== null) return 1;
  return (t(b.created_at) ?? 0) - (t(a.created_at) ?? 0) || b.id - a.id;
}
