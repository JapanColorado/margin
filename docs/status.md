# Margin: what is unverified, weak or left over

What Margin is meant to be: [`overview.md`](overview.md) (its section 7 lists what is not built
yet). This file is what is known to be unchecked or weak in the app as it is, and what is left to
clean up. Remove a line when it stops being true.

## 1. Not verified

Checked only offline (the pytest suite with a scripted model, the e2e scripts on the mock), or not
at all:

- **On a real phone.** Installing the web app, offline practice and its sync, Web Push delivery of
  the daily reminder, the Android app's poll, and right-click menus as long presses (Android
  Chrome, the app's WebView, iOS Safari, which sends no `contextmenu`). Only emulation so far.
- **Claude's MCP tools through claude.ai.** `margin_*` (claude-setup's `tools/margin.py`) were run
  inside `mcp-home` on the VPS against the live server (21 December 2026), not yet called from a
  Claude conversation through the connector; the write tools only against a local copy.
- **Behind Cloudflare Access, live.** What a `fetch` gets once the Access login has expired (taken
  to be a redirect or a non-JSON 401/403), and the Android WebView keeping its login for the month.
- **The Kindle app against the live server.** Reading and Practice were run on the Scribe against the web
  UI's mock (27 December 2026), with simulated taps. Highlights, notes, chats, the calculator and the practice options
  were added the same day and tested on a computer only. Not yet tried: signing in with a real emailed code, the
  real books, a real chat reply, a finger on the glass (holding a word and dragging above all), and how the e-ink
  refreshes (ghosting, speed).
- **Margin inside KOReader on the Scribe.** `kindle/koreader/margin.koplugin` was run in KOReader's desktop build with ZenOS
  against the mock (opening, reading, highlighting, typing, practice, closing, either side being killed). On the Scribe it
  opens from a ZenOS button (27 December 2026). Not yet tried there: ghosting, dragging a finger, sleep and waking.
- **Chats on the real Messages API.** The cache and costs were measured; the refusal fallbacks, the
  error bodies for spent credits and a spend limit, and how well replies keep to the instructions
  (no quizzing, no answer before an attempt) were not.
- **Make a deck and Improve with Claude with a real model.** The `maker` prompts, how often its
  calculation and choice cards pass the Verifier, and how long a draft waits behind a book's build.
- **Note types with Claude, with a real model.** The design, restyle and fill prompts
  (`cards/notetype_ai.py`) were tested only against a scripted stand-in: not how good real designs
  look on both backgrounds, how often a reply fails the checks, how often fill proposals are refused
  for added words. (They run under the `maker` role's model but in the interactive lane, `llm.waiting()`,
  so they do not queue behind a book's build.)
- **Migrate from Anki with real files.** Only packages the tests build: not the owner's collection,
  Anki exports of other versions, or an upload of hundreds of MB through Cloudflare.
- **The card browser on the real library** (about 1,900 cards): paging was checked in the mock only.
- **Today, Practice's merged queue and Stats on the real library**: mock and test server only.
  Stats' reading times and the first cumulative unseen test on the real library (it covers every
  chapter read with material built and not yet covered by a test taken, at most 15 questions) are
  unchecked.
- **The daily limits on the real library** (new concepts a day, the review cap, marked-read
  concepts waiting for the placement quiz): test server only; the mock models the allowance but not
  the review cap.
- **The Reader with real use.** How well the layout model judges filler, places predict stops and
  finds worked examples; how many problems after worked examples survive verification.
- **Graph questions and the "drawing must be the book's" check on real books.**
- **Generation just ahead with real models.** One round was measured (about 13 minutes for a
  chapter's first section, exercises included); not whether two sections ahead keeps up with real
  reading, or how often concepts land in the units they are anchored to.
- **The concept task with a real model**: how often the tempting wrong answer survives its check.
- **Declining with a real model** (17 December 2026): how often the Cartographer returns no
  concepts for an introduction, the concept task declines a concept (`nodes.practice_declined`)
  and the Reader leaves a short section without stops, and whether it declines too readily. A
  declined concept stays on the map as not seen yet unless a stop on it is answered: nothing in
  Practice can show it known, and the map does not say why it has no problems.
- **Formula cards, card new versions (`varier`) and misprint notes with a real model**: how well the
  author picks formulas, how often versions pass, how many misprints the transcriber flags wrongly.
- **Web books and read-aloud at scale.** Sites other than the forums (readability); a long book
  rendered on Colab (hours of GPU, a VM ended midway). Render times per GPU are not measured.
- **Over time.** Automatic resume after a usage limit; the prepare and push loops running for days;
  a time-zone change mid-study; two books studied at once; `margin fit` on a real history.
- **Subjects and intake.** No quantum textbook has been through the pipeline (QuTiP is tested on a
  fixture only). Scanned PDFs untried.
- **Whether it teaches.** Retention, calibration and grader agreement are unmeasured; the item error
  rate (target under 2%), map precision and placement accuracy need a person's audit.

## 2. Known weaknesses

- **Free text is weakly verified.** A rubric quoting the book is the only check; grading is one
  model call; spot-checks happen only when chosen. Report error is the backstop.
- **Figures.** Found by caption and nearest drawing: a figure laid out otherwise, and every EPUB
  figure, is shown as its description. Figures named in questions are matched by number only;
  tables ("Table 13.1") are not checked. The author sees a figure only as the transcription
  describes it.
- **Units follow the transcription's headings**: a missed heading gives a unit an odd title or
  length. Recall stops are choice, numeric or graph; there is no free-text recall while reading.
- **Generation may lag a fast reader**: the reader then meets plain text marked as being written.
  A concept anchored to no unit gets practice only from More practice.
- **The review cap counts a card's review by its first review of the day** (a card's stage before a
  review is not stored), so a card in learning carried over from an earlier day counts against the
  cap though it is never held back by it. The two sides count their day from different hours
  (concepts from local midnight, cards from 4 am).
- **The learner model is approximate.** Slip, guess and learning rates are constants; an item's
  difficulty is its author's guess; implicit credit uses link confidence as a stand-in. The
  scheduler is greedy.
- **Mark as not known** is not offered offline, cannot be undone once the concept has been taught,
  and a concept placed as known and then missed in a review is never taught unless marked.
- **Offline.** Answers travel encoded, not encrypted, so "no answer before an attempt" is the app's
  rule there, not the server's. The device does not schedule: each kept question is asked once,
  and intervals shown are from when the batch was made. A question answered on another device is
  asked again. Edit, flag, suspend and Report need the server. Offline reading keeps the next
  sections of a book (Keep on the book's page); a prediction's held-back passage is on the device
  encoded, like practice's answers. Notes changed both offline and elsewhere: the later write
  wins, by the device's clock. Pages browsed offline are as last seen online, marked with when.
  Chats and read-aloud need the server. Not yet checked on the phone (the Android app in airplane
  mode).
- **The calculator.** Derivatives are simplified by Margin's rules, so the two engines may write one
  differently (same value). History is per browser. MathLive is about 800 kB (220 kB compressed),
  loaded lazily. `arithmetic` items lose Σ and Π too. `\Delta t` is Δ·t; `ab^2` is (ab)².
- **Cards.** Search covers most of Anki's syntax but not `card:`, `nc:`, `w:`. Deleting a card
  deletes its history, and an Anki import run again brings it back. Image-labels shapes cannot be
  drawn or edited. The maker reads text and cards only, and verifies only calculation and choice
  cards. Anki note types beyond the standard ones come over as note types (fields, templates,
  style), except one Margin can't take (over 30 fields or 10 templates), which still comes as
  self-check cards from its first template. Importing again never updates a note type brought
  before: new notes fill its fields by name, so a field renamed here since stays empty. A note
  brought as a self-check card before is moved to its note type only if it was not edited here.
- **Study Reader's import kept Study Reader's schedule** where a replay disagreed (most cards with
  reviews); Margin's FSRS carries on from the next review. Since 31 December 2026 that schedule is
  recorded as the card's starting state (`schedule.set_start`), as is Anki's for a learned card
  without a log. Before, changing a rating (which every reveal, then rating, does) replayed the log
  alone and lost it: imported cards reviewed here by then keep the schedule that gave them. Changing
  the rating of a review from before the starting state changes the log but not the schedule.
- **Chats.** A reply can still guess an answer. Passages are anchored by text, so one whose words
  the transcription changed has no highlight. The whole transcript goes with every turn. The
  request that crosses the monthly limit is served. Highlights need the CSS Custom Highlight API.
- **Web books and read-aloud.** Readability may cut a page short or drop a small table; a post
  without headings is one long unit. Both audio variants are rendered for every unit (twice the
  disk). Reading aloud stops at a chapter's end.
- **Intake.** EPUBs with nested or poor contents come out too coarse, and `--detect` is PDF-only.
  The local "this page has maths" test misses most of OpenStax PDFs' maths: use
  `limits.transcribe = "all"` for them.
- **Links between chapters.** A chapter linked while an earlier one was unmapped (before linking
  moved into every job) is not asked again.
- **UI rough edges.** No "update available" prompt from the service worker; charts have no hover
  read-out; figure labels can crowd; a citation's section text is not available offline; faded
  problems skipped in an old unit are remembered only on that device.
- **Operations.** Jobs live in the server process. Backups are not encrypted. One token or one
  Access login, no accounts.
- **Starters.** Appendices and answer keys are not mapped. Bundles hold no reading layout or recall
  prompts; those are written on your machine as reading reaches them.

## 3. Open items

- **Reader: find-in-book and footnote links.** Decided in the merge (Study Reader had both), never
  built.
- **Verification left open**: a real phone; chats on the real API; Make a deck with a real model;
  Anki with real files (section 1).

## 4. Vestigial code and data to remove

Kept so far because databases are migrated in place (no table or column is dropped); nothing reads
them for the app's behaviour unless noted.

- **Columns.** `chapters.condition` (the self-experiment's arm; never written now),
  `sealed_tests.experiment_id` (never written now), `chapters.timer_started_at`,
  `sessions.want_to_return`, `attempts.explain_text` and `explain_seconds`, `items.audit_sample`
  (still copied by starters).
- **Tables.** `chat_bases`, and the chat session columns `chats.session_id`, `messages.session_id`,
  `messages.session_uuid`. Tables of features removed on 14 December 2026, left in older databases
  with their rows but no longer created in new ones (`schema.sql`) and read by nothing:
  `apprentice_episodes`, `apprentice_turns`, `missions`, `experiments`, `experiment_units`,
  `item_reports` (`POST /api/items/{id}/report` now only retires the item).
- **Old unseen tests.** Per-chapter tests (`sealed_tests.kind = 'chapter'`, labels such as `+7d`)
  and placement checks (`diagnostic_check`) are no longer written; untaken ones are hidden
  (`learner/unseen.py::SHOWN`) and their unstarted questions reused by the new tests; taken ones
  still show. `items.form` (a question's per-chapter form) is no longer written, only copied by starters.
- **Rows of removed features** in older databases: items of role `apprentice` and `mission` (left
  out of starters, never served), jobs of kind `chapter`, `experiment`, `apprentice` and `mission`
  (running one again fails with a message), the user setting `interests` (kept in `kv`, not
  shown), and an `[apprentice]` section or the `examiner` and `apprentice` roles in `config.toml`
  (ignored).
- **Ladder stops** (faded sequences): no longer written; unread ones are replaced by one whole
  problem (`reader.swap_ladders`, `DB._drop_unread_ladders`), but read units still render them
  (`api/reader.py`, `web/src/reader/`).
- **Old item roles** `prediction`, `micro`, `oral`, `explain` in old databases, and **old
  learner-event sources** (`presleep`, `micro`, `oral`, `predict`, `mission`, `apprentice`) still
  listed in `learner/model.py`, `learner/measures.py` and `learner/fit.py`, so that old logs replay
  as before.
