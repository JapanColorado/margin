# Margin web UI

React + Vite + TypeScript single-page app for Stages 0 to 4, installable as a phone app (a
PWA) that can practise a stored batch of questions without a connection. It talks to the Python server
through the contract in [`../docs/api.md`](../docs/api.md); `src/api/types.ts` mirrors that file
type for type.

## Run

```bash
npm install

npm run dev        # http://localhost:5173, proxies /api to http://127.0.0.1:8000 (margin serve)
npm run dev:mock   # same UI on in-memory fixtures; no backend needed
npm run build      # typecheck + production build into dist/ (served by `margin serve`)
npm run e2e        # mock build + browser smoke tests of every screen, a phone in dark and a desktop in light, 6 scripts at a time (Playwright is a dev dependency; once: `npx playwright install chromium`)
npm run e2e -- practice  # only the scripts whose name contains "practice"
npm run e2e -- questions,drafts  # those whose name contains either
E2E_ALL=1 npm run e2e    # every script in all four looks (phone and desktop, light and dark): before merging a big branch
E2E_JOBS=1 npm run e2e   # one script at a time, each one's output as it comes (E2E_JOBS: how many at once, default 6)
E2E_PORT=4199 E2E_OUTDIR=dist-mock-b npm run e2e   # another port (default 4173) and build directory (default dist-mock): two runs side by side
node scripts/make-icons.cjs   # redraw public/icons/ (only when the mark or colours change)
```

Nothing is loaded from a CDN: KaTeX (with its fonts), cytoscape and the Markdown pipeline are
bundled, so the UI works offline.

There is one KaTeX: `package.json`'s `overrides` makes rehype-katex and remark-math use the
page's own, whose stylesheet is the one loaded (another version writes class names that stylesheet
does not style: vector arrows vanish, fractions fall apart). The e2e audit checks it on every
screenshot, with no formula left undrawn. TeX written for MathJax (Anki's cards: `align` inside a
line, `_\vec{a}`, `\unicode`, `\array`, an inline `\tag`) is rewritten into what KaTeX draws by
`lib/tex.ts::katexCompat`, in `Markdown.tsx` and `MathText.tsx` alike.

## Layout

| Path | What |
|---|---|
| `src/api/` | `types.ts` (the contract), `client.ts` (HTTP), `index.ts` (the `api` object every screen calls: it forwards to the HTTP client, the mock, or offline practice's stand-in, and retries after the access-token prompt), `auth.ts` (that prompt's state), and the in-memory mock (`VITE_MOCK=1` only): `mock.ts` (Stages 0-1, plus the items, learner model, stand-in grader and jobs every stage shares), `mock_learn.ts` (Stage 2: Today, Practice's queue, plan, settings, measures), `mock_stage3.ts` (the apprentice and missions, opened and written on demand), `mock_stage4.ts` (grading record, token, push, the experiment), `mock_offline.ts` (the offline batch for a scope and its sync, applying each event once), `mock_starters.ts` (starter textbooks and the setup guide), `mock_reader.ts` (the Reader's sittings, a citation's place and excerpt), `mock_cards.ts` (decks, cards of every type, card practice, rewards, card statistics and the cards' FSRS parameters; `cardSide` is what `mock_learn.ts` merges into Practice's queue), `mock_figures.ts` (the figure fixtures), `mock_chat.ts` (chats with scripted, streamed replies, notes and a unit's highlights), `mock_questions.ts` (select-all, error reports, undoing a rewrite), `mock_drafts.ts` (Make a deck / Improve with Claude), `mock_anki.ts` (Migrate from Anki), `mock_audio.ts` (Open web page…, Fetch a fresh copy, a unit's narration and audio, Render on Colab and its states), `mock_api.ts` (assembles them) |
| `src/components/` | `FigureView` (a question's figure, and a graph question answered on it: see "Figures and graph questions"), `drawing.ts` (the canvas pieces of a figure: axes, regions, curves, labels placed off the ink, hit testing), `chart.ts` (shared canvas helpers), `plots.tsx` (the Progress charts), `GraphCanvas` (cytoscape: chapter tiles, or one chapter's concepts), `help.tsx` (`Term`, `Hint`, `MoreDetails`: see "Built-in explanations"), `Markdown`, form controls (`controls.tsx`), `BookPassage` in `controls.tsx` (the book's own words beside an answer: the first passage quoted, every source as a chip), `SourceModal` (a chip opened: the Reader's text of that section at the cited block, or the page), `answer.tsx` (`ItemAnswer`: answering one item; rubric marks, spot-check, the note on what an answer did to the learner model), `Calculator` and `CalcImport` (see "The calculator"), `PushSetting`, `TokenGate`, `SignInGate`, `summary.tsx` (the plan's forecast in a line), `SettingsCard` (time zone, interests, push, the daily reminder), `ConfigFields` (a card of config.toml values on a Settings tab: typed inputs, percentages, back to the default, environment locks), `SettingsHead` (`SettingsPage`: the Settings heading, tabs and shared width), `MemoryModelCard`, `JobCard` (a job by its name, "Preparing chapter 3, Truth Tables" or "Mapping the concepts"; its state in a few words when not running ("Waiting to start", "Paused for the usage limit · resumes …", the error); "Now:" and its stage while running, unless that repeats the name; the meter; its cost at list price; a right-click menu (a long press) with Stop, Resume and Show the log, the log shown under it on request; Resume also a button on a failed job, or one paused with no time to resume at), `StarterShelf` (a card per starter textbook: licence and credit line, what is prebuilt, import and retry; the Library and the setup guide), `BookUpload` (the Library's drop zone, also in the guide), `PlanForm` (goal, minutes, days, exam date and the forecast: the Plan page and the guide), `BookStanding` (`PlanLine` and `MaterialCard`, a book's plan and preparing ahead, on its page; `usePrepare`, the prepare job and Prepare now, shared with Today's book lines), `BookMode` (`ModeBadge`, `ModeSwitch`), `bookState.ts` (where a book stands, shared by the Library's rows and the book's page: its chapters' states, the next step, the "where" line, a job in a word, the Library's order), `MorePractice` (More practice on a concept or at a section's end: ask, being written, ready with a link to practise it), `OpenWebPage` (the Library's Open web page… and its dialog), `WebBookControls` (a web book's address and Fetch a fresh copy with its report), `RenderControls` (Render on Colab: the state, progress, Stop rendering, what blocks it) |
| `src/reader/` | The Reader (see "The Reader"): `UnitView` (one sitting: the book's blocks and the questions between them), `Question.tsx` (a question asked in the reading, and its result), `ReaderPage` (`/read/:unitId`), `ContentsPage` (`/chapters/:id/read`), `engine.ts` (the server's rules for a sitting and for grading its answers, used by the mock), `readAloud.ts` (the read-aloud player: one `<audio>` for the app, the device's voice when a unit has no audio, Media Session and the Android app's media and speech messages), `ReadAloud.tsx` (`ReadAloudButton` for the row under a section's title, the bar, the sentence and word highlighted) |
| `src/practice/` | Practice's pieces (see "Today and Practice"): `CardAnswer.tsx` (a card of any type, its rating row, `choiceOrder`, the image-label masks), `CardEdit.tsx` (Suspend, Flag, Edit opening the full editor, Report error), `Picker.tsx` (decks or books, chapters, sections; Ctrl/Shift/long press), `scope.ts` (a scope as the query, as picker rows, and remembered on the device), `rewards.tsx` (player bar, goal ring, calendar, forecast strip, achievements, the quiet notes) |
| `src/questions/` | The Questions page's pieces (see "Questions"): `CardEditor.tsx` (the full editor: `CardFieldsEditor`, `CardEditorPanel` for a saved card, `NewCardPanel`, `CardEditorDialog` for Practice), `cardData.ts` (the cards a group's fields make and what practice shows of each: a port of `cards/model.py`), `CardPreview.tsx`, `columns.ts` (the browser's columns, remembered), `Sidebar.tsx` (saved searches, flags, decks and their management, tags, types), `SearchHelp.tsx`, `Reschedule.tsx` (Set due date, Forget), `MakeDeck.tsx` (Make a deck and Improve with Claude dialogs), `Drafts.tsx` (a draft's page), `AnkiImport.tsx` (Migrate from Anki) |
| `src/chat/` | Chats and notes (see "Chats and notes"): `store.ts` (the panel's state: open, which view, the chat on screen, the place it was opened from, the passages waiting to be sent), `ChatPanel.tsx` (`ChatDock`, the panel; the list of chats, each with its menu; a chat with its messages, composer, Stop, regenerate, edit, copy, rename, throwaway and delete), `NotesPanel.tsx` (a book's notes, copy, edit, delete, export, a new note), `ReaderTools.tsx` (`ReaderChatButtons`, the Reader's Ask Claude, Chats and Notes under a section's title; the selection popup, the highlights, `useFigureAsk`: Ask about this figure in a figure's menu), `PracticeChat.tsx` (Ask Claude on a card or problem), `Viz.tsx` (a reply's visualisation in a sandboxed frame), `text.ts` (a selection's text with its formulas as TeX, and finding a quote in the page) |
| `src/session/` | What is opened from a concept: `Apprentice.tsx` (the Flawed Apprentice exchange), `Mission.tsx` (a transfer mission), `common.tsx` (their shared pieces); `pages/ConceptActivity.tsx` opens them |
| `src/offline/` | Offline practice: `idb.ts` (a promise wrapper over IndexedDB), `store.ts` (what the device keeps: the batch and the events), `api.ts` (an `Api` built from the batch, with local grading, records every event), `sync.ts` (sends the events, the report, syncing by itself), `OfflinePanel.tsx` (`OfflineKeep`, the control on Practice and Today: keep, what is kept, Sync now and the report; `OfflineHome`, Today and Practice without a connection) |
| `src/pwa/` | `register.ts` (registers `public/sw.js`, production builds only) |
| `src/lib/` | `grading.ts` (the server's number parser, on the calculator's engine, and grading rules, `graphMarked` / `graphCorrect` for graph answers, for offline grading), `settings.ts` (settings fetched once and shared), `online.ts`, `mode.ts` (is this offline practice), `book.ts` (the last-used book), `glossary.ts`, `unknown.ts` (the last concept marked as not known), `native.ts` (the Android app's bridge), `theme.ts`, `format.ts`, `hooks.ts` |
| `src/pages/` | One file per route |
| `src/styles.css`, `src/styles/` | The base stylesheet, and one file per group of screens (`learn.css` shared idioms, `session.css` (Practice's items, the apprentice and missions), `practice.css` (Practice's overview, cards, ratings, summary, rewards, Stats), `today.css` (Today's book lines, a book's plan and preparing ahead on its page, the plan editor), `reader.css`, `progress.css`, `experiment.css`, `offline.css`, `calculator.css`, `settings.css`, `library.css`, `help.css`, `questions.css` (the browser, the editor, drafts), `anki.css`, `welcome.css` (the setup guide and the starter shelf), `readaloud.css` (the read-aloud bar and highlight, a web book's and Render on Colab's controls, Settings → Read aloud)), each imported by the pages that use it |
| `public/` | Served as it is from the site root: `manifest.webmanifest`, `sw.js` (the service worker, plain JS), `icons/`, `viz/` (D3 and Chart.js, inlined into a chat's visualisation when its code uses them) |
| `scripts/` | `make-icons.cjs` (draws the icons with Playwright) |
| `e2e/` | Playwright smoke tests against the mock build (see "Smoke tests"); `lib.cjs` is their shared plumbing and layout checks; `real.cjs` runs against a live server |

## Routes

| Route | Screen |
|---|---|
| `/` | Library (`pages/Library.tsx`): one short row per book, the book read last first (`last_read_at`; books never opened after them, the one added last first). A row has its title (author muted), its mode (`ModeBadge`'s words, plain), one line on where the owner is ("Chapter 3 of 21 · 18 prepared · read today", "Chapter 2 of 26 · read 2 days ago", "Not started", or how far a new book is set up), a running job in a word or two, and one main button: Continue (or Start) reading, Open, Find its chapters, or a new book's next step (Map its concepts, Prepare Chapter N, Take the placement quiz); only the first row's is filled. The title's link covers the row, so a tap anywhere but the button opens `/books/:id`. Its right-click menu (a long press on a phone): Open, Continue or Start reading, Concept map and Progress (a Study book's), and Delete… behind the book page's confirmation (`useDeleteBook`). No chapter tables or folds. **Add book** at the top opens the drop zone, with **Open web page…** (an address fetched by the server into a Read-only web book, then its page; a private address or a page that is not an article refused with the reason) and Choose starter beside Choose file (the drop zone shows by itself while the library is empty, with Choose starter the main button); the starters open in a dialog listing those not imported yet. Jobs that belong to no book and the two latest failures are listed above the books. A first visit is sent to `/welcome` (see below) |
| `/books/:id` | A book's page (`pages/Book.tsx`), every control in view, in blocks (`BookSection`, each with its test id: a later book-level control mounts as one more line in `BookPage`). Header: crumbs, title (a double-click, or Rename in its menu, turns it into an inline form: Enter saves, Escape cancels; there is no Rename button), author, format and length, the mode with its switch, and the main actions (the next step while it is set up, with Start reading beside the placement quiz; then Continue or Start reading; Map, Progress). **Setting up** while a Study book is being set up: the trail (added, mapped, first chapter ready, placement quiz (optional), studying) and what the next step costs. Its jobs. **Chapters**: one table, Chapter | Pages | Concepts | Questions | Time | a state (questions with those turned down beside them, time in minutes, "21 min"; a chapter's title opens it; the last cell has Prepare, or Try again after "Failed", and while a chapter is being prepared or waits its state in words; a chapter not open to read yet, whose chapters before it on the map are not all read (`reading.after`, `waitingFor` in `bookState.ts`), says "After Chapter 6" in its place, and its title still opens it). A chapter's right-click menu (a long press on a phone): Open, Read (its contents, once prepared and open), Prepare (or Prepare again), and Mark read, or Mark unread once it is read or complete (`components/MarkRead.tsx`, `useMarkDialog`: a confirmation of two lines at most, from the dry run: concepts into Practice and the model time their questions take, text to prepare first; or what leaves Practice and the unseen test locking again; none while a `mark_read` job marks it, nor on a chapter of a self-experiment; there is no marking of the whole book), a studied chapter ✓ after its title, the chapter being read marked "reading", front and back matter left out and appendices on request; on a phone each chapter is its title with its Prepare or state, then its numbers with their nouns ("4 concepts"). **Concept map**: counts, Map the book again or Map the rest (the map itself opens from the header's Map; while mapping is the next step, the header has that button). **Placement quiz**: coverage, Take it (again; in the header instead while the quiz is the next step), Write the rest (Write the quiz while it has none), the placement check for chapters marked read (one line over all of them, `diagnostic_bank.check_chapter_ids`), top-up offers for chapters prepared after the quiz. **Plan** and **Preparing ahead** (`PlanLine`, `MaterialCard`, from the book's entry in `GET /api/today`; not before the book has concepts). **Self-experiment** (any book with chapters, Read only too): where it stands, Set one up / Continue setting up / Open it, its menu repeating that and, for a running one, Withdraw… behind its confirmation, and the withdrawn ones, each opening its record (name or menu) (`BookExperimentControls`). **Web page** for a web book: its address and Fetch a fresh copy with its report (`WebBookControls`). **Read aloud** for any book with chapters: Render on Colab, its progress, Stop rendering, or what blocks it (`RenderControls`). Delete this book. A Read-only book's page: the header with Continue reading (or Open), its chapters (none waits in a Read-only book), each opened from its title, with Open and Mark read or unread in its menu (or Find its chapters for a file without bookmarks), its jobs, Self-experiment, Web page and Read aloud, Delete. A web book's header says "Web page" and its site instead of a format and a page count, its chapter table has no pages column, and its Library row names the site until it is started |
| `/welcome` | The setup guide: Setup (one line on starters and on what uses the Claude plan, with a link to `/help`; the health checks, with the fix for a missing Claude sign-in or Node) → Book (a starter, an upload, or a book already in the library) → You (interests, a few lines that missions are set in; optional) → Plan (minutes, days, goal: the chapters that are ready by default; the forecast once saved) → Start (what is set up, then Open Today, the placement quiz and the map). The server remembers the step and the book; "Skip setup" and finishing end it |
| `/today` | Today, kept short (the owner's choice, 3 December 2026): what waits in Practice across every book and deck, as two big numbers (waiting: concepts and cards due, just read, to confirm; and new cards) with **Start practice** (`/practice?all=1`) and **Continue reading** (the next section, in the book last used); the level, streak and daily goal in one strip (hidden when rewards are off); **Books**, one line per book in progress (most recently used first): its title (to the book's page, `/books/ID`), the next section as a link to `/read/:unitId`, or why there is none ("being prepared" while a prepare job runs, a small **Prepare now** when the next sections' questions are not written and nothing runs, "everything in your goal is read", or "nothing ready to read"), and what waits in Practice for it (waiting, and new cards), with no other button; its right-click menu (a long press on a phone) has Open, Continue reading, Prepare now (while it is offered), Practise (`/practice?book=ID`), Concept map and Progress (the last two not for a Read-only book); on a phone the line wraps to two. Then the decks (due and new, each opening onto its subdecks, with ▶ to `/practice?deck=ID`, its one button; its menu: Practise, and Show its cards, `/questions?q="deck:NAME"`) and offline practice: the Keep button and its line, with no heading (`OfflineKeep` compact, for the scope Practice's picker remembers). Nothing else: the plan and preparing ahead are on the book's page, the coming week and the calendar on Stats. Without a connection: what is kept on the device, and "Start practice" from it |
| `/books/:id/today` | Redirects to `/today` (old links) |
| `/practice` | Practice. Without a query, the overview: two big numbers (waiting, new cards), **Start practice**, "5 questions", "5 minutes", the player bar (compact, as on Today) and the picker (tabs Decks and Books; a book opens onto its chapters in reading order and their card sections, with due and new for each; a click picks one, Ctrl+click or a long press adds one, Shift+click a range, the hint under it saying only the long press on a touch screen; kept in `localStorage`, `margin.practice.scope`). With a query (`?deck=`, `?book=`, `?chapter=`, `?tag=`, `?node=`, each repeatable and combined as a union, or `?all=1`; `&quick=questions` or `&quick=time`) a session: one question at a time from `GET /api/practice/next`, a concept problem answered with `ItemAnswer` or a card with `CardAnswer`; the head "Practice · {what}" (a concept or chapter, when the session is one) with the counts in a fragment under it ("3 due · 1 just read · 4 new"), no crumbs; the reason tag, a quick session's progress, the run of answers; at the end Study Reader's summary |
| `/reader` | The bar's Reader: the next section to read (in the book last used, else the first with one), or which books have nothing ready |
| `/stats` | Stats: card statistics for every card, a deck or a book (kept in `localStorage`, `margin.stats.scope`): today, counts by state, the coming week (concepts and cards stacked, `api.practiceForecast` for the scope picked), the practice calendar (one: with rewards on, the rewards' heat, every answer of either kind in every scope, the days a freeze covered outlined, with the streak's numbers; with rewards off, the picked cards'), answers over 30 days, the 30-day forecast, true retention, the four spreads (canvas bars, `BarChart` in `components/plots.tsx`); rewards with achievements; links to each book's Progress (calibration) and the unseen tests; every self-experiment (its menu: Open or Continue setting up, the book's experiments, the book), with a book picker to set one up or open a book's (`ExperimentPicker` in `components/BookExperiment.tsx`) |
| `/questions` | Questions: every card (see "Questions"). `?q=` is the search, `?card=ID` the card open in the editor; the sidebar (a deck's right-click menu, a long press on a phone: Rename or move…, New deck inside…, Delete…), columns, paging; a card's menu (Edit, Suspend or Unsuspend, Mark fixed, Move to deck…, Add or Remove tags…, Set due date…, Forget…, Improve with Claude…, Delete…), or the selection's when the row is selected; the bulk bar for a selection (Improve among its actions); Add card, Make a deck, Migrate from Anki; drafts not yet saved listed above the browser |
| `/questions/drafts/:id` | A draft from Make a deck or Improve with Claude: written by a job (followed on the page), then each card ticked by its box, with Tick or Untick, Edit and Drop (Keep as it is, for a card to improve) in its menu, the Verifier's checks, follow-ups, Save or Discard |
| `/questions/anki` | Migrate from Anki: the file sent in pieces, its decks picked, the import followed to its report; earlier imports, each with Report (or Open) and a menu repeating it with Forget |
| `/practice/offline` | Practice from the questions kept on the device: the same Practice view, talking to `offline/api.ts` |
| `/progress`, `/map` | Redirect to the last-used book (kept in `localStorage`), or the only book; otherwise a short list to pick from |
| `/books/:id/plan` | Plan editor: whole book or chosen chapters, minutes a day, days a week, exam date; shows the resulting forecast (finish date, study days left); "Back to the book" |
| `/books/:id/progress` | Progress: Memory, Self-judgement and Experiments tabs (`?tab=calibration`, `?tab=experiments`). Memory: how much is learned (a sentence, a bar, and two tiles: applied in a new setting, reviews so far), recall chance by band beside the unseen-test scores, then the memory model's own track record. The calibration curve of the learner's confidence is on Self-judgement only, with the record of checks on the grader. Experiments holds the book's self-experiment in a line with its way in (`BookExperiment`). Nothing on the page is folded |
| `/chapters/:id` | Chapter: "Read the chapter" in the head, beside the title, and under the title "Comes after Chapter 7, not read yet." for a chapter not open to read yet (the primary way in; for a reading-only chapter of a running experiment a card below says its questions and practice are off and what reading only asks); "Practise this chapter" (`/practice?chapter=ID`) once something in it is read or known; the concepts as a status list (known, read, not read yet, from `ChapterDetail.concepts` and the map's `state`), with no buttons: a concept's right-click menu (a long press on a phone) has, for one read or known with practice problems, "Practise this concept", "Argue with the apprentice" and "Try a mission", then for any "Read its section" (the sitting whose `node_ids` include it) and "Show on the concept map"; Mark reading complete only for a chapter of a self-experiment (any other Study chapter is complete once every section is read, which the server records by itself); sealed tests (one waiting says it opens once the chapter is read; a test's name opens it until it is taken, Take test stays a button once it is ready, and its menu has Take test or Details). A chapter of an experiment not prepared yet has no Prepare button: the experiment prepares it |
| `/concepts/:nodeId/apprentice`, `/concepts/:nodeId/mission` | The concept's apprentice exchange or transfer mission (`ConceptActivity`): opened with `POST /api/concepts/{id}/apprentice` (or `/mission`); when none exists yet, "Being written" with the job's progress, and it opens by itself when the job is done. When it is over: "Another one" (a fresh one, written if needed) and the way back to the concept. A concept with no practice problems says why nothing can be opened |
| `/concepts/:nodeId/practise` | Redirects to `/practice?node=ID` (old links) |
| `/chapters/:id/read` | The chapter's sittings in order: minutes and questions for each, a read mark, "Already known, skipped on Today" for one whose concepts are all known |
| `/read/:unitId` | One sitting (see "The Reader"); Next at its end marks it read and opens the chapter's next one |
| `/tests`, `/tests/:id` | Unseen tests (chapter, placement check): list, take once, score only. In the list a test's name opens it until it is taken; the only button is Take test, once it is ready; a row's menu has Take test or Details, Open the chapter and Open the book |
| `/books/:id/experiment` | A book's self-experiment (`pages/Experiment.tsx`), any book, Read only too (a note says what that means): protocol and pair builder (the chapters that cannot join folded, each with its reason), the draft (pairs, pre-registration with preview), registration behind a confirmation, then the frozen text, the one job preparing the chapters, the chapters by pair with their arm and tests (a chapter's menu: Open, Read, Take the +N-day test for one that has opened; Read it and Take it stay buttons too), speed-ups by delay, the kill rule, exclusions, and Withdraw behind a confirmation that says what happens; below, the book's withdrawn experiments (each with a menu: Open). Reached from the book's page (its Self-experiment section, which also has Withdraw, in its menu, and the withdrawn ones), its Progress and Stats (`components/BookExperiment.tsx`) |
| `/experiments/:id` | One experiment, read by its id: a withdrawn one is its record (the results taken by then, the frozen text). `/experiment`, the old pilot report's address, goes to Stats |
| `/books/:id/graph` | The concept map (its title links back to the book's page; a Read-only book's address goes to its page instead), at two levels so it never draws a whole book: one tile per chapter, then one chapter's concepts (`?chapter=ID`, `&node=ID`); Options: colours by status or by recall chance, other kinds of link, the plan's goal; the link check (`?check=1`). A concept's panel offers More practice once it is read. Right-click menus: a chapter in the side panel's list (Show its concepts, Open the chapter, Read), and a link in a concept's correction form (Reverse direction, Delete link; its type stays a field) |
| `/books/:id/diagnostic` | Placement quiz (adaptive); `?chapters=<ids>` is a top-up, or the placement check after Mark read, over those chapters only (at most 8 questions a chapter, set by the server) |
| `/help` | How it works: the loop in six steps, what each screen is for, and every term in plain words (the glossary the popovers read from) |
| `/settings` | Settings → General (the cog in the top bar): theme (Auto / Light / Dark), time zone, interests (read when a mission is written), push notifications for this device, the daily reminder ("Remind me to practise at", off by default), the setup guide in one row with Run again; a failing health check in plain words. `/system` redirects here |
| `/settings/claude` | Settings → Claude: **Claude access**, the one switch between the Claude plan and an API key for builds (and the key, which chats always use: from the environment, or pasted and saved on the server, shown only by its last four characters; Save key, Forget key), what chats may spend a month and this month's spend, spending and preparing, the model and effort of each role (the lists name no default; a row changed from its default offers "Back to the default (…)" naming it; a solver equal to the author is refused), usage so far |
| `/settings/studying` | Settings → Studying: reviews and practice (target retention, stock, confidence levels, study time a day for a new plan, the apprentice), the placement quiz, preparing material, the concepts' memory model (Fit parameters, Back to defaults) |
| `/settings/practice` | Settings → Practice: cards (new cards a day, desired retention, new versions of cards), rewards (on or off, the daily goal), and the cards' memory model: how many answers it can learn from, **Fit parameters** once there are enough, and Back to defaults |
| `/settings/read-aloud` | Settings → Read aloud: Kokoro's voice, the speed (2.3×), Skip silence, the Colab GPU; Google Colab: signed in or not with the sign-in steps, the free disk, the last render, Stop rendering while one runs, Check again |
| `/settings/books` | Settings → Books: a card per book with no buttons, and one line saying how to open a book's menu (right-click, or press and hold on a touch screen); the menu has Open and Reset progress…: reset a book's progress, or chosen chapters' (a dry run counts what would go, then typed confirmation); material is kept |
| `/settings/system` | Settings → System: health checks, version, data directory, the config file's path, the access token (Set token, Change token, Remove), background jobs |

## Navigation and built-in explanations

The top bar has five destinations (Today, Library, Reader, Practice, Stats); on a phone they are a
tab bar at the bottom. At its right-hand end are a light/dark switch, a cog for **Settings** (six
tabs, every one at the same 860px width (`SettingsPage` in `components/SettingsHead.tsx`): General,
Claude, Studying, Practice, Books and System), and **About** (`/help`). A book's page, its map,
chapters and placement quiz belong to the Library (its entry stays lit there); its Progress page,
the unseen tests and the self-experiment belong to Stats, which links them, and are reached from
the book as before (`/progress` and `/map` still go to the last book used).

## Right-click menus

Buttons are kept to what is essential: a page's main action, a form's Save and Cancel, answering.
The actions on one thing in a list (a book, a chapter, a deck, a card, a chat, a job, …) are in
that thing's menu, opened by right-clicking it, by a long press on a touch screen, or with the
keyboard's menu key or Shift+F10 on it (`components/ContextMenu.tsx`). A row whose one main step
matters (Continue reading on a Library row, Prepare on a chapter not prepared) keeps that button,
and its menu repeats it.

- `useContextMenu(items, { title })` gives the props to spread on the element; `items` (or a
  function giving them, called when the menu opens) are `{ label, onSelect, disabled?, danger?,
  testid? }`, `"-"` for a separator, and anything falsy left out. `title` heads the menu with
  what it acts on. One menu is open at a time, drawn by `ContextMenuHost` (in `App`), at the
  pointer and kept inside the window; Escape, a press elsewhere, scrolling or a new page closes
  it, and the arrow keys move through it.
- The innermost element with a menu takes the click. The browser's own menu is left alone in a
  text field and where text inside the element is selected (to copy it).
- A long press (500 ms, the finger still) opens it at the finger; the click that ends the press
  is not taken as a tap on the element, nor on the menu until the finger has lifted. On a touch
  screen an element with a menu selects no text under a long press and shows no system callout.
- `selectable: true` is for text someone may want to select and copy (a chat message, a note):
  the long press is left to the system's text selection, so the menu opens by right-click and
  the keyboard only, and those items keep their buttons on a touch screen (`useFinePointer()`).
- An item that needs a confirmation opens it from the row: a hook returns `{ ask, dialog }`
  (`useDeleteBook` in `components/DeleteBook.tsx`, `useMarkDialog` in `components/MarkRead.tsx`),
  and the row renders `dialog`.
- The e2e scripts drive menus with `openMenu`, `menu(target, label)` and `menuLabels` from
  `e2e/lib.cjs`: a real long press (touch events through CDP) in the phone look, a right-click on
  a desktop.

Explanations live on About (`/help`, `pages/Help.tsx`) and in `lib/glossary.ts`; a screen itself
says little, with the pieces in `components/help.tsx`:

- `lib/glossary.ts` is the single list of specialised words: the name the interface uses and what
  it means in plain English (what a chat is given is its `chat` entry). It also maps the API's
  enums to those names (`STATUS_NAME`: a concept is known / shaky / not known yet / not seen yet;
  `RECALL_NAME`: fresh / fading / slipping / likely forgotten). Use these, never the API's own
  words, in copy.
- Screens carry no introductions and no how-it-works paragraphs: a title, at most a one-line
  subtitle, and only what is needed to act. Plain words (known, mastered, read only, prepared,
  deck, …) are printed plain.
- `<Term k="unseen_test" />` prints a glossary word with a dotted underline; hover, focus or tap
  shows its meaning (the same text as its entry on `/help`). It is kept for genuinely specialised
  words, at their first use on a screen, never in a heading or a button. `<Hint />` is a small "?"
  for the rare thing nothing else explains (the reason tags "overconfident" and "confirm",
  true retention on Stats, a few of the experiment's terms). Native `title=` is not used for
  explanations: it does nothing on a phone.
- `<MoreDetails>` is a fold, and is used sparingly: only for something long and rarely needed
  (a frozen pre-registration text, the map's correction form).
  Numbers a screen shows are shown outright; what is not worth showing is left out.

## The concept map

A book has 150 to 400 concepts, which no drawing makes readable at once, so `GraphPage` shows two
levels and `GraphCanvas` never holds more than a few dozen boxes:

- **Book view**: one tile per chapter with a bar of its concepts by status (or recall chance).
  `chaptersOf()` adds up the prerequisite links between chapters; an arrow is drawn only for the
  two earlier chapters a chapter leans on most, and dropped when a longer drawn route already
  says it. The server works the arrows out (`Graph.chapters`, `learner/ahead.py::chapter_links`)
  because they also set the order of reading: a chapter is open once every chapter with an arrow
  into it is read, and one with none once the chapter before it is. `chaptersOf` draws
  `Graph.chapters`'s arrows when the server sends them and works them out itself only for an
  older server; `readingOrder` turns the rule into `Graph.chapters` for the mock. Layout: dagre, top to bottom, shaped by two more kinds of line from `layoutLinks`
  (`components/chapterLinks.ts`, which also holds `chaptersOf`): a chapter with no link to an
  earlier one (its links not found yet: the server links a chapter once every chapter before it
  is mapped, and not during a self-experiment) hangs under the chapter before it by a faint
  dashed line, and a row already holding four tiles sends the next to the row below by an
  invisible line, so the map grows down, not sideways. Neither is a link between concepts, and
  the legend does not list them. A chapter not open to read yet (`waitingFor` on the book's
  `ChapterSummary`, the same as its page's "After Chapter 6") is a faint tile with a dashed
  border, its hover says what it comes after, the legend counts them ("Not open yet 6"), and in
  the side panel its row, and its own panel once opened, says "After Chapter 6".
- **Chapter view**: that chapter's concepts, layered by what needs what. The other chapters it
  touches are stubs in a row above (it builds on them) and a row below (they build on it), with no
  lines; which concept needs which is in the side panel. Clicking a stub opens that chapter.

The side panel is the same content as a list (it is the way in on a phone): chapters with their
bars, a chapter's concepts, or one concept (description, sources, what it needs and opens the way
to, "Read its section" to the Reader, and once it has been read or is known "Practise this
concept", "Argue with the apprentice" and "Try a mission", each said to be unavailable, with the
reason, when it cannot be had). The learner's numbers are shown; the tools for correcting the map are folded. Search opens the
match inside its chapter. The place is in the address, so the browser's Back works.

## The setup guide

On load, `App.tsx` asks `api.onboarding()` once, and only when the address is `/` and the
device is online. When `show` is true it replaces `/` with `/welcome`; a deep link is never
redirected, and a failed request leaves the Library where it is. The guide sends
`setOnboarding({step})` on every step (the first one marks it started) and `{book_id}` when a
book is chosen, so a guide left half way resumes there. The plan and start steps need a book;
without one the guide stays at the book step. "Skip setup" and every way out of the last step
send `{completed: true}`. Run again on Settings' setup-guide row sends `{restart: true}` and opens
`/welcome`. When a step changes, its heading takes the focus.

Importing a starter (`api.importStarter`) is a single request that can take a minute, because the
server downloads the PDF. A failed download still imports the book (`file: "missing"`): the card
says that pages of the book cannot be shown and offers "Try the download again", which is the same
request (it is idempotent).

## Today and Practice

Today (`pages/Today.tsx`) composes nothing: it shows `GET /api/today` (the counts from both sides
as two big numbers, waiting and new cards, then the books), `GET /api/rewards` (the player bar,
`compact`) and `GET /api/practice/scopes` (the decks). A book's line reads its `TodayBook`: the next section is `/read/:unitId` for
`TodayRead.unit_id`; without one, `stock` says why (`text_needed` or `units_needed` with no
`job_id`: Prepare now, `POST /api/books/{id}/prepare`, after which the line watches the job and
reads Today again when it stops, as `components/BookStanding.tsx`'s `usePrepare` does on the book's
page). A Read-only book's line (`mode: "read"`) is its next section marked "read only" and its
cards; it never offers Prepare now. A book's line has no buttons but Prepare now: Practise
(`/practice?book=ID`) and the rest are in its right-click menu (a long press on a phone). The
top's Start practice is `/practice?all=1`, a deck's ▶ `/practice?deck=ID` (also in its menu, with
Show its cards);
offline practice (`OfflineKeep` compact: the Keep button and its line) once, after the decks.
Nothing sits under the big numbers (no line of counts, no "Next to read"). Since 3 December
2026 the plan's finish date (`PlanForecastLine`) and preparing ahead are on the book's page
(`/books/ID`), and the coming week and the practice calendar on Stats. Unseen tests and the placement quiz are
reached from the book's own pages, not from Today.

`pages/Practice.tsx` (`PracticeView`, shared with offline practice) asks
`api.practiceNext(scope)` for one entry and shows it: an `item` with `ItemAnswer`, a `card` with
`CardAnswer`; after "Next question" or a rating it asks again. The server decides the order
(`learner/practice.py`); the page keeps no queue of its own, so leaving and coming back simply
asks again. Each item answer goes to `api.answer` with the entry's `context` and no session id.
The page has no crumbs. Its head is "Practice", or "Practice · {what}" for one concept or
chapter, with the counts under it as one fragment while a question is on screen
(`practice-counts`: "3 due · 1 just read · 4 new", or "nothing else waiting"). Each entry has its
reason tag (cards: card due, new card, again soon; concept problems: due, shaky, overconfident,
confirm, new, extra, of which only overconfident and confirm carry a "?") and, for a repeated
item, a repeat tag; a concept just read is named above its problem, a review is not (the question
is its only cue). Ask Claude sits beside the tags (see "Chats and notes"). "I have no idea" sends
`{unknown: true}` (counted wrong, nothing graded); marking a placed concept as not known
(`can_mark_unknown`) asks for the next entry at once. When `next` is null the page shows a
heading ("That is everything for now", or "Nothing to practise right now"), the summary when
anything was answered, and Back (to Practice or Today, wherever the session started); "End
session" and the end of a quick session show the summary too, with Keep going while anything
waits.

A card (`practice/CardAnswer.tsx`) holds nothing of its answer until the attempt is recorded: a
self-rated card (self-check, both ways, fill-in, image labels) has **Show answer** (Space), which
records a provisional Missed (`api.revealCard`), then the four ratings (keys 1-4, Space for the
suggested Got it), each with when the card would come back; any rating but Missed replaces it
(`api.rateCardReview`). An auto-graded card (choice, true / false, calculation, short answer)
takes the answer and a confidence tap before Check (`api.answerCard`), then shows the rating it
earned (wrong: Missed; right at 40 / 70 / 95%: Shaky / Got it / Easy) with when it comes back; a
key or a tap changes it. A short answer's verdict can be overruled (`{verdict}`), and the rating
follows; one the grader could not mark is rated by the learner. Choices are drawn in a new order
for every showing (`choiceOrder`, Study Reader's rule). Text goes through `Markdown rich` (Anki's
HTML, sanitised; `\htmlClass{cloze}` allowed in math; bare image names served from
`/api/media/`). Suspend and Edit ask for the next entry; an edit to a card already answered keeps
the answer on screen. Rewards: after each answer `api.rewards(since)` brings the events earned
(a "+N XP" pill that fades, in the corner with the notes, never over the question; a quiet note
for a level, the daily goal, a freeze, an achievement); a session
caught up or a quick one finished sends `api.rewardsFinished`. Offline, rewards are left out
until the sync, which reports the XP the answers earned.

The result shows the note on a foreseen wrong answer (`note_md`, under "About this answer") when
there is one, the working, and the book's passage quoted in full under "From the book", with its
pages as chips under the quote (no label of their own). A chip opens `SourceModal`
(`components/SourceModal.tsx`): the Reader's text of the cited section (`api.readerExcerpt`, which
moves no reading position), drawn by the Reader's own `BookBlock` without "Ask about this figure",
scrolled in its own box to the cited block, which flashes once; a held-back block is shown as held
back. "Open in the Reader" goes to `/read/<unit>#b<block>`; "Show the page" shows the printed page
of a PDF unless a held-back block is on it. A citation with no place (no units yet, a section not
reached, offline) shows the page picture or the chunk's text, as before. An answered card's page
("p. 32" by its deck) opens the same dialog, its place asked for by page (`api.pagePlace`). While
any dialog is open, the page's own keys (`useKey`: ratings, Enter for the next question) are off.
The learner note under it says when the concept comes back and whether it is mastered, with
nothing to tap.

Everything a model grades (free-text items, the mission's boundary answer) is shown through
`FreeGradeView` in `components/answer.tsx`: score, rubric marks, wrong claims, feedback, the
model answer, and a spot-check. When the grader was unreachable (`pending`) the spot-check is
required before moving on. A spot-check that changes a grade comes back with the node's state in
the learner model, which is shown with it (in Practice, by updating the learner note under the
answer rather than adding a second one).

## The apprentice and missions, opened from a concept

`pages/ConceptActivity.tsx` serves `/concepts/:nodeId/apprentice` and `/mission`. It calls
`api.openApprentice(nodeId, fresh)` (or `openMission`): an `id` opens the episode or mission at
once; a `job_id` shows "Being written" with the job's progress (`JobCard`), polls the job, and
asks again when it is done, so the page opens by itself. A 409 shows the server's reason (most
often: the concept has no practice problems yet). When the exchange or mission is over,
"Another exchange" / "Another mission" asks again with `fresh: true`, which writes a new one if
every one has been used.

- `session/Apprentice.tsx`: flag steps and argue, or accept the solution; 422 and 503 leave the
  turn unused; the conversation is rebuilt from `ApprenticeEpisode.turns` when the page is opened
  again, so leaving in the middle loses nothing. The concept is not named above the solution.
- `session/Mission.tsx`: two situations (tool, number, confidence, then Check), then the boundary
  question; the pair type is shown only when the server sends it. The mission's head names its
  setting only; the concept is in the page's crumbs.

Both send no session id (the server logs them under the day's ambient session) and carry their
own study time (turn `seconds`, case `latency_ms`).

## The Reader

New material is read in the book's own text, one sitting (`ReaderUnit`, a section or part of one)
at a time, at `/read/:unitId` (Today's "Continue reading", the chapter's contents, a concept's
"Read its section"). Nothing a model
wrote is shown as reading; the model only labels blocks and places questions between them.

- The head (`UnitView`, under the crumbs that name the chapter) is the section's title, one meta
  line ("pp. 59–61 · 10 min · 3 questions", with " · questions being written" or " · no
  questions yet" for a sitting still plain text), then one row of ghost buttons: Ask Claude ·
  Chats · Notes · Read aloud (`ReaderChatButtons`, `ReadAloudButton`, passed in as `tools`).
- `UnitView` renders the blocks in order with `Markdown`: headings by level (the section's own
  heading is the title above, not repeated), a page marker in the margin where a page of the book
  begins (`paged` only), a figure as the book's drawing (`readerFigureUrl`, its description as the
  `alt` text) or, without one, its description in words under the figure's label. A figure in
  `figures_ahead` (named here, printed in a later section) follows the block that names it, its
  picture from its own unit; its wrapper has no `data-i`, so it is never taken for a block of
  this unit (selections, read-aloud). Every figure number the text names that is in
  `figure_refs` ("Figure 11.5", "Figures 4.6 and 4.7", from anywhere in the book) is tappable
  (`lib/figureRefs.ts` makes it a link before `Markdown` renders it, with its `figures` prop;
  it stays selectable text) and opens the figure in a dialog. Blocks labelled
  `cut` (filler) and `aside` are folded to one quiet line ("Filler" / "Aside" and the first words).
- The reading stops at the first question not yet dealt with: nothing after it is rendered. A
  question card (the problem after a worked example among them) is dealt with once answered; a
  faded sequence (units laid out before December 2026) once no step is `ask` (or "Skip these
  problems"). Skips are remembered on the device (`margin.reader.<unitId>.passed`).
- The book's text is set as a page (a book face, about 68 characters a line) on the paper
  background; every question is a card of its own, its edge and its name a plain word in the
  stop's colour with no "?", so what is the author's and what is the app's is never in doubt:
  "Check yourself" (a question on what was just read), "Before you read on" (a guess before the
  book gives a result: the passage that gives it is held back until the answer, then shown,
  marked as the book's answer), "Your turn" (problems built like the book's worked example, one
  at a time, with less done for you each time: each headed by its title and "1 of 3", its steps
  numbered, those worked for you shown with their working, the step asked, steps answered with
  their working, steps still locked).
- A question (`reader/Question.tsx`) has a confidence tap, "Check" and "I have no idea"; the
  answer call returns the unit as it now reads, which replaces the page's copy. The result says
  Right, Not right or No answer given, the answer against the exact one (or the right option
  marked), a note only for a mistake the author foresaw (directly under that line, with no label
  of its own), and the working. It praises nothing and never guesses at what the learner thought.
- Finishing: the end button, **Next** (`finishLabel`), calls `readerDone` (which marks the sitting
  read and its concepts studied, so Practice has their problems next) and opens the chapter's
  next section. After the chapter's last section the button is gone once used, and the page ends
  with "End of the chapter", All sections, and More practice on the concepts that section
  introduced (`components/MorePractice.tsx`).
- A sitting whose questions are not written yet (`status: "text"`) says so in its meta line, and
  while a prepare job is writing them (`writing`) the page asks again every few seconds and, once they are
  ready, offers "Show them" rather than replacing what is being read. A Read-only book's
  sittings (`plain`) are the text alone, with no note.
- The chapter's contents (`reader/ContentsPage.tsx`, the chapter's title and nothing more above
  them) list the sittings, each row its title and meta line, with a "read" badge and the day (or
  "text only" while its questions are not written) on the right;
  "Start reading" or "Next section" opens the first one not read; for a chapter not open to read
  yet (`ReaderContents.after`) a line says what it comes after instead, and its sittings still
  open. Each row's menu (right-click, a long press on a phone) has Open and Mark read, or Mark
  unread once read (`markNow`): they act at once, with
  no dialog, and say what was done in a line (marking the last unread one completes a Study
  chapter; unmarking one of a complete chapter takes that back). They wait on the job preparing
  a chapter's text (`ReaderContents.job_id`) when it has none yet.
- `reader/engine.ts` is the server's rules without the server: how a sitting reads given the
  answers so far, and how one answer is graded (with the note on a foreseen mistake). The mock
  uses it. Reading needs a connection: offline there is only practice.
- **Read aloud** (`reader/ReadAloud.tsx`, `reader/readAloud.ts`). The button in the row under
  the title, beside the chat buttons, reads the sitting from the first sentence on screen (it is
  hidden while that sitting is being read); the bar at the foot of the screen
  (above the navigation bar on a phone) has previous and next sentence, play and pause, the
  speed, Skip silence (rendered audio only) and close. The unit's narration
  (`api.unitNarration`) gives each sentence's place in its block and each word's; rendered
  audio gives their times, and `playbackRate` (the speed over the rendered speed, pitch kept)
  plays it faster. Without audio the device's voice reads it (`speechSynthesis`, or the Android
  app's text-to-speech through `tts.*` bridge messages), word by word where it reports
  boundaries. The sentence and word are highlighted with the CSS Custom Highlight API
  (`margin-read`, `margin-read-word`), found by searching the block's text (`chat/text.ts`),
  never by changing the markup; a click on a sentence reads from it; the page follows unless the
  reader scrolled in the last five seconds. A held sentence is skipped, and reading pauses at a
  question not yet answered. At the end of a sitting it is marked read and the next one opened
  and read; at the chapter's end it stops. Opening another sitting by hand, or leaving the
  Reader, stops it. The `<audio>` element lives outside React, so a sitting turning does not
  restart it; in the browser it sets Media Session, in the app it sends `media.state` so the
  app's media service holds it with the screen off and the lock screen's buttons come back as
  `media.command`.

## Chats and notes

The chat panel (`chat/ChatPanel.tsx`, mounted once in `App.tsx`) sits on the right of a wide
screen, the page narrowing beside it (`html.chat-open`), and as a sheet over the lower part of a
phone's. Its tabs are the chat, All chats (the place's book's chats, newest first; New chat and
New throwaway chat; a chat's right-click menu, a long press on a phone: Open, Rename in place,
Delete… confirmed under its row) and Notes. It opens from the row under a Reader section's title (Ask Claude,
Chats, Notes), a selection, a highlight, a figure, or Practice's Ask Claude; `chat/store.ts`
holds which. As on claude.ai, the box to write in (and a note's or an edited message's) grows with
its text up to 40% of the screen, then scrolls (`useAutoGrow` in `lib/hooks.ts`), and a reply
follows the message it answers down the list only until that message reaches the top, so what was
asked stays in view; scrolling by hand stops the following until the next send. A passage
selected across a table is written as a Markdown table (`chat/text.ts`, `sourceText`), so the
chat shows it, and Claude reads it, as one.

- **Where it was opened.** A page sets the panel's place (`setPlace`): the Reader its book and
  unit, Practice the book and the question on screen (`card_id` or `item_id`, and whether it has
  been answered on this page). A new chat is made on its first message with that place, so the
  server knows its chapter, card or problem. Leaving the page clears the place and closes the
  panel.
- **A chat.** Messages are Markdown with maths; the learner's sit in a bubble on the right,
  Claude's replies are plain text across the panel, unboxed. A message's text is there to be
  selected, so its menu is `selectable` (right-click only; a long press selects text): with a
  mouse (`useFinePointer`) its actions are in that menu (Copy, the message's Markdown as written;
  Edit or Regenerate), with none under it; on a touch screen Edit and Regenerate stay small
  buttons under it.
  A reply streams in as it comes (the events of
  `POST /api/chats/{id}/messages`, read in `client.ts::events`, which follows the reply again
  through `GET .../stream` if the connection drops). Stop keeps what arrived, marked stopped. Every reply has Regenerate (a
  confirmation first when later messages would go), every message of the learner's Edit;
  both replace what came after. A practice chat shows the question
  as a chip on the composer ("not answered yet" until it is), sent with each message unless
  taken off (the chip's menu: Send without the question; Send with the question puts it back);
  a message sent with one carries a question mark icon. The line under the title
  names what the chat is about (its chapter, its book, or "Not about a book", with a "throwaway"
  or "from Study Reader" badge) and Save chat on a throwaway one. The title's menu (right-click,
  a long press): Rename, Save chat (a throwaway one), Delete… (confirmed under the title); a
  throwaway chat is deleted when the panel leaves it. What Claude is given in each case is not said in the panel: it is the glossary's `chat`
  entry on `/help`. Above the composer a note says when nothing can be sent (`GET /api/chats/usage`, read on
  opening and after each reply): chats have no API key (with the way to the Claude tab of
  Settings), or this month's limit is reached (what was spent, when it lifts, where to change
  it). Send is off meanwhile. A reply that fails is kept as an error message with Try again (a
  button on every screen, and in its menu).
- **Passages.** A selection in the Reader (`ReaderTools.tsx`) opens a popup: Ask in a new chat,
  Add to the current chat (when one is open), Note. Its text is taken from the page with each
  formula's TeX from KaTeX's annotation (`text.ts::sourceText`), so the server can anchor it
  in the block's Markdown. A passage waits on the composer as a chip, taken off with Remove in
  its menu (right-click, a long press; the edit form's chips the same). A message's passage has
  "Show in the text" (scrolls and flashes the place) or, elsewhere, "Open in the Reader": with a
  mouse in its right-click menu (with Copy passage, then the message's own items), on a touch
  screen a button under it.
- **Highlights.** `GET /api/reader/units/{id}/marks` gives the unit's asked-about passages and
  notes; they are painted with the CSS Custom Highlight API (`::highlight(margin-chat)` violet,
  `::highlight(margin-note)` blue), found in the rendered blocks by their quote
  (`text.ts::findQuote`), and repainted when the unit's DOM changes (a question answered). A tap
  on a highlight opens its chat or note, or asks which when there are several.
- **Ask about this figure** (`useFigureAsk`), and Add to current chat when one is open, in the
  menu of each of the book's figures the unit shows. A drawing's opens by right-click or a long
  press, with no button. A figure described in words is book text a long press selects, so its
  menu is right-click only and on a touch screen Ask about this figure stays a button under it.
- **Visualisations** (`Viz.tsx`): a `visualization` fenced block in a reply (an HTML fragment) runs in an iframe with
  `sandbox="allow-scripts"` and a CSP of `default-src 'none'` (inline script and style only): no
  network, no access to the page. The theme's colours are passed in as CSS variables and
  `window.vizTheme`; D3 or Chart.js (from `public/viz/`) is inlined when the code names it. The
  frame reports its height by `postMessage`; "Open larger" shows it in a dialog.
- **Notes** (`NotesPanel.tsx`): the book's notes in reading order under their chapter and
  section, those the text no longer holds apart by page; each opens its place ("Show in the
  text" or "Open in the Reader"), and is copied (its Markdown), edited or deleted (confirmed in
  place) there: with a mouse from its right-click menu, with no buttons; on a touch screen, where
  a long press selects its text (`selectable`), from buttons under it. Export as Markdown
  downloads `GET /api/books/{id}/notes/export`. A note
  from a selection is written in the same panel.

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
  service worker caches like any other (it follows the entry script's references to them), so
  the calculator works in offline practice after one online visit.
- `calc/engine.ts` is `src/margin/calc/engine.py` line for line: Python's expression grammar
  (`parse.ts`) evaluated over a fixed list of nodes and functions, with Python's numbers
  (`num.ts`: whole numbers and decimals stay exact as BigInt fractions, floats behave as
  CPython's). Lines: `x = 2.5`, `ans`, `f(x) = x^3 + 2x` (or `g(x, y) = …`), `f(2)`, `f'(2)`,
  `f''(x)` (a formula while `x` has no value), `diff`, `integral` (adaptive Gauss–Kronrod,
  `analysis.ts`; limits may be infinite), `sum`, `prod`, `solve(x^2 = 2, x)` with a guess or two
  limits. `symbolic.ts` differentiates exactly in place of SymPy (the written form may differ
  from the Python side's, the value may not). `latex.ts` turns MathLive's LaTeX into a line
  (implicit products, `\frac`, `\int_a^b … dx`, `\sum`, `\frac{d}{dx}`, `∂`, thousands separators,
  currency, Greek letters) and a line into LaTeX. A Greek letter (`\lambda`, `\sigma_1`, or typed
  as λ) is a name of one letter, never part of a longer one (`\lambda t` is λ·t); `\pi` and `\tau`
  stay the constants, upper-case letters that look Latin are not names, and a variant
  (`\varepsilon`, `\vartheta`, `\varphi`) is the same letter. Inside the engine the name is the
  letter itself, written back as its command. `tests/test_calc_parity.py` holds it to the Python engine on
  the fixtures in `tests/calc_cases.json`.
- `calc/Panel.tsx` is the panel, after Study Reader's: a history of rows (the line as typed, its
  result typeset with KaTeX, thousands separators as Desmos shows them (in the line as typed, thin
  spaces, since a comma there reads as between arguments; only as shown; and in both MathLive fields
  as typed, by padding on the drawn digits, `mathlive.ts::groupDigits`), a switch between decimal
  and fraction, a definition's derivative and a plot of the function and its derivative: drag to
  pan, Ctrl+scroll or pinch to zoom, double-click to reset), the MathLive input (`calc/MathField.tsx`,
  `calc/mathlive.ts`: `/` stacks a fraction, `^` a power, `sqrt`, `ddx`, `partial`, `int`,
  `sum`, `prod`, `'` for a prime, a Greek letter's name such as `lambda` for λ, → steps out) with the result shown while typing, ↑ / ↓ for
  earlier lines, Enter to work it out, Escape to clear and then close. A click on a row puts its
  result in the input (a solution's chip, that solution); a double-click edits the line; a
  right-click (a long press) opens its menu: copy, edit, delete. RAD/DEG switches the angle
  unit and is remembered.
- The history is the book's (`calc/history.ts`, in localStorage, by `ItemView.book_id`; items
  without one share a history): reopening the book's items brings back its rows, its variables,
  functions and `ans` (numbers by their stored values, definitions read again).
- `calc/givens.ts` offers the formulas of the question that can be taken over as they stand
  (`$k = 4.5\,\text{N/m}$`, `$\lambda = 0.5$`, `$f(x) = 3x^2 - 2x$`; not `$\Delta t = 0.1$`, which
  the calculator reads as Δ·t), read from the TeX that KaTeX keeps in its
  annotation, with Study Reader's two shapes, and only when a fresh calculator reads them and
  nothing in them is unknown. Each gets a small button beside it in the item's text
  (`components/CalcImport.tsx`, drawn by `Markdown` inside a `CalculatorSiteContext`): one click
  opens the calculator with it defined, keeping what was being typed. The button loads
  `givens.ts` (and so the engine) only when a formula with an equals sign is shown in an item
  that allows the calculator.
- "Use … as the answer" writes the last value into the answer box of the item the panel
  was opened from, through that box's own `onChange`; it never submits.
- The panel is a sheet across the bottom on a phone (lifted above the phone's keyboard with
  `visualViewport`, and above MathLive's with its `geometrychange` event) and sits beside the
  page on a wide screen. Keystrokes in it do not reach the page's shortcuts.

The numeric answer box (`AnswerInput` in `components/controls.tsx`) is a MathLive field too
(`calc/AnswerField.tsx`, a lazy chunk; a plain text box stands in while it loads, or if it
cannot be loaded): typed like the calculator, with MathLive's keyboard on a touch screen, where
it does not take focus by itself. What it holds is converted to the plain expression the server
reads (`latex.ts::latexToExpr`) before it reaches the page's state, so answers are sent as text.
Its placeholder shows the usual forms ("e.g. 0.25, 1/4 or 25%" for a probability); the line under
it is an error, or the server's hint only when that narrows the format (a whole number).
Without a confidence, Enter steps out of the box so that 1, 2 or 3 pick how sure: `leaveField`
(`lib/hooks.ts`) blurs the element inside the field that holds the focus, as a tap on the page
does. The field's own `blur()` would leave MathLive believing it still had the focus, and on a
touch screen its keyboard would take the focus back and come back up 300 ms later.
In the e2e scripts, `lib.cjs`'s `fillAnswer` / `answerOf` set and read it; on a phone
`fillAnswer` leaves the focus on the page with MathLive's keyboard down, as a thumb leaves it
after typing (a focused field with the keyboard put away does not stay that way: MathLive brings
the keyboard back 300 ms after each change).

## Figures and graph questions

Any item may carry a `figure` (`ItemView.figure`): the textbook's diagram for the situation, as
data the server already validated, drawn by `components/FigureView.tsx` with the canvas pieces
in `components/drawing.ts`. A figure states no values: no number tags on the
drawing, no table of coordinates or areas, and its text alternative (`aria-label`) names the
curves, points and areas without coordinates, because reading them off may be the question.
`ItemPrompt` draws a figure under the setup text for every kind except `graph`.

A question that names a figure of the book ("Figure 9.2") carries `ItemView.book_figures`: the
Reader figure blocks it names, shown under the setup text by `components/BookFigure.tsx` (the
picture from `readerFigureUrl`, as the Reader shows it, under its label; a picture that cannot be
fetched leaves the label and "Picture not available offline" or "Picture could not be loaded").
Every screen that shows a question through `ItemPrompt` shows them: Practice, the Reader's stops,
unseen tests, the placement quiz and offline practice. The mock's item 5201 names Figure 5.1
(`practice.cjs`, `offline.cjs` check it).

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
(`lib/grading.ts::graphMarked`). With `reveal` (the `GraphReveal` of a graded answer) nothing
responds to the pointer: right marks are drawn in the key's colour
and labelled "right answer", a wrong pick is hatched and dashed and labelled "your answer", and
`shift` / `place` draw `figure_after` (the moved curve with its old place dashed; the point where
it belongs). Unseen tests and the placement quiz send `graph` and show no reveal.

`GraphField` (the same component) is the answer field in Practice's item card (`ItemAnswer`),
unseen tests (`Tests`) and the placement quiz (`Diagnostic`). Offline practice grades a graph
answer from the sealed key with `graphCorrect`, the server's rule
(sets equal for regions; the one id for a point or a curve; curve and direction for a shift; for
a place, within 6% of the plot, each axis scaled by its range), and records it in the `item`
event's `graph`.

## Questions

`pages/Questions.tsx` is Study Reader's card browser. The search box takes Anki's syntax
(`cards/search.py`), typed searches run after a short pause and Enter at once, and the search is
the URL's `?q=` (so Back returns to it); Search help (Help on a phone) is a table of examples,
each tried with a tap. The sidebar's entries search for themselves; Ctrl adds an
entry's term to the search, Shift joins it with `OR`. The table's columns are chosen from Study
Reader's fifteen and kept, with the sort, in `localStorage` (`margin.questions`); the server
sorts, counts and pages (100 rows), so the page holds only one page of rows. A row's question
and answer come as one line with each formula as `\(…\)` (`card_row`, `model.plain(math=True)`),
drawn by KaTeX (`components/MathText.tsx`; one it can't read stays as written). Selecting rows
(Shift for a range, the header box for the page, "Select all N" for everything the search finds,
from `GET /api/cards/ids`) brings the bulk bar, which keeps every action on the selection as
buttons (the only place they show without a menu). A row opens the editor beside the table on a
wide screen (1180px and up), over it otherwise; on a phone (720px and down) the table is a list,
sorting a menu, and the sidebar a drawer behind Browse.

A row's right-click menu (a long press on a phone) acts on its card: Edit, Suspend or Unsuspend,
Mark fixed (a reported card), Move to deck…, Add tags…, Remove tags… (when it has some), Set due
date… and Forget… (not on a new card), Improve with Claude…, Delete…. On a row that is selected,
with others, the menu is the selection's ("3 cards selected": the bulk bar's actions but the flag),
as in a file manager; on a row outside the selection it acts on that card alone and leaves the
selection as it is. Both use one set of dialogs (`useCardActions` in `pages/Questions.tsx`); an
action on the card open in the editor reads it again. A deck in the sidebar has no ⋯: its menu has
Rename or move…, New deck inside… and Delete… (refused, with Show its cards, while it holds cards);
New deck stays a button.

The editor (`questions/CardEditor.tsx`) previews every card the fields make as practice shows them
(`cardData.ts`, the port of `card_data`), including a fill-in's blanks and a both-ways card's
reverse; Image uploads through `api.uploadMedia` and inserts `![](url)` at the cursor; Blank wraps
the selection in the next `{{cN::…}}`. The same panel opens from Practice's Edit (in a dialog that
closes on Save) and from a report or a rewrite (Mark fixed, Undo the rewrite).

Make a deck (the page's button; its dialog is "Make a deck with Claude") and Improve (the bulk
bar's; its dialog "Improve N cards with Claude"), both in `questions/MakeDeck.tsx`, start a draft
and open its page (`questions/Drafts.tsx`), which polls the draft every 2 seconds while a job writes it. A
proposal keeps its tick box; its menu has Tick or Untick, Edit and Drop (Keep as it is, for a card
to improve), and nothing while it is being edited or the draft is not ready. The save
button counts what saving does ("Add 6 cards and apply 2 rewrites"); after saving, Questions opens
on the new deck, or on the cards changed (`qid:`). Migrate from Anki's earlier imports keep Report
(or Open) as their one button; Forget is in the import's menu.

## The mock (`npm run dev:mock`)

State lives in memory and is lost on a full page load, so follow links rather than reloading.

- The Reader: chapter 6 of book 1 ("Conditional Probability") has three sittings. 6.1 has every
  kind of question (a choice whose option B has a note on it, a guess before the book's result
  with two blocks held back, a whole problem after the book's worked example), filler, an aside, a figure
  described in words and one drawn; 6.2 has a question whose foreseen wrong answer (1/4) has a
  note, a table, and a paragraph naming Figure 6.3, which 6.3 holds (so it is shown in 6.2 as
  well); 6.3 is plain text and passed over by Today. Every other chapter has one
  plain sitting per concept. Today's line for the book offers 6.1 first.
- **Odds & Ends** (book 1) is mid-course: a saved plan, reports with data, and four reviews due
  in Practice: a numeric one (the marbles, with a note on 0.4), a choice (the roulette wheel,
  with a note on its first option), a written one, and a written one whose first answer finds
  the grader unreachable (the self-scoring path). Reading 6.1 puts two problems on "Conditional
  probability" into Practice; "Expected waiting time" has one.
- Opened from a concept: "Conditional probability" has a Flawed Apprentice episode with two
  planted errors, "Expected waiting time" one with none, and "Multiplication rule" a mission. Any other
  concept with practice problems gets one "written" on first open (a job of about 2.5 seconds that
  copies one of those), as does "Another exchange" / "Another mission" once every one is used.
  "Base rates" has no practice problems, so nothing can be opened for it.
- Graph questions: Practice on "The tax wedge" (`/practice?node=49`) gives graph questions in
  every mode (`regions` on a tax diagram lettered A-D, `point`, `curve`, `shift`, `place`) and a
  numeric question with a figure (`mock_figures.ts`). The chapter 1 unseen test ends with a graph
  question, the placement quiz's third question is one, and the offline batch of book 1 (or of
  everything) ends with a `place` question.
- Cards (`mock_cards.ts`, in Practice's queue through `cardSide`): decks `Odds and Ends::Chapter 2`,
  `Physics::Electrostatics`, `Biology::Anatomy` and `Languages::Japanese` (with their parents) hold
  cards of all eight types: new ones, a learning card due now, learned ones due today (a self-check
  with an HTML table on its back) and later, one flagged and one suspended. Book 1's cards come
  after its concept reviews in `/practice?book=1`. The cards' FSRS fit needs 400 answers; the e2e
  lowers it through `window.__marginMockFsrs`. Book 1's cards carry a section tag. A calculation card gets a new version after any
  answer. Rewards start at level 8 on a five-day streak with today's goal not yet met.
- Questions: the suspended Japanese card carries an open report (`mock_questions.ts`), so
  Reported lists one card. `?mockmany=1` (on a full load) adds 2,400 self-checks in six
  `Bulk::Vocabulary` decks, to see paging stay quick. The mock's search reads the common terms
  (`deck:` `tag:` `type:` `flag:` `is:` `prop:ivl|due|reps|lapses` `added:` `rated:` `qid:`, words,
  `-`, quotes and `or`) and refuses others with a 422 as the server does. An uploaded image comes
  back as a `data:` URL, not `/api/media/…`.
- Drafts (`mock_drafts.ts`): a draft is written by a job of about 2.6 seconds. A new deck always
  gets the same six cards, the third a calculation the Verifier fails (flagged, unticked); a
  description containing "nothing usable" fails and can be tried again. Improving rewrites the
  first card chosen as a calculation, splits the second and keeps the rest. Follow-ups read
  "drop #n", "rename" and "add". Saving adds the cards to the cards mock.
- Migrate from Anki (`mock_anki.ts`): pieces of 64 KiB; a file name containing `broken` can't be
  read, `slow` sends each piece in a quarter of a second, `flaky` fails one piece once. Every file
  holds the same five decks (Anatomy all here already, Physics, Physics::Mechanics partly here,
  Spanish, Spanish::Verbs); the import's job finishes on the third poll, with a report of every
  kind of line, and adds two cards per deck to the cards mock. One earlier import (Japanese.apkg)
  is listed from the start.
- The experiment: book 1 has none. `localStorage["margin.mock.experiment"]` (then reload) starts
  it in another state: `"draft"`, `"registered"` (a day ago, prepared, nothing read),
  `"partial"` (five weeks in), `"complete"` (every test taken, nine weeks in) or `"withdrawn"`
  (the partial one, withdrawn two weeks ago).
- `?mocktoken=1` makes the mock demand an access token (`let-me-in`) like a server with
  `server.token` set; `?mocktoken=0` switches that off again.
- Chats have an API key and $3.41 spent this month. `?mockchats=nokey` (kept in localStorage)
  starts with no key until one is saved on the Claude tab of Settings; `?mockchats=limit` with
  this month's limit reached until it is raised there; `?mockchats=0` goes back to the default.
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
- `?mocklibrary=full` (kept in localStorage; `?mocklibrary=0` goes back) adds nine Read-only
  books to the three, twelve in all as in the owner's library: web pages and two sequences from
  Study Reader read at different times or never, and one whose chapters are still being found
  (a `structure` job of ten minutes). Each book's `last_read_at` puts it in the Library's order.
- **Odds & Ends** (book 1): its map's arrows run 1 → 2 and 1 → 3 → 4 → … → 12; chapters 1, 2, 4
  and 5 are complete, so chapters 3 and 6 are open and reading picks up in chapter 6; 7 onwards
  each wait for the one before (`standing` in `mock_reader.ts`, the server's rules: Continue
  reading, `Book.resume` and Today's Read follow the chapter read last, passing over chapters
  not open). A chapter is cut into sections when first asked for, or when Today reaches it
  (in a Study book, once the book is prepared), as the prepare job would have done.
- **A Large Synthetic Textbook** (book 2) is brand new: empty reports, and nothing to read
  until "Prepare now" has run.
- **Rivers and the Land** (book 3) is Read only, as the books brought over from Study Reader
  are: three chapters, two plain sittings each (`mock_reader.ts`), no concepts, two cards (one
  due) that count on its line on Today, reading picking up in chapter 2. Switching it to Study
  starts a prepare job; switching book 1 to Read only drops the stops from its sittings. Opening
  a sitting makes it the book's `resume`. More practice (`moreForConcept`, `moreForUnit`) is a
  job of about five seconds; a concept's `n_practice` grows by two when it is done.
- **Web books and read-aloud** (`mock_audio.ts`). Open web page… with a LessWrong post's
  address (`lesswrong.com/posts/zorb1/…`) makes "On Zorblatts and Their Teapots" (a section with
  a figure and a formula, one with a table, its comments); any other https address makes "Zorblatt
  Care"; a private host (`localhost`, `10.…`, `192.168.…`, …) is refused as the server would, and
  an address opened before returns that book. Fetch a fresh copy brings a second version (a
  paragraph gone, so a passage is reported not found, and a new section "Feeding"), keeping the
  sittings' ids and read marks. Narration is cut into sentences by simple rules (a table is one
  sentence read whole, a held block is skipped). Only "Rivers and the Land" has audio at first:
  silent WAVs made in the page with 0.3 s a word (0.24 with Skip silence). Render on Colab walks
  narrating, queued, starting, installing, then a section a second to done; Stop rendering stops
  it. `window.__marginMockAudio` sets the Colab state (`setColab({signed_in, free_gb, failNext,
  cli})`), and `unrender(bookId)` / `forget(bookId)` clear a book's audio and its last render.
- Builds started from the Library or a book's page run one at a time per book, as on the server: a chapter
  whose job waits shows "Waiting to prepare", and asking for it again returns the same job.
  An uploaded book walks the whole way: Map its concepts (four concepts a chapter), Prepare
  chapter 1 (its placement questions come with it), the placement quiz, then a later chapter's
  top-up offer (`?chapters=` on the quiz page). Chapters of a drafted or running
  experiment get no placement questions (`deriveBook` in `mock.ts`).
- The stand-in grader marks a key point as met when the answer contains certain words. Two
  phrases reach the failure paths by hand: an answer containing `grader offline` comes back
  ungraded (`pending`), and an apprentice argument containing `referee offline` gets a 503.
- Two concepts of book 1 stand on the placement quiz alone and offer "Mark as not known"
  (`placedUntaught` in `mock.ts`), among them "General addition rule" in the map. Marking one
  sends it back to not seen yet; the undo (offered on the spot, and on the concept in the map)
  restores it.
- Chats (`mock_chat.ts`): book 1 has a chat brought over from Study Reader ("Why divide by the
  probability of B?") on a passage of 6.1, a note on 6.1 and one the text no longer holds. A
  reply streams in word by word; the first message on each chapter first shows "Sharing the
  chapter with Claude". What it says follows the message: one with `everything`
  is long and slow (to stop), one with `visual`, `plot` or `draw` holds a visualisation (the six
  faces of a die, with a checkbox), one with a figure talks about the figure, and one carrying a
  question gives a hint until the question is answered and the working after. A chat is named
  after its first reply.
- `window.__marginMock` is the mock API itself, for the smoke tests (seeing what a screen sent,
  reading the mock's state).

## Smoke tests

`npm run e2e` builds the mock bundle once, serves it once, and runs every script (the list is in
`e2e/run.cjs`) in two looks: on a phone in dark and on a desktop in light (`VIEW=phone|desktop`,
`SCHEME=light|dark`; `pages.cjs` has a desktop width of its own and runs in light, `cards.cjs`
drives the mock without the page and runs once). `E2E_ALL=1` (`pixi run e2e-all`) runs every
script in all four looks and `pages.cjs` in dark as well: do that before merging a big branch.
At every screenshot the scripts check that nothing is wider than the viewport, that on a phone
nothing tappable is under 40px tall, and that the interface copy has no exclamation marks. Any
browser console error fails a script. Screenshots go to `e2e/shots/`, named after the viewport
and scheme.

Runs go `E2E_JOBS` at a time (default 6; `E2E_JOBS=1`, or `pixi run e2e-serial`, runs them one
after another with the output as it comes). Each run is its own Node process with its own
browser, and the mock API lives in the browser, so runs share nothing but the preview server. A
run's output is held and printed whole when it ends; the summary lists every run with its time,
and the exit code is non-zero if any failed. Runs start longest first, by the times of the last
run (`e2e/shots/run-times.json`), so that a slow one does not start last. For a small change,
run only the scripts it touches: `npm run e2e -- reader,chat` (`pixi run e2e reader,chat`)
builds once and runs those, in parallel as well. Keep new scripts safe to run side by side: no
port of their own, and no file another script writes (screenshots are named after the screen,
the view and the scheme; a failed step's after the script as well, `fail-<script>-<step>`).
On a 12-thread laptop busy with other test runs (load average 20 to 30), the 42 default runs took
17 minutes one at a time and 4 to 5 minutes six at a time. The scripts mostly wait on the page,
so six at once beats four; on a smaller or busier machine use fewer.

| Script | What it walks |
|---|---|
| `pages.cjs` | every other screen loads (in light; with `E2E_ALL` in dark too); the concept map's chapters not open yet (faint tiles, "After Chapter 6" in their rows and panel, the legend's count); no screen opens with an introduction card |
| `practice.cjs` | Today's line for a book (the next section it offers, what waits for it in Practice, Practise in its menu; a new book's Prepare now), what waits everywhere, the streak, goal and XP, Start practice and Continue reading, the decks, and no plan, week or calendar there; the plan's finish date on the book's page; Practice through the reviews (a plain reason tag with nothing to tap, a numeric one with its foreseen mistake and the book's passage, a wrong choice with its citation opened in place (the section's text at the flashed block, Open in the Reader, Show the page), a written answer with the spot-check, "I have no idea"), then the book's cards in the same queue (the first one's page opened in place), then nothing left and the summary; the book's next section read through with its questions; practice on what was just read; a chapter's practice and a concept's three actions in its menu (none for a concept not read yet, no buttons in the list); the apprentice opened from the concept's menu on the chapter page (wrong step, 422s, a 503, convinced, the reveal), another one written and opened when ready, a clean one accepted; a mission opened from the map's panel, one written on first open; a concept with nothing to open |
| `practice-cards.cjs` | Practice's overview (counts from both sides, the picker's All agreeing with them, chapters in reading order, Ctrl+click or a long press for two, the choice remembered); a whole session through every card type and a concept problem (nothing of an answer before the attempt, Show answer and the four ratings, the confidence tap before Check and the rating earned, a short answer overruled, a card flagged, edited in the full editor, reported (and out of the session, its report recorded) and suspended, cards back while learning rated Easy), the summary with XP; a quick session of five |
| `today-stats.cjs` | Today (counts, Start practice, Continue reading, streak, goal and XP, one line per book with its links and no buttons, a deck opened and started from its ▶, nothing else on the page, the decks starting on the first screen; a book's menu, a Read-only book's without the map and Progress, Practise from it; a deck's menu and Show its cards); the bar's Reader opening the next section; Stats for every card, one deck and one book (the coming week, a deck's with cards only; one calendar, the rewards', with frozen days and the streak; six charts drawn, retention by period, rewards and achievements, the links to Progress and unseen tests, the choice remembered); the unseen tests' list and a chapter's tests (a test's name opens it, no Details button, its menu) |
| `reader.cjs` | the Reader from the book's line on Today (the text up to the first question and no further, filler folded, a foreseen mistake with its note, "I have no idea" on a prediction and the held-back passage appearing, two problems step by step, the book's drawing with Ask about this figure in its menu, finishing), the chapter page's concept list (status; "Read its section" and "Practise this concept" in a concept's menu) and practising one concept until nothing is waiting, the map's concept panel with its actions, a chapter's sittings (read mark, minutes, passed over), a sitting on its own page (with a figure printed further on shown after the paragraph naming it, and its number in the text tapped to show it) and the next one, the chapter's last ending with "End of the chapter" and Next gone |
| `stage23.cjs` | navigation (the six destinations, the Library lit on a book's page and its map, Stats on its Progress), Today with a line for every book, the book's page (the plan, preparing ahead with Prepare now and the budget, neither on the map), plan (and back to the book's page, which shows it), Progress (with the grading record, data and empty), settings with the interests field, the map, a new book's material prepared from its line on Today (Prepare now in its menu as well until the job starts; the job on its page) and its first plain sitting read, an apprentice exchange left in the middle and resumed |
| `graph.cjs` | graph questions in Practice on "The tax wedge": each mode chosen on the drawing and with its buttons, the key absent before the answer, what is sent, the reveal (a wrong pick set apart, the figure afterwards); a numeric question with a figure; an unseen test and the placement quiz (sent, nothing revealed) |
| `experiment.cjs` | create (the chapters that cannot join, and a refused one) → edit text and pairs → register behind the confirmation → the running experiment while its one job prepares, then prepared → a reading-only chapter marked complete → Withdraw behind its confirmation → the withdrawn record → the draft, partial, complete and withdrawn fixtures → Stats' list and book picker → a Read-only book's experiment → an unprepared book → the ways in from a book's page and the Library. Menus (a long press in the phone look): the running job's (Stop, no button), a chapter's (Open, Read, then a test that has opened, taken from the menu), Stats' list, the book page's (Withdraw… from it), a withdrawn one's Open |
| `pwa.cjs` | manifest and icons; the service worker registering and caching; starting offline; the token prompt; the signed-out notice; the push toggle, a test ping, and the worker's notifications |
| `welcome.cjs` | the setup guide on a first visit (a deep link left alone, the checks with the sign-in fix, importing a starter, interests saved, a plan for the ready chapters, the summary, Today with the book's line); the Library's Add book and starter dialog with a failed download and its retry (an imported starter's card has Open, to the book's page); resuming, Back and focus, "Skip setup"; an empty library's shelf; Run again on Settings' setup-guide row |
| `calculator.cjs` | the calculator opened from a sealed test: typing in its MathLive field, the level each item allows (arithmetic only refuses derivatives, sums and solving; the full one differentiates, solves, integrates and sums), the decimal / fraction switch and thousands separators (thin spaces in the typed line, gaps in the input and the answer box as typed), Greek letters typed by name and used as variables and a function's variable, a function's derivative and plot, a solution clicked into the input, degrees, ↑ for earlier lines, a row's menu, the history kept for the book, the question's formulas as one-click buttons, a result put into the item's own answer box, the sheet on a phone above MathLive's keyboard, and the answer box (a MathLive field) reading expressions typed and pasted |
| `placement.cjs` | a book from upload in the Library to study on its page: the progress trail and the one primary step at each stage, the job card naming the chapter and its stage, the placement quiz (Resume and "Discard and start again" for a run in progress, the summary's copy, Back), a chapter queued behind another job and not queued twice, the top-up offer on the book's page and the chapter page, the top-up quiz scoped to that chapter |
| `modes.cjs` | the Library's modes; a Read-only book's page (no map, its chapters, where reading picks up, no Prepare now) and a section of it without stops or notes (a selection still offers a chat and a note), finished without More practice; Today's line for it (next section, read only, its cards waiting, nothing to prepare); a Study book switched to Read only from its page's header (its sections lose their stops and folds) and a Read-only book switched to Study; More practice at a section's end and on a concept in the map, from asking through being written to ready |
| `marking.cjs` | marking read and unread, and the order of reading: no buttons for the whole book; chapters not open yet saying "After Chapter 7" in place of Prepare, on the book's page, the chapter page and its contents (whose sections still open, with no Start reading); a Study book's chapter marked read from its row's menu (a long press in the phone look; a confirmation of at most two lines: concepts into Practice, that a placement check can take out the ones known, and the model time), which opens the chapter after it and brings the placement check (its line on the book's page, a note on the chapter page, "Placement check" on Today's book line, opening the quiz over that chapter; gone again once it is marked unread), its sections then read and Continue reading going on, marked unread (what leaves Practice, the unseen tests locking again); a chapter with no sections yet marked by a job that prepares its text first (the job card, the row's "Marking read…"); sections marked read and unread from their menus on the contents page at once, with no dialog, the last completing the chapter and one unmarked taking that back; a Read-only book (nothing waits) with a chapter marked read (no concepts or tests), Continue reading past it, the book first in the Library, then marked unread |
| `library.cjs` | the Library as a short list: twelve books (`?mocklibrary=full`) in order (read last first, never opened last), each kind of row's line and button, a running job in a word, one filled button, the list within a desktop window and a phone row under 110px; a tap on a row opening the book's page, its button going where reading stopped; Add book and an upload landing in order; a new book's next step on its row and its page's trail; a Study book's page with every block and no fold, its chapter table's columns, Prepare from its chapter table, a chapter's menu (Open, Read, Prepare, Mark read or unread); a Read-only book's page, and one with no chapters while they are found; renaming by a double-click on the title or Rename in its menu, Escape and Enter; the map's back link; Delete, from the book's page and from a row's menu (Open, reading, the map, Progress, Delete…) |
| `settings.cjs` | every Settings tab at one width; the daily reminder (off at first, 19:00 when turned on, a time saved, off again); the plan / API switch refused without a key, a key pasted (only its end shown) and forgotten; a spending value saved and back to its default; a value locked by an environment variable; the models card (every role named in plain words, the `maker` among them, only a changed row offering its default back) and its solver guard; the Studying tab's percentages refused out of order, then saved; the Practice tab's cards and rewards saved, FSRS fitted (the mock's threshold lowered) and put back; a chapter reset from the book's menu (no buttons on the card; counted, typed confirmation, done); the access token; a failed job's one button (Resume) and its menu (Resume, Show the log, then Hide the log); `/system` redirecting |
| `cards.cjs` | the cards mock driven through `window.__marginMock` as the Practice page drives it: decks with their parents, every card type, a prompt with no answer in it, a derived rating then a changed one, a self-rated card revealed then rated, a wrong calculation Missed whatever the tap and a new version after it, an unreadable answer refused, rewards and statistics, a fill-in making one card per blank |
| `questions.cjs` | Questions: the browser (the usual columns, newest first, the sidebar; a list on a phone; Coulomb's law drawn as a formula, not TeX); search (a deck with the decks inside it, the URL keeping it, `or`, `-`, a search that can't be read saying why, the help's examples tried with a tap); the Browse drawer on a phone; Reported and a report marked fixed; columns chosen, in the table's order, sorted, remembered after a reload; 2,400 more cards paged quickly and all 800 a search finds selected; the editor for every type (the live preview, both ways' two cards, a blank from the selection, choice letters, a calculation's unit, a rubric, an image uploaded), a card added to a new deck, an image-labels card saved with its shapes kept; a card's menu (its items, a new card's without Set due date and Forget, Suspend then Unsuspend, Edit; a selected row's menu headed "2 cards selected" adding tags to both and clearing the selection, another row's moving its card alone and keeping the selection; Delete… behind its confirmation); bulk tags, set due date over 3 to 7 days, forget, move to a new nested deck, suspend, delete; a deck made, its menu (no ⋯), renamed into another, refused deletion while it holds cards, deleted when empty |
| `drafts.cjs` | Make a deck from a book's section (the job shown, the draft listed under Questions meanwhile); the draft (Claude's note, the flagged calculation unticked with its checks, a passed one's checks, a fill-in's two cards, the deck under the parent asked for, the save button's count), no Edit or Drop buttons but each card's menu (Tick or Untick, Edit, Drop), the flagged card changed by hand, another dropped, ticking counted; a follow-up dropping #1 and renaming the deck; saving into the deck (the cards linked to the book); Improve with Claude on three cards chosen in the browser (a rewrite beside the card as it is, its menu's Keep as it is, a split, one kept, "Apply 2 rewrites"), the changed cards listed, a rewrite undone from the card; a request that fails, tried again, and discarded |
| `anki.cjs` | Migrate from Anki: the empty page with an earlier import; a file that isn't Anki's refused before anything is sent; an upload in pieces (one failing once and tried again) left part way and carried on in the same import when the file is chosen again; the deck list (ticked unless all its cards are here, subdecks following their deck, the button counting the new cards) and the options sent; the job followed to its report (every kind of line, the folds, the link to Questions with a search the cards mock finds); a collection file's hint about images; a file that can't be read; earlier imports opened again (Report, their one button) and forgotten from their menu |
| `chat.cjs` | chats and notes in the Reader: the imported chat's and the note's highlights, a selection asked about in a new chat (the passage with its formulas as TeX, the chapter shared first, the reply streaming, the title), Stop keeping what arrived, a message's actions (buttons on a phone; on a desktop none, its menu and a passage's with Copy), a message edited into one that draws a visualisation (sandboxed, played with, opened larger), Regenerate, Rename from the title's menu, a highlight reopening the imported chat and continuing it, Add to the current chat and a chip's Remove, the list and a throwaway chat deleted when left, a chat renamed and deleted (Keep it, then Delete) from its row's menu, a note from a selection and from its highlight, the notes panel (reading order, unplaced apart, its buttons on a phone or its menu with Copy on a desktop, edit, the export), Ask about this figure once it is shown (its button on a phone, its menu on a desktop); in Practice, a problem's chat before and after answering (the chip, what is sent, a hint then the working) and a card's chat with and without its question (Send without the question from the chip's menu) |
| `readaloud.cjs` | Open web page… (a private address refused, a LessWrong post opened as a Read-only web book with its address, Fetch a fresh copy and Render on Colab); its sections in the Reader (a figure, a formula, no page numbers, the comments last); Fetch a fresh copy's report (what came, what was found again, the passage not found by its words) and the new section; read aloud by the device's voice (a stand-in `speechSynthesis`: the word moving, the table read whole, no Skip silence); read aloud with rendered audio on a sitting of "Rivers and the Land" (silent WAVs with timings: the voice and speed from Settings, the word highlight moving, Skip silence, faster, pause holding, the next sitting opened and read on); Render on Colab narrating to done, stopped, failed with its reason, needs sign-in (to the steps in Settings) and low disk; Settings → Read aloud with its defaults and Colab signed in |
| `offline.cjs` | keep Practice's questions for offline (cards and concept problems, answers sealed), Remove, the same control once on Today; one answered online and then skipped offline; offline, Practice and Today offer what is kept; every card type (an unreadable calculation refused, a short answer rated by the learner), numeric, choice, written answers scored by the learner and a `place` question, with a reload in the middle; the events in IndexedDB; back online, the sync by itself on leaving, the report, counts up by exactly the answers; the same events sent again: nothing doubles |

What the tests fake, because a headless browser cannot do the real thing: the push subscription
(`PushManager.subscribe` returns a made-up one) and push delivery (the worker's `push` handler
is driven through the DevTools protocol, not by a push service), and "offline" (the browser's
offline mode). Nothing is installed. `pwa.cjs`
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
`public/icons/` are linked from `index.html`. The mark is four lines of text with an orange
bracket in the margin beside two of them, on the text colour. `node scripts/make-icons.cjs` draws
`favicon.svg` and rasterises the PNGs with Playwright; they are committed, so run it only when the
mark or the colours change, and keep the top bar's `BrandMark` (`App.tsx`) and the Android app's
`ic_launcher_foreground.xml` / `ic_notification.xml` in step.

`public/sw.js` is plain JavaScript with no build step. `margin serve` serves the files of
`dist/` at the site root, so `/sw.js` and `/manifest.webmanifest` work as they are, and the
worker's scope is the whole app. It is registered by production builds only (not by
`vite dev`; in the mock build only with `?sw=1`). What it does:

- navigations: network first, the answer kept as the app shell, the shell served when the
  network fails;
- `/assets/*`, `/icons/*`, the manifest: cache first (asset names are content-hashed);
- `/api/media/*` (card images) and `/api/reader/units/<id>/figures/<block>` (the book's figures a
  question names): network first, else the copy the page kept in the cache `margin-media` with an
  offline batch (that cache is the page's and survives a new `VERSION`);
- the rest of `/api/*`: never touched, never cached;
- nothing is precached by name. On installation, and on every online start, it reads the
  shell and caches what the shell refers to, following references until nothing new turns up:
  the entry script and stylesheet, the chunks they load (the calculator, MathLive's answer box),
  the `woff2` fonts (KaTeX's, which MathLive draws with too). One online visit is enough for
  Practice to open offline from a cold start;
- `push`: a notification with fixed text from `{kind, n}` alone ("12 questions are waiting in
  Practice" for the daily reminder, "Test notification" for the test; any other kind
  "Something is waiting on Today"); `notificationclick` focuses an open window and routes it
  (or opens one) to `/practice` (`/today` for the test);
- the cache is versioned (`VERSION` in `sw.js`); older versions are deleted on activation.

Limits: assets of earlier deployments stay in the cache until `VERSION` is bumped. A citation's
section text and page image are `/api` requests and are not available offline (the quote is).

### Push notifications

Settings → General → "Notify this device" (`components/PushSetting.tsx`). It needs a secure
context, a service worker and Web Push, and says which is missing; then it asks for
notification permission, subscribes with the server's VAPID key (`api.pushKey()`), sends the
subscription (`api.pushSubscribe`) and sets `Settings.push`. Switching it off unsubscribes this
device and sets `push: false`. A ping carries only `{kind, n, book_id}`, and passes through the
browser vendor's push service. The one ping the server schedules is the daily reminder, at the
time set under "Remind me to practise at" on the same card (`Settings.reminder_at`, "" when off):
how many questions are waiting in Practice, and none when nothing waits or the day's goal is met.
The Android app shows the same reminder by polling `/api/push/due`.

### Offline practice

On Practice, under the picker, `OfflineKeep` offers "Keep N questions for offline" for the scope
picked there (N estimated from Practice's counts); Today shows the same control once, for the
scope Practice remembers. It stores `api.offlineBatch(scope)` (Practice's queue for the scope as
if every answer were right, cards and concept problems, each with its answer `sealed`) in
IndexedDB (`margin-offline`: the store `batch`, one record; the store `events`), and puts the
cards' images in the cache `margin-media`. Keeping again replaces the batch; Remove deletes it.
A question answered online while a batch is kept (`onAnsweredOnline` in `api/index.ts`, wired in
`main.tsx`) is marked in the batch and skipped offline. Without a connection (`navigator.onLine`
false, or a request that got no answer at all), Today and Practice show `OfflineHome`: what is
kept and "Start practice".

Offline practice (`/practice/offline`) runs on the **same** Practice view as online.
`pages/OfflinePractice.tsx` builds an `Api` from the batch (`offline/api.ts`) and installs it with
`setApiOverride`: while it is on screen, every `api.x()` call is answered on the device. That
stand-in:

- serves the batch's questions in order, skipping those answered on the device or online;
- reads a `sealed` blob (base64 of JSON: encoded, not encrypted) only after the attempt it
  belongs to has been written to IndexedDB;
- grades numeric, choice and graph problems (and "I have no idea", with the note on a foreseen
  mistake from the sealed `mistakes`) by the server's rules, ported in `lib/grading.ts`, and
  choice, true / false and calculation cards (a calculation within its tolerance, else 1%),
  refusing what the server would refuse (an unreadable number) before recording anything; a
  card's rating follows from the verdict and the confidence tap as online;
- reveals self-rated cards (recorded Missed) and records the rating given after (`rate`);
- answers a concept problem's free text as `pending`, with the model answer and the rubric
  points: the "score yourself" path records the learner's own score (`score`); answers a short
  answer as `pending` too, with the model answer and what a full answer covers, and the learner
  rates it (the rating is sent even when it is Missed, so the server knows it is theirs);
- hides edit, flag, suspend and Report, and has no learner-model notes or rewards;
- writes every event (`item`, `card`, `rate`, `score`: the contract's `OfflineEvent`, with an id
  and its time) to IndexedDB, with the batch's "answered" mark in the same transaction, before
  the call answers. A reload or a closed tab resumes where it was.

`offline/sync.ts` sends the events in order, in chunks, to `api.offlineSync`: when the app loads,
when the connection returns, when offline practice is left, and on "Sync now"; never while
offline practice is on screen; one at a time (Web Locks). Every event the server answered for
is deleted from the device (applied, a `duplicate`, or refused for good); one it never answered
for waits for the next try. The report on `OfflineKeep` says how many answers were synced (and
how many had been synced before), how many of the graded ones were right, the XP they earned,
and for each written answer the learner's score beside the grader's; when the grader could not
be reached during the sync either, the learner's own score stands. A short answer the learner
rated keeps that rating; the server grades only short answers left unrated.

Limits: reading, the apprentice and missions need the server (they are not in the batch); the
device does not schedule, so each question kept is asked once offline; the batch was chosen
before those answers counted, so keeping again after a sync gives a fresh one.

## Rules the UI relies on the server for

Online, the UI never grades anything and never holds an answer early: exact values,
explanations and solutions only arrive in responses to a committed answer. Offline it grades
only from the batch, and only after the answer is in the log.
