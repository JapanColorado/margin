# Margin HTTP API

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
type Condition = "margin" | "baseline";    // how a chapter is studied in the self-experiment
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
  role: "prediction" | "variant" | "reader" | "diagnostic" | "sealed_test" | "sealed_check"
      | "recall" | "micro" | "oral" | "mission" | "apprentice";       // Stage 2+
  kind: "numeric" | "choice" | "free" | "graph";   // "free": free text, graded by a model against a rubric;
                                              // "graph": answered on the figure (see "Figures and graph questions")
  title: string | null;
  setup_md: string;                           // may be "" (recall prompts, one-tap questions)
  question_md: string;
  answer: AnswerSpec | null;                  // numeric items
  options_md: string[] | null;                // choice items
  free: { seconds: number | null;             // free items: suggested speaking time (oral: 90)
          spoken: boolean } | null;           //             true for role "oral"
  figure: Figure | null;                      // a drawing shown with the question (any kind); always set for "graph"
  graph: GraphSpec | null;                    // graph items: how the learner answers on the figure
  // What the in-app calculator may do while this item is answered. "arithmetic": numbers,
  // functions and variables, but no derivatives, integrals or equation solving (the item tests
  // one of those). "none": no calculator. The author writes it with each problem; items stored
  // before the field existed, and material without it, are "full". Sealed items follow the
  // same rule. The calculator runs entirely in the page and never sees an answer.
  calculator: "none" | "arithmetic" | "full";
  // Only from GET /api/items/{id}, /micro and /presleep: the item's concept was placed by the
  // placement quiz and never taught, so the learner may mark it as not known
  // (POST /api/concepts/{node_id}/mark-unknown). Absent elsewhere and in offline bundles.
  can_mark_unknown?: boolean;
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
    // "scene": js defines scene(params), which returns a drawing (see "Scenes" below); the page
    //          draws it and redraws it as the sliders move. outcome is "deterministic".
    kind: "trial" | "model" | "scene";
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
| GET | `/api/memory-model` | `MemoryModel` (below): which FSRS parameters are in use and how much history there is to fit them from |
| POST | `/api/memory-model/fit` | `MemoryModel & {replayed}`: fits FSRS to the learner's reviews (PyTorch, seconds to minutes, off the event loop), stores the parameters, replays every node's history through them. 409 below `min_reviews` (the detail says how many there are and how many are needed) or while a fit runs; 503 without PyTorch; 500 if the optimiser fails (nothing is changed) |
| POST | `/api/memory-model/reset` | `MemoryModel & {replayed}`: back to py-fsrs's default parameters, history replayed through them. 409 while a fit runs |

```ts
interface MemoryModel {
  reviews: number;                // reviews the optimiser would learn from now: a day or more after the previous
                                  // review of the same node, first 64 per node (as py-fsrs counts them)
  min_reviews: number;            // 512, the optimiser's mini-batch; below it py-fsrs returns the defaults unfitted
  nodes: number;                  // nodes those reviews are on
  fitted: boolean;                // fitted parameters are in use (else the defaults)
  fitted_at: string | null;
  fitted_reviews: number | null;  // `reviews` when the fit in use was made
  parameters: number[];           // the 21 FSRS-6 weights in use
  optimizer_available: boolean;   // PyTorch (and pandas, tqdm) installed on the server
  running: boolean;               // a fit or reset is in progress
}
```

The fit learns from exactly the events that move the memory model (`learner.model.replay_rating`):
graded answers from practice, review, recall, presleep, micro, mission and oral on surfaces not
seen before, each node being one card. Sealed tests, implicit credit to prerequisites and
predictions are left out, as are nodes whose memory began with the diagnostic clearing them.
`margin fit` (`--reset`, `--status`) does the same from the command line.

### Configuration (config.toml, from the Settings page)

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/config` | | `ConfigView` |
| PUT | `/api/config` | `ConfigBody` | `ConfigView` — 422 (nothing written) for an unknown key, a value of the wrong type or out of range, calibration levels not rising, the blind solver set to the author's (smith's) model, a key set by an environment variable, or `auth.mode = "api_key"` with no API key from either source |

```ts
interface ConfigField {
  value: number | string | boolean | number[];  // in effect (file, or environment)
  default: number | string | boolean | number[]; // built-in; a line removed from config.toml falls back to it
  locked: string | null;    // the MARGIN_* variable overriding it (it wins over the file), else null
  kind: "int" | "float" | "bool" | "enum" | "floats" | "ints";
  min: number | null; max: number | null; choices: string[] | null;
}
interface RoleConfig { role: string; model: string; effort: string; default_model: string; default_effort: string;
                       model_locked: string | null; effort_locked: string | null }
interface ConfigView {
  path: string;                                  // config.toml on the server machine
  fields: Record<string, ConfigField>;           // keyed "section.name" (below); never server.token
  roles: RoleConfig[];                           // models.<role> / effort.<role>
  models: string[]; efforts: string[];           // what to offer
  api_key: { source: "env" | "stored" | null; hint: string | null }; // hint: "…" + last 4 characters
  token: { set: boolean; locked: string | null };
}
interface ConfigBody {
  values?: Record<string, number | string | boolean | number[] | null>; // null removes the line (default again)
  api_key?: string;                              // a key to save (mode 0600, $MARGIN_HOME/api_key); "" forgets it
}
```

Editable keys: `auth.mode`, `server.token` (write-only), `limits.max_job_usd`, `limits.concurrency`,
`limits.transcribe`, `prepare.auto`, `prepare.max_usd_per_day`, `prepare.lookahead_days`,
`review.target_retention`, `review.warm_recall`, `review.stock`, `calibration.levels`,
`session.minutes`, `diagnostic.time_budget_min`, `diagnostic.max_items`, `apprentice.clean_share`,
`apprentice.max_turns`, `stage0.target_concepts`, `stage0.variants_per_concept`,
`stage0.sealed_fraction`, `stage0.sealed_delays_days`, `verify.adjudicate`, and `models.<role>` /
`effort.<role>` for each role. Bounds are in `config.FIELDS`. The file is edited in place with
tomlkit: untouched lines and every comment stay as written, and a changed line keeps its own
comment. The whole result is validated (`load_settings` on the new text) before it replaces the
file. The settings are then reloaded and the live model client takes them up (`llm.reload_settings`):
models, effort, limits and the auth mode apply to the next call, including calls of a job already
running. In api_key mode the key is ANTHROPIC_API_KEY from the environment if it was set (even
after subscription mode removed it from the process, it is remembered), else the saved key; it
reaches the SDK through `ClaudeAgentOptions.env`, never by putting a saved key into the server's
own environment. A changed `server.token` comes back with a new cookie, so the browser that
changed it stays signed in (a removed token deletes the cookie).

## Books and builds

```ts
interface ChapterSummary {
  id: number; number: number | null; title: string;
  matter: boolean;                             // cover, contents, index ...: not a unit of study
  page_start: number; page_end: number;       // 1-based, inclusive
  condition: Condition | null;
  stage0: { status: BuildStatus | "queued"; n_concepts: number; n_items: number; n_rejected: number; };
                                               // "queued": in a chapter job that has not reached it yet
  graph: { status: BuildStatus; n_nodes: number; };
  study: { total_seconds: number; completed_at: string | null; running_since: string | null; };
  placement: ChapterPlacement;
}
interface ChapterPlacement {                   // is this chapter in the placement quiz?
  status: "excluded" | "none" | "ready" | "taken";
      // excluded: never (see excluded_reason); none: no placement questions yet;
      // ready: has questions no finished quiz has used; taken: placed by a finished quiz
  excluded_reason: "experiment" | "textbook_only" | "matter" | null;
      // a unit of a self-experiment (draft or registered), built as textbook only, or front/back matter
  n_nodes_covered: number;                     // its concepts with a verified placement question
  topup: boolean;                              // offer a short quiz over this chapter (see topup_chapter_ids)
}
interface Book {
  id: number; title: string; author: string | null; format: "pdf" | "epub";
  n_pages: number; created_at: string;
  chapters: ChapterSummary[];
  graph: { status: BuildStatus; n_nodes: number; n_edges: number; };
      // status "ready" only after the whole-book map; chapters prepared one by one leave it
      // "none" with n_nodes > 0 (partly mapped)
  diagnostic_bank: {
    status: BuildStatus;
      // building: placement questions are being written (a diagnostic_bank job, or a chapter
      // job for a chapter the quiz may cover); error: the last diagnostic_bank job failed;
      // ready: questions exist; none: no questions yet
    n_items: number; n_nodes_covered: number;  // within the chapters the quiz may cover
    n_nodes_total: number;                     // active concepts in the chapters the quiz may cover
    taken: boolean;                            // a placement quiz has been finished
    topup_chapter_ids: number[];
      // chapters the quiz may cover that have placement questions, were not covered by any
      // finished quiz, have no study evidence yet, and no job is still writing questions for;
      // empty until the quiz has been taken
  };
  n_concepts_studied: number;                  // concepts with study evidence (not placement, profile or unseen tests)
}
interface Job {
  id: number; kind: "chapter" | "graph" | "diagnostic_bank" | "structure" | "prepare" | "profile" | "cumulative_exam" | "capstone";
                                               // "profile" jobs have book_id 0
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
| POST | `/api/books/{id}/reset` | `{chapter_ids?: number[] \| null, dry_run?: boolean}` | `BookResetResult` — forgets the learner's progress on the whole book (`chapter_ids` absent or null) or on those chapters; keeps all material (see below). `dry_run: true` changes nothing and counts what would go. 404 for an unknown book; 422 for an empty list or a chapter not in the book. No confirmation token: the UI asks for typed confirmation |
| POST | `/api/books/{id}/build` | `{kind: "chapter"\|"graph"\|"diagnostic_bank", chapter_ids?: number[], baseline?: boolean}` | `{job_id}` — `kind: "chapter"` builds Stage 0 for each chapter id, then placement questions for those chapters (not with `baseline`, never for a chapter of an experiment); chapters already in a queued, running or paused chapter job are left out, and when none is left the existing job's id is returned instead of a new job; `baseline: true` builds only the sealed test and marks the chapter `baseline`; `graph` without `chapter_ids` covers the whole book; `diagnostic_bank` writes placement questions for every concept lacking one in the chapters the quiz may cover (409 when there is none) |
| PATCH | `/api/chapters/{id}` | `{title?, page_start?, page_end?, number?}` | `ChapterSummary` — fix a wrongly detected boundary |
| GET | `/api/jobs` | | `Job[]` newest first |
| GET | `/api/jobs/{id}` | | `Job` |
| POST | `/api/jobs/{id}/cancel` | | `Job` |
| POST | `/api/jobs/{id}/resume` | | `Job` — for paused, failed or cancelled jobs; finished work is kept |
| GET | `/api/books/{id}/pages/{n}/image` | | `image/png` render of PDF page `n` (404 for EPUB, and for a book whose file is not in the library) |
| GET | `/api/chunks/{id}` | | `{id, text_md, page_start, page_end, section}` |

### Resetting progress

```ts
interface BookResetResult {
  book_id: number;
  chapter_ids: number[] | null;                // as sent (duplicates dropped); null = the whole book
  dry_run: boolean;
  removed: {                                   // counts; with dry_run, what a reset would remove
    concepts: number;                          // learner states forgotten: concepts back to "not seen yet"
    answers: number;                           // answers removed (practice, reviews, reader stops, predictions,
                                               // placement and unseen-test answers, missions, self-explanations)
    sessions: number;                          // sessions removed (daily, outside a session, placement, unseen test)
    unseen_tests: number;                      // taken unseen tests whose results were cleared
    placement: number;                         // placement-quiz answers removed
    readings: number;                          // reader units marked unread again
    head_starts: number;                       // profile head starts (node priors) removed
    events: number;                            // learner-model evidence records removed
    grade_checks: number;                      // the learner's checks on model grades, removed with their answers
    placement_checks: number;                  // placement-check tests removed with the quiz that made them
    apprentice_turns: number;                  // turns of Flawed Apprentice exchanges removed
    apprentice_episodes: number;               // episodes marked unused again
    missions: number;                          // transfer missions marked unused again
    ab_exposures: number;                      // in-app A/B exposures cleared (the arm stays assigned)
    capstone_submissions: number;
    sessions_ended: number;                    // daily sessions in progress set aside (abandoned) rather than
                                               // removed, because they hold another chapter's answers
  };
}
```

**Cleared**, for the concepts of the chosen chapters (or the whole book): the learner state and
every learner event of those concepts; `nodes.p_mastery`, `mastery_source`, `studied_at` and
`study_seconds`; each chapter's study time, timer and `completed_at`; the reader units' `read_at`
and `read_seconds`; head starts; A/B exposures; the used marks on apprentice episodes and
missions; capstone submissions. Answers go when they were on one of those concepts' items or
were evidence about one of them, so their problems count as never seen (a review is a fresh
surface again). **Kept**: the concept map, items, scenarios, reader layouts and stops, sealed
test forms, apprentice episodes, missions, capstones, the plan, the experiment and its units, the
A/B arm assignments, and the learner's checks on the material (audits, reports, edge reviews).
The fitted FSRS parameters and other settings, which are not per book, are kept too. Resetting
a unit of the self-experiment keeps its pairing and condition but clears its study time and
unseen-test results, so its efficiency is measured afresh (on questions already seen).

Nothing about another chapter's concepts changes, so replaying them gives the same state. A
session is removed once nothing of another chapter is left in it; a finished daily session
that also covered another chapter is kept, with its summary as it was. A daily session in
progress is dropped so the next one is composed afresh, or set aside (`abandoned`) when it holds
another chapter's answers. A chapter's unseen tests lose their results and are locked again;
they unlock when the chapter is next marked as studied (`study-complete`), with the same
questions, which the learner has seen. A test across chapters (the cumulative exam, a placement
check) is cleared only when every question in it is on the reset chapters; otherwise it keeps its
record. A placement quiz loses its answers on the reset concepts and stops counting those
chapters as placed (they can be placed again by a top-up); a quiz with nothing else left is
removed with its placement check, and one in progress that covers a reset chapter is removed
outright. A whole-book reset removes every session, quiz and placement check of the book.

## Starter textbooks and the setup guide

A starter is an openly licensed textbook whose build ships with the repository (`starters/`):
transcribed pages, the knowledge graph, verified items, sealed chapter tests. Importing one
makes no model call.

```ts
interface StarterLicense { name: string; url: string | null; note: string | null }
interface StarterBuilt {
  n_chapters: number;
  n_chapters_mapped: number;                   // chapters whose concepts are in the graph
  n_concepts: number;
  n_items: number;                             // verified questions in the bundle
  ready_chapters: { number: number | null; title: string }[];   // study material ready
  has_diagnostic: boolean;
}
interface Starter {
  slug: string; title: string; author: string; subject: string; blurb: string;
  license: StarterLicense;
  attribution: string;                         // the credit line the licence asks for; clients show it
  homepage: string | null;
  n_pages: number;
  download_mb: number;                         // the book's file, fetched from its publisher on import
  built: StarterBuilt;
  book_id: number | null;                      // set when it is in the library
  file_missing: boolean;                       // in the library, but its file could not be fetched
}
interface Onboarding {
  show: boolean;                               // send a first-time visitor to the setup guide
  started_at: string | null; completed_at: string | null;
  step: "setup" | "book" | "you" | "plan" | "start" | null;   // where the guide was left
  book_id: number | null;                      // the book chosen in the guide
  n_books: number;
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/starters` | | `Starter[]` |
| POST | `/api/starters/{slug}/import` | | `{book: Book, file: "downloaded"\|"present"\|"missing", note: string \| null}` — synchronous; fetching the file can take a minute. Repeatable: a starter already in the library is returned as it is, and a missing file is fetched again. A failed download does not fail the import: `file` is `"missing"`, `note` says why, page images answer 404, and everything already built works. A file whose checksum differs from the catalogue's is linked only when its pages match the bundle's (a re-issue; `note` says so). 404 for an unknown slug |
| GET | `/api/onboarding` | | `Onboarding` — `show` is true while the guide is not completed and either the library is empty or the guide was begun. A library that has books and never saw the guide gets `show: false` |
| PUT | `/api/onboarding` | `{step?, book_id?, completed?: boolean, restart?: boolean}` | `Onboarding` — `completed: true` ends the guide (also "skip"); `restart: true` opens it again at `setup`. 400 for an unknown step, 404 for an unknown book |

## Stage 0 — a chapter: its concepts, simulations and practice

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
| GET | `/api/concepts/{node_id}/scenario` | | `ScenarioView` (404 if none verified): the concept's simulation, offered by the Reader after the passage that introduces it |
| POST | `/api/items/{item_id}/predict` | `{session_id?, text: string, confidence: Confidence, params: Record<string, number>, latency_ms}` | `PredictResult` (`session_id` is omitted outside a sitting) |
| POST | `/api/items/{item_id}/exact` | `{session_id?, params}` | `{exact: number}` — slider exploration; 403 until a prediction exists (in the session, when one is given) |
| GET | `/api/concepts/{node_id}/variants` | | `(ItemView & {seen: boolean})[]`: the concept's practice problems for practising it on demand, never-attempted ones first; answer them with `POST /items/{id}/answer` and no `session_id` |
| GET | `/api/items/{item_id}` | | `ItemView` — any unsealed item with role `variant`, `recall`, `micro` or `oral` |
| POST | `/api/items/{item_id}/answer` | `{session_id?: number, text?: string, choice_index?: number, graph?: GraphAnswer, unknown?: boolean, confidence: Confidence, latency_ms, context?: "practice"\|"review"\|"prove"\|"micro"\|"presleep", spoken?: boolean}` | `AnswerResult` — roles `variant`, `recall`, `micro`, `oral`. `context` defaults to `practice` (a concept's first problems); use `review` / `prove` for warm-recall and interleaved retrievals. `session_id` may be omitted for the micro and pre-sleep queues (the server logs them under the day's ambient session). For `free` items `text` is the answer (or speech transcript) and the call waits for the grader (a few seconds). A `micro` answer states no confidence: whatever is sent is ignored, and it stays out of the calibration ledger. `prove` behaves as `review` |
| POST | `/api/attempts/{attempt_id}/spot-check` | `{agree: boolean, score?: number, note?: string}` | `{ok: true, score, learner: (LearnerView & {node_id: number}) \| null}` — the learner's check on a model-graded answer. `score` (0..1) is required when disagreeing or when the answer was `pending`; a changed outcome is replayed through the learner model and `learner` is the node's state afterwards (null when nothing changed, and always null for self-explanations and mission boundary answers, which are never evidence for the learner model) |
| POST | `/api/items/{item_id}/report` | `{reason: string, note?: string}` | `{ok: true}` — "report error": retires the item |

```ts
interface PredictResult {
  attempt_id: number;
  value: number;                               // the parsed prediction
  exact: number;
  verdict: Verdict; abs_error: number;
  confident_miss: boolean;                     // miss with confidence 3 (hypercorrection case)
  learner: LearnerDelta | null;                // set for the first prediction on an item only (an ordinary
                                               // answer on the concept, event source `try`: a hit is right)
  misconception_md: string | null;             // one note, only when the prediction is the scenario's tempting wrong answer
  citations: Citation[];                       // the concept's passages in the book: all that follows a prediction
}
interface AnswerResult {
  attempt_id: number;
  correct: boolean | null;                     // null only while a free-text answer is ungraded (pending)
  value: number | null;                        // parsed numeric answer
  exact: number | null; correct_index: number | null;
  graph?: GraphReveal | null;                  // graph items: the right marks, and the figure to show now
  solution_md: string;                         // the bare working (free items: the model answer)
  unknown?: boolean;                           // the learner answered "I have no idea"
  note_md?: string | null;                     // one sentence on THIS wrong answer, only when the author foresaw it
                                               // (numeric, choice); never a guess at what the learner thought
  citations: Citation[];                       // the concept's passages in the book: show the passage with the working
  learner: LearnerDelta | null;                // what this answer did to the learner model (null if pending)
  // free-text items only:
  score?: number | null;                       // 0..1; passes at 0.6
  points?: RubricMark[];
  wrong_claims?: string[];
  feedback_md?: string;
  pending?: boolean;                           // the grader was unreachable: show the model answer and
                                               // let the learner score themselves via spot-check
}
interface RubricMark { point_md: string; met: boolean | null; note: string; }
interface LearnerDelta {                       // returned by every graded interaction
  node_id: number; node_name: string;
  p_before: number; p_mastery: number;         // belief that the learner has the component
  learned: boolean; mastered: boolean; newly_mastered: boolean;
  recall_before: number | null;                // predicted recall just before answering
  due_at: string | null; stability_days: number | null;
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
  id: number; kind: "chapter" | "diagnostic_check" | "cumulative";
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
| POST | `/api/sealed-tests/{id}/submit` | `{session_id, seconds, answers: {item_id, text?: string, choice_index?: number, graph?: GraphAnswer, confidence: Confidence, latency_ms}[]}` | `{score, n_correct, n_items, per_item: {item_id, correct: boolean}[]}` — no solutions; a missing or unreadable answer is graded wrong rather than rejected; a test can be taken once (409 afterwards) |
| GET | `/api/experiments` | | `ExperimentReport` |

```ts
interface ExperimentUnit {
  chapter_id: number; title: string; book_title: string; condition: Condition;
  study_seconds: number; n_concepts: number; minutes_per_concept: number | null;
  tests: { label: string; score: number | null; taken_at: string | null }[];
  efficiency: number | null;                   // latest sealed score (0-1) per study hour
}
interface ExperimentReport {
  units: ExperimentUnit[];
  summary: { margin_efficiency: number | null; baseline_efficiency: number | null; speedup: number | null; note: string };
}
```

## Audit (Stage 0 measure: error rate of generated items)

```ts
interface AuditItem {
  item_id: number; book_id: number; role: string; kind: "numeric" | "choice" | "graph"; concept: string | null; chapter_title: string;
  title: string | null; setup_md: string; question_md: string;
  figure: Figure | null; graph: GraphSpec | null; graph_key: GraphReveal | null;   // graph_key: graph items only
  figure_js: string | null;                    // the author's code for the figure
  answer: AnswerSpec | null; options_md: string[] | null;
  exact: number | null; correct_index: number | null;
  params: Param[]; exact_py: string | null; sim_js: string | null;
  sim: { kind: "trial" | "model" | "scene"; estimand: "mean" | "variance"; outcome: "bernoulli" | "numeric" | "deterministic"; sweep_param: string | null };
  solution_md: string | null;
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
  studied_at: string | null;
  learner: LearnerView | null;                 // null = no evidence at all yet (the node is "fogged")
}
interface LearnerView {
  p_mastery: number;
  learned: boolean;                            // p >= 0.80: enough to build on (p >= 0.90 when the only
                                               // evidence is the placement quiz; 0.5-0.90 then gets a "prove" pair)
  mastered: boolean;                           // p >= 0.95 AND two correct answers on distinct surfaces >= 24 h apart
  spaced_ok: boolean;
  recall: number | null;                       // predicted probability of retrieving it right now
  weather: "fog" | "clear" | "cloudy" | "rain" | "storm";   // recall >= .9 / >= .75 / >= .5 / below; fog = never retrieved
  stability_days: number | null; due_at: string | null;
  reps: number; lapses: number;
  transfer: { n: number; score: number | null; verified: boolean };   // verified: correct on a sealed far-transfer item >= 7 days after study
  overconfidence: number | null;               // stated confidence minus hit rate on this node (> 0: overconfident)
}
interface GraphEdge { id: number; src: number; dst: number; type: EdgeType; confidence: number; origin: "model" | "user"; rationale: string | null; }
// A prerequisite edge src -> dst means: src must be understood before dst.
interface Graph { nodes: GraphNode[]; edges: GraphEdge[]; stats: { n_nodes: number; n_edges: number; by_type: Record<EdgeType, number> }; }
interface NodeDetail { node: GraphNode; citations: Citation[]; edges_in: GraphEdge[]; edges_out: GraphEdge[];
                       unit_id: number | null;       // the reader unit that introduces it (null until the chapter's units exist)
                       can_mark_unknown: boolean;    // see POST /api/concepts/{node_id}/mark-unknown
                       marked_unknown: boolean; }    // marked and not taught since: DELETE takes it back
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
  run_id: number; status: "running" | "finished" | "abandoned";
                                               // abandoned: set aside when another run was started; it placed nothing
  n_answered: number; elapsed_seconds: number; time_budget_seconds: number; max_items: number;
  counts: Record<MasteryState, number>;        // current classification of the run's concepts
  expected_remaining: number;                  // rough estimate of questions left
  chapter_ids: number[] | null;                // a top-up's chapters; null for the whole book
  covered_chapter_ids: number[] | null;        // finished runs: the chapters it placed (those in scope that
                                               // had placement questions); null otherwise and for older runs
  n_not_taught: number | null;                 // finished runs: concepts placed as known (p >= 0.90, not
                                               // studied), which daily sessions will not teach; one placed
                                               // from 0.5 to 0.90 gets a two-question "prove" check first
}
```

A run covers the chapters the quiz may cover (never an experiment's units, a textbook-only
chapter, or front and back matter), or, with `chapter_ids`, a top-up over those chapters only.
The model always spans the whole graph; a top-up also starts from the latest answer per concept
of the book's earlier finished runs, asks only about its own chapters, and on finish writes
estimates (and builds its placement check) only for them, so earlier placement of other chapters
is kept. Starting a run while another is running for the book sets the old one aside
(`abandoned`: no estimates written, its session closed); `next`, `answer` and `finish` on it
return 409.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/books/{id}/diagnostic` | `{time_budget_min?: number, max_items?: number, chapter_ids?: number[]}` | `DiagnosticProgress` — 400 for a chapter not in the book; 409 for a chapter of an experiment, a textbook-only chapter or front/back matter, and when there are no placement questions to ask |
| GET | `/api/books/{id}/diagnostic/latest` | | `DiagnosticProgress \| null` — the newest run that was not set aside |
| GET | `/api/diagnostic/{run_id}/next` | | `{done: boolean, item: ItemView \| null, progress: DiagnosticProgress}` |
| POST | `/api/diagnostic/{run_id}/answer` | `{item_id, text?: string, choice_index?: number, graph?: GraphAnswer, dont_know?: boolean, confidence: Confidence, latency_ms}` | `{progress: DiagnosticProgress}` — deliberately no right/wrong feedback |
| POST | `/api/diagnostic/{run_id}/finish` | | `{progress: DiagnosticProgress, check_test_id: number \| null}` — writes mastery estimates to the graph (the run's concepts only); `check_test_id` is a sealed "diagnostic check" quiz over a sample of cleared nodes. It only measures how accurate the placement was: its result changes nothing about what is taught |

## Stage 2 — plan, daily session, queues

The learner model keeps three things per node, apart: **mastery** (knowledge tracing; never
decays by itself), **memory** (FSRS over the node's whole problem family: every review is a
surface the learner has not seen) and **transfer**. Sealed tests are measurement only: they are
logged and can set `transfer.verified`, but never move mastery or the schedule.

```ts
interface Plan {
  book_id: number;
  goal_chapter_ids: number[]; goal_node_ids: number[];   // both empty = the whole book
  daily_minutes: number; days_per_week: number;
  exam_date: string | null;                    // ISO date
  is_default: boolean;                         // true until the learner saves a plan
  path_node_ids: number[] | null;              // the goal nodes and what they rest on, prerequisites
                                               // first; null when the goal is the whole book
  forecast: PlanForecast;
}
interface PlanForecast {
  n_path: number;                              // goal nodes plus everything they rest on
  n_learned: number; n_mastered: number; n_remaining: number;
  minutes_per_concept: number;                 // the learner's own median
  minutes_left: number; review_minutes_per_session: number;
  sessions_left: number;
  date: string | null;                         // forecast completion date; null when nothing is left
  on_track: boolean | null;                    // against exam_date; null without one
}

type BlockType = "forecast" | "recall" | "read" | "apprentice" | "self_explain"
               | "practice" | "mission" | "oral" | "close";
interface BlockItem {                          // one retrieval inside a recall / practice block
  item_id: number; node_id: number; node_name: string;
  kind: "numeric" | "choice" | "free" | "graph"; role: "variant" | "recall";
  repeat: boolean;                             // true only when no unseen surface was in stock
  reason: "due" | "shaky" | "overconfident" | "prove" | "new" | "contrast" | "not due";
  done: boolean;
  dropped?: boolean;                           // left unanswered: its concept was marked as not known
}
interface Block {
  type: BlockType; title: string;              // generic ("Read", "Flawed Apprentice"): never names the concept
  est_minutes: number; done: boolean;
  items?: BlockItem[];                         // recall, practice
  unit_id?: number;                            // read: the reader unit (GET /api/reader/units/{id}); see "The Reader"
  unit_title?: string;                         // read: the section's title in the book
  node_ids?: number[];                         // read: the concepts this unit introduces that are new to the learner
  node_names?: string[];                       // ... and their names, in the same order
  node_id?: number;                            // apprentice, self_explain, mission, oral
  node_name?: string;                          // ... and its name; for mission and apprentice show it only afterwards
  chapter_id?: number;                         // read
  episode_id?: number;                         // apprentice
  item_id?: number;                            // self_explain (its prompt), oral
  mission_id?: number;                         // mission
  dropped?: boolean;                           // mission, oral: skipped, its concept was marked as not known
}
interface DailySession {
  id: number; book_id: number;
  session_id: number;                          // pass this as session_id to predict / answer / etc.
  day: string; status: "active" | "done" | "abandoned";
  minutes: number; light: boolean;
  blocks: Block[];
  forecast: number | null; actual: number | null; n_graded: number | null;
  summary: SessionSummary | null;              // set when done
  started_at: string | null; ended_at: string | null;
}
interface SessionSummary {
  n_graded: number; n_correct: number; score: number | null; forecast: number | null;
  n_concepts: number; n_retrievals: number;
  newly_mastered: string[]; missed: string[];  // node names
  due_tomorrow: number; presleep: number;
  plan: PlanForecast;
}
interface Today {
  book_id: number; day: string; plan: Plan;
  counts: { total: number; learned: number; mastered: number; due: number; prove: number;
            learnable: number; waiting_for_material: number };
  session: DailySession | null;                // the session in progress, if any
  done_today: DailySession | null;
  preview: { minutes: number; est_minutes: number; blocks: { type: BlockType; title: string; est_minutes: number; n_items: number | null }[] };
  frontier: { node_id: number; name: string; description: string; chapter_id: number;
              chapter_title: string; chapter_number: number | null;
              unit_id: number | null; unit_title: string | null;   // the section of the book that introduces it: choosing
                                                                   // the concept means reading that section
              minutes: number }[];             // 2-3 choices of what to learn next; minutes: that section's reading time
  micro: { n: number }; presleep: { n: number };
  stock: { review_needed: number; study_needed: number;
           read_needed: number;                // upcoming concepts whose section is still plain text (its questions not written yet)
           job_id: number | null;
           spent_today_usd: number; auto: boolean };
  sealed_available: number;
  week: { sessions: number; minutes: number };
  due_forecast: { date: string; n_due: number }[];   // the next 7 days (today includes the overdue)
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/books/{id}/today?minutes=&light=&prefer_node_id=` | | `Today` — the three optional query parameters only shape `preview` (what a session started with those choices would contain) |
| GET | `/api/books/{id}/plan` | | `Plan` |
| PUT | `/api/books/{id}/plan` | `{goal_chapter_ids?: number[], goal_node_ids?: number[], daily_minutes: number, days_per_week: number, exam_date?: string \| null}` | `Plan` — 422 outside 5-240 minutes or 1-7 days |
| POST | `/api/books/{id}/daily-sessions` | `{minutes?: number, light?: boolean, prefer_node_id?: number}` | `DailySession` — composes and starts a session, or returns the one in progress. `light`: micro-recall plus a mission. `prefer_node_id`: one of `Today.frontier`. 409 when nothing is due and nothing new is ready |
| GET | `/api/daily-sessions/{id}` | | `DailySession` |
| POST | `/api/daily-sessions/{id}/forecast` | `{score: number}` | `DailySession` — the learner's forecast (0..1) of today's score; completes the `forecast` block |
| POST | `/api/daily-sessions/{id}/blocks/{index}/done` | `{seconds: number, item_id?: number}` | `DailySession` — with `item_id`: one item of a recall / practice block (the block completes with its last item); without: the whole block. `seconds` is credited to the node's and chapter's study time. A `concept` block marks its node studied |
| POST | `/api/daily-sessions/{id}/end` | `{active_seconds: number, want_to_return?: 1..5, note?: string, tomorrow_forecast?: number}` | `DailySession` with `summary`; may start a background `prepare` job |
| GET | `/api/concepts/{node_id}/self-explain` | | `{item_id, node_name, prompt_md, seconds}`: the prompt to explain a concept, read earlier in the book, in the learner's own words (404 if none is written). No answer comes with it |
| POST | `/api/concepts/{node_id}/self-explain` | `{session_id, text: string, seconds: number, item_id?: number}` | `{attempt_id, pending: boolean, score: number \| null, points: RubricMark[], wrong_claims: string[], feedback_md: string, model_answer_md: "", citations: Citation[]}`: graded against the prompt's points; what comes back is the marking and the book's passage (`citations`), not a model answer. The control arm's activity (`self_explain` block) |
| POST | `/api/concepts/{node_id}/mark-unknown` | | `{node: GraphNode, daily_session: DailySession \| null}` — the learner's correction of the placement quiz: "I do not know this". Allowed (`can_mark_unknown`) only for a concept the quiz placed, that no lesson has taught, and that is still treated as possibly known (it has a review schedule, or was placed at 0.5 or above); 409 otherwise. The concept goes back to "nothing known" (p 0.10, no memory, no review due), logged as a learner event with source `unknown` so a replay gives the same state; answers already given stay in the log. It is then taught as a new concept once its prerequisites are learned, stays out of reviews and the small queues until that lesson, and a later placement quiz leaves it alone. In the active daily session its unanswered questions, and a mission or oral block on it, are marked `done` and `dropped`; `daily_session` is that session afterwards (null when none is active) |
| DELETE | `/api/concepts/{node_id}/mark-unknown` | | `{node: GraphNode, daily_session: DailySession \| null}` — takes the mark back, while no lesson has taught the concept since (`marked_unknown`); 409 otherwise. The `unknown` event is deleted and the concept's state replayed from the rest of its log, so the quiz's estimate, its review schedule and any answers given before or after the mark count again, and the concept can be marked again. In the active daily session what the mark dropped comes back (`dropped` removed, `done` false), except a question already answered in that session |
| GET | `/api/books/{id}/micro` | | `{items: ItemView[]}` — up to three one-tap questions on the nodes most at risk; answer with `context: "micro"` |
| GET | `/api/books/{id}/presleep` | | `{items: (ItemView & {repeat: boolean})[]}` — the day's hardest five; answer with `context: "presleep"` |
| POST | `/api/books/{id}/prepare` | | `{job_id: number \| null}` — write upcoming material now (ignores the daily budget) |
| GET | `/api/settings` | | `Settings` |
| PUT | `/api/settings` | any of `{timezone, micro_times, bedtime, redact_names}` | `Settings` |

```ts
interface Settings {
  timezone: string;                            // IANA name; "" = the server machine's zone
  micro_times: string[];                       // "HH:MM" local times of micro-retrieval pings
  bedtime: string;                             // "HH:MM"; the pre-sleep five is offered 30 min before
  push: boolean;                               // read-only: true while at least one device is subscribed.
                                               // Notifications are per device (subscribe / unsubscribe it)
  redact_names: string[];                      // extra names stripped from a memory import
  calibration_levels: [number, number, number]; // what confidence taps 1 / 2 / 3 stand for
  target_retention: number; prepare_auto: boolean;   // from config.toml; change them with PUT /api/config
}
```

How a client walks a `DailySession`: blocks in order. `forecast` → POST forecast. `recall` /
`practice` → for each item: GET item, POST answer (`context: "review"`, or `"practice"` when
`reason` is `"new"`), POST block done with `item_id`. `read` → GET the reader unit, answer its questions as they come (see "The Reader"), then POST
block done; practice on its concepts arrives in the following `practice` block.
`self_explain` → GET then POST self-explain, then block done. `apprentice`, `mission` → see
below. `oral` → GET item, POST answer with `context: "review"` and `spoken` (true for a speech
transcript), spot-check, then block done without `item_id`. `close` → POST end.

Study time: apprentice turns (`seconds`) and mission case answers (`latency_ms`) are credited
as they are sent, so for those two block types `block done`'s `seconds` is only what is left
over (reading the reveal, the boundary answer). For every other block it is the whole time
spent on the block or item.

## Stage 2 — measures

```ts
interface MemoryReport {
  n_reviews: number;
  retention_curve: { days_lo: number; days_hi: number | null; n: number; recalled: number;
                     ci_low: number; ci_high: number;
                     predicted_recall: number; predicted_success: number }[];
  model_calibration: {                         // the model's predicted chance of a correct answer vs outcomes
    n: number;
    bins: { p_lo: number; p_hi: number; n: number; predicted: number; observed: number; ci_low: number; ci_high: number }[];
    brier: number | null; brier_baseline: number | null; skill: number | null;   // skill = 1 - brier / baseline
    log_loss: number | null; mean_predicted: number | null; mean_observed: number | null;
  };
  weather: Record<"fog" | "clear" | "cloudy" | "rain" | "storm", number>;
  n_learned: number; n_mastered: number; n_transfer_verified: number; n_nodes: number;
  target_retention: number;
  due_forecast: { date: string; n_due: number }[];        // next 14 days
}
interface CalibrationLedger {                  // the LEARNER's calibration
  n: number; brier: number | null;
  overconfidence: number | null;               // mean(stated probability - outcome); > 0 overconfident
  levels: { level: 1 | 2 | 3; stated: number; n: number; observed: number | null; ci_low: number | null; ci_high: number | null }[];
  by_topic: { chapter_id: number; title: string; number: number | null; n: number; brier: number | null; overconfidence: number | null; accuracy: number }[];
  trend: { week: string; n: number; brier: number | null; overconfidence: number | null }[];
  predictions: { levels: CalibrationLedger["levels"]; n: number; brier: number | null };   // predictions on simulations (made after reading), kept apart
  forecasts: { daily_session_id: number; day: string; forecast: number; actual: number; n_graded: number }[];
  forecast_bias: number | null; forecast_mae: number | null;
}
```

| Method | Path | Returns |
|---|---|---|
| GET | `/api/books/{id}/memory` | `MemoryReport` |
| GET | `/api/calibration?book_id=` | `CalibrationLedger` |

## Stage 3 — Flawed Apprentice

A fellow "student" works a verified problem in numbered steps. The solution may contain planted
errors of understanding, or (about a quarter of the time) none. The learner points at the faulty
step and argues; a separate referee model decides whether the argument is sound; the apprentice
only yields to one that is. Nothing about the errors is sent before the exchange is over.

```ts
interface ApprenticeEpisode {
  id: number; node_id: number;
  title: string | null; setup_md: string; question_md: string; answer: AnswerSpec | null;
  persona: string;
  steps: { n: number; text_md: string }[];
  claimed: number | null;                      // the apprentice's final answer
  max_turns: number; turns_left: number;
  turns: ApprenticeTurn[];
  convinced_steps: number[];                   // steps it has conceded so far
  done: boolean; score: number | null;         // 0..1 once done
  reveal: ApprenticeReveal | null;             // once done
}
type ApprenticeVerdict = "convinced" | "convinced_all" | "not_convinced" | "wrong_step"
                       | "missed" | "false_alarm" | "agreed_clean";
interface ApprenticeTurn { turn: number; flagged_steps: number[]; no_bug: boolean; argument: string; verdict: ApprenticeVerdict; reply_md: string; }
interface ApprenticeReveal {
  clean: boolean;
  bugs: { step: number; misconception_md: string; why_wrong_md: string; counterexample_md: string }[];
  correct_solution_md: string; exact: number; claimed: number | null;
}
interface ApprenticeTurnResult {
  turn: ApprenticeTurn; verdict: ApprenticeVerdict; reply_md: string;
  convinced_steps: number[]; turns_left: number;
  done: boolean; score: number | null; reveal: ApprenticeReveal | null;
  learner: LearnerDelta | null;                // once done
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/apprentice/{episode_id}` | | `ApprenticeEpisode` |
| POST | `/api/apprentice/{episode_id}/turn` | `{session_id, flagged_steps: number[], no_bug: boolean, argument: string, confidence: Confidence, seconds: number}` | `ApprenticeTurnResult` — either flag at least one step with an argument of at least four words, or set `no_bug`. 422 otherwise; 409 once over; 503 if the referee is unreachable (the turn is not used up) |

Verdicts: `wrong_step` (that step is fine; the apprentice defends it), `not_convinced` (right
step, argument does not hold; it pushes back), `convinced` / `convinced_all` (it concedes),
`missed` (the learner said "no bug" but there was one: over), `false_alarm` (the learner attacked
a clean solution), `agreed_clean` (correctly accepted a clean solution; half credit after a false alarm).

## Stage 3 — transfer missions

A contrasting pair of situations that do not name the concept. For each: say which tool applies,
then apply it; then say when the idea would not apply.

```ts
interface Mission {
  id: number; theme: string;
  tools: string[];                             // shuffled; the last is always "None of these"
  cases: { item_id: number; text_md: string; question_md: string; answer: AnswerSpec | null;
           result: MissionCaseResult | null }[];        // always two
  boundary: { question_md: string; result: BoundaryResult | null };
  pair_type: "same_surface" | "same_structure" | null;  // told only once both cases are answered
  node_id: number | null;                               // likewise
  done: boolean;
}
interface MissionCaseResult {
  tool_correct: boolean; correct_tool_index: number | null; chosen_tool_index: number | null;
  correct: boolean;                            // the number
  value: number | null; exact: number | null; solution_md: string;
}
interface BoundaryResult {
  attempt_id: number; pending: boolean; score: number | null;
  points: RubricMark[]; wrong_claims: string[]; feedback_md: string; model_answer_md: string;
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/missions/{id}` | | `Mission` |
| POST | `/api/missions/{id}/cases/{item_id}/answer` | `{session_id, tool_index: number, text: string, confidence: Confidence, latency_ms}` | `MissionCaseResult & {learner: LearnerDelta \| null, mission: Mission}` — credit needs the right tool and the right number; 409 if already answered |
| POST | `/api/missions/{id}/boundary` | `{session_id, text: string}` | `BoundaryResult` — 403 until both situations are answered; spot-check it like any free-text answer |

## Stage 3 — profile and the import of Claude's memory

Claude's memory export is a `.zip` with one top folder of short Markdown files, each with a
`name` and a `description` in its frontmatter: `profile.md`, `preferences.md`, `topics/*.md`,
`areas/*.md`, `projects/<Project>/*.md` (with `areas/` and `people/` beneath). Chat exports are
not read.

```ts
interface Profile {
  interests: string[]; background_md: string; projects: string[];     // typed by the learner
  claims: { id: number; kind: "interest" | "competence" | "confusion"; text: string; evidence: string | null; source: "manual" | "import" }[];
  priors: { node_id: number; node_name: string; book_id: number; prior: number; evidence: string | null }[];   // capped at 0.6
  imports: ProfileImport[];
}
interface MemoryFile {                         // one file of the export, redacted, as it would be sent
  path: string;                                // within the export, top folder stripped, redacted
  name: string; description: string;          // from the frontmatter (redacted)
  text: string;                                // the redacted body, exactly as it would be sent
  chars: number;                               // what it adds to the send: "### path — description\n" + text + "\n\n"
  relevance: number;                           // how much it bears on the library's books (0 = not at all)
  relevant: boolean;                           // relevance high enough to say so
  selected: boolean;                           // ticked: would be sent
  held_back: "people" | "sensitive" | "cap" | null;   // why it started unticked: notes about another
                                               // person (a people/ folder), a sensitive word in its path or
                                               // name (health, money, politics, ...), or the limit
}
interface ProfileImport {
  id: number; filename: string;
  status: "redacted" | "extracting" | "done";
  stats: { files: number; selected_files: number; chars_selected: number; max_chars: number;
           skipped: number;                    // entries that are not memory files (not .md, binary, oversized)
           redactions: Record<string, number>; names_redacted: string[];
           extracted?: { interest: number; competence: number; confusion: number; dropped: number; priors: number } };
  created_at: string;
  job_id: number | null;                       // the extraction job, once started
  files?: MemoryFile[];                        // while "redacted": every file in full, ticked or not
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/profile` | | `Profile` (a pending import carries its `files`) |
| PUT | `/api/profile` | `{interests: string[], background_md: string, projects: string[]}` | `Profile` |
| POST | `/api/profile/import` | multipart `file` (the memory export `.zip`, or one `.md` / `.txt` file read as a single memory file) | `ProfileImport` with `files`, the default selection ticked — parsed and redacted on the server machine; the upload is deleted at once; **nothing has been sent to a model yet**. 400 for another file type or a file with no memory files in it |
| GET | `/api/profile/imports/{id}` | | `ProfileImport` (with `files` while `redacted`) |
| PUT | `/api/profile/imports/{id}/selection` | `{paths: string[]}` | `ProfileImport` — the ticked files are exactly these. 422 for a path not in the import or a selection over `stats.max_chars` (nothing changes); 409 unless `redacted` |
| POST | `/api/profile/imports/{id}/extract` | | `{job_id}` — the learner approves: only the ticked files are read by a model (job kind `profile`), then all the redacted files are deleted. 422 if none is ticked or the ticked files are over `stats.max_chars`; 409 unless `redacted` |
| DELETE | `/api/profile/imports/{id}` | | `{ok: true}` — discard without sending |
| DELETE | `/api/profile/claims/{id}` | | `Profile` — also removes any prior resting on the claim |

Default selection: every file is ticked except those under a `people/` folder and those whose
path or frontmatter name contains one of the words health, medical, medicine, mental, therapy,
finance(s), financial, money, politics, political, religion, religious, faith, relationship(s),
dating, legal, sexuality (matched word by word; bodies are not searched). If the rest comes to
more than `stats.max_chars` (120,000; a real export is about 40,000), the least relevant files are
left unticked (`held_back: "cap"`) until it fits.

`stats.names_redacted` is the list of names that were searched for and removed wherever they
appear (the account holder's, read from the `Name:` line of `profile.md`, and
`Settings.redact_names`; each part of such a name is matched in any case), not a list of names
found by context.

Redaction removes secrets, emails, phone numbers, URLs (the host is kept), IPs, card-like numbers,
home-directory user names, @handles, and names: the account holder's (from `profile.md`), those
in `Settings.redact_names`, and names recognisable from context ("my name is", "Dr", a
signature, "my friend X"). Each file's path, name, description and body are redacted. Names with
no such cue are **not** caught; the UI must say so next to the files and offer the
`redact_names` field before the send button.

## Stage 3 — in-app A/B (apprentice vs self-explanation)

Each concept is assigned once, at random (balanced), to `apprentice` or `self_explain`; the
Director gives it that arm's activity. The comparison is on sealed far-transfer items.

```ts
interface AbArm {
  n_assigned: number; n_exposed: number; mean_seconds: number | null;
  sealed: AbOutcome; mission: AbOutcome;
}
interface AbOutcome { n_items: number; n_nodes: number; correct: number; rate: number | null; ci_low: number | null; ci_high: number | null; }
interface AbReport {
  arms: { apprentice: AbArm; self_explain: AbArm };
  difference: Record<"sealed" | "mission", { difference: number | null; ci_low: number | null; ci_high: number | null }>;   // apprentice minus self_explain; bootstrap over concepts
  note: string;
}
```

| Method | Path | Returns |
|---|---|---|
| GET | `/api/ab/apprentice?book_id=` | `AbReport` |

## Stage 4 — scenes (the third simulation form)

`SimCore.evaluateScene(SimCore.compileScene(js), params)` (in `sim_core.js`, the same file the
verifier runs) returns the validated, normalised drawing. The client never parses model output
itself.

```ts
interface Scene {
  answer: number;
  x: { label: string; min: number; max: number };      // always present after normalisation
  y: { label: string; min: number; max: number };
  curves: { id: string; label: string; points: [number, number][]; style: "solid" | "dashed"; group: string | null }[];
  points: { id: string; label: string; x: number; y: number; on: string[] }[];   // marked points; `on` = curve ids
  regions: { id: string; label: string; polygon: [number, number][] }[];         // shaded areas
  answer_from: { point: string; coord: "x" | "y" } | { region: string } | { curve: string; at_x: number } | null;
  derived: { from_picture: number | null; on: { point: string; curve: string; distance: number }[] };
}
```

The answer is a feature of the drawing (`answer_from`): a coordinate of a marked point, the area
of a region, or a curve's height at an x. Before the learner has predicted, the drawing must
not give the answer away: draw the curves and regions, but hide the marked point / value that
`answer_from` names until the prediction is committed (then reveal it, as the other two forms
reveal their result). Afterwards the sliders redraw the scene live; `POST /api/items/{id}/exact`
still gives the exact answer for any slider setting.

When the answer is a coordinate of a marked point (`answer_from.point`), the learner may predict
by marking the drawing instead of typing: the sandbox's withheld frame carries
`mark: {coord: "x" | "y"} | null` (which axis the answer is read on, nothing else), the page lets
the learner tap or drag a guide to a position on that axis, and the value marked is sent as the
prediction's `text` like a typed number. The server sees no difference.

## Figures and graph questions

Any item may carry a `figure`: a drawing of the diagram the textbook itself draws for the
situation (a supply-and-demand cross, cost curves, a density, the graph of the book's equation).
The author writes it as `figure_js` (`function figure(params)`, the scene contract without
`answer` / `answer_from`); the verifier runs it in the sandbox and stores the normalised result,
so the client receives data, never code, and draws it with the same canvas code as a scene.

```ts
interface Figure {
  x: { label: string; min: number; max: number };
  y: { label: string; min: number; max: number };
  curves: { id: string; label: string; points: [number, number][]; style: "solid" | "dashed"; group: string | null }[];
  points: { id: string; label: string; x: number; y: number }[];
  regions: { id: string; label: string; polygon: [number, number][] }[];
}

// kind "graph": the learner answers on the figure.
interface GraphSpec {
  mode: "regions"      // tap every shaded region that applies (one or more are right)
      | "point"        // tap the one marked point that answers the question
      | "curve"        // tap the one curve that answers the question
      | "shift"        // pick the curve that moves and which way
      | "place";       // tap anywhere on the plot to put a point where the answer is
  directions: ["left", "right"] | ["up", "down"] | null;   // shift only: the two ways offered
}
interface GraphAnswer {
  marks?: string[];                             // regions / point / curve: the ids tapped
  curve?: string; direction?: "left" | "right" | "up" | "down";   // shift
  x?: number; y?: number;                       // place: in the figure's own units
}
interface GraphReveal {
  correct: GraphAnswer;                         // the right marks; for "place", where the point belongs
  figure_after: Figure | null;                  // shift: the figure with the curve moved (the old curve
                                                // dashed); place: the figure with the point marked; else null
}
```

Answering: `AnswerBody.graph` (and `graph` in a sealed-test answer, a placement answer and an
offline `answer` event) carries a `GraphAnswer`. Grading (`grading.py::graph_correct`, ported as
`lib/grading.ts::graphCorrect`): `regions` is right when the set of ids equals the key's set;
`point` and `curve` when the one id matches; `shift` when curve and direction both match; `place`
when the point is within 6 % of the plot of the target, each axis scaled by its range:
`hypot((x - tx) / (x.max - x.min), (y - ty) / (y.max - y.min)) <= 0.06`. A graph answer with
nothing marked is `422` in study and wrong in a test or the placement quiz.

Marks in a served figure carry neutral labels (letters) where a label would name the answer, and
the key is never in an `ItemView`: the target of a `place` question is not in the served figure
at all, and the moved curve of a `shift` question is only in `figure_after`. `GraphReveal` comes
back only with the graded answer (never for a sealed item), in an offline bundle only inside
`sealed`, and in the audit view.

## The Reader (new material is read in the book's own text)

A chapter is cut into **units** of one sitting (a numbered section, split at its subsections when
long). A unit is a list of **blocks**: one paragraph, heading, equation, table or figure of the
book each, exactly as printed. Nothing a model wrote is shown as reading: the model only labels
blocks (`role`) and places **stops** between them. A daily session's `read` block is one unit;
finishing the block (`POST /daily-sessions/{id}/blocks/{i}/done`) marks it read, which marks its
concepts as studied.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/chapters/{chapter_id}/reader` | – | `ReaderContents` (writes the units on first use; no model call) |
| GET | `/api/reader/units/{unit_id}` | – | `ReaderUnit` |
| GET | `/api/reader/units/{unit_id}/figures/{block}` | – | PNG: the book's own drawing for a figure block with `image: true`, cut from its PDF page (404 otherwise) |
| POST | `/api/reader/items/{item_id}/answer` | `ReaderAnswerBody` | `{ result: ReaderResult; learner: LearnerNote \| null; unit: ReaderUnit \| null }` (404 unless the item is a reader question) |
| POST | `/api/reader/units/{unit_id}/done` | `{ seconds }` | `ReaderUnit` (reading outside a daily session) |

```ts
interface ReaderUnitSummary {
  id: number; chapter_id: number; ord: number; title: string;
  page_start: number | null; page_end: number | null; n_words: number;
  status: "text" | "ready";                    // text: the plain book text, not yet laid out (no stops)
  read_at: string | null; n_stops: number; est_minutes: number;
}
interface ReaderContents {
  chapter_id: number; book_id: number; title: string;
  units: (ReaderUnitSummary & {
    node_ids: number[];
    passed_over: boolean;                      // every concept in it is already known, so daily sessions skip it; it can still be read
  })[];
}
type ReaderBlock =
  | { i: number; type: "hidden"; stop_id: number }      // held back by a predict stop until it is answered: no text
  | { i: number; type: "heading" | "para" | "math" | "table" | "quote" | "list" | "figure";
      md: string;                              // the book's text (Markdown + LaTeX); a heading's md has no leading #
      page: number | null; level: number | null;   // level: headings only (1 chapter, 2 section, 3 subsection)
      role: "body" | "cut" | "aside" | "described";  // cut: filler, shown folded; aside: footnote or boxed application,
                                               // shown folded; described: the transcriber's description of the figure
                                               // just above, whose drawing is shown: do not render it
      label: string | null;                    // figure: "Figure 3.4"
      image: boolean };                        // figure: the drawing can be fetched; otherwise show md (its description)
interface ReaderResult {
  attempt_id: number; correct: boolean; unknown: boolean;
  value: number | null; choice_index: number | null;       // what the learner gave (display index)
  exact: number | null; correct_index: number | null;
  solution_md: string;                         // bare working; empty for a predict stop (the revealed blocks are the solution)
  note_md: string | null;                      // one sentence on THIS wrong answer, only when it is a mistake the author
                                               // foresaw; null otherwise (never a guess at what the learner thought)
  graph?: GraphReveal;
}
type ReaderStop =
  | { id: number; kind: "recall" | "predict"; after_block: number;
      reveal_to: number | null;                // predict: blocks after_block+1..reveal_to are "hidden" until answered
      node_id: number | null; item: ItemView; result: ReaderResult | null }
  | { id: number; kind: "ladder"; after_block: number; reveal_to: null; node_id: number | null;
      from_block: number;                      // the book's worked example is blocks from_block..after_block
      rungs: { title: string; setup_md: string; steps: LadderStep[] }[] }
  | { id: null; kind: "try"; after_block: number; reveal_to: null; node_id: number; node_name: string;
      item_id: number;                         // the concept's verified scenario: GET /api/concepts/{node_id}/scenario
      done: boolean };                         // a prediction has been committed for it
interface LadderStep {
  name: string;                                // the step's name, which does not give its result away
  state: "shown" | "ask" | "done" | "locked";  // shown: worked for the learner; ask: answer it now;
                                               // done: answered; locked: comes after an unanswered step
  work_md: string | null;                      // the step worked out: shown and done only
  item: ItemView | null;                       // ask and done
  result: ReaderResult | null;                 // done
}
interface ReaderUnit extends ReaderUnitSummary {
  book_id: number; chapter_title: string;
  paged: boolean;                              // a PDF: `page` numbers are real pages
  blocks: ReaderBlock[];
  stops: ReaderStop[];                         // sorted by after_block; show each right after that block
  concepts: { node_id: number; name: string; after_block: number }[];  // where each concept has been introduced
  prev_unit_id: number | null; next_unit_id: number | null;
}
interface ReaderAnswerBody {
  session_id?: number; text?: string; choice_index?: number; graph?: GraphAnswer;
  confidence?: Confidence; latency_ms?: number;
  unknown?: boolean;                           // "I have no idea": an answer, counted wrong, with no note
}
```

The kinds of stop:

- `recall`: a question on what the blocks so far established.
- `predict`: asked just before the book states a result it has set up; the blocks that state it
  are withheld until the question is answered, then shown as the solution.
- `ladder`: after a worked example of the book, read in full, a faded sequence: problems of the
  same structure in which more of the working is left to the learner each time (the last step,
  then about half, then every step). The steps not asked for are shown worked. Each asked step is
  its own verified question; its working, and the next step's question, appear once it is answered.
- `try`: the concept's verified simulation, offered at the end of the subsection that introduces
  it (after the reading, never before). It uses the scenario endpoints of Stage 0
  (`/concepts/{id}/scenario`, `/items/{id}/predict`, `/items/{id}/exact`); no model-written
  explanation follows it.

Answers to reader questions are recorded with learner-event source `read` (they move the mastery
estimate, not the memory model: an answer given with the text in front of you is not a retrieval).

## Stage 4 — oral examiner

An `oral` block's item is `ItemView` with `kind: "free"`, `free: {seconds: 90, spoken: true}`.
The learner speaks for about `free.seconds`; the transcript goes to
`POST /api/items/{id}/answer` as `text` with `spoken: true`; the result is an `AnswerResult`
with rubric marks, graded by the `examiner` model. The learner then spot-checks the grade
(`POST /api/attempts/{id}/spot-check`). Transcription happens in the browser (Web Speech API);
a typed answer (`spoken: false`) is always possible.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/grading` | `{n_graded, n_checked, n_agree, agreement: number \| null, mean_abs_difference: number \| null, n_self_graded}` — how often the learner agreed with the model's free-text grades |

## Stage 4 — capstones and the cumulative exam

```ts
interface Capstone {
  id: number; chapter_id: number;
  kind: "sim" | "memo" | "derivation";
  title: string | null; brief_md: string;
  params: Param[];                             // sim: sliders the model must be right across
  starter_js: string | null;                   // sim: working code for the original situation
  n_points: number | null;                     // memo / derivation: size of the rubric
  submissions: { id: number; ts: string; score: number | null; passed: boolean }[];
  best_score: number | null;
}
type CapstoneResult =
  | { kind: "sim"; score: number; passed: boolean;
      checks: { params: Record<string, number>; expected: number | null; got: number | null; ok: boolean; error: string | null }[];
      hint_md: string | null }
  | { kind: "memo" | "derivation"; score: number; passed: boolean; points: RubricMark[];
      wrong_claims: string[]; feedback_md: string; model_answer_md: string; citations: Citation[] };
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/chapters/{id}/capstone` | | `{capstone: Capstone \| null, job_id: number \| null}` — `job_id` while one is being written |
| POST | `/api/chapters/{id}/capstone` | | `{job_id}` — write (or rewrite) the chapter's capstone |
| POST | `/api/capstones/{id}/submit` | `{js?: string, text?: string}` | `CapstoneResult` — `sim`: `js` must define `function model(params)`; it is run in the server's sandbox against the exact answer at several settings (422 if it defines no model). Written kinds: `text`, graded against the rubric (503 if the examiner is unreachable) |
| POST | `/api/books/{id}/cumulative-exam` | `{n_items?: number}` | `{job_id}` — writes new sealed far-transfer items across everything studied and a sealed test of kind `cumulative` (listed under `/api/sealed-tests`); 409 with fewer than four studied concepts |

## Stage 4 — push notifications, access token, offline

```ts
// Payload of a push message (JSON): never any content.
interface PushPing { kind: "micro" | "presleep" | "test"; n: number; book_id: number | null; }
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/push/key` | | `{public_key: string, n_devices: number}` — VAPID application server key (base64url) for `pushManager.subscribe` |
| POST | `/api/push/subscribe` | `{subscription: PushSubscriptionJSON}` | `{ok: true, n_devices}` |
| POST | `/api/push/unsubscribe` | `{endpoint: string}` | `{ok: true, n_devices}` |
| POST | `/api/push/test` | | `{sent: number, n_devices: number}` — send a test ping now |
| GET | `/api/push/due` | | `{due: {kind: "micro" \| "presleep", slot: string, n: number, book_id: number \| null}[], next_at: string \| null}` — for a client that polls instead of receiving Web Push (the Android app): the slots whose time has come now, each with the count and book a push would carry (`n` 0: nothing waits, show nothing), and `next_at`, the UTC instant the next slot starts (null with no times set). Read-only: it sends and records nothing, whether or not any device is subscribed; the client shows each `slot` at most once |
| GET | `/api/auth` | | `{required: boolean, ok: boolean}` — is a token configured, and does this client hold it |
| POST | `/api/auth` | `{token: string}` | `{ok: true, required}` and an HttpOnly cookie; 401 for a wrong token |
| GET | `/api/books/{id}/offline-bundle?sessions=2` | | `OfflineBundle` |
| POST | `/api/books/{id}/offline-sync` | `{sessions: OfflineSessionLog[]}` | `{sessions: {started_at, duplicate: boolean, daily_session_id?: number, summary?: SessionSummary, events: {type, item_id?, ok: boolean, error?: string, attempt_id?: number, correct?, tool_correct?, score?, points?, feedback_md?, pending?}[]}[]}` — one result per event, in the order sent. A learner's own provisional score for a written answer is not part of the log: keep it on the device, and if the synced answer comes back `pending`, post it through spot-check |

Pings are sent at each `Settings.micro_times` when a micro queue is non-empty and 30 minutes
before `Settings.bedtime` when the day has a pre-sleep queue, to every subscribed device. To
turn notifications off on a device, unsubscribe it; other devices are not affected.
A click on the notification should open `/books/{book_id}/micro` or `/books/{book_id}/presleep`.
Web Push needs HTTPS (or localhost) on the device. The Android app (`android/`) does not use
Web Push: it polls `/api/push/due` with the Bearer token at each `next_at` and shows the same
fixed texts itself.

When the server has `server.token` set, every `/api/*` call except `/api/auth` returns `401`
without it (cookie from `POST /api/auth`, or `Authorization: Bearer`). The client should catch
401, ask for the token once, POST it, and retry.

```ts
interface OfflineBundle {
  book_id: number; generated_at: string;
  calibration_levels: [number, number, number];
  sessions: {
    minutes: number;
    provisional: boolean;                      // true for sessions after the first: composed as if the
                                               // earlier ones went well; refresh the bundle after syncing
    blocks: Block[];                           // no "apprentice" blocks (they need the referee model)
    items: Record<string, { view: ItemView; sealed: string }>;           // by item id
    scenarios: Record<string, { view: ScenarioView; sealed: string }>;   // by node id
    missions: Record<string, { view: Mission; sealed: string }>;         // by mission id
    nodes: Record<string, { name: string; description: string; citations: Citation[];
                            explain?: { item_id: number; prompt_md: string; seconds: number } }>;  // self_explain blocks
    units: Record<string, { view: ReaderUnit; sealed: string }>;         // by unit id, for "read" blocks
  }[];
}
// `sealed` is base64(JSON). It exists so the phone can grade without the server; it is encoded,
// not encrypted. Decode it only after the learner has committed the corresponding attempt.
//   item:     { kind, solution_md, citations, exact?, integer?, correct_index?, points?, graph?,
//               mistakes?: {option, value, why_md}[] }   (numeric, choice; option is a DISPLAY index)
//             (graph: GraphReveal, for kind "graph")
//   scenario: { exact, answer: {kind, unit, integer}, naive: {value, why_md} | null,
//               citations }    (exact is at the DEFAULT slider values; show naive.why_md only when the
//               prediction is the tempting answer)
//   mission:  { cases: Record<itemId, {exact, integer, correct_tool_index, solution_md}>, pair_type,
//               boundary_model_answer_md, boundary_points }
//   unit:     { blocks: Record<blockIndex, ReaderBlock>,       // the blocks a predict stop holds back
//               answers: Record<itemId, { kind, exact, integer, correct_index, solution_md,
//                                         mistakes: {option, value, why_md}[], graph: GraphReveal | null }>,
//               ladders: Record<stopId, { work_md: string; item: ItemView | null }[][]> }  // per problem, per step
//             (correct_index and mistakes[].option are DISPLAY indices; reveal a held block, a step's
//              work_md or a later step's item only once the question before it has been answered)

interface OfflineSessionLog {
  started_at: string; ended_at?: string;       // ISO; started_at identifies the session (re-sending is a no-op)
  minutes: number;
  blocks: Block[];                             // as received in the bundle
  events: OfflineEvent[];                      // in the order they happened
  active_seconds: number; want_to_return?: number;
}
interface OfflineEvent {
  type: "forecast" | "predict" | "answer" | "read_answer" | "self_explain" | "mission_case" | "mission_boundary" | "block_done";
  ts: string;                                  // when it happened on the phone
  item_id?: number; node_id?: number; mission_id?: number;
  block?: number;                              // block_done: index into blocks
  text?: string; choice_index?: number; tool_index?: number; graph?: GraphAnswer;
  confidence?: Confidence; latency_ms?: number; seconds?: number;
  score?: number;                              // forecast
  params?: Record<string, number>;             // predict
  context?: string; spoken?: boolean;          // answer
  unknown?: boolean;                           // answer, read_answer: "I have no idea"
}
```

A typed numeric answer (`util.parse_number`, ported as `lib/grading.ts::parseNumber`) may be a
decimal, a fraction, a percentage or an expression: `+ - * / ^`, parentheses, the constants `pi`
and `e`, and the functions `sqrt exp ln log log10 log2 sin cos tan asin acos atan abs
factorial comb perm`. Angles are in radians; `log` is base 10 and `ln` natural, as in the
calculator.

Offline grading rules (the same as `grading.py`): a numeric answer is right if within 2 % of
`exact`, or equal to `exact` rounded to 2, 3 or 4 significant figures; `integer` answers must be
exact. A prediction is a `hit` within max(abs, rel × |exact|) of the scenario's `tolerance`,
`near` within max(0.07 for probabilities, 15 %), else `miss`. Free-text answers cannot be graded
offline: show the model answer, let the learner continue, and take the real grade from the sync
response. Slider exploration offline has no exact value except at the defaults; show the
simulation's own value.

## The self-experiment proper

```ts
interface Experiment {
  id: number; book_id: number; name: string;
  status: "draft" | "registered" | "finished";
  prereg_md: string;                           // editable while draft; frozen at registration
  prereg_sha: string | null; registered_at: string | null;
  seed: number | null;                         // shown only after registration
  delays: number[];                            // [1, 7, 28]
  primary_delay: number;                       // 28
  units: ExperimentUnitView[];
  pairs: { pair_no: number; speedup: Record<string, number | null> }[];      // keyed by delay
  summary: {
    by_delay: Record<string, { n_pairs: number; speedup: number | null; ci_low: number | null; ci_high: number | null }>;   // geometric mean over pairs, bootstrap 95 %
    kill_rule: { status: "not_registered" | "pending" | "too_early" | "met" | "not_met"; text: string;
                 threshold: number; weeks: number; weeks_elapsed: number | null };
    excluded: string[];
  };
  job_ids?: number[];                          // only in the response to register
}
interface ExperimentUnitView {
  chapter_id: number; title: string; number: number | null;
  pair_no: number; condition: Condition | null;          // null until registered
  stage0_status: BuildStatus; study_seconds: number; completed_at: string | null;
  n_concepts: number; minutes_per_concept: number | null;
  tests: (SealedTestSummary & { delay_days: number })[];
  efficiency: Record<string, number>;                    // sealed score per study hour, by delay
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/books/{id}/experiment` | | `Experiment \| null` — the book's newest experiment |
| POST | `/api/books/{id}/experiment` | `{name: string, pairs: number[][]}` | `Experiment` (draft) — pairs of chapter ids; every unit must be untouched (never built or studied); 422 otherwise, 409 if a draft exists |
| PUT | `/api/experiments/{id}` | `{name?, prereg_md?, pairs?}` | `Experiment` — draft only (409 once registered) |
| DELETE | `/api/experiments/{id}` | | `{ok: true}` — draft only |
| POST | `/api/experiments/{id}/register` | | `Experiment` with `job_ids` — freezes the text (hash + time), THEN randomises each pair, then builds every unit with sealed forms at +1, +7 and +28 days |
| GET | `/api/experiments/{id}` | | `Experiment` |

Margin units are then studied through Today / daily sessions (the scheduler never touches
`baseline` chapters); baseline units through the chapter page's timer. Each is marked complete
on its chapter page, which starts the clock on its three sealed tests.

## Cards (Study Reader's questions, scheduled on their own)

Cards are hand-made, imported or made-with-Claude questions in **decks** (full `A::B` names; a
deck includes the decks under it). Each card is scheduled by its own FSRS-6 (`cards/schedule.py`),
apart from the concept model: the day rolls over at 4 am in the learner's time zone, at most
`cards.new_per_day` (20) new cards are introduced a day across all decks (counting only
introductions in practice), and the queue is due cards (most overdue first), then new ones
(oldest first), then learning cards due within 20 minutes. Cards of one **group** share their
fields and tags (a fill-in-the-blank's blanks, a both-ways self-check's two sides).

Practice keeps the rule of the rest of the API: **no answer, explanation or rubric before an
attempt is recorded.** An auto-graded card (choice, truefalse, calculation, short_answer) is
answered with a confidence tap; a self-rated one (self_check, fill_in, image_labels) is revealed,
which records a provisional `1` (Missed), and then rated. The card browser and editor
(`GET /api/cards/{id}`) do return a card's fields: they are the learner's own cards to edit.

Ratings are FSRS's four: `1` Missed, `2` Shaky, `3` Got it, `4` Easy. An auto-graded answer's
rating is derived: wrong is `1` whatever the tap; right at confidence 1 / 2 / 3 (40 / 70 / 95 %) is
`2` / `3` / `4`; a partly right short answer is `2`. The learner can change it
(`POST /api/cards/reviews/{id}/rate`), and can overrule a short answer's verdict, which sets the
rating that verdict earns at the confidence tapped; either replays the card's schedule from its
reviews. Calculation answers are read by the answer parser (`util.parse_number`) and count within
the card's `tolerance` (absolute) or else 1 % of the answer. Short answers are graded by the
`grader` role against the rubric (points from its `- ` lines); if grading fails the answer is
recorded as `pending` with rating `1`, for the learner to rate.

After an attempt on a calculation or multiple-choice card (three or more choices) a **new version**
is made in the background: new numbers, or new choices for the same question, written by the
`varier` role and kept only if the Verifier passes it (its exact code agrees with the answer it
states, and the blind solver reaches the same value or picks the same choice). Practice shows it
the next time; a version that fails is thrown away and the card shows its original. Each practice
view carries a `version` fingerprint, which an answer sends back so it is graded against what was
shown. `cards.variants = false`, or a card's `varies: false`, turns them off.

Times in card views are ISO strings like everywhere else (the card tables store Unix seconds).

```ts
type CardType = "self_check" | "both_ways" | "fill_in" | "image_labels" | "choice" | "truefalse" | "calculation" | "short_answer";
// older names are accepted on input: flashcard, reversed, cloze, occlusion, numeric, written, free, basic, reverse
type CardState = "new" | "learning" | "learned" | "relearning";
type CardRating = 1 | 2 | 3 | 4;              // Missed | Shaky | Got it | Easy
type CardVerdict = "correct" | "partial" | "incorrect";

interface CardScope {                          // query parameters, each repeatable; the union of what they name; none: every card
  deck?: number[];                             // decks, with their subdecks
  book?: number[];
  tag?: string[];                              // a tag and the tags under it, e.g. a section tag Book::Chapter::Section
  node?: number[];                             // concepts the cards are linked to
  card?: number[];
}

// A group's fields, by type. Text is Markdown that may hold HTML, with $math$ or \(math\).
interface SelfCheckFields { front: string; back: string; extra?: string }          // self_check, both_ways
interface FillInFields { text: string; extra?: string }                             // {{c1::answer}} or {{c1::answer::hint}}
interface ImageLabelsFields { image: string; header?: string; extra?: string; shapes: CardShape[] }   // image: a /api/media URL
interface QuestionFields {                                                          // choice, truefalse, calculation, short_answer
  question: string; explanation?: string;
  answer: number | boolean | string;           // choice: index; truefalse: boolean; calculation: number or expression ("3/8"); short_answer: model answer
  choices?: string[];                          // choice
  unit?: string; tolerance?: number;           // calculation (tolerance absolute)
  rubric?: string;                             // short_answer: "- point\n- point"
  varies?: boolean;                            // calculation, choice: false = never a new version
  html?: boolean;
}
type CardFields = SelfCheckFields | FillInFields | ImageLabelsFields | QuestionFields;
interface CardShape {                          // positions are fractions of the image size
  ord: number; shape: string;                  // rect | ellipse | polygon | ...
  left?: number; top?: number; width?: number; height?: number; rx?: number; ry?: number; angle?: number;
  points?: [number, number][]; oi?: boolean; text?: string;   // text: the label (the answer), never in a prompt
}

interface CardDeck {
  id: number; name: string; short: string;     // name: "A::B"; short: "B"
  parent_id: number | null; depth: number;
  due: number; new: number; total: number;     // subdecks included; new: waiting, not capped by today's allowance
}

interface CardRow {                            // as the browser lists it
  id: number; group_id: number; ord: number; type: CardType;
  deck: { id: number; name: string };
  book_id: number | null; node_id: number | null; page: number | null;   // page: 0-based page of the book
  question: string; answer: string;            // plain text of the first field, and of the answer
  tags: string[]; state: CardState; due: string | null;
  interval_days: number | null; stability: number | null; difficulty: number | null; retrievability: number | null;
  reps: number; lapses: number; suspended: boolean; flag: number;        // flag 0 none, 1-7 Anki's colours
  varied: boolean;                             // a verified new version is waiting
  varies: boolean | null;
  created_at: string; updated_at: string; source_ref: string | null;     // source_ref: what an importer made it from
}
interface CardReview {
  id: number; rating: CardRating; confidence: Confidence | null; verdict: CardVerdict | null;
  source: "practice" | "offline" | "import"; reviewed_at: string; duration_ms: number; was_new: boolean;
}
interface CardDetail extends CardRow {         // the editor
  fields: CardFields; data: Record<string, unknown>;      // data: what practice shows of the card as written
  variant: Record<string, unknown> | null;     // the new version practice will show
  siblings: number[]; media: string[]; reviews: CardReview[];
}

interface CardPrompt {                         // what practice shows before an attempt
  type: CardType; question: string; html: boolean;
  choices?: string[];                          // choice, in the written order (shuffle on the page; answer with the written index)
  unit?: string;                               // calculation
  image?: string; active?: number; shapes?: CardShape[];  // image_labels: mask every shape, ask for `active`; no labels
}
interface PracticeCard {
  id: number; type: CardType;
  version: string;                             // send back with the answer
  varied: boolean;                             // this is a new version, not the card as written
  prompt: CardPrompt;
  deck: { id: number; name: string }; book_id: number | null; node_id: number | null; page: number | null;
  new: boolean; tier: "due" | "new" | "ahead"; self_rated: boolean;
  previews: Record<"1" | "2" | "3" | "4", string>;       // when each rating would bring it back: "1m", "10m", "3d"
  retrievability: number | null; flag: number; tags: string[];
}
interface CardCounts { due: number; new: number; new_total: number; total: number; suspended: number }   // new: what today's allowance lets in
interface CardNext { card: PracticeCard | null; counts: CardCounts; left: number; next_due: string | null }

type CardResponse = { choice: number } | { value: boolean } | { text: string };
interface CardAnswerBody { response: CardResponse; confidence: Confidence; version?: string; duration_ms?: number }
interface CardShownAnswer {
  answer: unknown; explanation: string;
  rubric?: string;                             // short_answer
  unit?: string; value?: number | null;        // calculation: the answer as a number
  shapes?: CardShape[]; active?: number;       // image_labels, with their labels
}
interface CardGrade { score: number; points: { point_md: string; met: boolean; note: string }[]; wrong_claims: string[]; feedback_md: string }
interface CardSchedule { state: CardState; due: string; in: string | null; reps: number; lapses: number }
interface CardAnswerResult {
  review_id: number; verdict: CardVerdict | null; rating: CardRating;
  pending: boolean;                            // the learner should rate it: a revealed self-rated card, or a short answer the grader couldn't grade
  answer: CardShownAnswer; grade: CardGrade | null;
  previews: Record<"1" | "2" | "3" | "4", string>;       // for changing the rating
  schedule: CardSchedule; rewards: RewardEvent[];
}
interface CardRateBody { rating?: CardRating; verdict?: CardVerdict }
interface CardRateResult { review_id: number; rating: CardRating; verdict: CardVerdict | null; schedule: CardSchedule }

interface CardSection { tag: string; name: string; parent: string | null; due: number; new: number; total: number; page: number | null }
interface CardScopes {
  decks: CardDeck[];
  books: { id: number; title: string; due: number; new: number; total: number; sections: CardSection[] }[];
  counts: CardCounts; new_left_today: number; new_per_day: number;
}
interface CardListPage { total: number; cards: CardRow[] }
interface CardIn {
  type: CardType | string; fields: CardFields;
  deck_id?: number; deck?: string;             // deck by id, or by name (made if need be); neither: "Default"
  tags?: string[]; book_id?: number | null; node_id?: number | null; page?: number | null;
}
interface CardPatch {                          // type, fields, tags, varies: the whole group; the rest: this card
  type?: CardType; fields?: CardFields; tags?: string[]; varies?: boolean;
  deck_id?: number; deck?: string; suspended?: boolean; flag?: number;
  book_id?: number | null; node_id?: number | null; page?: number | null;
}
type CardBulkAction = "suspend" | "unsuspend" | "flag" | "move" | "delete" | "forget" | "add_tags" | "remove_tags";
interface CardBulkBody { ids: number[]; action: CardBulkAction; flag?: number; deck_id?: number; deck?: string; tags?: string[] }

interface CardStats {                          // Study Reader's statistics
  today: { reviews: number; minutes: number; missed: number; passed: number; new: number; pass_rate: number | null };
  counts: { new: number; learning: number; relearning: number; young: number; mature: number; suspended: number; total: number };
  calendar: { start: string; end: string; days: { date: string; count: number }[];
              streak: number; longest: number; studied: number; span: number; studied_pct: number | null };
  reviews: { date: string; first: number; missed: number; passed: number; minutes: number }[];   // the last 30 days
  forecast: { day: number; date: string; count: number }[];                                    // the next 30 days
  retention: Record<"today" | "week" | "month" | "year", Record<"young" | "mature" | "all", { passed: number; total: number; rate: number | null }>>;
  distributions: Record<"interval" | "stability" | "difficulty" | "retrievability", { label: string; count: number }[]>;
  estimated: { average_retrievability: number | null; remembered: number; scheduled: number };
  added: { date: string; count: number }[];
  settings: { desired_retention: number; custom_parameters: boolean; total_reviews: number; optimizable_reviews: number; min_optimize_reviews: number };
}

type RewardEvent = { id: number; at: number } & (       // at: Unix seconds of the attempt that earned it
  | { kind: "xp"; xp: number; combo: number; multiplier: number }
  | { kind: "level"; level: number; title: string; xp: number; into: number; need: number }
  | { kind: "combo"; combo: number; multiplier: number }
  | { kind: "milestone"; n: number }
  | { kind: "freeze"; freezes: number }
  | { kind: "freeze_spent"; day: string; freezes: number }
  | { kind: "goal"; goal: number }
  | { kind: "welcome"; days: number }
  | { kind: "achievement"; achievement: string; icon: string; name: string; desc: string });
interface Achievement { id: string; icon: string; name: string; desc: string; unlocked_at: number | null }
interface Rewards {
  enabled: boolean;                            // rewards.enabled: false hides them (they are still kept)
  level: number; title: string; xp: number; into: number; need: number;
  streak: number; longest_streak: number; freezes: number; max_freezes: number; freeze_every: number;
  at_risk: boolean;                            // a streak not yet kept today
  lapsed: boolean;
  today: number; goal: number; goal_met: boolean;          // attempts today, cards and concepts
  combo: number; multiplier: number;
  sitting: { attempts: number; xp: number; best_combo: number } | null;   // attempts without a 30-minute pause
  heat: { start: string; end: string; days: { date: string; count: number }[]; frozen: string[] };   // 18 weeks
  achievements: Achievement[];
  last_event_id: number;
  events: RewardEvent[];                       // after `since`
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/decks` | – | `CardDeck[]` (parents before children) |
| POST | `/api/decks` | `{ name }` | `CardDeck` (made with its parents; an existing name returns that deck) |
| PATCH | `/api/decks/{id}` | `{ name }` | `CardDeck`: renamed or moved (`A::B`) with its subdecks; onto an existing name it merges into that deck; 422 into itself |
| DELETE | `/api/decks/{id}` | – | `{ deleted_cards }`: the deck, its subdecks and all their cards |
| GET | `/api/cards` | query `q` (Anki search: `deck:` `tag:` `type:` `book:` `node:` `flag:` `is:new\|learn\|learned\|due\|suspended` `qid:` `gid:` `added:` `edited:` `rated:` `introduced:` `prop:ivl\|due\|reps\|lapses\|s\|d\|r` `re:`, `-`, `OR`, parentheses), `sort` (question, deck, type, due, interval, stability, difficulty, retrievability, reps, lapses, added, modified, reviewed, tags, book), `desc`, `offset`, `limit` (100, at most 1000), `CardScope` | `CardListPage`; 422 for a search that doesn't read |
| GET | `/api/cards/tags` | – | `string[]` |
| POST | `/api/cards` | `CardIn` | `{ group_id, cards: CardRow[] }` (one per blank or side); 422 for fields that make no card |
| GET | `/api/cards/{id}` | – | `CardDetail` |
| PATCH | `/api/cards/{id}` | `CardPatch` | `CardDetail`. An edit never deletes a reviewed card; a never-reviewed card whose blank or side the edit removes goes (409 if it was this one). A changed card loses its waiting new version |
| DELETE | `/api/cards/{id}` | – | `{ deleted: 1 }` (its reviews go too) |
| POST | `/api/cards/bulk` | `CardBulkBody` | `{ changed }` |
| GET | `/api/cards/scopes` | – | `CardScopes`: what a session can cover |
| GET | `/api/cards/practice/next` | `CardScope`, `skip` (cards not to show again yet unless nothing else is left: the one just answered), `exclude` (never: skipped this session) | `CardNext` |
| POST | `/api/cards/{id}/answer` | `CardAnswerBody` | `CardAnswerResult`; 409 for a self-rated card, or if `version` is neither the card nor its waiting version; 422 for an answer that can't be graded (nothing recorded) or no tap |
| POST | `/api/cards/{id}/reveal` | `{ version?, duration_ms? }` | `CardAnswerResult` with rating 1 (recorded) |
| POST | `/api/cards/reviews/{review_id}/rate` | `CardRateBody` | `CardRateResult` (the card's schedule replayed) |
| GET | `/api/cards/stats` | `CardScope` | `CardStats` |
| GET | `/api/rewards` | query `since` (an event id) | `Rewards` (counts every attempt recorded since it last looked: cards and concept work) |
| POST | `/api/rewards/finished` | `{ caught_up, quick }` | `Rewards` with the events it earned (practicing everything due meets the daily goal) |
| POST | `/api/media` | multipart `file` (PNG, JPEG, GIF, WebP, SVG, AVIF, BMP; 20 MB) | `{ name, url }`; fields refer to the image by `url` (`/api/media/<name>`, named by content) |
| GET | `/api/media/{name}` | – | the image (SVG is served sandboxed) |

The merged practice queue (`GET /api/practice/next`, concepts and cards) is built from
`cards.schedule.next_card(db, scope, when)` and `cards.schedule.counts(db, scope, when)`, which
take a `cards.store.Scope`.

Rewards (`rewards.py`) count XP for every attempt: card reviews made in practice or synced from a
phone, and concept attempts (`attempts`: problems, Reader stops, apprentice turns, missions; not
sealed tests, placement questions or the explanation after an answer). 10 XP an attempt, 5 more
for a card's first review or a concept's first attempt, times the combo multiplier (+0.1 every 5
attempts in a row without a two-minute pause, up to ×2). A streak freeze is earned every 7 streak
days (at most 2 held) and spent on a missed day. Reviews imported from another app count for the
streak and calendar but earn no XP; `rewards.set_baseline` adds another app's XP, days,
freezes and achievements.
