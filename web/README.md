# Margin web UI

What the app is, its objects, screens and flows: [`../docs/overview.md`](../docs/overview.md), the
source of truth. This file is the UI's internals. The HTTP endpoints are in
[`../docs/api.md`](../docs/api.md); `src/api/types.ts` holds every request and response shape.
Running and hosting the server: [`../docs/reference.md`](../docs/reference.md).

React + Vite + TypeScript single-page app, installable as a phone app (a PWA) that can practise a
stored batch of questions without a connection.

## Run

```bash
npm install
npm run dev        # http://localhost:5173, proxies /api to http://127.0.0.1:8000 (margin serve)
npm run dev:mock   # same UI on in-memory fixtures; no backend needed
npm run build      # typecheck + production build into dist/ (served by `margin serve`)
npm run e2e        # mock build + Playwright smoke tests (once: `npx playwright install chromium`)
npm run e2e -- practice,reader   # only scripts whose name contains either
E2E_ALL=1 npm run e2e            # every script in all four looks: before merging a big branch
E2E_JOBS=1 npm run e2e           # one script at a time, output as it comes (default 6 at once)
E2E_PORT=4199 E2E_OUTDIR=dist-mock-b npm run e2e   # another port (default 4173) and build dir: two runs side by side
node scripts/make-icons.cjs      # redraw public/icons/ (only when the mark or colours change)
```

(The pixi tasks `web-dev`, `web-mock`, `web-build`, `e2e`, `e2e-all`, `e2e-serial` wrap these.)

Nothing is loaded from a CDN: KaTeX (with its fonts), cytoscape and the Markdown pipeline are
bundled, so the UI works offline. There is one KaTeX: `package.json`'s `overrides` makes
rehype-katex and remark-math use the page's own, whose stylesheet is the one loaded (another
version's class names go unstyled). The e2e audit checks that no formula is left undrawn. TeX
written for MathJax (Anki's cards) is rewritten into what KaTeX draws by `lib/tex.ts::katexCompat`,
in `Markdown.tsx` and `MathText.tsx` alike.

## Layout

| Path | What |
|---|---|
| `src/api/` | `types.ts` (every shape), `client.ts` (HTTP; `events` reads a chat reply's stream), `index.ts` (the `api` object every screen calls: forwards to the HTTP client, the mock, or offline practice's stand-in, and retries after the token prompt), `auth.ts`, and the mock (`VITE_MOCK=1` only, assembled in `mock_api.ts`): `mock.ts` (books, items, learner model, stand-in grader, jobs), `mock_learn.ts` (Today, Practice's queue, plan, settings, Stats' memory and reading), `mock_reader.ts`, `mock_cards.ts` (`cardSide` merges cards into Practice's queue; the note types' store), `mock_notetypes.ts` (the note types API), `mock_questions.ts`, `mock_drafts.ts`, `mock_anki.ts`, `mock_chat.ts`, `mock_audio.ts` (web books, narration, Colab), `mock_offline.ts`, `mock_starters.ts`, `mock_memory.ts`, `mock_figures.ts`, `mock_stage4.ts` (grading record, token, push) |
| `src/components/` | Shared pieces: `ItemAnswer` (`answer.tsx`), `FigureView` and `drawing.ts`, `BookFigure`, `GraphCanvas` and `chapterLinks.ts` (the concept map), `ContextMenu`, `help.tsx` (`Term`, `Hint`, `MoreDetails`), `Markdown`, `NoteFace` (a note type's card side: its HTML kept to the card allowlist, its style sheet confined to the face), `MathText`, `controls.tsx` (form controls, `AnswerInput`, `BookPassage`), `SourceModal`, `JobCard`, `bookState.ts` (where a book stands, for the Library and the book's page), `BookStanding` (plan line, preparing ahead, `usePrepare`), `MarkRead`, `DeleteBook`, `MorePractice`, `OpenWebPage`, `WebBookControls`, `RenderControls`, `ConfigFields` and `SettingsHead` (Settings), `TokenGate`, `SignInGate`, `PushSetting`, `Calculator`, `CalcImport` |
| `src/reader/` | `UnitView` (one section: blocks and stops), `Question.tsx` (a stop), `ReaderPage`, `engine.ts` (the server's rules for a section and its grading, used by the mock), `readAloud.ts` and `ReadAloud.tsx` |
| `src/practice/` | `CardAnswer.tsx`, `CardEdit.tsx`, `Picker.tsx`, `scope.ts`, `rewards.tsx` |
| `src/questions/` | The card browser's pieces: `CardEditor.tsx`, `cardData.ts` (a port of `cards/model.py`), `CardPreview.tsx`, `columns.ts`, `Sidebar.tsx`, `SearchHelp.tsx`, `Reschedule.tsx`, `MakeDeck.tsx`, `Drafts.tsx`, `AnkiImport.tsx`, `NoteTypes.tsx` (the note types' list and editor, its preview and Ask Claude), `noteTypeEdit.ts` (the editor's state: each field's and template's origin, sent as `from_name` / `from_index`), `ChangeNoteType.tsx` (the bulk action), `noteTypes.ts` (the list kept for the page: `useNoteTypes`, `typeLabel`, `noteSearch`) |
| `src/chat/` | `store.ts` (the panel's state and place), `ChatPanel.tsx`, `NotesPanel.tsx`, `ReaderTools.tsx` (selection popup, highlights, `useFigureAsk`), `PracticeChat.tsx`, `Viz.tsx`, `text.ts` (a selection's text with TeX, finding a quote) |
| `src/session/` | `common.tsx`: why a question is in Practice, and each activity's colour family |
| `src/calc/` | The calculator (see below) |
| `src/offline/` | `idb.ts`, `store.ts`, `api.ts` (offline practice's stand-in `Api`), `sync.ts`, `OfflinePanel.tsx` (`OfflineKeep`, `OfflineHome`), `media.ts` (the `margin-media` cache), `reading.ts` (kept sections), `readerApi.ts` (the Reader's stand-in), `KeepReading.tsx`, `views.ts` (pages as last seen) |
| `src/lib/` | `grading.ts` (offline grading, `graphMarked` / `graphCorrect`), `noteTemplate.ts` (a port of `cards/notetypes.py`'s rendering: Anki's template language), `glossary.ts`, `figureRefs.ts`, `tex.ts`, `settings.ts`, `online.ts`, `mode.ts`, `book.ts`, `unknown.ts`, `native.ts` (the Android app's bridge), `theme.ts`, `format.ts`, `hooks.ts` |
| `src/pages/` | One file per route; `src/pwa/register.ts` registers the service worker |
| `src/styles.css`, `src/styles/` | Base stylesheet; one file per group of screens, imported by the pages that use it |
| `public/` | `manifest.webmanifest`, `sw.js` (plain JS), `icons/`, `viz/` (D3 and Chart.js for chat visualisations) |
| `e2e/` | Smoke tests against the mock build; `lib.cjs` is shared plumbing and the layout checks; `real.cjs` runs against a live server |

## Routes

The top bar has six destinations: **Today, Library, Reader, Practice, Cards, Stats** (a tab bar
at the bottom on a phone), then a theme switch, the cog for Settings and About (`/help`). A book's
page, map, chapters and placement quiz light Library; an unseen test lights Stats
(patterns in `App.tsx`).

| Route | Screen |
|---|---|
| `/` | Library: one row per book, last read first, one main button; Add book (upload, web page, starter). A first visit goes to `/welcome` |
| `/welcome` | Setup guide: health checks, a book, a plan, start |
| `/today` | Today: counts, Start practice, Continue reading, a line per book, the decks, offline keep |
| `/practice` | Practice: the overview and picker without a query; one question at a time with `?deck=`, `?book=`, `?chapter=`, `?tag=`, `?node=` (repeatable, a union), or `?all=1`; `&quick=time` for a five-minute session |
| `/practice/offline` | The same Practice view on the stored batch |
| `/reader` | Redirects to the next section to read |
| `/read/:unitId` | One section in the Reader |
| `/chapters/:id` | A chapter (`pages/Chapter.tsx`): its Summary (each concept known / shaky / not seen yet; none in a Read-only book), then its sections, each with Open and Mark read / unread in its menu; Start or Continue reading, Practise this chapter |
| `/books/:id` | A book's page: chapters, concept map, placement quiz, plan, preparing ahead, web page, read aloud, delete |
| `/books/:id/graph` | Concept map (`?chapter=`, `&node=`, `?check=1`) |
| `/books/:id/diagnostic` | Placement quiz; `?chapters=<ids>` for a top-up or the check after Mark read |
| `/books/:id/plan` | Plan editor |
| `/stats` | Stats for everything, a deck or a book: practice and memory (cards and concepts), reading, self-judgement, unseen test results, rewards |
| `/tests/:id` | An unseen test, taken once (opened from Today's line or Stats; no list page) |
| `/cards` | Cards: the card browser (`?q=` search, `?card=` open in the editor) |
| `/cards/drafts/:id` | A Make a deck / Improve with Claude draft |
| `/cards/anki` | Migrate from Anki |
| `/cards/note-types` | Note types: a row each (tap to edit; Edit, Show its cards, Delete in its menu), New note type |
| `/cards/note-types/:id`, `/cards/note-types/new` | The note type editor: Ask Claude, name, Fields / Cards / Style tabs, a preview of a real note of the type as Practice draws it; Claude's proposal shown before and after, kept or discarded |
| `/settings`, `/settings/{claude,studying,practice,read-aloud,books,system}` | Settings, seven tabs at one width (`components/SettingsHead.tsx`): General, Claude, Studying, Practice, Read aloud, Books, System |
| `/help` | About: how it works and the glossary |
| Redirects | `/chapters/:id/read` → `/chapters/:id`; `/questions/*` → `/cards/*`; `/books/:id/today` → `/today`; `/concepts/:nodeId/practise` → `/practice?node=`; `/system` → `/settings` |

## Rules the screens follow

- **Copy.** Words come from `lib/glossary.ts` (also `STATUS_NAME`, `RECALL_NAME` for the API's
  enums), never the API's own. No introductions or how-it-works paragraphs: a title, at most a
  one-line subtitle. `<Term k="…">` (a popover with the glossary entry) only for a specialised word
  at its first use on a screen, never in a heading or button; `<Hint>` is rare; `<MoreDetails>`
  folds only what is long and rarely needed. No native `title=` for explanations (nothing on a
  phone). No exclamation marks.
- **Right-click menus.** Buttons are kept to a page's main action, a form's Save/Cancel and
  answering; actions on one thing in a list are in its menu (right-click, a 500 ms long press, or
  the menu key / Shift+F10), from `components/ContextMenu.tsx`: `useContextMenu(items, { title })`
  returns props to spread; items are `{ label, onSelect, disabled?, danger?, testid? }`, `"-"` a
  separator, falsy left out. The innermost element with a menu wins; text fields and selected text
  keep the browser's menu. `selectable: true` (chat messages, notes) leaves the long press to text
  selection, so those keep their buttons on a touch screen (`useFinePointer()`). A confirmation
  opens from a hook returning `{ ask, dialog }` (`useDeleteBook`, `useMarkDialog`). The e2e
  scripts use `openMenu`, `menu(target, label)`, `menuLabels` from `e2e/lib.cjs`.
- **Order of reading.** The concept map's chapter arrows come from the server (`Graph.chapters`,
  `learner/ahead.py::chapter_links`); `components/chapterLinks.ts` draws them and works them out
  only for an older server or the mock (`readingOrder`). Keep the two in step. A chapter not open
  yet (`waitingFor`) says "After Chapter N" wherever it is listed.
- **The concept map never draws a whole book**: chapter tiles first (dagre, top to bottom, at most
  two arrows into a chapter, rows of four), then one chapter's concepts with the chapters it
  touches as stubs. The side panel holds the same content as a list. The place is in the address.
- **Practice keeps no queue.** `pages/Practice.tsx` (`PracticeView`, shared with offline) asks
  `api.practiceNext(scope)` for one entry, shows it (`ItemAnswer` or `CardAnswer`), and asks again;
  item answers go to `api.answer` with the entry's `context`. A card holds nothing of its answer
  until the attempt is recorded (Show answer records a provisional Missed); choices are drawn in a
  new order each showing (`choiceOrder`). While a dialog is open the page's keys (`useKey`) are off.
- **Everything a model grades** shows through `FreeGradeView` (`components/answer.tsx`); when the
  grader was unreachable (`pending`) the spot-check is required before moving on.
- **The setup guide.** `App.tsx` asks `api.onboarding()` once, only at `/` and online; a deep link is
  never redirected. The guide saves its step and book, so it resumes.

## The Reader

`/read/:unitId` shows one section (`ReaderUnit`) of the book's own text; nothing a model wrote is
shown as reading.

- `UnitView` renders blocks with `Markdown`: headings, page markers (`paged`), a figure as the book's
  drawing (`readerFigureUrl`) or its description in words. A figure in `figures_ahead` follows the
  block naming it (its wrapper has no `data-i`, so it is never taken for a block of this unit). A
  figure number in `figure_refs` is made a link by `lib/figureRefs.ts` and opens the figure in a
  dialog. `cut` and `aside` blocks fold to one line.
- Nothing after the first stop not yet answered is rendered. A predict stop's held blocks arrive
  only in the answer's response (the call returns the unit as it now reads). Old units may still
  hold a faded sequence (ladder), dealt with once no step is `ask`; skips are kept in
  `localStorage` (`margin.reader.<unitId>.passed`).
- **Next** calls `readerDone` (section read, concepts studied) and opens the next section.
  `status: "text"` means stops not yet written; while `writing`, the page polls and offers "Show
  them" instead of replacing the text. A Read-only book's sections (`plain`) have no stops.
- Offline, a section kept on the device opens in the same Reader (see "Offline reading" below);
  one not kept says so.
- **Read aloud** (`reader/readAloud.ts`): one `<audio>` outside React; rendered audio carries each
  sentence's and word's times (`api.unitNarration`), else the device's voice (`speechSynthesis`,
  or the Android app's `tts.*` bridge messages). Sentence and word are highlighted with the CSS
  Custom Highlight API (`margin-read`, `margin-read-word`), found by searching the block text
  (`chat/text.ts`), never by changing markup. A held sentence is skipped; reading pauses at an
  unanswered stop, and goes on to the next section at the end of one. Media Session in the
  browser; `media.state` / `media.command` messages in the Android app.

## Chats and notes

`chat/ChatPanel.tsx` is mounted once in `App.tsx`: beside the page on a wide screen
(`html.chat-open`), a sheet on a phone. A page sets the panel's place (`setPlace`: book and unit,
or the card / item on screen and whether it has been answered on this page); leaving the page
clears it. A chat is created on its first message with that place.

- Replies stream from `POST /api/chats/{id}/messages`, resumed through `GET .../stream` if the
  connection drops. Stop keeps what arrived. `GET /api/chats/usage` decides whether Send is on (no
  API key, or the monthly limit reached).
- A selection's text keeps each formula's TeX (from KaTeX's annotation, `text.ts::sourceText`) so
  the server can anchor it; a selection across a table becomes a Markdown table.
- Highlights from `GET /api/reader/units/{id}/marks` are painted with the Custom Highlight API
  (`margin-chat`, `margin-note`), found by quote (`text.ts::findQuote`), repainted when the DOM changes.
- Visualisations (`Viz.tsx`) run in an iframe with `sandbox="allow-scripts"` and a CSP of
  `default-src 'none'`: no network, no access to the page; D3 or Chart.js is inlined from `public/viz/`.

## The calculator

`ItemView.calculator` says what an item allows: `full`, `arithmetic` (no derivatives, integrals,
sums, products or solving) or `none` (no button). It is Study Reader's calculator, ported; it runs
in the page and never sees an answer.

- `calc/store.ts` (small, imported by pages) knows where the calculator is offered and which answer
  boxes exist. The panel, engine and MathLive are lazy chunks; the service worker caches them, so
  the calculator works offline after one online visit.
- `calc/engine.ts` is `src/margin/calc/engine.py` line for line: `parse.ts` (Python's expression
  grammar), `num.ts` (Python's numbers: exact BigInt fractions, CPython floats), `analysis.ts`
  (integrals, solving), `symbolic.ts` (exact derivatives in place of SymPy: the written form may
  differ, the value may not), `latex.ts` (MathLive's LaTeX to a line and back; a Greek letter is a
  one-letter name, `\pi` and `\tau` stay constants). `tests/test_calc_parity.py` holds the two engines
  to `tests/calc_cases.json` (regenerate with `scripts/calc_fixtures.py` after changing either).
  The `.ts` files are imported directly by node there: `.ts` import paths, erasable syntax only.
- `calc/rows.ts`: what a row keeps, and what an "arithmetic" question leaves out (the Kindle app uses it too).
- `calc/Panel.tsx`: history rows (decimal / fraction, a definition's derivative and plot), the
  MathLive input (`MathField.tsx`, `mathlive.ts`), RAD/DEG. History is per book in localStorage
  (`calc/history.ts`, by `ItemView.book_id`).
- `calc/givens.ts` turns the question's `$name = value$` formulas into one-click buttons
  (`components/CalcImport.tsx`), only when a fresh calculator can read them.
- "Use … as the answer" writes into the item's answer box through its `onChange`; it never submits.
- The numeric answer box (`AnswerInput` → `calc/AnswerField.tsx`, lazy; a plain box stands in) is a
  MathLive field whose LaTeX is converted to the plain expression (`latex.ts::latexToExpr`) before
  it reaches state. `leaveField` (`lib/hooks.ts`) blurs the inner focused element, because the
  field's own `blur()` leaves MathLive's keyboard coming back. In e2e, `fillAnswer` / `answerOf` set
  and read it.

## Figures and graph questions

An item's `figure` is data the server validated, drawn by `components/FigureView.tsx` with
`drawing.ts`. A figure states no values (no number tags, no coordinate table, an `aria-label`
without coordinates). A question naming a book figure carries `book_figures`, shown by
`components/BookFigure.tsx` everywhere `ItemPrompt` is used.

A `graph` item is answered on its figure (`ItemView.graph.mode`): `regions` (`{marks: [...]}`),
`point` and `curve` (`{marks: [id]}`, within 30px / 24px), `shift` (`{curve, direction}`), `place`
(`{x, y}`, rounded to a tenth of the tick spacing). Under the canvas is a row of buttons, one per
mark (at least 40px), kept in step with taps. Hand-in waits on `lib/grading.ts::graphMarked`. With
`reveal` the key and the learner's pick are drawn; tests and the placement quiz show no reveal.
Offline, `graphCorrect` grades from the sealed key: it is `grading.py::graph_correct` ported; keep
the two in step.

## The mock (`npm run dev:mock`)

State lives in memory and is lost on a full page load: follow links rather than reloading.
`window.__marginMock` is the mock API itself, for the smoke tests.

- **Odds & Ends** (book 1), mid-course: a saved plan, four reviews due (numeric with a note on 0.4,
  a choice with a note, a written one, one whose grader is unreachable). Chapter 6 has three
  sections: 6.1 every kind of stop, filler, an aside, a figure in words and one drawn; 6.2 a
  foreseen wrong answer (1/4), a table, a paragraph naming Figure 6.3 (held in 6.3); 6.3 plain
  text. Other chapters have one plain section per concept, cut when first asked for. Map arrows
  run 1 → 2 and 1 → 3 → … → 12; chapters 1, 2, 4, 5 are complete, so reading picks up in 6.
- **A Large Synthetic Textbook** (book 2): brand new; nothing to read until Prepare now runs.
- **Rivers and the Land** (book 3): Read only, three chapters of two sections, two cards, rendered
  audio (silent WAVs, 0.3 s a word).
- An uploaded book walks the whole setup: map (four concepts a chapter), prepare chapter 1, the
  placement quiz, a later chapter's top-up. Builds run one at a time per book.
- Graph questions: `/practice?node=49` ("The tax wedge") gives every mode and a numeric item with a
  figure; unseen test 1 (book 1, chapters 1, 2, 4 and 5, ready; Today names it) and the placement quiz
  each have one; test 2 (book 2) is locked, test 3 an old per-chapter test taken, test 4 one never
  taken (hidden); the offline batch of book
  1 ends with a `place` question. Item 5201 names Figure 5.1.
- Cards (`mock_cards.ts`): five deck trees with all nine types (the note type "Timeline", two notes
  in Big History, one card due; and a self-check holding every part in its front, to convert), new, learning, due, flagged and
  suspended; the FSRS fit needs 400 answers (lowered through `window.__marginMockFsrs`); a
  calculation card gets a new version after any answer. Rewards: level 8, five-day streak.
- Note types (`mock_notetypes.ts`): Claude is canned. A design takes its fields from the request
  ("word, reading and meaning, called \"Vocab\""), a restyle adds to the style sheet by its words
  (blue, larger, serif, left …), a fill splits a card's lines, leaving out those asking a question.
- Cards: one open report; `?mockmany=1` adds 2,400 cards; the search reads the common Anki terms
  and refuses others with a 422.
- Drafts: a job of about 2.6 s; a new deck gets six cards, the third failing the Verifier; a
  description containing "nothing usable" fails; follow-ups read "drop #n", "rename", "add".
- Anki: 64 KiB pieces; a file name containing `broken` can't be read, `slow` is slow, `flaky` fails
  one piece once; the job finishes on the third poll.
- Chats: an imported chat and notes on 6.1; replies stream word by word; a message with
  `everything` is long (to Stop), with `visual` / `plot` / `draw` holds a visualisation; a question
  chat gives a hint until answered.
- Web books: a `lesswrong.com/posts/zorb1/…` address gives "On Zorblatts and Their Teapots", any
  other https address "Zorblatt Care", a private host is refused; Fetch a fresh copy brings a second
  version. `window.__marginMockAudio` sets the Colab state (`setColab`, `unrender`, `forget`).
- The stand-in grader: an answer containing `grader offline` comes back `pending`; Two concepts of book 1 are placed by the quiz
  alone and offer "Mark as not known".
- "Base rates" has no practice problems.
- Query switches (kept in localStorage where noted): `?mocktoken=1` demands the token `let-me-in`;
  `?mockchats=nokey|limit|0`; `?mocksignedout=1` (an expired Access login); `?sw=1` registers the
  service worker; `?mockwelcome=new|started|0` (first visit; three starters, "Calculus Volume 1"
  failing its first download); `?mocklibrary=full|0` (twelve books).

## Smoke tests

`npm run e2e` builds the mock once, serves it once, and runs every script in `e2e/run.cjs` in two
looks: phone in dark, desktop in light (`VIEW=phone|desktop`, `SCHEME=light|dark`). `pages.cjs`
has its own desktop width and runs in light (dark too with `E2E_ALL`); `cards.cjs` drives the mock
without a page, once. At every screenshot the scripts check: nothing wider than the viewport, on a
phone nothing tappable under 40px, no exclamation marks in copy; any browser console error fails
the script. Screenshots go to `e2e/shots/`.

Runs go `E2E_JOBS` at a time (default 6), each its own Node process and browser; the mock lives in
the browser, so runs share only the preview server. Output is printed whole per run; runs start
longest first by `e2e/shots/run-times.json`. A script must not use a port of its own or write a
file another script writes (screenshots are named by screen, view and scheme).

| Script | Covers |
|---|---|
| `pages.cjs` | every other screen loads; chapters not open yet on the map; no intro cards |
| `practice.cjs` | Today's book lines; Practice through reviews, citations, written answers, "I have no idea", cards in the same queue, the summary; practice on what was just read |
| `practice-cards.cjs` | the overview and picker; every card type (a note type's in its own style) and a concept problem; a quick session |
| `today-stats.cjs` | Today's contents and menus, its unseen test line; the bar's Reader; Stats' sections by scope; an unseen test opened from Today |
| `reader.cjs` | the Reader: stops, held blocks, figures and figure links, finishing; a chapter's sections and concepts; the map's panel |
| `stage23.cjs` | navigation, the book's page, plan, Stats for a new book, the grading record, settings, preparing from Today |
| `graph.cjs` | graph questions in every mode, the reveal, tests and the placement quiz |
| `pwa.cjs` | manifest, service worker, starting offline, token prompt, signed-out notice, push |
| `welcome.cjs` | the setup guide and starters |
| `calculator.cjs` | the calculator from a sealed test, levels, MathLive, history, givens, the answer box |
| `placement.cjs` | a book from upload to study; the placement quiz; top-ups |
| `modes.cjs` | Read-only books, switching modes, More practice |
| `marking.cjs` | Mark read / unread and the order of reading |
| `library.cjs` | the Library list, the book's page, rename, delete |
| `settings.cjs` | every Settings tab, keys, config values, FSRS fit, a book reset, the token, a failed job |
| `cards.cjs` | the cards mock driven as Practice drives it |
| `questions.cjs` | the card browser: search, columns, paging, the editor, menus, bulk actions, decks |
| `drafts.cjs` | Make a deck and Improve with Claude |
| `anki.cjs` | Migrate from Anki |
| `note-types.cjs` | note types: the list, the editor and preview, a rename, a style, a template removed with the confirmation, Claude's restyle and design, a card of a note type, Change note type filled by Claude |
| `chat.cjs` | chats and notes in the Reader and in Practice |
| `readaloud.cjs` | web books, Fetch a fresh copy, read aloud (device voice and rendered), Render on Colab |
| `offline.cjs` | keeping a batch, offline answers of every kind, the sync, nothing doubled |
| `offline-reading.cjs` | keeping a book's next sections, reading them offline (a prediction sealed until answered, a reload, notes written and edited, Next), the sync once back online |
| `offline-browse.cjs` | Library, a book, a chapter and Today offline as last seen: read-only, only kept sections open, Today under the offline doors, a reload offline, back online |

Faked because a headless browser can't do them: the push subscription and delivery (driven through
the DevTools protocol) and "offline" (the browser's offline mode). `pwa.cjs` launches the full
Chromium build (`channel: "chromium"`) for notification permission, and prints `SKIP push` without it.

## The installable app

### Access token

With `server.token` set, every `/api/*` call but `/api/auth` answers 401 without it.
`src/api/index.ts` catches a 401, opens one full-screen prompt (`components/TokenGate.tsx`), posts
the token to `/api/auth` (an HttpOnly cookie comes back) and retries; requests failing meanwhile
wait on the same prompt.

### Signed out of Cloudflare Access

Behind Access (see `reference.md`), an expired login makes Access answer with a cross-origin
redirect `fetch` cannot follow. `src/api/client.ts` probes `/api/health` without following
redirects (an `opaqueredirect` means Access) and treats a non-JSON 401/403 the same: a
`SignedOutError`, which opens `components/SignInGate.tsx`, whose button reloads through the login.
The manifest link carries `crossorigin="use-credentials"`, and the service worker leaves
`/cdn-cgi/*` alone and never keeps a redirected answer as the shell.

### Manifest, icons, service worker

`public/manifest.webmanifest` (standalone, starts at `/today`) and `public/icons/` are drawn by
`scripts/make-icons.cjs` and committed; keep the top bar's `BrandMark` (`App.tsx`) and the Android
app's `ic_launcher_foreground.xml` / `ic_notification.xml` in step with them.

`public/sw.js` is plain JS with no build step, registered by production builds only (in the mock
build with `?sw=1`):

- navigations: network first, the answer kept as the shell, served when the network fails;
- `/assets/*`, `/icons/*`, the manifest: cache first (content-hashed names);
- `/api/media/*` and `/api/reader/units/<id>/figures/<block>`: network first, else the copy kept in
  the cache `margin-media` with an offline batch or kept sections (that cache survives a new
  `VERSION`);
- the rest of `/api/*`: never touched;
- nothing precached by name: on install and every online start it reads the shell and caches what
  it refers to, transitively (scripts, lazy chunks, fonts), so one online visit lets Practice open
  offline from a cold start;
- `push`: fixed text from `{kind, n}` alone; `notificationclick` opens `/practice` (`/today` for
  the test ping);
- caches are versioned by `VERSION`: **bump it when cached assets of earlier deployments must be
  dropped.**

### Push notifications

Settings → General → "Notify this device" (`components/PushSetting.tsx`) subscribes with the
server's VAPID key and sends the subscription. A ping carries only `{kind, n, book_id}`. The one
scheduled ping is the daily reminder (`Settings.reminder_at`, "" when off), skipped when nothing
waits or the goal is met. The Android app polls `/api/push/due` instead.

### Offline practice

`OfflineKeep` (on Practice, under the picker; once on Today) stores `api.offlineBatch(scope)` in
IndexedDB (`margin-offline`: stores `batch` and `events`) and the cards' images in `margin-media`.
A question answered online meanwhile is marked and skipped offline (`onAnsweredOnline`). Without
a connection Today and Practice show `OfflineHome`.

`/practice/offline` runs the **same** Practice view: `pages/OfflinePractice.tsx` installs the
`Api` from `offline/api.ts` with `setApiOverride`. That stand-in:

- reads a `sealed` blob (base64 JSON: encoded, not encrypted) only after the attempt is written to
  IndexedDB;
- grades numeric, choice and graph problems and choice / true-false / calculation cards by the
  server's rules (`lib/grading.ts`, and `cards/grading.py`'s for cards), refusing what the server
  would refuse before recording anything. **A change to online grading must be made here too;**
- leaves free text and short answers `pending` for the learner to score or rate;
- hides edit, flag, suspend and Report; no learner-model notes or rewards;
- writes every event (`item`, `card`, `rate`, `score`: `OfflineEvent`) with the batch's "answered"
  mark in one transaction, before answering, so a reload resumes.

`offline/sync.ts` sends events in order and in chunks to `api.offlineSync` on load, on reconnect,
on leaving offline practice and on "Sync now", never while offline practice is on screen, one at a
time (Web Locks). Events the server answered for (applied, `duplicate`, or refused for good) are
deleted; others wait. The device does not schedule: each kept question is asked once offline.

### Offline reading

`KeepReading` (`offline/KeepReading.tsx`, the book page's "Offline reading" section) syncs what
waits, starts `api.prepareOffline(book, n)` (the stops of the next n sections, outside the daily
budget) and follows its job, then stores `api.readerOfflineBatch(book, n)` in IndexedDB (store
`reading`, one record per book) with its figures in `margin-media`, and fetches the book's and
the kept chapters' pages so they are stored as last seen. Without a connection `OfflineHome` has a
Continue reading row per kept book (`KeptReadingRows`).

`/read/:id` with the server unreachable: `ReaderPage` checks the section is kept and installs the
stand-in from `offline/readerApi.ts`. The device holds each section as the server showed it, the
stops' seals and the answers given here, and derives what the page shows (`reading.ts::viewOf`):
an answered stop's seal is decoded, graded by `reader/engine.ts`, and a prediction's held-back
blocks merged in. Every answer, opening, finished section and note change is an event (`read`,
`open`, `done`, `note_new`, `note_edit`, `note_delete`) written with the change in one
transaction, before answering. Chats and read-aloud are hidden; the notes panel shows only notes.
After a sync with reading in it, the books read are downloaded again from where the reading now is
(`reading.ts::refreshKept`). An answer given online to a kept section updates the kept copy
(`onReadOnline`).

## Rules the UI relies on the server for

Online, the UI never grades and never holds an answer early: exact values, explanations and
solutions arrive only in responses to a committed answer. Offline it grades only from the batch,
and only after the answer is in the log.
