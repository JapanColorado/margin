-- Crucible SQLite schema. Idempotent: every statement is CREATE ... IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  format TEXT NOT NULL,              -- pdf | epub
  source_path TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  n_pages INTEGER NOT NULL,          -- PDF pages, or EPUB spine documents
  created_at TEXT NOT NULL
);

-- One row per PDF page (page_no is 1-based) or EPUB spine document.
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
  condition TEXT,                    -- crucible | baseline | NULL
  stage0_status TEXT NOT NULL DEFAULT 'none',
  graph_status TEXT NOT NULL DEFAULT 'none',
  study_seconds REAL NOT NULL DEFAULT 0,
  timer_started_at TEXT,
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
  role TEXT NOT NULL,                -- prediction | variant | diagnostic | sealed_test | sealed_check
  kind TEXT NOT NULL,                -- numeric | choice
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

CREATE TABLE IF NOT EXISTS item_audits (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL,             -- correct | wrong | unclear
  category TEXT,
  note TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_reports (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  note TEXT,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- study | sealed_test | diagnostic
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
  phase TEXT NOT NULL,               -- predict | answer | sealed | diagnostic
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
  status TEXT NOT NULL DEFAULT 'running',
  time_budget_seconds REAL NOT NULL,
  max_items INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  current_item_id INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT                       -- JSON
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
