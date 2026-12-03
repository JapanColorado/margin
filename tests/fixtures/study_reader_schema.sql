-- Study Reader's schema, copied verbatim from its src/study_reader/db.py (SCHEMA, then INDEXES)
-- at commit 35ffaa8 (2026-11-20), for tests/test_import_study_reader.py. Not used by Margin itself.
CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY,
    hash TEXT UNIQUE NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    page_count INTEGER NOT NULL DEFAULT 0,
    last_page INTEGER NOT NULL DEFAULT 0,
    zoom REAL NOT NULL DEFAULT 0,   -- 0 = fit width
    crop_margins INTEGER NOT NULL DEFAULT 0,
    show_toc INTEGER NOT NULL DEFAULT 1,
    right_panel TEXT NOT NULL DEFAULT 'chat', -- 'chat' | 'calc' | 'notes' | '' (collapsed)
    show_chat_list INTEGER NOT NULL DEFAULT 1,
    base_session_id TEXT,
    context_mode TEXT,              -- NULL (not prepared) | 'full' | 'partial'
    source_url TEXT,                -- web snapshots: the page they were saved from
    finished_at REAL,               -- NULL while still being read
    toc TEXT,                       -- JSON [[level, title, 0-based page], …] once known (practice.learn_toc)
    opened_at REAL NOT NULL,
    -- the deck its new quiz questions go into (made when its first question is: book_deck)
    deck_id INTEGER REFERENCES decks(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY,
    book_id INTEGER REFERENCES books(id) ON DELETE CASCADE, -- NULL: the Practice page's, about a question with no book
    question_id INTEGER REFERENCES questions(id) ON DELETE SET NULL, -- started beside this question on the Practice page
    title TEXT NOT NULL,
    session_id TEXT,
    model TEXT NOT NULL DEFAULT '', -- '' = the Claude Code default
    throwaway INTEGER NOT NULL DEFAULT 0, -- 1: not kept (deleted when left, and at startup)
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,             -- 'user' | 'assistant' | 'error'
    text TEXT NOT NULL,
    session_id TEXT,                -- assistant replies: the Claude session holding the reply,
    session_uuid TEXT,              -- and its last entry, to branch from (regenerate / edit)
    page_from INTEGER,              -- quiz requests on part of the book: its first and last
    page_to INTEGER,                -- 0-based pages
    stopped INTEGER NOT NULL DEFAULT 0, -- assistant replies the user stopped partway (text is what arrived)
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS snippets (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,             -- 'text' | 'image'
    page INTEGER NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    image_path TEXT NOT NULL DEFAULT '',
    rects TEXT NOT NULL DEFAULT '[]' -- JSON [[x0,y0,x1,y1],...] in page points; see passage_pages
);
CREATE TABLE IF NOT EXISTS calculations (
    id INTEGER PRIMARY KEY,
    book_id INTEGER REFERENCES books(id) ON DELETE CASCADE, -- NULL: the Practice page's, for questions with no book
    expr TEXT NOT NULL,             -- plain expression, as the calculator evaluates it
    latex TEXT NOT NULL DEFAULT '', -- as typed in the math field ('' for rows from before it)
    result TEXT NOT NULL,           -- as displayed
    value TEXT NOT NULL,            -- int, float or "num/den" fraction, to restore `ans` and variables
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS narrations (  -- read-aloud narration of a page, as Claude wrote it (narration.py)
    hash TEXT NOT NULL,             -- the book file's
    page INTEGER NOT NULL,
    key TEXT NOT NULL,              -- digest of what was sent: another means the reply is out of date
    text TEXT NOT NULL,
    PRIMARY KEY (hash, page)
);
CREATE TABLE IF NOT EXISTS quiz_answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- never reused: a grading in flight finds its answer by id
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    quiz INTEGER NOT NULL,          -- which quiz fence of the reply (0-based)
    question INTEGER NOT NULL,      -- 0-based
    response TEXT NOT NULL,         -- JSON: {"choice": i} | {"value": bool} | {"latex": s} | {"text": s}
    status TEXT NOT NULL,           -- 'pending' (Claude is grading) | 'done' | 'error'
    verdict TEXT,                   -- 'correct' | 'partial' | 'incorrect' (NULL if ungraded)
    feedback TEXT NOT NULL DEFAULT '', -- Claude's, for short answers; the error for 'error'
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    text TEXT NOT NULL,             -- the passage annotated
    rects TEXT NOT NULL DEFAULT '[]', -- JSON [[x0,y0,x1,y1],...] in page points, like snippets
    body TEXT NOT NULL DEFAULT '',  -- the note itself, Markdown with $math$
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS decks (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,      -- full path, levels joined by '::' (as in Anki); parents have rows too
    created_at REAL NOT NULL
);
-- The fields and tags of one or more questions (a fill-in-the-blank's blanks, a both-ways
-- self-check's sides): never shown as such, a question's type is its row's kind.
CREATE TABLE IF NOT EXISTS question_groups (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,             -- the question type, question_model.TYPES
    fields TEXT NOT NULL,           -- JSON object (question_model.py); for question types the question as quiz.py parses it
    tags TEXT NOT NULL DEFAULT '',  -- ' tag1 tag2 ' (question_model.join_tags)
    sort_text TEXT NOT NULL DEFAULT '',   -- plain text of the first field: the browser's Question column
    search_text TEXT NOT NULL DEFAULT '', -- plain text of every field, for search
    anki_id INTEGER,                -- the Anki note it was migrated from
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES question_groups(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL DEFAULT 0, -- which of the group's questions (question_model.question_ords)
    deck_id INTEGER NOT NULL REFERENCES decks(id),
    book_id INTEGER REFERENCES books(id) ON DELETE SET NULL, -- the book it came from, if any
    -- Questions from a chat's quiz: the reply whose quiz holds it; NULL once that reply is
    -- deleted (only questions already attempted outlive it, see delete_messages_from).
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    quiz INTEGER,                   -- which quiz fence of the reply (0-based)
    position INTEGER,               -- its place in the quiz (0-based)
    title TEXT NOT NULL DEFAULT '', -- the quiz's title
    data TEXT NOT NULL,             -- JSON: what practice shows, made from the group (question_model.question_data)
    -- JSON: the version of a calculation problem with new numbers Claude wrote for its next attempt
    -- (variants.py), {"skip": true} if it has nothing to vary, or '' for none (yet).
    variant TEXT NOT NULL DEFAULT '',
    page INTEGER,                   -- 0-based page of the book it draws on, if known
    stage INTEGER NOT NULL DEFAULT 0, -- 0 new | fsrs.State: 1 learning, 2 learned (State.Review), 3 relearning
    fsrs TEXT NOT NULL DEFAULT '',  -- JSON fsrs.Card ('' while new)
    due REAL NOT NULL,              -- next due (new questions: when added)
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    suspended INTEGER NOT NULL DEFAULT 0,
    flag INTEGER NOT NULL DEFAULT 0, -- 0 none, 1-7 as Anki's flags (red, orange, green, blue, pink, turquoise, purple)
    stability REAL,                 -- from the fsrs.Card, for browsing and searching
    difficulty REAL,
    last_attempt REAL,
    anki_id INTEGER,                -- the Anki card it was migrated from
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL DEFAULT 0,
    UNIQUE (message_id, quiz, position)
);
CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY,
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL,        -- 1 missed | 2 shaky | 3 got it | 4 easy
    source TEXT NOT NULL,           -- 'chat' (the first answer, in the quiz) | 'practice' | 'anki' (migrated)
    response TEXT NOT NULL DEFAULT '', -- JSON, as in quiz_answers ('' if not answered, e.g. a self-check)
    verdict TEXT,                   -- 'correct' | 'partial' | 'incorrect' (NULL if self-rated)
    attempted_at REAL NOT NULL,
    duration INTEGER NOT NULL DEFAULT 0, -- ms spent on the question (0 if unknown)
    was_new INTEGER NOT NULL DEFAULT 0 -- the question was new (never attempted, or forgotten) before this attempt
);
-- Make with Claude (deck_maker.py): the one draft being worked on (a deck Claude is making, or
-- existing questions it is improving), the requests it was sent in, and the questions it proposed.
CREATE TABLE IF NOT EXISTS deck_drafts (
    id INTEGER PRIMARY KEY,
    mode TEXT NOT NULL,             -- 'new' (a deck from a description) | 'improve' (existing questions)
    request TEXT NOT NULL DEFAULT '{}', -- JSON {description, notes, files}: what the learner asked for
    deck TEXT NOT NULL DEFAULT '',  -- full name of the deck the new questions go into
    model TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS draft_batches (
    id INTEGER PRIMARY KEY,
    draft_id INTEGER NOT NULL REFERENCES deck_drafts(id) ON DELETE CASCADE,
    session_id TEXT,                -- Claude's session, resumed by follow-ups
    status TEXT NOT NULL,           -- 'pending' (Claude is working) | 'done' | 'error'
    error TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT ''   -- what Claude said to the learner in its last reply
);
CREATE TABLE IF NOT EXISTS draft_items (
    id INTEGER PRIMARY KEY,
    draft_id INTEGER NOT NULL REFERENCES deck_drafts(id) ON DELETE CASCADE,
    batch_id INTEGER REFERENCES draft_batches(id) ON DELETE SET NULL,
    number INTEGER NOT NULL,        -- shown as #n and how Claude refers to it; never reused in a draft
    question_id INTEGER REFERENCES questions(id) ON DELETE CASCADE, -- the existing question it rewrites; NULL: a new one
    status TEXT NOT NULL,           -- 'pending' | 'proposed' | 'kept' (no change) | 'error' | 'removed'
    proposal TEXT NOT NULL DEFAULT '', -- JSON [{kind, fields, tags}]: the question, or a split's several
    reason TEXT NOT NULL DEFAULT '',   -- Claude's note on it, or the error
    checked INTEGER NOT NULL DEFAULT 1 -- the learner wants it (unticked ones aren't added or applied)
);
-- Questions Make with Claude rewrote: what they were, so the rewrite can be undone.
CREATE TABLE IF NOT EXISTS question_rewrites (
    id INTEGER PRIMARY KEY,
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    original TEXT NOT NULL,         -- JSON {group_id, kind, fields, ord, data, added}: added, the questions a split made
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Phone sync (phone_sync.py): events applied from the phone app, by their ids, and the batch
-- files they came in (the snapshot acknowledges those, so the phone can delete them).
CREATE TABLE IF NOT EXISTS phone_events (id TEXT PRIMARY KEY, device TEXT NOT NULL, applied_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS phone_batches (
    device TEXT NOT NULL, batch TEXT NOT NULL, applied_at REAL NOT NULL, PRIMARY KEY (device, batch)
);

CREATE INDEX IF NOT EXISTS questions_due ON questions (book_id, suspended, stage, due);
CREATE INDEX IF NOT EXISTS questions_deck ON questions (deck_id, suspended, stage, due);
CREATE INDEX IF NOT EXISTS questions_group ON questions (group_id);
CREATE INDEX IF NOT EXISTS attempts_question ON attempts (question_id);
CREATE INDEX IF NOT EXISTS attempts_time ON attempts (attempted_at);
CREATE UNIQUE INDEX IF NOT EXISTS question_groups_anki ON question_groups (anki_id) WHERE anki_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS questions_anki ON questions (anki_id) WHERE anki_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS draft_items_draft ON draft_items (draft_id, number);
CREATE INDEX IF NOT EXISTS question_rewrites_question ON question_rewrites (question_id);
CREATE INDEX IF NOT EXISTS chats_book ON chats (book_id, throwaway);
CREATE INDEX IF NOT EXISTS chats_question ON chats (question_id);
CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id);
CREATE INDEX IF NOT EXISTS snippets_message ON snippets (message_id);
CREATE INDEX IF NOT EXISTS quiz_answers_message ON quiz_answers (message_id, quiz, question);
CREATE INDEX IF NOT EXISTS notes_book ON notes (book_id);
CREATE INDEX IF NOT EXISTS calculations_book ON calculations (book_id);
CREATE INDEX IF NOT EXISTS draft_items_question ON draft_items (question_id);
