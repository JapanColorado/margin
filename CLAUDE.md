# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Margin is a single-user learning tool: it compiles a textbook (PDF/EPUB) into verified practice
material and schedules daily study sessions. A Python backend (FastAPI + SQLite + the Claude Agent
SDK) lives in `src/margin/`; a React + Vite + TypeScript PWA lives in `web/`.

Margin was called Crucible until December 2026, and is being merged with Study Reader
(`~/Projects/study-reader`, a desktop reader with per-passage Claude chats and Anki-style cards).
`docs/margin-plan.md` is the plan: what is kept, what is removed, and the phases. Work that
contradicts it (new session blocks, features it removes) needs the owner's say first.

Read these before non-trivial work:

- `docs/margin-plan.md`: the merge plan and its decisions.

- `docs/api.md`: the HTTP contract between server and UI. `web/src/api/types.ts` mirrors it type
  for type. A change to an endpoint touches all of: the route in `src/margin/api/`, `docs/api.md`,
  `types.ts`, `web/src/api/client.ts`, and the in-memory mock (`web/src/api/mock*.ts`).
- `docs/design.md`: the evidence, the design as built (section 2), the reference for running and
  configuring it (section 3), and the status: what was verified, what was not, known weaknesses,
  what remains (section 4). Keep section 4 current when something is checked or found wanting.
- `web/README.md`: detailed UI architecture (session blocks, simulation sandbox protocol, offline
  sessions, service worker, the mock's scripted behaviours, what each e2e script walks).

## Commands

This repository uses **pixi** (`pixi.toml`, `pixi.lock`): Python 3.13, Node and the libraries come from
conda-forge; `fsrs`, `pywebpush`, `pymupdf` and margin itself (editable) from PyPI. `pyproject.toml`
holds only package metadata and pytest/ruff settings. `web/` uses **npm**, run with the environment's Node
(through the pixi tasks below, or after `pixi shell`), which the Python verifier also needs to run
simulations. Add a dependency with `pixi add <pkg>` (or `pixi add --pypi <pkg>` when it is not on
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
pixi run pytest                                # whole suite: no model calls, but ~20 min on 4 cores (sandbox verification)
pixi run pytest tests/test_learner.py          # learner model / scheduler / Director only: seconds
pixi run pytest tests/test_units.py::test_name # a single test
pixi run e2e                                   # mock build + Playwright smoke tests of every screen
pixi run e2e session                           # only e2e scripts whose name contains "session"
BASE=http://127.0.0.1:8000 CHAPTER=<id> pixi run node web/e2e/real.cjs   # UI against a running server
```

The full pytest run is slow; prefer the narrowest test file while iterating. `asyncio_mode = "auto"`,
so async tests need no decorator.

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
concepts, items, scenarios; the Verifier accepts or rejects them) → SQLite → `learner/` (model,
scheduler, plan, Director composing daily sessions) → `api/` (FastAPI routers) → `web/`.

- **`llm.py` is the only place that calls Claude**, through the Claude Agent SDK. Calls are
  tool-less, JSON-schema structured, cached by a hash of the full input, and metered into
  `llm_calls`. Models are chosen by *role* (`smith`, `solver`, `grader`, `examiner`,
  `apprentice`, `transcribe`, …) configured under `[models]` / `[effort]`. Auth mode
  `subscription` (default) deliberately drops `ANTHROPIC_API_KEY` from the environment.
- **Jobs (`jobs.py`, `pipeline/build.py::run_job`)** are asyncio tasks in whichever process starts
  them (server or CLI). Every pipeline step is idempotent and model calls are cached, so "resume"
  means "run it again". Jobs pause on `RateLimited` and resume at the reset; `BudgetExceeded`
  stops a runaway job. Keep new pipeline steps idempotent.
- **The Verifier (`pipeline/verify.py`)** is the core safety property: nothing reaches the learner
  unverified. Numeric items need agreement between (1) author-written exact Python run in the
  sandbox, (2) author-written JavaScript simulation (`trial` / `model` / `scene` forms), and
  (3) a blind solver on a different model; scene and quantum disputes go to an adjudicator.
  Free-text items are checked against a rubric that must quote the book.
  Any problem may carry a figure (`figure_js`, run by the verifier and stored as data), and a
  `graph` item is answered on it (`pipeline/figure.py` ties the key to the geometry; the solver
  gets the figure in words). Every drawing must be the book's own diagram (`check_diagrams`).
  A graph item's key (`graph_key`, `figure_after`) is never in an `ItemView`; grading is
  `grading.py::graph_correct`, ported as `lib/grading.ts::graphCorrect`: keep the two in step.
- **The Reader (`pipeline/reader.py`, `learner/reading.py`, `api/reader.py`)** is how new
  material is taught: the book's own text, in units of one sitting, with stops (recall,
  predict, faded sequences after worked examples) between its blocks. The model that lays a unit
  out only labels block numbers and writes questions; it never emits a sentence of the reading,
  and `clean_layout` holds it to that. Do not add a path by which model-written prose is shown
  as teaching text. A session's `read` block replaced the old `concept` block; simulations are
  offered after the passage that introduces their concept.
- **`sandbox/`** runs model-written code: Python via `py_child.py`, JS via `node_runner.js`, both
  launched by `launch.py` (bubblewrap when available, plus resource limits; `MARGIN_NO_BWRAP`
  disables bwrap). In Docker, where bwrap cannot run, `MARGIN_SANDBOX_SOCKET` hands every child to
  the sandbox service (`sandbox/remote.py`), a second container with no network and no data; an
  unreachable service raises `SandboxUnavailable`, never a `SandboxError` (which would reject the item). **`sandbox/sim_core.js` is shared with the browser**: `web/` imports that very
  file as raw text so the verifier and the UI cannot drift. Changes to it affect both sides.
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
  `card_reviews` (`rebuild_card`). `rewards.py` replays `card_reviews` and `attempts` past a stored
  checkpoint: nothing else calls into it, so new attempt-recording code needs no hook.
- **Imports (`imports/`) and anchors (`anchors.py`)**: `margin study-reader-pack` (laptop) and
  `margin import-study-reader` (server) bring Study Reader's history over (design.md 2.9,
  `docs/cutover.md`). Every imported row has a `source_ref` and the import must stay re-runnable:
  update by `source_ref`, never insert twice. Passages and notes are anchored to Reader units by
  their quoted text (`anchors.place`), never by page rectangles; unplaced ones are retried when a
  chapter's units are written.
- **`db.py`**: one short-lived SQLite connection per operation (WAL), safe from the event loop,
  job tasks and threads. Schema is `schema.sql` (`CREATE TABLE IF NOT EXISTS`); a column added to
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
- **Hosting**: the VPS at `margin.rdwhite.fyi` runs `Dockerfile` + `compose.yml` (server and
  sandbox containers), deployed by `git push server main`; secrets in the server's `.env`
  (`.env.example`). This repository sits in `~/Projects/rdwhite.fyi`, whose `../CLAUDE.md` (the
  umbrella notes) loads with this file; design.md 3.5 has the rest.

### Server-enforced invariants

These are rules of the product, enforced in the API and asserted in tests. Do not weaken them:

- No exact value, explanation or solution is returned before an attempt for that item is committed
  (403 otherwise). In the Reader the same holds for the blocks a predict stop keeps back and
  for a faded problem's working: they are left out of the unit's view until answered ("I have no
  idea" is an answer).
- Sealed items are served only inside their test, never with solutions, and sealed results are
  measurement only: they never feed back into teaching or scheduling (only the transfer flags).
- A review is a fresh surface (new verified problem), not a repeat, until stock runs out.
- A memory export (the profile import of Claude's memory) is redacted locally (`redact.py`), and
  only the files the learner has read and left ticked reach a model; push messages
  carry only `{kind, n, book_id}`.

### Testing seams

`tests/conftest.py` makes the whole pipeline run offline:

- a tiny probability "book" generated on the fly as PDF and EPUB;
- `Scripted`, a stand-in model installed with `llm.set_llm(FakeLLM(script))`; it dispatches on
  `role` and on marker strings in the prompt, so changing prompt wording in `pipeline/prompts.py`
  can break its matching. `script.calls` records `(role, task)` for assertions;
- the `env` fixture (isolated `MARGIN_HOME`, fresh DB via `db.set_db`), and `graph_book`
  (a mapped book with Stage 0 material and a `TestClient`);
- `util.shift_clock(delta)` moves `util.now()`; spacing, memory and sealed-test delays all read
  that clock, so use `util.now()` / `now_iso()` in new code, never `datetime.now()` directly.

### Web UI

Every screen calls the single `api` object in `web/src/api/index.ts`, which forwards to the HTTP
client, the in-memory mock (`VITE_MOCK=1`), or an offline session's stand-in
(`offline/api.ts`, installed with `setApiOverride`). An offline session reuses the same session
page and blocks as an online one; `lib/grading.ts` is a port of the server's number parser and
grading rules and must be kept in step with `util.parse_number` / `api/common.py::grade`
(`tests/test_units.py` runs both parsers over the same answers).

The calculator (`web/src/calc/`, opened from `ItemPrompt`) runs entirely in the page, on mathjs,
in a lazily loaded chunk, and never sees an answer. What it may do on an item is the item's
`calculator` field (`none` / `arithmetic` / `full`), written by the author model with each
problem (`PROBLEM_FIELDS`) and read by `api/common.py::calculator_level`; items without the
field, sealed ones included, allow the full calculator. It reads `log` as base 10, `ln` as
natural and angles in radians unless switched, exactly as the answer parser does: keep the two
in step.

Model-written simulation code never runs in the app's origin: page → sandboxed `srcdoc` iframe →
Blob Web Worker built from `sim_core.js` + `web/src/sim/runner_src.js`. A scene's answer is
withheld inside the sandbox until the prediction is committed.

The e2e scripts run against the mock build, so new screens and endpoints need mock support to be
covered. They also enforce layout and copy rules at every screenshot: nothing wider than the
viewport, nothing tappable under 40px on a phone, no exclamation marks in interface copy, and no
browser console errors.

Interface copy uses the plain names in `web/src/lib/glossary.ts` (unseen test, concept map, recall
chance, known / shaky / not seen yet, quick questions, …), never the server's own vocabulary
(sealed, weather, fog, cleared, transfer). A specialised word is wrapped in `<Term>` or followed
by a `<Hint>` (`components/help.tsx`), each screen opens with a `<ScreenIntro>`, and folds
(`<MoreDetails>`) are kept to what is long and rarely needed: show a number outright or leave it
out. The concept map never draws a whole book: chapter
tiles first, then one chapter's concepts (see `web/README.md`).

`public/sw.js` is plain JS with no build step; bump `VERSION` in it when cached assets of earlier
deployments must be dropped.

## Repository hygiene

Books (`*.pdf`, `*.epub`) and databases (`*.db`) are gitignored and must stay out of history; a
textbook PDF sits untracked in the repository root for local use.
