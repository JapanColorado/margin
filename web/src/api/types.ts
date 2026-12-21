// The shapes of the HTTP API (docs/api.md lists the endpoints). Keep in step with the routes in src/margin/api/.

export type Confidence = 1 | 2 | 3;
export type JobStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
export type BuildStatus = "none" | "building" | "ready" | "error";
export type EdgeType = "prerequisite" | "part_of" | "contrasts_with" | "confused_with";
export type NodeKind = "concept" | "procedure" | "representation" | "condition";
export type MasteryState = "unknown" | "cleared" | "borderline" | "not_mastered";

export interface Citation {
  chunk_id: number;
  page: number | null;
  quote: string;
  section: string | null;
  /** Where the quote is in the Reader (the unit, and the block it starts in); null while the chapter has no units, and offline. */
  unit_id: number | null;
  block: number | null;
}

/** Where something is in the Reader: a unit and a block of it (nulls: nowhere yet). */
export interface ReaderPlace {
  unit_id: number | null;
  block: number | null;
}

export interface AnswerSpec {
  kind: "probability" | "number";
  unit: string | null;
  hint: string | null;
}

export type ItemRole =
  | "variant"
  | "diagnostic"
  | "sealed_test"
  | "sealed_check"
  | "recall"
  // The Reader: a stop's question (or a step of a faded problem written before December 2026)
  | "reader";

export interface ItemView {
  item_id: number;
  node_id: number | null;
  role: ItemRole;
  /** "free": free text, graded by a model against a rubric; "graph": answered on the figure. */
  kind: "numeric" | "choice" | "free" | "graph";
  title: string | null;
  setup_md: string; // may be "" (recall prompts)
  question_md: string;
  answer: AnswerSpec | null; // numeric items
  options_md: string[] | null; // choice items
  /** Free items: a suggested time, if any. */
  free: { seconds: number | null } | null;
  /**
   * A drawing shown with the question (any kind); always set for "graph". Missing (older
   * bundles, fixtures) means none.
   */
  figure?: Figure | null;
  /** Graph items: how the learner answers on the figure. Missing means none. */
  graph?: GraphSpec | null;
  /**
   * The book's own figures the question names ("Figure 9.2"), shown above it: each a Reader
   * figure block, its picture at `api.readerFigureUrl(unit_id, block)`. Missing (older bundles,
   * fixtures) means none.
   */
  book_figures?: BookFigureRef[];
  /**
   * What the calculator may do while this item is answered: "arithmetic" leaves out derivatives,
   * integrals and equation solving. Missing (older bundles, fixtures) means "full".
   */
  calculator?: CalculatorLevel;
  /** The item's book: the calculator keeps one history per book. Missing (older bundles, fixtures) means the shared history. */
  book_id?: number | null;
  /**
   * The item's concept was placed by the placement quiz and never taught, so the learner may say
   * the quiz was wrong (Api.markUnknown). Set by the item and Practice endpoints; false in an
   * offline batch.
   */
  can_mark_unknown?: boolean;
}

export type CalculatorLevel = "none" | "arithmetic" | "full";

/** A figure of the book shown with a question: the Reader's figure block with that label. */
export interface BookFigureRef {
  unit_id: number;
  block: number;
  /** "Figure 9.2" */
  label: string;
}

// ---- figures and graph questions ----

/**
 * A drawing of the diagram the textbook draws for the situation, as data (the verifier ran the
 * author's `figure(params)` and stored the normalised result). Drawn with the scene canvas code.
 */
export interface Figure {
  x: { label: string; min: number; max: number };
  y: { label: string; min: number; max: number };
  curves: { id: string; label: string; points: [number, number][]; style: "solid" | "dashed"; group: string | null }[];
  points: { id: string; label: string; x: number; y: number }[];
  regions: { id: string; label: string; polygon: [number, number][] }[];
}

export type GraphMode =
  | "regions" // tap every shaded region that applies (one or more are right)
  | "point" // tap the one marked point that answers the question
  | "curve" // tap the one curve that answers the question
  | "shift" // pick the curve that moves and which way
  | "place"; // tap anywhere on the plot to put a point where the answer is

export type GraphDirection = "left" | "right" | "up" | "down";

/** Kind "graph": how the learner answers on the figure. */
export interface GraphSpec {
  mode: GraphMode;
  /** shift only: the two ways offered. */
  directions: ["left", "right"] | ["up", "down"] | null;
}

export interface GraphAnswer {
  marks?: string[]; // regions / point / curve: the ids tapped
  curve?: string; // shift
  direction?: GraphDirection; // shift
  x?: number; // place: in the figure's own units
  y?: number;
}

/** Comes back only with the graded answer (never for a sealed item), and inside an offline batch's `sealed`. */
export interface GraphReveal {
  /** The right marks; for "place", where the point belongs. */
  correct: GraphAnswer;
  /** shift: the figure with the curve moved (the old curve dashed); place: the figure with the point marked; else null. */
  figure_after: Figure | null;
}

// ---- system ----

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail: string;
}
export interface Health {
  ok: boolean;
  version: string;
  auth_mode: "subscription" | "api_key";
  data_dir: string;
  checks: HealthCheck[];
}
export interface Usage {
  total_cost_usd: number;
  calls: number;
  by_role: {
    role: string;
    model: string;
    calls: number;
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
  }[];
  by_job: { job_id: number; kind: string; cost_usd: number; calls: number }[];
}

/** The memory model's FSRS parameters: py-fsrs's defaults, or fitted to the learner's reviews. */
export interface MemoryModel {
  reviews: number; // reviews the optimiser would learn from now (a day or more after the previous one on the same concept)
  min_reviews: number; // a fit is refused below this
  nodes: number; // concepts those reviews are on
  fitted: boolean; // fitted parameters are in use (else the defaults)
  fitted_at: string | null;
  fitted_reviews: number | null; // reviews the fit in use was made from
  parameters: number[]; // the 21 FSRS-6 weights in use
  optimizer_available: boolean; // PyTorch is installed
  running: boolean; // a fit or reset is in progress
}
/** The response to a fit or a reset: the new status, and how many concepts were replayed. */
export interface MemoryModelChange extends MemoryModel {
  replayed: number;
}

// ---- books and builds ----

export interface ChapterSummary {
  id: number;
  number: number | null;
  title: string;
  /** Cover, contents, index ...: not a unit of study. Absent on older servers. */
  matter?: boolean;
  page_start: number;
  page_end: number;
  stage0: { status: Stage0Status; n_concepts: number; n_items: number; n_rejected: number };
  graph: { status: BuildStatus; n_nodes: number };
  study: { total_seconds: number; completed_at: string | null };
  /**
   * Its sections (none until its text is prepared) and how many are read, or marked read. `read`:
   * it counts as read for the reading order (every section read or already known, or its reading
   * complete). `after`: the chapters it comes after on the map (Graph.chapters) not read yet; empty
   * when it is open to read now, and always in a Read-only book. Absent on older servers.
   */
  reading?: { n_units: number; n_read: number; read: boolean; after: ChapterRef[] };
  /** Is this chapter in the placement quiz? Absent on older servers. */
  placement?: ChapterPlacement;
}

export type Stage0Status = BuildStatus;

export interface ChapterPlacement {
  /** excluded: not offered (see excluded_reason); none: no placement questions yet; ready: questions no finished quiz has used; taken: placed by a finished quiz. */
  status: "excluded" | "none" | "ready" | "taken";
  /** matter: never (front or back matter). */
  excluded_reason: "matter" | null;
  n_nodes_covered: number;
  /** Offer a short quiz over this chapter alone (see Book.diagnostic_bank.topup_chapter_ids). */
  topup: boolean;
  /** Offer the placement check after Mark read (see Book.diagnostic_bank.check_chapter_ids). */
  check: boolean;
}

/** study: concept map, questions between paragraphs, generated practice. read: the Reader, chats,
 * notes and cards only (units shown without stops; nothing written by a model but page text). */
export type BookMode = "study" | "read";

export interface Book {
  id: number;
  title: string;
  author: string | null;
  /** web: a page fetched from its address , Read only by default; Fetch a fresh copy reads it again. */
  format: "pdf" | "epub" | "web";
  mode: BookMode;
  /** A web book's address (null for a file). */
  source_url: string | null;
  /**
   * Where reading picks up ("Continue reading"), from the chapter read last: the unit opened last
   * while unread; then the next unread section of its chapter; once that chapter is read, the
   * first open chapter not read yet after it (else from the start). Chapters not open
   * (reading.after) are passed over.
   */
  resume: { chapter_id: number | null; unit_id: number | null };
  /** When it was last read (a unit opened or finished, a note, a chat on its text); null: never opened. The Library's order. */
  last_read_at: string | null;
  n_pages: number;
  created_at: string;
  chapters: ChapterSummary[];
  /** "ready" only after the whole-book map; chapters prepared one by one leave it "none" with n_nodes > 0. */
  graph: { status: BuildStatus; n_nodes: number; n_edges: number };
  diagnostic_bank: {
    /** building: placement questions are being written (the quiz's job, or a chapter job); error: the last quiz job failed. */
    status: BuildStatus;
    n_items: number;
    n_nodes_covered: number;
    /** Active concepts in the chapters the quiz may cover. */
    n_nodes_total: number;
    /** A placement quiz has been finished. */
    taken: boolean;
    /** Chapters prepared after the quiz was taken, not yet studied: offer a short top-up quiz. */
    topup_chapter_ids: number[];
    /**
     * Chapters marked read whose placement check is ready: concepts of them were marked read and
     * nothing has shown yet whether they are known, their placement questions are written, and no
     * quiz covering them has finished since. Offer a quiz over them (`chapter_ids`; the server
     * asks at most 8 questions a chapter).
     */
    check_chapter_ids: number[];
  };
  /** Concepts with study evidence (not placement, profile or unseen tests). */
  n_concepts_studied: number;
}

// ---- starter textbooks and the first-run guide ----

export interface StarterLicense {
  name: string; // e.g. "CC BY-NC-SA 4.0"
  url: string | null;
  note: string | null;
}

/** What comes prebuilt with a starter. */
export interface StarterBuilt {
  n_chapters: number; // chapters in the book
  n_chapters_mapped: number; // chapters whose concepts are in the knowledge graph
  n_concepts: number;
  n_items: number; // verified questions included
  ready_chapters: { number: number | null; title: string }[]; // chapters with study material ready
  has_diagnostic: boolean; // a placement diagnostic bank is included
}

export interface Starter {
  slug: string;
  title: string;
  author: string;
  subject: string;
  blurb: string; // one or two sentences
  license: StarterLicense;
  attribution: string; // the credit line the licence requires
  homepage: string | null; // the publisher's page for the book
  n_pages: number;
  download_mb: number; // size of the source PDF fetched on import
  built: StarterBuilt;
  book_id: number | null; // set when already in the library
  file_missing: boolean; // in the library, but its PDF could not be fetched (page images unavailable)
}

export interface StarterImport {
  book: Book;
  file: "downloaded" | "present" | "missing";
  note: string | null;
}

export type OnboardingStep = "setup" | "book" | "you" | "plan" | "start";

export interface Onboarding {
  show: boolean; // send a first-time visitor to the guide
  started_at: string | null;
  completed_at: string | null;
  step: string | null; // where the guide was left (an OnboardingStep)
  book_id: number | null; // the book chosen in the guide
  n_books: number;
}

export interface OnboardingBody {
  step?: string;
  book_id?: number | null;
  completed?: boolean;
  restart?: boolean;
}

/** "profile" jobs have book_id 0. */
/** How close a numeric guess came (lib/grading.ts::predictionVerdict). */
export type Verdict = "hit" | "near" | "miss";

/** more: More practice, one extra round of problems for a section's or a concept's concepts. */
/** render: a book's sections narrated, then sent to Colab to be read aloud (RenderStatus follows it). */
/** mark_read: chapters marked read before they had sections: their text prepared and cut, then marked (Mark read). */
export type JobKind = "graph" | "diagnostic_bank" | "structure" | "prepare" | "more" | "cards_draft" | "cards_import" | "render" | "mark_read";

export interface Job {
  id: number;
  kind: JobKind;
  book_id: number;
  chapter_ids: number[];
  status: JobStatus;
  progress: { stage: string; done: number; total: number; detail: string | null };
  cost_usd: number;
  error: string | null;
  resume_at: string | null;
  created_at: string;
  updated_at: string;
  log_tail: string[];
}

export interface BuildRequest {
  /** structure: find the chapters of a book whose file has no bookmarks (only while it has none). */
  kind: "graph" | "diagnostic_bank" | "structure";
  chapter_ids?: number[];
}

export interface ChunkView {
  id: number;
  text_md: string;
  page_start: number | null;
  page_end: number | null;
  section: string | null;
}

// ---- stage 0 ----

export interface ConceptSummary {
  node_id: number;
  name: string;
  description: string;
  kind: NodeKind;
  order: number;
  ready: boolean;
  n_variants: number;
  studied_at: string | null;
  study_seconds: number;
  /** The learner's state for it, as on the concept map (known, shaky, not known yet, not seen yet). */
  state: MasteryState;
}

/**
 * An unseen test. `span`: one across the chapters read since the last (learner/unseen.py), its
 * label "chapters 3–7". Older kinds (one per chapter, a check after the placement quiz) are listed only once
 * taken; an old cumulative exam never.
 */
export interface SealedTestSummary {
  id: number;
  kind: "span" | "chapter" | "diagnostic_check";
  book_id: number;
  book_title: string;
  /** An older chapter test's own chapter; null for a span. */
  chapter_id: number | null;
  chapter_title: string | null;
  /** The chapters it covers. */
  chapter_ids: number[];
  label: string;
  n_items: number;
  available_at: string | null;
  status: "locked" | "available" | "taken";
  score: number | null;
  n_correct: number | null;
  taken_at: string | null;
}

export interface ChapterDetail extends ChapterSummary {
  book_id: number;
  book_title: string;
  concepts: ConceptSummary[];
  sealed_tests: SealedTestSummary[];
}

export interface RubricMark {
  point_md: string;
  met: boolean | null;
  note: string;
}

/** Returned by every graded interaction: what it did to the learner model. */
export interface LearnerDelta {
  node_id: number;
  node_name: string;
  p_before: number;
  p_mastery: number;
  learned: boolean;
  mastered: boolean;
  newly_mastered: boolean;
  recall_before: number | null;
  due_at: string | null;
  stability_days: number | null;
}

export interface AnswerResult {
  attempt_id: number;
  /** null only while a free-text answer is ungraded (pending). */
  correct: boolean | null;
  value: number | null;
  exact: number | null;
  correct_index: number | null;
  /** Graph items: the right marks, and the figure to show now. */
  graph?: GraphReveal | null;
  solution_md: string; // free items: the model answer
  citations: Citation[];
  learner: LearnerDelta | null; // null if pending
  // free-text items only:
  score?: number | null; // 0..1; passes at 0.6
  points?: RubricMark[];
  wrong_claims?: string[];
  feedback_md?: string;
  /** The grader was unreachable: show the model answer and let the learner score themselves. */
  pending?: boolean;
  /**
   * Numeric, choice and graph items: one sentence on THIS wrong answer, only when it is a mistake
   * the author foresaw; null otherwise (never a guess at what the learner thought).
   */
  note_md?: string | null;
}

/** What Practice served the item as (PracticeEntry.context); "practice" when answered elsewhere. */
export type AnswerContext = "practice" | "review" | "prove";

export interface AnswerBody {
  /** Omitted in Practice: the server logs the answer under the day's ambient session. */
  session_id?: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  confidence?: Confidence;
  latency_ms: number;
  context?: AnswerContext;
  /** "I have no idea": an answer, counted wrong; nothing is graded and no note is given. */
  unknown?: boolean;
}

export interface SpotCheckBody {
  agree: boolean;
  /** 0..1; required when disagreeing or when the answer was pending. */
  score?: number;
  note?: string;
}

export interface SpotCheckResult {
  ok: true;
  score: number;
  /**
   * The node's state after a corrected grade was replayed through the learner model; null when
   * nothing changed, and always null for self-explanations.
   */
  learner: (LearnerView & { node_id: number }) | null;
}

// ---- sealed tests ----

export interface TestAnswer {
  item_id: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  confidence: Confidence;
  latency_ms: number;
}

export interface TestResult {
  score: number;
  n_correct: number;
  n_items: number;
  per_item: { item_id: number; correct: boolean }[];
}

// ---- audit ----

export interface GraphNode {
  id: number;
  chapter_id: number;
  chapter_number: number | null;
  name: string;
  kind: NodeKind;
  description: string;
  p_mastery: number | null;
  state: MasteryState;
  n_items: number;
  studied_at: string | null;
  /** null = no evidence at all yet (the node is "fogged"). */
  learner: LearnerView | null;
}

export type Weather = "fog" | "clear" | "cloudy" | "rain" | "storm";

export interface LearnerView {
  p_mastery: number;
  learned: boolean; // p >= 0.80
  mastered: boolean; // p >= 0.95 AND two correct answers on distinct surfaces >= 24 h apart
  spaced_ok: boolean;
  recall: number | null; // predicted probability of retrieving it right now
  weather: Weather; // recall >= .9 / >= .75 / >= .5 / below; fog = never retrieved
  stability_days: number | null;
  due_at: string | null;
  reps: number;
  lapses: number;
  transfer: { n: number; score: number | null; verified: boolean };
  /** Stated confidence minus hit rate on this node (> 0: overconfident). */
  overconfidence: number | null;
}

export interface GraphEdge {
  id: number;
  src: number;
  dst: number;
  type: EdgeType;
  confidence: number;
  origin: "model" | "user";
  rationale: string | null;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: { n_nodes: number; n_edges: number; by_type: Record<EdgeType, number> };
  /** Every chapter of the book in reading order (matter left out), and what it comes after. Absent on older servers. */
  chapters?: GraphChapter[];
}

/** A chapter's place in the reading order: what the map's arrows say it comes after. */
export interface GraphChapter {
  id: number;
  /** The map's arrows into it (`linked`), else the chapter before it in the book (none for the first). */
  after: number[];
  /** `after` holds the map's arrows (components/chapterLinks.ts `main`, worked out on the server). */
  linked: boolean;
}

export interface NodeDetail {
  node: GraphNode;
  /** Placed by the placement quiz, never taught, and still treated as possibly known: see Api.markUnknown. */
  can_mark_unknown?: boolean;
  /** Marked as not known and not taught since: the mark can still be taken back (Api.unmarkUnknown). */
  marked_unknown?: boolean;
  citations: Citation[];
  edges_in: GraphEdge[];
  edges_out: GraphEdge[];
  /** The reader unit that introduces it (null until the chapter's units exist). */
  unit_id: number | null;
  /** Its verified practice problems (Practice scoped to the concept). Missing offline. */
  n_practice?: number;
  /** More practice being written for it now (Api.moreForConcept). Missing offline. */
  more_job_id?: number | null;
}

export interface ReviewStats {
  target: number;
  reviewed: number;
  correct: number;
  precision: number | null;
  ci_low: number | null;
  ci_high: number | null;
  by_verdict: Record<string, number>;
}

export type ReviewVerdict = "correct" | "wrong" | "wrong_direction" | "wrong_type";

export interface ReviewNext {
  edge: GraphEdge | null;
  src: NodeDetail | null;
  dst: NodeDetail | null;
  stats: ReviewStats;
}

// ---- diagnostic ----

export interface DiagnosticProgress {
  run_id: number;
  /** abandoned: set aside when another quiz was started; it placed nothing. */
  status: "running" | "finished" | "abandoned";
  n_answered: number;
  elapsed_seconds: number;
  time_budget_seconds: number;
  max_items: number;
  counts: Record<MasteryState, number>;
  expected_remaining: number;
  /** A top-up's chapters; null for the whole book. */
  chapter_ids: number[] | null;
  /** Finished runs: the chapters it placed (null otherwise, and for older runs). */
  covered_chapter_ids: number[] | null;
  /** Finished runs: concepts placed at or above the level daily sessions treat as learned, so not taught. */
  n_not_taught: number | null;
}

export interface DiagnosticNext {
  done: boolean;
  item: ItemView | null;
  progress: DiagnosticProgress;
}

export interface DiagnosticAnswerBody {
  item_id: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  dont_know?: boolean;
  confidence: Confidence;
  latency_ms: number;
}

// ---- stage 2: plan, daily session, queues ----

export interface PlanForecast {
  n_path: number; // goal nodes plus everything they rest on
  n_learned: number;
  n_mastered: number;
  n_remaining: number;
  minutes_per_concept: number; // the learner's own median
  minutes_left: number;
  review_minutes_per_session: number;
  sessions_left: number;
  date: string | null; // forecast completion date; null when nothing is left
  on_track: boolean | null; // against exam_date; null without one
}

export interface Plan {
  book_id: number;
  goal_chapter_ids: number[];
  goal_node_ids: number[]; // both empty = the whole book
  daily_minutes: number;
  days_per_week: number;
  exam_date: string | null; // ISO date
  is_default: boolean; // true until the learner saves a plan
  /** The goal nodes and what they rest on, prerequisites first; null when the goal is the whole book. */
  path_node_ids: number[] | null;
  forecast: PlanForecast;
}

export interface PlanBody {
  goal_chapter_ids?: number[];
  goal_node_ids?: number[];
  daily_minutes: number;
  days_per_week: number;
  exam_date?: string | null;
}

/** What marking a concept as not known, or taking the mark back, returns: the concept as it now stands. */
export interface MarkUnknownResult {
  node: GraphNode;
}

// ---- Today: two doors (Read, Practice) ----

/** "Continue reading": the unit Book.resume names. */
export interface TodayRead {
  /** The unit to open (GET /api/reader/units/{id}). */
  unit_id: number;
  unit_title: string;
  chapter_id: number;
  chapter_title: string;
  chapter_number: number | null;
  /** Reading time of this unit. */
  est_minutes: number;
  /** Always 1. */
  n_units: number;
  /** The concepts it introduces that are new to the learner. */
  new_concepts: string[];
  /** Its questions are written (a Read-only book: always true, it has none). */
  prepared: boolean;
}

/**
 * Today's share of Practice (also the `counts` of GET /api/practice/next): concepts and cards,
 * within the daily limits (`review.max_reviews_per_day` for reviews, `review.new_concepts_per_day`
 * for concepts entering Practice). It reaches zero when today's work is done.
 */
export interface PracticeCounts {
  /** Concepts with a review due now, within today's review cap (shared with cards in review). */
  due: number;
  /** Concepts read and not yet known (problems on what was just read): those in learning, and new ones within today's allowance. */
  practice: number;
  /** Concepts the placement quiz left borderline: a two-question check (new ones within today's allowance). */
  prove: number;
  /** New concepts (read, or left borderline) beyond today's allowance: they wait for later days and are not counted as waiting. */
  new_later: number;
  /** With chapters or concepts chosen: their unanswered problems beyond the queue. */
  extra: number;
  /** Cards due today (learning ones due now), those in review within today's review cap. */
  cards_due: number;
  /** New cards that can be introduced today. */
  cards_new: number;
  /** Cards in the scope, suspended ones included. */
  cards_total: number;
  /** Questions answered in Practice today in this scope: concept problems and cards. */
  answered_today: number;
}

/** One of the coming practice days (from 4 am): what falls due on each side. Today holds the overdue. */
export interface PracticeForecastDay {
  date: string;
  concepts: number;
  cards: number;
}

/** A More practice job: poll it (Api.job), then practise `node_ids`. */
export interface MoreStarted {
  job_id: number;
  node_ids: number[];
}

export interface TodayBook {
  book_id: number;
  title: string;
  /** A Read-only book: no concepts or generated practice; `practice` counts its cards. */
  mode: BookMode;
  /** null when every unit has been read, or nothing new can be read yet. */
  read: TodayRead | null;
  practice: PracticeCounts;
  concepts: { total: number; learned: number; mastered: number };
  /** Sections cut so far (a chapter is cut as reading reaches it) and how many are read. */
  sections: { total: number; read: number };
  /** Chapters (front and back matter left out) and how many count as read (ChapterSummary.reading.read). */
  chapters: { total: number; read: number };
  /** Shown on the book's page (the concept map), with `stock`. */
  plan: Plan;
  /** Chapters marked read whose placement check is ready (Book.diagnostic_bank.check_chapter_ids). */
  placement_check: number[];
  /** The book's unseen test, once it is ready to take (Study books only). */
  unseen_test: { id: number; label: string } | null;
  /** What is still to be written just ahead of the reading. */
  stock: {
    /** Concepts already met, coming due with too few unseen problems left. */
    review_needed: number;
    /** The next sections whose questions are not written yet. */
    units_needed: number;
    /** Their concepts without practice problems yet. */
    pools_needed: number;
    /** Chapters ahead whose text has not been prepared yet. */
    text_needed: number;
    job_id: number | null;
    spent_today_usd: number;
    auto: boolean;
  };
}

/** GET /api/today: every book in progress, the most recently used first. */
export interface TodayView {
  day: string;
  books: TodayBook[];
  /** All of Practice: every book's concepts and every card. */
  practice: PracticeCounts;
}

// ---- Practice: one question at a time ----

export type PracticeReason = "due" | "overconfident" | "shaky" | "new" | "borderline" | "extra";

/** A concept problem in Practice. */
export interface PracticeItemEntry {
  kind: "item";
  /** Pass as `context` when answering. */
  context: AnswerContext;
  reason: PracticeReason;
  /** A question seen before, served because no unseen one was left. */
  repeat: boolean;
  node_id: number;
  node_name: string;
  chapter_id: number;
  /** The concept's book. */
  book_id?: number;
  item: ItemView;
}

/** A card in Practice: answer it with answerCard, or revealCard when it is self-rated. */
export interface PracticeCardEntry {
  kind: "card";
  /** ahead: in learning, due within the next 20 minutes. */
  reason: "due" | "new" | "ahead";
  card: PracticeCard;
}

/** One thing to do in Practice; `kind` says which. */
export type PracticeEntry = PracticeItemEntry | PracticeCardEntry;

/** GET /api/practice/next */
export interface PracticeNext {
  next: PracticeEntry | null;
  counts: PracticeCounts;
  /** The book, when the scope is some or all of one book's concepts (no decks or tags). */
  book_id: number | null;
}

/**
 * What Practice covers (the query of /practice and of GET /api/practice/next): the union of what it
 * names; nothing is everything. Decks (with subdecks) and tags (card sections) hold cards only;
 * books, chapters and concepts hold their concepts and the cards about them.
 */
export interface PracticeScope {
  decks?: number[];
  books?: number[];
  chapters?: number[];
  tags?: string[];
  nodes?: number[];
}

/** GET /api/practice/scopes: the picker's tree. due: concepts waiting and cards due; new: new cards within today's allowance. */
export interface PracticeScopes {
  all: { due: number; new: number };
  decks: CardDeck[];
  books: PracticeBookScope[];
  new_left_today: number;
  new_per_day: number;
}
export interface PracticeBookScope {
  id: number;
  title: string;
  due: number;
  new: number;
  /** In reading order. */
  chapters: PracticeChapterScope[];
  /** Topics (card tag groups) in no chapter. */
  sections: CardSection[];
}
export interface PracticeChapterScope {
  id: number;
  number: number | null;
  title: string;
  due: number;
  new: number;
  sections: CardSection[];
}

export interface FreeGrade {
  attempt_id: number;
  pending: boolean;
  score: number | null;
  points: RubricMark[];
  wrong_claims: string[];
  feedback_md: string;
  model_answer_md: string;
}

export interface Settings {
  timezone: string; // IANA name; "" = the server machine's zone
  push: boolean;
  /** The daily reminder's local time, "HH:MM"; "" = off. */
  reminder_at: string;
  calibration_levels: [number, number, number]; // what confidence taps 1 / 2 / 3 stand for
  target_retention: number; // from config.toml (changed through /api/config)
  prepare_auto: boolean; // from config.toml (changed through /api/config)
}

export type SettingsBody = Partial<Pick<Settings, "timezone" | "push" | "reminder_at">>;

// ---- configuration (config.toml, edited from the Settings page) ----

export type ConfigValue = number | string | boolean | number[];

export interface ConfigField {
  value: ConfigValue; // what is in effect
  default: ConfigValue; // the built-in default (a line removed from config.toml falls back to it)
  locked: string | null; // the MARGIN_* environment variable overriding it, if one is set
  kind: "int" | "float" | "bool" | "enum" | "floats" | "ints";
  min: number | null;
  max: number | null;
  choices: string[] | null; // for kind "enum"
}

export interface RoleConfig {
  role: string; // smith, solver, grader, ...
  model: string;
  effort: string;
  default_model: string;
  default_effort: string;
  model_locked: string | null;
  effort_locked: string | null;
}

export interface ConfigView {
  path: string; // config.toml on the server machine
  /** Keyed by "section.name": auth.mode, limits.max_job_usd, review.target_retention, ... (never server.token). */
  fields: Record<string, ConfigField>;
  roles: RoleConfig[];
  models: string[]; // model ids to offer
  efforts: string[];
  /** The API key (chats always use it; builds only in api_key mode): from the environment, a key saved from this page, or none. */
  api_key: { source: "env" | "stored" | null; hint: string | null };
  token: { set: boolean; locked: string | null };
}

export interface ConfigBody {
  /** "section.name" -> new value, or null to remove the line (back to the default). Also "models.<role>", "effort.<role>", "server.token". */
  values?: Record<string, ConfigValue | null>;
  /** A key to save on the server (mode 0600), "" to forget the saved one. */
  api_key?: string;
}

// ---- resetting a book's progress ----

export interface BookResetBody {
  chapter_ids?: number[] | null; // null / absent: the whole book
  dry_run?: boolean;
}

export interface BookResetResult {
  book_id: number;
  chapter_ids: number[] | null;
  dry_run: boolean;
  /** concepts, answers, sessions, unseen_tests, placement, readings, head_starts, and possibly more. */
  removed: Record<string, number>;
}

/** POST /api/books/{id}/mark-read: whole chapters, or sections (exactly one of the two). */
export interface MarkReadBody {
  chapter_ids?: number[] | null;
  unit_ids?: number[] | null;
  dry_run?: boolean;
}

export interface ChapterRef {
  id: number;
  number: number | null;
  title: string;
}

/** What Mark read does (or, for a dry run, would do). */
export interface MarkReadReport {
  book_id: number;
  mode: BookMode;
  dry_run: boolean;
  /** Sections marked read now (those with sections; read ones left as they are). */
  sections: number;
  already_read: number;
  /** Chapters with no sections yet: a job (`job_id`) prepares their text, cuts it and marks it read. */
  to_prepare: ChapterRef[];
  /** Study: concepts that now count as studied and go into Practice (of chapters still to be mapped, not counted). */
  concepts: number;
  /** Study: chapters among `to_prepare` whose concepts are found first (a model call each). */
  unmapped: ChapterRef[];
  /** Study: chapters whose reading is marked complete now (whole chapters, and one whose last unread sections these are); they count towards the next unseen test. */
  completed: ChapterRef[];
  /** Study: practice still to be written in the background (concepts without any, chapters, rough model minutes). */
  practice: { concepts: number; chapters: number; minutes: number };
  /** Study: concepts are newly marked read in a chapter the placement quiz may cover, so a placement check is offered once their placement questions are written. */
  placement_check: boolean;
  job_id: number | null;
  prepare_job_id: number | null;
}

/** POST /api/books/{id}/remap: Map again, for these chapters or (none given) every mapped one. */
export interface RemapBody {
  chapter_ids?: number[] | null;
  dry_run?: boolean;
  /** Map all: started chapters too, their progress reset first and what was read marked read again. */
  force?: boolean;
}

/** What Map again does (or, for a dry run, would do). */
export interface RemapReport {
  /** Chapters nothing has started: their concepts, and the questions written for them, are replaced. */
  chapters: ChapterRef[];
  /** Mapped chapters already started: they keep theirs (none with `force`). */
  kept: ChapterRef[];
  /** With `force`: the started chapters among `chapters`, whose progress is reset first. */
  forced: ChapterRef[];
  /** With `force`: what Reset progress removes from them (as POST /books/{id}/reset counts it). */
  progress: { concepts?: number; answers?: number; sessions?: number; unseen_tests?: number; placement?: number; readings?: number };
  /** Concepts the cleared chapters had. */
  concepts: number;
  /** Later chapters linked again. */
  relinked: number;
  /** The graph job mapping them (null for a dry run, or when there was nothing to redo). */
  job_id: number | null;
}

/** POST /api/books/{id}/mark-unread: whole chapters, or sections (exactly one of the two). */
export interface MarkUnreadBody {
  chapter_ids?: number[] | null;
  unit_ids?: number[] | null;
  dry_run?: boolean;
}

export interface MarkUnreadReport {
  book_id: number;
  mode: BookMode;
  dry_run: boolean;
  sections: number;
  /** Study: concepts no longer studied: out of Practice. */
  concepts_out: number;
  /** Study: concepts that stay, because they have practice history (answers). */
  concepts_kept: number;
  /** Study: chapters no longer marked complete: an unseen test not taken that covers them locks again. */
  reopened: ChapterRef[];
  /** Study: chapters that stay complete because an unseen test of theirs was taken. */
  tests_kept: ChapterRef[];
}

// ---- stage 2: measures ----

export interface RetentionBin {
  days_lo: number;
  days_hi: number | null;
  n: number;
  recalled: number;
  ci_low: number;
  ci_high: number;
  predicted_recall: number;
  predicted_success: number;
}

export interface CalibrationBin {
  p_lo: number;
  p_hi: number;
  n: number;
  predicted: number;
  observed: number;
  ci_low: number;
  ci_high: number;
}

export interface MemoryReport {
  n_reviews: number;
  retention_curve: RetentionBin[];
  /** The model's predicted chance of a correct answer vs outcomes. */
  model_calibration: {
    n: number;
    bins: CalibrationBin[];
    brier: number | null;
    brier_baseline: number | null;
    skill: number | null; // 1 - brier / baseline
    log_loss: number | null;
    mean_predicted: number | null;
    mean_observed: number | null;
  };
  weather: Record<Weather, number>;
  n_learned: number;
  n_mastered: number;
  n_transfer_verified: number;
  n_nodes: number;
  target_retention: number;
}

/** GET /api/stats/reading: sections read and time spent, by book (last read first) and chapter. */
export interface ReadingStats {
  books: {
    book_id: number;
    title: string;
    mode: BookMode;
    sections: number;
    sections_read: number;
    seconds: number;
    last_read_at: string | null;
    /** Only chapters with something read or timed. */
    chapters: { chapter_id: number; number: number | null; title: string; sections: number; sections_read: number; seconds: number; completed_at: string | null }[];
  }[];
}

export interface CalibrationLevel {
  level: 1 | 2 | 3;
  stated: number;
  n: number;
  observed: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

/** The LEARNER's calibration. */
export interface CalibrationLedger {
  n: number;
  brier: number | null;
  overconfidence: number | null; // mean(stated probability - outcome); > 0 overconfident
  levels: CalibrationLevel[];
  by_topic: { chapter_id: number; title: string; number: number | null; n: number; brier: number | null; overconfidence: number | null; accuracy: number }[];
  trend: { week: string; n: number; brier: number | null; overconfidence: number | null }[];
}

// ---- stage 3: profile and the import of Claude's memory ----

// ---- stage 4 ----

/** GET /api/grading: how often the learner agreed with the model's free-text grades. */
export interface GradingStats {
  n_graded: number;
  n_checked: number;
  n_agree: number;
  agreement: number | null;
  mean_abs_difference: number | null;
  n_self_graded: number;
}

/** Payload of a push message (JSON): never any content. */
export interface PushPing {
  /** "reminder": the daily reminder (n questions waiting in Practice); "test": Settings' test. */
  kind: string;
  n: number;
  book_id: number | null;
}

/** GET /api/practice/offline-batch: Practice's questions in a scope, to answer without the server. */
export interface OfflineBatch {
  generated_at: string;
  /** The scope it was made for (the query's ids). */
  scope: { decks: number[]; books: number[]; chapters: number[]; tags: string[]; nodes: number[] };
  calibration_levels: [number, number, number];
  /** In the order Practice would serve them if every answer were right; no question twice. */
  batch: OfflineBatchEntry[];
  /** The images to keep with it: its cards' (/api/media/...) and the book's figures its questions show (/api/reader/units/.../figures/...). */
  media: string[];
}
/** sealed: base64(JSON) of the answer; decode it only after the attempt is recorded on the device. */
export type OfflineBatchEntry = (PracticeItemEntry & { book_id: number; sealed: string }) | (PracticeCardEntry & { sealed: string });

/** One thing done on the device without a connection, as POST /api/practice/offline-sync takes it. */
export type OfflineEvent =
  | OfflineItemEvent
  | OfflineCardEvent
  | OfflineRateEvent
  | OfflineScoreEvent
  | OfflineReadEvent
  | OfflineOpenEvent
  | OfflineDoneEvent
  | OfflineNoteNewEvent
  | OfflineNoteChangeEvent;
interface OfflineEventBase {
  /** Made on the device; the sync applies each id once. */
  id: string;
  /** When it happened on the device (ISO, with its zone). */
  ts: string;
}
/** An answer to a concept problem. */
export interface OfflineItemEvent extends OfflineEventBase {
  kind: "item";
  item_id: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  confidence?: Confidence;
  latency_ms?: number;
  context?: AnswerContext;
  unknown?: boolean; // "I have no idea"
}
/** A card answered (response) or revealed (response null), with what the device made of it. */
export interface OfflineCardEvent extends OfflineEventBase {
  kind: "card";
  card_id: number;
  version?: string;
  response: CardResponse | null;
  confidence?: Confidence;
  verdict?: CardVerdict;
  rating?: CardRating;
  duration_ms?: number;
}
/** The learner's rating (or verdict) for a card answered earlier: `of` is that event's id. */
export interface OfflineRateEvent extends OfflineEventBase {
  kind: "rate";
  of: string;
  rating?: CardRating;
  verdict?: CardVerdict;
}
/** The learner's own score for a written answer to a concept problem (`of`). */
export interface OfflineScoreEvent extends OfflineEventBase {
  kind: "score";
  of: string;
  score: number;
}

/** An answer to a stop of a section kept for offline reading. */
export interface OfflineReadEvent extends OfflineEventBase {
  kind: "read";
  item_id: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  confidence?: Confidence;
  latency_ms?: number;
  unknown?: boolean;
}
/** A kept section opened: the reading position (an old opening never moves it back). */
export interface OfflineOpenEvent extends OfflineEventBase {
  kind: "open";
  unit_id: number;
}
/** A kept section finished (Next), with the active seconds spent on it. */
export interface OfflineDoneEvent extends OfflineEventBase {
  kind: "done";
  unit_id: number;
  seconds: number;
}
/** A note written on a kept section. */
export interface OfflineNoteNewEvent extends OfflineEventBase {
  kind: "note_new";
  unit_id: number;
  book_id: number;
  quote: string;
  context_before?: string;
  context_after?: string;
  page?: number | null;
  body: string;
}
/** A note changed or deleted: by its server id, or (`of`) the note_new event that wrote it. The last write wins. */
export interface OfflineNoteChangeEvent extends OfflineEventBase {
  kind: "note_edit" | "note_delete";
  note_id?: number;
  of?: string;
  body?: string;
}

/** What the sync made of one event, in the order sent. */
export interface OfflineEventResult {
  id: string;
  kind: OfflineEvent["kind"];
  ok: boolean;
  /** Applied by an earlier sync: nothing was done twice (the rest is what that sync said). */
  duplicate: boolean;
  /** Why it could not be applied (ok false): its question is gone, say. It never will be. */
  error?: string;
  item_id?: number;
  attempt_id?: number;
  correct?: boolean | null;
  score?: number | null;
  points?: RubricMark[];
  feedback_md?: string;
  pending?: boolean;
  card_id?: number;
  review_id?: number;
  rating?: CardRating;
  verdict?: CardVerdict | null;
  grade?: CardGrade | null;
  /** score: the learner's own score, and whether it stands (the grader could not be reached). */
  self_score?: number;
  self_graded?: boolean;
  /** open, done: the section; read, open, done: its book. */
  unit_id?: number;
  book_id?: number;
  /** note_*: the note's id on the server. */
  note_id?: number;
  /** note_edit: changed later elsewhere, so that change stands. */
  superseded?: boolean;
}

/** POST /api/practice/offline-sync */
export interface OfflineSyncResult {
  events: OfflineEventResult[];
  /** What the synced answers earned, at the times they were given. */
  rewards: RewardEvent[];
}

/** GET /api/reader/offline-batch: the next sections of a book, kept for reading without the server. */
export interface OfflineReading {
  book_id: number;
  book_title: string;
  generated_at: string;
  /** Sections asked for, and kept: fewer when one has no stops written yet (the list stops there). */
  asked: number;
  kept: number;
  /** In the order of reading. */
  units: OfflineReadingUnit[];
  /** The book's notes, as GET /books/{id}/notes gives them. */
  notes: BookNotes;
  /** The pictures to keep: figures of these sections and those they show from elsewhere. */
  media: string[];
  calibration_levels: [number, number, number];
}
export interface OfflineReadingUnit {
  /** The section as the Reader shows it now (held blocks `hidden`). */
  view: ReaderUnit;
  /**
   * By item id, for every stop not answered yet: base64(JSON) of `OfflineStopSeal`. Decode one only
   * after the answer is recorded on the device.
   */
  sealed: Record<string, string>;
  /** The next kept section in the order of reading (perhaps in another chapter); null for the last. */
  after: { unit_id: number; chapter_id: number; chapter_title: string } | null;
  marks: UnitMarks;
}
/** What a stop's seal holds: its key, and for a prediction the blocks it holds back and the figures the section offers once they are shown. */
export interface OfflineStopSeal {
  key: ReaderAnswerKey;
  blocks: ReaderTextBlock[];
  figure_refs?: ReaderFigureRef[];
  figures_ahead?: ReaderFigureAhead[];
}

/** `GET /api/push/due`: for a client that polls instead of receiving Web Push (the Android app). */
export interface PushDue {
  /** The slots whose time has come; n 0 means nothing waits (show nothing). Show each slot once. */
  due: { kind: string; slot: string; n: number; book_id: number | null }[];
  /** UTC instant the next slot starts; null with no times set. */
  next_at: string | null;
}

export interface PushKey {
  public_key: string; // VAPID application server key (base64url)
  n_devices: number;
}

/** What `PushSubscription.toJSON()` gives. */
export interface PushSubscriptionJSONLike {
  endpoint?: string;
  expirationTime?: number | null;
  keys?: Record<string, string>;
}

export interface AuthState {
  /** Is a token configured on the server ... */
  required: boolean;
  /** ... and does this client hold it. */
  ok: boolean;
}

// ---- the client surface, implemented by both the real client and the mock ----

export interface Api {
  health(): Promise<Health>;
  usage(): Promise<Usage>;
  memoryModel(): Promise<MemoryModel>;
  fitMemoryModel(): Promise<MemoryModelChange>;
  resetMemoryModel(): Promise<MemoryModelChange>;

  books(): Promise<Book[]>;
  uploadBook(file: File): Promise<{ book: Book; job_id: number | null }>;
  book(id: number): Promise<Book>;
  deleteBook(id: number): Promise<{ ok: true }>;
  build(bookId: number, body: BuildRequest): Promise<{ job_id: number }>;
  jobs(): Promise<Job[]>;
  job(id: number): Promise<Job>;
  cancelJob(id: number): Promise<Job>;
  resumeJob(id: number): Promise<Job>;
  pageImageUrl(bookId: number, page: number): string;
  /** Where page `page` (1-based) is in the Reader: the first block on it. */
  pagePlace(bookId: number, page: number): Promise<ReaderPlace>;
  chunk(id: number): Promise<ChunkView>;

  chapter(id: number): Promise<ChapterDetail>;
  answer(itemId: number, body: AnswerBody): Promise<AnswerResult>;

  // the Reader
  readerContents(chapterId: number): Promise<ReaderContents>;
  readerUnit(unitId: number): Promise<ReaderUnit>;
  /** A unit's text beside a citation, without moving the reading position (403: a Study section not reached yet). */
  readerExcerpt(unitId: number): Promise<ReaderExcerpt>;
  /** Builds a URL, no request: the book's own drawing for a figure block with `image: true`. */
  readerFigureUrl(unitId: number, block: number): string;
  readerAnswer(itemId: number, body: ReaderAnswerBody): Promise<ReaderAnswerResponse>;
  /** Marks the unit read: its concepts count as studied, so Practice has problems on them. */
  readerDone(unitId: number, seconds: number): Promise<ReaderUnit>;
  spotCheck(attemptId: number, body: SpotCheckBody): Promise<SpotCheckResult>;
  reportItem(itemId: number, body: { reason: string; note?: string }): Promise<{ ok: true }>;

  sealedTests(): Promise<SealedTestSummary[]>;
  startTest(id: number, body: { force?: boolean }): Promise<{ session_id: number; items: ItemView[] }>;
  submitTest(id: number, body: { session_id: number; seconds: number; answers: TestAnswer[] }): Promise<TestResult>;

  graph(bookId: number): Promise<Graph>;
  node(id: number): Promise<NodeDetail>;
  /**
   * The placement quiz was wrong about this concept: drop its estimate and review schedule, so it
   * is taught as a new concept (and Practice stops serving it until then). 409 unless the quiz
   * placed it and no lesson has taught it.
   */
  markUnknown(nodeId: number): Promise<MarkUnknownResult>;
  /**
   * Take that mark back, while no lesson has taught the concept since (409 otherwise): it stands
   * as before the mark.
   */
  unmarkUnknown(nodeId: number): Promise<MarkUnknownResult>;
  patchNode(id: number, body: { name?: string; description?: string; kind?: NodeKind }): Promise<GraphNode>;
  deleteNode(id: number): Promise<{ ok: true }>;
  mergeNode(id: number, intoId: number): Promise<GraphNode>;
  addEdge(bookId: number, body: { src: number; dst: number; type: EdgeType }): Promise<GraphEdge>;
  patchEdge(id: number, body: { type?: EdgeType; reverse?: boolean }): Promise<GraphEdge>;
  deleteEdge(id: number): Promise<{ ok: true }>;
  reviewNext(bookId: number): Promise<ReviewNext>;
  reviewEdge(edgeId: number, body: { verdict: ReviewVerdict; note?: string }): Promise<ReviewStats>;

  startDiagnostic(bookId: number, body: { time_budget_min?: number; max_items?: number; chapter_ids?: number[] }): Promise<DiagnosticProgress>;
  latestDiagnostic(bookId: number): Promise<DiagnosticProgress | null>;
  diagnosticNext(runId: number): Promise<DiagnosticNext>;
  diagnosticAnswer(runId: number, body: DiagnosticAnswerBody): Promise<{ progress: DiagnosticProgress }>;
  diagnosticFinish(runId: number): Promise<{ progress: DiagnosticProgress }>;

  // Today and Practice
  /** Every book in progress, with its two doors. */
  today(): Promise<TodayView>;
  /** The next question in Practice; answer it with `answer(item_id, {context})`, then ask again. */
  practiceNext(scope: PracticeScope): Promise<PracticeNext>;
  practiceScopes(): Promise<PracticeScopes>;
  practiceForecast(scope: PracticeScope, days?: number): Promise<PracticeForecastDay[]>;
  plan(bookId: number): Promise<Plan>;
  savePlan(bookId: number, body: PlanBody): Promise<Plan>;
  /** Write upcoming material now; with `unitId`, that section and the one after it too. */
  prepare(bookId: number, unitId?: number): Promise<{ job_id: number | null }>;
  /** Study or Read only. Switching to Study starts writing from the section being read (`job_id`). */
  setBookMode(bookId: number, mode: BookMode): Promise<{ book: Book; job_id: number | null }>;
  /** Rename a book (spaces tidied; empty or over 300 characters refused). Fetch a fresh copy keeps the new title. */
  renameBook(bookId: number, title: string): Promise<Book>;
  /** More practice: a small job writes one more round of problems on a concept, or on a section's concepts. */
  moreForConcept(nodeId: number): Promise<MoreStarted>;
  moreForUnit(unitId: number): Promise<MoreStarted>;
  settings(): Promise<Settings>;
  saveSettings(body: SettingsBody): Promise<Settings>;
  config(): Promise<ConfigView>;
  saveConfig(body: ConfigBody): Promise<ConfigView>;
  resetBook(bookId: number, body: BookResetBody): Promise<BookResetResult>;
  /** Mark read without reading here (a dry run says what it would do), and its undo. */
  markRead(bookId: number, body: MarkReadBody): Promise<MarkReadReport>;
  markUnread(bookId: number, body: MarkUnreadBody): Promise<MarkUnreadReport>;
  remap(bookId: number, body: RemapBody): Promise<RemapReport>;

  // Measures
  /** One book's, or every Study book's together. */
  memory(bookId?: number): Promise<MemoryReport>;
  readingStats(bookId?: number): Promise<ReadingStats>;
  calibration(bookId?: number): Promise<CalibrationLedger>;

  // The grading record
  grading(): Promise<GradingStats>;

  // Stage 4: push notifications, the access token, offline
  pushKey(): Promise<PushKey>;
  pushSubscribe(subscription: PushSubscriptionJSONLike): Promise<{ ok: true; n_devices: number }>;
  pushUnsubscribe(endpoint: string): Promise<{ ok: true; n_devices: number }>;
  pushTest(): Promise<{ sent: number; n_devices: number }>;
  pushDue(): Promise<PushDue>;
  authState(): Promise<AuthState>;
  auth(token: string): Promise<{ ok: true; required: boolean }>;
  /** Practice's questions in a scope, a day's worth, to answer offline. */
  offlineBatch(scope: PracticeScope): Promise<OfflineBatch>;
  offlineSync(events: OfflineEvent[]): Promise<OfflineSyncResult>;
  /** Have the next n sections' stops written now, to keep them for offline reading (outside the daily budget). */
  prepareOffline(bookId: number, n: number): Promise<{ job_id: number | null }>;
  /** The next n sections, to keep for offline reading. Records nothing. */
  readerOfflineBatch(bookId: number, n: number): Promise<OfflineReading>;

  // Starter textbooks and the first-run guide
  starters(): Promise<Starter[]>;
  /** Synchronous (it downloads the PDF) and idempotent; a failed download still imports the book. */
  importStarter(slug: string): Promise<StarterImport>;
  onboarding(): Promise<Onboarding>;
  setOnboarding(body: OnboardingBody): Promise<Onboarding>;
}

export class ApiError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

// ---- the Reader (new material is read in the book's own text) ----

export interface ReaderUnitSummary {
  id: number;
  chapter_id: number;
  ord: number;
  title: string;
  page_start: number | null;
  page_end: number | null;
  n_words: number;
  /** text: the plain book text, not yet laid out (no stops). */
  status: "text" | "ready";
  read_at: string | null;
  n_stops: number;
  est_minutes: number;
}

export interface ReaderContentsUnit extends ReaderUnitSummary {
  node_ids: number[];
  /** Every concept in it is already known, so daily sessions skip it; it can still be read. */
  passed_over: boolean;
}

export interface ReaderContents {
  chapter_id: number;
  book_id: number;
  title: string;
  /** A Read-only book's chapter: its units have no stops. */
  plain: boolean;
  /** No units yet: this job is preparing the chapter's text (open the contents again when it is done). */
  job_id: number | null;
  /** As ChapterSummary.reading.after: the chapters it comes after not read yet; not open while any are. Absent on older servers. */
  after?: ChapterRef[];
  units: ReaderContentsUnit[];
}

/** Held back by a predict stop until it is answered: no text. */
export interface ReaderHiddenBlock {
  i: number;
  type: "hidden";
  stop_id: number;
}

export type ReaderTextType = "heading" | "para" | "math" | "table" | "quote" | "list" | "figure";

export interface ReaderTextBlock {
  i: number;
  type: ReaderTextType;
  /** The book's text (Markdown + LaTeX); a heading's md has no leading #. */
  md: string;
  page: number | null;
  /** Headings only: 1 chapter, 2 section, 3 subsection. */
  level: number | null;
  /** cut: filler, shown folded; aside: footnote or boxed application, shown folded. */
  role: "body" | "cut" | "aside" | "described";
  /** Figures: "Figure 3.4". */
  label: string | null;
  /** Figures: the drawing can be fetched; otherwise show md (its description). */
  image: boolean;
}

export type ReaderBlock = ReaderHiddenBlock | ReaderTextBlock;

export interface ReaderFigureRef {
  /** The figure's number as named: "11.5" ("11-5" is "11.5"). */
  key: string;
  unit_id: number;
  block: ReaderTextBlock;
}

export interface ReaderFigureAhead {
  after_block: number;
  unit_id: number;
  block: ReaderTextBlock;
}

export interface ReaderResult {
  attempt_id: number;
  correct: boolean;
  unknown: boolean;
  /** What the learner gave (display index for a choice). */
  value: number | null;
  choice_index: number | null;
  exact: number | null;
  correct_index: number | null;
  /** Bare working; empty for a predict stop (the revealed blocks are the solution). */
  solution_md: string;
  /**
   * One sentence on THIS wrong answer, only when it is a mistake the author foresaw; null
   * otherwise (never a guess at what the learner thought).
   */
  note_md: string | null;
  graph?: GraphReveal;
}

export interface LadderStep {
  /** The step's name, which does not give its result away. */
  name: string;
  /** shown: worked for the learner; ask: answer it now; done: answered; locked: comes after an unanswered step. */
  state: "shown" | "ask" | "done" | "locked";
  /** The step worked out: shown and done only. */
  work_md: string | null;
  /** ask and done. */
  item: ItemView | null;
  /** done. */
  result: ReaderResult | null;
}

export interface LadderRung {
  title: string;
  setup_md: string;
  steps: LadderStep[];
}

export interface ReaderQuestionStop {
  id: number;
  /** example: one whole problem after the book's worked example, its solution the full working. */
  kind: "recall" | "predict" | "example";
  after_block: number;
  /** predict: blocks after_block+1..reveal_to are "hidden" until answered. */
  reveal_to: number | null;
  node_id: number | null;
  item: ItemView;
  result: ReaderResult | null;
}

/** A faded sequence after a worked example: no longer written, kept in units laid out before December 2026. */
export interface ReaderLadderStop {
  id: number;
  kind: "ladder";
  after_block: number;
  reveal_to: null;
  node_id: number | null;
  /** The book's worked example is blocks from_block..after_block. */
  from_block: number;
  rungs: LadderRung[];
}

export type ReaderStop = ReaderQuestionStop | ReaderLadderStop;

/** A unit's text to read beside a citation (Api.readerExcerpt): the book's blocks alone, held-back ones still hidden (with their page). */
export interface ReaderExcerpt {
  id: number;
  book_id: number;
  chapter_id: number;
  title: string;
  chapter_title: string;
  page_start: number | null;
  page_end: number | null;
  paged: boolean;
  plain: boolean;
  blocks: (ReaderTextBlock | (ReaderHiddenBlock & { page?: number | null }))[];
}

export interface ReaderUnit extends ReaderUnitSummary {
  book_id: number;
  /** For the breadcrumb, Library / Book / Chapter. */
  book_title: string;
  chapter_title: string;
  /** A PDF: `page` numbers are real pages. */
  paged: boolean;
  /** A Read-only book: the text alone, no stops and no concepts. */
  plain: boolean;
  /** Its questions are being written now (shown as plain text until they are). */
  writing: boolean;
  /** More practice being written for this section's concepts (Api.moreForUnit). */
  more_job_id: number | null;
  blocks: ReaderBlock[];
  /**
   * A figure the text names whose drawing the book printed past this unit's end (in a later
   * unit of the same chapter): shown after `after_block` as well as in its own place. Its
   * picture is `api.readerFigureUrl(unit_id, block.i)`.
   */
  figures_ahead: ReaderFigureAhead[];
  /**
   * The book's figure for each figure number the text names ("Figure 11.5", "Figures 4.6 and
   * 4.7"), from anywhere in the book: tapping the reference shows it. A number with no figure,
   * or whose figure a question still holds back, is not here (its reference stays plain text).
   */
  figure_refs: ReaderFigureRef[];
  /** Sorted by after_block; show each right after that block. */
  stops: ReaderStop[];
  /** Where each concept has been introduced. */
  concepts: { node_id: number; name: string; after_block: number }[];
  prev_unit_id: number | null;
  next_unit_id: number | null;
  /**
   * A chapter's last section, once read: the chapter Continue reading opens next (by the concept
   * map, so not always the next in the book), with the section to open (null: not cut into
   * sections yet, so open the chapter). Null elsewhere, or when everything is read.
   */
  next_chapter: { chapter_id: number; title: string; unit_id: number | null } | null;
}

export interface ReaderAnswerBody {
  session_id?: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  confidence?: Confidence;
  latency_ms?: number;
  /** "I have no idea": an answer, counted wrong, with no note. */
  unknown?: boolean;
}

export interface ReaderAnswerResponse {
  result: ReaderResult;
  learner: LearnerDelta | null;
  /** The unit as it now reads, with what the answer unlocked. */
  unit: ReaderUnit;
}

// ---- a reader question's key (reader/engine.ts grades with it; the mock holds one per question) ----

/** One question's key (choice indices are display indices). */
export interface ReaderAnswerKey {
  kind: ItemView["kind"];
  exact: number | null;
  integer: boolean;
  correct_index: number | null;
  solution_md: string;
  mistakes: { option: number | null; value: number | null; why_md: string }[];
  graph: GraphReveal | null;
}

// ---------------------------------------------------------------------------------------------
// Cards (docs/api.md, "Cards"): Study Reader's questions in decks, scheduled by their own FSRS.
// ---------------------------------------------------------------------------------------------

export type CardType = "self_check" | "both_ways" | "fill_in" | "image_labels" | "choice" | "truefalse" | "calculation" | "short_answer" | "custom";
export type CardState = "new" | "learning" | "learned" | "relearning";
/** 1 Missed, 2 Shaky, 3 Got it, 4 Easy (FSRS's Again..Easy). */
export type CardRating = 1 | 2 | 3 | 4;
export type CardVerdict = "correct" | "partial" | "incorrect";

/** What a session, a count or a listing covers: the union of what it names; empty, every card. */
export interface CardScope {
  /** Decks, with their subdecks. */
  deck?: number[];
  book?: number[];
  /** A tag and the tags under it, e.g. a section tag Book::Chapter::Section. */
  tag?: string[];
  /** Concepts the cards are linked to. */
  node?: number[];
  card?: number[];
}

export interface SelfCheckFields {
  front: string;
  back: string;
  extra?: string;
}
export interface FillInFields {
  /** {{c1::answer}} or {{c1::answer::hint}} blanks. */
  text: string;
  extra?: string;
}
export interface CardShape {
  /** Which card asks for it (blank number). Positions are fractions of the image size. */
  ord: number;
  shape: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  rx?: number;
  ry?: number;
  angle?: number;
  points?: [number, number][];
  oi?: boolean;
  /** The label: the answer, never in a prompt. */
  text?: string;
}
export interface ImageLabelsFields {
  /** A /api/media URL. */
  image: string;
  header?: string;
  extra?: string;
  shapes: CardShape[];
}
export interface QuestionFields {
  question: string;
  explanation?: string;
  /** choice: index; truefalse: boolean; calculation: number or expression; short_answer: model answer. */
  answer: number | boolean | string;
  choices?: string[];
  unit?: string;
  /** Absolute; without it, 1% of the answer. */
  tolerance?: number;
  /** "- point\n- point" */
  rubric?: string;
  /** calculation, choice: false means never a new version. */
  varies?: boolean;
  html?: boolean;
}
export type CardFields = SelfCheckFields | FillInFields | ImageLabelsFields | QuestionFields;

export interface CardDeck {
  id: number;
  /** "A::B" */
  name: string;
  /** "B" */
  short: string;
  parent_id: number | null;
  depth: number;
  /** Subdecks included; new: waiting, not capped by today's allowance. */
  due: number;
  new: number;
  total: number;
}

export interface CardRow {
  id: number;
  group_id: number;
  ord: number;
  type: CardType;
  /** type "custom": its note type (the template index is `ord`). */
  note_type_id: number | null;
  deck: { id: number; name: string };
  book_id: number | null;
  node_id: number | null;
  /** 0-based page of the book. */
  page: number | null;
  /** Plain text of the first field, and of the answer. */
  question: string;
  answer: string;
  tags: string[];
  state: CardState;
  due: string | null;
  interval_days: number | null;
  stability: number | null;
  difficulty: number | null;
  retrievability: number | null;
  reps: number;
  lapses: number;
  suspended: boolean;
  /** 0 none, 1-7 Anki's flag colours. */
  flag: number;
  /** A verified new version is waiting. */
  varied: boolean;
  varies: boolean | null;
  created_at: string;
  updated_at: string;
  source_ref: string | null;
}
export interface CardReview {
  id: number;
  rating: CardRating;
  confidence: Confidence | null;
  verdict: CardVerdict | null;
  source: "practice" | "offline" | "import";
  reviewed_at: string;
  duration_ms: number;
  was_new: boolean;
}
export interface CardDetail extends CardRow {
  fields: CardFields;
  /** What practice shows of the card as written. */
  data: Record<string, unknown>;
  /** The new version practice will show. */
  variant: Record<string, unknown> | null;
  siblings: number[];
  media: string[];
  reviews: CardReview[];
}
export interface CardListPage {
  total: number;
  cards: CardRow[];
}
export type CardSort =
  | "question"
  | "deck"
  | "type"
  | "due"
  | "interval"
  | "stability"
  | "difficulty"
  | "retrievability"
  | "reps"
  | "lapses"
  | "added"
  | "modified"
  | "reviewed"
  | "tags"
  | "book";
export interface CardListQuery extends CardScope {
  /** Anki's search syntax. */
  q?: string;
  sort?: CardSort;
  desc?: boolean;
  offset?: number;
  limit?: number;
}
export interface CardIn {
  type: CardType | string;
  fields: CardFields;
  /** type "custom": its note type; fields are then one string per field name. */
  note_type_id?: number;
  /** By id, or by name (made if need be); neither: "Default". */
  deck_id?: number;
  deck?: string;
  tags?: string[];
  book_id?: number | null;
  node_id?: number | null;
  page?: number | null;
}
/** type, fields, tags and varies change the whole group; the rest, this card. */
export interface CardPatch {
  type?: CardType;
  fields?: CardFields;
  /** type "custom": its note type (another one moves the card's group to it). */
  note_type_id?: number;
  tags?: string[];
  varies?: boolean;
  deck_id?: number;
  deck?: string;
  suspended?: boolean;
  flag?: number;
  book_id?: number | null;
  node_id?: number | null;
  page?: number | null;
}
export type CardBulkAction = "suspend" | "unsuspend" | "flag" | "move" | "delete" | "forget" | "set_due" | "add_tags" | "remove_tags";
export interface CardBulkBody {
  ids: number[];
  action: CardBulkAction;
  flag?: number;
  deck_id?: number;
  deck?: string;
  tags?: string[];
}

/** What practice shows before an attempt: nothing of the answer, explanation or rubric. */
export interface CardPrompt {
  type: CardType;
  question: string;
  html: boolean;
  /** In the written order: shuffle on the page, answer with the written index. */
  choices?: string[];
  unit?: string;
  /** image_labels: mask every shape, ask for `active`. */
  image?: string;
  active?: number;
  shapes?: CardShape[];
}
export type CardPreviews = Record<"1" | "2" | "3" | "4", string>;
export interface PracticeCard {
  id: number;
  type: CardType;
  /** Send back with the answer. */
  version: string;
  /** A new version, not the card as written. */
  varied: boolean;
  prompt: CardPrompt;
  deck: { id: number; name: string };
  book_id: number | null;
  node_id: number | null;
  page: number | null;
  new: boolean;
  tier: "due" | "new" | "ahead";
  self_rated: boolean;
  /** When each rating would bring it back: "1m", "10m", "3d". */
  previews: CardPreviews;
  retrievability: number | null;
  flag: number;
  tags: string[];
  /** type "custom": its note type's name and style sheet (confined to the card's face), and its template's number from 1 (the face gets Anki's class card<n>). */
  note_type: { id: number; name: string; css: string; template: number } | null;
}
export interface CardCounts {
  due: number;
  /** What today's allowance lets in. */
  new: number;
  new_total: number;
  total: number;
  suspended: number;
}
export type CardResponse = { choice: number } | { value: boolean } | { text: string };
export interface CardAnswerBody {
  response: CardResponse;
  confidence: Confidence;
  version?: string;
  duration_ms?: number;
}
export interface CardShownAnswer {
  answer: unknown;
  explanation: string;
  rubric?: string;
  unit?: string;
  /** calculation: the answer as a number. */
  value?: number | null;
  shapes?: CardShape[];
  active?: number;
}
export interface CardGrade {
  score: number;
  points: { point_md: string; met: boolean; note: string }[];
  wrong_claims: string[];
  feedback_md: string;
}
export interface CardSchedule {
  state: CardState;
  due: string;
  in: string | null;
  reps: number;
  lapses: number;
}
export interface CardAnswerResult {
  review_id: number;
  verdict: CardVerdict | null;
  rating: CardRating;
  /** The learner should rate it: a revealed self-rated card, or a short answer the grader couldn't grade. */
  pending: boolean;
  answer: CardShownAnswer;
  grade: CardGrade | null;
  /** For changing the rating. */
  previews: CardPreviews;
  schedule: CardSchedule;
  rewards: RewardEvent[];
}
export interface CardRateBody {
  rating?: CardRating;
  verdict?: CardVerdict;
}
export interface CardRateResult {
  review_id: number;
  rating: CardRating;
  verdict: CardVerdict | null;
  schedule: CardSchedule;
}
export interface CardSection {
  tag: string;
  name: string;
  parent: string | null;
  due: number;
  new: number;
  total: number;
  page: number | null;
}

type CardRate = { passed: number; total: number; rate: number | null };
type CardBuckets = { label: string; count: number }[];
export interface CardStats {
  today: { reviews: number; minutes: number; missed: number; passed: number; new: number; pass_rate: number | null };
  counts: { new: number; learning: number; relearning: number; young: number; mature: number; suspended: number; total: number };
  calendar: {
    start: string;
    end: string;
    days: { date: string; count: number }[];
    streak: number;
    longest: number;
    studied: number;
    span: number;
    studied_pct: number | null;
  };
  /** The last 30 days. */
  reviews: { date: string; first: number; missed: number; passed: number; minutes: number }[];
  /** The next 30 days. */
  forecast: { day: number; date: string; count: number }[];
  retention: Record<"today" | "week" | "month" | "year", Record<"young" | "mature" | "all", CardRate>>;
  distributions: Record<"interval" | "stability" | "difficulty" | "retrievability", CardBuckets>;
  estimated: { average_retrievability: number | null; remembered: number; scheduled: number };
  added: { date: string; count: number }[];
  settings: { desired_retention: number; custom_parameters: boolean; total_reviews: number; optimizable_reviews: number; min_optimize_reviews: number };
}

/** at: Unix seconds of the attempt that earned it. */
export type RewardEvent = { id: number; at: number } & (
  | { kind: "xp"; xp: number; combo: number; multiplier: number }
  | { kind: "level"; level: number; title: string; xp: number; into: number; need: number }
  | { kind: "combo"; combo: number; multiplier: number }
  | { kind: "milestone"; n: number }
  | { kind: "freeze"; freezes: number }
  | { kind: "freeze_spent"; day: string; freezes: number }
  | { kind: "goal"; goal: number }
  | { kind: "welcome"; days: number }
  | { kind: "achievement"; achievement: string; icon: string; name: string; desc: string }
);
export interface Achievement {
  id: string;
  /** A name the page draws: sprout, flame, target, ... */
  icon: string;
  name: string;
  desc: string;
  unlocked_at: number | null;
}
export interface Rewards {
  /** rewards.enabled: false hides them (they are still kept). */
  enabled: boolean;
  level: number;
  title: string;
  xp: number;
  into: number;
  need: number;
  streak: number;
  longest_streak: number;
  freezes: number;
  max_freezes: number;
  freeze_every: number;
  /** A streak not yet kept today. */
  at_risk: boolean;
  lapsed: boolean;
  /** Attempts today, cards and concepts. */
  today: number;
  goal: number;
  goal_met: boolean;
  combo: number;
  multiplier: number;
  /** Attempts without a 30-minute pause. */
  sitting: { attempts: number; xp: number; best_combo: number } | null;
  /** 18 weeks. */
  heat: { start: string; end: string; days: { date: string; count: number }[]; frozen: string[] };
  achievements: Achievement[];
  last_event_id: number;
  /** After `since`. */
  events: RewardEvent[];
}
/** The FSRS weights cards are scheduled with (GET /api/cards/fsrs). */
export interface CardFsrs {
  /** Fitted or imported weights in use; else FSRS's defaults. */
  custom: boolean;
  parameters: number[];
  /** Reviews of cards after their first: what a fit learns from. */
  optimizable_reviews: number;
  min_optimize_reviews: number;
  /** The optimiser (PyTorch) is installed on the server. */
  can_optimize: boolean;
  changed?: boolean;
}
export interface MediaUpload {
  name: string;
  /** What fields refer to the image by: /api/media/<name>. */
  url: string;
}

// The cards part of the Api (declaration merging with the interface above).
export interface Api {
  decks(): Promise<CardDeck[]>;
  createDeck(name: string): Promise<CardDeck>;
  renameDeck(id: number, name: string): Promise<CardDeck>;
  deleteDeck(id: number): Promise<{ deleted_cards: number }>;
  cards(query?: CardListQuery): Promise<CardListPage>;
  cardTags(): Promise<string[]>;
  card(id: number): Promise<CardDetail>;
  createCard(body: CardIn): Promise<{ group_id: number; cards: CardRow[] }>;
  editCard(id: number, body: CardPatch): Promise<CardDetail>;
  deleteCard(id: number): Promise<{ deleted: number }>;
  bulkCards(body: CardBulkBody): Promise<{ changed: number }>;
  answerCard(id: number, body: CardAnswerBody): Promise<CardAnswerResult>;
  revealCard(id: number, body?: { version?: string; duration_ms?: number }): Promise<CardAnswerResult>;
  rateCardReview(reviewId: number, body: CardRateBody): Promise<CardRateResult>;
  cardStats(scope?: CardScope): Promise<CardStats>;
  rewards(since?: number): Promise<Rewards>;
  rewardsFinished(body: { caught_up: boolean; quick: boolean }): Promise<Rewards>;
  /** Start XP, level, achievements, streak and goals over; no learning data changes (rewards.py::reset). */
  resetRewards(): Promise<Rewards>;
  uploadMedia(file: Blob, filename?: string): Promise<MediaUpload>;
  cardFsrs(): Promise<CardFsrs>;
  optimizeFsrs(): Promise<CardFsrs>;
  resetFsrs(): Promise<CardFsrs>;
}

// ---------------------------------------------------------------------------------------------
// Questions (docs/api.md, "Questions"): what the browser adds to the cards API, error reports,
// Make a deck / Improve with Claude (drafts), and migrating from Anki.
// ---------------------------------------------------------------------------------------------

export type CardReportReason = "wrong_answer" | "unclear" | "typo" | "other";
export interface CardReport {
  id: number;
  reason: CardReportReason;
  note: string;
  /** The report took the card out of practice (marking it fixed brings it back). */
  suspended: boolean;
  created_at: string;
}
export interface CardRow {
  /** An open error report ("Report error" in Practice); found with is:reported. */
  reported: boolean;
  /** When it was last practised (the Last attempt column). */
  last_review: string | null;
}
export interface CardDetail {
  /** Open reports, oldest first. */
  reports: CardReport[];
  /** When Improve with Claude last rewrote it (undo-rewrite puts it back), or null. */
  rewritten_at: string | null;
}
export interface CardBulkBody {
  /** set_due: due in this many days (0 is today), or spread at random over days_from..days_to. */
  days_from?: number;
  days_to?: number;
}

export type DraftMode = "new" | "improve";
/** pending: Claude is writing it (or a follow-up); error: it could not be written. */
export type DraftStatus = "pending" | "ready" | "error";
/** kept: no change proposed (a card to improve); removed items are never listed. */
export type DraftItemStatus = "pending" | "proposed" | "kept" | "error";
export interface VerifierCheck {
  name: string;
  ok: boolean;
  detail: string;
}
/** One card an item proposes (a split proposes several). */
export interface DraftCard {
  type: CardType;
  fields: CardFields;
  tags: string[];
  /** What practice will show of each card it makes (a fill-in makes one a blank), as written. */
  cards: Record<string, unknown>[];
  /** The Verifier's verdict (calculation and choice cards), null while not checked. */
  check: { ok: boolean; checks: VerifierCheck[] } | null;
  /** Its type is checked by the Verifier. */
  verified: boolean;
}
export interface DraftItem {
  id: number;
  /** #n, as Claude and follow-ups refer to it. */
  number: number;
  /** The card it rewrites; null for a new card. */
  card_id: number | null;
  status: DraftItemStatus;
  /** Claude's note, or what went wrong. */
  reason: string;
  /** Saved with the draft. */
  checked: boolean;
  /** Changed by the learner since it was checked. */
  edited: boolean;
  /** The Verifier failed a part. */
  flagged: boolean;
  parts: DraftCard[];
  /** A rewrite: the card as it is now. */
  now: { type: CardType; fields: CardFields; tags: string[]; card: Record<string, unknown>; deck: string } | null;
}
export interface DraftCounts {
  pending: number;
  proposed: number;
  kept: number;
  error: number;
  removed: number;
  /** Proposed and ticked: what saving applies. */
  ticked: number;
  rewrites: number;
  /** Cards the ticked new items make. */
  new_cards: number;
  flagged: number;
}
export interface DeckDraft {
  id: number;
  mode: DraftMode;
  title: string;
  /** The deck new cards go into. */
  deck: string;
  status: DraftStatus;
  /** What Claude said to the learner. */
  note: string;
  error: string;
  request: { description: string | null; source_title: string | null; instructions: string | null; count: number | null; parent: string | null };
  asks: { feedback: string; done: boolean; error: string | null }[];
  can_retry: boolean;
  counts: DraftCounts;
  job: Job | null;
  created_at: string;
  updated_at: string;
  /** Left out of the list (GET /api/deck-drafts). */
  items?: DraftItem[];
}
export interface DraftIn {
  mode: DraftMode;
  description?: string;
  material?: string;
  chapter_id?: number | null;
  unit_id?: number | null;
  parent?: string;
  card_ids?: number[];
  instructions?: string;
}
export interface DraftCardIn {
  type: CardType;
  fields: CardFields;
  tags: string[];
}
export interface DraftSourceBook {
  id: number;
  title: string;
  chapters: { id: number; number: number | null; title: string; sections: { id: number; title: string }[] }[];
}
export interface DraftSaved {
  added: number;
  rewritten: number;
  deck_id: number | null;
  deck: string | null;
  card_ids: number[];
}

export type AnkiImportStatus = "uploading" | "ready" | "importing" | "done" | "error";
export interface AnkiDeckSummary {
  /** Anki's deck id. */
  id: number;
  name: string;
  cards: number;
  suspended: number;
  /** Cards already in Margin (imported before, or through Study Reader). */
  already: number;
  note_types: string[];
}
export interface AnkiSummary {
  format: "collection" | "colpkg" | "apkg";
  schema: number;
  notes: number;
  cards: number;
  reviews: number;
  /** Images and other files in the package. */
  media: number;
  /** FSRS was on in Anki. */
  fsrs: boolean;
  decks: AnkiDeckSummary[];
}
export interface AnkiReport {
  notes: number;
  cards: number;
  reviews: number;
  decks: number;
  media_copied: number;
  media_present: number;
  missing_media: string[];
  missing_media_count: number;
  /** Note types (not Anki's stock ones) kept as note types: notes brought or moved to each. */
  note_types: Record<string, number>;
  /** Notes an earlier import brought as self-check cards, now moved to their note type (cards and history kept). */
  converted: number;
  /** Note types (not Anki's stock ones) whose notes still came over as self-check cards: notes each. */
  fallback_types: Record<string, number>;
  /** Cards already here, left as they were: imported before, or brought from Anki through Study Reader. */
  already: number;
  from_study_reader: number;
  /** Learned cards whose replayed due day differed from Anki's: Anki's date kept (one rescheduling). */
  kept_anki_due: number;
  /** Learned in Anki without a review log: Anki's schedule kept. */
  schedule_only: number;
  skipped: number;
  /** At most 50; error_count is all of them. */
  errors: string[];
  error_count: number;
  /** [sound:...] references, left as text. */
  sounds: number;
  /** Anki's FSRS settings, if taken. */
  parameters: number[] | null;
  retention: number | null;
  /** Sentences for the learner, e.g. that a bare collection holds no images. */
  hints: string[];
}
export interface AnkiImportOptions {
  decks: number[];
  /** Keep each card's schedule and review history. */
  history: boolean;
  /** Use Anki's FSRS parameters and desired retention. */
  fsrs: boolean;
  /** Put the decks under this deck. */
  parent: string;
}
export interface AnkiImport {
  id: number;
  filename: string;
  size: number;
  received: number;
  status: AnkiImportStatus;
  summary: AnkiSummary | null;
  options: AnkiImportOptions | null;
  report: AnkiReport | null;
  error: string | null;
  job: Job | null;
  created_at: string;
  updated_at: string;
  /** POST /api/anki/imports: the size of each piece to send, and the largest file taken. */
  chunk_bytes?: number;
  max_bytes?: number;
}

// The Questions part of the Api (declaration merging).
export interface Api {
  /** Every id a search finds, in order (select all across pages). */
  cardIds(query?: CardListQuery): Promise<{ ids: number[] }>;
  reportCard(id: number, body: { reason: CardReportReason; note?: string }): Promise<CardDetail>;
  resolveCardReports(id: number): Promise<CardDetail>;
  undoRewrite(id: number): Promise<CardDetail>;

  deckDrafts(): Promise<DeckDraft[]>;
  draftSources(): Promise<DraftSourceBook[]>;
  createDraft(body: DraftIn): Promise<DeckDraft>;
  deckDraft(id: number): Promise<DeckDraft>;
  changeDraft(id: number, body: { deck?: string; checked?: boolean }): Promise<DeckDraft>;
  changeDraftItem(id: number, itemId: number, body: { checked?: boolean; parts?: DraftCardIn[]; drop?: boolean }): Promise<DeckDraft>;
  askDraft(id: number, feedback: string): Promise<DeckDraft>;
  retryDraft(id: number): Promise<DeckDraft>;
  saveDraft(id: number): Promise<DraftSaved>;
  discardDraft(id: number): Promise<{ deleted: boolean }>;

  ankiImports(): Promise<AnkiImport[]>;
  createAnkiImport(body: { filename: string; size: number }): Promise<AnkiImport>;
  sendAnkiChunk(id: number, offset: number, chunk: Blob): Promise<{ received: number }>;
  finishAnkiImport(id: number): Promise<AnkiImport>;
  startAnkiImport(id: number, body: AnkiImportOptions): Promise<AnkiImport>;
  ankiImport(id: number): Promise<AnkiImport>;
  deleteAnkiImport(id: number): Promise<{ deleted: boolean }>;
}

// ---------------------------------------------------------------------------------------------
// Chats and notes (docs/api.md, "Chats and notes"): conversations with Claude beside the Reader
// and Practice, the Reader's highlights, and notes on passages of a book.

/** What a message quoted: a passage of the Reader's text, an image (imported), or a figure. */
export interface ChatPassage {
  id: number;
  kind: "text" | "image" | "figure";
  /** The text quoted; a figure's label. */
  quote: string;
  /** 1-based, for display. */
  page: number | null;
  /** Placed in the Reader (null: unplaced, or an imported passage the book's text no longer holds). */
  unit_id: number | null;
  start_block: number | null;
  start_offset: number | null;
  end_block: number | null;
  end_offset: number | null;
  /** image and figure: the picture. */
  image_url: string | null;
}

/** The practice question a message was sent beside (its chip). */
export interface ChatQuestion {
  card_id?: number;
  item_id?: number;
  /** The page had recorded an answer to it in that showing. */
  answered: boolean;
  /** A card: the version practice showed (its `version`), so a newer one is never described. */
  version?: string;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant" | "error";
  text: string;
  /** A reply stopped partway: text is what arrived. */
  stopped: boolean;
  created_at: string;
  passages: ChatPassage[];
  question: ChatQuestion | null;
}

export interface ChatSummary {
  id: number;
  book_id: number | null;
  book_title: string | null;
  chapter_id: number | null;
  chapter_title: string | null;
  /** Started beside this card or problem in Practice. */
  card_id: number | null;
  item_id: number | null;
  title: string;
  /** "": the default (Settings, "Chats"). */
  model: string;
  /** Not kept: deleted when it is left, unless saved. */
  throwaway: boolean;
  /** Brought over from Study Reader. */
  imported: boolean;
  n_messages: number;
  /** What Claude has been given of the book: a chapter's text, the book's contents only, or nothing. */
  context: "chapter" | "book" | "none";
  /** A reply is on its way. */
  streaming: boolean;
  created_at: string;
  updated_at: string;
}

export interface ChatDetail extends ChatSummary {
  messages: ChatMessage[];
  /** The reply on its way, as far as it has come (follow it with followChat). */
  reply: { text: string } | null;
}

export interface ChatCreate {
  book_id?: number | null;
  /** Started in the Reader: its book and chapter. */
  unit_id?: number | null;
  chapter_id?: number | null;
  card_id?: number | null;
  item_id?: number | null;
  title?: string;
  model?: string;
  throwaway?: boolean;
}

export interface ChatPatch {
  title?: string;
  /** false: keep a throwaway chat. */
  throwaway?: boolean;
  model?: string;
}

/** A passage chosen in the Reader, sent with a message. */
export interface ChatPassageIn {
  kind: "text" | "figure";
  unit_id: number;
  /** text: what was selected, its formulas as $TeX$. */
  quote?: string;
  context_before?: string;
  context_after?: string;
  page?: number | null;
  /** figure: its block. */
  block?: number;
}

export interface ChatSendBody {
  text: string;
  passages?: ChatPassageIn[];
  question?: ChatQuestion | null;
  /** The section the Reader has open: one the chat's base lacks goes with the message. */
  unit_id?: number;
}

export interface ChatEditBody extends ChatSendBody {
  /** Passages of the message to drop. */
  remove_passages?: number[];
}

/** What a reply sends while it is written (server-sent events). */
export type ChatEvent =
  | { type: "user"; message: ChatMessage }
  | { type: "delta"; text: string }
  | { type: "done"; message: ChatMessage }
  | { type: "stopped"; message: ChatMessage }
  /** reason: why (ChatErrorReason); resets_at: when a limit lifts, if known. */
  | { type: "error"; message: ChatMessage; reason: ChatErrorReason; resets_at: string | null }
  | { type: "title"; title: string }
  | { type: "end" };

/** Why a reply failed: no API key, the monthly limit reached, or the API's answer. */
export type ChatErrorReason =
  | "key" | "limit" | "auth" | "credits" | "spend_cap" | "rate_limit" | "overloaded" | "connection" | "refusal" | "permission" | "model" | "forbidden" | "failed"; // prettier-ignore

/** Chats on the API this calendar month (in the learner's time zone), against their limit. */
export interface ChatUsage {
  /** An API key to send chats with (chats need one in either auth mode). */
  has_key: boolean;
  /** Where it comes from: the environment's ANTHROPIC_API_KEY, or the one saved from Settings. */
  key_source: "env" | "stored" | null;
  spent_usd: number;
  /** [chat] monthly_usd. */
  limit_usd: number;
  /** When the month turns (UTC). */
  resets_at: string;
  /** The limit is reached: new messages are refused until the month turns. */
  over: boolean;
}

/** A passage a chat asked about, to highlight in the Reader. */
export interface ChatMark {
  id: number;
  chat_id: number;
  chat_title: string;
  quote: string;
  start_block: number | null;
  start_offset: number | null;
  end_block: number | null;
  end_offset: number | null;
}

export interface Note {
  id: number;
  book_id: number | null;
  /** Markdown with $math$. */
  body: string;
  quote: string;
  page: number | null;
  unit_id: number | null;
  start_block: number | null;
  start_offset: number | null;
  end_block: number | null;
  end_offset: number | null;
  unit_title: string | null;
  chapter_id: number | null;
  chapter_title: string | null;
  created_at: string;
  updated_at: string;
}

export interface UnitMarks {
  unit_id: number;
  passages: ChatMark[];
  notes: Note[];
}

export interface BookNotes {
  book_id: number;
  title: string;
  /** In reading order. */
  notes: Note[];
  /** Not placed in the Reader's text: by page. */
  unplaced: Note[];
}

export interface NoteCreate {
  unit_id: number;
  quote: string;
  context_before?: string;
  context_after?: string;
  page?: number | null;
  body?: string;
  /** The blocks the selection starts and ends in. The server places a note by its quote and ignores these; offline, the note is highlighted by them until it is synced. */
  start_block?: number | null;
  end_block?: number | null;
}

// The chats part of the Api (declaration merging).
export interface Api {
  /** Chats kept, newest first: a book's, a card's or a problem's, or all. */
  chats(query?: { book_id?: number; card_id?: number; item_id?: number }): Promise<{ chats: ChatSummary[] }>;
  createChat(body: ChatCreate): Promise<ChatDetail>;
  chat(id: number): Promise<ChatDetail>;
  patchChat(id: number, body: ChatPatch): Promise<ChatDetail>;
  deleteChat(id: number): Promise<{ deleted: boolean }>;
  /** Send a message; the reply's events reach `on` as they come, and the promise settles after "end". */
  sendChat(id: number, body: ChatSendBody, on: (e: ChatEvent) => void): Promise<void>;
  /** The reply on its way, from its beginning (only "end" when there is none). */
  followChat(id: number, on: (e: ChatEvent) => void): Promise<void>;
  stopChat(id: number): Promise<{ stopped: boolean }>;
  regenerateChat(id: number, messageId: number, on: (e: ChatEvent) => void): Promise<void>;
  editChatMessage(id: number, messageId: number, body: ChatEditBody, on: (e: ChatEvent) => void): Promise<void>;
  /** This month's chats on the API against their limit, and whether there is a key. */
  chatUsage(): Promise<ChatUsage>;
  unitMarks(unitId: number): Promise<UnitMarks>;
  bookNotes(bookId: number): Promise<BookNotes>;
  /** The book's notes as a Markdown file. */
  exportNotes(bookId: number): Promise<{ filename: string; markdown: string }>;
  createNote(body: NoteCreate): Promise<Note>;
  patchNote(id: number, body: { body: string }): Promise<Note>;
  deleteNote(id: number): Promise<{ deleted: boolean }>;
}

// ---------------------------------------------------------------------------------------------
// Web books and read-aloud (docs/api.md, "Web books and read-aloud").
// ---------------------------------------------------------------------------------------------

export interface WebOpenResult {
  book: Book;
  /** The address had been opened before: this is that book, unchanged. */
  existed: boolean;
}

/** What Fetch a fresh copy did: the book keeps its id; passages and notes were found again by their quoted text. */
export interface RefetchReport {
  book_id: number;
  title: string;
  url: string;
  chapters: number;
  units: number;
  images: number;
  /** Passages (asked about in chats) and notes found again in the new text. */
  placed: number;
  /** Those whose text is no longer on the page: kept with their quote, shown in their chat or note but highlighted nowhere. */
  unplaced: { table: "passages" | "notes"; id: number; quote: string }[];
  /** Sections kept (with their reading marks), and of those, how many changed. */
  kept_units: number;
  changed_units: number;
  /** Chapters no longer on the page (their chats moved to the nearest chapter). */
  dropped_chapters: string[];
  /** Where reading picks up, when a PDF snapshot was turned into a web book. */
  position: string | null;
  /** It was a PDF snapshot of the page (brought over from Study Reader). */
  converted: boolean;
}

/** One sentence read aloud: where it is in the unit (block `block`, md offsets start..end), what is said, and each word's place. */
export interface NarrationSentence {
  block: number;
  start: number;
  end: number;
  /** What is said ("" when held back). */
  text: string;
  /** Seconds of quiet after it, at the rendered speed. */
  pause: number;
  /** [a, b, s, e]: text[a:b] says block md[s:e]. Empty for a sentence the narrator wrote (a table, dense maths): highlighted whole. */
  words: [number, number, number, number][];
  /** In a passage a question still holds back: not read, and skipped. */
  held: boolean;
}

/** When each sentence and word is heard in one of a unit's two audio files (seconds; `words` index the sentence's words). */
export interface AudioTimes {
  seconds: number;
  sentences: { start: number; end: number; words: [number, number, number][] }[];
}

export interface UnitAudio {
  voice: string;
  /** The speed it was rendered at: play at (speed wanted / this). */
  speed: number;
  src: string;
  /** The same with its silences cut short (Skip silence). */
  src_skip: string;
  plain: AudioTimes;
  skip: AudioTimes;
}

export interface UnitNarration {
  unit_id: number;
  /** Changes when the unit's text does. */
  key: string;
  sentences: NarrationSentence[];
  /** Blocks (tables, dense maths) the narrator put into words. */
  model_blocks: number;
  /** null: not rendered; the browser's own voice reads it. */
  audio: UnitAudio | null;
}

export type RenderState = "none" | "narrating" | "queued" | "starting" | "installing" | "rendering" | "done" | "stopped" | "failed" | "needs_sign_in";

/** A book's Render on Colab. */
export interface RenderStatus {
  book_id: number;
  state: RenderState;
  message: string | null;
  units: number;
  units_with_audio: number;
  /** This render: sections done of those sent. */
  rendered: number;
  total: number;
  job_id: number | null;
  gpu: string;
}

/** Whether audio can be rendered on Colab now (Settings → Read aloud, a book's page). */
export interface ColabView {
  /** The colab command is installed on the server. */
  cli: boolean;
  signed_in: boolean;
  /** How to sign in, step by step (a terminal on the server). */
  sign_in_steps: string[];
  free_gb: number;
  /** Rendering is refused below this. */
  min_free_gb: number;
  /** What the renderer is doing: starting, installing, rendering, done, stopped, failed, needs_sign_in (null: never ran). */
  phase: string | null;
  message: string | null;
  failed: string | null;
  running: boolean;
  gpu: string;
}

export interface Api {
  /** Fetch a web page into the library (Read only). */
  openWebPage(url: string): Promise<WebOpenResult>;
  /** Fetch a web book's page again, in place. */
  refetchBook(bookId: number): Promise<{ report: RefetchReport; book: Book }>;
  /** What a unit says aloud, and its audio if rendered (narrated now if needed). */
  unitNarration(unitId: number): Promise<UnitNarration>;
  colabStatus(): Promise<ColabView>;
  renderStatus(bookId: number): Promise<RenderStatus>;
  /** Render on Colab; refused (409, in words) when Colab is not signed in, the command is missing or the disk is nearly full. */
  renderBook(bookId: number): Promise<RenderStatus>;
  /** Stop rendering: the queue is dropped and the GPU released. */
  stopRendering(): Promise<ColabView>;
}

// ---------------------------------------------------------------------------------------------
// Note types (docs/api.md, "Note types"): the learner's own kinds of card, as in Anki. A card of
// type "custom" holds one value per field (card text: Markdown with inline HTML); each template
// whose front is not empty makes a card. Templates use Anki's language: {{Field}},
// {{#Field}}…{{/Field}}, {{^Field}}…{{/Field}}, {{FrontSide}}, {{text:Field}}. A card's prompt
// (question) and answer are the sides rendered, each field value wrapped in U+E040 … U+E041 for
// the page to render as card text (components/NoteFace.tsx).
// ---------------------------------------------------------------------------------------------

export interface NoteTemplate {
  name: string;
  front: string;
  back: string;
}
export interface NoteType {
  id: number;
  name: string;
  /** In order; the first is what the browser sorts by. */
  fields: string[];
  templates: NoteTemplate[];
  /** Applies only inside the card's face: `.card` is the face, `.night_mode` is set in the dark scheme. */
  css: string;
}
export interface NoteTypeRow extends NoteType {
  /** Card groups (Anki's notes) of this type, and their cards. */
  notes: number;
  cards: number;
  /** "anki:notetype:<id>" when brought from Anki. */
  source_ref: string | null;
  updated_at: number;
}
/** A note type to save: each field and template says where it was before (an edit), so notes keep their text and cards their history. */
export interface NoteTypeDraft {
  name: string;
  fields: { name: string; from_name?: string | null }[];
  templates: (NoteTemplate & { from_index?: number | null })[];
  css: string;
  /** An edit: go ahead though it empties fields or deletes cards (what checkNoteTypeEdit reports). */
  confirm?: boolean;
}
/** POST /api/note-types/{id}/check: what saving the edit would lose; `loses` false means save without asking. */
export interface NoteTypeChange {
  /** A removed field: how many notes have text in it. */
  fields_emptied: Record<string, number>;
  /** Cards of removed templates, and how many of them have reviews (their history goes too). */
  cards_deleted: number;
  reviewed_deleted: number;
  loses: boolean;
}
/** POST /api/note-types/design: Claude designs a new note type, or restyles one (`current`). */
export interface NoteTypeDesignBody {
  /** What the learner asked for, in words. */
  request: string;
  /** Restyling: the editor's note type as it stands (unsaved changes included); from_name / from_index in the reply refer to it. */
  current?: NoteTypeDraft | null;
  /** Its saved note type: a few of its notes are shown to Claude as samples. */
  note_type_id?: number | null;
  /** Designing for these cards (e.g. before changing their note type): a few are shown as samples. */
  card_ids?: number[];
}
export interface NoteTypeDesign {
  /** Not saved: create it, or save it over `current` (editNoteType), as the learner decides. */
  note_type: NoteTypeDraft;
  /** One line on what Claude did. */
  summary: string;
}
/** POST /api/note-types/{id}/fill: Claude splits each card's text into the note type's fields, moving its words, never writing new ones. */
export interface NoteFill {
  group_id: number;
  /** The group's cards (several for a fill-in or both-ways card). */
  card_ids: number[];
  /** Its type now, and its text now as one line. */
  type: CardType;
  before: string;
  /** The proposal, one value per field; null when refused (problem says why). */
  fields: Record<string, string> | null;
  problem: string | null;
}
/** At most this many notes per fill request; the page sends more in turns. */
export const NOTE_FILL_BATCH = 20;

export interface Api {
  noteTypes(): Promise<{ note_types: NoteTypeRow[] }>;
  noteType(id: number): Promise<NoteTypeRow>;
  createNoteType(body: NoteTypeDraft): Promise<NoteTypeRow>;
  /** What saving this edit would lose (nothing is saved). */
  checkNoteTypeEdit(id: number, body: NoteTypeDraft): Promise<NoteTypeChange>;
  /** 409 when it would lose text or cards (checkNoteTypeEdit) and confirm is not set. */
  editNoteType(id: number, body: NoteTypeDraft): Promise<NoteTypeRow>;
  /** 409 while cards use it. */
  deleteNoteType(id: number): Promise<{ deleted: number }>;
  designNoteType(body: NoteTypeDesignBody): Promise<NoteTypeDesign>;
  fillNoteType(id: number, body: { card_ids: number[] }): Promise<{ notes: NoteFill[] }>;
  /** Move notes into the note type with these fields (the learner's, after review); schedules and history stay. */
  convertToNoteType(id: number, body: { notes: { group_id: number; fields: Record<string, string> }[] }): Promise<{ converted: number }>;
}
