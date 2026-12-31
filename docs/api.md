# Margin HTTP API

What the app is and does: `docs/overview.md` (read it first). This file lists the endpoints. The
shapes are in `web/src/api/types.ts` (the type names below), which mirrors the server type for
type; `web/src/api/client.ts` calls each endpoint. A change to an endpoint touches the route in
`src/margin/api/`, its row here, `types.ts`, `client.ts` and the mock (`web/src/api/mock*.ts`).

## Conventions

- **Base path** `/api`; the paths below leave it out. JSON in, JSON out. Ids are integers,
  timestamps ISO-8601 UTC strings (the card tables store Unix seconds; the API converts). `*_md`
  fields are Markdown with LaTeX (`$inline$`, `$$display$$`).
- **Errors** are `{"detail": "<message>"}` with a 4xx/5xx status; a request that fails FastAPI's
  validation is 422 with a list in `detail`. An unknown `GET /api/*` path is 404, never the page.
- **Token.** With `server.token` set, every `/api/*` call except `/auth` needs it, as the HttpOnly
  cookie `POST /auth` sets or an `Authorization: Bearer` header; otherwise 401. The page catches 401,
  asks for the token once, posts it and retries (`web/src/api/auth.ts`).
- **Cloudflare Access.** With `MARGIN_ACCESS_TEAM` and `MARGIN_ACCESS_AUD` set (environment only),
  every request, the page shell included, must carry Access's signed token (`access.py`); otherwise
  403 `{"detail": "Refused: <why>."}`. This check runs before the token check.
- **Internal token.** With `MARGIN_INTERNAL_TOKEN` set (environment only, at least 32 characters),
  a request whose `X-Margin-Internal-Token` header carries it passes both checks: Claude's MCP
  container calls the API so. It gets nothing more than the page: the invariants below hold for it.
- **Ambient session.** Answer endpoints take an optional `session_id`; left out, the answer is
  logged under the day's ambient session for the item's book. Practice always leaves it out.

## Invariants the endpoints enforce

These hold whatever the client does, and are asserted in tests:

- **No answer before an attempt.** No exact value, explanation, solution, rubric or graph key is
  returned before an attempt on that item is recorded (403 otherwise). An `ItemView` never holds
  the answer; a graph item's key (`graph_key`, `figure_after`) never leaves the server before the
  answer. In the Reader, the blocks a predict stop holds back are served as `{type: "hidden"}`
  until the stop is answered ("I have no idea" is an answer); the excerpt and narration endpoints
  hold them back too.
- **Unseen tests are measurement only.** Sealed items are served only by the unseen-test and
  placement endpoints, never with solutions, and their results never move mastery or the schedule
  (only the transfer flags). A chat about a sealed or placement question is 403.
- **Reviews are fresh.** A review serves a problem the learner has not seen while stock lasts
  (`PracticeItemEntry.repeat` says when it ran out).
- **Chats see only what the page shows** (see Chats below).
- **Push payloads** are only `{kind, n, book_id}` (`PushPing`).

## Shared answering rules

- **Choice items** are served in a fixed shuffled order per item (`api/common.py`); `choice_index`
  and `correct_index` always refer to the order served.
- **Typed numbers** are read with the calculator's language (`margin.calc`; in the page,
  `web/src/calc/`): decimals, fractions, percentages, expressions with `+ - * / ^ % !`, constants and
  calculator functions; currency signs and thousands separators are dropped; at most 200
  characters. State (`ans`, variables) and the forms that do a question's work (`diff`, `integral`,
  `sum`, `prod`, `solve`) are refused. Unreadable input is 422 with a readable `detail`, and nothing
  is recorded. The answer box sends the plain expression its MathLive field converts to.
- **Numeric grading** (`grading.py`, ported in `web/src/lib/grading.ts`): right within 2 % of
  `exact`, or equal to `exact` rounded to 2, 3 or 4 significant figures; `integer` answers must be
  exact. A calculation card: within its `tolerance` (absolute), else 1 % of the answer.
- **Graph items** (`GraphSpec`, `GraphAnswer`, `GraphReveal`): `regions` right when the set of ids
  equals the key's; `point` and `curve` when the one id matches; `shift` when curve and direction
  match; `place` when `hypot((x-tx)/xrange, (y-ty)/yrange) <= 0.06`
  (`grading.py::graph_correct` = `lib/grading.ts::graphCorrect`). Nothing marked is 422 in study,
  wrong in a test or the placement quiz.
- **Free-text items** wait for the `grader` role (a few seconds); passing is a score of 0.6. When
  the grader is unreachable the answer comes back `pending` and the learner scores it with
  `POST /attempts/{id}/spot-check`.
- **Book figures** a question names arrive as `ItemView.book_figures` (`BookFigureRef`); their
  pictures are `GET /reader/units/{unit_id}/figures/{block}`.

## System and settings

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/health` | Version, auth mode, data folder, health checks (`margin doctor`'s) | → `Health` |
| GET | `/usage` | Model spend by role and job (list-price equivalent) | → `Usage` |
| GET | `/auth` | Is a token required, does this client hold it | → `AuthState` |
| POST | `/auth` | Present the token; sets the cookie; 401 if wrong | `{token}` → `{ok, required}` |
| GET | `/config` | config.toml as the Settings page edits it (never the token's value) | → `ConfigView` |
| PUT | `/config` | Change keys in place (tomlkit keeps comments), then reload live | `ConfigBody` → `ConfigView` |
| GET | `/settings` | Time zone, push, reminder time, a few config values | → `Settings` |
| PUT | `/settings` | Change them; 422 for an unknown zone or a time not `HH:MM` | `SettingsBody` → `Settings` |
| GET | `/memory-model` | FSRS parameters in use for concepts, and the history to fit them | → `MemoryModel` |
| POST | `/memory-model/fit` | Fit FSRS to the concept reviews and replay every concept | → `MemoryModelChange` |
| POST | `/memory-model/reset` | Back to the default parameters, replayed | → `MemoryModelChange` |
| GET | `/grading` | How often the learner agreed with the model's free-text grades | → `GradingStats` |
| GET | `/jobs` | Jobs, newest first | → `Job[]` |
| GET | `/jobs/{id}` | One job (poll it) | → `Job` |
| POST | `/jobs/{id}/cancel` | Cancel | → `Job` |
| POST | `/jobs/{id}/resume` | Resume a paused, failed or cancelled job; finished steps are kept | → `Job` |
| GET | `/push/key` | VAPID public key for `pushManager.subscribe` | → `PushKey` |
| POST | `/push/subscribe` | Subscribe this device | `{subscription}` → `{ok, n_devices}` |
| POST | `/push/unsubscribe` | Unsubscribe a device | `{endpoint}` → `{ok, n_devices}` |
| POST | `/push/test` | Send a test ping now | → `{sent, n_devices}` |
| GET | `/push/due` | For a client that polls instead of Web Push (the Android app): slots due now and the next slot's time; sends and records nothing | → `PushDue` |
| GET | `/starters` | Openly licensed textbooks whose build ships in `starters/` | → `Starter[]` |
| POST | `/starters/{slug}/import` | Import one (no model call; downloads the file; repeatable) | → `StarterImport` |
| GET | `/onboarding` | The first-run guide's state | → `Onboarding` |
| PUT | `/onboarding` | Move, complete or restart the guide | `OnboardingBody` → `Onboarding` |

`PUT /config` writes nothing (422) for an unknown key, a wrong type or out-of-range value
(`config.FIELDS`), calibration levels not rising, the solver set to the smith's model, a key an
environment variable sets, or `auth.mode = "api_key"` with no key. `api_key` in the body saves the
key (mode 0600, `$MARGIN_HOME/api_key`); `""` forgets it. A changed `server.token` comes back with
a new cookie. Memory-model fit: 409 below `min_reviews` or while a fit runs, 503 without PyTorch.

The daily reminder (`push.py`) is the one scheduled push: at `Settings.reminder_at`,
`{kind: "reminder", n, book_id: null}` with `n` what Practice has waiting; skipped when nothing
waits or the daily goal is met.

## Books

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/books` | The library | → `Book[]` |
| POST | `/books` | Upload a PDF or EPUB (multipart `file`); `job_id` when chapter detection needs a model | → `{book, job_id}` |
| POST | `/books/web` | Fetch a web page as a book (see Web books) | `{url}` → `WebOpenResult` |
| GET | `/books/{id}` | One book | → `Book` |
| DELETE | `/books/{id}` | Delete it | → `{ok}` |
| PUT | `/books/{id}/title` | Rename (kept by Fetch a fresh copy); 422 empty or over 300 characters | `{title}` → `Book` |
| PUT | `/books/{id}/mode` | Study or Read only; to Study starts a prepare job | `{mode}` → `{book, job_id}` |
| POST | `/books/{id}/build` | Start a build job: `structure` (find chapters), `graph`, `diagnostic_bank` (placement questions); other kinds 400 | `BuildRequest` → `{job_id}` |
| POST | `/books/{id}/prepare` | Write upcoming material now, outside the daily budget (with `unit_id`, that section and the next) | `{unit_id?}` → `{job_id}` |
| POST | `/books/{id}/prepare-offline` | Write the stops of the next `n` sections (1-40, default 5) in reading order, outside the daily budget, to keep them for offline reading; a job already running takes the larger `n` | `{n}` → `{job_id}` |
| POST | `/books/{id}/mark-read` | Mark chapters or sections read without reading them here | `MarkReadBody` → `MarkReadReport` |
| POST | `/books/{id}/mark-unread` | Undo that as far as is safe | `MarkUnreadBody` → `MarkUnreadReport` |
| POST | `/books/{id}/remap` | Map again: the chapters given (or every mapped one) that nothing has started lose their concepts and all built on them, and a `graph` job (`job_id`) finds new ones and links the book again; started chapters are listed in `kept`, unless `force` (Map all): their progress is reset first (`forced`, `progress`, counted as `/reset` counts) and what was read is marked read again once the new concepts are found; `dry_run` only reports. 409 while a job runs on the book or a placement quiz is under way, 422 for a Read-only book | `RemapBody` → `RemapReport` |
| POST | `/books/{id}/reset` | Forget the learner's progress on the book or chosen chapters; keeps all material | `BookResetBody` → `BookResetResult` |
| GET | `/books/{id}/pages/{n}/image` | PNG of PDF page `n` (404 for EPUB or a missing file) | image |
| GET | `/books/{id}/pages/{n}/place` | Where page `n` is in the Reader (a card's source page) | → `ReaderPlace` |
| GET | `/chapters/{id}` | A chapter with its concepts (each with the learner's `state`: the chapter page's Summary) and unseen tests; its sections are `/chapters/{id}/reader` | → `ChapterDetail` |
| GET | `/chunks/{id}` | A text chunk (a citation's source) | → `ChunkView` |

Jobs on one book run one at a time, in the order started (`queued` until their turn); card jobs use
book 0. `build` returns the running job's id instead of starting a second one where one already
covers the request; 409 for `structure` on a book that has chapters, or for `diagnostic_bank` with
nothing to write.

**Mark read** does what finishing the sections in the Reader does, with no time counted: sections
get `read_at`, their concepts (all of a whole chapter's, in a Study book) count as studied and are
recorded as marked read (`nodes.marked_read_at`), a chapter whose every section is read is
complete (its unseen tests open after their delay), and the prepare job writes what is missing. A
chapter with no sections yet goes to a `mark_read` job that prepares its text first. **Mark
unread** clears the read marks and the studied mark, except on concepts with practice history
(`concepts_kept`); chapters reopen unless one of their unseen tests was taken. Both take exactly
one of `chapter_ids` and `unit_ids`, and support `dry_run` (exact counts, nothing changed).

**Reset** clears, for the chosen chapters' concepts: learner state and events, answers on their
items (so the problems count as unseen again), study time, read marks, unseen-test results (the
tests lock again) and placement answers. It keeps the concept map, items, layouts, test forms, the
plan and reports. Nothing about another chapter's concepts changes.

## Concept map

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/books/{id}/graph` | Concepts, arrows and the chapter order | → `Graph` |
| GET | `/nodes/{id}` | One concept: citations, arrows, its section, practice count | → `NodeDetail` |
| PATCH | `/nodes/{id}` | Rename or redescribe | `{name?, description?, kind?}` → `GraphNode` |
| DELETE | `/nodes/{id}` | Delete a concept | → `{ok}` |
| POST | `/nodes/{id}/merge` | Merge into another; returns the survivor | `{into_id}` → `GraphNode` |
| POST | `/books/{id}/edges` | Add an arrow; 409 if a prerequisite would make a cycle | `{src, dst, type}` → `GraphEdge` |
| PATCH | `/edges/{id}` | Change type or reverse | `{type?, reverse?}` → `GraphEdge` |
| DELETE | `/edges/{id}` | Delete an arrow | → `{ok}` |
| GET | `/books/{id}/graph/review/next` | Next arrow to check by hand | → `ReviewNext` |
| POST | `/edges/{id}/review` | Verdict on an arrow (`wrong` deletes, `wrong_direction` reverses) | `{verdict: ReviewVerdict, note?}` → `ReviewStats` |

A prerequisite arrow `src → dst` means `src` is needed before `dst`. `Graph.chapters` gives each
chapter's `after` list (the chapters the map puts before it; `learner/ahead.py::chapter_links`,
mirrored in `web/src/components/chapterLinks.ts`). Every edit is logged in `graph_edits`.

## Reader

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/chapters/{id}/reader` | A chapter's sections; cuts them on first use (no model); with no text yet, starts a prepare job (`job_id`) | → `ReaderContents` |
| GET | `/reader/units/{id}` | A section with its blocks and stops (and its book's and chapter's titles, for the breadcrumb); records it as the reading position and may start a prepare job | → `ReaderUnit` |
| GET | `/reader/units/{id}/excerpt` | The section's blocks alone, to read beside a citation; records nothing; 403 for a Study section not reached | → `ReaderExcerpt` |
| GET | `/reader/units/{id}/figures/{block}` | The book's own drawing for a figure block with `image: true` (a web book's image as fetched, served with a sandboxing CSP). A PDF's is `no-cache` with an ETag of its crop: asked every time, a 304 while the crop is unchanged | image |
| POST | `/reader/items/{item_id}/answer` | Answer a stop; returns the unit again (held blocks now shown) | `ReaderAnswerBody` → `ReaderAnswerResponse` |
| GET | `/reader/offline-batch` | The next `n` sections of `book` (1-40) in reading order as the Reader shows them, each unanswered stop sealed; stops at the first section whose stops are not written yet; records nothing | `book`, `n` → `OfflineReading` |
| POST | `/reader/units/{id}/done` | Finish a section: read, its concepts studied, time credited; may start a prepare job. A chapter's last section, once read, has `next_chapter`: the chapter Continue reading opens next | `{seconds}` → `ReaderUnit` |
| POST | `/reader/units/{id}/more` | More practice on every concept the section introduces; 409 for Read only or none | → `MoreStarted` |
| GET | `/reader/units/{id}/marks` | Chat passages and notes to highlight | → `UnitMarks` |
| GET | `/reader/units/{id}/narration` | Read-aloud sentences and audio (see Read aloud) | → `UnitNarration` |

A section reached before its stops are written is served as plain text, `writing: true` while a
job writes them. A Read-only book's sections are always `plain`: no stops, no concepts, nothing
folded. Stops (`ReaderStop`): `recall`, `predict` (holds back blocks after it until answered; its
solution is those blocks), `example` (one whole problem after a worked example). `ladder` stops
are no longer written; old units may still hold one, and the page still renders it. Reader
answers are learner events of source `read`: they move mastery, not the memory schedule.
`figures_ahead` and `figure_refs` never point at a block a stop still holds back.

## Practice and items

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/today` | Every book in progress (next section, sections and chapters read, counts, plan, stock, an unseen test ready as `unseen_test`) and Practice's counts: today's share, within the daily limits (`PracticeCounts`) | → `TodayView` |
| GET | `/practice/next` | The next question, concept problem or card, in a scope | `PracticeScope` (query) → `PracticeNext` |
| GET | `/practice/scopes` | What the picker offers, with counts (each row's today's share, within the daily limits) | → `PracticeScopes` |
| GET | `/practice/forecast` | Concepts and cards due on each of the next `days` (7; 1-90) | `PracticeScope`, `days` → `PracticeForecastDay[]` |
| GET | `/practice/offline-batch` | Practice's questions in a scope for answering offline; `n` 1-300, else a day's worth; records nothing | `PracticeScope`, `n` → `OfflineBatch` |
| POST | `/practice/offline-sync` | Replay what was done offline (at most 2000 events) | `{events: OfflineEvent[]}` → `OfflineSyncResult` |
| POST | `/items/{id}/answer` | Answer a concept problem; send the entry's `context` back | `AnswerBody` → `AnswerResult` |
| POST | `/attempts/{id}/spot-check` | The learner's check on a model-graded answer; a changed outcome is replayed | `SpotCheckBody` → `SpotCheckResult` |
| POST | `/items/{id}/report` | Report an error: retires the item | `{reason?, note?}` → `{ok}` |
| POST | `/concepts/{id}/more` | More practice: a small `more` job writes another round of verified problems; 409 for Read only | → `MoreStarted` |
| POST | `/concepts/{id}/mark-unknown` | "I do not know this": undo the placement quiz's estimate for a concept it placed and nothing taught; 409 otherwise | → `MarkUnknownResult` |
| DELETE | `/concepts/{id}/mark-unknown` | Take the mark back (the event is deleted and the concept replayed); 409 once taught | → `MarkUnknownResult` |

**Scope** query: repeat `deck`, `book`, `chapter`, `tag`, `node` (any union; none is everything;
404 for an id that does not exist). Decks and tags hold cards only; books, chapters and concepts
hold their concepts and the cards linked to them (or, unlinked, whose page is in the chapter).

**Order** (`learner/practice.py`, merging `learner/queue.py` with the card scheduler's SQL in
`cards/schedule.py`): due work from both sides, lowest recall chance first; problems on concepts
just read, most recent first; "prove it" pairs on borderline placements; new cards within the
daily cap; with chapters or concepts chosen, their other unanswered problems; learning cards due
within 20 minutes. A concept is served at most once a day as a review, and the last question
answered is not served again at once while another waits. A whole-book scope that runs dry may
start a background prepare job (within the daily budget).

**Offline.** Each `OfflineBatchEntry` carries `sealed`, base64 JSON of the answer (encoded, not
encrypted): the page decodes it only after recording the attempt on the device. The sync
(`api/offline.py`) applies each event id once (`offline_events`; a resend comes back `duplicate`
with the first answer), at the event's own time (one ahead of the server's clock is now), under an
`offline` session per book per local day; an answer older than the concept's or card's latest is
put in its place and the state replayed (`rebuild_node`, `rebuild_card`). An event whose question
is gone is `ok: false` and counted as applied. Written answers are graded at sync; the learner's
own `score` stands only if the grader still cannot mark it. Rewards are counted at the attempts'
own times.

**Offline reading** (`api/offline_read.py`). Each kept section is the `ReaderUnit` as it reads
now; each unanswered stop has a seal in `sealed` (base64 JSON: its answer key, and for a
prediction the blocks it holds back and the section's figures once they are shown), decoded on the
device only after the answer is recorded there. `after` names the next kept section (for Next);
`marks` are its highlights, `notes` the book's notes, `media` the figure URLs to keep. The same
sync takes the Reader's events: `read` (an answer to a stop, through `commit_reader_answer` at its
own time, with its `client_id`), `open` (the reading position, never moved back by an older
event), `done` (a section finished, `seconds` credited once), `note_new` (stored with `source_ref`
`offline:<event id>`, so a resend makes no second note), `note_edit` and `note_delete` (by
`note_id`, or `of`, the id of the `note_new` event in the same sync; the last write wins: an edit
older than the note's `updated_at` comes back `superseded`; a note already deleted counts as
deleted). After a sync with reading events the books read are prepared ahead as after reading
online.

## Tests and placement

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/sealed-tests` | Unseen tests offered or taken, with status; old untaken per-chapter tests and placement checks are left out | → `SealedTestSummary[]` |
| POST | `/sealed-tests/{id}/start` | Start one; 403 while locked unless `force`; 404 for a test no longer offered | `{force?}` → `{session_id, items: ItemView[]}` |
| POST | `/sealed-tests/{id}/submit` | Submit all answers; no solutions; once only (409 after) | `{session_id, seconds, answers: TestAnswer[]}` → `TestResult` |
| POST | `/books/{id}/diagnostic` | Start a placement quiz (whole book, or a top-up over `chapter_ids`) | `{time_budget_min?, max_items?, chapter_ids?}` → `DiagnosticProgress` |
| GET | `/books/{id}/diagnostic/latest` | The newest run not set aside | → `DiagnosticProgress \| null` |
| GET | `/diagnostic/{run}/next` | Next placement question | → `DiagnosticNext` |
| POST | `/diagnostic/{run}/answer` | Answer it; no right/wrong feedback | `DiagnosticAnswerBody` → `{progress}` |
| POST | `/diagnostic/{run}/finish` | Write the estimates | → `{progress}` |

An unseen test (kind `span`) covers the chapters read since the last one: it is written once
`tests.chapters_per_test` chapters with built material are complete, by the prepare job or by
`GET /today`, and opens `tests.delay_days` after the last of them; one waits per book at a time
(`learner/unseen.py`). A missing or unreadable test answer is graded wrong rather than refused. A placement run never
covers front or back matter (409 if asked). A top-up asks at most
8 questions a chapter, leaves out concepts already answered on, and writes estimates only for its
own chapters. Starting a run while another runs for the book sets the old one aside (`abandoned`;
409 on its endpoints). The placement check after Mark read is such a top-up over
`Book.diagnostic_bank.check_chapter_ids`.

## Plan and stats

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/books/{id}/plan` | Goal, time per day, exam date, forecast | → `Plan` |
| PUT | `/books/{id}/plan` | Save it; 422 outside 5-240 minutes or 1-7 days a week | `PlanBody` → `Plan` |
| GET | `/stats/memory` | The concepts' memory: retention curve, model calibration, recall-chance bands, learned and mastered; `book_id` optional (every Study book), 404 for an unknown one | → `MemoryReport` |
| GET | `/stats/reading` | Sections read and time spent by book and chapter (chapters with something read); `book_id` optional | → `ReadingStats` |
| GET | `/calibration` | The learner's confidence calibration (`book_id` optional) | → `CalibrationLedger` |
| GET | `/cards/stats` | Card statistics in a `CardScope` | → `CardStats` |
| GET | `/rewards` | XP, level, streak, goal, achievements; events after `since` | → `Rewards` |
| POST | `/rewards/finished` | Practice finished: the events it earned | `{caught_up, quick}` → `Rewards` |
| POST | `/rewards/reset` | Start XP, level, achievements, streak and goals over from now; card reviews, attempts and schedules untouched | → `Rewards` |

Rewards (`rewards.py`) are counted by replaying `card_reviews` and `attempts` past a checkpoint;
nothing else calls into it. A reset moves the checkpoint to the last attempt and keeps a `since`
time: nothing before it earns XP or counts for the streak again (the practice calendar still shows it).

## Cards

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/decks` | Decks, parents first, with counts | → `CardDeck[]` |
| POST | `/decks` | Make a deck (and its parents; an existing name returns it) | `{name}` → `CardDeck` |
| PATCH | `/decks/{id}` | Rename or move with subdecks; onto an existing name merges | `{name}` → `CardDeck` |
| DELETE | `/decks/{id}` | Delete an empty deck tree; 409 if it holds cards | → `{deleted_cards}` |
| GET | `/cards` | Browser search (Anki syntax, `cards/search.py`), sort, page; 422 for a search that does not parse | `CardListQuery` → `CardListPage` |
| GET | `/cards/ids` | Every id the search finds, in order (select all) | `CardListQuery` → `{ids}` |
| GET | `/cards/tags` | All tags | → `string[]` |
| POST | `/cards` | Create a group (one card per blank or side, or per template of a note type) | `CardIn` → `{group_id, cards: CardRow[]}` |
| GET | `/cards/{id}` | The editor's view, fields included | → `CardDetail` |
| PATCH | `/cards/{id}` | Edit, or change its type or note type; never deletes a reviewed card | `CardPatch` → `CardDetail` |
| DELETE | `/cards/{id}` | Delete with its reviews | → `{deleted}` |
| POST | `/cards/bulk` | Suspend, flag, move, delete, forget, set due, tags | `CardBulkBody` → `{changed}` |
| POST | `/cards/{id}/answer` | Answer an auto-graded card | `CardAnswerBody` → `CardAnswerResult` |
| POST | `/cards/{id}/reveal` | Show a self-rated card's answer (records a provisional Missed) | `{version?, duration_ms?}` → `CardAnswerResult` |
| POST | `/cards/reviews/{id}/rate` | Change a review's rating or overrule a verdict; the card is replayed | `CardRateBody` → `CardRateResult` |
| GET | `/cards/fsrs` | FSRS weights cards use | → `CardFsrs` |
| POST | `/cards/fsrs/optimize` | Fit them to the card reviews; 409 too few or no PyTorch | → `CardFsrs` |
| POST | `/cards/fsrs/reset` | Back to defaults | → `CardFsrs` |
| POST | `/media` | Upload an image (20 MB); fields refer to it by `url` | multipart `file` → `MediaUpload` |
| GET | `/media/{name}` | The image (SVG served sandboxed) | image |

Choice, true/false, calculation and short-answer cards are answered with a confidence tap; their
rating follows (wrong: 1 Missed; right at confidence 1/2/3: 2/3/4; a partly right short answer: 2).
Self-check, fill-in and image-label cards are revealed, then rated. Short answers are graded by the
`grader` role; a failed grading is recorded `pending` with rating 1 for the learner to rate. After
an attempt on a calculation or choice card a new version may be written in the background
(`cards/variants.py`, kept only if the Verifier passes it); each practice view carries a
`version`, which the answer sends back: 409 if it is neither the card nor its waiting version.
`forget` and `set_due` are logged in `card_reschedules`, so replaying a card keeps them; so is the
schedule an imported card came with where its log doesn't give it (kind `start`).

## Note types

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/note-types` | Every note type, with how many notes and cards it has | → `{note_types: NoteTypeRow[]}` |
| POST | `/note-types` | Make one; 422 for a bad name, field or template (`notetypes.clean`) | `NoteTypeDraft` → `NoteTypeRow` |
| GET | `/note-types/{id}` | One | → `NoteTypeRow` |
| POST | `/note-types/{id}/check` | What saving an edit would lose; nothing saved | `NoteTypeDraft` → `NoteTypeChange` |
| PATCH | `/note-types/{id}` | Save an edit and remake its cards; 409 if it loses text or cards without `confirm`; 422 if a note would make no card | `NoteTypeDraft` → `NoteTypeRow` |
| DELETE | `/note-types/{id}` | Delete one no card uses; 409 otherwise | → `{deleted}` |
| POST | `/note-types/design` | Claude designs a note type, or restyles `current`; nothing saved; 502 if its reply can't be used after one retry | `NoteTypeDesignBody` → `NoteTypeDesign` |
| POST | `/note-types/{id}/fill` | Claude splits each card's text into the fields, per card group; 422 for more than `NOTE_FILL_BATCH` (20) groups | `{card_ids}` → `{notes: NoteFill[]}` |
| POST | `/note-types/{id}/convert` | Move groups into the note type with these fields; all or nothing, 422 naming the first that makes no card | `{notes: [{group_id, fields}]}` → `{converted}` |

A card of a note type has type `custom`: `CardIn` and `CardPatch` carry `note_type_id` (422
without it for `custom`, 404 for an unknown one), its `fields` are one string per field, and each
template whose front renders non-empty makes a card, its `ord` the template's index. A `PATCH
/cards/{id}` to another type or note type keeps the group's card ids, and each card's reviews
where the new type has its `ord`. `CardRow.note_type_id` names the note type (null for the built-in
types); its question is the rendered front as plain text, its answer what the back adds after
`<hr id=answer>`. In Practice a custom card is self-rated: `prompt.question` is the front and
the revealed `answer.answer` the back, both HTML with each field value between U+E040 and U+E041,
and `PracticeCard.note_type` is `{id, name, css}` for the page to confine the style sheet to the
face (null for other cards).

Each field and template of an edit says where it was before (`from_name`, `from_index`; null for a
new one), so notes keep their text under a renamed field and cards their history under a moved
template; removed fields and templates' cards go only with `confirm`. A style sheet is stored
without `@import` and with `url()` only to `/api/media/...` (`notetypes.clean_css`).

In a card search, `note:<name>` (Anki's) finds a note type's cards (`*` and `_` as elsewhere,
quoted when the name has a space); a built-in type's name after `note:` is still that type.

`design`, `fill` and `convert` (`cards/notetype_ai.py`, the `maker` role, while the learner
waits): `design` puts up to 3 sample notes in the prompt (of `note_type_id`, or of `card_ids`'
groups); for a restyle, `from_name` / `from_index` in the reply refer to `current`, and ones that
name nothing in it come back null. `fill` asks Claude about every group in one request and
checks each proposal in code: one whose plain text has a word the card's text did not (case,
punctuation, markup and math delimiters aside), an image or link it did not, or that makes no
card comes back with `fields` null and `problem` set; a group already of this note type
("Already of this note type.") and an image-label card are reported without a call. `convert`
does no word check (the learner may have edited the fields). A failed call is 502; Claude's usage
limit, 429.

## Questions: reports, Make a deck, Anki

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| POST | `/cards/{id}/report` | Report an error: records it and suspends the card | `{reason: CardReportReason, note?}` → `CardDetail` |
| POST | `/cards/{id}/report/resolve` | Close its reports; unsuspend if a report suspended it | → `CardDetail` |
| POST | `/cards/{id}/undo-rewrite` | Put back the card as before its last rewrite; 409 if none | → `CardDetail` |
| GET | `/deck-drafts` | Drafts not yet saved or discarded, without items | → `DeckDraft[]` |
| GET | `/deck-drafts/sources` | Books, chapters and sections a new deck can be made from | → `DraftSourceBook[]` |
| POST | `/deck-drafts` | Make a deck, or improve up to 400 cards (a `cards_draft` job) | `DraftIn` → `DeckDraft` |
| GET | `/deck-drafts/{id}` | A draft with its items | → `DeckDraft` |
| PATCH | `/deck-drafts/{id}` | Rename its deck, tick or untick all; 422 while pending | `{deck?, checked?}` → `DeckDraft` |
| PATCH | `/deck-drafts/{id}/items/{item}` | Tick, replace with the learner's version, or drop an item | `{checked?, parts?: DraftCardIn[], drop?}` → `DeckDraft` |
| POST | `/deck-drafts/{id}/ask` | A follow-up instruction (a new job on the draft) | `{feedback}` → `DeckDraft` |
| POST | `/deck-drafts/{id}/retry` | Retry the failed request or batches; 422 if none failed | → `DeckDraft` |
| POST | `/deck-drafts/{id}/save` | Add the ticked new cards, apply the ticked rewrites | → `DraftSaved` |
| DELETE | `/deck-drafts/{id}` | Discard (its job cancelled, no card changes) | → `{deleted}` |
| GET | `/anki/imports` | The latest 20 imports | → `AnkiImport[]` |
| POST | `/anki/imports` | Announce an upload; 422 not an Anki file name, 413 too big, 507 no disk | `{filename, size}` → `AnkiImport` (with `chunk_bytes`, `max_bytes`) |
| PUT | `/anki/imports/{id}/chunk?offset=N` | One piece as the raw body; 409 for a gap | bytes → `{received}` |
| POST | `/anki/imports/{id}/finish` | Read the file: decks and counts; 409 not all there | → `AnkiImport` |
| POST | `/anki/imports/{id}/start` | Import the picked decks (a `cards_import` job) | `AnkiImportOptions` → `AnkiImport` |
| GET | `/anki/imports/{id}` | Follow it | → `AnkiImport` |
| DELETE | `/anki/imports/{id}` | Delete the upload (its cards stay); 409 while importing | → `{deleted}` |

Every proposed calculation and choice card in a draft goes through the Verifier; a failure is kept
**flagged** and unticked, never dropped. Nothing touches `cards` until `save`; a rewrite keeps the
card's id, deck, schedule and reviews (`card_rewrites`, for undo).

Anki uploads come in `chunk_bytes` (16 MiB) pieces, under Cloudflare's 100 MB request limit. A
piece may be resent (an offset at or below `received` truncates there); an interrupted upload
resumes from `received`. Everything is keyed by Anki's ids (`source_ref`), so importing again adds
only what is missing. Uploads not imported within a day are deleted.

## Chats and notes

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| GET | `/chats` | Kept chats, newest first (`book_id`, `card_id` or `item_id` to filter) | → `{chats: ChatSummary[]}` |
| GET | `/chats/usage` | Whether chats have an API key; this month's spend against the limit | → `ChatUsage` |
| POST | `/chats` | Start a chat (beside a section, card or problem; 403 for a sealed or placement question) | `ChatCreate` → `ChatDetail` |
| GET | `/chats/{id}` | A chat with its messages and any reply in progress | → `ChatDetail` |
| PATCH | `/chats/{id}` | Title, keep a throwaway chat, model | `ChatPatch` → `ChatDetail` |
| DELETE | `/chats/{id}` | Delete (stops a reply in progress) | → `{deleted}` |
| POST | `/chats/{id}/messages` | Send a message; the reply streams back | `ChatSendBody` → SSE of `ChatEvent` |
| GET | `/chats/{id}/stream` | Follow the reply in progress from its start (only `end` if none) | SSE of `ChatEvent` |
| POST | `/chats/{id}/stop` | Stop the reply; what arrived is kept, marked `stopped` | → `{stopped}` |
| POST | `/chats/{id}/messages/{m}/regenerate` | Ask again for a reply; it and what follows are replaced | SSE of `ChatEvent` |
| POST | `/chats/{id}/messages/{m}/edit` | Change a message and ask again | `ChatEditBody` → SSE of `ChatEvent` |
| GET | `/books/{id}/notes` | The book's notes in reading order, and the unplaced | → `BookNotes` |
| GET | `/books/{id}/notes/export` | The notes as a Markdown attachment | `text/markdown` |
| POST | `/notes` | A note on a passage; 422 for a passage too short | `NoteCreate` → `Note` |
| PATCH | `/notes/{id}` | Edit its body | `{body}` → `Note` |
| DELETE | `/notes/{id}` | Delete | → `{deleted}` |

Replies run as server tasks whatever the connection does; a comment line every 15 s keeps a quiet
stream open; a second message while a reply is on its way is 409. With no API key or the month's
`[chat] monthly_usd` reached, the message is kept and the reply is an `error` event at once
(`reason` `key` or `limit`), with no request made. The no-leak rules (`chat.py`):

- a practice `question` sent with a message carries only what Practice shows of it until the page
  says it is answered **and** an attempt (for a card, a review) is recorded; of a card, the version
  shown, never one written later;
- a sealed or placement question is 403, in a new chat or a message;
- no chat base holds blocks a predict stop keeps back; once answered they go with the next message;
  a figure inside a held passage is 403;
- a Study section still plain text and not yet reached is in no base; once reached it goes, as the
  learner sees it, once per chat. A Read-only book holds nothing back.

## Web books and read-aloud

| Method | Path | Purpose | Types |
| --- | --- | --- | --- |
| POST | `/books/web` | Fetch a page as a Read-only book; the same address again returns that book; 400 with the reason when refused | `{url}` → `WebOpenResult` |
| POST | `/books/{id}/refetch` | Fetch a fresh copy in place (ids, reading marks, passages and notes kept where found); 400 for a non-web book | → `{report: RefetchReport, book}` |
| GET | `/reader/units/{id}/narration` | What the section says aloud, sentence by sentence (narrated now if needed), and its audio if rendered | → `UnitNarration` |
| GET | `/audio/files/{book_id}/{name}` | A rendered `.opus` file; cached for good | `audio/ogg` |
| GET | `/audio/colab` | Colab command, sign-in, disk, renderer state | → `ColabView` |
| GET | `/books/{id}/render` | A book's render progress | → `RenderStatus` |
| POST | `/books/{id}/render` | Narrate the book and render missing audio on Colab; 409 (in words) without the command, the sign-in or 2 GB of disk | → `RenderStatus` |
| POST | `/audio/render/stop` | Stop rendering: jobs cancelled, queue dropped, VM released | → `ColabView` |

Every outside fetch goes through `ingest/fetch.py`'s guard (http/https only; private, loopback,
link-local and Docker addresses refused on every redirect; size and time limits). A held passage is
in a narration but marked `held`, and the player skips it.
