# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Margin is a single-user tool for learning from textbooks: the book's own text laid out for reading
with questions between its paragraphs, then verified practice problems and flashcards in one
Practice queue. A Python backend (FastAPI + SQLite + the Claude Agent SDK) lives in `src/margin/`;
a React + Vite + TypeScript PWA lives in `web/`. It was called Crucible until December 2026 and has
absorbed Study Reader (cards, chats, notes, read-aloud, web pages).

Read these before non-trivial work:

- `docs/overview.md`: **the source of truth** for objects, screens, flows and the rules. Its section
  7 lists what is agreed but not built yet. Work that contradicts it needs the owner's say first.
- `docs/api.md`: the endpoint reference. `web/src/api/types.ts` holds the shapes.
- `docs/reference.md`: the CLI, Claude access and auth modes, models and cost, configuration,
  hosting, backups, privacy.
- `docs/status.md`: what is unverified, known weaknesses, open items, vestigial code to remove. Keep
  it current when something is checked or found wanting.
- `web/README.md`: the UI's internals (routes, the mock, smoke tests, offline, the calculator).
- Module docstrings: each module's mechanism is described at its top.

A change to an endpoint touches all of: the route in `src/margin/api/`, its row in `docs/api.md`,
`web/src/api/types.ts`, `web/src/api/client.ts`, and the in-memory mock (`web/src/api/mock*.ts`).

**Claude's MCP tools.** The `margin_*` tools of Claude's self-hosted "Knowledge" connector
(`margin.py` in `~/Code/infra/claude-setup/vps/claude-mcp/claude_mcp/tools/`, container `mcp-home` on
`edge`) read, add to and edit Margin through this API at `http://margin-web:8000`, with
`MARGIN_INTERNAL_TOKEN` (`access.py`; the same value as `~/claude-mcp/secrets/margin_token` on the
VPS, made by that repo's `deploy.sh`). They rely on the API's own rules (no answer before an attempt,
no unseen-test question, no unreached section) and never call the `offline-batch` endpoints. When an
endpoint those tools call changes shape, change `margin.py` with it (its tests: `pixi run test
tests/test_margin.py` there).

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

`ingest/` (PDF/EPUB/web page → chapters → page-anchored chunks) → `pipeline/` (the author model
writes concepts, reading layouts and stops, practice problems; the Verifier accepts or rejects them)
→ SQLite → `learner/` (learner model, schedulers, what to read and practise next) → `api/` (FastAPI
routers) → `web/`. Each module's docstring has the detail; these are the places and the rules that
hold across them.

- **`llm.py` is the only place that calls Claude.** Builds, grading and Make a deck go
  through the Claude Agent SDK (tool-less, JSON-schema structured, cached by a hash of the full
  input, metered into `llm_calls`); chats and their titles through the Messages API
  (`llm.ChatAPI`). Models are chosen by *role*; auth modes and roles: `docs/reference.md`.
- **Jobs** (`jobs.py`, `pipeline/build.py`) are asyncio tasks in the process that starts them. Steps
  are idempotent and model calls cached, so "resume" means "run it again" (`RateLimited` pauses
  until the reset, `BudgetExceeded` stops). Keep new pipeline steps idempotent.
- **The Verifier (`pipeline/verify.py`, `figure.py`, `bookfig.py`)** is the core safety property:
  nothing reaches the learner unverified. Numeric items need the author's exact code (run in the
  sandbox) and a blind solver on a different model to agree; a choice item needs the solver's
  pick; free text needs a rubric that quotes the book. Every drawing must be the book's own
  (`check_diagrams`). A question that names a book figure is kept only if the book has its picture
  (pass `figs` to the verifier wherever problems are written). A graph item's key (`graph_key`,
  `figure_after`) is never in an `ItemView`.
- **The Reader (`pipeline/reader.py`)**: the layout model only labels block numbers and writes
  questions, never a sentence of the reading (`clean_layout`). Do not add a path by which
  model-written prose is shown as teaching text.
- **`learner/ahead.py`**: reading order (`next_place`) and generation just ahead, decided from what
  is missing, never by chapter number; `plain_chapter` is the per-chapter "no authoring" check.
  Practice: `learner/practice.py` over `queue.py` and `cards/schedule.py`; nothing composes a session.
- **`learner/model.py`** folds a replayable event log into per-concept state (mastery, FSRS memory,
  transfer flags). State must stay reconstructible by replay (`rebuild_node`).
- **Cards (`cards/`)**: their own FSRS beside the concepts. Card tables keep REAL Unix seconds from
  `store.clock()`; the API shows ISO times. A card's state must stay reconstructible by replay of
  `card_reviews` (`rebuild_card`); Forget and Set due date are rows in `card_reschedules`, merged by
  `schedule.replay`, so new rescheduling code must log there, and an importer that stores a schedule
  its reviews don't give must record it there (`schedule.set_start`). `rewards.py` replays `card_reviews`
  and `attempts` past a checkpoint: new attempt-recording code needs no hook. Card jobs use book id
  0, so they run one at a time.
- **Imports (`imports/`, `cards/anki.py`) and anchors (`anchors.py`)**: every imported row has a
  `source_ref` and imports must stay re-runnable (update by `source_ref`, never insert twice).
  Passages and notes are anchored by their quoted text (`anchors.place`), never by page rectangles.
- **Chats (`chat.py`, `api/chat.py`, `web/src/chat/`)**: a chat keeps its base byte for byte and
  resends what went with each message unchanged, so the prompt cache holds (the module docstring
  has the base rules). Keep the chat no-leak rules (below) in `chapter_part`, `section_text`,
  `question_context` and `check_question`.
- **Web books (`ingest/fetch.py`, `ingest/webbook.py`)**: every request to an outside address goes
  through `fetch.get`, `post_json` or `get_image` (the guard against private, loopback, link-local
  and Docker addresses); never fetch with `httpx` or `urllib` directly. Fetch a fresh copy must stay
  re-runnable.
- **Read-aloud (`audio/`)**: `audio/colab.py` is a watcher thread, one per home by an fcntl lock,
  driving the `colab` command; its token stays in `$MARGIN_HOME/colab/`, never in git, an image or
  the backup. A held passage is never left out of a narration: it is marked `held` and skipped.
- **`sandbox/`** runs model-written code (bubblewrap where available; in Docker, the no-network
  sandbox container via `MARGIN_SANDBOX_SOCKET`). An unreachable sandbox raises
  `SandboxUnavailable`, never a `SandboxError` (which would reject the item). The browser receives
  figures as data and runs no model-written code.
- **`db.py`**: SQLite in WAL mode. The one-statement helpers (`all`, `one`, `val`, `run`) reuse one
  connection per thread; `tx()` and `connect()` get their own. Schema is `schema.sql`; a column
  added to an existing table must also be listed in `DB._ADDED_COLUMNS` (databases are migrated in
  place, never rewritten).
- **The Kindle app (`kindle/`, its own pixi project, Go)**: a native client of this API for a jailbroken Kindle Scribe
  (Reader with notes, Practice, chats, calculator). It bundles `web/src/lib/markdown.ts` and `web/src/calc/`, and follows the
  web UI's question, card and chat screens, so a change to an endpoint, a shape, or the Markdown, calculator or anchor
  rules (`anchors.py::reduce`, ported in `kindle/app/words.go`) it uses needs `pixi run test` in `kindle/` (`kindle/README.md`).
- **`config.py`**: defaults ← `$MARGIN_HOME/config.toml` ← `MARGIN_*`. A new editable value needs a
  `Field` in `FIELDS` and a `FieldSpec` on a Settings tab. All data lives in `$MARGIN_HOME`
  (default `~/.local/share/margin/`), never in the repository.
- **`api/app.py`** serves `/api/*` plus `web/dist`; auth (token, Cloudflare Access): `docs/api.md`.
- **Hosting**: `Dockerfile` + `compose.yml` on the VPS, deployed by `git push server main`
  (`docs/reference.md`, `../CLAUDE.md`).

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
  (a mapped book with Stage 0 material and a `TestClient`); `build_chapter(db, chapter_id)`
  prepares a whole chapter at once from the prepare job's steps (a test-only helper: the app
  prepares just ahead of reading), `complete_chapter` marks one's reading complete, `view_item`
  shows an item as Practice serves it; `tests/cards_util.py::card_next` reads the cards' own queue;
- web pages: `tests/webfake.py` serves pages, forum GraphQL answers and images through
  `fetch.TRANSPORT` (no network), with DNS answers set per host for the guard;
- Colab: `tests/fake_colab.py`, a stand-in `colab` command that runs the "VM" in a folder with
  a stand-in Kokoro (`tests/fake_vm/`); nothing in the suite reaches Colab;
- chats: `tests/test_chat.py`'s `FakeAPI`, the Messages API on an in-memory transport behind the
  real `anthropic` client, installed with `llm.set_chat_api(ChatAPI(make_client=fake.client))`;
- `util.shift_clock(delta)` moves `util.now()`; spacing, memory and sealed-test delays all read
  that clock, so use `util.now()` / `now_iso()` in new code, never `datetime.now()` directly.

### Web UI: rules to keep in step

Every screen calls the single `api` object in `web/src/api/index.ts`, which forwards to the HTTP
client, the in-memory mock (`VITE_MOCK=1`), or offline practice's stand-in (`offline/api.ts`).

- **Grading online and offline.** Offline practice grades on the device by the server's rules
  (`lib/grading.ts`, and `cards/grading.py`'s for cards) and records every answer in IndexedDB
  before showing anything of its answer; `offline/sync.ts` sends the events to
  `POST /api/practice/offline-sync`. A change to how a card or item is graded online must be made
  offline too. Graph items: `grading.py::graph_correct` and `lib/grading.ts::graphCorrect`.
  Offline reading (`offline/reading.ts`, `offline/readerApi.ts`) grades the Reader's stops with
  `reader/engine.ts` and syncs them through `api/reader.py::commit_reader_answer`, as the Reader
  does online; `api/offline_read.py::kept_unit` must hold back what `unit_view` holds back.
- **One answer grammar, two engines.** A typed numeric answer is read with the calculator's
  language: `util.parse_number` / `api/common.py::grade` call `margin.calc` (`src/margin/calc/`,
  SymPy for exact derivatives); `lib/grading.ts` calls the TypeScript port in `web/src/calc/`. The
  two must give the same values, exactness and messages. `scripts/calc_fixtures.py` writes
  `tests/calc_cases.json` from Python and `tests/test_calc_parity.py` runs the TypeScript side on it
  with node (it imports the `.ts` files directly: `.ts` import paths and erasable syntax only, no
  enums or parameter properties). After a change to either engine, regenerate the fixtures
  (`pixi run python scripts/calc_fixtures.py`) and run that test. A derivative's written form may
  differ from SymPy's; its value may not.
- **The calculator** (`calc/Panel.tsx`, lazily loaded) never sees an answer. What it may do on an
  item is the item's `calculator` field (`none` / `arithmetic` / `full`, read by
  `api/common.py::calculator_level`); items without it allow `full`.
- **Practice's queue SQL.** `learner/practice.py` reads `cards/schedule.py`'s `DUE` / `NEW` /
  `AHEAD` SQL; keep the two in step.
- **Chapter links.** `ahead.chapter_links` and `web/src/components/chapterLinks.ts` draw the same
  arrows; keep them the same.
- **The service worker.** `public/sw.js` is plain JS with no build step; bump `VERSION` when cached
  assets of earlier deployments must be dropped.
- **e2e checks.** The scripts run against the mock build, so new screens and endpoints need mock
  support. At every screenshot they enforce: nothing wider than the viewport, nothing tappable
  under 40px on a phone, no exclamation marks in interface copy, no browser console errors.
- **Words.** Interface copy uses the plain names in `web/src/lib/glossary.ts` (unseen test, concept
  map, recall chance, known / shaky / not seen yet, practice, …), never the server's vocabulary
  (sealed, unit, node, weather, fog, cleared, transfer).
- **Copy is short.** No intro cards, no paragraphs explaining how a feature works (that is the About
  page's job, `pages/Help.tsx` and the glossary), at most a one-line subtitle, each fact said once.
  Only a genuinely specialised word gets a `<Term>` popover, at its first use on a screen; a
  `<Hint>` "?" is rare; folds (`<MoreDetails>`) only for what is long and rarely needed. The concept
  map never draws a whole book: chapter tiles first, then one chapter's concepts.
- **Right-click menus.** Per-item actions live in right-click / long-press menus
  (`components/ContextMenu.tsx`); only a page's main action and a row's one main step stay buttons.

## Repository hygiene

Books (`*.pdf`, `*.epub`) and databases (`*.db`) are gitignored and must stay out of history.
