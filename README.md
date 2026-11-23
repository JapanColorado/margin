# Crucible

A personal learning tool that turns a textbook into verified practice. The textbook is treated
as a specification: Crucible compiles it into knowledge components, simulations you predict
against, practice problems, and sealed tests it never trains you on.

The design and the evidence behind it are in [`docs/design.md`](docs/design.md). This repository
implements its **Stage 0** and **Stage 1**. What comes next is in
[`docs/REMAINING.md`](docs/REMAINING.md).

| | What you get |
|---|---|
| **Stage 0** | One chapter → ~15 concepts → for each: a Predict-then-Run scenario with a simulation, compact instruction grounded in the book, and 3 practice variants. A sealed test (held-out textbook exercises + far-transfer items) for a delayed check. A textbook-only "baseline" mode, an item audit, and an experiment report, so you can measure the speed-up yourself. |
| **Stage 1** | The whole book → a prerequisite graph of knowledge components you can review and edit → an adaptive diagnostic that works out what you already know, and a sealed check of whether its "cleared" calls can be trusted. |

## How it stays honest

The main risk in a tool like this is a model confidently teaching something wrong. Nothing
reaches you unless it passes the Verifier:

1. **Exact code.** The author model writes closed-form Python for the answer. It runs in a sandbox.
2. **Simulation.** The author model also writes a JavaScript simulation of the situation, in one
   of two forms. For situations with chance in them it is *one random trial*: it is run
   headlessly for up to 400,000 trials at the default values and at every corner of the slider
   ranges, and must agree with the exact answer within 5 standard errors. For deterministic
   situations (a market, a cost curve) it is a *model* that computes the answer the long way
   round (bisection, finite differences) and must agree numerically with the exact code at
   every corner and along the parameter it is plotted against. The browser runs the same file
   ([`sim_core.js`](src/crucible/sandbox/sim_core.js)) the verifier ran: random scenarios show
   an estimate converging, deterministic ones show a response curve.
3. **Blind solver.** A different model sees only the question text, as you would, writes its own
   code, and must reach the same number. Ambiguous wording fails here.
4. **Grounding.** Explanations and knowledge components must quote the book; every quote is
   checked against the chunk it cites.

A failed item gets one repair attempt with the verifier's report, then is rejected. Two
server-side rules back this up: no answer or explanation is returned before you have committed an
attempt, and sealed items are served only inside their test, never with solutions.

Verification is strong for numeric answers. It is weaker for prose (an explanation can pass with
a subtly wrong sentence), which is what the audit screen is for.

## Setup

Requirements: Python 3.13+, [uv](https://docs.astral.sh/uv/), Node 20+ (to build the UI, and to
verify simulations). Optional but recommended: `bubblewrap` (`sudo apt install bubblewrap`), which
gives the code sandbox real network and filesystem isolation.

```bash
uv sync
(cd web && npm install && npm run build)
uv run crucible doctor      # checks auth mode, Node, the sandbox
uv run crucible serve       # http://127.0.0.1:8000
```

### Claude access: one switch

Crucible talks to Claude only through the Claude Agent SDK ([`llm.py`](src/crucible/llm.py)).

- **`subscription` (default).** Uses the Claude plan you are signed in to on this machine. Sign in
  once by running `claude` and using `/login`. Any `ANTHROPIC_API_KEY` in the environment is
  deliberately ignored in this mode, because it would otherwise silently take precedence and
  bill the API.
- **`api_key`.** Bills a Console API key from `ANTHROPIC_API_KEY`.

Switch with one line in `~/.local/share/crucible/config.toml`:

```toml
[auth]
mode = "api_key"
```

or per run: `CRUCIBLE_AUTH_MODE=api_key uv run crucible serve`.

Subscription mode is for a single-user tool on your own machine, signed in as yourself. Do not
distribute a build that logs in with a subscription, and do not relay the login token to another
service; Anthropic's terms direct products to API keys. Policies in this area have changed more
than once, so keep the API-key path working: `crucible doctor` reports which mode is active.

## Using it

Everything below can be done from the web UI; the CLI runs the same jobs in the foreground.

```bash
uv run crucible add ~/books/probability.pdf     # PDF or EPUB; lists the chapters it found
uv run crucible build chapter 1 6               # Stage 0 for chapter 6 of book 1
uv run crucible build chapter 1 7 --baseline    # sealed test only: the textbook-only arm
uv run crucible build graph 1                   # Stage 1: knowledge graph for the whole book
uv run crucible build diagnostic 1              # Stage 1: placement items for every node
uv run crucible resume 3                        # continue a paused or failed job
uv run crucible usage                           # model usage by role
```

Some e-book PDFs have every page magnified and clipped, so the right edge and the bottom of
each page are missing from both the picture and the text. `crucible add` detects this and
restores the hidden content in its library copy (it says so when it does).

Unnumbered chapters are addressed by position: `crucible build chapter 1 '#3'`. Chapters come
from the PDF's bookmarks; a PDF without any is read by a model instead (about a cent). If the
listed chapters look wrong, `crucible add book.pdf --detect` forces that.

### Stage 0: running the experiment the design asks for

1. Pick two chapters of similar difficulty. Build one normally and one with `--baseline`.
2. **Crucible chapter:** open it and study. Each concept goes Predict → watch the simulation →
   explain the gap in your own words → read the instruction → three practice problems. Time is
   logged per concept.
3. **Baseline chapter:** study from the book however you normally would, no AI, with the
   chapter page's timer running.
4. Press **Mark study complete** on each. Its sealed test unlocks 7 days later.
5. **Audit** 50 generated items (`/audit`). The target in the design is an error rate under 2%.
6. `/experiment` shows study time, minutes per concept, sealed scores, and score per hour for
   each arm. With one pair this is a pilot reading; the design's full protocol needs 8-12 units.

### Stage 1

1. Build the graph, then open the map (`/books/<id>/graph`). **Review** walks you through a
   random sample of 50 edges (correct / wrong / wrong direction / wrong type) and reports
   precision with a confidence interval. Your corrections are applied immediately and fed back
   into later extraction prompts.
2. Build the diagnostic bank, then take the diagnostic (`/books/<id>/diagnostic`). It gives no
   right/wrong feedback; "I don't know" is a useful answer.
3. When it finishes, the map is coloured by what it concluded, and a **diagnostic check** quiz
   appears under sealed tests: sealed items on nodes it cleared, mostly ones it cleared by
   inference rather than by asking. Your score on that quiz is the measure of whether clearing
   can be trusted.

## Cost and limits

Costs below are list-price equivalents measured on a 237-page probability text; on a subscription
they draw on your plan's limits instead. See [`docs/REMAINING.md`](docs/REMAINING.md) for the
measured figures from the verification runs.

- Model routing follows the design: Opus 5.5 writes (concepts, items), Sonnet 5.5 transcribes
  pages, solves blind and tutors, Haiku 5.5 finds chapters in PDFs without bookmarks. Change any
  role in `config.toml` under `[models]` / `[effort]`.
- Every model call is cached by a hash of its full input. Re-running or resuming a job repeats
  nothing that already succeeded.
- When the plan's usage window runs out, the job pauses and resumes by itself when the window
  resets. `limits.max_job_usd` (default 40) stops a runaway job.
- Any role's model or effort can also be set for one run from the environment, e.g.
  `CRUCIBLE_EFFORT_SMITH=medium uv run crucible build diagnostic 1`.
- `limits.transcribe = "auto"` sends only pages with maths, tables or no text layer to the model
  (about 2 cents a page); the rest are cleaned up locally.

## Layout

```
src/crucible/
  llm.py            the only place that calls Claude: auth switch, cache, metering
  ingest/           PDF + EPUB intake, page transcription, chunking with page anchors
  pipeline/         prompts, build orchestration, the Verifier, graph operations
  sandbox/          sandboxed Python and Node runners; sim_core.js (shared with the browser)
  diagnostic/       the learner model and the adaptive diagnostic
  api/              FastAPI routes (contract: docs/api.md)
  jobs.py, cli.py   resumable jobs, command line
web/                React + Vite + TypeScript UI (see web/README.md)
tests/              offline test suite: a generated fixture book and a scripted model
```

## Tests

```bash
uv run pytest                       # no model calls, about 3 minutes
(cd web && npm run e2e)             # UI smoke tests against in-memory fixtures
BASE=http://127.0.0.1:8000 CHAPTER=<id> node web/e2e/real.cjs   # UI against a running server
```

## Data and privacy

Books, the database and all generated material live in `~/.local/share/crucible/` (override with
`CRUCIBLE_HOME`). Nothing is written into this repository. Page content is sent to Claude for
transcription and generation; in subscription mode that traffic falls under your consumer plan's
data settings, in API-key mode under the commercial terms.
