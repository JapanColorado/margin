# Margin HTTP API

Base path `/api`. JSON in, JSON out. Errors are `{"detail": "<message>"}` with a 4xx/5xx status.
Ids are integers. Timestamps are ISO-8601 UTC strings. `*_md` fields are Markdown with LaTeX
(`$inline$`, `$$display$$`).

The server enforces the design's hard rules; the client does not need to:

- **No answer before an attempt.** Exact values, explanations and solutions are only returned
  after an answer for that item has been committed (otherwise `403`).
- **Sealed items never leak.** Items with `sealed = 1` are only served by the sealed-test and
  diagnostic-check endpoints, and never with solutions.

## Types

```ts
type Confidence = 1 | 2 | 3;                 // low / medium / high — a single tap
type Verdict = "hit" | "near" | "miss";
type JobStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
type BuildStatus = "none" | "building" | "ready" | "error";
type Condition = "margin" | "baseline";    // a chapter's arm in the self-experiment: with Margin, or reading only
type EdgeType = "prerequisite" | "part_of" | "contrasts_with" | "confused_with";
type NodeKind = "concept" | "procedure" | "representation" | "condition";
type MasteryState = "unknown" | "cleared" | "borderline" | "not_mastered";

interface Citation {
  chunk_id: number; page: number | null; quote: string; section: string | null;
  unit_id: number | null; block: number | null;  // where the quote is in the Reader: the unit and the block it starts in
                                               // (anchors.place in the chunk's chapter, else the first block on its page);
                                               // null while the chapter has no units, and in an offline batch
}

interface AnswerSpec {                        // how to collect + display a numeric answer
  kind: "probability" | "number";             // probability => must lie in [0, 1]
  unit: string | null;                        // e.g. "dollars"; null for none
  hint: string | null;                        // e.g. "Fractions like 3/10 are fine."
}

interface ItemView {                          // an item WITHOUT its answer
  item_id: number;
  node_id: number | null;
  role: "variant" | "reader" | "diagnostic" | "sealed_test" | "sealed_check"
      | "recall" | "mission" | "apprentice";
  kind: "numeric" | "choice" | "free" | "graph";   // "free": free text, graded by a model against a rubric;
                                              // "graph": answered on the figure (see "Figures and graph questions")
  title: string | null;
  setup_md: string;                           // may be "" (recall prompts)
  question_md: string;
  answer: AnswerSpec | null;                  // numeric items
  options_md: string[] | null;                // choice items
  free: { seconds: number | null } | null;    // free items: a suggested time, or null
  figure: Figure | null;                      // a drawing shown with the question (any kind); always set for "graph"
  graph: GraphSpec | null;                    // graph items: how the learner answers on the figure
  book_figures: BookFigureRef[];              // the book's own figures the question names, shown above it
                                              // (see "The book's figures named in a question"); [] for none
  // What the in-app calculator may do while this item is answered. "arithmetic": numbers,
  // functions and variables, but no derivatives, integrals, sums, products or equation solving
  // (the item tests one of those). "none": no calculator. The author writes it with each problem; items stored
  // before the field existed, and material without it, are "full". Sealed items follow the
  // same rule. The calculator runs entirely in the page and never sees an answer.
  calculator: "none" | "arithmetic" | "full";
  book_id: number;                            // the item's book: the calculator keeps one history per book
  // Only from GET /api/items/{id} and /api/practice/next: the item's concept was placed by the
  // placement quiz and never taught, so the learner may mark it as not known
  // (POST /api/concepts/{node_id}/mark-unknown). Absent elsewhere and false in an offline batch.
  can_mark_unknown?: boolean;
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
graded answers from practice, review, recall and mission on surfaces not seen before, each node
being one card. Sealed tests and implicit credit to prerequisites are left out, as are nodes whose memory began with the diagnostic clearing them.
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

Editable keys: `auth.mode`, `server.token` (write-only), `chat.monthly_usd`, `limits.max_job_usd`, `limits.concurrency`,
`limits.transcribe`, `prepare.auto`, `prepare.ahead_units`, `prepare.max_usd_per_day`, `prepare.lookahead_days`, `prepare.formula_cards`,
`review.target_retention`, `review.stock`, `calibration.levels`, `session.minutes` (the daily
study time a new plan starts with), `diagnostic.time_budget_min`, `diagnostic.max_items`,
`apprentice.clean_share`, `apprentice.max_turns`, `stage0.target_concepts`,
`stage0.variants_per_concept`, `stage0.sealed_fraction`, `stage0.sealed_delays_days`, and `models.<role>` /
`effort.<role>` for each role. Bounds are in `config.FIELDS`. The file is edited in place with
tomlkit: untouched lines and every comment stay as written, and a changed line keeps its own
comment. The whole result is validated (`load_settings` on the new text) before it replaces the
file. The settings are then reloaded and the live model client takes them up (`llm.reload_settings`):
models, effort, limits and the auth mode apply to the next call, including calls of a job already
running. The API key is ANTHROPIC_API_KEY from the environment if it was set (even after
subscription mode removed it from the process, it is remembered), else the saved key. Chats use it
in either mode, passed to the `anthropic` client; builds only in api_key mode, through
`ClaudeAgentOptions.env`, never by putting a saved key into the server's own environment. A changed `server.token` comes back with a new cookie, so the browser that
changed it stays signed in (a removed token deletes the cookie).

## Books and builds

```ts
interface ChapterSummary {
  id: number; number: number | null; title: string;
  matter: boolean;                             // cover, contents, index ...: not a unit of study
  page_start: number; page_end: number;       // 1-based, inclusive
  condition: Condition | null;                 // its arm in a registered self-experiment, or null
  stage0: { status: BuildStatus | "queued"; n_concepts: number; n_items: number; n_rejected: number; };
                                               // "queued": in a chapter job that has not reached it yet
  graph: { status: BuildStatus; n_nodes: number; };
  study: { total_seconds: number; completed_at: string | null; };
  reading: { n_units: number; n_read: number; read: boolean; after: ChapterRef[] };
      // its sections (none until its text is prepared) and how many are read, in the Reader or marked read.
      // read: the chapter counts as read for the reading order: every section read or already known
      // (all its concepts known), or its reading complete. after: the chapters it comes after on the
      // map (Graph.chapters) that are not read yet; empty: open to read now. Always empty in a Read-only book
  placement: ChapterPlacement;
}
interface ChapterPlacement {                   // is this chapter in the placement quiz?
  status: "excluded" | "none" | "ready" | "taken";
      // excluded: never (see excluded_reason); none: no placement questions yet;
      // ready: has questions no finished quiz has used; taken: placed by a finished quiz
  excluded_reason: "experiment" | "matter" | null;
      // a chapter of a drafted or registered self-experiment, or front/back matter
  n_nodes_covered: number;                     // its concepts with a verified placement question
  topup: boolean;                              // offer a short quiz over this chapter (see topup_chapter_ids)
  check: boolean;                              // offer the placement check after Mark read (see check_chapter_ids)
}
interface Book {
  id: number; title: string; author: string | null; format: "pdf" | "epub" | "web";
      // web: a page fetched from its address ("Web books and read-aloud" below)
  source_url: string | null;                   // a web book's address
  mode: "study" | "read";
      // study: concept map, stops between the paragraphs, practice written just ahead of the
      // reading. read (Read only): the Reader, chats, notes and cards; units shown without
      // stops; no layout or authoring calls (only chapter detection for a PDF without bookmarks,
      // transcribing pages whose text layer cannot be trusted, and the narrator putting a table
      // or dense formula into words when it is read aloud). Textbooks start as study; books
      // imported from Study Reader and web books as read
  resume: { chapter_id: number | null; unit_id: number | null };
      // where reading picks up ("Continue reading"; learner/ahead.py::next_place), from the chapter read
      // last: the unit opened last while it is unread; once it is read, the next unread section of
      // its chapter (sections read or already known passed over); once that chapter is read, the
      // first open chapter (reading.after empty) not read yet after it in book order, else from the
      // book's start, at its first unread section (unit_id null: it has no sections yet). Nothing
      // opened: the chapter holding the page an imported book was left at if open, else as above
      // from the start. Everything read: where reading stopped
  last_read_at: string | null;
      // when the book was last read: the latest of a unit opened or finished in the Reader, a
      // note written on it, and a message sent in a chat on its text (not one started beside a
      // card or problem); notes and chats imported from Study Reader keep their own times. null:
      // never opened. The Library lists books by it, the one read last first
  n_pages: number; created_at: string;
  chapters: ChapterSummary[];
  graph: { status: BuildStatus; n_nodes: number; n_edges: number; };
      // status "ready" once every chapter worth mapping is mapped and none that could be linked
      // to the chapters before it is left unlinked; until then "none" with n_nodes > 0 (partly
      // mapped: chapters prepared one by one, or a chapter added to the map later)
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
      // empty until the quiz has been taken; never a chapter in check_chapter_ids
    check_chapter_ids: number[];
      // the placement check after Mark read: chapters the quiz may cover with concepts marked
      // read (nodes.marked_read_at) that nothing has shown known or not known yet (no answer on
      // them, no "not known" mark), every one of which has its placement questions (or was given
      // up on), and no quiz covering the chapter finished since it was marked; never while a job
      // may still write their questions. Offer one quiz over them (`chapter_ids`)
  };
  n_concepts_studied: number;                  // concepts with study evidence (not placement or unseen tests)
}
interface Job {
  id: number; kind: "chapter" | "graph" | "diagnostic_bank" | "structure" | "prepare" | "more" | "apprentice" | "mission" | "cards_draft" | "cards_import" | "experiment" | "render" | "mark_read";
                                               // "apprentice" / "mission": one written for a concept on first open;
                                               // "more": More practice for a concept or a section's concepts;
                                               // "mark_read": chapters marked read before they had sections (below)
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
| POST | `/api/books/{id}/mark-read` | `MarkReadBody` | `MarkReadReport` — marks sections read without reading them here: whole chapters, or sections (see below) |
| POST | `/api/books/{id}/mark-unread` | `MarkUnreadBody` | `MarkUnreadReport` — undoes it as far as is safe (see below) |
| POST | `/api/books/{id}/reset` | `{chapter_ids?: number[] \| null, dry_run?: boolean}` | `BookResetResult` — forgets the learner's progress on the whole book (`chapter_ids` absent or null) or on those chapters; keeps all material (see below). `dry_run: true` changes nothing and counts what would go. 404 for an unknown book; 422 for an empty list or a chapter not in the book. No confirmation token: the UI asks for typed confirmation |
| PUT | `/api/books/{id}/mode` | `{mode: "study" \| "read"}` | `{book: Book, job_id: number \| null}` — switches the book. To `read`: any prepare or More practice job of the book is cancelled; nothing written is deleted (the map, items and laid-out units are kept, unused, and come back with Study). To `study`: a prepare job starts from the unit being read (`job_id`), ignoring the daily budget. 422 for another value |
| PUT | `/api/books/{id}/title` | `{title}` | `Book` — renames the book (runs of spaces made one; 422 when empty or over 300 characters). The book is marked `renamed`, so Fetch a fresh copy of a web book keeps the new title instead of the page's |
| POST | `/api/books/{id}/build` | `{kind: "chapter"\|"graph"\|"diagnostic_bank"\|"structure", chapter_ids?: number[]}` | `{job_id}` — `kind: "structure"` finds the chapters of a book whose file has no bookmarks (one model call; 409 when it has chapters; a running one's id is returned); `kind: "chapter"` builds Stage 0 for each chapter id, then placement questions for those chapters; 409 for a chapter of a drafted experiment (registering prepares it) or a reading-only chapter of a running one; chapters already in a queued, running or paused chapter job are left out, and when none is left the existing job's id is returned instead of a new job; `graph` without `chapter_ids` covers the whole book; `diagnostic_bank` writes placement questions for every concept lacking one in the chapters the quiz may cover (409 when there is none) |
| PATCH | `/api/chapters/{id}` | `{title?, page_start?, page_end?, number?}` | `ChapterSummary` — fix a wrongly detected boundary |
| GET | `/api/jobs` | | `Job[]` newest first |
| GET | `/api/jobs/{id}` | | `Job` |
| POST | `/api/jobs/{id}/cancel` | | `Job` |
| POST | `/api/jobs/{id}/resume` | | `Job` — for paused, failed or cancelled jobs; finished work is kept |
| GET | `/api/books/{id}/pages/{n}/image` | | `image/png` render of PDF page `n` (404 for EPUB, and for a book whose file is not in the library) |
| GET | `/api/books/{id}/pages/{n}/place` | | `{unit_id: number \| null, block: number \| null}` — where page `n` (1-based) is in the Reader: the first block on it (a card's source page, shown like a citation); nulls when no unit holds it |
| GET | `/api/chunks/{id}` | | `{id, text_md, page_start, page_end, section}` |

### Resetting progress

```ts
interface BookResetResult {
  book_id: number;
  chapter_ids: number[] | null;                // as sent (duplicates dropped); null = the whole book
  dry_run: boolean;
  removed: {                                   // counts; with dry_run, what a reset would remove
    concepts: number;                          // learner states forgotten: concepts back to "not seen yet"
    answers: number;                           // answers removed (practice, reviews, reader stops,
                                               // placement and unseen-test answers, missions)
    sessions: number;                          // sessions removed (practice runs, placement, unseen test, apprentice)
    unseen_tests: number;                      // taken unseen tests whose results were cleared
    placement: number;                         // placement-quiz answers removed
    readings: number;                          // reader units marked unread again
    events: number;                            // learner-model evidence records removed
    grade_checks: number;                      // the learner's checks on model grades, removed with their answers
    placement_checks: number;                  // placement-check tests removed with the quiz that made them
    apprentice_turns: number;                  // turns of Flawed Apprentice exchanges removed
    apprentice_episodes: number;               // episodes marked unused again
    missions: number;                          // transfer missions marked unused again
  };
}
```

**Cleared**, for the concepts of the chosen chapters (or the whole book): the learner state and
every learner event of those concepts; `nodes.p_mastery`, `mastery_source`, `studied_at` and
`study_seconds`; each chapter's study time and `completed_at`; the reader units' `read_at`
and `read_seconds`; the used marks on apprentice episodes and missions. Answers go when they
were on one of those concepts' items or were evidence about one of them, so their problems count
as never seen (a review is a fresh surface again). **Kept**: the concept map, items, reader
layouts and stops, sealed test forms, apprentice episodes, missions, the plan, the experiment and
its units, and the learner's checks on the material (reports, edge reviews).
The fitted FSRS parameters and other settings, which are not per book, are kept too. Resetting
a unit of the self-experiment keeps its pairing and condition but clears its study time and
unseen-test results, so its efficiency is measured afresh (on questions already seen).

Nothing about another chapter's concepts changes, so replaying them gives the same state. A
session is removed once nothing of another chapter is left in it; one that still holds another
chapter's answers is kept. A chapter's unseen tests lose their results and are locked again;
they unlock when the chapter is next marked as studied (`study-complete`), with the same
questions, which the learner has seen. A test across chapters (a placement check) is cleared
only when every question in it is on the reset chapters; otherwise it keeps its record. A placement quiz loses its answers on the reset concepts and stops counting those
chapters as placed (they can be placed again by a top-up); a quiz with nothing else left is
removed with its placement check, and one in progress that covers a reset chapter is removed
outright. A whole-book reset removes every session, quiz and placement check of the book.

### Marking read and unread

```ts
interface MarkReadBody {
  chapter_ids?: number[] | null;               // whole chapters
  unit_ids?: number[] | null;                  // these sections
  dry_run?: boolean;                           // report only; nothing changes
}                                              // exactly one of chapter_ids and unit_ids
interface ChapterRef { id: number; number: number | null; title: string }
interface MarkReadReport {
  book_id: number; mode: "study" | "read"; dry_run: boolean;
  sections: number;                            // sections marked read now (those of chapters already cut)
  already_read: number;                        // sections in scope that were read already
  to_prepare: ChapterRef[];                    // chapters with no sections yet: the job `job_id` prepares their
                                               // text, cuts it (no model) and marks it read
  concepts: number;                            // Study: concepts that now count as studied (into Practice)
  unmapped: ChapterRef[];                      // Study: of to_prepare, chapters whose concepts are found first (a cartographer call each)
  completed: (ChapterRef & { test_days: number[] })[];
                                               // Study: chapters whose reading is marked complete (whole chapters, and
                                               // a chapter whose last unread sections these are); their unseen tests
                                               // open test_days after now
  practice: { concepts: number; chapters: number; minutes: number };
                                               // Study: practice still to be written in the background: concepts with no
                                               // practice problems, the chapters with anything to write, and a rough
                                               // model time (13 minutes a chapter, measured on the server)
  placement_check: boolean;                    // Study: concepts are newly marked read in a chapter the quiz may
                                               // cover, so a placement check is offered once their placement
                                               // questions are written (Book.diagnostic_bank.check_chapter_ids)
  left_out: ChapterRef[];                      // chapters of a running self-experiment: never marked
  job_id: number | null;                       // the mark_read job, when to_prepare is not empty
  prepare_job_id: number | null;               // otherwise the prepare job started (or joined), if any
}
interface MarkUnreadBody {
  chapter_ids?: number[] | null;               // whole chapters
  unit_ids?: number[] | null;                  // these sections
  dry_run?: boolean;
}                                              // exactly one of chapter_ids and unit_ids
interface MarkUnreadReport {
  book_id: number; mode: "study" | "read"; dry_run: boolean;
  sections: number;                            // sections no longer read
  concepts_out: number;                        // Study: concepts no longer studied (out of Practice)
  concepts_kept: number;                       // Study: concepts that stay studied: they have practice history
  reopened: ChapterRef[];                      // Study: chapters no longer complete; their unseen tests lock again
  tests_kept: ChapterRef[];                    // Study: chapters that stay complete: an unseen test of theirs was taken
  left_out: ChapterRef[];
}
```

**Mark read** does what finishing the sections in the Reader does, with no time counted: each
section's `read_at` (one already read keeps its time), and the concepts anchored to it count as
studied (`nodes.studied_at`), so in a Study book they wait in Practice and the prepare job writes
their practice where it is missing. A **whole chapter** in a Study book also counts every active
concept of it as studied (those anchored to no section too). In a Study book a chapter whose
every section is then read has its reading marked complete, as `POST
/api/chapters/{id}/study-complete` does (and as reading its last section in the Reader does): its
unseen tests open after their delay. In a Read-only book only the read marks matter (no Practice,
no unseen tests). A chapter with **no sections yet** (its text never prepared) goes to a job of
kind `mark_read`: it prepares the text (in a Study book with its concepts found by one
cartographer call where it has none; nothing is transcribed by the model and nothing is laid out
with stops), cuts the sections, marks them as above, then starts the prepare job. Otherwise the
prepare job is started (`prepare_job_id`; within `prepare.auto` and the daily budget), as a
finished section starts it. In a Study book the concepts that marking counts as studied are
recorded as marked read (`nodes.marked_read_at`; Mark unread clears it): the prepare job writes
their placement questions with the chapter's once-only material, and once those are written the
placement check is offered (`Book.diagnostic_bank.check_chapter_ids`, Today's
`placement_check`). The book's `last_read_at` moves to the time of marking, so it rises in
the Library (Mark unread takes that time away again with the marks). A dry run reports the same
counts and changes nothing.

**Mark unread** undoes it as far as is safe. The sections' `read_at` is cleared (their reading
time is kept). Their anchored concepts (for a whole chapter of a Study book, all its concepts) are
no longer studied, unless the learner has practice history on them (an answer on one of their
non-sealed questions, or a learning event other than the placement quiz's, an unseen test's or a
"not known" mark): those stay as they are, counted in `concepts_kept`. Nothing else of a concept is
touched. The chapters the sections belong to are no longer complete and their unseen tests not
taken lock again, unless one of them was taken (`tests_kept`). Practice questions already written,
the reading position and time spent are kept. It runs in one transaction, and its dry run is that
transaction rolled back, so the counts are exact.

Errors, both: 404 for an unknown book, or a section not in it; 422 unless exactly one of
`chapter_ids` and `unit_ids` is given, for an empty list, or a chapter not in the book; 409 when
everything asked for is in a running self-experiment (a chapter of one asked for with others is
left out, in `left_out`).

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

## Stage 0 — a chapter: its concepts and their practice problems

```ts
interface ConceptSummary {
  node_id: number; name: string; description: string; kind: NodeKind; order: number;
  ready: boolean;                              // has at least one verified practice problem
  n_variants: number;                          // verified, unsealed practice problems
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
| GET | `/api/items/{item_id}` | | `ItemView` — any unsealed item with role `variant` or `recall` |
| POST | `/api/items/{item_id}/answer` | `{session_id?: number, text?: string, choice_index?: number, graph?: GraphAnswer, unknown?: boolean, confidence: Confidence, latency_ms, context?: "practice"\|"review"\|"prove"}` | `AnswerResult` — roles `variant` and `recall`. Practice sends the `context` its entry was served with (`PracticeEntry.context`); it defaults to `practice` (a concept's first problems), and `prove` behaves as `review`. `session_id` is omitted in Practice: the server logs the answer under the day's ambient session for the item's book. For `free` items `text` is the answer and the call waits for the grader (a few seconds) |
| POST | `/api/attempts/{attempt_id}/spot-check` | `{agree: boolean, score?: number, note?: string}` | `{ok: true, score, learner: (LearnerView & {node_id: number}) \| null}` — the learner's check on a model-graded answer. `score` (0..1) is required when disagreeing or when the answer was `pending`; a changed outcome is replayed through the learner model and `learner` is the node's state afterwards (null when nothing changed, and always null for mission boundary answers, which are never evidence for the learner model) |
| POST | `/api/items/{item_id}/report` | `{reason: string, note?: string}` | `{ok: true}` — "report error": retires the item |

```ts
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

### Marking a chapter complete

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/chapters/{id}/study-complete` | | `ChapterSummary` — stamps `completed_at` and schedules the sealed tests (either arm of an experiment, or none) |

## Sealed tests

```ts
interface SealedTestSummary {
  id: number; kind: "chapter" | "diagnostic_check";
  book_id: number; book_title: string;
  chapter_id: number | null; chapter_title: string | null;
  experiment_id: number | null;                // the experiment it belongs to (running, or withdrawn
  condition: Condition | null;                 // after it was taken) and its chapter's arm there; null: ordinary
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
interface Graph { nodes: GraphNode[]; edges: GraphEdge[]; stats: { n_nodes: number; n_edges: number; by_type: Record<EdgeType, number> };
                  chapters: GraphChapter[]; }
interface GraphChapter {                        // every chapter of the book in reading order, front and back matter left out
  id: number;
  after: number[];                             // the chapters it comes after: the map's arrows into it (linked), else
                                               // the chapter before it in the book (for a numbered chapter the numbered
                                               // one before it; none for the first)
  linked: boolean;                             // after holds the map's arrows: of the earlier chapters its concepts need,
                                               // the two it needs most (two links or more each, where there are such),
                                               // less one reached through the other (learner/ahead.py::chapter_links)
}
interface NodeDetail { node: GraphNode; citations: Citation[]; edges_in: GraphEdge[]; edges_out: GraphEdge[];
                       unit_id: number | null;       // the reader unit that introduces it (null until the chapter's units exist)
                       can_mark_unknown: boolean;    // see POST /api/concepts/{node_id}/mark-unknown
                       marked_unknown: boolean;      // marked and not taught since: DELETE takes it back
                       n_practice: number;           // verified practice problems (Practice scoped to the concept)
                       more_job_id: number | null;   // More practice being written for it (POST /api/concepts/{id}/more)
                       apprentice: MaterialBrief;    // can "Argue with the apprentice" open (see Stage 3)
                       mission: MaterialBrief; }     // can "Try a mission" open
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
                                               // studied), which Today will not ask to read for; one placed
                                               // from 0.5 to 0.90 gets a two-question "prove" check first
}
```

A run covers the chapters the quiz may cover (never a chapter of a drafted or running
experiment, or front and back matter), or, with `chapter_ids`, a top-up over those chapters only.
A run with `chapter_ids` and no `max_items` asks at most 8 questions a chapter (and never more
than `diagnostic.max_items`). It also leaves out the concepts its chapters' answers have shown
already (an answer in the Reader or Practice, a "not known" mark): they are not asked about,
counted or placed. This is how the placement check after Mark read runs
(`Book.diagnostic_bank.check_chapter_ids`). Its verdict decides what Practice does with a
concept marked read and not answered since: known (0.90 or more) leaves "just read" and is
reviewed when its provisional memory comes due; borderline (0.5 to 0.90) gets the two-question
"prove" check; below that it is practised as just read. The first answer on it decides instead.
The model always spans the whole graph; a top-up also starts from the latest answer per concept
of the book's earlier finished runs, asks only about its own chapters, and on finish writes
estimates (and builds its placement check) only for them, so earlier placement of other chapters
is kept. Starting a run while another is running for the book sets the old one aside
(`abandoned`: no estimates written, its session closed); `next`, `answer` and `finish` on it
return 409.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/books/{id}/diagnostic` | `{time_budget_min?: number, max_items?: number, chapter_ids?: number[]}` | `DiagnosticProgress` — 400 for a chapter not in the book; 409 for a chapter of a drafted or running experiment or front/back matter, and when there are no placement questions to ask |
| GET | `/api/books/{id}/diagnostic/latest` | | `DiagnosticProgress \| null` — the newest run that was not set aside |
| GET | `/api/diagnostic/{run_id}/next` | | `{done: boolean, item: ItemView \| null, progress: DiagnosticProgress}` |
| POST | `/api/diagnostic/{run_id}/answer` | `{item_id, text?: string, choice_index?: number, graph?: GraphAnswer, dont_know?: boolean, confidence: Confidence, latency_ms}` | `{progress: DiagnosticProgress}` — deliberately no right/wrong feedback |
| POST | `/api/diagnostic/{run_id}/finish` | | `{progress: DiagnosticProgress, check_test_id: number \| null}` — writes mastery estimates to the graph (the run's concepts only); `check_test_id` is a sealed "diagnostic check" quiz over a sample of cleared nodes. It only measures how accurate the placement was: its result changes nothing about what is taught |

## Stage 2 — plan, Today, Practice

The learner model keeps three things per node, apart: **mastery** (knowledge tracing; never
decays by itself), **memory** (FSRS over the node's whole problem family: every review is a
surface the learner has not seen) and **transfer**. Sealed tests are measurement only: they are
logged and can set `transfer.verified`, but never move mastery or the schedule.

Today has two doors: **Read** (the next unit of a book, see "The Reader") and **Practice** (one
question at a time: due reviews, then problems on what was just read, then "prove it" pairs, then
new cards). Each book in progress has one line on Today with both: its next unit and ▶ for its
Practice. Nothing composes a session; the learner opens either door, as often as they like.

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
  minutes_left: number; review_minutes_per_session: number;   // per study day
  sessions_left: number;                       // study days left at daily_minutes (shown as "study days")
  date: string | null;                         // forecast completion date; null when nothing is left
  on_track: boolean | null;                    // against exam_date; null without one
}

interface TodayView {
  day: string;
  books: TodayBook[];                          // every book with text to read, most recently used first
  practice: PracticeCounts;                    // all of Practice: every book's concepts and every card
}
interface TodayBook {
  book_id: number; title: string;
  mode: "study" | "read";                      // read: no concepts (total 0) or generated practice; `practice` counts its cards
  read: TodayRead | null;                      // the unit Book.resume names (either mode); null when it names none
                                               // (everything read, or the next chapter has no sections yet)
  practice: PracticeCounts;
  concepts: { total: number; learned: number; mastered: number };
  plan: Plan;                                  // shown on the book's page (the concept map), not on Today
  placement_check: number[];                   // chapters marked read whose placement check is ready
                                               // (Book.diagnostic_bank.check_chapter_ids; [] for a Read-only book)
  stock: {                                     // what is still to be written just ahead of the reading (learner/ahead.py)
    review_needed: number;                     // concepts already met, coming due with too few unseen problems left
    units_needed: number;                      // the next units (the one being read, the ones after it) not laid out yet
    pools_needed: number;                      // their concepts with no practice problems yet
    text_needed: number;                       // chapters ahead whose text (and, for Study, concepts) is not prepared yet
    job_id: number | null;
    spent_today_usd: number; auto: boolean };  // all zero for a Read-only book except text_needed
}
interface TodayRead {                          // the Read door
  unit_id: number; unit_title: string;         // open with GET /api/reader/units/{unit_id}
  chapter_id: number; chapter_title: string; chapter_number: number | null;
  est_minutes: number; n_units: number;        // this unit's (n_units is 1)
  new_concepts: string[];                      // names of the concepts it introduces that are new to the learner
  prepared: boolean;                           // its stops are written (always true for a Read-only book)
}
interface MoreStarted { job_id: number; node_ids: number[] }
interface PracticeCounts {                     // the Practice door, and PracticeNext.counts
  due: number;                                 // concepts with a review due now
  practice: number;                            // concepts read and not yet known
  prove: number;                               // concepts the placement quiz left borderline (a two-question check),
                                               // also those marked read that it placed so
  extra: number;                               // with chapters or concepts chosen: their unanswered problems beyond the queue
  cards_due: number;                           // cards due today (learning ones due now)
  cards_new: number;                           // new cards that can be introduced today (cards.new_per_day less those introduced)
  cards_total: number;                         // cards in the scope, suspended ones included
  answered_today: number;                      // questions answered in Practice today in this scope: concept problems and cards
}

// A Practice scope: any union of these; none at all is everything. Decks (with their subdecks) and
// tags (a card section, Book::Chapter::Section, with the sections under it) hold cards only; books,
// chapters and concepts hold their concepts and the cards about them (a card is in a chapter when it
// is linked to one of its concepts, or, linked to none, when its page is in the chapter's range).
// Query: repeat each key, e.g. ?deck=3&chapter=12&chapter=13.
interface PracticeScope { decks?: number[]; books?: number[]; chapters?: number[]; tags?: string[]; nodes?: number[] }

interface PracticeNext {
  next: PracticeEntry | null;                  // null: nothing waiting in this scope
  counts: PracticeCounts;
  book_id: number | null;                      // the book, when the scope is some or all of one book's concepts (no decks or tags)
}
type PracticeEntry = PracticeItemEntry | PracticeCardEntry;
interface PracticeItemEntry {
  kind: "item";
  context: "practice" | "review" | "prove";    // send it back as the answer's `context`
  reason: "due" | "overconfident" | "shaky" | "new" | "borderline" | "extra";
  repeat: boolean;                             // seen before: no unseen surface was left in stock
  node_id: number; node_name: string; chapter_id: number;
  book_id?: number;                            // the concept's book (from /api/practice/next, and in an offline batch)
  item: ItemView;                              // with can_mark_unknown
}
interface PracticeCardEntry {
  kind: "card";
  reason: "due" | "new" | "ahead";             // ahead: a card in learning due within the next 20 minutes
  card: PracticeCard;                          // as in Cards below: answer with /api/cards/{id}/answer or /reveal
}

interface PracticeForecastDay { date: string; concepts: number; cards: number }   // practice days run from 4 am; today holds the overdue

interface PracticeScopes {                     // the Practice page's picker
  all: { due: number; new: number };           // everything
  decks: CardDeck[];                           // new: within today's allowance
  books: PracticeBookScope[];                  // books with concepts or cards
  new_left_today: number; new_per_day: number;
}
interface PracticeBookScope {
  id: number; title: string; due: number; new: number;
  chapters: PracticeChapterScope[];            // in reading order: those with concepts or cards
  sections: CardSection[];                     // card sections in no chapter (their first card's page is in none)
}
interface PracticeChapterScope {
  id: number; number: number | null; title: string;
  due: number;                                 // concepts waiting (due, just read, to confirm) and cards due
  new: number;                                 // new cards, within today's allowance
  sections: CardSection[];                     // the card sections whose first card's page is in the chapter
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/today` | | `TodayView` — every book whose text has been prepared for reading, with what to read next and what waits in Practice for it (each book's `practice` counts its concepts and the cards about it), its plan and stock, and all of Practice's counts. The coming week is `/api/practice/forecast` |
| GET | `/api/practice/next?deck=&book=&chapter=&tag=&node=` | | `PracticeNext` — the next question, concept problem or card, within a `PracticeScope` (none: everything; 404 for an id that does not exist). Order (`learner/practice.py`, plan 5.2): due work from either side, the least likely to be recalled first (a concept's recall chance against a card's retrievability); problems on concepts just read, most recently read first; "prove it" pairs on borderline placements; new cards, oldest first, within today's allowance; with chapters or concepts chosen, the rest of their unanswered problems; cards in learning due within 20 minutes. A concept is served at most once a day as a review (three times as practice, twice as proof), and the concept answered last is not served twice in a row while another waits in the same tier; the card answered last waits for any other question. Answer an item with `POST /api/items/{id}/answer` (no `session_id`, the entry's `context`), a card with `POST /api/cards/{id}/answer` or `/reveal`, then ask again. When a whole book's queue (the scope is that one book) runs out after answers today, a background `prepare` job may start (within the day's budget) |
| GET | `/api/practice/scopes` | | `PracticeScopes` — what the picker offers, with what is waiting in each |
| GET | `/api/practice/forecast?deck=&book=&chapter=&tag=&node=&days=` | | `PracticeForecastDay[]` — concepts and cards falling due on each of the next `days` (7; 1-90) practice days, within a scope |
| GET | `/api/books/{id}/plan` | | `Plan` |
| PUT | `/api/books/{id}/plan` | `{goal_chapter_ids?: number[], goal_node_ids?: number[], daily_minutes: number, days_per_week: number, exam_date?: string \| null}` | `Plan` — 422 outside 5-240 minutes or 1-7 days |
| POST | `/api/concepts/{node_id}/mark-unknown` | | `{node: GraphNode}` — the learner's correction of the placement quiz: "I do not know this". Allowed (`can_mark_unknown`) only for a concept the quiz placed, that no lesson has taught, and that is still treated as possibly known (it has a review schedule, or was placed at 0.5 or above); 409 otherwise. The concept goes back to "nothing known" (p 0.10, no memory, no review due), logged as a learner event with source `unknown` so a replay gives the same state; answers already given stay in the log. It is then read as a new concept, stays out of Practice until that reading, and a later placement quiz leaves it alone |
| DELETE | `/api/concepts/{node_id}/mark-unknown` | | `{node: GraphNode}` — takes the mark back, while no lesson has taught the concept since (`marked_unknown`); 409 otherwise. The `unknown` event is deleted and the concept's state replayed from the rest of its log, so the quiz's estimate, its review schedule and any answers given before or after the mark count again, and the concept can be marked again |
| POST | `/api/books/{id}/prepare` | `{unit_id?: number}` (optional) | `{job_id: number \| null}` — write upcoming material now (ignores the daily budget): what the next units need, with `unit_id` that unit and the one after it too (404 when it is not the book's), and review stock coming due. A Read-only book: the next chapters' text only |
| POST | `/api/concepts/{node_id}/more` | | `MoreStarted` — More practice: a small job (kind `more`, `params.node_id`) writes one more round of verified problems for the concept (its practice variants and tempting wrong answer if it has none yet, otherwise a fresh round of review stock), outside the daily budget. Asked again while it runs: the same job. 409 for a Read-only book. Poll `GET /api/jobs/{job_id}`, then practise the concept |
| POST | `/api/reader/units/{unit_id}/more` | | `MoreStarted` — the same for every concept the unit introduces (`params.unit_id`). 409 for a Read-only book or a unit that introduces no concept |
| GET | `/api/settings` | | `Settings` |
| PUT | `/api/settings` | any of `{timezone, push, interests, reminder_at}` | `Settings` — 422 for an unknown time zone, interests over 2000 characters (they are stored trimmed) or a reminder time that is not `HH:MM` (stored as `07:05`) |

```ts
interface Settings {
  timezone: string;                            // IANA name; "" = the server machine's zone
  push: boolean;                               // read-only: true while at least one device is subscribed.
                                               // Notifications are per device (subscribe / unsubscribe it)
  interests: string;                           // a few lines on the learner's work and interests; a mission
                                               // is set in a situation drawn from them
  reminder_at: string;                         // "HH:MM", local time of the daily reminder; "" (the default): off
  calibration_levels: [number, number, number]; // what confidence taps 1 / 2 / 3 stand for
  target_retention: number; prepare_auto: boolean;   // from config.toml; change them with PUT /api/config
}
```

Study time is credited as it is spent: reading by the Reader's `done`, apprentice turns by their
`seconds`, mission case answers and answers in Practice by their `latency_ms`.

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
}
```

| Method | Path | Returns |
|---|---|---|
| GET | `/api/books/{id}/memory` | `MemoryReport` |
| GET | `/api/calibration?book_id=` | `CalibrationLedger` |

## Stage 3 — opening the apprentice or a mission from a concept

Both open from a concept: the map's concept panel and the chapter page offer "Argue with the
apprentice" and "Try a mission" (`NodeDetail.apprentice` / `.mission` say whether each can be
had). One is written the first time it is asked for, by a job (kind `apprentice` or `mission`,
`params.node_id` the concept), so a concept nobody opens costs nothing.

```ts
interface MaterialBrief {
  available: boolean;                          // one exists, is being written, or can be written
  ready: boolean;                              // one exists: opening it is instant
  writing: boolean;                            // a job is writing one now
  reason: string | null;                       // why none can be had (available false)
}
interface OpenMaterial { id: number | null; job_id: number | null }
```

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/concepts/{node_id}/apprentice` | `{fresh?: boolean}` | `OpenMaterial` — `{id, job_id: null}`: the episode to open (the latest verified one, finished or not; with `fresh`, the latest one not yet started). Otherwise `{id: null, job_id}`: the job writing one (started now, or already running); poll `GET /api/jobs/{job_id}` and ask again once it is `done`. 409 with the reason when none can be had: the concept has no verified practice problems yet (an episode is built on one), or writing has failed the checks too often. Async: it may start a job |
| POST | `/api/concepts/{node_id}/mission` | `{fresh?: boolean}` | `OpenMaterial` — the same for the concept's transfer mission. The mission is set in situations drawn from `Settings.interests` when the learner has written any |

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
| POST | `/api/apprentice/{episode_id}/turn` | `{session_id?, flagged_steps: number[], no_bug: boolean, argument: string, confidence: Confidence, seconds: number}` | `ApprenticeTurnResult` — either flag at least one step with an argument of at least four words, or set `no_bug`. 422 otherwise; 409 once over; 503 if the referee is unreachable (the turn is not used up) |

Verdicts: `wrong_step` (that step is fine; the apprentice defends it), `not_convinced` (right
step, argument does not hold; it pushes back), `convinced` / `convinced_all` (it concedes),
`missed` (the learner said "no bug" but there was one: over), `false_alarm` (the learner attacked
a clean solution), `agreed_clean` (correctly accepted a clean solution; half credit after a false alarm).

`session_id`, here and on the mission endpoints, may be left out: the turn is logged under the
day's ambient session for the book.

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
| POST | `/api/missions/{id}/cases/{item_id}/answer` | `{session_id?, tool_index: number, text: string, confidence: Confidence, latency_ms}` | `MissionCaseResult & {learner: LearnerDelta \| null, mission: Mission}` — credit needs the right tool and the right number; 409 if already answered |
| POST | `/api/missions/{id}/boundary` | `{session_id?, text: string}` | `BoundaryResult` — 403 until both situations are answered; spot-check it like any free-text answer |

## Figures and graph questions

Any item may carry a `figure`: a drawing of the diagram the textbook itself draws for the
situation (a supply-and-demand cross, cost curves, a density, the graph of the book's equation).
The author writes it as `figure_js` (`function figure(params)`, returning the drawing below); the
verifier runs it in the sandbox (`sandbox/figure_core.js` validates and normalises it) and stores
the result, so the client receives data, never code, and draws it on a canvas.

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
offline `item` event) carries a `GraphAnswer`. Grading (`grading.py::graph_correct`, ported as
`lib/grading.ts::graphCorrect`): `regions` is right when the set of ids equals the key's set;
`point` and `curve` when the one id matches; `shift` when curve and direction both match; `place`
when the point is within 6 % of the plot of the target, each axis scaled by its range:
`hypot((x - tx) / (x.max - x.min), (y - ty) / (y.max - y.min)) <= 0.06`. A graph answer with
nothing marked is `422` in study and wrong in a test or the placement quiz.

Marks in a served figure carry neutral labels (letters) where a label would name the answer, and
the key is never in an `ItemView`: the target of a `place` question is not in the served figure
at all, and the moved curve of a `shift` question is only in `figure_after`. `GraphReveal` comes
back only with the graded answer (never for a sealed item), and in an offline batch only inside
`sealed`.

## The book's figures named in a question

A question may name a figure of the book ("Use the firm in panel a of Figure 9.2"). The learner
then sees the book's own picture of it above the question, wherever the question is shown
(Practice, the Reader, unseen tests, the placement quiz, offline practice):

```ts
interface BookFigureRef {
  unit_id: number;                             // the Reader figure block with that label:
  block: number;                               // its picture is GET /api/reader/units/{unit_id}/figures/{block}
  label: string;                               // "Figure 9.2"
}
```

The figure is part of the question, so an unseen-test question shows it too. The Verifier keeps
a question that names a figure only if the book has a picture of it (pipeline/bookfig.py; design
2.2). A Reader stop leaning on a figure the learner has just read past in the same unit carries no
link: the figure is above the stop already. The link is found again by its label when a chapter's
units were written since; one no longer found is left out.

## The Reader (new material is read in the book's own text)

A chapter is cut into **units** of one sitting (a numbered section, split at its subsections when
long). A unit is a list of **blocks**: one paragraph, heading, equation, table or figure of the
book each, exactly as printed. Nothing a model wrote is shown as reading: the model only labels
blocks (`role`) and places **stops** between them. Today's Read door ("Continue reading") opens
the next unit; finishing it (`POST /reader/units/{id}/done`) marks it read, which marks its
concepts as studied, so Practice then has problems on them.

Opening a unit makes it the book's reading position (`reader_units.opened_at`): if the unit, the
`prepare.ahead_units` unread units after it, or their concepts' practice pools are missing, a
background `prepare` job writes them (within the day's budget, with `prepare.auto`). A unit
reached before its stops are written is served as plain text with `writing: true` while a job is
writing it. A Read-only book's units are always served plain: no stops, no concepts, nothing
folded (`plain: true`), whatever was laid out while it was a Study book.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/chapters/{chapter_id}/reader` | – | `ReaderContents` (writes the units on first use; no model call). A chapter whose text has not been prepared yet (no chunks) starts a prepare job for it, ignoring the budget (`job_id`); open it again when that is done |
| GET | `/api/reader/units/{unit_id}` | – | `ReaderUnit` — and records the unit as the book's reading position, starting a prepare job when the next units' material is missing (see above) |
| GET | `/api/reader/units/{unit_id}/excerpt` | – | `ReaderExcerpt` — the unit's text as the Reader shows it, to read beside a citation, **without** recording a reading position or starting a job. 403 for a Study unit not reached yet (still `text`, never opened or read: what its stops will hold back is not known), as for a chat |
| GET | `/api/reader/units/{unit_id}/figures/{block}` | – | PNG: the book's own drawing for a figure block with `image: true`, cut from its PDF page; for a web book the image kept with it, as fetched (PNG, JPEG, GIF, WebP, SVG or AVIF, served with a sandboxing CSP) (404 otherwise) |
| POST | `/api/reader/items/{item_id}/answer` | `ReaderAnswerBody` | `{ result: ReaderResult; learner: LearnerNote \| null; unit: ReaderUnit \| null }` (404 unless the item is a reader question) |
| POST | `/api/reader/units/{unit_id}/done` | `{ seconds }` | `ReaderUnit` — marks it read and credits the time to its concepts; may start a background `prepare` job (within the day's budget) when the coming material is missing |

```ts
interface ReaderUnitSummary {
  id: number; chapter_id: number; ord: number; title: string;
  page_start: number | null; page_end: number | null; n_words: number;
  status: "text" | "ready";                    // text: the plain book text, not yet laid out (no stops)
  read_at: string | null; n_stops: number; est_minutes: number;
}
interface ReaderContents {
  chapter_id: number; book_id: number; title: string;
  plain: boolean;                              // a Read-only book's chapter: its units have no stops
  job_id: number | null;                       // no units yet: the job preparing the chapter's text
  experiment: boolean;                         // a chapter of a running self-experiment: never marked read or unread
  after: ChapterRef[];                         // as ChapterSummary.reading.after: not open yet while not empty
  units: (ReaderUnitSummary & {
    node_ids: number[];
    passed_over: boolean;                      // every concept in it is already known, so "Continue reading" skips it; it can still be read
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
  | { id: number; kind: "recall" | "predict" | "example"; after_block: number;
      reveal_to: number | null;                // predict: blocks after_block+1..reveal_to are "hidden" until answered
      node_id: number | null; item: ItemView; result: ReaderResult | null }
  | { id: number; kind: "ladder"; after_block: number; reveal_to: null; node_id: number | null;
      from_block: number;                      // the book's worked example is blocks from_block..after_block
      rungs: { title: string; setup_md: string; steps: LadderStep[] }[] };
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
  plain: boolean;                              // a Read-only book: the text alone (no stops, no concepts, no role "cut")
  writing: boolean;                            // status "text" and a prepare job is writing its stops now
  more_job_id: number | null;                  // More practice being written for its concepts (POST .../more)
  blocks: ReaderBlock[];
  figures_ahead: {                             // a figure the text names whose drawing the book printed past this
    after_block: number;                       // unit's end: show it after this block too, as the figure `block`
    unit_id: number;                           // (its picture: .../units/{unit_id}/figures/{block.i}) of the later
    block: ReaderBlock;                        // unit of the same chapter; never one a predict stop holds back there
  }[];
  figure_refs: {                               // the figure for each number the text names ("Figure 11.5", "Figures
    key: string;                               // 4.6 and 4.7"; key "11.5"), from anywhere in the book (this unit, its
    unit_id: number;                           // chapter, one with a picture, the nearest chapter first): tapping the
    block: ReaderBlock;                        // reference shows it. Left out: no such figure, or one a question not
  }[];                                         // yet answered holds back (here or in its own unit)
  stops: ReaderStop[];                         // sorted by after_block; show each right after that block
  concepts: { node_id: number; name: string; after_block: number }[];  // where each concept has been introduced
  prev_unit_id: number | null; next_unit_id: number | null;
}
interface ReaderExcerpt {                     // a unit's blocks alone: no stops, no concepts
  id: number; book_id: number; chapter_id: number; title: string; chapter_title: string;
  page_start: number | null; page_end: number | null; paged: boolean; plain: boolean;
  blocks: (ReaderBlock & { page?: number | null })[];  // as in ReaderUnit: a block a predict stop holds back is still
                                               // "hidden" (no text), here with its page
}
interface ReaderAnswerBody {
  session_id?: number;                         // left out: the day's ambient session for the book
  text?: string; choice_index?: number; graph?: GraphAnswer;
  confidence?: Confidence; latency_ms?: number;
  unknown?: boolean;                           // "I have no idea": an answer, counted wrong, with no note
}
```

The kinds of stop:

- `recall`: a question on what the blocks so far established.
- `predict`: asked just before the book states a result it has set up; the blocks that state it
  are withheld until the question is answered, then shown as the solution.
- `example`: after a worked example of the book, read in full, one new problem of the same
  structure, posed whole and answered as one question; its `solution_md` is the full working,
  step by step.
- `ladder` (no longer written; units read before December 2026 may still hold one, as may a unit
  whose sequence had a step answered): after a worked example, a faded sequence: problems of the
  same structure in which more of the working is left to the learner each time (the last step,
  then about half, then every step). The steps not asked for are shown worked. Each asked step is
  its own verified question; its working, and the next step's question, appear once it is answered.

Answers to reader questions are recorded with learner-event source `read` (they move the mastery
estimate, not the memory model: an answer given with the text in front of you is not a retrieval).

## Stage 4 — push notifications (the daily reminder), access token, offline practice

```ts
// Payload of a push message (JSON): never any content.
interface PushPing { kind: string; n: number; book_id: number | null; }   // "reminder" (book_id null) or "test"
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/push/key` | | `{public_key: string, n_devices: number}` — VAPID application server key (base64url) for `pushManager.subscribe` |
| POST | `/api/push/subscribe` | `{subscription: PushSubscriptionJSON}` | `{ok: true, n_devices}` |
| POST | `/api/push/unsubscribe` | `{endpoint: string}` | `{ok: true, n_devices}` |
| POST | `/api/push/test` | | `{sent: number, n_devices: number}` — send a test ping now |
| GET | `/api/push/due` | | `{due: {kind: string, slot: string, n: number, book_id: number \| null}[], next_at: string \| null}` — for a client that polls instead of receiving Web Push (the Android app): the slots whose time has come now, each with the count and book a push would carry (`n` 0: nothing waits, show nothing), and `next_at`, the UTC instant the next slot starts (null with no reminder set). Read-only: it sends and records nothing; the client shows each `slot` at most once. The one scheduled kind is `reminder` |
| GET | `/api/auth` | | `{required: boolean, ok: boolean}` — is a token configured, and does this client hold it |
| POST | `/api/auth` | `{token: string}` | `{ok: true, required}` and an HttpOnly cookie; 401 for a wrong token |
| GET | `/api/practice/offline-batch?deck=&book=&chapter=&tag=&node=&n=` | | `OfflineBatch` — Practice's questions in a scope (the same query as `/api/practice/next`), for answering without a connection; without `n` (1-300), a day's worth (below). Records nothing |
| POST | `/api/practice/offline-sync` | `{events: OfflineEvent[]}` (at most 2000) | `OfflineSyncResult` — the events replayed in the order given, each at its own time and once only (below) |

The daily reminder (plan decision 6) is the one ping sent on a schedule: once a day at
`Settings.reminder_at` (off by default), `{kind: "reminder", n, book_id: null}`, where `n` is what
Practice has waiting across everything (concepts due, just read or to confirm, cards due and new
within today's allowance). It is skipped on a day with nothing waiting, and once the day's practice
is done (the daily goal met, when rewards are on). The service worker shows "12 questions are
waiting in Practice", and a click opens `/practice` (`/today` for the test). Web Push needs HTTPS (or localhost) on the device. The Android
app (`android/`) does not use Web Push: it polls `/api/push/due` with the Bearer token at each
`next_at` and shows the same fixed texts itself.

When the server has `server.token` set, every `/api/*` call except `/api/auth` returns `401`
without it (cookie from `POST /api/auth`, or `Authorization: Bearer`). The client should catch
401, ask for the token once, POST it, and retry.

```ts
interface OfflineBatch {
  generated_at: string;
  scope: { decks: number[]; books: number[]; chapters: number[]; tags: string[]; nodes: number[] };
  calibration_levels: [number, number, number];
  batch: OfflineBatchEntry[];                  // in the order Practice would serve them if every answer were
                                               // right (learner/practice.py batch); no question twice
  media: string[];                             // for the page to keep: /api/media/... its cards show, and
                                               // /api/reader/units/.../figures/... its questions' book figures
}
type OfflineBatchEntry = (PracticeItemEntry & { book_id: number; sealed: string })
                       | (PracticeCardEntry & { sealed: string });
// `sealed` is base64(JSON). It exists so the phone can grade without the server; it is encoded,
// not encrypted. Decode it only after the attempt has been recorded on the device.
//   an item: { kind, solution_md, citations, exact?, integer?, correct_index?, points?, graph?,
//              mistakes?: {option, value, why_md}[] }   (numeric, choice; option is a DISPLAY index)
//              (graph: GraphReveal, for kind "graph"; points: the rubric, for kind "free")
//   a card:  { type, ...CardShownAnswer, tolerance? (calculation), points? (short_answer) }

// Everything done on the device, in the order it happened, each with an id the device made.
type OfflineEvent = { id: string; ts: string } & (            // ts: when, on the device (ISO, with its zone)
  | { kind: "item"; item_id: number; text?: string; choice_index?: number; graph?: GraphAnswer;
      confidence?: Confidence; latency_ms?: number; context?: "practice" | "review" | "prove";
      unknown?: boolean }                                       // an answer to a concept problem
  | { kind: "card"; card_id: number; version?: string;
      response: CardResponse | null;                            // null: revealed (Show answer)
      confidence?: Confidence; verdict?: CardVerdict; rating?: CardRating; duration_ms?: number }
  | { kind: "rate"; of: string; rating?: CardRating; verdict?: CardVerdict }   // of: the card event's id
  | { kind: "score"; of: string; score: number }               // own score for a written answer (of: its item event)
);
interface OfflineSyncResult {
  events: {                                    // one per event, in order
    id: string; kind: OfflineEvent["kind"]; ok: boolean;
    duplicate: boolean;                        // applied by an earlier sync: nothing done twice
    error?: string;                            // ok false: it can never be applied (its question is gone)
    item_id?, attempt_id?, correct?, score?, points?, feedback_md?, pending?;     // item: as POST /items/{id}/answer
    card_id?, review_id?, rating?, verdict?, grade?;                              // card, rate
    self_score?: number; self_graded?: boolean;                                   // score: whether the learner's stands
  }[];
  rewards: RewardEvent[];                      // what the synced answers earned
}
```

How the sync replays (`api/offline.py`):

- Every event id is applied once (`offline_events`); one sent again comes back `duplicate` with
  what the first sync answered, and changes nothing. An event that cannot be applied (its question
  or card is gone) is `ok: false` and kept as applied. The device drops every event answered for.
- `item`: through the same code as a live answer, at the event's time (a time ahead of the
  server's clock is taken as now), under a session of kind `offline` (one per book per local day).
  A written answer is graded now. An answer older than something already in the concept's
  history is put in its place: the concept is replayed in time order (`rebuild_node`).
- `card`: recorded at its time with the verdict and rating the device showed (`cards/schedule.py`
  puts a review older than the card's last in its place and replays the card, `rebuild_card`).
  A short answer the learner rated on the device (a `rate` event for it in the same sync) keeps
  that rating and is not graded; one left unrated is graded now, its rating following from the
  verdict and the confidence tap.
- `rate`: as `POST /api/cards/reviews/{id}/rate` on the card event's review.
- `score`: the learner's own score for a written answer stands only if the grader could not mark
  it during the sync either (as the spot-check does online).
- Rewards are counted from the synced attempts at their own times (`rewards.catch_up`): XP as
  online, a combo of their own when they are older than the live one, and a streak freeze spent
  on a day they turn out to cover is given back.

A typed numeric answer (`util.parse_number`, ported as `lib/grading.ts::parseNumber`) is read
with the calculator's own language (`margin.calc`, ported as `web/src/calc/`): a decimal, a
fraction, a percentage or an expression with `+ - * / ^ %` (mod) `!`, parentheses, the constants
`pi`, `e`, `tau` and `inf`, and every calculator function (`sqrt cbrt exp ln log log2 abs floor
ceil round sin cos tan asin acos atan sinh … factorial comb perm gcd lcm hypot min max`).
Currency signs and thousands separators (`$1,250`) are dropped. Angles are in radians; `log` is
base 10 and `ln` natural. What an answer cannot hold: the calculator's state (`ans`, variables,
functions) and the forms that do a question's work (`diff`, `integral`, `sum`, `prod`, `solve`).
At most 200 characters. The UI types numeric answers in a MathLive field and sends the plain
expression it converts to (`1/4` for a stacked fraction), so the server always receives text.
`tests/test_calc_parity.py` holds the two readers to the same results.

Offline grading rules (the same as `grading.py` and `cards/grading.py`): a numeric answer is
right if within 2 % of `exact`, or equal to `exact` rounded to 2, 3 or 4 significant figures;
`integer` answers must be exact. A calculation card is right within its `tolerance` (none: 1 % of
the answer). A card's rating follows from the verdict and the confidence tap as online (wrong:
Missed; right at 1 / 2 / 3: Shaky / Got it / Easy). Written answers cannot be graded offline:
a concept problem's shows the model answer and its points, the learner scores it, and the real
grade comes from the sync; a short-answer card shows its answer and points and the learner rates it.

## The self-experiment

On any book: matched pairs of chapters, one read with Margin (stops, then practice), one reading
only (the Reader with stops and practice off), compared on unseen tests at +1, +7 and +28 days
(design.md 2.7). A book has one drafted or registered experiment at a time; withdrawn ones are
kept as the record.

```ts
type ExperimentStatus = "draft" | "registered" | "withdrawn";
interface Experiment {
  id: number; book_id: number; book_title: string; name: string;
  status: ExperimentStatus;
  prereg_md: string;                           // editable while draft; frozen at registration
  prereg_sha: string | null; registered_at: string | null; withdrawn_at: string | null;
  seed: number | null;                         // shown only after registration
  delays: number[];                            // [1, 7, 28]
  primary_delay: number;                       // 28
  units: ExperimentUnitView[];
  pairs: { pair_no: number; speedup: Record<string, number | null> }[];      // keyed by delay
  summary: {
    by_delay: Record<string, { n_pairs: number; speedup: number | null; ci_low: number | null; ci_high: number | null }>;   // geometric mean over pairs, bootstrap 95 %
    kill_rule: { status: "not_registered" | "pending" | "too_early" | "met" | "not_met" | "withdrawn"; text: string;
                 threshold: number; weeks: number; weeks_elapsed: number | null };
    excluded: string[];
  };
  job_ids?: number[];                          // only in the response to register
}
interface ExperimentUnitView {
  chapter_id: number; title: string; number: number | null;
  pair_no: number; condition: Condition | null;          // null until registered
  stage0_status: BuildStatus;
  prepared: boolean;                                     // registered, and its text, sections and unseen tests are ready
  study_seconds: number; completed_at: string | null;   // withdrawn: as they stood then
  n_concepts: number; minutes_per_concept: number | null;
  tests: (SealedTestSummary & { delay_days: number })[]; // withdrawn: those taken by then
  efficiency: Record<string, number>;                    // sealed score per study hour, by delay
}
interface ExperimentBrief {
  id: number; book_id: number; book_title: string; name: string; status: ExperimentStatus;
  created_at: string; registered_at: string | null; withdrawn_at: string | null; n_pairs: number;
}
interface BookExperiments {
  book_id: number; book_title: string; mode: BookMode;
  current: Experiment | null;                  // its draft or registered experiment
  past: ExperimentBrief[];                     // withdrawn, newest first
  chapters: { id: number; number: number | null; title: string; problem: string | null }[];
      // front and back matter left out; problem: why it cannot join an experiment (opened, read or
      // studied; has unseen tests of its own; concepts already met; in another experiment), or null
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/experiments` | | `ExperimentBrief[]` — every experiment, newest first |
| GET | `/api/books/{id}/experiment` | | `BookExperiments` |
| POST | `/api/books/{id}/experiment` | `{name: string, pairs: number[][]}` | `Experiment` (draft) — pairs of chapter ids, each with no `problem`; 422 otherwise, 409 if the book has a draft or registered one |
| PUT | `/api/experiments/{id}` | `{name?, prereg_md?, pairs?}` | `Experiment` — draft only (409 once registered); new pairs without `prereg_md` write the text afresh |
| DELETE | `/api/experiments/{id}` | | `{ok: true}` — draft only (409: withdraw a registered one) |
| POST | `/api/experiments/{id}/register` | | `Experiment` with `job_ids` — freezes the text (hash + time), THEN randomises each pair, then starts one job (kind `experiment`) that prepares what each chapter needs, the same for both arms: text and sections, concepts, sealed forms at +1, +7 and +28 days |
| POST | `/api/experiments/{id}/withdraw` | | `Experiment` (withdrawn) — kept as the record; its untaken unseen tests are deleted but for each chapter's ordinary one (+7), which takes in their questions; its chapters become ordinary; a job still preparing it is cancelled; idempotent; 409 for a draft |
| GET | `/api/experiments/{id}` | | `Experiment` |

Chapters with Margin are then studied through Today's two doors; reading-only chapters in the
Reader, where they show no stops, and Today, Practice and generation just ahead leave them out.
The Reader's time is study time for both. Each is marked complete on its chapter page, which
starts the clock on its three sealed tests.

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
  question: string; answer: string;            // plain text of the first field, and of the answer: one line, each formula as \(…\) whatever its delimiters
  tags: string[]; state: CardState; due: string | null;
  interval_days: number | null; stability: number | null; difficulty: number | null; retrievability: number | null;
  reps: number; lapses: number; suspended: boolean; flag: number;        // flag 0 none, 1-7 Anki's colours
  varied: boolean;                             // a verified new version is waiting
  varies: boolean | null;
  created_at: string; updated_at: string; source_ref: string | null;     // source_ref: what an importer made it from
  reported: boolean;                           // an open error report (Questions below); found with is:reported
  last_review: string | null;                  // when it was last practised (the Last attempt column)
}
interface CardReview {
  id: number; rating: CardRating; confidence: Confidence | null; verdict: CardVerdict | null;
  source: "practice" | "offline" | "import"; reviewed_at: string; duration_ms: number; was_new: boolean;
}
interface CardDetail extends CardRow {         // the editor
  fields: CardFields; data: Record<string, unknown>;      // data: what practice shows of the card as written
  variant: Record<string, unknown> | null;     // the new version practice will show
  siblings: number[]; media: string[]; reviews: CardReview[];
  reports: CardReport[];                       // open error reports, oldest first (Questions below)
  rewritten_at: string | null;                 // when Improve with Claude last rewrote it (undo-rewrite puts it back)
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
type CardBulkAction = "suspend" | "unsuspend" | "flag" | "move" | "delete" | "forget" | "set_due" | "add_tags" | "remove_tags";
interface CardBulkBody {
  ids: number[]; action: CardBulkAction; flag?: number; deck_id?: number; deck?: string; tags?: string[];
  days_from?: number; days_to?: number;        // set_due: due in days_from days (0 today), or spread at random over days_from..days_to
}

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

interface CardFsrs {
  custom: boolean;                             // fitted or imported weights in use (else FSRS's defaults)
  parameters: number[];                        // FSRS-6's 21 weights
  optimizable_reviews: number;                 // reviews of cards after their first: what a fit learns from
  min_optimize_reviews: number;                // fitting is refused below this (400)
  can_optimize: boolean;                       // the optimiser (PyTorch) is installed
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
| DELETE | `/api/decks/{id}` | – | `{ deleted_cards: 0 }`: the deck and its subdecks, only when none of them holds a card; 409 otherwise (move or delete the cards first) |
| GET | `/api/cards` | query `q` (Anki search: `deck:` `tag:` `type:` `book:` `node:` `flag:` `is:new\|learn\|learned\|due\|suspended\|reported` `qid:` `gid:` `added:` `edited:` `rated:` `introduced:` `prop:ivl\|due\|reps\|lapses\|s\|d\|r` `re:`, `-`, `OR`, parentheses), `sort` (question, deck, type, due, interval, stability, difficulty, retrievability, reps, lapses, added, modified, reviewed, tags, book), `desc`, `offset`, `limit` (100, at most 1000), `CardScope` | `CardListPage`; 422 for a search that doesn't read |
| GET | `/api/cards/tags` | – | `string[]` |
| POST | `/api/cards` | `CardIn` | `{ group_id, cards: CardRow[] }` (one per blank or side); 422 for fields that make no card |
| GET | `/api/cards/{id}` | – | `CardDetail` |
| PATCH | `/api/cards/{id}` | `CardPatch` | `CardDetail`. An edit never deletes a reviewed card; a never-reviewed card whose blank or side the edit removes goes (409 if it was this one). A changed card loses its waiting new version |
| DELETE | `/api/cards/{id}` | – | `{ deleted: 1 }` (its reviews go too) |
| GET | `/api/cards/ids` | `q`, `sort`, `desc`, `CardScope` as for `/api/cards` | `{ ids: number[] }`: every card the search finds, in order (the browser's "select all" across pages) |
| POST | `/api/cards/bulk` | `CardBulkBody` | `{ changed }`. `forget` makes cards new again and `set_due` moves a learned card's due day (new cards stay new, and are not counted); both keep the reviews and are logged in `card_reschedules`, so replaying a card (`rebuild_card`, a corrected rating) keeps them; 422 for `set_due` without days or with `days_to` < `days_from` |
| GET | `/api/cards/scopes` | – | `CardScopes`: what a session can cover |
| GET | `/api/cards/practice/next` | `CardScope`, `skip` (cards not to show again yet unless nothing else is left: the one just answered), `exclude` (never: skipped this session) | `CardNext` |
| POST | `/api/cards/{id}/answer` | `CardAnswerBody` | `CardAnswerResult`; 409 for a self-rated card, or if `version` is neither the card nor its waiting version; 422 for an answer that can't be graded (nothing recorded) or no tap |
| POST | `/api/cards/{id}/reveal` | `{ version?, duration_ms? }` | `CardAnswerResult` with rating 1 (recorded) |
| POST | `/api/cards/reviews/{review_id}/rate` | `CardRateBody` | `CardRateResult` (the card's schedule replayed) |
| GET | `/api/cards/stats` | `CardScope` | `CardStats` |
| GET | `/api/cards/fsrs` | – | `CardFsrs`: the weights cards are scheduled with |
| POST | `/api/cards/fsrs/optimize` | – | `CardFsrs & { changed }`: FSRS fitted to the card reviews (off the event loop; seconds to minutes) and used from now on, cards keeping their memory state; 409 below `min_optimize_reviews` or without PyTorch (`can_optimize`), 500 if the fit fails |
| POST | `/api/cards/fsrs/reset` | – | `CardFsrs & { changed }`: back to FSRS's defaults |
| GET | `/api/rewards` | query `since` (an event id) | `Rewards` (counts every attempt recorded since it last looked: cards and concept work) |
| POST | `/api/rewards/finished` | `{ caught_up, quick }` | `Rewards` with the events it earned (practicing everything due meets the daily goal) |
| POST | `/api/media` | multipart `file` (PNG, JPEG, GIF, WebP, SVG, AVIF, BMP; 20 MB) | `{ name, url }`; fields refer to the image by `url` (`/api/media/<name>`, named by content) |
| GET | `/api/media/{name}` | – | the image (SVG is served sandboxed) |

Practice uses the merged queue (`GET /api/practice/next`, `/api/practice/scopes`, concepts and
cards, in Stage 2 above); `/api/cards/practice/next` and `/api/cards/scopes` are the cards' side
alone (the scheduler's own order, `cards.schedule.next_card`).

Rewards (`rewards.py`) count XP for every attempt: card reviews made in practice or synced from a
phone, and concept attempts (`attempts`: problems, Reader stops, apprentice turns, missions; not
sealed tests, placement questions or the explanation after an answer). 10 XP an attempt, 5 more
for a card's first review or a concept's first attempt, times the combo multiplier (+0.1 every 5
attempts in a row without a two-minute pause, up to ×2). A streak freeze is earned every 7 streak
days (at most 2 held) and spent on a missed day. Reviews imported from another app count for the
streak and calendar but earn no XP; `rewards.set_baseline` adds another app's XP, days,
freezes and achievements.

## Chats and notes (beside the Reader and Practice)

Conversations with Claude about the book (`chat.py`, `api/chat.py`), the Reader's highlights, and
notes on passages (`notes.py`). A chat belongs to a book (and to the chapter it was started in), to
a card or problem it was started beside in Practice, or to nothing. Replies are written by the
`chat` role (Settings, "Chats"); titles by `titler`. Nothing a chat writes enters practice.

How a message reaches Claude: on the Messages API (`llm.ChatAPI`, the `anthropic` SDK) with the
API key, in either auth mode. Each request carries the reply instructions and the chat's base (a
chapter's text from its Reader units, with page markers and every passage a predict stop holds
back left out, and the book's contents with each chapter's concepts; for a chat with no chapter
the book's contents only; for one with no book nothing), cached for an hour, then the chat's
transcript from the database. A chat keeps its base byte for byte; a new chat takes the
chapter's latest base while it is warm (used within the hour), even when reading has moved past
it, and its first message carries every section reached since that the base lacks. A new base is
written only when there is none, the latest has gone unused for over an hour, or what was reached
since is more than half its chapter text. What went with a message (passages, the practice
question, newly unlocked passages, sections reached since the base was written) is stored with
it and sent again unchanged in later turns. Regenerate and edit send the transcript cut before the reply.
Chats imported from Study Reader continue the same way.

The rules of the rest of the API hold:

- **No answer before an attempt.** A message sent with a practice `question` carries, until the
  page says it has been answered **and** an attempt for it is recorded (an `attempts` row with
  `phase = 'answer'`; for a card, a review), only what practice shows of it. After, its answer,
  explanation or solution and the learner's answer.
- **Unseen tests are never discussed.** A chat about a sealed item or a placement question is a
  `403`, as is a message that carries one.
- **Held-back passages stay held back.** No base holds the blocks a predict stop keeps back; once
  the stop is answered they are sent with the next message of each chat on the chapter. A figure
  inside a held-back passage cannot be asked about (`403`).
- **Sections not reached stay out.** In a Study book a section still plain text that has not been
  opened or read is in no base (its stops are not written yet). Once reached, it goes as the
  learner sees it, once per chat: with a new chat's first message, or in a chat that has begun
  with the next message sent from it (`unit_id`, or a passage in it).
  A Read-only book's chapters hold nothing back.

A reply runs on the server whatever the connection does. `POST .../messages`, `.../regenerate` and
`.../edit` answer with **server-sent events** (`text/event-stream`), each `data:` line one
`ChatEvent`; `GET .../stream` follows the reply on its way from its beginning (a page that left and
came back), or sends only `end`. A comment line every 15 s keeps a quiet connection open. A
second message while a reply is on its way is a `409`.

```ts
interface ChatPassage {                        // what a message quoted
  id: number;
  kind: "text" | "image" | "figure";           // image: imported screenshots; figure: a Reader figure
  quote: string;                               // text: the passage (formulas as $TeX$); figure: its label
  page: number | null;                         // 1-based, for display
  unit_id: number | null;                      // placed in the Reader (anchors.py); null: unplaced
  start_block: number | null; start_offset: number | null;
  end_block: number | null; end_offset: number | null;   // offsets into the blocks' Markdown
  image_url: string | null;                    // image and figure
}
interface ChatQuestion { card_id?: number; item_id?: number; answered: boolean;   // the practice question sent with a message
  version?: string }                           // a card: the version practice showed (its `version`)
interface ChatMessage {
  id: number; role: "user" | "assistant" | "error"; text: string;
  stopped: boolean;                            // a reply stopped partway: text is what arrived
  created_at: string; passages: ChatPassage[]; question: ChatQuestion | null;
}
interface ChatSummary {
  id: number; book_id: number | null; book_title: string | null; chapter_id: number | null; chapter_title: string | null;
  card_id: number | null; item_id: number | null;   // started beside this card or problem
  title: string; model: string;                // "": the default (models.chat)
  throwaway: boolean;                          // deleted when left, unless saved
  imported: boolean;                           // brought over from Study Reader
  n_messages: number;
  context: "chapter" | "book" | "none";        // what Claude has been given of the book
  streaming: boolean;                          // a reply is on its way
  created_at: string; updated_at: string;
}
interface ChatDetail extends ChatSummary {
  messages: ChatMessage[];
  reply: { text: string } | null;              // the reply on its way, so far
}
interface ChatPassageIn {                      // a passage chosen in the Reader
  kind: "text" | "figure"; unit_id: number;
  quote?: string; context_before?: string; context_after?: string; page?: number | null;   // text
  block?: number;                              // figure
}
type ChatEvent =
  | { type: "user"; message: ChatMessage }     // the message as stored (first)
  | { type: "delta"; text: string }
  | { type: "done" | "stopped"; message: ChatMessage }
  | { type: "error"; message: ChatMessage; reason: ChatErrorReason; resets_at: string | null }
                                               // the error, saved in the chat; resets_at: when a limit lifts, if known
  | { type: "title"; title: string }           // after the first reply
  | { type: "end" };
type ChatErrorReason =
  | "key"         // no API key: chats need one (Settings, the Claude tab, or ANTHROPIC_API_KEY)
  | "limit"       // this month's chats reached [chat] monthly_usd: refused before any request
  | "auth"        // the API refused the key (401)
  | "credits"     // the key's organization has no credit left (its monthly credits spent)
  | "spend_cap"   // the organization's monthly spend limit
  | "rate_limit"  // 429; resets_at from retry-after
  | "overloaded"  // 529, a 5xx, or an error event in the stream
  | "connection" | "refusal" | "permission" | "model" | "forbidden" | "failed";
interface ChatUsage {                          // chats on the API this calendar month (the learner's time zone)
  has_key: boolean; key_source: "env" | "stored" | null;
  spent_usd: number; limit_usd: number;        // replies and titles; limit: [chat] monthly_usd
  resets_at: string;                           // when the month turns (UTC)
  over: boolean;                               // reached: new messages are refused
}
interface ChatMark { id: number; chat_id: number; chat_title: string; quote: string;
  start_block: number | null; start_offset: number | null; end_block: number | null; end_offset: number | null }
interface Note {
  id: number; book_id: number | null; body: string;   // Markdown with $math$
  quote: string; page: number | null;
  unit_id: number | null; start_block: number | null; start_offset: number | null; end_block: number | null; end_offset: number | null;
  unit_title: string | null; chapter_id: number | null; chapter_title: string | null;
  created_at: string; updated_at: string;
}
```

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/chats` | query `book_id` \| `card_id` \| `item_id` (none: all) | `{ chats: ChatSummary[] }`: kept chats (not throwaway), newest first |
| GET | `/api/chats/usage` | – | `ChatUsage`: whether chats have a key, and this month's spend against the limit |
| POST | `/api/chats` | `{ book_id?, unit_id?, chapter_id?, card_id?, item_id?, title?, model?, throwaway? }` | `ChatDetail`. `unit_id` sets the book and chapter; `card_id` the card's book (and the chapter of its page); `item_id` the problem's. 403 for an unseen-test or placement question |
| GET | `/api/chats/{id}` | – | `ChatDetail` |
| PATCH | `/api/chats/{id}` | `{ title?, throwaway?, model? }` | `ChatDetail`. `throwaway: false` keeps a throwaway chat (and names it); a title set by hand is never replaced |
| DELETE | `/api/chats/{id}` | – | `{ deleted: true }`: the chat and its messages (stopping a reply on its way) |
| POST | `/api/chats/{id}/messages` | `{ text, passages?: ChatPassageIn[], question?: ChatQuestion, unit_id?: number }` | event stream. `unit_id`: the section the Reader has open; one the chat's base lacks that the learner has reached goes with the message, once (as does a passage's section). Empty `text` with a passage asks "Explain this."; 422 for neither, or a passage too short; 403 for a sealed question or a held-back figure; 409 while a reply is on its way. With no API key, or the month's limit reached, the message is kept and the reply is an `error` at once (reason `key` or `limit`), with no request made |
| GET | `/api/chats/{id}/stream` | – | event stream of the reply on its way (only `end` if none) |
| POST | `/api/chats/{id}/stop` | – | `{ stopped }`: the request is cancelled and what arrived is kept as a reply marked `stopped`; it stays in the transcript, and the next message says it was stopped |
| POST | `/api/chats/{id}/messages/{message_id}/regenerate` | – | event stream: the reply (or error) asked for again; it and every message after it are replaced. 422 for a message of the learner's |
| POST | `/api/chats/{id}/messages/{message_id}/edit` | `{ text, passages?, question?, unit_id?, remove_passages?: number[] }` | event stream: the learner's message changed and asked again; the messages after it are replaced |
| GET | `/api/reader/units/{unit_id}/marks` | – | `{ unit_id, passages: ChatMark[], notes: Note[] }`: what to highlight in a unit |
| GET | `/api/books/{book_id}/notes` | – | `{ book_id, title, notes: Note[] (reading order), unplaced: Note[] (by page) }` |
| GET | `/api/books/{book_id}/notes/export` | – | the notes as a Markdown file (`text/markdown`, an attachment named "<title> notes.md") |
| POST | `/api/notes` | `{ unit_id, quote, context_before?, context_after?, page?, body? }` | `Note` (placed in the unit's text, or unplaced); 422 for a passage too short |
| PATCH | `/api/notes/{id}` | `{ body }` | `Note` |
| DELETE | `/api/notes/{id}` | – | `{ deleted: true }` |

Throwaway chats left behind by a server that stopped are deleted when it starts. Each request
(a reply, or a title) is one `llm_calls` row (role `chat` or `titler`, no response stored)
priced from the usage the API reported at list prices (`pricing.py`), its `usage` JSON holding
`api: "messages"`, the `request_id`, the stop reason, the cache writes by duration and, with a
refusal fallback, each attempt. A stopped or failed request is priced from the usage its start
reported, its output estimated from the text that arrived (`cut_off`, `output_estimated`). Rows
from when chats ran on Claude Code keep its total as `usage.sdk_total_usd`. Chat requests count
against `[chat] monthly_usd` only, not against any job's or preparation's budget.

## Questions: error reports, Make a deck and Improve with Claude

The Questions page (`/questions`) is the card browser: `GET /api/cards` (search, sort, a page),
`GET /api/cards/ids` (select all), `POST /api/cards/bulk`, the decks and the editor above. What it
adds is here.

**Report error.** Practice's Report error on a card records a report and suspends the card (if it
was not suspended already), so a wrong card stops coming up; `is:reported` finds the cards with
open reports. Marking it fixed closes its reports and unsuspends it if a report suspended it.

**Make a deck / Improve with Claude** (`cards/maker.py`, role `maker`). A request makes a **draft**,
written by a job of kind `cards_draft` (book 0: card jobs run one at a time); the page polls the
draft. A new deck draws on a description, pasted material, or a book's chapter or section (a Reader
unit: its own text, and the cards are linked to the book, its page and the section's tag).
Improving takes up to 400 existing cards and proposes for each: keep it, rewrite it (often as
another type), split it, or remove it from the draft. Every calculation and multiple-choice card
Claude proposes is run through the Verifier as practice problems are (exact code, the stated
answer, the blind solver); one that fails is kept in the draft **flagged** and unticked, with its
checks. Nothing reaches the learner's cards until the draft is saved: saving adds the ticked new
cards to the draft's deck and applies the ticked rewrites, which keep the card's id, deck,
schedule and reviews (`card_rewrites` keeps what it was, for `undo-rewrite`). A follow-up ("drop
#4", "make #2 harder") is a new job on the draft as it stands, touching only what it names.

```ts
type CardReportReason = "wrong_answer" | "unclear" | "typo" | "other";
interface CardReport { id: number; reason: CardReportReason; note: string; suspended: boolean; created_at: string }   // suspended: the report took the card out of practice

type DraftStatus = "pending" | "ready" | "error";             // pending: a job is writing it (or a follow-up)
type DraftItemStatus = "pending" | "proposed" | "kept" | "error";   // kept: no change to a card being improved
interface VerifierCheck { name: string; ok: boolean; detail: string }
interface DraftCard {                          // one card an item proposes (a split proposes several)
  type: CardType; fields: CardFields; tags: string[];
  cards: Record<string, unknown>[];            // what practice will show of each card it makes, as written
  check: { ok: boolean; checks: VerifierCheck[] } | null;   // the Verifier's verdict; null when not checked
  verified: boolean;                           // its type is checked (calculation, choice)
}
interface DraftItem {
  id: number; number: number;                  // number: #n, as Claude and follow-ups refer to it
  card_id: number | null;                      // the card it rewrites; null: a new card
  status: DraftItemStatus; reason: string;     // reason: Claude's note, or what went wrong
  checked: boolean;                            // saved with the draft
  edited: boolean;                             // the learner's own version (saved as written)
  flagged: boolean;                            // the Verifier failed a part
  parts: DraftCard[];
  now: { type: CardType; fields: CardFields; tags: string[]; card: Record<string, unknown>; deck: string } | null;   // a rewrite: the card as it is
}
interface DraftCounts { pending: number; proposed: number; kept: number; error: number; removed: number;
                        ticked: number; rewrites: number; new_cards: number; flagged: number }
interface DeckDraft {
  id: number; mode: "new" | "improve"; title: string;
  deck: string;                                // where new cards go
  status: DraftStatus; note: string; error: string;          // note: what Claude said
  request: { description: string | null; source_title: string | null; instructions: string | null; count: number | null; parent: string | null };
  asks: { feedback: string; done: boolean; error: string | null }[];
  can_retry: boolean; counts: DraftCounts; job: Job | null;
  created_at: string; updated_at: string;
  items?: DraftItem[];                         // not in the list
}
interface DraftIn {
  mode: "new" | "improve";
  description?: string; material?: string;     // new
  chapter_id?: number | null; unit_id?: number | null;      // new: a chapter, or one of its sections
  parent?: string;                             // new: the deck to put it under
  card_ids?: number[]; instructions?: string;  // improve
}
interface DraftCardIn { type: CardType; fields: CardFields; tags: string[] }
interface DraftSourceBook { id: number; title: string; chapters: { id: number; number: number | null; title: string; sections: { id: number; title: string }[] }[] }
interface DraftSaved { added: number; rewritten: number; deck_id: number | null; deck: string | null; card_ids: number[] }
```

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/cards/{id}/report` | `{ reason: CardReportReason, note? }` | `CardDetail` (suspended, with its report) |
| POST | `/api/cards/{id}/report/resolve` | – | `CardDetail`: reports closed, unsuspended if a report suspended it |
| POST | `/api/cards/{id}/undo-rewrite` | – | `CardDetail` as it was before its last rewrite (cards a split added go, unless practised); 409 if it has none |
| GET | `/api/deck-drafts` | – | `DeckDraft[]` without items, newest first: drafts not yet saved or discarded |
| GET | `/api/deck-drafts/sources` | – | `DraftSourceBook[]`: what a new deck can be made from |
| POST | `/api/deck-drafts` | `DraftIn` | `DeckDraft` (pending, with its job); 422 with nothing to go on, material over 300k characters, no cards or over 400 |
| GET | `/api/deck-drafts/{id}` | – | `DeckDraft` (a draft whose job stopped shows as `error`) |
| PATCH | `/api/deck-drafts/{id}` | `{ deck?, checked? }` | `DeckDraft`: its deck renamed, or every proposed item ticked or unticked; 422 while pending |
| PATCH | `/api/deck-drafts/{id}/items/{item_id}` | `{ checked?, parts?: DraftCardIn[], drop? }` | `DeckDraft`: ticked; the learner's own version (1 to 4 cards; ticked, marked `edited`); or dropped (a new card leaves the draft, a rewrite becomes `kept`); 422 while pending |
| POST | `/api/deck-drafts/{id}/ask` | `{ feedback }` | `DeckDraft` (pending again); 422 while pending |
| POST | `/api/deck-drafts/{id}/retry` | – | `DeckDraft` (pending): the request again if it failed, else only the batches that failed; 422 when nothing failed |
| POST | `/api/deck-drafts/{id}/save` | – | `DraftSaved` (`card_ids`: the new and the rewritten cards); the draft is gone |
| DELETE | `/api/deck-drafts/{id}` | – | `{ deleted: true }` (its job is cancelled; no card changes) |

## Questions: migrating from Anki

A collection (`collection.anki2` from an Anki profile folder), a collection package (`.colpkg`,
File > Export > Anki Collection Package) or a deck package (`.apkg`) is uploaded **in pieces**:
Cloudflare refuses a request body over 100 MB, so the page announces the file, sends it
`chunk_bytes` (16 MiB) at a time at its offset, then asks the server to read it. A piece can be
sent again (an offset at or below `received` truncates there), and an interrupted upload resumes
from `received`; a gap is refused (409). Files up to 4 GiB are taken, when the server has twice the
file's size free on disk. The server reads the file once (`finish`): a package's collection
(zstd-compressed in packages since Anki 2.1.50, or the legacy schema-11 layout) is extracted
beside it, and the summary lists the normal decks (filtered decks' cards count in their home deck)
with how many of each deck's cards are here already. `start` brings the picked decks over (each
deck's own cards, not its subdecks') in a job of kind `cards_import`; the page follows the import
through `GET /api/anki/imports/{id}` and its `job`. When it is done the files are deleted and only
the report is kept. Uploads not imported within a day are deleted.

The page (`questions/AnkiImport.tsx`) finds an interrupted upload by its file name, size and
status `uploading` in the list, and sends from its `received`; a piece that fails with anything
but 404, 413 or 422 is tried again (up to 4 times), reading `received` first. Its link to the
imported cards searches `"deck:<parent>"`, or the outermost decks picked joined by `OR`.

Everything is keyed by Anki's ids (`source_ref` `anki:note:<id>`, `anki:card:<id>`,
`anki:revlog:<id>`), so importing the same file again, or a newer export with more decks, adds
only what is not here (counted `already`). Cards that came from Anki through Study Reader's import
(same creation moment and text) are left as they are (`from_study_reader`). Note types map as
Study Reader maps them: cloze types to `fill_in`, image occlusion to `image_labels`, Front/Back with
two templates to `both_ways`, Front/Back to `self_check`, anything else to a self-check read
through its first card template (the question side on the front, what the answer side adds below
its `<hr id=answer>` or after `{{FrontSide}}` on the back), or, where that side shows no field,
from its fields (first field front, the rest back: `fallback_types`). Field HTML becomes Markdown; images a
note shows are copied to the media store and referred to by `/api/media/<name>`. With `history`,
Anki's reviews become card reviews (source `import`) and its Forget / Set due date entries
reschedulings, and each card's schedule is replayed from them; a learned card that Anki has due
on another day than the replay gives keeps Anki's date (one rescheduling logged at the import:
`kept_anki_due`), and a card Anki holds learned without any review log keeps Anki's schedule
(`schedule_only`). Without `history` every card comes in new. `fsrs` also takes the FSRS
parameters and desired retention of the preset most of the imported cards used (schema 18 only).

```ts
type AnkiImportStatus = "uploading" | "ready" | "importing" | "done" | "error";
interface AnkiDeckSummary {
  id: number; name: string;                    // name: "A::B"
  cards: number; suspended: number;            // the deck's own cards (filtered decks' cards in their home deck)
  already: number;                             // of those, already here (imported before, or through Study Reader)
  note_types: string[];
}
interface AnkiSummary {
  format: "collection" | "colpkg" | "apkg"; schema: 11 | 18;
  notes: number; cards: number; reviews: number;
  media: number;                               // files in the package (a bare collection has none)
  fsrs: boolean;                               // FSRS was on in Anki
  decks: AnkiDeckSummary[];
}
interface AnkiImportOptions { decks: number[]; history: boolean; fsrs: boolean; parent: string }
interface AnkiReport {
  notes: number; cards: number; reviews: number; decks: number;           // brought over (decks: made here)
  media_copied: number; media_present: number;
  missing_media: string[]; missing_media_count: number;                   // at most 50 names
  fallback_types: Record<string, number>;      // note type -> notes with no readable template, read as first field front, the rest back
  already: number; from_study_reader: number;  // cards left as they were
  kept_anki_due: number; schedule_only: number;
  skipped: number; errors: string[]; error_count: number;                 // at most 50 messages
  sounds: number;                              // [sound:...] references, left as text
  parameters: number[] | null; retention: number | null;                  // Anki's FSRS settings, if taken
  hints: string[];                             // e.g. a bare collection holds no images
}
interface AnkiImport {
  id: number; filename: string; size: number; received: number; status: AnkiImportStatus;
  summary: AnkiSummary | null; options: AnkiImportOptions | null; report: AnkiReport | null;
  error: string | null; job: Job | null; created_at: string; updated_at: string;
}
```

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/anki/imports` | | `AnkiImport[]` (the latest 20, newest first) |
| POST | `/api/anki/imports` | `{filename, size}` | `AnkiImport & {chunk_bytes, max_bytes}`; 422 not an Anki file name or empty, 413 over `max_bytes`, 507 not enough disk |
| PUT | `/api/anki/imports/{id}/chunk?offset=N` | the piece, as the raw body (`application/octet-stream`) | `{received}`; 409 a gap or the upload is complete, 413 a piece over `chunk_bytes` or past the file's size |
| POST | `/api/anki/imports/{id}/finish` | | `AnkiImport` (status `ready`, with `summary`); 409 not all there; 422 not an Anki file (status `error`) |
| POST | `/api/anki/imports/{id}/start` | `{decks: number[], history?: true, fsrs?: false, parent?: ""}` | `AnkiImport` (status `importing`, with `job`); 422 no deck picked, 409 not ready |
| GET | `/api/anki/imports/{id}` | | `AnkiImport` (an import whose job stopped shows as `error`) |
| DELETE | `/api/anki/imports/{id}` | | `{deleted: true}` (its cards stay); 409 while importing |

## Web books and read-aloud

**Web books** (`ingest/web.py`, `ingest/webbook.py`). A page fetched from its address is a book of
format `web`, Read only to start with. LessWrong, the Alignment Forum and the EA Forum (and
GreaterWrong) are read through their GraphQL API: a post is one chapter, cut into units at its own
headings, with its 30 best comments (each with the comments it answers) as a last unit, `Comments`; a sequence
is one book with an introduction, a chapter for each titled part with a description, and a chapter
per post (its units from its own headings, its comments last); a wiki page (`/w/`, `/tag/`, `/topics/`) is one
chapter, or `Name: Main` and one per tab. Other sites go through readability. MathJax becomes
`$…$`, images are kept with the book (`books/web/<sha>/`) and served by the figures route.
Comments are read, not mapped: they are not in the chunks a concept map is made from (a chat on
the chapter sees them, as the reader does).
Every fetch goes through `ingest/fetch.py`'s guard: http and https only; no user name or password;
a host that resolves to a loopback, private, link-local, shared (100.64/10), multicast or reserved
address (a Docker network included) is refused, checked again on every redirect (at most 5), and
the connection is made to the address checked (so DNS cannot change in between); 30 s timeouts;
8 MB a page, 32 MB a forum answer, 10 MB an image, and an image only with an image content type.

**Fetch a fresh copy** reads the page again in place: the book keeps its id; units keep their ids
and reading marks where their title matches; passages and notes are found again by their quoted
text (`anchors.place`), and one whose words are gone keeps its quote and context with no unit or
offsets (unplaced: shown in its chat or note, highlighted nowhere); chats of a chapter no longer on
the page move to the nearest one; old chat bases are left to their chats.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/books/web` | `{ url }` | `{ book: Book; existed: boolean }` — the same address again (forum queries such as `?commentId=` ignored) is the book made before; 400 with the reason when it is refused or not an article |
| POST | `/api/books/{book_id}/refetch` | – | `{ report: RefetchReport; book: Book }` (400 for a book not made from a web page) |

```ts
interface RefetchReport {
  book_id: number; title: string; url: string;
  chapters: number; units: number; images: number;
  placed: number;                              // passages and notes found again
  unplaced: { table: "passages" | "notes"; id: number; quote: string }[];
  kept_units: number; changed_units: number;   // units kept (ids, reading marks), of which changed
  dropped_chapters: string[];                  // no longer on the page
  position: string | null;                     // where reading picks up (a PDF snapshot converted)
  converted: boolean;                          // was a PDF snapshot imported from Study Reader
}
```

**Read aloud** (`audio/`). A unit's **narration** is what is said, sentence by sentence, made on
demand (when it is read aloud, the next unit a little ahead, or when a book is sent to render) and
kept in `narrations` under a key of its blocks, so a changed unit is narrated again. Sentences are
made by rules (`audio/speech.py`, from Study Reader); only a table or dense maths goes to the
`narrator` role (Haiku 5.5, low effort), whose words are highlighted as the whole block. Figures,
folded filler, footnotes and code are not read. Audio is rendered on a Colab GPU with Kokoro
(**Render on Colab**): each unit twice (as it is, and with Skip silence), Opus, at up to 1.3× (the
player plays it faster, pitch kept), with the time of every sentence and word, into
`$MARGIN_HOME/audio/<book>/` and `audio_parts`. Rendering is refused without the `colab` command,
without its Google sign-in (`margin colab sign-in` in the container: design.md 3), or with less
than 2 GB of disk free.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/reader/units/{unit_id}/narration` | – | `UnitNarration` (narrated now if it has none for its current text) |
| GET | `/api/audio/files/{book_id}/{name}` | – | `audio/ogg`: `<key>.opus` or `<key>-s.opus` (Skip silence); cached for good (a key never changes its file) |
| GET | `/api/audio/colab` | – | `ColabView` |
| GET | `/api/books/{book_id}/render` | – | `RenderStatus` |
| POST | `/api/books/{book_id}/render` | – | `RenderStatus` — narrates the book's units (a `render` job), then queues those with no audio at the voice in Settings and starts the renderer; 409 (the reason in words) without the command, the sign-in or the disk |
| POST | `/api/audio/render/stop` | – | `ColabView` — Stop rendering: render jobs cancelled, the queue dropped and the Colab VM released (audio already here stays) |

```ts
interface UnitNarration {
  unit_id: number; key: string;                // key changes with the unit's text
  sentences: NarrationSentence[];
  model_blocks: number;                        // blocks the narrator put into words
  audio: UnitAudio | null;                     // null: not rendered (the device's voice reads it)
}
interface NarrationSentence {
  block: number; start: number; end: number;   // where it is: block i, md[start:end]
  text: string;                                // what is said ("" when held)
  pause: number;                               // seconds of quiet after it, at the rendered speed
  words: [number, number, number, number][];   // [a, b, s, e]: text[a:b] says md[s:e]; [] for the narrator's
  held: boolean;                               // in a passage a predict stop still holds back: skipped
}
interface UnitAudio {
  voice: string; speed: number;                // rendered speed: play at (wanted / speed)
  src: string; src_skip: string;               // the two files
  plain: AudioTimes; skip: AudioTimes;         // their timings
}
interface AudioTimes {
  seconds: number;
  sentences: { start: number; end: number; words: [number, number, number][] }[];
      // per sentence (as in `sentences`): start and end, and [t0, t1, k] for word k of its `words`
}
type RenderState = "none" | "narrating" | "queued" | "starting" | "installing" | "rendering"
  | "done" | "stopped" | "failed" | "needs_sign_in";
interface RenderStatus {
  book_id: number; state: RenderState; message: string | null;
  units: number; units_with_audio: number;     // at the voice in Settings
  rendered: number; total: number;             // this render
  job_id: number | null; gpu: string;
}
interface ColabView {
  cli: boolean; signed_in: boolean; sign_in_steps: string[];
  free_gb: number; min_free_gb: number;
  phase: string | null; message: string | null; failed: string | null;
  running: boolean; gpu: string;
}
```

Settings → Read aloud edits `[read_aloud]` in config.toml through `PUT /api/config`:
`read_aloud.voice` (Kokoro's voices; `af_heart`), `read_aloud.speed` (0.5–3; 2.3),
`read_aloud.skip_silence` (true) and `read_aloud.gpu` (T4, L4, G4, A100; T4).
