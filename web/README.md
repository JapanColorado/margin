# Margin web UI

React + Vite + TypeScript single-page app for Stages 0 to 4, installable as a phone app (a
PWA) that can run the next sessions without a connection. It talks to the Python server
through the contract in [`../docs/api.md`](../docs/api.md); `src/api/types.ts` mirrors that file
type for type.

## Run

```bash
npm install

npm run dev        # http://localhost:5173, proxies /api to http://127.0.0.1:8000 (margin serve)
npm run dev:mock   # same UI on in-memory fixtures; no backend needed
npm run build      # typecheck + production build into dist/ (served by `margin serve`)
npm run e2e        # mock build + browser smoke tests of every screen (Playwright is a dev dependency; once: `npx playwright install chromium`)
npm run e2e -- session   # only the scripts whose name contains "session"
E2E_PORT=4199 npm run e2e   # serve the mock build on another port (default 4173)
node scripts/make-icons.cjs   # redraw public/icons/*.png (only when the mark or colours change)
```

Nothing is loaded from a CDN: KaTeX (with its fonts), cytoscape and the Markdown pipeline are
bundled, so the UI works offline.

## Layout

| Path | What |
|---|---|
| `src/api/` | `types.ts` (the contract), `client.ts` (HTTP), `index.ts` (the `api` object every screen calls: it forwards to the HTTP client, the mock, or an offline session's stand-in, and retries after the access-token prompt), `auth.ts` (that prompt's state), and the in-memory mock (`VITE_MOCK=1` only): `mock.ts` (Stages 0-1, plus the items, learner model, stand-in grader and jobs every stage shares), `mock_learn.ts` (Stage 2), `mock_stage3.ts` (Stage 3), `mock_stage4.ts` (capstones, cumulative exam, grading record, token, push, the experiment), `mock_offline.ts` (bundle and sync), `mock_starters.ts` (starter textbooks and the setup guide), `mock_reader.ts` (the Reader's sittings), `mock_api.ts` (assembles them) |
| `src/sim/` | Simulation sandbox: `sandbox.ts` (iframe + worker plumbing), `runner_src.js` (trial batching and pacing; model sweeps; scenes, and withholding a scene's answer) |
| `src/components/` | `SimView` (random trials: convergence chart, tally/histogram), `CurveView` (deterministic models: response curve), `SceneView` (drawn scenes), `FigureView` (a question's figure, and a graph question answered on it: see "Figures and graph questions"), `drawing.ts` (the canvas pieces scenes and figures share: axes, regions, curves, labels placed off the ink, hit testing), `chart.ts` (shared canvas helpers), `plots.tsx` (the Progress charts), `GraphCanvas` (cytoscape: chapter tiles, or one chapter's concepts), `help.tsx` (`Term`, `Hint`, `ScreenIntro`, `MoreDetails`: see "Built-in explanations"), `Markdown`, form controls (`controls.tsx`), `concept.tsx` (one concept's simulation on the Reader's "Try it" card: Predict → See what happens → explore it; what follows the prediction, the note on a tempting answer, comes with the predict result), `BookPassage` in `controls.tsx` (the book's own words beside an answer: the first passage quoted, every source as a chip), `answer.tsx` (answering one item; rubric marks, spot-check, the note on what an answer did to the learner model), `transcript.tsx` (where a free-text answer comes from: typed, or spoken and transcribed by the browser), `Capstone`, `CumulativeExam`, `PushSetting`, `TokenGate`, `SignInGate`, `summary.tsx`, `SettingsCard`, `ConfigFields` (a card of config.toml values on a Settings tab: typed inputs, percentages, back to the default, environment locks), `SettingsHead` (`SettingsPage`: the Settings heading, tabs and shared width), `JobCard`, `StarterShelf` (a card per starter textbook: licence and credit line, what is prebuilt, import and retry; the Library and the setup guide), `BookUpload` (the Library's drop zone, also in the guide), `ProfileAbout` (interests, projects, background: Profile and the guide), `PlanForm` (goal, minutes, days, exam date and the forecast: the Plan page and the guide) |
| `src/reader/` | The Reader (see "The Reader"): `UnitView` (one sitting: the book's blocks and the questions between them), `Question.tsx` (a question asked in the reading, and its result), `TryScenario` (the concept's simulation after its passage), `ReadBlock` (the session's `read` block), `ReaderPage` (`/read/:unitId`), `ContentsPage` (`/chapters/:id/read`), `engine.ts` (the server's rules for a sitting and for grading its answers, used by the mock and by an offline session) |
| `src/session/` | The blocks of a daily session: `blocks.tsx` (recall/practice, concept, self-explanation, oral), `Apprentice.tsx`, `Mission.tsx`, `common.tsx` |
| `src/offline/` | Offline sessions: `idb.ts` (a promise wrapper over IndexedDB), `store.ts` (what the device keeps), `api.ts` (an `Api` built from the bundle, with local grading and the event log), `OfflinePanel.tsx` (the Today page's side: download, stored, start, sync) |
| `src/pwa/` | `register.ts` (registers `public/sw.js`, production builds only) |
| `src/lib/` | `sim.ts` (which contract a scenario uses, which parameter to sweep, the one-sentence description of a curve), `grading.ts` (the server's number parser, on the calculator's engine, and grading rules, `graphMarked` / `graphCorrect` for graph answers, for offline grading), `settings.ts` (settings fetched once and shared), `online.ts`, `mode.ts` (is this an offline session), `book.ts` (the last-used book), `format.ts`, `hooks.ts`, `params.ts` |
| `src/pages/` | One file per route |
| `src/styles.css`, `src/styles/` | The base stylesheet, and one file per group of screens (`learn.css` shared idioms, `session.css`, `today.css`, `progress.css`, `profile.css`, `capstone.css`, `experiment.css`, `offline.css`, `welcome.css` (the setup guide and the starter shelf)), each imported by the pages that use it |
| `public/` | Served as it is from the site root: `manifest.webmanifest`, `sw.js` (the service worker, plain JS), `icons/` |
| `scripts/` | `make-icons.cjs` (draws the icons with Playwright) |
| `e2e/` | Playwright smoke tests against the mock build (see "Smoke tests"); `lib.cjs` is their shared plumbing and layout checks; `real.cjs` runs against a live server |

## Routes

| Route | Screen |
|---|---|
| `/` | Library: upload; the chapter list leaves out covers, contents and indexes, and shows appendices on request; each book card has a progress trail (added, mapped, first chapter ready, placement quiz (optional), studying), exactly one primary next step, a button under the Map and Progress links (Map its concepts, Prepare chapter N, Take the placement quiz with Skip, or Study today; a running build's job card takes its place until a chapter is ready), top-up offers for chapters prepared after the quiz, the chapter table, links to the map and Progress, and Manage this book (map again, placement questions for the rest, retake, delete). Starter textbooks open in a dialog from a Choose starter button beside Choose file (the main button while the library is empty), listing those not imported yet. A first visit is sent to `/welcome` (see below) |
| `/welcome` | The setup guide: Setup (what Margin is, the health checks, with the fix for a missing Claude sign-in or Node) → Book (a starter, an upload, or a book already in the library) → You (interests, projects, background; optional) → Plan (minutes, days, goal: the chapters that are ready by default; the forecast once saved) → Start (summary, Open Today, the diagnostic and the map). The server remembers the step and the book; "Skip setup" and finishing end it |
| `/today`, `/progress`, `/map` | Redirect to the last-used book (kept in `localStorage`), or the only book; otherwise a short list to pick from |
| `/books/:id/today` | Today: what is due / learnable / learned / mastered, the plan's forecast, start or continue the daily session (the card reads top to bottom: its title with the session's length, "What to read next" offering two or three sections of the book, each named by its chapter, its title, the concept it introduces when the title does not already say it, and its reading time; "In this session", the outline of the one chosen, each part with its colour and icon from the session strip; then Start session, for the plan's minutes a day, and Light session, the ten-minute one), under a rule, six tiles each pressed as a whole (quick questions, bedtime five, unseen tests, offline sessions in a dialog, Prepare now (counting what is still needed, the questions for the next sections of the book among it: `stock.read_needed`), and the way to the Tests page for a cumulative exam), then the plan beside the week's reviews; the "have to be prepared first" card takes the session's place when nothing can start, and the offline card appears on the page itself only when a session waits to be synced or is in progress. Without a connection: what is stored on the device, and "Start the offline session" |
| `/books/:id/offline` | A session run from the offline bundle: the same page and blocks as `/sessions/:dailyId`, talking to `offline/api.ts` |
| `/books/:id/plan` | Plan editor: whole book or chosen chapters, minutes a day, days a week, exam date; shows the resulting forecast |
| `/sessions/:dailyId` | The daily session: walks the blocks in order and resumes at the first one not done (see below) |
| `/books/:id/micro`, `/books/:id/presleep` | Micro-retrieval (one tap per question) and the pre-sleep five |
| `/books/:id/progress` | Progress: Memory, Self-judgement and Experiments tabs (`?tab=calibration`, `?tab=experiments`). Memory: how much is learned (four tiles and a bar), recall chance by band beside the unseen-test scores, then the memory model's own track record. The calibration curve of the learner's confidence is on Self-judgement only. Experiments holds the self-experiment's state with its way in, and the spot-the-mistake trial. Nothing on the page is folded |
| `/profile` | Settings → Profile: interests, projects, background; the staged import of Claude's memory (every redacted file in full, grouped by folder, each with a tick; files under `people/` and private topics start unticked; "would be sent" counts follow the ticks); derived claims and priors |
| `/chapters/:id` | Chapter: "Read the chapter" first (the primary way in, except for a textbook-only chapter of the experiment); the concepts as a status list (known, read, not read yet, from `ChapterDetail.concepts` and the map's `state`) with one action each: "Practise" once read or known, otherwise "Read its section" (the sitting whose `node_ids` include it, from `readerContents`); baseline timer, mark complete, the capstone (write one; a model to code against checks, or a memo / derivation graded against a rubric), sealed tests |
| `/chapters/:id/read` | The chapter's sittings in order: minutes and questions for each, a read mark, "Already known, skipped by your sessions" for one whose concepts are all known |
| `/read/:unitId` | One sitting read outside a session (see "The Reader"); finishing it marks it read, then offers the next one |
| `/concepts/:nodeId/practise` | Practise one concept on demand: `variants` one at a time with `ItemAnswer` (`context: "practice"`, no session id, logged like the quick questions), never-attempted problems first; says plainly when only problems seen before are left, and when there are none; back to the chapter after the last |
| `/audit` | Settings → Question check: the item audit (error-rate measure) |
| `/tests`, `/tests/:id` | Sealed tests (chapter, diagnostic check, cumulative): list, "Write a cumulative exam", take once, score only |
| `/experiment` | The pilot report (every chapter built for either arm); links to each book's experiment proper |
| `/books/:id/experiment` | The self-experiment proper: protocol and pair builder, the draft (pairs, pre-registration with preview), registration behind a confirmation, then the frozen text, the builds, the units by pair with their tests, speed-ups by delay, the kill rule, exclusions |
| `/books/:id/graph` | Concept map, at two levels so it never draws a whole book: one tile per chapter, then one chapter's concepts (`?chapter=ID`, `&node=ID`); Options: colours by status or by recall chance, other kinds of link, the plan's goal; the link check (`?check=1`) |
| `/books/:id/diagnostic` | Placement quiz (adaptive); `?chapters=<ids>` is a top-up over those chapters only |
| `/help` | How it works: the loop in six steps, what each screen is for, and every term in plain words (the glossary the popovers read from) |
| `/settings` | Settings → General (the cog in the top bar): theme (Auto / Light / Dark), time zone, micro-retrieval times, bedtime, push notifications for this device, "Run the setup guide again"; a failing health check in plain words. `/system` redirects here |
| `/settings/claude` | Settings → Claude: the one switch between the Claude plan and an API key (and the key: from the environment, or pasted and saved on the server, shown only by its last four characters), spending and preparing, the model and effort of each role (refusing a solver equal to the author), usage so far |
| `/settings/studying` | Settings → Studying: reviews and sessions (target retention, warm-up, stock, confidence levels, the apprentice), the placement quiz, preparing material, the memory model (fit / defaults) |
| `/settings/books` | Settings → Books: reset a book's progress, or chosen chapters' (a dry run counts what would go, then typed confirmation); material is kept |
| `/settings/system` | Settings → System: health checks, version, data directory, the config file's path, the access token (set, change, remove), background jobs |

## Navigation and built-in explanations

The top bar has five destinations (Today, Library, Progress, Map, Tests); on a phone they are a
tab bar at the bottom. At its right-hand end are a light/dark switch, a cog for **Settings** (seven
tabs, every one at the same 860px width (`SettingsPage` in `components/SettingsHead.tsx`): General,
Claude, Studying, Books, Profile, Question check and System), and
**About** (`/help`). Both experiments are reached from Progress.

The interface explains itself in four ways, all in `components/help.tsx`:

- `lib/glossary.ts` is the single list of specialised words: the name the interface uses and what
  it means in plain English. It also maps the API's enums to those names (`STATUS_NAME`: a
  concept is known / shaky / not known yet / not seen yet; `RECALL_NAME`: fresh / fading /
  slipping / likely forgotten). Use these, never the API's own words, in copy.
- `<Term k="due" />` prints a glossary word with a dotted underline; hover, focus or tap shows
  its meaning (the same text as its entry on `/help`). `<Hint />` is a small "?" for one-off notes.
  Native `title=` is not used for explanations: it does nothing on a phone.
- `<ScreenIntro id=… />` is a card at the top of a screen on the first visit (remembered per
  device in `localStorage`, `margin.intro.<id>`); once dismissed it is gone, and
  `/help` can bring them all back.
- `<MoreDetails>` is a fold, and is used sparingly: only for something long and rarely needed
  (a book's management actions, a frozen pre-registration text, the map's correction form).
  Numbers a screen shows are shown outright; what is not worth showing is left out.

## The concept map

A book has 150 to 400 concepts, which no drawing makes readable at once, so `GraphPage` shows two
levels and `GraphCanvas` never holds more than a few dozen boxes:

- **Book view**: one tile per chapter with a bar of its concepts by status (or recall chance).
  `chaptersOf()` adds up the prerequisite links between chapters; an arrow is drawn only for the
  two earlier chapters a chapter leans on most, and dropped when a longer drawn route already
  says it. Layout: dagre, top to bottom.
- **Chapter view**: that chapter's concepts, layered by what needs what. The other chapters it
  touches are stubs in a row above (it builds on them) and a row below (they build on it), with no
  lines; which concept needs which is in the side panel. Clicking a stub opens that chapter.

The side panel is the same content as a list (it is the way in on a phone): chapters with their
bars, a chapter's concepts, or one concept (description, sources, what it needs and opens the way
to, and "Read its section" to the Reader and "Practise" once it has been read or is known). The learner's numbers are shown; the tools for correcting the map are folded. Search opens the
match inside its chapter. The place is in the address, so the browser's Back works.

## The setup guide

On load, `App.tsx` asks `api.onboarding()` once, and only when the address is `/` and the
device is online. When `show` is true it replaces `/` with `/welcome`; a deep link is never
redirected, and a failed request leaves the Library where it is. The guide sends
`setOnboarding({step})` on every step (the first one marks it started) and `{book_id}` when a
book is chosen, so a guide left half way resumes there. The plan and start steps need a book;
without one the guide stays at the book step. "Skip setup" and every way out of the last step
send `{completed: true}`. Settings' "Run the setup guide again" sends `{restart: true}` and opens
`/welcome`. When a step changes, its heading takes the focus.

Importing a starter (`api.importStarter`) is a single request that can take a minute, because the
server downloads the PDF. A failed download still imports the book (`file: "missing"`): the card
says that pages of the book cannot be shown and offers "Try the download again", which is the same
request (it is idempotent).

## The daily session

`pages/Session.tsx` follows "How a client walks a `DailySession`" in the contract. The block on
screen is always the first one that is not `done` (inside a recall or practice block, the first
item that is not done), so leaving and coming back resumes in the right place; the server holds
the state, the page holds none that matters. "End session" jumps to the close block.

| Block | What the page does |
|---|---|
| `forecast` | 0-100% → `dailyForecast` |
| `recall`, `practice` | per item: `item` → `answer` (`context` is `practice` when `reason` is `new`, else `review`) → `blockDone` with `item_id` when the learner moves on. The concept's name is shown before the answer only for `new` items. Beside Check, "I have no idea" sends `{unknown: true}` (counted wrong, nothing graded). The result shows the note on a foreseen wrong answer (`note_md`, under "About this answer") when there is one, the working, and the book's passage quoted in full under "From the book" |
| `read` | `reader/ReadBlock.tsx`: the sitting `block.unit_id` (its title in the block head), read with its questions (see "The Reader") with the daily `session_id`, then `blockDone` with the active time. This is how new material comes in |
| `self_explain` | `selfExplainContext` (a prompt to explain, in your own words, a concept read earlier in the book, and about how long it takes), a timed textarea → `selfExplain` with the prompt's `item_id`, then the marking against the key points, the book's passage (`citations`; there is no model answer) and the spot-check → `blockDone`. Nothing to predict first. Offline the prompt comes in the bundle (`nodes[id].explain`) and the answer is graded on sync |
| `apprentice` | `session/Apprentice.tsx`: flag steps and argue, or accept the solution; 422 and 503 leave the turn unused; the conversation is rebuilt from `ApprenticeEpisode.turns` on resume |
| `mission` | `session/Mission.tsx`: two situations (tool, number, confidence), then the boundary question; the pair type is shown only when the server sends it |
| `oral` | a free-text item spoken aloud: the browser's speech recognition (`SpeechRecognition` / `webkitSpeechRecognition`, continuous, interim results, `navigator.language`) fills an editable transcript; a countdown from `item.free.seconds` starts with the speech and counts overtime instead of cutting off; typing is always possible. Sent with `context: "review"` and `spoken: true` only when recognition produced the text. No API (Firefox, most desktop Safari) or a refused microphone: it says so and the field is typed into |
| `close` | "want to come back?" 1-5, optional forecast of tomorrow's recall → `endDaily`, then the summary |

Time: each item and block reports its own active seconds to `blockDone`. Apprentice turns and
mission situations already carry their time in their own calls, so those two blocks report only
what is left over. The whole session's active time survives a reload (`localStorage`) and goes to
`endDaily`.

Block titles are generic ("Read", "Flawed Apprentice"); the concept's name is
`Block.node_name` and is shown only where it cannot give the method away: after the prediction
for a new concept, after the exchange for the apprentice, after both situations of a mission,
with the result of a review.

Everything a model grades (free-text items, self-explanations, the mission's boundary answer)
is shown through `FreeGradeView` in `components/answer.tsx`: score, rubric marks, wrong claims,
feedback, the model answer, and a spot-check. When the grader was unreachable (`pending`) the
spot-check is required before moving on. A spot-check that changes a grade comes back with the
node's state in the learner model, which is shown with it.

## The Reader

New material is read in the book's own text, one sitting (`ReaderUnit`, a section or part of one)
at a time: a daily session's `read` block, or `/read/:unitId` outside a session. Nothing a model
wrote is shown as reading; the model only labels blocks and places questions between them.

- `UnitView` renders the blocks in order with `Markdown`: headings by level (the section's own
  heading is the title above, not repeated), a page marker in the margin where a page of the book
  begins (`paged` only), a figure as the book's drawing (`readerFigureUrl`, its description as the
  `alt` text) or, without one, its description in words. Blocks labelled `cut` (filler) and
  `aside` are folded to one quiet line ("Left out as filler" / "Aside" and the first words).
- The reading stops at the first question not yet dealt with: nothing after it is rendered. A
  question card is dealt with once answered; the faded problems once no step is `ask` (or "Skip
  these problems"); the simulation once a prediction was made (or "Skip the simulation"). Skips
  are remembered on the device (`margin.reader.<unitId>.passed`).
- The book's text is set as a page (a book face, about 68 characters a line) on the paper
  background; every question is a card of its own with a named tag, so what is the author's and
  what is the app's is never in doubt: "Check yourself" (a question on what was just read),
  "Before you read on" (a guess before the book gives a result: the passage that gives it is
  held back until the answer, then shown, marked as the book's answer), "Your turn" (problems
  built like the book's worked example, one at a time, with less done for you each time: steps
  worked for you, the step asked, steps answered with their working, steps still locked), "Try
  it" (the concept's simulation: `TryScenario`, the concept core without the book's passage; a
  page read outside a session predicts without a session id).
- A question (`reader/Question.tsx`) has a confidence tap, "Check" and "I have no idea"; the
  answer call returns the unit as it now reads, which replaces the page's copy. The result says
  right, not right or no answer given, the answer against the exact one (or the right option
  marked), a note only for a mistake the author foresaw, and the working. It praises nothing and
  never guesses at what the learner thought.
- Finishing: the session block's `blockDone` (which marks the sitting read and its concepts
  studied), or `readerDone` on the page of its own, then "Read the next section".
- `reader/engine.ts` is the server's rules without the server: how a sitting reads given the
  answers so far, and how one answer is graded (with the note on a foreseen mistake). The mock
  and an offline session both use it; an offline session rebuilds the whole sitting from the
  bundle's view and its sealed key, reads the key only after an answer is in the log, and logs
  each answer as a `read_answer` event.

## The calculator

Arithmetic, routine algebra and routine calculus are rarely what an item tests, so every item
that allows it has a **Calculator** button under its question (`ItemPrompt`; missions place
their own). `ItemView.calculator` says what is allowed: `full`, `arithmetic` (no derivatives,
integrals, sums, products or equation solving, for an item that tests one of those) or `none`
(no button). Sealed tests follow the same field. The calculator is Study Reader's, ported: its
engine, its panel (`calculator.html`) and its MathLive typing.

- `calc/store.ts` knows where the calculator is offered ("sites": item prompts on screen, each
  with its level and book) and which numeric answer boxes exist. It is small and imported by the
  pages; the panel, the engine and MathLive are lazy chunks loaded on first use, which the
  service worker caches like any other, so the calculator works in an offline session once it
  has been opened online.
- `calc/engine.ts` is `src/margin/calc/engine.py` line for line: Python's expression grammar
  (`parse.ts`) evaluated over a fixed list of nodes and functions, with Python's numbers
  (`num.ts`: whole numbers and decimals stay exact as BigInt fractions, floats behave as
  CPython's). Lines: `x = 2.5`, `ans`, `f(x) = x^3 + 2x` (or `g(x, y) = …`), `f(2)`, `f'(2)`,
  `f''(x)` (a formula while `x` has no value), `diff`, `integral` (adaptive Gauss–Kronrod,
  `analysis.ts`; limits may be infinite), `sum`, `prod`, `solve(x^2 = 2, x)` with a guess or two
  limits. `symbolic.ts` differentiates exactly in place of SymPy (the written form may differ
  from the Python side's, the value may not). `latex.ts` turns MathLive's LaTeX into a line
  (implicit products, `\frac`, `\int_a^b … dx`, `\sum`, `\frac{d}{dx}`, `∂`, thousands separators,
  currency) and a line into LaTeX. `tests/test_calc_parity.py` holds it to the Python engine on
  the fixtures in `tests/calc_cases.json`.
- `calc/Panel.tsx` is the panel, after Study Reader's: a history of rows (the line as typed, its
  result typeset with KaTeX, thousands separators as Desmos shows them, a switch between decimal
  and fraction, a definition's derivative and a plot of the function and its derivative: drag to
  pan, Ctrl+scroll or pinch to zoom, double-click to reset), the MathLive input (`calc/MathField.tsx`,
  `calc/mathlive.ts`: `/` stacks a fraction, `^` a power, `sqrt`, `ddx`, `partial`, `int`,
  `sum`, `prod`, `'` for a prime, → steps out) with the result shown while typing, ↑ / ↓ for
  earlier lines, Enter to work it out, Escape to clear and then close. A click on a row puts its
  result in the input (a solution's chip, that solution); a double-click edits the line; a
  right-click (a long press) opens its menu: copy, edit, delete. RAD/DEG switches the angle
  unit and is remembered.
- The history is the book's (`calc/history.ts`, in localStorage, by `ItemView.book_id`; items
  without one share a history): reopening the book's items brings back its rows, its variables,
  functions and `ans` (numbers by their stored values, definitions read again).
- `calc/givens.ts` offers the formulas of the question that can be taken over as they stand
  (`$k = 4.5\,\text{N/m}$`, `$f(x) = 3x^2 - 2x$`), read from the TeX that KaTeX keeps in its
  annotation, with Study Reader's two shapes, and only when a fresh calculator reads them and
  nothing in them is unknown. Each gets a small button beside it in the item's text
  (`components/CalcImport.tsx`, drawn by `Markdown` inside a `CalculatorSiteContext`): one click
  opens the calculator with it defined, keeping what was being typed. The button loads
  `givens.ts` (and so the engine) only when a formula with an equals sign is shown in an item
  that allows the calculator.
- "Put … in the answer box" writes the last value into the answer box of the item the panel
  was opened from, through that box's own `onChange`; it never submits.
- The panel is a sheet across the bottom on a phone (lifted above the phone's keyboard with
  `visualViewport`, and above MathLive's with its `geometrychange` event) and sits beside the
  page on a wide screen. Keystrokes in it do not reach the page's shortcuts.

The numeric answer box (`AnswerInput` in `components/controls.tsx`) is a MathLive field too
(`calc/AnswerField.tsx`, a lazy chunk; a plain text box stands in while it loads, or if it
cannot be loaded): typed like the calculator, with MathLive's keyboard on a touch screen, where
it does not take focus by itself. What it holds is converted to the plain expression the server
reads (`latex.ts::latexToExpr`) before it reaches the page's state, so answers are sent as text.
In the e2e scripts, `lib.cjs`'s `fillAnswer` / `answerOf` set and read it.

## How simulations are isolated

Simulation code is written by a model, so it never runs in the app's origin:

```
app page ──postMessage──▶ <iframe sandbox="allow-scripts" srcdoc> ──▶ Blob Web Worker
```

- The iframe has an opaque origin: no cookies, no storage, no access to the page, and no
  credentialed access to `/api`.
- Inside it, a Web Worker built from `sim_core.js` + `runner_src.js` runs the trials, so a slow
  or runaway simulation cannot freeze the UI. Cancelling a run destroys the iframe.
- `sim_core.js` is imported as raw text from `../src/margin/sandbox/sim_core.js` — the very file
  the Node verifier runs before an item ships — so the browser and the verifier cannot drift.
- If a browser refuses a Worker inside the sandboxed frame, the runner falls back to time-sliced
  execution in the frame itself (same code, same messages).

## Three kinds of simulation

`ScenarioView.sim.kind` says which contract the model-written code follows (a missing `kind`,
as in scenarios stored before the field existed, means `"trial"`):

| | `"trial"` | `"model"` | `"scene"` |
|---|---|---|---|
| Code defines | `trial(params, rng)`: one random trial | `model(params)`: one number, no randomness | `scene(params)`: a drawing (curves, marked points, shaded regions) whose answer is a feature of it |
| Shown by | `SimView`: the running estimate settling as trials accumulate | `CurveView`: a response curve, revealed left to right | `SceneView`: the drawing itself, redrawn as the sliders move |
| Sandbox message | `run` → `progress`… `done` | `sweep` → `curve` | `scene` → `scene` |

For a model, the curve is the model's value as one parameter (`sim.sweep_param`, else the first
slider) sweeps its slider range with the others held fixed: every integer when the parameter is
an integer with at most 80 values, otherwise about 60 evenly spaced points, always including
the current value. The learner's prediction is a point at the setting it was made for; the true
value appears on the curve only when the reveal finishes. In the Explore step, moving the swept
slider travels along the curve already drawn; moving any other slider redraws it. A setting
where the model has no answer (it throws, or returns a non-finite number) is a gap in the curve.

A scene is part of the question, so unlike the other two it is on screen **before** the
prediction. Its answer must not be: the sandbox is asked with `withhold: true`, and
`withholdAnswer()` in `runner_src.js` removes the answer from the scene before it is posted to
the page (so the page does not hold it early, not even in memory): `answer` and
`derived.from_picture` are null; when the answer is a marked point's coordinate, that point,
every other point sharing one of its coordinates, and every region with a corner at the
answer's coordinate are left out; when it is a region's area the region is drawn but its size
is not stated; when it is a curve's height, points standing at that x are left out. After the
prediction the full scene is asked for, what was held back fades in, and the prediction is
drawn as a dashed line against the true value. In the Explore step every slider movement
re-evaluates the scene (at most once per animation frame, one request in flight) over a faint
ghost of the drawing at the starting values; the number shown is `api.exact`'s once it
arrives, the scene's own until then. A scene that throws shows the same error line as the
other two forms. The canvas has a text alternative (`aria-label`) and a visible key under it
that lists the marked points and shaded areas with their numbers; both list only what is drawn.
Curve colours are four fixed hues (`--scene-1..4` in `styles.css`), checked pairwise for
colour-vision deficiency and contrast in both schemes; curves of the same `group` share a hue.

When the answer is a marked point's coordinate, the withheld frame also carries
`mark: {coord: "x" | "y"}` (which axis the answer is read on, nothing else; `null` otherwise).
In the predict step (`components/concept.tsx`) the learner can then tap or drag on the drawing:
a dashed guide follows the pointer on that axis, the value (rounded to a tenth of the tick
spacing) is written into the prediction box, and it is sent as the prediction's `text` like a
typed number. The box stays, and a number typed into it moves the guide.

### Message protocol

Page → frame:

```ts
{ type: "run", runId, code, params, seed, estimand: "mean" | "variance",
  outcome: "bernoulli" | "numeric", totalTrials, statBatches, pace?: { early, late } }
{ type: "sweep", runId, code, params, name, values }      // name: the parameter swept, or null
{ type: "scene", runId, code, params, withhold }          // withhold: keep the answer in the sandbox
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
{ type: "curve", runId, xs, ys, value }                  // a sweep: ys[i] null where the model fails
{ type: "scene", runId, scene, withheld,                // SimCore.evaluateScene(SimCore.compileScene(code), params),
  hidden: { points, regions },                          // minus the answer when withheld; how much was left out
  mark }                                                // withheld and the answer is a point's coordinate: {coord}; else null
{ type: "error", runId, message }
```

A `run` or `sweep` always gets a fresh worker (terminating it is the only way to stop a tight
loop). A `scene` reuses the worker when it is idle, and the compiled function with it, because
a slider drag asks for the same code at many settings.

Trials are grouped into `statBatches` equal batches for the statistics. Only the first batch is
split into small growing chunks (10, 20, 50, … trials, ~260 ms apart) so the learner watches the
estimate settle; the rest arrive ~45 ms apart. A 200,000-trial run takes about 4–5 seconds.

## Figures and graph questions

Any item may carry a `figure` (`ItemView.figure`): the textbook's diagram for the situation, as
data the server already validated, drawn by `components/FigureView.tsx` with the same canvas
pieces as a scene (`components/drawing.ts`). A figure states no values: no number tags on the
drawing, no table of coordinates or areas, and its text alternative (`aria-label`) names the
curves, points and areas without coordinates, because reading them off may be the question.
`ItemPrompt` draws a figure under the setup text for every kind except `graph`.

An item of kind `graph` is answered on its figure (`ItemView.graph.mode`):

| Mode | The learner | Sent as `graph` |
|---|---|---|
| `regions` | taps every shaded area that applies (again to take one back) | `{marks: [...]}` |
| `point` | taps the one marked point (within 30px counts) | `{marks: [id]}` |
| `curve` | taps the one curve (within 24px) | `{marks: [id]}` |
| `shift` | picks the curve that moves, then one of the two `directions` | `{curve, direction}` |
| `place` | taps or drags anywhere on the plot; the point is rounded to a tenth of the tick spacing | `{x, y}` |

```tsx
<FigureView figure={…} graph={spec} value={answer} onChange={setAnswer} disabled={busy} reveal={result.graph} />
// or, for an item: <GraphField item={item} value={…} onChange={…} disabled={…} reveal={…} />
```

The canvas alone is neither accessible nor easy to hit on a phone, so under it is a row of
buttons, one per selectable mark (`aria-pressed`, at least 40px tall), kept in step with taps on
the drawing; `shift` adds the two direction buttons, `place` two number boxes labelled with the
axis names and the point in words. Hand-in stays disabled until enough is marked
(`lib/grading.ts::graphMarked`). With `reveal` (the `GraphReveal` of a graded answer, or the
audit's `graph_key`) nothing responds to the pointer: right marks are drawn in the key's colour
and labelled "right answer", a wrong pick is hatched and dashed and labelled "your answer", and
`shift` / `place` draw `figure_after` (the moved curve with its old place dashed; the point where
it belongs). Unseen tests and the placement quiz send `graph` and show no reveal.

`GraphField` (the same component) is the answer field in the session's item card
(`ItemAnswer`, also on the practise page), the queues, unseen tests (`Tests`), the placement
quiz (`Diagnostic`) and the question check (`Audit`, with the key and the figure code). An
offline session grades a graph answer from the sealed key with `graphCorrect`, the server's rule
(sets equal for regions; the one id for a point or a curve; curve and direction for a shift; for
a place, within 6% of the plot, each axis scaled by its range), and logs it in the `answer`
event's `graph`.

## The mock (`npm run dev:mock`)

State lives in memory and is lost on a full page load, so follow links rather than reloading.

- The Reader: chapter 6 of book 1 ("Conditional Probability") has three sittings. 6.1 has every
  kind of question (a choice whose option B has a note on it, a guess before the book's result
  with two blocks held back, two faded problems of two steps, and the simulation of "Conditional
  probability" at the end), filler, an aside, a figure described in words and one drawn; 6.2 has
  a question whose foreseen wrong answer (1/4) has a note, and a table; 6.3 is plain text and
  passed over by the sessions. Every other chapter has one plain sitting per concept, with the
  concept's simulation at its end when it has one. A session reads the sitting that introduces
  the concept chosen on Today (6.1, then 6.2 in a long session; "The tax wedge" is read with its
  drawn scene).
- Ordinary questions: the second review question (the roulette wheel) has a note on its first
  option, and the first (the marbles) on 0.4.
- **Odds & Ends** (book 1) is mid-course: a saved plan, queues with questions, reports with data.
  Its session contains every block type. The suggested concept ("Conditional probability") comes
  with a Flawed Apprentice episode that has two planted errors; picking "Expected waiting time"
  on the Today page gives one with none; picking "The tax wedge" gives a sitting whose
  simulation is a drawn scene (also at `/read/1205`). Chapter 12 has four more sittings for the
  other simulations of the fixtures: `/read/1206` a response curve (tax incidence), `/read/1207`
  a curve with a gap, `/read/1208` a model with no sliders, `/read/1209` a scene that throws at
  some slider values and whose answer is an area.
- Graph questions: choosing "The tax wedge" on Today gives a practice block of graph
  questions in every mode (`regions` on a tax diagram lettered A-D, `point`, `curve`, `shift`,
  `place`) and a numeric question with a figure (`mock_figures.ts`). The chapter 1 unseen test
  ends with a graph question, the placement quiz's third question is one, the question check
  ends with two, and the second offline session has a `place` question.
- Capstones: chapter 1 has a model to write (the starter fails four of its five checks),
  chapter 6 has none until "Write the capstone" has run (then a memo whose examiner is
  unreachable the first time, 503), chapter 7 a derivation with an earlier attempt.
- The experiment: book 1 has none. `localStorage["margin.mock.experiment"] = "partial"` or
  `"complete"` (then reload) starts it with one registered weeks ago, to see the later states.
- `?mocktoken=1` makes the mock demand an access token (`let-me-in`) like a server with
  `server.token` set; `?mocktoken=0` switches that off again.
- `?mocksignedout=1` (for the tab) stands for an expired Cloudflare Access login: every call
  fails as the HTTP client reports one, and the signed-out notice opens; `?mocksignedout=0`
  signs back in.
- `?sw=1` registers the service worker in the mock build (`?sw=0` removes it). With it, the
  browser's offline mode works as it does against a real server: the app starts from the
  cache and every API call fails.
- The setup guide is finished in the mock, so nothing is redirected. `?mockwelcome=new` (kept
  in localStorage) starts like a first visit: an empty library, a guide never run, and a health
  check saying Claude is not signed in. `?mockwelcome=started` keeps the books and leaves the
  guide at the book step; `?mockwelcome=0` goes back to the default. Three starter textbooks;
  "Calculus Volume 1" fails its download the first time.
- **A Large Synthetic Textbook** (book 2) is brand new: empty reports, and nothing to learn
  until "Prepare now" has run.
- Builds started from the Library run one at a time per book, as on the server: a chapter
  whose job waits shows "Waiting to prepare", and asking for it again returns the same job.
  An uploaded book walks the whole way: Map its concepts (four concepts a chapter), Prepare
  chapter 1 (its placement questions come with it), the placement quiz, then a later chapter's
  top-up offer (`?chapters=` on the quiz page). Chapters of an experiment and textbook-only
  chapters never get placement questions (`deriveBook` in `mock.ts`).
- The stand-in grader marks a key point as met when the answer contains certain words. Three
  phrases reach the failure paths by hand: an answer containing `grader offline` comes back
  ungraded (`pending`), an apprentice argument containing `referee offline` gets a 503, and a
  capstone text containing `examiner offline` gets a 503.
  The third question of the pre-sleep five is always ungraded the first time.
- Two concepts of book 1 stand on the placement quiz alone and offer "Mark as not known"
  (`placedUntaught` in `mock.ts`): the fourth question of the pre-sleep five, and "General
  addition rule" in the map. Marking one sends it back to not seen yet; the undo (offered on the
  spot, and on the concept in the map) restores it.
- Profile import: any `.zip` gives the same redacted preview. It contains a name ("Priya") that
  no rule catches; add it under "Names to strip", upload again, and it is replaced. A second
  uncued name ("Tomasz") is only in the full text, not in the sample.
- `window.__marginMock` is the mock API itself, for the smoke tests (fast-forwarding a
  session, seeing what a screen sent).

## Smoke tests

`npm run e2e` builds the mock bundle, serves it, and runs every script (the list is in
`e2e/run.cjs`). All but the three oldest take `VIEW=phone|desktop` and `SCHEME=light|dark`,
and at every screenshot check that nothing is wider than the viewport, that on a phone nothing
tappable is under 40px tall, and that the interface copy has no exclamation marks. Any browser
console error fails a script. Screenshots go to `e2e/shots/`, named after the viewport and scheme.

| Script | What it walks |
|---|---|
| `model.cjs`, `pages.cjs` | the response-curve simulation on a sitting's "Try it" card (reveal, sliders along and across the curve, a gap, a single value, the audit view), every other screen |
| `session.cjs` | a whole daily session, every block type: a review's foreseen mistake with its note, the working and the book's passage; the book's section read with its questions and simulation (and a second sitting in the long session); "I have no idea" on a practice question |
| `reader.cjs` | the Reader: a session's read block (the text up to the first question and no further, filler folded, a foreseen mistake with its note, "I have no idea" on a prediction and the held-back passage appearing, two problems step by step, the simulation skipped, the book's drawing, finishing), the chapter page's concept list (status, "Read its section", "Practise") and practising one concept twice (the second time every problem has been seen), a chapter's sittings (read mark, minutes, passed over), a sitting on its own page and the next one |
| `stage23.cjs` | Today (and its outline following the options), plan, Progress (with the grading record), queues, Profile with the import and its full view, settings, the map, the cumulative exam |
| `scene.cjs` | a drawn scene: the answer withheld before the prediction (in the DOM, in the canvas's text alternative, and in what the sandbox posts), predicting by marking the drawing (a tap and a drag fill the box, nothing more is revealed), the reveal, sliders, a scene that throws, offered after a sitting of the book in a session, in the audit |
| `graph.cjs` | graph questions in a session's practice: each mode chosen on the drawing and with its buttons, the key absent before the answer, what is sent, the reveal (a wrong pick set apart, the figure afterwards); a numeric question with a figure; an unseen test and the placement quiz (sent, nothing revealed); the question check with the key marked |
| `oral.cjs` | the oral block with a scripted fake `SpeechRecognition`: live transcript, an edit, `spoken: true`, spot-check; a refused microphone with overtime and a self-scored answer; no speech API at all |
| `capstone.cjs` | model capstone fail → fix → pass, code kept over a reload; writing a capstone; memo with a 503, then graded; derivation history |
| `experiment.cjs` | create (and a refused unit) → edit text and pairs → register behind the confirmation → the report while building, empty, partial and complete |
| `pwa.cjs` | manifest and icons; the service worker registering and caching; starting offline; the token prompt; the push toggle, a test ping, and the worker's notifications |
| `welcome.cjs` | the setup guide on a first visit (a deep link left alone, the checks with the sign-in fix, importing a starter, "About you" skipped, a plan for the ready chapters, the summary, Today); the Library's starter dialog with a failed download and its retry; resuming, Back and focus, "Skip setup"; an empty library's shelf; "Run the setup guide again" |
| `calculator.cjs` | the calculator opened from a sealed test: typing in its MathLive field, the level each item allows (arithmetic only refuses derivatives, sums and solving; the full one differentiates, solves, integrates and sums), the decimal / fraction switch and thousands separators, a function's derivative and plot, a solution clicked into the input, degrees, ↑ for earlier lines, a row's menu, the history kept for the book, the question's formulas as one-click buttons, a result put into the item's own answer box, the sheet on a phone above MathLive's keyboard, and the answer box (a MathLive field) reading expressions typed and pasted |
| `placement.cjs` | a book from upload to study: the progress trail and the one primary step at each stage, the job card naming the chapter and its stage, the placement quiz (Resume and "Discard and start again" for a run in progress, the summary's copy, Back), a chapter queued behind another job and not queued twice, the top-up offer on the card and the chapter page, the top-up quiz scoped to that chapter |
| `settings.cjs` | every Settings tab at one width; the plan / API switch refused without a key, a key pasted (only its end shown) and forgotten; a spending value saved and back to its default; a value locked by an environment variable; the models card's solver guard; the Studying tab's percentages refused out of order, then saved; a chapter reset (counted, typed confirmation, done); the access token; `/system` redirecting |
| `offline.cjs` | download the bundle, go offline, a whole session (with a reload in the middle; a sitting of the book graded and opened on the device, its answers logged as `read_answer`), sync with the real grades beside the provisional ones, a duplicate sync, the provisional second session with a graph question graded on the device and a scene |

What the tests fake, because a headless browser cannot do the real thing: speech recognition
(a scripted stand-in), the push subscription (`PushManager.subscribe` returns a made-up one)
and push delivery (the worker's `push` handler is driven through the DevTools protocol, not by
a push service), and "offline" (the browser's offline mode). Nothing is installed. `pwa.cjs`
launches the full Chromium build (`channel: "chromium"`), because the default headless shell
refuses notification permission whatever is granted; if that build is missing it falls back
and prints `SKIP push`.

## The installable app

### Access token

When the server has `server.token` set, every `/api/*` call except `/api/auth` answers 401
without it. `src/api/index.ts` catches a 401, opens one full-screen prompt
(`components/TokenGate.tsx`), posts the token to `/api/auth` (the server answers with an
HttpOnly cookie), and retries the request that failed; requests that fail meanwhile wait on the
same prompt. A wrong token says so and the prompt stays.

### Signed out of Cloudflare Access

Behind Cloudflare Access (the hosted server, `docs/design.md` 3.5), the login in front of the
server can expire while a page is open. Access then answers in the server's place: a redirect
to its login page on another origin, which `fetch` cannot follow, so the call fails like a
network error. `src/api/client.ts` tells the two apart with one probe of `/api/health` that does
not follow redirects (an `opaqueredirect` means Access), and treats a 401 or 403 that is not JSON
the same way; either is a `SignedOutError`. `src/api/index.ts` then opens the full-screen notice
(`components/SignInGate.tsx`), whose one button reloads the page: the navigation goes through
Cloudflare's login and comes back. Nothing waits on it; the call that failed fails.

Two more things make the app work behind Access: the manifest link carries
`crossorigin="use-credentials"` (a manifest fetched without the login cookie would get the login
page), and the service worker leaves `/cdn-cgi/*` (the login's own steps) alone and never keeps a
redirected answer as the shell.

### Manifest, icons, service worker

`public/manifest.webmanifest` (standalone, starts at `/today`, light-scheme colours) and
`public/icons/` are linked from `index.html`. The icons are drawn by
`node scripts/make-icons.cjs` (Playwright rasterising an SVG of the top bar's mark); the PNGs
are committed, so run it only when the mark or the colours change.

`public/sw.js` is plain JavaScript with no build step. `margin serve` serves the files of
`dist/` at the site root, so `/sw.js` and `/manifest.webmanifest` work as they are, and the
worker's scope is the whole app. It is registered by production builds only (not by
`vite dev`; in the mock build only with `?sw=1`). What it does:

- navigations: network first, the answer kept as the app shell, the shell served when the
  network fails;
- `/assets/*`, `/icons/*`, the manifest: cache first (asset names are content-hashed);
- `/api/*`: never touched, never cached;
- nothing is precached by name. On installation, and on every online start, it reads the
  shell and caches what the shell refers to: the entry script and stylesheet, the chunks named
  in the entry script, the `woff2` fonts named in the stylesheet. One online visit is enough
  to start offline;
- `push`: a notification with fixed text from `{kind, n}` alone ("3 quick questions are due",
  "Tonight's five are ready", "Test notification"); `notificationclick` focuses an open window
  and routes it (or opens one) to `/books/{book_id}/micro`, `/presleep`, or `/today`;
- the cache is versioned (`VERSION` in `sw.js`); older versions are deleted on activation.

Limits: assets of earlier deployments stay in the cache until `VERSION` is bumped. A page
image in a citation is an `/api` request and is not available offline (the quote is).

### Push notifications

Settings → General → "Notify this device" (`components/PushSetting.tsx`). It needs a secure
context, a service worker and Web Push, and says which is missing; then it asks for
notification permission, subscribes with the server's VAPID key (`api.pushKey()`), sends the
subscription (`api.pushSubscribe`) and sets `Settings.push`. Switching it off unsubscribes this
device and sets `push: false`. A ping carries only `{kind, n, book_id}`, and passes through the
browser vendor's push service.

### Offline sessions

On Today, "Make the next two sessions available offline" stores `api.offlineBundle(bookId, 2)`
in IndexedDB (`margin-offline`, stores `bundles` and `sessions`). Without a connection
(`navigator.onLine` false, or a request that got no answer at all), Today shows what is stored
and "Start the offline session".

An offline session runs on the **same** session page and blocks as an online one.
`pages/OfflineSession.tsx` builds an `Api` from the bundle (`offline/api.ts`) and installs it
with `setApiOverride`: while it is on screen, every `api.x()` call is answered on the device.
That stand-in:

- serves items, scenarios, missions, node descriptions and the sittings of `read` blocks from the
  bundle (no apprentice blocks: they need the referee);
- reads a `sealed` blob (base64 of JSON: encoded, not encrypted) only after the attempt it
  answers has been written to the log;
- grades numeric, choice and graph answers (and "I have no idea", logged as `unknown: true`, with
  the note on a foreseen mistake from the sealed `mistakes`), a sitting's questions
  (`reader/engine.ts`) and predictions by the server's rules, ported in
  `lib/grading.ts` (the number parser; within 2%, or the exact value rounded to 2-4 significant
  figures; whole numbers exact; hit / near / miss by the scenario's tolerance);
- answers free text, self-explanations and mission boundary answers as `pending`, with the
  model answer and the rubric points; the existing "score yourself" path then collects a
  provisional score, which stays on the device;
- has no learner-model notes, and no exact value away from the default slider
  settings (the explore step shows the simulation's own number and says so);
- writes every event, in the contract's `OfflineEvent` form with its time, to IndexedDB before
  the call answers. A reload or a closed tab resumes at the first block that is not done.

Back online, Today shows "1 offline session to sync" → `api.offlineSync`. The report shows the
server's summary and, for each written answer, the grader's score beside the provisional one.
If the grader was unreachable during the sync too (`pending`), the provisional score is sent
through the spot-check for that attempt and stands as the grade. The synced log is deleted
(a `duplicate` answer is treated the same), and refreshing the stored sessions is suggested,
because the second one was composed before the sync.

Limits: speech recognition generally needs the network, so offline the oral block is typed; an
offline session's log has no place for the note or the forecast of tomorrow, so the close block
does not ask for them; reporting an item needs the server.

## Rules the UI relies on the server for

Online, the UI never grades anything and never holds an answer early: exact values,
explanations and solutions only arrive in responses to a committed prediction or answer (a
scene's answer is stripped inside the sandbox until then). Offline it grades only from the
bundle, and only after the attempt is in the log. Scenario text may contain `{{name}}`
placeholders, which the UI fills with the current slider values (`src/lib/params.ts`).
