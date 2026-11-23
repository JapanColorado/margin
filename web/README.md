# Crucible web UI

React + Vite + TypeScript single-page app for Stages 0 to 3. It talks to the Python server
through the contract in [`../docs/api.md`](../docs/api.md); `src/api/types.ts` mirrors that file
type for type.

## Run

```bash
npm install

npm run dev        # http://localhost:5173, proxies /api to http://127.0.0.1:8000 (crucible serve)
npm run dev:mock   # same UI on in-memory fixtures; no backend needed
npm run build      # typecheck + production build into dist/ (served by `crucible serve`)
npm run e2e        # mock build + browser smoke tests of every screen (needs Playwright)
npm run e2e -- session   # only the scripts whose name contains "session"
```

Nothing is loaded from a CDN: KaTeX (with its fonts), cytoscape and the Markdown pipeline are
bundled, so the UI works offline.

## Layout

| Path | What |
|---|---|
| `src/api/` | `types.ts` (the contract), `client.ts` (HTTP), and the in-memory mock (`VITE_MOCK=1` only): `mock.ts` (Stages 0-1, plus the items, learner model, stand-in grader and jobs every stage shares), `mock_learn.ts` (Stage 2), `mock_stage3.ts` (Stage 3), `mock_api.ts` (assembles them) |
| `src/sim/` | Simulation sandbox: `sandbox.ts` (iframe + worker plumbing), `runner_src.js` (trial batching and pacing; model sweeps) |
| `src/components/` | `SimView` (random trials: convergence chart, tally/histogram), `CurveView` (deterministic models: response curve), `chart.ts` (shared canvas helpers), `plots.tsx` (the Progress charts), `GraphCanvas` (cytoscape), `Markdown`, form controls (`controls.tsx`), `concept.tsx` (the Predict → Collide → Explain → Learn flow, shared by the chapter study page and the daily session), `answer.tsx` (answering one item; rubric marks, spot-check, the note on what an answer did to the learner model), `transcript.tsx` (where a free-text answer comes from: typed today, speech later), `summary.tsx`, `SettingsCard`, `JobCard` |
| `src/session/` | The blocks of a daily session: `blocks.tsx` (recall/practice, concept, self-explanation, oral), `Apprentice.tsx`, `Mission.tsx`, `common.tsx` |
| `src/lib/` | `sim.ts` (which contract a scenario uses, which parameter to sweep, the one-sentence description of a curve), `settings.ts` (settings fetched once and shared), `book.ts` (the last-used book), `format.ts`, `hooks.ts`, `params.ts` |
| `src/pages/` | One file per route |
| `src/styles.css`, `src/styles/` | The base stylesheet, and one file per group of Stage 2-3 screens (`learn.css` shared idioms, `session.css`, `today.css`, `progress.css`, `profile.css`), each imported by the pages that use it |
| `e2e/` | Playwright smoke tests against the mock build: `study.cjs` (random-trial flow), `model.cjs` (response-curve flow, light + dark), `pages.cjs` (the other Stage 0-1 screens), `session.cjs` (a whole daily session, phone and desktop), `stage23.cjs` (Today, plan, Progress, queues, Profile, settings, the map's memory colouring), `lib.cjs` (their shared plumbing and layout checks); `real.cjs` runs against a live server |

## Routes

| Route | Screen |
|---|---|
| `/` | Library: upload, chapter table, builds and live job progress; each book links to its Today and Progress |
| `/today`, `/progress` | Redirect to the last-used book (kept in `localStorage`), or the only book; otherwise a short list to pick from |
| `/books/:id/today` | Today: what is due / learnable / learned / mastered, the plan's forecast, start or continue the daily session, "Prepare now" when material has to be written, ways into the queues |
| `/books/:id/plan` | Plan editor: whole book or chosen chapters, minutes a day, days a week, exam date; shows the resulting forecast |
| `/sessions/:dailyId` | The daily session: walks the blocks in order and resumes at the first one not done (see below) |
| `/books/:id/micro`, `/books/:id/presleep` | Micro-retrieval (one tap per question) and the pre-sleep five |
| `/books/:id/progress` | Progress: Memory, Calibration and Apprentice A/B tabs (`?tab=calibration`, `?tab=ab`) |
| `/profile` | Profile: interests, projects, background; the staged chat-export import; derived claims and priors |
| `/chapters/:id` | Chapter: concepts, start/continue session, baseline timer, mark complete, sealed tests |
| `/chapters/:id/study` | Study session: Predict → Collide → Explain → Learn → Practise (`?node=ID` for one concept) |
| `/audit` | Item audit (error-rate measure) |
| `/tests`, `/tests/:id` | Sealed tests: list, take once, score only |
| `/experiment` | Self-experiment report |
| `/books/:id/graph` | Knowledge map (Layers / By chapter; coloured by Mastery or by Memory weather; optional plan path) and link review |
| `/books/:id/diagnostic` | Adaptive diagnostic |
| `/system` | Health checks, auth mode, settings (time zone, micro-retrieval times, bedtime), usage, builds |

## The daily session

`pages/Session.tsx` follows "How a client walks a `DailySession`" in the contract. The block on
screen is always the first one that is not `done` (inside a recall or practice block, the first
item that is not done), so leaving and coming back resumes in the right place; the server holds
the state, the page holds none that matters. "End session" jumps to the close block.

| Block | What the page does |
|---|---|
| `forecast` | 0-100% → `dailyForecast` |
| `recall`, `practice` | per item: `item` → `answer` (`context` is `practice` when `reason` is `new`, else `review`) → `blockDone` with `item_id` when the learner moves on. The concept's name is shown before the answer only for `new` items |
| `concept` | `components/concept.tsx` with the daily `session_id`, then `blockDone` (never `completeConcept`). `reading: true`, or a scenario that has gone missing: the node's description and citations, and "I've read it" |
| `self_explain` | the scenario's text, a timed textarea → `selfExplain`, rubric and spot-check → `blockDone` |
| `apprentice` | `session/Apprentice.tsx`: flag steps and argue, or accept the solution; 422 and 503 leave the turn unused; the conversation is rebuilt from `ApprenticeEpisode.turns` on resume |
| `mission` | `session/Mission.tsx`: two situations (tool, number, confidence), then the boundary question; the pair type is shown only when the server sends it |
| `oral` | a free-text item with a countdown from `item.free.seconds`, typed (`spoken: false`) |
| `close` | "want to come back?" 1-5, optional forecast of tomorrow's recall → `endDaily`, then the summary |

Time: each item and block reports its own active seconds to `blockDone`. Apprentice turns and
mission situations already carry their time in their own calls, so those two blocks report only
what is left over. The whole session's active time survives a reload (`localStorage`) and goes to
`endDaily`.

Everything a model grades (free-text items, self-explanations, the mission's boundary answer)
is shown through `FreeGradeView` in `components/answer.tsx`: score, rubric marks, wrong claims,
feedback, the model answer, and a spot-check. When the grader was unreachable (`pending`) the
spot-check is required before moving on.

## How simulations are isolated

Simulation code is written by a model, so it never runs in the app's origin:

```
app page ──postMessage──▶ <iframe sandbox="allow-scripts" srcdoc> ──▶ Blob Web Worker
```

- The iframe has an opaque origin: no cookies, no storage, no access to the page, and no
  credentialed access to `/api`.
- Inside it, a Web Worker built from `sim_core.js` + `runner_src.js` runs the trials, so a slow
  or runaway simulation cannot freeze the UI. Cancelling a run destroys the iframe.
- `sim_core.js` is imported as raw text from `../src/crucible/sandbox/sim_core.js` — the very file
  the Node verifier runs before an item ships — so the browser and the verifier cannot drift.
- If a browser refuses a Worker inside the sandboxed frame, the runner falls back to time-sliced
  execution in the frame itself (same code, same messages).

## Two kinds of simulation

`ScenarioView.sim.kind` says which contract the model-written code follows (a missing `kind`,
as in scenarios stored before the field existed, means `"trial"`):

| | `"trial"` | `"model"` |
|---|---|---|
| Code defines | `trial(params, rng)`: one random trial | `model(params)`: one number, no randomness |
| Shown by | `SimView`: the running estimate settling as trials accumulate | `CurveView`: a response curve, revealed left to right |
| Sandbox message | `run` → `progress`… `done` | `sweep` → `curve` |

The contract has a third kind, `"scene"` (a drawing the page redraws as the sliders move).
This build does not draw it yet: `simDrawable()` in `src/lib/sim.ts` says so, and such a
scenario is taken through the flow without its picture (prediction, verdict against the exact
value, explanation). `types.ts` carries the Stage 4 types (`Scene`, capstones, push, offline,
the self-experiment proper) so that it stays in step with the contract, but their endpoints
and screens are not built.

For a model, the curve is the model's value as one parameter (`sim.sweep_param`, else the first
slider) sweeps its slider range with the others held fixed: every integer when the parameter is
an integer with at most 80 values, otherwise about 60 evenly spaced points, always including
the current value. The learner's prediction is a point at the setting it was made for; the true
value appears on the curve only when the reveal finishes. In the Explore step, moving the swept
slider travels along the curve already drawn; moving any other slider redraws it. A setting
where the model has no answer (it throws, or returns a non-finite number) is a gap in the curve.

### Message protocol

Page → frame:

```ts
{ type: "run", runId, code, params, seed, estimand: "mean" | "variance",
  outcome: "bernoulli" | "numeric", totalTrials, statBatches, pace?: { early, late } }
```

Frame → page:

```ts
{ type: "ready", mode: "worker" | "inline" }            // once, after the worker probe
{ type: "progress" | "done", runId,
  n, accepted,                 // trials run / trials not rejected by the condition
  estimate, se,                // SimCore.summarise over equal-size batches (batch-means SE)
  min, max, batches, total,
  samples: { value, label }[], // the first 12 trials
  tally: { success, fail } | null,                                   // bernoulli outcomes
  hist: { lo, hi, bins, counts, integer } | null }                    // numeric outcomes
{ type: "error", runId, message }
```

Trials are grouped into `statBatches` equal batches for the statistics. Only the first batch is
split into small growing chunks (10, 20, 50, … trials, ~260 ms apart) so the learner watches the
estimate settle; the rest arrive ~45 ms apart. A 200,000-trial run takes about 4–5 seconds.

## The mock (`npm run dev:mock`)

State lives in memory and is lost on a full page load, so follow links rather than reloading.

- **Odds & Ends** (book 1) is mid-course: a saved plan, queues with questions, reports with data.
  Its session contains every block type. The suggested concept ("Conditional probability") comes
  with a Flawed Apprentice episode that has two planted errors; picking "Expected waiting time"
  on the Today page gives one with none.
- **A Large Synthetic Textbook** (book 2) is brand new: empty reports, and nothing to learn
  until "Prepare now" has run.
- The stand-in grader marks a key point as met when the answer contains certain words. Two
  phrases reach the failure paths by hand: an answer containing `grader offline` comes back
  ungraded (`pending`), and an apprentice argument containing `referee offline` gets a 503.
  The third question of the pre-sleep five is always ungraded the first time.
- Profile import: any `.zip` gives the same redacted preview. It contains a name ("Priya") that
  no rule catches; add it under "Names to strip", upload again, and it is replaced.

## Smoke tests

`npm run e2e` builds the mock bundle, serves it, and runs every script (the list is in
`e2e/run.cjs`). `session.cjs` and `stage23.cjs` take `VIEW=phone|desktop` and
`SCHEME=light|dark`, and at every screenshot check that nothing is wider than the viewport,
that on a phone nothing tappable is under 40px tall, and that the interface copy has no
exclamation marks. Screenshots go to `e2e/shots/`, named after the viewport and scheme.

## Rules the UI relies on the server for

The UI never grades anything and never holds an answer early: exact values, explanations and
solutions only arrive in responses to a committed prediction or answer. Scenario text may contain
`{{name}}` placeholders, which the UI fills with the current slider values (`src/lib/params.ts`).
