-- Margin SQLite schema. Idempotent: every statement is CREATE ... IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  format TEXT NOT NULL,              -- pdf | epub | web (a page fetched from its address: ingest/webbook.py)
  source_path TEXT NOT NULL,         -- the library copy; a web book's folder of images
  sha256 TEXT NOT NULL UNIQUE,
  n_pages INTEGER NOT NULL,          -- PDF pages, or EPUB spine documents
  created_at TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'study', -- study (concept map, stops, generated practice) | read (Reader, chats, notes, cards; no authoring)
  renamed INTEGER NOT NULL DEFAULT 0, -- 1: the owner gave it its title (Fetch a fresh copy keeps it)
  source_url TEXT                    -- a web book's address (Fetch a fresh copy fetches it again)
);

-- One row per PDF page (page_no is 1-based), EPUB spine document, or part of a web book (a post's
-- text, its comments, a tab of a wiki page; source web | web-comments).
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page_no INTEGER NOT NULL,
  raw_text TEXT NOT NULL,            -- local extraction
  markdown TEXT,                     -- final Markdown + LaTeX (model transcription or cleaned raw)
  source TEXT,                       -- local | model
  needs_model INTEGER NOT NULL DEFAULT 0,
  UNIQUE (book_id, page_no)
);

CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  number INTEGER,                    -- printed chapter number, when there is one
  ord INTEGER NOT NULL,              -- position in the book
  title TEXT NOT NULL,
  page_start INTEGER NOT NULL,
  page_end INTEGER NOT NULL,
  condition TEXT,                    -- unused since December 2026 (once margin | baseline): a chapter's arm is its experiment's (experiment_units.condition)
  stage0_status TEXT NOT NULL DEFAULT 'none',
  graph_status TEXT NOT NULL DEFAULT 'none',
  study_seconds REAL NOT NULL DEFAULT 0,
  timer_started_at TEXT,             -- unused since December 2026 (the textbook-only arm's timer)
  study_completed_at TEXT
);

-- Subsection-level text with page anchors. Citations point here.
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  section TEXT,
  kind TEXT NOT NULL DEFAULT 'prose', -- prose | exercises
  page_start INTEGER,
  page_end INTEGER,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_chapter ON chunks(chapter_id, ord);

-- Knowledge components.
CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                 -- model-assigned slug, unique within the chapter
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'concept',
  description TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',   -- active | merged | deleted
  merged_into INTEGER,
  p_mastery REAL,                    -- NULL until something has estimated it
  mastery_source TEXT,
  studied_at TEXT,
  study_seconds REAL NOT NULL DEFAULT 0,
  misconception TEXT,                -- JSON {why_md, value, item_id}: the tempting wrong answer, on one of its variants
  marked_read_at TEXT,               -- when Mark read counted it as studied (learner/marking.py); NULL: read here, or not read
  UNIQUE (chapter_id, key)
);
CREATE INDEX IF NOT EXISTS nodes_book ON nodes(book_id, status);

CREATE TABLE IF NOT EXISTS node_citations (
  id INTEGER PRIMARY KEY,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  quote TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  src INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  dst INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  type TEXT NOT NULL,                -- prerequisite | part_of | contrasts_with | confused_with
  confidence REAL NOT NULL DEFAULT 0.8,
  rationale TEXT,
  origin TEXT NOT NULL DEFAULT 'model',    -- model | user
  status TEXT NOT NULL DEFAULT 'active',   -- active | deleted
  review_sample INTEGER NOT NULL DEFAULT 0,
  UNIQUE (src, dst, type)
);
CREATE INDEX IF NOT EXISTS edges_book ON edges(book_id, status);

CREATE TABLE IF NOT EXISTS edge_reviews (
  id INTEGER PRIMARY KEY,
  edge_id INTEGER NOT NULL REFERENCES edges(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL,             -- correct | wrong | wrong_direction | wrong_type
  note TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS graph_edits (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL              -- JSON
);

-- Every question the learner can ever see.
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
  role TEXT NOT NULL,                -- variant | recall | reader | apprentice | mission | diagnostic | sealed_test | sealed_check
                                     -- (prediction, micro, oral, explain: older material, kept but never served)
  kind TEXT NOT NULL,                -- numeric | choice | free | graph (answered on its figure)
  source TEXT NOT NULL DEFAULT 'generated', -- generated | textbook_exercise | far_transfer
  sealed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'verified',  -- verified | rejected | retired
  payload TEXT NOT NULL,             -- JSON: everything the model wrote
  exact REAL,                        -- verified answer at default params (numeric)
  correct_index INTEGER,             -- verified answer (choice)
  verification TEXT NOT NULL DEFAULT '{}', -- JSON: {checks: [{name, ok, detail}]}
  form TEXT,                         -- sealed-test form label, e.g. "+7d"
  audit_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_node ON items(node_id, role, status);
CREATE INDEX IF NOT EXISTS items_chapter ON items(chapter_id, role, status);
CREATE INDEX IF NOT EXISTS items_book ON items(book_id, status, sealed, role);  -- Today, Practice and stock read a book's items


CREATE TABLE IF NOT EXISTS item_reports (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  note TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- ambient (Practice, one per book per day) | offline (answers synced from a phone: one per book per local day, note = that day) | sealed_test | diagnostic
  book_id INTEGER,
  chapter_id INTEGER,
  ref_id INTEGER,                    -- sealed test id / diagnostic run id
  started_at TEXT NOT NULL,
  ended_at TEXT,
  active_seconds REAL,
  want_to_return INTEGER,
  note TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,               -- answer | sealed | diagnostic (predict: older logs)
  response TEXT,                     -- raw text the learner typed
  value REAL,
  choice_index INTEGER,
  params TEXT,                       -- JSON
  exact REAL,
  correct INTEGER,
  verdict TEXT,
  confidence INTEGER,
  latency_ms INTEGER,
  explain_text TEXT,
  explain_seconds REAL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_item ON attempts(item_id, session_id);

CREATE TABLE IF NOT EXISTS sealed_tests (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- chapter | diagnostic_check
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  delay_days INTEGER,
  item_ids TEXT NOT NULL,            -- JSON list
  available_at TEXT,
  session_id INTEGER,
  score REAL,
  n_correct INTEGER,
  seconds REAL,
  taken_at TEXT
);

CREATE TABLE IF NOT EXISTS diagnostic_runs (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  session_id INTEGER,
  status TEXT NOT NULL DEFAULT 'running', -- running | finished | abandoned (set aside when another was started)
  time_budget_seconds REAL NOT NULL,
  max_items INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  current_item_id INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT,                      -- JSON
  chapter_ids TEXT                   -- JSON list: a top-up over these chapters only; NULL = the whole book
);

CREATE TABLE IF NOT EXISTS diagnostic_responses (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES diagnostic_runs(id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  correct INTEGER NOT NULL,
  dont_know INTEGER NOT NULL DEFAULT 0,
  confidence INTEGER,
  latency_ms INTEGER,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  book_id INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}', -- JSON
  status TEXT NOT NULL DEFAULT 'queued',
  stage TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  error TEXT,
  resume_at TEXT,
  pid INTEGER,                       -- process running the job (server or CLI)
  log TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Every model call, keyed by a hash of its full input: reruns and resumes are free.
CREATE TABLE IF NOT EXISTS llm_calls (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  job_id INTEGER,
  response TEXT,                     -- JSON (structured output) or text
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  usage TEXT,                        -- raw usage JSON from the SDK, for cost analysis
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS llm_calls_job ON llm_calls(job_id);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- =====================================================================================
-- Stage 2: learner model, plan
-- =====================================================================================

-- What Margin believes about one knowledge component. See learner/model.py.
CREATE TABLE IF NOT EXISTS learner_state (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL,
  p_mastery REAL NOT NULL,
  stability REAL,                    -- FSRS stability in days; NULL until the first graded retrieval
  difficulty REAL,                   -- FSRS difficulty, 1..10
  last_review_at TEXT,
  due_at TEXT,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  spaced_ok INTEGER NOT NULL DEFAULT 0,  -- two correct answers on distinct surfaces >= 24 h apart
  mastered_at TEXT,
  transfer_n INTEGER NOT NULL DEFAULT 0,
  transfer_k REAL NOT NULL DEFAULT 0,
  transfer_verified_at TEXT,         -- correct on a sealed far-transfer item >= 7 days after study
  calib_n INTEGER NOT NULL DEFAULT 0,
  calib_conf REAL NOT NULL DEFAULT 0, -- sum of stated probabilities
  calib_hit REAL NOT NULL DEFAULT 0,  -- sum of outcomes
  first_studied_at TEXT,
  updated_at TEXT NOT NULL
);

-- Every piece of evidence the learner model has used, with the model's own predictions at
-- the time (for retention curves and for checking the model's calibration).
CREATE TABLE IF NOT EXISTS learner_events (
  id INTEGER PRIMARY KEY,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL,
  item_id INTEGER,
  attempt_id INTEGER,
  session_id INTEGER,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,              -- practice | review | recall | read | mission | apprentice | sealed | diagnostic |
                                     -- implicit | unknown (the learner marked a placed concept as not known);
                                     -- older logs also hold predict | try | micro | presleep | oral | capstone | prior
  correct REAL,                      -- 0..1
  credit REAL NOT NULL DEFAULT 1,    -- < 1 for implicit repetition
  confidence INTEGER,
  latency_ms INTEGER,
  error_type TEXT,
  -- what the model needs to replay this event exactly (learner.model.rebuild_node)
  verdict TEXT,                      -- hit | near | miss, for predictions
  kind TEXT,                         -- numeric | choice | free | graph
  n_opts INTEGER,
  diff REAL,
  rating INTEGER,                    -- the FSRS rating this answer was given
  repeat INTEGER NOT NULL DEFAULT 0, -- a surface seen before: counts for less
  transfer INTEGER NOT NULL DEFAULT 0,
  far_sealed INTEGER NOT NULL DEFAULT 0,
  p_before REAL,
  p_after REAL,
  recall_pred REAL,                  -- predicted retrievability just before the answer
  success_pred REAL,                 -- predicted probability of a correct answer
  elapsed_days REAL,                 -- since the previous review of this node
  s_before REAL,
  s_after REAL
);
CREATE INDEX IF NOT EXISTS learner_events_node ON learner_events(node_id, ts);
CREATE INDEX IF NOT EXISTS learner_events_book ON learner_events(book_id, source);

CREATE TABLE IF NOT EXISTS plans (
  book_id INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  goal_chapter_ids TEXT NOT NULL DEFAULT '[]',
  goal_node_ids TEXT NOT NULL DEFAULT '[]',
  daily_minutes INTEGER NOT NULL DEFAULT 45,
  days_per_week INTEGER NOT NULL DEFAULT 5,
  exam_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The learner's check on a model-graded free-text answer.
CREATE TABLE IF NOT EXISTS grade_checks (
  id INTEGER PRIMARY KEY,
  attempt_id INTEGER NOT NULL UNIQUE REFERENCES attempts(id) ON DELETE CASCADE,
  agree INTEGER NOT NULL,
  score REAL,                        -- the learner's own score when they disagree
  note TEXT,
  ts TEXT NOT NULL
);

-- =====================================================================================
-- Stage 3: Flawed Apprentice, transfer missions
-- =====================================================================================

CREATE TABLE IF NOT EXISTS apprentice_episodes (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, -- the verified problem it "solves"
  status TEXT NOT NULL DEFAULT 'verified', -- verified | rejected | retired
  clean INTEGER NOT NULL DEFAULT 0,  -- 1: the solution has no bug
  payload TEXT NOT NULL,             -- JSON: persona, steps, claimed value, bugs, correct solution
  verification TEXT NOT NULL DEFAULT '{}',
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS apprentice_node ON apprentice_episodes(node_id, status);

CREATE TABLE IF NOT EXISTS apprentice_turns (
  id INTEGER PRIMARY KEY,
  episode_id INTEGER NOT NULL REFERENCES apprentice_episodes(id) ON DELETE CASCADE,
  session_id INTEGER,
  turn INTEGER NOT NULL,
  flagged TEXT NOT NULL DEFAULT '[]', -- JSON list of step numbers
  no_bug INTEGER NOT NULL DEFAULT 0,
  argument TEXT,
  confidence INTEGER,
  verdict TEXT,                      -- convinced | not_convinced | wrong_step | missed | false_alarm | agreed_clean
  grade TEXT,                        -- JSON from the grader
  reply_md TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  pair_type TEXT NOT NULL,           -- same_surface | same_structure
  theme TEXT,
  status TEXT NOT NULL DEFAULT 'verified',
  payload TEXT NOT NULL,             -- JSON: cases [{item_id, tools, correct_tool}], boundary {...}
  verification TEXT NOT NULL DEFAULT '{}',
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS missions_node ON missions(node_id, status);

-- =====================================================================================
-- Stage 4: push notifications; the self-experiment proper
-- =====================================================================================

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  subscription TEXT NOT NULL,        -- JSON as the browser produced it
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS push_log (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- reminder | test (older logs: micro | presleep)
  slot TEXT NOT NULL,                -- e.g. "2026-11-23 10:30": one ping per slot
  n_items INTEGER NOT NULL DEFAULT 0,
  n_sent INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL,
  UNIQUE (kind, slot)
);

-- Offline practice (api/offline.py): every event a device synced, by the id the device gave it, with
-- what the sync answered, so that an event sent again is applied once.
CREATE TABLE IF NOT EXISTS offline_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                -- item | card | rate | score
  ts TEXT NOT NULL,                  -- when it happened on the device
  attempt_id INTEGER,                -- the attempt an answer to a concept problem made
  review_id INTEGER,                 -- the card review it made or changed
  result TEXT NOT NULL,              -- JSON: what the sync answered for it
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS experiments (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | registered | withdrawn (experiment.py)
  prereg_md TEXT NOT NULL DEFAULT '',
  prereg_sha TEXT,
  registered_at TEXT,
  seed INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  withdrawn_at TEXT                  -- when it was withdrawn: its rows stay as the record
);

CREATE TABLE IF NOT EXISTS experiment_units (
  id INTEGER PRIMARY KEY,
  experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  pair_no INTEGER NOT NULL,
  condition TEXT,                    -- margin | baseline; NULL until the experiment is registered (randomised then)
  study_seconds REAL,                -- the chapter's study time when the experiment was withdrawn (NULL while it runs)
  completed_at TEXT,                 -- and its study completion then
  UNIQUE (experiment_id, chapter_id)
);

-- The Reader (pipeline/reader.py): a chapter as the book wrote it, in sittings.
CREATE TABLE IF NOT EXISTS reader_units (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  n_words INTEGER NOT NULL DEFAULT 0,
  blocks TEXT NOT NULL,              -- JSON [{i, type, md, page, level?, role?: cut | aside, label?, figure?: {page, clip}}]: the book's text
  status TEXT NOT NULL DEFAULT 'text', -- text (the plain text) | ready (laid out, with its stops)
  read_at TEXT,
  read_seconds REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  opened_at TEXT,                    -- last opened in the Reader: the book's reading position (learner/ahead.py)
  UNIQUE (chapter_id, ord)
);

-- What the learner does between blocks. recall / predict / example: one verified item (role
-- 'reader'; example: a whole problem after a worked example of the book). ladder (no longer
-- written; kept in units read before December 2026): a faded sequence after a worked example,
-- its problems and their items in payload.
CREATE TABLE IF NOT EXISTS reader_stops (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES reader_units(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,                -- recall | predict | example | ladder
  after_block INTEGER NOT NULL,
  reveal_to INTEGER,                 -- predict: blocks after_block+1 .. reveal_to are withheld until it is answered
  item_id INTEGER REFERENCES items(id) ON DELETE CASCADE,
  node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
  payload TEXT                       -- ladder: JSON {from_block, step_names, rungs: [{title, setup_md, steps: [{work_md, item_id | null}]}]}
);
CREATE INDEX IF NOT EXISTS reader_stops_unit ON reader_stops(unit_id, ord);

-- The block of a unit after which a concept has been introduced.
CREATE TABLE IF NOT EXISTS reader_anchors (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  unit_id INTEGER NOT NULL REFERENCES reader_units(id) ON DELETE CASCADE,
  after_block INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reader_anchors_unit ON reader_anchors(unit_id);

-- =====================================================================================
-- Cards: Study Reader's questions, scheduled by their own FSRS (cards/, docs/design.md 2.8)
-- =====================================================================================
-- Times in these tables are Unix seconds (REAL), as Study Reader stored them: the scheduler
-- compares them on every query, and the importer carries them over unchanged.

CREATE TABLE IF NOT EXISTS decks (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,         -- the full path, levels joined by '::' (as in Anki); parents have rows too
  created_at REAL NOT NULL
);

-- The fields and tags shared by one or more cards (a fill-in-the-blank's blanks, a both-ways
-- self-check's two sides). A card's type is its group's kind (cards/model.py).
CREATE TABLE IF NOT EXISTS card_groups (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- cards.model.TYPES
  fields TEXT NOT NULL,              -- JSON object (cards/model.py)
  tags TEXT NOT NULL DEFAULT '',     -- ' tag1 tag2 ' (model.join_tags), so a tag is found with LIKE '% tag %'
  sort_text TEXT NOT NULL DEFAULT '',   -- plain text of the first field
  search_text TEXT NOT NULL DEFAULT '', -- plain text of every field, for search
  source_ref TEXT,                   -- what an importer made it from, e.g. 'study-reader:group:12'
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS card_groups_source ON card_groups(source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES card_groups(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL DEFAULT 0,    -- which of the group's cards (model.card_ords)
  deck_id INTEGER NOT NULL REFERENCES decks(id),
  book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,  -- the book it is about, if any
  node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,  -- a concept it is linked to (listed on the map, never scheduled by it)
  data TEXT NOT NULL,                -- JSON: what practice shows, made from the group (model.card_data)
  variant TEXT NOT NULL DEFAULT '',  -- JSON: a verified new version for its next showing, {"skip": true}, or ''
  page INTEGER,                      -- 0-based page of the book it draws on, if known
  stage INTEGER NOT NULL DEFAULT 0,  -- 0 new | fsrs.State: 1 learning, 2 learned (State.Review), 3 relearning
  fsrs TEXT NOT NULL DEFAULT '',     -- JSON fsrs.Card ('' while new)
  due REAL NOT NULL,                 -- next due (new cards: when added)
  reps INTEGER NOT NULL DEFAULT 0,   -- reviews since it was last new
  lapses INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  flag INTEGER NOT NULL DEFAULT 0,   -- 0 none, 1-7 as Anki's flags (red, orange, green, blue, pink, turquoise, purple)
  stability REAL,                    -- mirrored from the fsrs JSON, for browsing and searching
  difficulty REAL,
  last_review REAL,
  source_ref TEXT,                   -- what an importer made it from, e.g. 'study-reader:question:123'
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS cards_source ON cards(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS cards_due ON cards(book_id, suspended, stage, due);
CREATE INDEX IF NOT EXISTS cards_deck ON cards(deck_id, suspended, stage, due);
CREATE INDEX IF NOT EXISTS cards_group ON cards(group_id);
CREATE INDEX IF NOT EXISTS cards_node ON cards(node_id);

-- Every review of a card, the log its schedule is replayed from (schedule.rebuild_card).
CREATE TABLE IF NOT EXISTS card_reviews (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL,           -- 1 missed | 2 shaky | 3 got it | 4 easy (FSRS Again..Easy)
  confidence INTEGER,                -- the tap before checking: 1 | 2 | 3 (calibration.levels); NULL when self-rated
  source TEXT NOT NULL,              -- practice | import (another app's history) | offline
  response TEXT NOT NULL DEFAULT '', -- JSON: what was answered ('' for a self-rated card)
  verdict TEXT,                      -- correct | partial | incorrect; NULL when self-rated or not graded
  grade TEXT,                        -- JSON: a short answer's marks from the grader
  reviewed_at REAL NOT NULL,
  duration INTEGER NOT NULL DEFAULT 0, -- ms on the card (0 if unknown)
  was_new INTEGER NOT NULL DEFAULT 0,  -- the card was new (never reviewed, or forgotten) before this review
  source_ref TEXT                    -- what an importer made it from, e.g. 'study-reader:attempt:456'
);
CREATE UNIQUE INDEX IF NOT EXISTS card_reviews_source ON card_reviews(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS card_reviews_card ON card_reviews(card_id, reviewed_at);
CREATE INDEX IF NOT EXISTS card_reviews_time ON card_reviews(reviewed_at);

-- Rewards (rewards.py): one row of state (XP, freezes, unlocked achievements, and how far the
-- attempt logs have been counted), and every reward earned, in order.
CREATE TABLE IF NOT EXISTS rewards_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL,               -- JSON (rewards.load)
  updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS reward_events (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- xp | level | freeze | freeze_spent | goal | achievement | welcome | combo | baseline
  at REAL NOT NULL,                  -- when it was earned (the attempt's time)
  xp INTEGER NOT NULL DEFAULT 0,
  ref TEXT,                          -- what earned it: 'card_review:12' | 'attempt:34' | 'finished' | 'baseline'
  payload TEXT NOT NULL DEFAULT '{}' -- JSON: what the page shows
);
CREATE INDEX IF NOT EXISTS reward_events_at ON reward_events(at);

-- The question browser (Phase 8, api/questions.py): drafts Claude writes, rewrites it made, error
-- reports, rescheduling by hand, and migrations from Anki. Times are Unix seconds, as above.

-- A draft from Make a deck / Improve with Claude (cards/maker.py): new cards for a deck (mode
-- 'new') or new versions of the learner's own (mode 'improve'), looked over before anything changes.
CREATE TABLE IF NOT EXISTS deck_drafts (
  id INTEGER PRIMARY KEY,
  mode TEXT NOT NULL,                -- new | improve
  title TEXT NOT NULL DEFAULT '',    -- what the list of drafts shows
  request TEXT NOT NULL DEFAULT '{}', -- JSON: what was asked for (maker.start_new / start_improve)
  deck TEXT NOT NULL DEFAULT '',     -- full name of the deck new cards go into
  status TEXT NOT NULL DEFAULT 'pending', -- pending (being written) | ready | error
  note TEXT NOT NULL DEFAULT '',     -- what Claude said to the learner
  error TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '{}',  -- JSON {done: [batches answered], failed: {batch: error}, tries: {batch: n}, asks: [follow-ups]}: how far the job got
  job_id INTEGER,                    -- the job writing it (jobs.kind 'cards_draft')
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS draft_items (
  id INTEGER PRIMARY KEY,
  draft_id INTEGER NOT NULL REFERENCES deck_drafts(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,           -- shown as #n, and how Claude refers to it; never reused in a draft
  batch INTEGER NOT NULL DEFAULT 0,  -- the request to Claude it belongs to
  card_id INTEGER REFERENCES cards(id) ON DELETE CASCADE,  -- the card it rewrites; NULL: a new card
  status TEXT NOT NULL,              -- pending | proposed | kept (no change) | error | removed (dropped)
  proposal TEXT NOT NULL DEFAULT '', -- JSON [{kind, fields, tags}]: the card, or a split's parts
  reason TEXT NOT NULL DEFAULT '',   -- Claude's note on it, or what went wrong
  checks TEXT NOT NULL DEFAULT '',   -- JSON [{ok, checks: [{name, ok, detail}]} or null] per part: the Verifier on calculation and choice cards
  checked INTEGER NOT NULL DEFAULT 1, -- kept by the learner (unticked items are not saved)
  edited INTEGER NOT NULL DEFAULT 0  -- the learner changed the proposal (no longer what was checked)
);
CREATE INDEX IF NOT EXISTS draft_items_draft ON draft_items(draft_id, number);
CREATE INDEX IF NOT EXISTS draft_items_card ON draft_items(card_id);

-- Cards Improve with Claude rewrote: what each was, so the rewrite can be undone.
CREATE TABLE IF NOT EXISTS card_rewrites (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  original TEXT NOT NULL,            -- JSON {group_id, kind, fields, ord, data, added}: added, the cards a split made
  created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS card_rewrites_card ON card_rewrites(card_id);

-- "Report error" on a card in Practice, kept until it is marked fixed in Questions.
CREATE TABLE IF NOT EXISTS card_reports (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,              -- wrong_answer | unclear | typo | other
  note TEXT NOT NULL DEFAULT '',
  suspended INTEGER NOT NULL DEFAULT 0, -- the report suspended the card (marking it fixed brings it back)
  created_at REAL NOT NULL,
  resolved_at REAL                   -- NULL while open
);
CREATE INDEX IF NOT EXISTS card_reports_card ON card_reports(card_id, resolved_at);

-- Rescheduling by hand (Forget, Set due date), logged so that replaying a card's reviews
-- (schedule.replay, rebuild_card) keeps it.
CREATE TABLE IF NOT EXISTS card_reschedules (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                -- forget (new again) | due (a date set)
  due REAL,                          -- kind due: the date it was given
  at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS card_reschedules_card ON card_reschedules(card_id, at);

-- Formula cards (pipeline/formulas.py): for each concept read, whether its key formula has a
-- card. A row with status card or none is final (a card deleted by the learner is not written
-- again); rejected is tried again up to formulas.MAX_TRIES.
CREATE TABLE IF NOT EXISTS concept_formulas (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  status TEXT NOT NULL,              -- card | none (no key formula) | rejected (the Verifier turned it down)
  group_id INTEGER REFERENCES card_groups(id) ON DELETE SET NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  verification TEXT NOT NULL DEFAULT '{}', -- JSON: the last try's checks
  updated_at TEXT NOT NULL
);

-- Migrations from Anki (cards/anki.py): a file uploaded in pieces, what it holds, the decks and
-- options chosen, and the report of what came and what was skipped.
CREATE TABLE IF NOT EXISTS card_imports (
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL,            -- as uploaded: collection.anki2, *.colpkg or *.apkg
  size INTEGER NOT NULL,             -- bytes, as announced
  received INTEGER NOT NULL DEFAULT 0, -- bytes received so far
  status TEXT NOT NULL,              -- uploading | ready (read: summary known) | importing | done | error
  summary TEXT NOT NULL DEFAULT '{}', -- JSON: its decks, notes, cards, reviews, media, FSRS
  options TEXT NOT NULL DEFAULT '{}', -- JSON: the decks picked and the options
  report TEXT NOT NULL DEFAULT '{}',  -- JSON (anki.Report)
  error TEXT NOT NULL DEFAULT '',
  job_id INTEGER,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

-- =====================================================================================
-- Chats, the passages they quote, and notes (docs/margin-plan.md 5.1). Study Reader's are
-- imported as transcripts (imports/study_reader.py); chat.py makes them live. Columns added since
-- (db.py): messages.context (JSON: what went with a user message beside its text, and what was
-- sent with it, chat.py); and, unused since chats moved to the Messages API (4 December 2026),
-- chats.session_id, messages.session_id and session_uuid (the Claude Code sessions chats ran in).
-- =====================================================================================
-- An anchor (anchors.py) ties a passage or note to the book's text, never to a rectangle of a page:
-- while it can be placed, the Reader unit and the blocks (their `i`) where the quote starts and
-- ends, with character offsets into those blocks' Markdown; always the quote itself, some text
-- before and after it, and the page (1-based) for display. unit_id NULL: unplaced (the book has no
-- Reader units yet, or the quote is no longer found); anchors.replace_unplaced tries again.
-- Times here are ISO 8601 in UTC, as in Margin's other own tables.

CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY,
  book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,   -- NULL: about a card or problem with no book, or a book not in the library (source_book)
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
  card_id INTEGER REFERENCES cards(id) ON DELETE SET NULL,  -- started beside this card in Practice
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,  -- started beside this problem in Practice
  title TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',    -- '' = the default
  throwaway INTEGER NOT NULL DEFAULT 0, -- 1: not kept
  source_book TEXT,                  -- the book in the app it came from, e.g. 'study-reader:book:3' (book_imports.source_ref)
  source_ref TEXT,                   -- what an importer made it from, e.g. 'study-reader:chat:12'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS chats_source ON chats(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS chats_book ON chats(book_id, throwaway);
CREATE INDEX IF NOT EXISTS chats_card ON chats(card_id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                -- user | assistant | error
  text TEXT NOT NULL,
  stopped INTEGER NOT NULL DEFAULT 0, -- a reply stopped partway: text is what arrived
  source_ref TEXT,                   -- e.g. 'study-reader:message:40'
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_source ON messages(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, id);

-- What a message quoted from a book: a passage of its text, an image of part of a page (imported
-- screenshots), or one of the Reader's figures (its unit and block; the picture is cut from the page).
CREATE TABLE IF NOT EXISTS passages (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                -- text | image | figure
  image TEXT,                        -- kind image: the file's name in $MARGIN_HOME/media
  unit_id INTEGER REFERENCES reader_units(id) ON DELETE SET NULL,
  start_block INTEGER,
  start_offset INTEGER,
  end_block INTEGER,
  end_offset INTEGER,                -- just past the quote's last character
  quote TEXT NOT NULL DEFAULT '',
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  page INTEGER,
  source_ref TEXT,                   -- e.g. 'study-reader:snippet:7'
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS passages_source ON passages(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS passages_message ON passages(message_id);
CREATE INDEX IF NOT EXISTS passages_book ON passages(book_id, unit_id);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,   -- NULL only for a note on a book not in the library (source_book)
  body TEXT NOT NULL DEFAULT '',     -- the note, Markdown with $math$
  unit_id INTEGER REFERENCES reader_units(id) ON DELETE SET NULL,
  start_block INTEGER,
  start_offset INTEGER,
  end_block INTEGER,
  end_offset INTEGER,
  quote TEXT NOT NULL DEFAULT '',    -- the passage annotated
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  page INTEGER,
  source_book TEXT,
  source_ref TEXT,                   -- e.g. 'study-reader:note:2'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS notes_source ON notes(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_book ON notes(book_id, unit_id);

-- Unused since chats moved to the Messages API (4 December 2026), kept so the live database is
-- never rewritten: the Claude Code sessions chats were forked from, one per (book, chapter),
-- primed with the chapter's text. A chat's base is now a cached prompt prefix (chat.base_text).
CREATE TABLE IF NOT EXISTS chat_bases (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,  -- NULL: the book's base (no chapter)
  key TEXT NOT NULL UNIQUE,          -- hash of what it was primed with
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,               -- the model that primed it
  chars INTEGER NOT NULL DEFAULT 0,  -- the size of what it holds
  created_at TEXT NOT NULL
);
-- A chat's base: the chapter (or the book) as it could be shared when the base was written, sent
-- byte for byte with every turn of each chat that has it (chats.base_id), so its cached prefix
-- holds. Stored once by its hash; new chats on a chapter share its latest (chat.py).
CREATE TABLE IF NOT EXISTS chat_base_texts (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,          -- hash of the book, the chapter and the text
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,  -- NULL: the book's base (no chapter)
  text TEXT NOT NULL,                -- what is sent
  units TEXT NOT NULL DEFAULT '[]',  -- JSON: the sections (Reader units) whose text it holds
  created_at TEXT NOT NULL,
  latest_at TEXT NOT NULL,           -- when it last became the chapter's latest base
  used_at TEXT NOT NULL              -- when a turn last sent it: its cache lasts an hour from then
);
CREATE INDEX IF NOT EXISTS chat_base_texts_slot ON chat_base_texts(book_id, chapter_id, latest_at);
CREATE INDEX IF NOT EXISTS chat_bases_chapter ON chat_bases(book_id, chapter_id);

-- Books another app knew, and what became of each in Margin's library (the import from Study
-- Reader). It keeps what Margin has no column for yet: a web page's address (so a page whose
-- snapshot is missing can be fetched again, Phase 9), the page last open, when it was finished.
CREATE TABLE IF NOT EXISTS book_imports (
  id INTEGER PRIMARY KEY,
  source_ref TEXT NOT NULL UNIQUE,   -- e.g. 'study-reader:book:12'
  book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,  -- NULL: not in the library (its file was missing)
  title TEXT NOT NULL,
  sha256 TEXT,                       -- of the file, as the other app recorded it
  source_url TEXT,                   -- a web page's address
  last_page INTEGER,                 -- 1-based page last open
  finished_at TEXT,                  -- when it was marked finished; NULL while still being read
  matched TEXT NOT NULL,             -- hash | content | added | chosen (named on the command line) | missing
  note TEXT,                         -- e.g. why it is not in the library, or that its chapters wait for a model
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS book_imports_book ON book_imports(book_id);

-- Read-aloud (audio/, docs/margin-plan.md 5.6). What a Reader unit says aloud, written when it is
-- first wanted (reading aloud, a little ahead, or a book sent to render) and kept under the hash of
-- the unit's blocks and the rules' version, so a unit whose text changed is narrated again.
-- sentences: JSON [{block, start, end, text, pause, words: [[a, b, s, e]]}]: the block's `i`, the
-- sentence's place in that block's Markdown, what is said, the pause after it (seconds), and for
-- each source word the stretch of `text` that says it (a, b) and where it is in the Markdown (s, e).
-- A block put into words by the narrator (a model: tables, dense formulas) has no words.
CREATE TABLE IF NOT EXISTS narrations (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES reader_units(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  sentences TEXT NOT NULL,
  model_blocks INTEGER NOT NULL DEFAULT 0, -- blocks the narrator put into words
  created_at TEXT NOT NULL,
  UNIQUE (unit_id, key)
);

-- A unit's audio rendered on Colab (audio/colab.py), in $MARGIN_HOME/audio/<book_id>/: <key>.opus,
-- <key>-s.opus (the same with its silences shortened, for Skip silence) and <key>.json (when each
-- sentence and word is said in each). key: of the narration, the voice and the speed rendered at.
CREATE TABLE IF NOT EXISTS audio_parts (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES reader_units(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  key TEXT NOT NULL UNIQUE,
  narration_key TEXT NOT NULL,
  voice TEXT NOT NULL,
  speed REAL NOT NULL,               -- what Kokoro spoke at (at most 1.3); playback speeds it up
  seconds REAL NOT NULL,
  seconds_skip REAL NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audio_parts_unit ON audio_parts(unit_id);
