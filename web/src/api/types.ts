// Mirrors docs/api.md exactly. Keep the two in sync.

export type Confidence = 1 | 2 | 3;
export type Verdict = "hit" | "near" | "miss";
export type JobStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
export type BuildStatus = "none" | "building" | "ready" | "error";
export type Condition = "crucible" | "baseline";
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

export type ItemRole = "prediction" | "variant" | "diagnostic" | "sealed_test" | "sealed_check";

export interface ItemView {
  item_id: number;
  node_id: number | null;
  role: ItemRole;
  kind: "numeric" | "choice";
  title: string | null;
  setup_md: string;
  question_md: string;
  answer: AnswerSpec | null;
  options_md: string[] | null;
}

export interface SimSpec {
  js: string;
  /**
   * "trial": js defines trial(params, rng), one random trial; the harness averages many.
   * "model": js defines model(params), a deterministic model returning one number; the harness
   *          sweeps `sweep_param` across its slider range to draw a response curve.
   * Scenarios stored before this field existed omit it: a missing kind means "trial".
   */
  kind?: "trial" | "model";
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

// ---- books and builds ----

export interface ChapterSummary {
  id: number;
  number: number | null;
  title: string;
  page_start: number;
  page_end: number;
  condition: Condition | null;
  stage0: { status: BuildStatus; n_concepts: number; n_items: number; n_rejected: number };
  graph: { status: BuildStatus; n_nodes: number };
  study: { total_seconds: number; completed_at: string | null; running_since: string | null };
}

export interface Book {
  id: number;
  title: string;
  author: string | null;
  format: "pdf" | "epub";
  n_pages: number;
  created_at: string;
  chapters: ChapterSummary[];
  graph: { status: BuildStatus; n_nodes: number; n_edges: number };
  diagnostic_bank: { status: BuildStatus; n_items: number; n_nodes_covered: number };
}

export type JobKind = "chapter" | "graph" | "diagnostic_bank" | "structure";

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
  kind: "chapter" | "diagnostic_check";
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
}

export interface Instruction {
  explanation_md: string;
  worked_example_md: string | null;
  misconception_md: string | null;
  citations: Citation[];
}

export interface AnswerResult {
  attempt_id: number;
  correct: boolean;
  value: number | null;
  exact: number | null;
  correct_index: number | null;
  solution_md: string;
  citations: Citation[];
}

export interface AnswerBody {
  session_id: number;
  text?: string;
  choice_index?: number;
  confidence: Confidence;
  latency_ms: number;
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
  want_to_return_avg: number | null;
}

export interface ExperimentReport {
  units: ExperimentUnit[];
  summary: {
    crucible_efficiency: number | null;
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
  kind: "numeric" | "choice";
  concept: string | null;
  chapter_title: string;
  title: string | null;
  setup_md: string;
  question_md: string;
  answer: AnswerSpec | null;
  options_md: string[] | null;
  exact: number | null;
  correct_index: number | null;
  params: Param[];
  exact_py: string | null;
  sim_js: string | null;
  /** How to run `sim_js`. Absent on older servers; see simSpec() in pages/Audit.tsx. */
  sim?: Partial<Omit<SimSpec, "js">>;
  explanation_md: string | null;
  worked_example_md: string | null;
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
  citations: Citation[];
  edges_in: GraphEdge[];
  edges_out: GraphEdge[];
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
  status: "running" | "finished";
  n_answered: number;
  elapsed_seconds: number;
  time_budget_seconds: number;
  max_items: number;
  counts: Record<MasteryState, number>;
  expected_remaining: number;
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
  dont_know?: boolean;
  confidence: Confidence;
  latency_ms: number;
}

// ---- the client surface, implemented by both the real client and the mock ----

export interface Api {
  health(): Promise<Health>;
  usage(): Promise<Usage>;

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
  startSession(body: { kind: "study"; chapter_id: number; node_ids?: number[] }): Promise<{
    session_id: number;
    queue: number[];
  }>;
  scenario(nodeId: number): Promise<ScenarioView>;
  predict(
    itemId: number,
    body: { session_id: number; text: string; confidence: Confidence; params: Record<string, number>; latency_ms: number },
  ): Promise<PredictResult>;
  exact(itemId: number, body: { session_id: number; params: Record<string, number> }): Promise<{ exact: number }>;
  explain(attemptId: number, body: { text: string; seconds: number }): Promise<{ ok: true }>;
  instruction(itemId: number, sessionId: number): Promise<Instruction>;
  bridge(itemId: number, body: { attempt_id: number }): Promise<{ bridge_md: string }>;
  variants(nodeId: number): Promise<ItemView[]>;
  answer(itemId: number, body: AnswerBody): Promise<AnswerResult>;
  completeConcept(nodeId: number, body: { session_id: number; seconds: number }): Promise<{ ok: true }>;
  endSession(
    id: number,
    body: { active_seconds: number; want_to_return?: 1 | 2 | 3 | 4 | 5; note?: string },
  ): Promise<{ ok: true }>;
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
  patchNode(id: number, body: { name?: string; description?: string; kind?: NodeKind }): Promise<GraphNode>;
  deleteNode(id: number): Promise<{ ok: true }>;
  mergeNode(id: number, intoId: number): Promise<GraphNode>;
  addEdge(bookId: number, body: { src: number; dst: number; type: EdgeType }): Promise<GraphEdge>;
  patchEdge(id: number, body: { type?: EdgeType; reverse?: boolean }): Promise<GraphEdge>;
  deleteEdge(id: number): Promise<{ ok: true }>;
  reviewNext(bookId: number): Promise<ReviewNext>;
  reviewEdge(edgeId: number, body: { verdict: ReviewVerdict; note?: string }): Promise<ReviewStats>;
  reviewStats(bookId: number): Promise<ReviewStats>;

  startDiagnostic(bookId: number, body: { time_budget_min?: number; max_items?: number }): Promise<DiagnosticProgress>;
  latestDiagnostic(bookId: number): Promise<DiagnosticProgress | null>;
  diagnosticNext(runId: number): Promise<DiagnosticNext>;
  diagnosticAnswer(runId: number, body: DiagnosticAnswerBody): Promise<{ progress: DiagnosticProgress }>;
  diagnosticFinish(runId: number): Promise<{ progress: DiagnosticProgress; check_test_id: number | null }>;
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
