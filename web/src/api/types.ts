// Mirrors docs/api.md exactly. Keep the two in sync.

export type Confidence = 1 | 2 | 3;
export type Verdict = "hit" | "near" | "miss";
export type JobStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
export type BuildStatus = "none" | "building" | "ready" | "error";
export type Condition = "margin" | "baseline";
export type EdgeType = "prerequisite" | "part_of" | "contrasts_with" | "confused_with";
export type NodeKind = "concept" | "procedure" | "representation" | "condition";
export type MasteryState = "unknown" | "cleared" | "borderline" | "not_mastered";

export interface Citation {
  chunk_id: number;
  page: number | null;
  quote: string;
  section: string | null;
}

export interface AnswerSpec {
  kind: "probability" | "number";
  unit: string | null;
  hint: string | null;
}

export interface Param {
  name: string;
  label: string;
  min: number;
  max: number;
  step: number;
  default: number;
  integer: boolean;
}

export type ItemRole =
  | "prediction"
  | "variant"
  | "diagnostic"
  | "sealed_test"
  | "sealed_check"
  // Stage 2+
  | "recall"
  | "micro"
  | "oral"
  | "mission"
  | "apprentice"
  // The Reader: a stop's question or a faded problem's step
  | "reader";

export interface ItemView {
  item_id: number;
  node_id: number | null;
  role: ItemRole;
  /** "free": free text, graded by a model against a rubric; "graph": answered on the figure. */
  kind: "numeric" | "choice" | "free" | "graph";
  title: string | null;
  setup_md: string; // may be "" (recall prompts, one-tap questions)
  question_md: string;
  answer: AnswerSpec | null; // numeric items
  options_md: string[] | null; // choice items
  /** Free items: suggested speaking time (oral: 90) and whether the answer is meant to be spoken. */
  free: { seconds: number | null; spoken: boolean } | null;
  /**
   * A drawing shown with the question (any kind); always set for "graph". Missing (older
   * bundles, fixtures) means none.
   */
  figure?: Figure | null;
  /** Graph items: how the learner answers on the figure. Missing means none. */
  graph?: GraphSpec | null;
  /**
   * What the calculator may do while this item is answered: "arithmetic" leaves out derivatives,
   * integrals and equation solving. Missing (older bundles, fixtures) means "full".
   */
  calculator?: CalculatorLevel;
  /**
   * The item's concept was placed by the placement quiz and never taught, so the learner may say
   * the quiz was wrong (Api.markUnknown). Set by the item, quick-question and bedtime endpoints;
   * absent in offline bundles.
   */
  can_mark_unknown?: boolean;
}

export type CalculatorLevel = "none" | "arithmetic" | "full";

/** GET /api/concepts/{node_id}/variants: a practice problem, and whether it has been attempted before. */
export type PracticeItem = ItemView & { seen: boolean };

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

/** Comes back only with the graded answer (never for a sealed item), inside an offline bundle's `sealed`, and in the audit view. */
export interface GraphReveal {
  /** The right marks; for "place", where the point belongs. */
  correct: GraphAnswer;
  /** shift: the figure with the curve moved (the old curve dashed); place: the figure with the point marked; else null. */
  figure_after: Figure | null;
}

export interface SimSpec {
  js: string;
  /**
   * "trial": js defines trial(params, rng), one random trial; the harness averages many.
   * "model": js defines model(params), a deterministic model returning one number; the harness
   *          sweeps `sweep_param` across its slider range to draw a response curve.
   * "scene": js defines scene(params), which returns a drawing (a Scene, see below); the page
   *          draws it and redraws it as the sliders move. outcome is "deterministic".
   * Scenarios stored before this field existed omit it: a missing kind means "trial".
   */
  kind?: "trial" | "model" | "scene";
  estimand: "mean" | "variance"; // trial only
  outcome: "bernoulli" | "numeric" | "deterministic"; // "deterministic" iff kind is "model"
  sweep_param?: string | null; // model only: the Param.name to sweep
}

export interface ScenarioView extends ItemView {
  params: Param[];
  sim: SimSpec;
  tolerance: { abs: number; rel: number };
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
  condition: Condition | null;
  /** "queued": in a chapter job that has not reached it yet. */
  stage0: { status: Stage0Status; n_concepts: number; n_items: number; n_rejected: number };
  graph: { status: BuildStatus; n_nodes: number };
  study: { total_seconds: number; completed_at: string | null; running_since: string | null };
  /** Is this chapter in the placement quiz? Absent on older servers. */
  placement?: ChapterPlacement;
}

export type Stage0Status = BuildStatus | "queued";

export interface ChapterPlacement {
  /** excluded: never (see excluded_reason); none: no placement questions yet; ready: questions no finished quiz has used; taken: placed by a finished quiz. */
  status: "excluded" | "none" | "ready" | "taken";
  excluded_reason: "experiment" | "textbook_only" | "matter" | null;
  n_nodes_covered: number;
  /** Offer a short quiz over this chapter alone (see Book.diagnostic_bank.topup_chapter_ids). */
  topup: boolean;
}

export interface Book {
  id: number;
  title: string;
  author: string | null;
  format: "pdf" | "epub";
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
    /** Active concepts in the chapters the quiz may cover (never an experiment's). */
    n_nodes_total: number;
    /** A placement quiz has been finished. */
    taken: boolean;
    /** Chapters prepared after the quiz was taken, not yet studied: offer a short top-up quiz. */
    topup_chapter_ids: number[];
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
export type JobKind = "chapter" | "graph" | "diagnostic_bank" | "structure" | "prepare" | "profile" | "cumulative_exam" | "capstone";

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
  kind: "chapter" | "graph" | "diagnostic_bank";
  chapter_ids?: number[];
  baseline?: boolean;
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
}

export interface SealedTestSummary {
  id: number;
  kind: "chapter" | "diagnostic_check" | "cumulative";
  book_id: number;
  book_title: string;
  chapter_id: number | null;
  chapter_title: string | null;
  condition: Condition | null;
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

export interface PredictResult {
  attempt_id: number;
  value: number;
  exact: number;
  verdict: Verdict;
  abs_error: number;
  confident_miss: boolean;
  /**
   * Set for the first prediction on an item only: an ordinary answer on the concept (event
   * source `try`), a hit counting as right.
   */
  learner: LearnerDelta | null;
  /** One note, only when the prediction is the scenario's tempting wrong answer. */
  misconception_md: string | null;
  /** The concept's passages in the book: all that follows a prediction. */
  citations: Citation[];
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

export type AnswerContext = "practice" | "review" | "prove" | "micro" | "presleep";

export interface AnswerBody {
  /** May be omitted for the micro and pre-sleep queues. */
  session_id?: number;
  text?: string;
  choice_index?: number;
  graph?: GraphAnswer;
  /** Omitted for `context: "micro"`: a micro answer states no confidence (the server ignores one). */
  confidence?: Confidence;
  latency_ms: number;
  context?: AnswerContext;
  spoken?: boolean;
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
   * nothing changed, and always null for self-explanations and mission boundary answers.
   */
  learner: (LearnerView & { node_id: number }) | null;
}

export interface TimerState {
  total_seconds: number;
  running_since: string | null;
}

// ---- sealed tests / experiment ----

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

export interface ExperimentUnit {
  chapter_id: number;
  title: string;
  book_title: string;
  condition: Condition;
  study_seconds: number;
  n_concepts: number;
  minutes_per_concept: number | null;
  tests: { label: string; score: number | null; taken_at: string | null }[];
  efficiency: number | null;
}

export interface ExperimentReport {
  units: ExperimentUnit[];
  summary: {
    margin_efficiency: number | null;
    baseline_efficiency: number | null;
    speedup: number | null;
    note: string;
  };
}

// ---- audit ----

export interface VerificationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AuditItem {
  item_id: number;
  book_id?: number;
  role: string;
  kind: "numeric" | "choice" | "graph";
  concept: string | null;
  chapter_title: string;
  title: string | null;
  setup_md: string;
  question_md: string;
  /** Absent on older servers. */
  figure?: Figure | null;
  graph?: GraphSpec | null;
  /** Graph items only: the key, with the figure to show afterwards. */
  graph_key?: GraphReveal | null;
  answer: AnswerSpec | null;
  options_md: string[] | null;
  exact: number | null;
  correct_index: number | null;
  params: Param[];
  exact_py: string | null;
  sim_js: string | null;
  /** The author's figure code (`function figure(params)`); null without a figure. Absent on older servers. */
  figure_js?: string | null;
  /** How to run `sim_js`. Absent on older servers; see simSpec() in pages/Audit.tsx. */
  sim?: Partial<Omit<SimSpec, "js">>;
  solution_md: string | null;
  citations: Citation[];
  verification: { checks: VerificationCheck[] };
}

export interface AuditStats {
  target: number;
  audited: number;
  correct: number;
  wrong: number;
  unclear: number;
  error_rate: number | null;
  ci_low: number | null;
  ci_high: number | null;
  by_category: Record<string, number>;
}

export type AuditVerdict = "correct" | "wrong" | "unclear";
export type AuditCategory = "wrong_answer" | "ambiguous" | "bad_sim" | "bad_explanation" | "off_topic" | "other";

// ---- graph ----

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

export type BlockType = "forecast" | "recall" | "read" | "apprentice" | "self_explain" | "practice" | "mission" | "oral" | "close";

export type BlockReason = "due" | "shaky" | "overconfident" | "prove" | "new" | "contrast" | "not due";

/** One retrieval inside a recall / practice block. */
export interface BlockItem {
  item_id: number;
  node_id: number;
  node_name: string;
  kind: "numeric" | "choice" | "free" | "graph";
  role: "variant" | "recall";
  repeat: boolean; // true only when no unseen surface was in stock
  reason: BlockReason;
  done: boolean;
  /** Left unanswered: its concept was marked as not known during the session. */
  dropped?: boolean;
}

/** What marking a concept as not known, or taking the mark back, returns: the concept as it now stands, and today's session after the change. */
export interface MarkUnknownResult {
  node: GraphNode;
  daily_session: DailySession | null;
}

export interface Block {
  type: BlockType;
  /** Generic ("Read", "Flawed Apprentice"): never names the concept. */
  title: string;
  est_minutes: number;
  done: boolean;
  items?: BlockItem[]; // recall, practice
  /** read: the reader unit (GET /api/reader/units/{id}). */
  unit_id?: number;
  /** read: the section's title in the book. */
  unit_title?: string;
  /** read: the concepts this unit introduces that are new to the learner ... */
  node_ids?: number[];
  /** ... and their names, in the same order. */
  node_names?: string[];
  node_id?: number; // apprentice, self_explain, mission, oral
  /** ... and its name; for mission and apprentice show it only afterwards. */
  node_name?: string;
  chapter_id?: number; // read
  episode_id?: number; // apprentice
  item_id?: number; // self_explain (its prompt), oral
  mission_id?: number; // mission
  /** mission, oral: skipped because its concept was marked as not known during the session. */
  dropped?: boolean;
}

export interface SessionSummary {
  n_graded: number;
  n_correct: number;
  score: number | null;
  forecast: number | null;
  n_concepts: number;
  n_retrievals: number;
  newly_mastered: string[]; // node names
  missed: string[]; // node names
  due_tomorrow: number;
  presleep: number;
  plan: PlanForecast;
}

export interface DailySession {
  id: number;
  book_id: number;
  /** Pass this as session_id to predict / answer / etc. */
  session_id: number;
  day: string;
  status: "active" | "done" | "abandoned";
  minutes: number;
  light: boolean;
  blocks: Block[];
  forecast: number | null;
  actual: number | null;
  n_graded: number | null;
  summary: SessionSummary | null; // set when done
  started_at: string | null;
  ended_at: string | null;
}

export interface FrontierOption {
  node_id: number;
  name: string;
  description: string;
  chapter_id: number;
  chapter_title: string;
  chapter_number: number | null;
  /** The section of the book that introduces it: choosing the concept means reading that section. */
  unit_id: number | null;
  unit_title: string | null;
  /** That section's reading time. */
  minutes: number;
}

export interface Today {
  book_id: number;
  day: string;
  plan: Plan;
  counts: { total: number; learned: number; mastered: number; due: number; prove: number; learnable: number; waiting_for_material: number };
  session: DailySession | null; // the session in progress, if any
  done_today: DailySession | null;
  /** What a session started with the chosen options would contain; `minutes` says what it was composed for. */
  preview: { minutes: number; est_minutes: number; blocks: { type: BlockType; title: string; est_minutes: number; n_items: number | null }[] };
  frontier: FrontierOption[]; // 2-3 choices of what to learn next
  micro: { n: number };
  presleep: { n: number };
  stock: {
    review_needed: number;
    study_needed: number;
    /** Upcoming concepts whose section is still plain text (its questions not written yet). */
    read_needed: number;
    job_id: number | null;
    spent_today_usd: number;
    auto: boolean;
  };
  sealed_available: number;
  week: { sessions: number; minutes: number };
  due_forecast: { date: string; n_due: number }[]; // the next 7 days (today includes the overdue)
}

/** The three optional query parameters of GET today: they only shape `preview`. */
export interface TodayOptions {
  minutes?: number;
  light?: boolean;
  prefer_node_id?: number;
}

export interface StartDailyBody {
  minutes?: number;
  light?: boolean;
  prefer_node_id?: number;
}

export interface EndDailyBody {
  active_seconds: number;
  want_to_return?: 1 | 2 | 3 | 4 | 5;
  note?: string;
  tomorrow_forecast?: number;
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

/** POST /api/concepts/{node_id}/self-explain: checked against the book (model_answer_md is ""; the passage is `citations`). */
export type SelfExplainResult = FreeGrade & { citations: Citation[] };

/**
 * GET /api/concepts/{node_id}/self-explain: the prompt to explain a concept, read earlier in the
 * book, in the learner's own words (404 if none is written). No answer comes with it.
 */
export interface SelfExplainContext {
  item_id: number;
  node_name: string;
  prompt_md: string;
  /** About how long it should take. */
  seconds: number;
}

export interface Settings {
  timezone: string; // IANA name; "" = the server machine's zone
  micro_times: string[]; // "HH:MM" local times of micro-retrieval pings
  bedtime: string; // "HH:MM"; the pre-sleep five is offered 30 min before
  push: boolean;
  redact_names: string[]; // extra names stripped from a memory import
  calibration_levels: [number, number, number]; // what confidence taps 1 / 2 / 3 stand for
  target_retention: number; // from config.toml (changed through /api/config)
  prepare_auto: boolean; // from config.toml (changed through /api/config)
}

export type SettingsBody = Partial<Pick<Settings, "timezone" | "micro_times" | "bedtime" | "push" | "redact_names">>;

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
  /** Where api_key mode's key comes from: the environment, a key saved from this page, or nowhere. */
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
  due_forecast: { date: string; n_due: number }[]; // next 14 days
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
  /** Pre-instruction predictions, kept apart. */
  predictions: { levels: CalibrationLevel[]; n: number; brier: number | null };
  forecasts: { daily_session_id: number; day: string; forecast: number; actual: number; n_graded: number }[];
  forecast_bias: number | null;
  forecast_mae: number | null;
}

// ---- stage 3: Flawed Apprentice ----

export type ApprenticeVerdict = "convinced" | "convinced_all" | "not_convinced" | "wrong_step" | "missed" | "false_alarm" | "agreed_clean";

export interface ApprenticeTurn {
  turn: number;
  flagged_steps: number[];
  no_bug: boolean;
  argument: string;
  verdict: ApprenticeVerdict;
  reply_md: string;
}

export interface ApprenticeReveal {
  clean: boolean;
  bugs: { step: number; misconception_md: string; why_wrong_md: string; counterexample_md: string }[];
  correct_solution_md: string;
  exact: number;
  claimed: number | null;
}

export interface ApprenticeEpisode {
  id: number;
  node_id: number;
  title: string | null;
  setup_md: string;
  question_md: string;
  answer: AnswerSpec | null;
  persona: string;
  steps: { n: number; text_md: string }[];
  claimed: number | null; // the apprentice's final answer
  max_turns: number;
  turns_left: number;
  turns: ApprenticeTurn[];
  convinced_steps: number[]; // steps it has conceded so far
  done: boolean;
  score: number | null; // 0..1 once done
  reveal: ApprenticeReveal | null; // once done
}

export interface ApprenticeTurnBody {
  session_id: number;
  flagged_steps: number[];
  no_bug: boolean;
  argument: string;
  confidence: Confidence;
  seconds: number;
}

export interface ApprenticeTurnResult {
  turn: ApprenticeTurn;
  verdict: ApprenticeVerdict;
  reply_md: string;
  convinced_steps: number[];
  turns_left: number;
  done: boolean;
  score: number | null;
  reveal: ApprenticeReveal | null;
  learner: LearnerDelta | null; // once done
}

// ---- stage 3: transfer missions ----

export interface MissionCaseResult {
  tool_correct: boolean;
  correct_tool_index: number | null;
  chosen_tool_index: number | null;
  correct: boolean; // the number
  value: number | null;
  exact: number | null;
  solution_md: string;
}

export type BoundaryResult = FreeGrade;

export interface MissionCase {
  item_id: number;
  text_md: string;
  question_md: string;
  answer: AnswerSpec | null;
  result: MissionCaseResult | null;
}

export interface Mission {
  id: number;
  theme: string;
  tools: string[]; // shuffled; the last is always "None of these"
  cases: MissionCase[]; // always two
  boundary: { question_md: string; result: BoundaryResult | null };
  pair_type: "same_surface" | "same_structure" | null; // told only once both cases are answered
  node_id: number | null; // likewise
  done: boolean;
}

export interface MissionCaseBody {
  session_id: number;
  tool_index: number;
  text: string;
  confidence: Confidence;
  latency_ms: number;
}

export type MissionCaseAnswer = MissionCaseResult & { learner: LearnerDelta | null; mission: Mission };

// ---- stage 3: profile and the import of Claude's memory ----

export interface ProfileClaim {
  id: number;
  kind: "interest" | "competence" | "confusion";
  text: string;
  evidence: string | null;
  source: "manual" | "import";
}

export interface ProfilePrior {
  node_id: number;
  node_name: string;
  book_id: number;
  prior: number; // capped at 0.6
  evidence: string | null;
}

/** One file of Claude's memory export, redacted, as it would be sent. */
export interface MemoryFile {
  path: string; // within the export, top folder stripped, redacted ("topics/probability.md")
  name: string; // frontmatter `name` (redacted)
  description: string; // frontmatter `description` (redacted)
  text: string; // the redacted body, exactly as it would be sent
  chars: number; // characters this file adds to what is sent (a heading with path and description, then the body)
  relevance: number; // how much it bears on the library's books (0 = not at all)
  relevant: boolean; // relevance high enough to say so
  selected: boolean; // ticked: would be sent
  /** Why it was left unticked by default: notes about another person (a people/ folder), a
   *  sensitive category in its path or name (health, money, politics, ...), or the limit. */
  held_back: "people" | "sensitive" | "cap" | null;
}

export interface ProfileImport {
  id: number;
  filename: string;
  status: "redacted" | "extracting" | "done";
  stats: {
    files: number; // memory files found
    selected_files: number; // ticked
    chars_selected: number; // what the ticked files come to
    max_chars: number; // at most this much can be sent
    skipped: number; // entries that are not memory files (not .md, binary, oversized)
    redactions: Record<string, number>;
    names_redacted: string[]; // Settings.redact_names and the holder's name from profile.md
    extracted?: { interest: number; competence: number; confusion: number; dropped: number; priors: number };
  };
  created_at: string;
  /** The extraction job, once started. */
  job_id: number | null;
  /** While "redacted": every file in full, ticked or not. */
  files?: MemoryFile[];
}

export interface Profile {
  interests: string[]; // typed by the learner
  background_md: string;
  projects: string[];
  claims: ProfileClaim[];
  priors: ProfilePrior[];
  imports: ProfileImport[];
}

export interface ProfileBody {
  interests: string[];
  background_md: string;
  projects: string[];
}

// ---- stage 3: in-app A/B (apprentice vs self-explanation) ----

export interface AbOutcome {
  n_items: number;
  n_nodes: number;
  correct: number;
  rate: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

export interface AbArm {
  n_assigned: number;
  n_exposed: number;
  mean_seconds: number | null;
  sealed: AbOutcome;
  mission: AbOutcome;
}

export interface AbDifference {
  difference: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

export interface AbReport {
  arms: { apprentice: AbArm; self_explain: AbArm };
  /** apprentice minus self_explain; bootstrap over concepts. */
  difference: Record<"sealed" | "mission", AbDifference>;
  note: string;
}

// ---- stage 4 and the self-experiment proper ----

export interface Scene {
  answer: number;
  x: { label: string; min: number; max: number };
  y: { label: string; min: number; max: number };
  curves: { id: string; label: string; points: [number, number][]; style: "solid" | "dashed"; group: string | null }[];
  points: { id: string; label: string; x: number; y: number; on: string[] }[]; // marked points; `on` = curve ids
  regions: { id: string; label: string; polygon: [number, number][] }[]; // shaded areas
  answer_from: { point: string; coord: "x" | "y" } | { region: string } | { curve: string; at_x: number } | null;
  derived: { from_picture: number | null; on: { point: string; curve: string; distance: number }[] };
}

/** GET /api/grading: how often the learner agreed with the model's free-text grades. */
export interface GradingStats {
  n_graded: number;
  n_checked: number;
  n_agree: number;
  agreement: number | null;
  mean_abs_difference: number | null;
  n_self_graded: number;
}

export interface Capstone {
  id: number;
  chapter_id: number;
  kind: "sim" | "memo" | "derivation";
  title: string | null;
  brief_md: string;
  params: Param[]; // sim: sliders the model must be right across
  starter_js: string | null; // sim: working code for the original situation
  n_points: number | null; // memo / derivation: size of the rubric
  submissions: { id: number; ts: string; score: number | null; passed: boolean }[];
  best_score: number | null;
}

export type CapstoneResult =
  | {
      kind: "sim";
      score: number;
      passed: boolean;
      checks: { params: Record<string, number>; expected: number | null; got: number | null; ok: boolean; error: string | null }[];
      hint_md: string | null;
    }
  | {
      kind: "memo" | "derivation";
      score: number;
      passed: boolean;
      points: RubricMark[];
      wrong_claims: string[];
      feedback_md: string;
      model_answer_md: string;
      citations: Citation[];
    };

/** Payload of a push message (JSON): never any content. */
export interface PushPing {
  kind: "micro" | "presleep" | "test";
  n: number;
  book_id: number | null;
}

export interface OfflineBundle {
  book_id: number;
  generated_at: string;
  calibration_levels: [number, number, number];
  sessions: {
    minutes: number;
    /** true for sessions after the first: composed as if the earlier ones went well. */
    provisional: boolean;
    blocks: Block[]; // no "apprentice" blocks (they need the referee model)
    // `sealed` is base64(JSON); decode it only after the learner has committed the attempt.
    items: Record<string, { view: ItemView; sealed: string }>; // by item id
    scenarios: Record<string, { view: ScenarioView; sealed: string }>; // by node id
    missions: Record<string, { view: Mission; sealed: string }>; // by mission id
    nodes: Record<string, { name: string; description: string; citations: Citation[]; explain?: { item_id: number; prompt_md: string; seconds: number } }>; // explain: self_explain blocks
    units: Record<string, OfflineReaderUnit>; // by unit id, for "read" blocks
  }[];
}

export interface OfflineEvent {
  type: "forecast" | "predict" | "answer" | "read_answer" | "self_explain" | "mission_case" | "mission_boundary" | "block_done";
  ts: string; // when it happened on the phone
  item_id?: number;
  node_id?: number;
  mission_id?: number;
  block?: number; // block_done: index into blocks
  text?: string;
  choice_index?: number;
  tool_index?: number;
  graph?: GraphAnswer;
  confidence?: Confidence;
  latency_ms?: number;
  seconds?: number;
  score?: number; // forecast
  params?: Record<string, number>; // predict
  context?: string; // answer
  spoken?: boolean; // answer
  unknown?: boolean; // answer, read_answer: "I have no idea"
}

export interface OfflineSessionLog {
  started_at: string; // identifies the session (re-sending is a no-op)
  ended_at?: string;
  minutes: number;
  blocks: Block[]; // as received in the bundle
  events: OfflineEvent[]; // in the order they happened
  active_seconds: number;
  want_to_return?: number;
}

/** One replayed event in the response to offline-sync. */
export interface OfflineSyncEvent {
  type: OfflineEvent["type"] | string;
  item_id?: number | null;
  ok: boolean;
  error?: string;
  attempt_id?: number;
  correct?: boolean | null;
  /** mission_case only (the server sends it; the contract's list leaves it out). */
  tool_correct?: boolean;
  score?: number | null;
  points?: RubricMark[];
  feedback_md?: string;
  pending?: boolean;
}

export interface OfflineSyncSession {
  started_at: string;
  /** This session had already been synced: nothing was replayed. */
  duplicate: boolean;
  daily_session_id?: number;
  summary?: SessionSummary;
  events: OfflineSyncEvent[];
}

export interface OfflineSyncResult {
  sessions: OfflineSyncSession[];
}

/** `GET /api/push/due`: for a client that polls instead of receiving Web Push (the Android app). */
export interface PushDue {
  /** The slots whose time has come; n 0 means nothing waits (show nothing). Show each slot once. */
  due: { kind: "micro" | "presleep"; slot: string; n: number; book_id: number | null }[];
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

export interface ExperimentUnitView {
  chapter_id: number;
  title: string;
  number: number | null;
  pair_no: number;
  condition: Condition | null; // null until registered
  stage0_status: BuildStatus;
  study_seconds: number;
  completed_at: string | null;
  n_concepts: number;
  minutes_per_concept: number | null;
  tests: (SealedTestSummary & { delay_days: number })[];
  efficiency: Record<string, number>; // sealed score per study hour, by delay
}

export interface Experiment {
  id: number;
  book_id: number;
  name: string;
  status: "draft" | "registered" | "finished";
  prereg_md: string; // editable while draft; frozen at registration
  prereg_sha: string | null;
  registered_at: string | null;
  seed: number | null; // shown only after registration
  delays: number[]; // [1, 7, 28]
  primary_delay: number; // 28
  units: ExperimentUnitView[];
  pairs: { pair_no: number; speedup: Record<string, number | null> }[]; // keyed by delay
  summary: {
    by_delay: Record<string, { n_pairs: number; speedup: number | null; ci_low: number | null; ci_high: number | null }>;
    kill_rule: { status: "not_registered" | "pending" | "too_early" | "met" | "not_met"; text: string; threshold: number; weeks: number; weeks_elapsed: number | null };
    excluded: string[];
  };
  job_ids?: number[]; // only in the response to register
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
  patchChapter(
    id: number,
    body: { title?: string; page_start?: number; page_end?: number; number?: number },
  ): Promise<ChapterSummary>;
  jobs(): Promise<Job[]>;
  job(id: number): Promise<Job>;
  cancelJob(id: number): Promise<Job>;
  resumeJob(id: number): Promise<Job>;
  pageImageUrl(bookId: number, page: number): string;
  chunk(id: number): Promise<ChunkView>;

  chapter(id: number): Promise<ChapterDetail>;
  scenario(nodeId: number): Promise<ScenarioView>;
  predict(
    itemId: number,
    /** session_id: the daily session's; omitted outside a sitting (the Reader's page of its own). */
    body: { session_id?: number; text: string; confidence: Confidence; params: Record<string, number>; latency_ms: number },
  ): Promise<PredictResult>;
  exact(itemId: number, body: { session_id?: number; params: Record<string, number> }): Promise<{ exact: number }>;
  /** The concept's practice problems, the never-attempted ones first. */
  variants(nodeId: number): Promise<PracticeItem[]>;
  /** Any unsealed item with role variant, recall, micro or oral. */
  item(itemId: number): Promise<ItemView>;
  answer(itemId: number, body: AnswerBody): Promise<AnswerResult>;

  // the Reader
  readerContents(chapterId: number): Promise<ReaderContents>;
  readerUnit(unitId: number): Promise<ReaderUnit>;
  /** Builds a URL, no request: the book's own drawing for a figure block with `image: true`. */
  readerFigureUrl(unitId: number, block: number): string;
  readerAnswer(itemId: number, body: ReaderAnswerBody): Promise<ReaderAnswerResponse>;
  /** Marks the unit read when it is read outside a daily session. */
  readerDone(unitId: number, seconds: number): Promise<ReaderUnit>;
  spotCheck(attemptId: number, body: SpotCheckBody): Promise<SpotCheckResult>;
  reportItem(itemId: number, body: { reason: string; note?: string }): Promise<{ ok: true }>;

  timer(chapterId: number, action: "start" | "stop"): Promise<TimerState>;
  studyComplete(chapterId: number): Promise<ChapterSummary>;

  sealedTests(): Promise<SealedTestSummary[]>;
  startTest(id: number, body: { force?: boolean }): Promise<{ session_id: number; items: ItemView[] }>;
  submitTest(id: number, body: { session_id: number; seconds: number; answers: TestAnswer[] }): Promise<TestResult>;
  experiments(): Promise<ExperimentReport>;

  auditNext(bookId?: number): Promise<{ item: AuditItem | null; stats: AuditStats }>;
  auditSubmit(
    itemId: number,
    body: { verdict: AuditVerdict; category?: AuditCategory; note?: string },
  ): Promise<AuditStats>;
  auditStats(bookId?: number): Promise<AuditStats>;

  graph(bookId: number): Promise<Graph>;
  node(id: number): Promise<NodeDetail>;
  /**
   * The placement quiz was wrong about this concept: drop its estimate and review schedule, so it
   * is taught as a new concept, and take it out of what is left of today's session. 409 unless
   * the quiz placed it and no lesson has taught it.
   */
  markUnknown(nodeId: number): Promise<MarkUnknownResult>;
  /**
   * Take that mark back, while no lesson has taught the concept since (409 otherwise): it stands
   * as before the mark, and what the mark dropped from the session in progress returns.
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
  reviewStats(bookId: number): Promise<ReviewStats>;

  startDiagnostic(bookId: number, body: { time_budget_min?: number; max_items?: number; chapter_ids?: number[] }): Promise<DiagnosticProgress>;
  latestDiagnostic(bookId: number): Promise<DiagnosticProgress | null>;
  diagnosticNext(runId: number): Promise<DiagnosticNext>;
  diagnosticAnswer(runId: number, body: DiagnosticAnswerBody): Promise<{ progress: DiagnosticProgress }>;
  diagnosticFinish(runId: number): Promise<{ progress: DiagnosticProgress; check_test_id: number | null }>;

  // Stage 2: plan, daily session, queues
  today(bookId: number, opts?: TodayOptions): Promise<Today>;
  plan(bookId: number): Promise<Plan>;
  savePlan(bookId: number, body: PlanBody): Promise<Plan>;
  startDaily(bookId: number, body: StartDailyBody): Promise<DailySession>;
  dailySession(id: number): Promise<DailySession>;
  dailyForecast(id: number, body: { score: number }): Promise<DailySession>;
  blockDone(id: number, index: number, body: { seconds: number; item_id?: number }): Promise<DailySession>;
  endDaily(id: number, body: EndDailyBody): Promise<DailySession>;
  selfExplainContext(nodeId: number): Promise<SelfExplainContext>;
  selfExplain(nodeId: number, body: { session_id: number; text: string; seconds: number; item_id?: number }): Promise<SelfExplainResult>;
  micro(bookId: number): Promise<{ items: ItemView[] }>;
  presleep(bookId: number): Promise<{ items: (ItemView & { repeat: boolean })[] }>;
  prepare(bookId: number): Promise<{ job_id: number | null }>;
  settings(): Promise<Settings>;
  saveSettings(body: SettingsBody): Promise<Settings>;
  config(): Promise<ConfigView>;
  saveConfig(body: ConfigBody): Promise<ConfigView>;
  resetBook(bookId: number, body: BookResetBody): Promise<BookResetResult>;

  // Stage 2: measures
  memory(bookId: number): Promise<MemoryReport>;
  calibration(bookId?: number): Promise<CalibrationLedger>;

  // Stage 3: Flawed Apprentice, missions
  apprentice(episodeId: number): Promise<ApprenticeEpisode>;
  apprenticeTurn(episodeId: number, body: ApprenticeTurnBody): Promise<ApprenticeTurnResult>;
  mission(id: number): Promise<Mission>;
  missionCase(id: number, itemId: number, body: MissionCaseBody): Promise<MissionCaseAnswer>;
  missionBoundary(id: number, body: { session_id: number; text: string }): Promise<BoundaryResult>;

  // Stage 3: profile and the import of Claude's memory
  profile(): Promise<Profile>;
  saveProfile(body: ProfileBody): Promise<Profile>;
  importProfile(file: File): Promise<ProfileImport>;
  importDetail(importId: number): Promise<ProfileImport>;
  /** Replace the ticked files; 422 over the limit, 409 once sent or discarded. */
  setImportSelection(importId: number, paths: string[]): Promise<ProfileImport>;
  extractImport(importId: number): Promise<{ job_id: number }>;
  deleteImport(importId: number): Promise<{ ok: true }>;
  deleteClaim(claimId: number): Promise<Profile>;

  // Stage 3: in-app A/B
  abReport(bookId?: number): Promise<AbReport>;

  // Stage 4: grading record, capstones, the cumulative exam
  grading(): Promise<GradingStats>;
  capstone(chapterId: number): Promise<{ capstone: Capstone | null; job_id: number | null }>;
  buildCapstone(chapterId: number): Promise<{ job_id: number }>;
  submitCapstone(capstoneId: number, body: { js?: string; text?: string }): Promise<CapstoneResult>;
  cumulativeExam(bookId: number, body: { n_items?: number }): Promise<{ job_id: number }>;

  // Stage 4: push notifications, the access token, offline
  pushKey(): Promise<PushKey>;
  pushSubscribe(subscription: PushSubscriptionJSONLike): Promise<{ ok: true; n_devices: number }>;
  pushUnsubscribe(endpoint: string): Promise<{ ok: true; n_devices: number }>;
  pushTest(): Promise<{ sent: number; n_devices: number }>;
  pushDue(): Promise<PushDue>;
  authState(): Promise<AuthState>;
  auth(token: string): Promise<{ ok: true; required: boolean }>;
  offlineBundle(bookId: number, sessions?: number): Promise<OfflineBundle>;
  offlineSync(bookId: number, sessions: OfflineSessionLog[]): Promise<OfflineSyncResult>;

  // The self-experiment proper
  /** The book's newest experiment, or null. */
  experiment(bookId: number): Promise<Experiment | null>;
  createExperiment(bookId: number, body: { name: string; pairs: number[][] }): Promise<Experiment>;
  editExperiment(id: number, body: { name?: string; prereg_md?: string; pairs?: number[][] }): Promise<Experiment>;
  deleteExperiment(id: number): Promise<{ ok: true }>;
  registerExperiment(id: number): Promise<Experiment>;
  experimentById(id: number): Promise<Experiment>;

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
  kind: "recall" | "predict";
  after_block: number;
  /** predict: blocks after_block+1..reveal_to are "hidden" until answered. */
  reveal_to: number | null;
  node_id: number | null;
  item: ItemView;
  result: ReaderResult | null;
}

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

export interface ReaderTryStop {
  id: null;
  kind: "try";
  after_block: number;
  reveal_to: null;
  node_id: number;
  node_name: string;
  /** The concept's verified scenario: GET /api/concepts/{node_id}/scenario. */
  item_id: number;
  /** A prediction has been committed for it. */
  done: boolean;
}

export type ReaderStop = ReaderQuestionStop | ReaderLadderStop | ReaderTryStop;

export interface ReaderUnit extends ReaderUnitSummary {
  book_id: number;
  chapter_title: string;
  /** A PDF: `page` numbers are real pages. */
  paged: boolean;
  blocks: ReaderBlock[];
  /** Sorted by after_block; show each right after that block. */
  stops: ReaderStop[];
  /** Where each concept has been introduced. */
  concepts: { node_id: number; name: string; after_block: number }[];
  prev_unit_id: number | null;
  next_unit_id: number | null;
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

// ---- inside an offline bundle: OfflineBundle.sessions[].units[unitId] ----

/** One question's key, decoded from a unit's `sealed` blob (choice indices are display indices). */
export interface ReaderAnswerKey {
  kind: ItemView["kind"];
  exact: number | null;
  integer: boolean;
  correct_index: number | null;
  solution_md: string;
  mistakes: { option: number | null; value: number | null; why_md: string }[];
  graph: GraphReveal | null;
}

/**
 * A unit's `sealed` blob, decoded. Reveal a held block, a step's work_md or a later step's item
 * only once the question before it has been answered.
 */
export interface ReaderUnitKey {
  /** The blocks a predict stop holds back, by block index. */
  blocks: Record<string, ReaderTextBlock>;
  /** By item id. */
  answers: Record<string, ReaderAnswerKey>;
  /** By ladder stop id: per problem, per step. */
  ladders: Record<string, { work_md: string | null; item: ItemView | null }[][]>;
}

export interface OfflineReaderUnit {
  view: ReaderUnit;
  sealed: string;
}

// ---------------------------------------------------------------------------------------------
// Cards (docs/api.md, "Cards"): Study Reader's questions in decks, scheduled by their own FSRS.
// ---------------------------------------------------------------------------------------------

export type CardType = "self_check" | "both_ways" | "fill_in" | "image_labels" | "choice" | "truefalse" | "calculation" | "short_answer";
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
export type CardBulkAction = "suspend" | "unsuspend" | "flag" | "move" | "delete" | "forget" | "add_tags" | "remove_tags";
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
}
export interface CardCounts {
  due: number;
  /** What today's allowance lets in. */
  new: number;
  new_total: number;
  total: number;
  suspended: number;
}
export interface CardNext {
  card: PracticeCard | null;
  counts: CardCounts;
  left: number;
  next_due: string | null;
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
export interface CardScopes {
  decks: CardDeck[];
  books: { id: number; title: string; due: number; new: number; total: number; sections: CardSection[] }[];
  counts: CardCounts;
  new_left_today: number;
  new_per_day: number;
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
  cardScopes(): Promise<CardScopes>;
  /** skip: not again yet unless nothing else is left (the one just answered); exclude: never (skipped this session). */
  nextCard(scope?: CardScope, opts?: { skip?: number[]; exclude?: number[] }): Promise<CardNext>;
  answerCard(id: number, body: CardAnswerBody): Promise<CardAnswerResult>;
  revealCard(id: number, body?: { version?: string; duration_ms?: number }): Promise<CardAnswerResult>;
  rateCardReview(reviewId: number, body: CardRateBody): Promise<CardRateResult>;
  cardStats(scope?: CardScope): Promise<CardStats>;
  rewards(since?: number): Promise<Rewards>;
  rewardsFinished(body: { caught_up: boolean; quick: boolean }): Promise<Rewards>;
  uploadMedia(file: Blob, filename?: string): Promise<MediaUpload>;
}
