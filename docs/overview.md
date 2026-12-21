# Margin: what it is and how it is used

This is the source of truth for Margin's objects, screens and flows. Other docs hold detail
(`reference.md`: running and configuring it; `status.md`: what is known to be weak; `api.md`: the
HTTP endpoints; `web/README.md`: the UI's internals). When the app and this file disagree, one of
them is wrong: fix it, or record the gap under "Not built yet" at the end.

Agreed with the owner on 14 December 2026.

## 1. In one paragraph

Margin is a single-user tool for learning from textbooks. You read the book's own text, one
section at a time, answering questions placed between its paragraphs. What you read then comes
back in Practice: verified problems on the ideas you met, mixed with your flashcards, each at the
moment you are about to forget it, a few new things a day. Claude writes the questions, never the
teaching text, and nothing reaches you unverified.

## 2. Objects

What the learner sees:

| Object | What it is | Belongs to |
| --- | --- | --- |
| **Book** | A PDF, EPUB or fetched web page. *Study* mode (questions, practice) or *Read only* (just the text). | the library |
| **Chapter** | The book's chapter. Opens for reading once the chapters before it on the concept map are read. | a book |
| **Section** | One sitting of reading, a few pages: the book's text cut into blocks, with stops between them. (Internally a *unit*, `reader_units`.) | a chapter |
| **Stop** | A question between blocks: *recall* what was just read, *predict* what comes next (the next blocks are held back until answered), or *your turn*, one whole problem after a worked example. | a section |
| **Problem** | A verified question on one concept, served in Practice. Each review is a problem not seen before, while stock lasts. | a concept |
| **Card** | A flashcard (eight built-in types or a note type of your own; from Anki or Study Reader, made with Claude, or written by you). | a deck; optionally a book, page or concept |
| **Note type** | Your own kind of card, as in Anki: named fields, one or more card templates (a front and a back each) and a style sheet. Each template whose front is not empty makes a card. Designed, restyled and filled with Claude, written by hand, or brought from Anki. | the learner |
| **Deck** | A named group of cards (`A::B` nesting). Card *tags* group cards across decks; the screens call a tag group a *topic*. | — |
| **Placement quiz** | A short quiz that settles which concepts you already know: for a new book, or for chapters you marked read. | a book (or chosen chapters) |
| **Unseen test** | A delayed test you never practise on, one per ~5 chapters read, to measure what stuck. | a book |
| **Plan** | Goal chapters, time per day, optional exam date; gives a finish-date forecast. | a book |
| **Chat**, **note** | A conversation with Claude about a passage or question; a note anchored to text. | a book (section, card or problem) |
| **Rewards** | XP, level, streak, daily goal, achievements. Resettable. | the learner |

The engine underneath, seen only on the concept map and as a chapter's summary:

| Object | What it is |
| --- | --- |
| **Concept** | One idea, method or definition. Belongs to a chapter and is anchored to the section that introduces it. Has prerequisites (arrows on the map), a pool of verified problems, and the learner's state for it: how well it is known (mastery) and how well it is remembered (an FSRS memory schedule). Only what a chapter develops: one that only introduces, previews or sums up has none, and a concept with nothing honest to practise gets no problems (questions are never written just to have some; the same goes for stops). |
| **Concept map** | The concepts and their prerequisite arrows. It orders the chapters, credits prerequisites when a later concept is practised, and lets reading skip a section whose concepts are all known already. |

Words: the screens use the names in this table and in `web/src/lib/glossary.ts` (known / shaky /
not seen yet, recall chance, unseen test, placement quiz). *Section* means only a reading
section; *questions* means what you answer (stops and problems); the card browser is *Cards*.
Never show the server's words (sealed, unit, node, weather, transfer).

## 3. The two loops

**Reading** moves forward. Continue reading opens the next section: on from where you last read,
into the next chapter the map has opened. Finishing a section marks it read and marks its
concepts *studied*. Sections are prepared just ahead of where you are (the next two or so), so
there is no "prepare chapter" step. *Mark read* records sections or chapters read elsewhere; their
concepts wait for the placement quiz (see below) instead of going straight to Practice.

**Practice** comes back. One question at a time from one queue, in this order:

1. due reviews, concepts and cards together, the lowest recall chance first, at most the daily
   review cap; the rest are carried to the next days;
2. new material within the daily allowance (default 5 a day): problems on concepts just read
   (most recent first) and two-problem checks on concepts the placement quiz left borderline;
3. new cards, within *new cards per day*;
4. with a chapter or concept chosen, extra problems on it;
5. cards still being learned that fall due within minutes.

Concepts read beyond today's allowance wait quietly; they are not counted as waiting. There is no
session to finish: stop whenever, the rest stays. A concept comes back at most once a day as a
review, so a wrong answer is not repeated at once.

**Marked read and the placement quiz.** A concept marked read (not read in Margin) enters Practice
only after a placement quiz covers it: *known* goes to reviews (first due about three weeks on),
*borderline* gets the two-problem check, *not known* enters through the daily allowance like
anything just read. Until then the book shows one line, "Placement quiz", not a count.

## 4. Screens

Navigation: **Today · Library · Reader · Practice · Cards · Stats**, plus Settings and About.
On a phone the six are a bottom tab bar.

- **Today** (opened every day). One number, *today's share*: due reviews and cards (within the
  cap) plus today's allowance of new concepts and cards; it reaches zero when today's work is done.
  Start practice; Continue reading. One line per book in progress: the next section, a placement
  quiz waiting, an unseen test ready. The decks, each with a start button. Streak, goal, XP.
- **Library**. The books, each with its state and one main button (Continue reading, or what
  setup step is next). Add book: upload, web page, starter.
- **Book**. Continue reading, Practise, Concept map. The chapters in order: sections read, time
  spent, Mark read / unread. Placement quiz when one is waiting. Plan (set or edit, forecast).
  Preparing ahead, web page refresh, read-aloud, delete.
- **Chapter**. A short *Summary*: the chapter's learning targets (its concepts, each known /
  shaky / not seen yet). Then its sections in order (read or not, time, questions), Start or
  Continue reading, Practise this chapter, Mark read.
- **Reader** (a section). The text with its stops; chat, notes and read-aloud; Next goes on to the
  next section, and after a chapter's last one offers Next chapter (where Continue reading goes).
  The breadcrumb is Library / Book / Chapter. Also offline, for the next sections of a book kept on
  the device (Keep on the book's page: their stops are written first, outside the daily budget):
  stops graded on the device, notes written, edited and deleted, all synced later; no chats or
  read-aloud. Library, Book, Chapter and Today open offline as last seen online.
- **Concept map** (from the book). Chapter tiles first, then one chapter's concepts. A concept
  offers Read its section and Practise it.
- **Practice**. The overview (counts, Start practice, 5 minutes, the picker over
  decks and books → chapters → topics), then one question at a time, ending in a short summary.
  Also offline, from a batch kept on the device.
- **Cards**. The card browser (search, edit, bulk actions), Make a deck / Improve with Claude,
  Migrate from Anki, and **Note types** (a list, and an editor with Fields, Cards and Style tabs
  beside a live preview of a real card; a box asks Claude to design or restyle it, shown as a
  before/after preview to keep or discard).
- **Stats**. One page, filterable by book or deck: practice load and memory (answers a day, the
  coming week, true retention, the calendar), reading (sections and time by book and chapter),
  calibration (how sure you said you were against how often you were right), unseen test results,
  rewards.
- **Unseen test** and **Placement quiz** pages are opened from Today or the book when one is
  waiting; neither has a list page.
- **Settings**: General, Claude, Studying, Practice, Read aloud, Books (reset a book; reset XP and
  achievements), System.

## 5. Flows

- **Add a book.** Library → Add book. A Study book's chapters and concept map are drawn, the first
  sections prepared, and a placement quiz offered (skippable); then Continue reading. A Read-only
  book is ready once its chapters are found.
- **A day.** Today → Start practice until today's share is done → Continue reading. Each section's
  concepts join the next days' allowance.
- **Read elsewhere, catch up.** Book → Mark read on chapters → the placement quiz → known concepts
  go to reviews, the rest trickle in through the allowance.
- **After a few days away.** Today shows at most the review cap plus the allowance; the overdue
  rest is spread over the next days, the least remembered first.
- **Map again.** Book → Map the book again (or a chapter's menu → Map again) → a line on what is
  replaced → confirm. Chapters nothing has started (nothing that Reset progress would remove: no
  section read or marked read, no answer, no placement, no unseen test taken) get new concepts,
  found by the current settings, and everything written for the old ones goes; the sections keep
  their text, notes and audio. Started chapters keep theirs. Later chapters are linked again.
  **Map all** in that dialog, behind a second confirmation, maps the started chapters too: their
  progress is reset first (as Reset progress does), then the sections that were read are marked
  read again, so their new concepts wait for a placement quiz.
- **Unseen test.** After about five more chapters are read, and a week after the last of them,
  Today shows "Unseen test ready". Its score shows on Stats; it never changes what Practice serves.
- **Your own note type.** Cards → Note types → New, describe it to Claude ("era and event on the
  front, the date large on the back, significance under it") or write it, check the preview, save.
  To move cards into it: select them in Cards → Change note type → Claude splits each card's text
  into the new fields → review the table → Apply. Their schedules and history stay.
- **Ask Claude.** Select text in the Reader (or open a card or answered problem) → chat. A chat
  sees only what the page has shown.

## 6. Rules that do not bend

Enforced by the server and asserted in tests:

- **Verified or not shown.** Every problem and choice question passes the Verifier (code run in the
  sandbox agreeing with a blind solver, or a rubric quoting the book). A drawing must be the book's.
- **The book teaches.** Model-written prose is never shown as teaching text; Claude writes only
  questions, feedback and chats.
- **No answer before an attempt.** No value, explanation or solution before the attempt is
  recorded (403). A predict stop's held-back blocks stay out of the page until answered. Offline
  (practice and reading) the answers and held-back blocks are on the device encoded, decoded only
  once the attempt is recorded there: the app's rule, not the server's.
- **Unseen tests are measurement only.** Served only inside the test, never with solutions, never
  fed back into teaching or scheduling.
- **Reviews are fresh.** A review is a new verified problem until the stock runs out.
- **Chats see what the page shows.** No answer before it is recorded, no unseen-test or placement
  question, nothing a stop holds back, no section not yet reached.
- **Push messages carry only `{kind, n, book_id}`.**
- **State is replayable.** Concept and card state are rebuilt from their event logs.
- **Note types run no code.** A template is HTML with Anki's placeholders, kept to the same
  formatting allowlist as card text; its style sheet applies only inside the card's face (no
  `@import`, no outside `url()`). Practice still shows nothing of the back before Show answer.
- **Claude moves card text, never writes it.** Changing cards' note type with Claude only
  redistributes each card's own words among the new fields; a proposal with words the card did not
  have is refused for that card. Claude writes templates and style, not card content.

## 7. Not built yet

The gap between this file and the app on 14 December 2026. Remove a line when it is built.

- Removed: the columns, tables, item roles and stop kinds old databases still hold (listed in
  `status.md`), once nothing replays or renders them.
