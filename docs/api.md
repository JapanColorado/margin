# Crucible HTTP API

Base path `/api`. JSON in, JSON out. Errors are `{"detail": "<message>"}` with a 4xx/5xx status.
Ids are integers. Timestamps are ISO-8601 UTC strings. `*_md` fields are Markdown with LaTeX
(`$inline$`, `$$display$$`).

The server enforces the design's hard rules; the client does not need to:

- **No answer before an attempt.** Exact values, explanations and solutions are only returned
  after a prediction / answer for that item exists in the session (otherwise `403`).
- **Sealed items never leak.** Items with `sealed = 1` are only served by the sealed-test and
  diagnostic-check endpoints, and never with solutions.

## Types

```ts
type Confidence = 1 | 2 | 3;                 // low / medium / high — a single tap
type Verdict = "hit" | "near" | "miss";
type JobStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
type BuildStatus = "none" | "building" | "ready" | "error";
type Condition = "crucible" | "baseline";    // how a chapter is studied in the self-experiment
type EdgeType = "prerequisite" | "part_of" | "contrasts_with" | "confused_with";
type NodeKind = "concept" | "procedure" | "representation" | "condition";
type MasteryState = "unknown" | "cleared" | "borderline" | "not_mastered";

interface Citation { chunk_id: number; page: number | null; quote: string; section: string | null; }

interface AnswerSpec {                        // how to collect + display a numeric answer
  kind: "probability" | "number";             // probability => must lie in [0, 1]
  unit: string | null;                        // e.g. "dollars"; null for none
  hint: string | null;                        // e.g. "Fractions like 3/10 are fine."
}

interface Param {                             // one slider of a simulation
  name: string; label: string;
  min: number; max: number; step: number; default: number;
  integer: boolean;
}

interface ItemView {                          // an item WITHOUT its answer
  item_id: number;
  node_id: number | null;
  role: "prediction" | "variant" | "diagnostic" | "sealed_test" | "sealed_check";
  kind: "numeric" | "choice";
  title: string | null;
  setup_md: string;
  question_md: string;
  answer: AnswerSpec | null;                  // numeric items
  options_md: string[] | null;                // choice items
}

interface ScenarioView extends ItemView {     // a Predict-then-Run prediction item
  // setup_md / question_md may contain {{name}} placeholders (name = a Param.name): the client
  // substitutes the CURRENT value of that parameter (defaults first, live values once the
  // sliders unlock). Integers print plainly, other values with at most 4 decimals.
  params: Param[];
  sim: {
    js: string;
    // "trial": js defines trial(params, rng), one random trial; the harness averages many.
    // "model": js defines model(params), a deterministic model returning one number; the
    //          harness sweeps `sweep_param` across its slider range to draw a response curve.
    kind: "trial" | "model";
    estimand: "mean" | "variance";                       // trial only
    outcome: "bernoulli" | "numeric" | "deterministic"; // "deterministic" iff kind is "model"
    sweep_param: string | null;                          // model only: the Param.name to sweep
  };
  tolerance: { abs: number; rel: number };
}
```

## System

| Method | Path | Returns |
|---|---|---|
| GET | `/api/health` | `{ok, version, auth_mode: "subscription"\|"api_key", data_dir, checks: {name, ok, detail}[]}` |
| GET | `/api/usage` | `{total_cost_usd, calls, by_role: {role, model, calls, cost_usd, input_tokens, output_tokens, cache_read_tokens}[], by_job: {job_id, kind, cost_usd, calls}[]}` — cost is list-price equivalent |

## Books and builds

```ts
interface ChapterSummary {
  id: number; number: number | null; title: string;
  page_start: number; page_end: number;       // 1-based, inclusive
  condition: Condition | null;
  stage0: { status: BuildStatus; n_concepts: number; n_items: number; n_rejected: number; };
  graph: { status: BuildStatus; n_nodes: number; };
  study: { total_seconds: number; completed_at: string | null; running_since: string | null; };
}
interface Book {
  id: number; title: string; author: string | null; format: "pdf" | "epub";
  n_pages: number; created_at: string;
  chapters: ChapterSummary[];
  graph: { status: BuildStatus; n_nodes: number; n_edges: number; };
  diagnostic_bank: { status: BuildStatus; n_items: number; n_nodes_covered: number; };
}
interface Job {
  id: number; kind: "chapter" | "graph" | "diagnostic_bank" | "structure";
  book_id: number; chapter_ids: number[];
  status: JobStatus;
  progress: { stage: string; done: number; total: number; detail: string | null };
  cost_usd: number; error: string | null; resume_at: string | null;
  created_at: string; updated_at: string;
  log_tail: string[];                          // last ~30 log lines
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/books` | | `Book[]` |
| POST | `/api/books` | multipart `file` (PDF or EPUB) | `{book: Book, job_id: number \| null}` — `job_id` set when chapter detection needs a model call |
| GET | `/api/books/{id}` | | `Book` |
| DELETE | `/api/books/{id}` | | `{ok: true}` |
| POST | `/api/books/{id}/build` | `{kind: "chapter"\|"graph"\|"diagnostic_bank", chapter_ids?: number[], baseline?: boolean}` | `{job_id}` — `kind: "chapter"` builds Stage 0 for each chapter id; `baseline: true` builds only the sealed test and marks the chapter `baseline`; `graph` without `chapter_ids` covers the whole book |
| PATCH | `/api/chapters/{id}` | `{title?, page_start?, page_end?, number?}` | `ChapterSummary` — fix a wrongly detected boundary |
| GET | `/api/jobs` | | `Job[]` newest first |
| GET | `/api/jobs/{id}` | | `Job` |
| POST | `/api/jobs/{id}/cancel` | | `Job` |
| POST | `/api/jobs/{id}/resume` | | `Job` — for paused, failed or cancelled jobs; finished work is kept |
| GET | `/api/books/{id}/pages/{n}/image` | | `image/png` render of PDF page `n` (404 for EPUB) |
| GET | `/api/chunks/{id}` | | `{id, text_md, page_start, page_end, section}` |

## Stage 0 — study (Predict → Collide → Explain → practise)

```ts
interface ConceptSummary {
  node_id: number; name: string; description: string; kind: NodeKind; order: number;
  ready: boolean;                              // has a verified prediction scenario
  n_variants: number;
  studied_at: string | null; study_seconds: number;
}
interface ChapterDetail extends ChapterSummary {
  book_id: number; book_title: string;
  concepts: ConceptSummary[];
  sealed_tests: SealedTestSummary[];
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/chapters/{id}` | | `ChapterDetail` |
| POST | `/api/sessions` | `{kind: "study", chapter_id, node_ids?: number[]}` | `{session_id, queue: number[]}` — `queue` is node ids in study order (unstudied, ready concepts) |
| GET | `/api/concepts/{node_id}/scenario` | | `ScenarioView` (404 if none verified) |
| POST | `/api/items/{item_id}/predict` | `{session_id, text: string, confidence: Confidence, params: Record<string, number>, latency_ms}` | `PredictResult` |
| POST | `/api/items/{item_id}/exact` | `{session_id, params}` | `{exact: number}` — slider exploration; 403 until a prediction exists in the session |
| POST | `/api/attempts/{attempt_id}/explain` | `{text: string, seconds: number}` | `{ok: true}` — the learner's own model of why reality differed |
| GET | `/api/items/{item_id}/instruction?session_id=` | | `Instruction` — 403 until a prediction exists |
| POST | `/api/items/{item_id}/bridge` | `{attempt_id}` | `{bridge_md: string}` — live model call tying the instruction to this learner's attempt; 503 if the model is unavailable (UI should simply omit it) |
| GET | `/api/concepts/{node_id}/variants` | | `ItemView[]` (practice problems, no answers) |
| POST | `/api/items/{item_id}/answer` | `{session_id, text?: string, choice_index?: number, confidence: Confidence, latency_ms}` | `AnswerResult` |
| POST | `/api/concepts/{node_id}/complete` | `{session_id, seconds: number}` | `{ok: true}` |
| POST | `/api/sessions/{id}/end` | `{active_seconds: number, want_to_return?: 1\|2\|3\|4\|5, note?: string}` | `{ok: true}` |
| POST | `/api/items/{item_id}/report` | `{reason: string, note?: string}` | `{ok: true}` — "report error": retires the item |

```ts
interface PredictResult {
  attempt_id: number;
  value: number;                               // the parsed prediction
  exact: number;
  verdict: Verdict; abs_error: number;
  confident_miss: boolean;                     // miss with confidence 3 (hypercorrection case)
}
interface Instruction {
  explanation_md: string;                      // compact, textbook-grounded, <= ~300 words
  worked_example_md: string | null;
  misconception_md: string | null;             // set when the prediction matched a known wrong answer
  citations: Citation[];
}
interface AnswerResult {
  attempt_id: number; correct: boolean;
  value: number | null;                        // parsed numeric answer
  exact: number | null; correct_index: number | null;
  solution_md: string; citations: Citation[];
}
```

Choice options are served in a fixed shuffled order per item (authors put the right answer in
predictable positions); `choice_index` and `correct_index` always refer to the order served.

`text` answers are parsed server-side: decimals, fractions (`3/10`), percentages (`30%`) and simple
arithmetic (`1 - (5/6)^4`). Unparseable input returns `422` with a readable `detail`.

### Baseline chapters (textbook-only arm of the self-experiment)

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/chapters/{id}/timer` | `{action: "start"\|"stop"}` | `{total_seconds, running_since}` |
| POST | `/api/chapters/{id}/study-complete` | | `ChapterSummary` — stamps `completed_at` and schedules the sealed tests (works for both conditions) |

## Sealed tests

```ts
interface SealedTestSummary {
  id: number; kind: "chapter" | "diagnostic_check";
  book_id: number; book_title: string;
  chapter_id: number | null; chapter_title: string | null; condition: Condition | null;
  label: string;                               // "+7d", "diagnostic check"
  n_items: number;
  available_at: string | null;                 // null until study is marked complete
  status: "locked" | "available" | "taken";
  score: number | null; n_correct: number | null; taken_at: string | null;
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/sealed-tests` | | `SealedTestSummary[]` |
| POST | `/api/sealed-tests/{id}/start` | `{force?: boolean}` | `{session_id, items: ItemView[]}` — 403 if locked and not forced |
| POST | `/api/sealed-tests/{id}/submit` | `{session_id, seconds, answers: {item_id, text?: string, choice_index?: number, confidence: Confidence, latency_ms}[]}` | `{score, n_correct, n_items, per_item: {item_id, correct: boolean}[]}` — no solutions; a missing or unreadable answer is graded wrong rather than rejected; a test can be taken once (409 afterwards) |
| GET | `/api/experiments` | | `ExperimentReport` |

```ts
interface ExperimentUnit {
  chapter_id: number; title: string; book_title: string; condition: Condition;
  study_seconds: number; n_concepts: number; minutes_per_concept: number | null;
  tests: { label: string; score: number | null; taken_at: string | null }[];
  efficiency: number | null;                   // latest sealed score (0-1) per study hour
  want_to_return_avg: number | null;
}
interface ExperimentReport {
  units: ExperimentUnit[];
  summary: { crucible_efficiency: number | null; baseline_efficiency: number | null; speedup: number | null; note: string };
}
```

## Audit (Stage 0 measure: error rate of generated items)

```ts
interface AuditItem {
  item_id: number; book_id: number; role: string; kind: "numeric" | "choice"; concept: string | null; chapter_title: string;
  title: string | null; setup_md: string; question_md: string;
  answer: AnswerSpec | null; options_md: string[] | null;
  exact: number | null; correct_index: number | null;
  params: Param[]; exact_py: string | null; sim_js: string | null;
  sim: { kind: "trial" | "model"; estimand: "mean" | "variance"; outcome: "bernoulli" | "numeric" | "deterministic"; sweep_param: string | null };
  explanation_md: string | null; worked_example_md: string | null; solution_md: string | null;
  citations: Citation[];
  verification: { checks: {name: string; ok: boolean; detail: string}[] };
}
interface AuditStats {
  target: number; audited: number; correct: number; wrong: number; unclear: number;
  error_rate: number | null; ci_low: number | null; ci_high: number | null;   // Wilson 95%
  by_category: Record<string, number>;
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/audit/next?book_id=` | | `{item: AuditItem \| null, stats: AuditStats}` — next unaudited item from a fixed random sample of unsealed items |
| POST | `/api/audit/{item_id}` | `{verdict: "correct"\|"wrong"\|"unclear", category?: "wrong_answer"\|"ambiguous"\|"bad_sim"\|"bad_explanation"\|"off_topic"\|"other", note?: string}` | `AuditStats` — a `wrong` verdict also retires the item |
| GET | `/api/audit/stats?book_id=` | | `AuditStats` |

## Stage 1 — knowledge graph

```ts
interface GraphNode {
  id: number; chapter_id: number; chapter_number: number | null;
  name: string; kind: NodeKind; description: string;
  p_mastery: number | null; state: MasteryState;
  n_items: number;
}
interface GraphEdge { id: number; src: number; dst: number; type: EdgeType; confidence: number; origin: "model" | "user"; rationale: string | null; }
// A prerequisite edge src -> dst means: src must be understood before dst.
interface Graph { nodes: GraphNode[]; edges: GraphEdge[]; stats: { n_nodes: number; n_edges: number; by_type: Record<EdgeType, number> }; }
interface NodeDetail { node: GraphNode; citations: Citation[]; edges_in: GraphEdge[]; edges_out: GraphEdge[]; }
interface ReviewStats { target: number; reviewed: number; correct: number; precision: number | null; ci_low: number | null; ci_high: number | null; by_verdict: Record<string, number>; }
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/books/{id}/graph` | | `Graph` |
| GET | `/api/nodes/{id}` | | `NodeDetail` |
| PATCH | `/api/nodes/{id}` | `{name?, description?, kind?}` | `GraphNode` |
| DELETE | `/api/nodes/{id}` | | `{ok: true}` |
| POST | `/api/nodes/{id}/merge` | `{into_id}` | `GraphNode` (the surviving node) |
| POST | `/api/books/{id}/edges` | `{src, dst, type}` | `GraphEdge` — 409 if a prerequisite edge would create a cycle |
| PATCH | `/api/edges/{id}` | `{type?: EdgeType, reverse?: boolean}` | `GraphEdge` |
| DELETE | `/api/edges/{id}` | | `{ok: true}` |
| GET | `/api/books/{id}/graph/review/next` | | `{edge: GraphEdge \| null, src: NodeDetail \| null, dst: NodeDetail \| null, stats: ReviewStats}` |
| POST | `/api/edges/{id}/review` | `{verdict: "correct"\|"wrong"\|"wrong_direction"\|"wrong_type", note?: string}` | `ReviewStats` — `wrong` deletes the edge, `wrong_direction` reverses it |
| GET | `/api/books/{id}/graph/review/stats` | | `ReviewStats` |

Every graph edit is logged (`graph_edits`) and fed back into later extraction prompts.
Jobs on one book run one at a time, in the order they were started (`queued` until their turn).

## Stage 1 — adaptive diagnostic

```ts
interface DiagnosticProgress {
  run_id: number; status: "running" | "finished";
  n_answered: number; elapsed_seconds: number; time_budget_seconds: number; max_items: number;
  counts: Record<MasteryState, number>;        // current classification of all nodes
  expected_remaining: number;                  // rough estimate of questions left
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/books/{id}/diagnostic` | `{time_budget_min?: number, max_items?: number}` | `DiagnosticProgress` |
| GET | `/api/books/{id}/diagnostic/latest` | | `DiagnosticProgress \| null` |
| GET | `/api/diagnostic/{run_id}/next` | | `{done: boolean, item: ItemView \| null, progress: DiagnosticProgress}` |
| POST | `/api/diagnostic/{run_id}/answer` | `{item_id, text?: string, choice_index?: number, dont_know?: boolean, confidence: Confidence, latency_ms}` | `{progress: DiagnosticProgress}` — deliberately no right/wrong feedback |
| POST | `/api/diagnostic/{run_id}/finish` | | `{progress: DiagnosticProgress, check_test_id: number \| null}` — writes mastery estimates to the graph; `check_test_id` is a sealed "diagnostic check" quiz over a sample of cleared nodes |
