# Crucible

A personal learning tool that turns a textbook into verified practice. The textbook is treated
as a specification: Crucible compiles it into knowledge components, simulations you predict
against, a flawed fellow student you have to argue with, disguised situations in which you must
recognise the idea, and sealed tests it never trains you on. A learner model decides what you
do each day.

The design and the evidence behind it are in [`docs/design.md`](docs/design.md). This repository
implements its Stages 0 to 4. What was verified, what was not, and what is left are in
[`docs/REMAINING.md`](docs/REMAINING.md); read that before trusting any part of it.

| | What you get |
|---|---|
| **Stage 0** | One chapter → ~15 concepts → for each: a Predict-then-Run scenario with a simulation, compact instruction grounded in the book, and 3 practice variants. A sealed test for a delayed check, a textbook-only "baseline" mode, an item audit. |
| **Stage 1** | The whole book → a prerequisite graph you can review and edit → an adaptive diagnostic, and a sealed check of whether its "cleared" calls can be trusted. |
| **Stage 2** | A learner model per concept (mastery, memory, transfer), a scheduler, a plan with a forecast date, and a daily session composed across chapters. Reviews are always problems you have not seen. One-tap micro-retrieval and the pre-sleep "hardest five". An installable phone app (PWA) that works offline. The pre-registered self-experiment. |
| **Stage 3** | The Flawed Apprentice, transfer missions written from your interests, a calibration ledger, a profile (typed, or derived from a locally redacted chat export), and an in-app A/B of the apprentice against plain self-explanation. |
| **Stage 4** | Scenarios as drawn diagrams with moving parts, QuTiP-checked quantum items, an oral examiner, capstones, a cumulative far-transfer exam, push notifications. |

## How it stays honest

The main risk in a tool like this is a model confidently teaching something wrong. Nothing
reaches you unless it passes the Verifier.

**Numeric items** need three independent computations to agree:

1. **Exact code.** The author model writes closed-form Python for the answer; it runs in a sandbox.
2. **Simulation.** The author also writes JavaScript for the situation, in one of three forms.
   A *trial* (one random trial, for chance) is run for up to 400,000 trials at every corner of
   the slider ranges and must agree within 5 standard errors. A *model* (one number, no chance)
   computes the answer the long way round and must agree numerically. A *scene* (a drawing:
   curves, marked points, shaded regions) must agree numerically, its answer must be readable
   off the drawing, every marked point must lie on the curves it names, and every marked point
   must match independent closed-form coordinates. The browser runs the same file
   ([`sim_core.js`](src/crucible/sandbox/sim_core.js)) the verifier ran.
3. **Blind solver.** A different model sees only the question text, writes its own code, and
   must reach the same number. On drawn scenes and quantum items a dispute goes to a third model,
   which must rule for the author *and* reproduce the number with its own code.

**Free-text prompts** (recall, oral, "when would this not apply") have no number to recompute.
Their rubric must quote the book, accept the author's model answer, and reject the answer of
someone holding the misconception. This is weaker, and the audit and your own spot-checks are
the backstop.

**Apprentice episodes**: the problem passes the numeric checks; the apprentice's final number is
recomputed from its own reasoning and must differ from the truth exactly when an error was
planted; and a reviewer that sees only the steps must find the first faulty one where the author
says it is (or none, for a clean solution).

**Missions**: for each situation a blind solver must pick the same tool and reach the same number.

A failed item gets one repair attempt (study material) or is rejected. Server-side rules back
this up: no answer or explanation before you have committed an attempt; sealed items are served
only inside their test, never with solutions; and sealed results are measurement only, never
fed back into what you are taught or when.

## Setup

Requirements: [pixi](https://pixi.sh), which installs Python 3.13, Node (to build the UI, and to
verify simulations) and every library from `pixi.toml`. Optional but recommended: `bubblewrap` (`sudo apt install bubblewrap`).

```bash
pixi install
pixi run web-install && pixi run web-build
pixi run crucible doctor      # auth mode, Node, the sandbox, the memory model, push, access token
pixi run crucible serve       # http://127.0.0.1:8000
```

Open http://127.0.0.1:8000. With an empty library the **setup guide** opens: it runs the same
checks as `crucible doctor`, offers the starter textbooks (or an upload of your own), takes your
interests for transfer missions, sets a plan, and ends on Today. It can be skipped, and run
again from System.

### Starter textbooks

Five openly licensed textbooks come with part of their build in [`starters/`](starters/README.md):
the knowledge graph of every chapter and verified study material for one or two of them.
Importing one makes no model call, so the first session can start at once; everything beyond
what is bundled is written on your machine, as for any other book.

```bash
pixi run crucible starter list              # what there is, each licence, what is already built
pixi run crucible starter import micro      # or --all; also a button in the setup guide and the Library
```

The repository holds the builds, not the books: import fetches each book's file from its
publisher and checks it against the catalogue. If that fails the built material is imported
anyway (without page images), and importing again retries. Four of the five are OpenStax books
under CC BY-NC-SA 4.0, so their bundles are non-commercial and share-alike too; the fifth is
CC BY-SA 4.0. Licences and credits are in [`starters/README.md`](starters/README.md).

### Claude access: one switch

Crucible talks to Claude only through the Claude Agent SDK ([`llm.py`](src/crucible/llm.py)).

- **`subscription` (default).** Uses the Claude plan you are signed in to on this machine. Sign in
  once by running `claude` and using `/login`. Any `ANTHROPIC_API_KEY` in the environment is
  deliberately ignored in this mode.
- **`api_key`.** Bills a Console API key from `ANTHROPIC_API_KEY`.

Switch in `~/.local/share/crucible/config.toml` (`[auth] mode = "api_key"`) or per run with
`CRUCIBLE_AUTH_MODE=api_key`. Subscription mode is for a single-user tool on your own machine,
signed in as yourself. Do not distribute a build that logs in with a subscription.

## Using it

```bash
pixi run crucible add ~/books/micro.pdf           # PDF or EPUB; lists the chapters it found
pixi run crucible build graph 1                   # the whole book's knowledge graph (Stage 1)
pixi run crucible build diagnostic 1              # placement items, then take the diagnostic in the UI
pixi run crucible build chapter 1 2               # Stage 0 material for chapter 2 (optional: prepare does this as you go)
pixi run crucible prepare 1                       # write what the next sessions need, now
pixi run crucible today 1                         # what is due and what comes next
pixi run crucible resume 3                        # continue a paused or failed job
pixi run crucible usage                           # model usage by role
```

### Every day

Open **Today** for a book. It shows what is due, what you can learn next (pick among up to three
frontier concepts), the forecast completion date of your plan, and a preview of the session.
A session runs: forecast your score → warm recall → Predict-then-Run and instruction for new
concepts → the Flawed Apprentice (or, for concepts in the control arm, a time-matched
self-explanation) → practice interleaved with reviews → a transfer mission → an oral
explanation → close.

Material is written ahead of time by the **prepare** job: study material for the next concepts,
fresh review problems, recall and oral prompts, one-tap questions, apprentice episodes and
missions. With `prepare.auto = true` (the default) it starts by itself when a session ends, up to
`prepare.max_usd_per_day` (list-price equivalent). The Today page shows it, and has a button to
run it now.

Set a **plan** (goal chapters, minutes per day, days per week, optional exam date) to get a
path and a forecast. The **map** can be coloured by memory ("weather": how likely each concept
is to be retrievable right now) and can dim everything off the plan's path.

### On your phone

The web UI is an installable app. Serve it over HTTPS on your tailnet and set a token first:

```toml
# ~/.local/share/crucible/config.toml
[server]
token = "something long and random"
```

```bash
pixi run crucible serve                       # stays on 127.0.0.1
tailscale serve --bg 8000                   # https://<machine>.<tailnet>.ts.net, tailnet only
```

Open that URL in Chrome on Android, enter the token once, and use "Add to Home screen". From
Today you can download the next two sessions for offline use; answers given offline are synced
(and free-text ones graded) when you are back in reach. Turn on notifications on that device
(System → Settings) for content-free pings at your micro-retrieval times and before bed.
None of this has been tried on a real phone yet: see `docs/REMAINING.md`, section 1.3.

### The self-experiment

`/books/<id>/experiment`: choose untouched chapters in matched pairs, edit the pre-registration
text, and register. Registration freezes the text (hash and time), *then* randomises each pair
(one unit to Crucible, one to the textbook-only baseline) and builds every unit with sealed
forms at +1, +7 and +28 days. Study Crucible units through Today; study baseline units from the
book with the chapter page's timer. The report gives each pair's speed-up, the geometric mean
with a bootstrap interval, and the kill rule (1.3x at 8 weeks on 28-day tests).

The older `/experiment` page still reports unpaired chapters, as a pilot reading.

### Your profile

`/profile`: type in interests, projects and background (missions are set in them), or import a
chat export. An export is parsed and redacted **on your machine** (secrets, contact details,
names with a recognisable cue, names you list), the upload is deleted, and you are shown exactly
what would be sent. Only if you approve is the redacted selection read by a model; what it
derives needs a real quote, becomes at most a 0.6 prior on a concept, and can be deleted.
Names that appear with no cue are not caught: read the preview.

### Stage 0 and Stage 1 on their own

Building one chapter and studying it from its chapter page (Predict → Collide → Explain →
instruction → practice), the item audit (`/audit`), the graph review, and the adaptive
diagnostic all work as before; see the previous sections of [`docs/REMAINING.md`](docs/REMAINING.md)
for their measures.

## Cost and limits

List-price equivalents; on a subscription they draw on your plan's limits instead. Measured
figures are in [`docs/REMAINING.md`](docs/REMAINING.md).

- Model routing: Sonnet 5.5 writes (concepts, items, episodes, missions), tutors, referees
  arguments, examines oral answers and plays the apprentice; Opus 5.5 solves blind, so that the
  solver is never the model that wrote the item; Haiku 5.5 transcribes pages and grades short
  free-text answers; Fable 5.2 adjudicates disputes on scene and quantum items only. Change any
  role under `[models]` / `[effort]`, keeping `solver` different from `smith`.
- Rules of thumb at medium effort, measured while Opus 5.5 was the author (expect roughly half
  with Sonnet; not yet re-measured): fresh review material about $0.30 per concept; an apprentice
  episode or a mission about $0.50; study material for a concept about $1; a whole live session's
  in-session calls (tutor, grading, referee) a few cents.
- Every model call is cached by a hash of its full input. Re-running or resuming a job repeats
  nothing that already succeeded.
- When the plan's usage window runs out, a job pauses and resumes by itself at the reset.
  `limits.max_job_usd` stops a runaway job; `prepare.max_usd_per_day` caps background preparation.

## Configuration

`~/.local/share/crucible/config.toml` (created with comments on first run). Beyond `[auth]`,
`[limits]`, `[stage0]`, `[diagnostic]`, `[models]` and `[effort]`:

| Section | Keys |
|---|---|
| `[review]` | `target_retention` (0.9), `warm_recall` (5), `stock` (fresh items kept per studied concept, 2) |
| `[session]` | `minutes` (45), `days_per_week` (5): defaults for a book without a plan |
| `[prepare]` | `auto` (true), `max_usd_per_day` (3.0), `lookahead_days` (3) |
| `[apprentice]` | `clean_share` (0.25), `max_turns` (3) |
| `[calibration]` | `levels` ([0.4, 0.7, 0.95]): the probability each confidence tap stands for |
| `[verify]` | `adjudicate`: `"rich"` (scene and quantum items), `"all"`, or `"off"` |
| `[server]` | `token`: required before serving beyond 127.0.0.1 |

Time zone, micro-retrieval times, bedtime, notifications and extra names to redact are set in
the UI (Settings) and stored in the database.

## Layout

```
src/crucible/
  llm.py            the only place that calls Claude: auth switch, cache, metering
  ingest/           PDF + EPUB intake, page transcription, chunking with page anchors
  pipeline/         prompts, build orchestration, the Verifier, graph operations,
                    material.py (apprentice episodes, missions, capstones, the cumulative exam)
  sandbox/          sandboxed Python and Node runners; sim_core.js (shared with the browser)
  diagnostic/       the adaptive diagnostic
  learner/          model.py (mastery, memory, transfer; replayable event log), scheduler.py,
                    plan.py, director.py (composes sessions), stock.py, measures.py
  grader.py         free-text grading against a rubric
  redact.py, profile.py   local redaction; chat-export import and the Profiler
  experiment.py     the self-experiment proper
  push.py           Web Push pings
  api/              FastAPI routes (contract: docs/api.md)
  starter.py        starter textbooks: export a built book as a bundle, import one
  jobs.py, cli.py   resumable jobs, command line
starters/           catalog.json and one bundle per starter textbook (see starters/README.md)
web/                React + Vite + TypeScript UI, installable (see web/README.md)
tests/              offline test suite: a generated fixture book and a scripted model
```

## Tests

```bash
pixi run pytest                       # no model calls; about 20 minutes on 4 cores
pixi run pytest tests/test_learner.py # the learner model, scheduler and Director alone: seconds
pixi run e2e                          # UI smoke tests against in-memory fixtures
BASE=http://127.0.0.1:8000 CHAPTER=<id> pixi run node web/e2e/real.cjs   # UI against a running server
```

## Data and privacy

Books, the database and all generated material live in `~/.local/share/crucible/` (override with
`CRUCIBLE_HOME`). Nothing is written into this repository; do not commit a book or a database to
a public one. The one exception is deliberate: `starters/` holds builds of openly licensed books,
written by `crucible starter export`, which leaves out everything about a learner (attempts,
mastery, plans, profile, and missions, which are written from one person's interests). Page content is sent to Claude for transcription and generation; in subscription
mode that traffic falls under your consumer plan's data settings, in API-key mode under the
commercial terms. A chat export is never sent unredacted and never stored raw. Push messages
carry a kind and a count, nothing else, and pass through your browser vendor's push service.
The server has no user accounts: one token, and whatever your tailnet allows.
