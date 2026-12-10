# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Margin is a single-user learning tool: it lays a textbook (PDF/EPUB) out for reading with
questions between its paragraphs, compiles verified practice problems, and schedules reviews.
Today has two doors: Read (the next section) and Practice (one question at a time, concept problems and cards in one queue). A Python backend (FastAPI + SQLite + the Claude Agent
SDK) lives in `src/margin/`; a React + Vite + TypeScript PWA lives in `web/`.

Margin was called Crucible until December 2026, and is being merged with Study Reader
(`~/Projects/study-reader`, a desktop reader with per-passage Claude chats and Anki-style cards).
`docs/margin-plan.md` is the plan: what is kept, what is removed, and the phases. Work that
contradicts it (features it removes, such as a composed daily session) needs the owner's say first.

Read these before non-trivial work:

- `docs/margin-plan.md`: the merge plan and its decisions.

- `docs/api.md`: the HTTP contract between server and UI. `web/src/api/types.ts` mirrors it type
  for type. A change to an endpoint touches all of: the route in `src/margin/api/`, `docs/api.md`,
  `types.ts`, `web/src/api/client.ts`, and the in-memory mock (`web/src/api/mock*.ts`).
- `docs/design.md`: the evidence, the design as built (section 2), the reference for running and
  configuring it (section 3), and the status: what was verified, what was not, known weaknesses,
  what remains (section 4). Keep section 4 current when something is checked or found wanting.
- `web/README.md`: detailed UI architecture (Today and Practice, the apprentice and missions
  opened from a concept, Questions, the Reader, figures, offline practice, service worker, the mock's
  scripted behaviours, what each e2e script walks).

## Commands

This repository uses **pixi** (`pixi.toml`, `pixi.lock`): Python 3.13, Node and the libraries come from
conda-forge; `fsrs`, `pywebpush`, `pymupdf` and margin itself (editable) from PyPI. `pyproject.toml`
holds only package metadata and pytest/ruff settings. `web/` uses **npm**, run with the environment's Node
(through the pixi tasks below, or after `pixi shell`), which the Python verifier also needs to draw
figures. Add a dependency with `pixi add <pkg>` (or `pixi add --pypi <pkg>` when it is not on
conda-forge) and keep the list in `pyproject.toml` in step. `pymupdf` must stay PyPI-only: listing
it as a conda dependency as well installs both builds over each other. `torch` (only for `margin
fit`, fsrs's optimiser) comes from PyPI's CPU-only index (`index = ".../whl/cpu"` in `pixi.toml`);
in `pyproject.toml` it is the optional extra `fit`, and the code imports it lazily.

```bash
pixi install                               # Python, Node and all dependencies (pixi.toml, pixi.lock)
pixi run web-install && pixi run web-build # npm install; typecheck (tsc --noEmit) + build into web/dist, served by `margin serve`
pixi run margin doctor                   # auth mode, Node, sandbox, push, token
pixi run margin serve                    # http://127.0.0.1:8000 (--reload available)
```

Tests:

```bash
pixi run test                                  # whole suite in parallel (pytest-xdist, up to 6 workers): no model calls; ~10 min
pixi run test-serial                           # the same, one test at a time: ~20 min
pixi run test tests/test_reader.py tests/test_chat.py   # chosen files, in parallel
pixi run pytest tests/test_learner.py          # one file, serially: learner model / scheduler / Practice's queue
pixi run pytest tests/test_units.py::test_name # a single test
pixi run e2e                                   # mock build + Playwright smoke tests of every screen, phone/dark and desktop/light, 6 at a time: ~5 min
pixi run e2e practice,reader                   # only e2e scripts whose name contains "practice" or "reader", in parallel too
pixi run e2e-all                               # every script in all four looks (E2E_ALL=1): before merging a big branch
pixi run e2e-serial                            # one script at a time, output as it comes (E2E_JOBS=1): ~17 min
BASE=http://127.0.0.1:8000 CHAPTER=<id> pixi run node web/e2e/real.cjs   # UI against a running server
```

The full pytest run is slow (mostly the sandbox verifying fixture items); prefer the narrowest test
file while iterating. `pixi run test` spreads the tests over pytest-xdist worker processes, one
per core up to 6 (`-n auto --maxprocesses 6`: on a 12-thread laptop 6 workers were as fast as 12
and used a fifth less CPU, since each worker's sandbox runs several children); arguments are passed
on (`pixi run test -n 3` for fewer workers on a busy machine, `pixi run test tests/test_api.py`).
Tests must stay independent of each other and of their order: each gets its own `MARGIN_HOME`
and database under `tmp_path` (the `env` fixture), so keep new tests to those, with no fixed port
or path, no file written into the repository, and no state left in a module for the next test. `asyncio_mode = "auto"`, so async tests need no decorator.
`E2E_JOBS` sets how many e2e scripts run at once (default 6); each is its own browser, so a script
must not use a port of its own or write a file another script writes (web/README.md, "Smoke tests").

**Testing policy (the owner's, 4 December 2026): test in proportion to the change.** Waiting on test
runs costs the owner time, so:

- Before a deploy, a small change gets the type check (`cd web && npx tsc --noEmit -p .`) plus the
  Python tests and e2e scripts for what it touches (`pixi run test <its test files>`,
  `pixi run e2e <its scripts>`), and nothing else. The full suites (`pixi run test`,
  `pixi run e2e`) run only when merging an agent's branch, changing the database schema, or
  finishing a big phase. On a subset, parallel pytest still helps but is bounded by its slowest
  test (one that builds the fixture book takes a minute or more on a loaded machine).
- An e2e script runs in two looks by default, which `pixi run e2e` does by itself: phone-dark and
  desktop-light. All four looks (`pixi run e2e-all`) only before merging a big branch.
- Don't rerun what has already passed: once a script has passed on the current code, run again only
  the scripts whose screens changed after that run (for a change spread over several agents, the
  scripts each one left untested). Say which were run and which were skipped, and why.
- Several sessions may be running tests on this machine at once, each on its own port. Stop only your
  own processes, by PID; never `pkill -f` a pattern such as `run.cjs` or `vite`.

UI development:

```bash
pixi run web-dev    # :5173, proxies /api to a running `margin serve` on :8000
pixi run web-mock   # same UI on in-memory fixtures, no backend
```

There is no lint step configured beyond `tsc --noEmit` in the web build. Ruff's only setting is
`line-length = 180`.

## Architecture

### Backend flow

`ingest/` (PDF/EPUB → chapters → page-anchored chunks) → `pipeline/` (author model writes
concepts, reading layouts, practice problems with a tempting wrong answer per concept, and on
demand apprentice episodes and missions; the Verifier accepts or rejects them) → SQLite →
`learner/` (model, scheduler, plan, `queue.py` ordering concepts and `practice.py` merging them with
cards for Practice, `reading.py` choosing what to read next) → `api/` (FastAPI routers) → `web/`.

- **`llm.py` is the only place that calls Claude.** Builds, grading, the apprentice and Make a
  deck go through the Claude Agent SDK (Claude Code): tool-less, JSON-schema structured, cached by a hash
  of the full input, and metered into `llm_calls`. Chats and their titles go through the Messages
  API (`llm.ChatAPI`, the official `anthropic` SDK). Models are chosen by *role* (`smith`,
  `solver`, `grader`, `examiner`, `apprentice`, `transcribe`, `maker`, `chat`, `narrator`, …) configured under
  `[models]` / `[effort]`. Auth: builds use the subscription by default (auth mode
  `subscription`, which drops `ANTHROPIC_API_KEY` from the process so Claude Code never sees
  it), or the API key in `api_key` mode; chats always use the API key (`config.api_key()`: the
  environment's, kept aside, or `$MARGIN_HOME/api_key`), passed to the `anthropic` client only.
- **Jobs (`jobs.py`, `pipeline/build.py::run_job`)** are asyncio tasks in whichever process starts
  them (server or CLI). Every pipeline step is idempotent and model calls are cached, so "resume"
  means "run it again". Jobs pause on `RateLimited` and resume at the reset; `BudgetExceeded`
  stops a runaway job. Keep new pipeline steps idempotent.
- **The Verifier (`pipeline/verify.py`)** is the core safety property: nothing reaches the learner
  unverified. Numeric items need agreement between (1) author-written exact Python run in the
  sandbox and (2) a blind solver on a different model; a choice item needs the solver's pick.
  A concept's tempting wrong answer is kept only if its code runs and gives a wrong number.
  Free-text items are checked against a rubric that must quote the book.
  Any problem may carry a figure (`figure_js`, run by the verifier and stored as data), and a
  `graph` item is answered on it (`pipeline/figure.py` ties the key to the geometry; the solver
  gets the figure in words). Every drawing must be the book's own diagram (`check_diagrams`).
  A graph item's key (`graph_key`, `figure_after`) is never in an `ItemView`; grading is
  `grading.py::graph_correct`, ported as `lib/grading.ts::graphCorrect`: keep the two in step.
  A question that names a book figure ("Figure 9.2") is kept only if the book has its picture,
  linked in `book_figures` and shown above it (`pipeline/bookfig.py`; pass `figs` to the verifier
  wherever problems are written); a vague pointer ("the textbook's diagram") is rejected.
- **The Reader (`pipeline/reader.py`, `learner/reading.py`, `api/reader.py`)** is how new
  material is taught: the book's own text, in units of one sitting, with stops (recall,
  predict, one whole problem after each worked example) between its blocks. The model that lays
  a unit out only labels block numbers and writes questions; it never emits a sentence of the
  reading, and `clean_layout` holds it to that. Do not add a path by which model-written prose is shown
  as teaching text. "Continue reading" (Today, the book's page) opens the next unit in the order
  of reading (`learner/ahead.py::next_place`): on from the chapter read last, into the chapters
  the concept map has opened (a chapter opens once the chapters with an arrow into it are read;
  one with no arrow follows the chapter before it; design.md 2.2c). Keep that rule in
  `ahead.chapter_links` and the map's `web/src/components/chapterLinks.ts` the same.
- **Generation just ahead and book modes (`learner/ahead.py`, `pipeline/build.py::run_prepare_job`)**:
  opening a unit records it as the reading position (`reader_units.opened_at`); the prepare job
  writes what the next `prepare.ahead_units` units need (chapter text and concepts, layout and
  stops, pools for concepts with no practice variant), each chapter's unseen test, exercises as
  practice and placement items once a unit of it is opened, and review stock coming due. Decide
  from what is missing, never by chapter number or an experiment's arms. A book is `study` or
  `read` (`books.mode`): a Read-only book gets text and units only, its units are served without
  stops, and its concepts are excluded in `scheduler.load_graph`; `ahead.plain_chapter` (and
  `plain_chapters` for a book) is the per-chapter check the Reader, the scheduler, Practice and
  generation ask: a Read-only book's chapter, or the reading-only arm of a registered
  experiment (a Read-only book's Margin arm is studied while it runs). More practice is a job of
  kind `more` (`run_more_job`). The prepare job also writes formula cards (`pipeline/formulas.py`):
  a verified self-check card in the deck `Formulas::<book>` for each concept read whose key
  formula the book states, each concept's outcome kept in `concept_formulas` (design.md 2.1a).
- **The self-experiment (`experiment.py`)**: any book; arms come from the registered
  experiment's units (`experiment.arms`), never from `chapters.condition`, which is unused.
  Registering starts one job of kind `experiment` (`run_experiment_job`) that prepares the same
  for both arms (text, units, concepts, +1/+7/+28 forms topped up with far-transfer questions).
  `experiment.withdraw` (also `margin experiment withdraw <id>`) keeps it as the record and
  makes its chapters ordinary; it must stay idempotent.
- **Today and Practice (`api/learn.py`, `learner/practice.py`, `learner/queue.py`)**: `GET
  /api/today` gives the counts from both sides and each book's line on Today (next section,
  what waits for it; its plan and preparing ahead show on the book's page, `pages/Book.tsx`); `GET
  /api/practice/next` serves one question at a time from both schedulers (due work from either
  side by recall chance, then problems on what was just read, "prove it" pairs, new cards within
  the daily cap, extra problems on a chosen chapter or concept, learning cards a little ahead),
  scoped by any union of `deck`, `book`, `chapter`, `tag` and `node` (none: everything). An item
  is answered through `POST /api/items/{id}/answer` with the entry's `context`, a card through
  the cards API. Nothing composes a session. The web page is `pages/Practice.tsx` with
  `web/src/practice/` (card renderers, picker, rewards).
- **The apprentice and missions** open from a concept (`api/stage3.py`, `POST
  /api/concepts/{id}/apprentice` or `/mission`): one is written the first time it is asked for,
  by a job of kind `apprentice` / `mission` (`pipeline/material.py`); the page polls the job and
  opens it when ready. Missions read the learner's plain-text `interests` (Settings).
- **`sandbox/`** runs model-written code: Python via `py_child.py`, JS via `node_runner.js`, both
  launched by `launch.py` (bubblewrap when available, plus resource limits; `MARGIN_NO_BWRAP`
  disables bwrap). In Docker, where bwrap cannot run, `MARGIN_SANDBOX_SOCKET` hands every child to
  the sandbox service (`sandbox/remote.py`), a second container with no network and no data; an
  unreachable service raises `SandboxUnavailable`, never a `SandboxError` (which would reject the item). `sandbox/figure_core.js` validates and normalises a figure the author's
  `figure_js` draws; the browser receives the stored result as data and runs no model-written code.
- **`learner/model.py`** folds a replayable event log into per-node state (knowledge-tracing
  mastery, FSRS-6 memory, transfer flags). State must stay reconstructible by replay
  (`rebuild_node`), e.g. after a grade is corrected.
- **Cards (`cards/`, `rewards.py`, `stats.py`, `api/cards.py`)** are Study Reader's cards, scheduled
  by their own FSRS beside the concepts (design.md 2.8): `cards/model.py` (the eight types and
  their siblings), `store.py` (tables, scopes), `schedule.py` (`next_card`, `counts`, `review`,
  `rerate`, `rebuild_card`, the 4 am day), `grading.py`, `search.py` (Anki syntax), `variants.py`
  (new versions written by the `varier` role and accepted only by the Verifier, in the
  background). Card tables keep REAL Unix seconds read from `store.clock()` (which follows
  `util.now()`); the API shows ISO times. A card's state must stay reconstructible by replay of
  `card_reviews` (`rebuild_card`). Practice's merged queue reads `schedule.py`'s `DUE` / `NEW` /
  `AHEAD` SQL through `learner/practice.py`; keep the two in step. `rewards.py` replays `card_reviews` and `attempts` past a stored
  checkpoint: nothing else calls into it, so new attempt-recording code needs no hook.
- **Questions (`api/questions.py`, `api/anki.py`, `cards/maker.py`, `cards/anki.py`; the page is
  `pages/Questions.tsx` with `web/src/questions/`)**: the card browser, Make a deck / Improve with
  Claude and Migrate from Anki (design.md 2.8a). Forget and Set due date are rows in
  `card_reschedules`, merged with the reviews by `schedule.replay`: new rescheduling code must log
  there, or `rebuild_card` undoes it. Report error suspends a card and records `card_reports`
  (`is:reported`). Drafts (`deck_drafts`, `draft_items`) are written by a `cards_draft` job under
  the `maker` role; every proposed calculation and choice card goes through `verify.verify_problems`
  and a failure is flagged, never dropped silently; nothing touches `cards` until `maker.apply`,
  and a rewrite keeps the card's id and history (`card_rewrites`, for `undo_rewrite`). The Anki
  import (`cards_import` job) is keyed by Anki's ids in `source_ref` and must stay re-runnable;
  its upload comes in 16 MiB pieces (Cloudflare's 100 MB body limit) into
  `$MARGIN_HOME/imports/anki/`. Card jobs use book id 0, so they run one at a time.
- **Imports (`imports/`) and anchors (`anchors.py`)**: `margin study-reader-pack` (laptop) and
  `margin import-study-reader` (server) bring Study Reader's history over (design.md 2.9,
  `docs/cutover.md`). Every imported row has a `source_ref` and the import must stay re-runnable:
  update by `source_ref`, never insert twice. Passages and notes are anchored to Reader units by
  their quoted text (`anchors.place`), never by page rectangles; unplaced ones are retried when a
  chapter's units are written.
- **Chats and notes (`chat.py`, `api/chat.py`, `notes.py`, `web/src/chat/`)**: design.md 2.10.
  A reply is one streamed Messages API request through `llm.ChatAPI.stream` (Opus 5.5, medium
  effort, refusal fallbacks), in its own small lane (`CHAT_LANE`, apart from builds), metered as
  one `llm_calls` row priced from its usage (`pricing.py`). The instructions and the chat's
  base (held-back blocks and sections not reached left out) are a cached prefix. A chat keeps
  its base byte for byte (`chats.base_id`, `chat_base_texts`, each text stored once); a new chat
  takes the chapter's latest while it is warm, even when reading has moved past it, and its
  first message carries every section reached since that the base lacks. A new base is written
  only when there is none, the latest has gone unused for an hour, or what was reached since is
  more than half its chapter text (`chat_base`, `BASE_REWRITE_SHARE`): each one is a fresh
  one-hour cache write. Text reached later goes with a turn, once (`context.sections`, unlocked
  passages), never into a base. The transcript from `messages` follows, and what went with each
  message is stored (`context.sent`) and resent byte for byte so the cache holds. Regenerate and
  edit resend a cut transcript; Stop cancels the stream and keeps the partial reply. `[chat]
  monthly_usd` is checked before each request (`check_limit`); API errors become plain messages
  saved in the chat (`llm._api_failure`). `chat_bases` and the session columns are unused
  leftovers. Replies run as server tasks (`ChatService`) and reach the page as server-sent
  events. Keep the chat no-leak rules (below) in `chat.py`'s `chapter_part`, `section_text`,
  `question_context` and `check_question`.
- **Web books (`ingest/fetch.py`, `ingest/web.py`, `ingest/webbook.py`, `api/web.py`)**: design.md
  2.11. A fetched page is a book of format `web` whose `pages` are its parts (source `web` /
  `web-comments`) and whose units come from `webbook`'s own cut, not the PDF/EPUB path. **Every
  request to an address from outside goes through `fetch.get`, `post_json` or `get_image`** (their guard refuses private,
  loopback, link-local and Docker addresses, on every redirect, pinning the connection to the
  checked address); never fetch with `httpx` or `urllib` directly. Tests swap `fetch.TRANSPORT`
  (`tests/webfake.py`). Fetch a fresh copy (`webbook.refetch`) keeps unit ids by title and
  re-anchors passages and notes with `anchors.place`; keep it re-runnable.
- **Read-aloud (`audio/`, `api/audio.py`, `web/src/reader/readAloud.ts`)**: design.md 2.11.
  `audio/speech.py` (Study Reader's rules) and `narrate.py` make a unit's sentences, kept in
  `narrations` by a hash of its blocks; only tables and dense maths go to the `narrator` role.
  `audio/colab.py` is a watcher *thread* (one per home, by an fcntl lock on `$MARGIN_HOME/colab/`),
  not a job, driving the `colab` command (signed in with `margin colab sign-in`; its token stays in
  `$MARGIN_HOME/colab/`, never in git, an image or the backup). Tests use `tests/fake_colab.py`
  and a stand-in Kokoro (`tests/fake_vm/`); nothing in the suite reaches Colab. The audio and its
  timings land in `$MARGIN_HOME/audio/<book>/` and `audio_parts`. A held passage is never left out
  of a narration: it is marked `held` and the player skips it, so the no-leak rule holds in the
  page, as for the text.
- **`db.py`**: SQLite in WAL mode, safe from the event loop, job tasks and threads. The
  one-statement helpers (`all`, `one`, `val`, `run`) reuse one autocommit connection per thread
  (opening one costs ~2 ms, and Today makes hundreds of queries); `tx()` and `connect()` get a
  connection of their own, so a transaction never shares one. Schema is `schema.sql` (`CREATE TABLE IF NOT EXISTS`); a column added to
  an existing table must also be listed in `DB._ADDED_COLUMNS`, since databases are migrated in
  place and never rewritten.
- **`config.py`**: defaults ← `$MARGIN_HOME/config.toml` ← `MARGIN_*` environment variables.
  The Settings page edits config.toml in place through `write_config` (tomlkit keeps comments;
  editable keys and their bounds are `FIELDS`), then `llm.reload_settings()` applies it live; a
  new editable value needs a `Field` there and a `FieldSpec` on a Settings tab.
  All data (books, database, generated material) lives in `~/.local/share/margin/`
  (`MARGIN_HOME` overrides), never in the repository.
- **`api/app.py`** serves `/api/*` plus the built UI from `web/dist` (SPA fallback). With
  `server.token` set, every `/api/*` call except `/api/auth` requires it. Behind Cloudflare Access
  (`MARGIN_ACCESS_TEAM` / `_AUD`, environment only), `access.py` checks Access's signed token on
  every request first, the page included.
- **Hosting**: the VPS at `margin.russelldwhite.com` runs `Dockerfile` + `compose.yml` (server and
  sandbox containers), deployed by `git push server main`; secrets in the server's `.env`
  (`.env.example`). This repository sits in `~/Projects/russelldwhite.com`, whose `../CLAUDE.md` (the
  umbrella notes) loads with this file; design.md 3.5 has the rest.

### Server-enforced invariants

These are rules of the product, enforced in the API and asserted in tests. Do not weaken them:

- No exact value, explanation or solution is returned before an attempt for that item is committed
  (403 otherwise). In the Reader the same holds for the blocks a predict stop keeps back and
  for a faded problem's working (units laid out before December 2026): they are left out of the
  unit's view until answered ("I have no idea" is an answer).
- Sealed items are served only inside their test, never with solutions, and sealed results are
  measurement only: they never feed back into teaching or scheduling (only the transfer flags).
- A review is a fresh surface (new verified problem), not a repeat, until stock runs out.
- Push messages carry only `{kind, n, book_id}`.
- Chats get no more than the page shows: a card's or problem's answer only once the page says it
  is answered and its attempt is recorded (and of a card, the version the page showed, never the
  next one written after the answer); no unseen-test or placement question (403); no base holds
  the blocks a stop keeps back, which reach a chat only after that stop is answered, nor a Study
  section ahead still plain text and unreached (its stops are not written yet), which reaches a
  chat only once reached, as the learner sees it; a base holds only what the learner could read,
  and a chat keeps its base byte for byte. A Read-only book's chapters hold nothing back.

### Testing seams

`tests/conftest.py` makes the whole pipeline run offline:

- a tiny probability "book" generated on the fly as PDF and EPUB;
- `Scripted`, a stand-in model installed with `llm.set_llm(FakeLLM(script))`; it dispatches on
  `role` and on marker strings in the prompt, so changing prompt wording in `pipeline/prompts.py`
  can break its matching. `script.calls` records `(role, task)` for assertions;
- the `env` fixture (isolated `MARGIN_HOME`, fresh DB via `db.set_db`), and `graph_book`
  (a mapped book with Stage 0 material and a `TestClient`);
- web pages: `tests/webfake.py` serves pages, forum GraphQL answers and images through
  `fetch.TRANSPORT` (no network), with DNS answers set per host for the guard;
- Colab: `tests/fake_colab.py`, a stand-in `colab` command that runs the "VM" in a folder with
  a stand-in Kokoro (`tests/fake_vm/`);
- chats: `tests/test_chat.py`'s `FakeAPI`, the Messages API on an in-memory transport behind the
  real `anthropic` client, installed with `llm.set_chat_api(ChatAPI(make_client=fake.client))`;
- `util.shift_clock(delta)` moves `util.now()`; spacing, memory and sealed-test delays all read
  that clock, so use `util.now()` / `now_iso()` in new code, never `datetime.now()` directly.

### Web UI

Every screen calls the single `api` object in `web/src/api/index.ts`, which forwards to the HTTP
client, the in-memory mock (`VITE_MOCK=1`), or offline practice's stand-in
(`offline/api.ts`, built from a stored practice batch and installed with `setApiOverride`).
Offline practice reuses the same Practice view as online, cards and concept problems alike: it
grades on the device by the server's rules (`lib/grading.ts`, and `cards/grading.py`'s for
cards), records every answer as an event in IndexedDB before showing anything of its answer,
and `offline/sync.ts` sends the events to `POST /api/practice/offline-sync`, which applies each
id once at its own time (`api/offline.py`). A change to how a card or item is graded online
must be made offline too.

**One answer grammar, two engines.** A typed numeric answer is read with the calculator's own
language: `util.parse_number` / `api/common.py::grade` on the server call `margin.calc`
(`src/margin/calc/`, Study Reader's engine without its Qt panel; SymPy for exact derivatives), and
`lib/grading.ts` in the page calls the TypeScript port in `web/src/calc/` (`engine.ts`, with
`num.ts` for Python's numbers, `parse.ts` for Python's expression grammar, `symbolic.ts` for
derivatives without SymPy, `latex.ts`, `analysis.ts`). The two must give the same values, the same
exactness and the same messages: `scripts/calc_fixtures.py` writes `tests/calc_cases.json` from the
Python engine, and `tests/test_calc_parity.py` runs the TypeScript side on it with node (it imports
the `.ts` files directly, so they use `.ts` import paths and erasable syntax only: no enums or
parameter properties). After a change to either engine, regenerate the fixtures
(`pixi run python scripts/calc_fixtures.py`) and run that test. A derivative's written form may
differ from SymPy's; its value may not.

The calculator (`web/src/calc/Panel.tsx`, after Study Reader's `calculator.html`; opened from
`ItemPrompt`) runs entirely in the page, in a lazily loaded chunk, and never sees an answer. Its
input and the numeric answer box (`calc/AnswerField.tsx`) are MathLive fields (`calc/mathlive.ts`,
bundled; MathLive's keyboard on touch screens); the answer box sends the plain expression its
LaTeX converts to. Its history is kept per book in localStorage (`calc/history.ts`, by
`ItemView.book_id`). What it may do on an item is the item's `calculator` field (`none` /
`arithmetic` / `full`), written by the author model with each problem (`PROBLEM_FIELDS`) and read
by `api/common.py::calculator_level`; "arithmetic" leaves out derivatives, integrals, sums,
products and solve; items without the field, sealed ones included, allow the full calculator.

The e2e scripts run against the mock build, so new screens and endpoints need mock support to be
covered. They also enforce layout and copy rules at every screenshot: nothing wider than the
viewport, nothing tappable under 40px on a phone, no exclamation marks in interface copy, and no
browser console errors.

Interface copy uses the plain names in `web/src/lib/glossary.ts` (unseen test, concept map, recall
chance, known / shaky / not seen yet, practice, …), never the server's own vocabulary
(sealed, weather, fog, cleared, transfer). Copy is short: no intro cards, no paragraphs explaining
how a feature works (that is the About page's job, `pages/Help.tsx` and the glossary), at most a
one-line subtitle, each fact said once. Only a genuinely specialised word (unseen test, recall
chance, placement quiz, …) gets a `<Term>` popover, at its first use on a screen; a `<Hint>` "?"
is rare; folds (`<MoreDetails>`) are kept to what is long and rarely needed: show a number
outright or leave it out. The concept map never draws a whole book: chapter
tiles first, then one chapter's concepts (see `web/README.md`).

`public/sw.js` is plain JS with no build step; bump `VERSION` in it when cached assets of earlier
deployments must be dropped.

## Repository hygiene

Books (`*.pdf`, `*.epub`) and databases (`*.db`) are gitignored and must stay out of history; a
textbook PDF sits untracked in the repository root for local use.
