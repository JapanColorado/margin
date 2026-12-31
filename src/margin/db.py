"""SQLite access, safe to call from the API event loop, job tasks and worker threads alike; WAL mode
keeps readers unblocked.

The one-statement helpers (all, one, val, run and what is built on them) reuse one connection per
thread and process: opening a connection costs about 2 ms (SQLite reads the schema afresh), against
about 0.01 ms for the query itself, and a page such as Today makes several hundred of them. Each
statement still commits on its own (autocommit) and its cursor is closed at once, so no statement
holds a read snapshot or a lock after it returns. A transaction (tx, or connect() by hand) always
gets a connection of its own."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import weakref
from contextlib import closing, contextmanager
from importlib import resources
from pathlib import Path
from typing import Any, Iterable, Iterator


class DB:
    def __init__(self, path: Path | str):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        self._open: list[tuple[threading.Thread, sqlite3.Connection]] = []  # the reused connections, by thread
        self._open_lock = threading.Lock()
        weakref.finalize(self, _close_all, self._open, self._open_lock)
        with closing(self.connect()) as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript(resources.files("margin").joinpath("schema.sql").read_text())
            self._migrate(con)

    # Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS will not add them
    # to an existing database, so they are listed here too.
    _ADDED_COLUMNS = [
        ("llm_calls", "usage", "TEXT"),
        ("jobs", "pid", "INTEGER"),
        # Stage 2+
        ("items", "difficulty", "REAL"),  # IRT-style difficulty on a logit scale; NULL = 0 (typical)
        ("attempts", "score", "REAL"),  # 0..1 for model-graded free text
        ("attempts", "grade", "TEXT"),  # JSON: the grader's per-point marks and feedback
        ("attempts", "context", "TEXT"),  # practice | review | prove (micro | presleep in older databases)
        ("attempts", "pending", "INTEGER NOT NULL DEFAULT 0"),  # free text waiting for a grade
        ("sealed_tests", "experiment_id", "INTEGER"),  # unused since December 2026 (the self-experiment's, removed)
        ("diagnostic_runs", "chapter_ids", "TEXT"),  # JSON: a top-up's chapters; NULL = the whole book
        ("nodes", "misconception", "TEXT"),  # JSON {why_md, value, item_id}: the concept's tempting wrong answer
        ("attempts", "client_id", "TEXT"),  # an answer given offline: the id the device gave it (api/offline.py)
        ("books", "mode", "TEXT NOT NULL DEFAULT 'study'"),  # study | read (Read only: no authoring, no stops)
        ("reader_units", "opened_at", "TEXT"),  # last opened in the Reader: the reading position (learner/ahead.py)
        # Live chats (chat.py)
        ("chats", "session_id", "TEXT"),  # unused since chats left Claude Code: the chat's session
        ("messages", "session_id", "TEXT"),  # unused since then: a reply's session
        ("messages", "session_uuid", "TEXT"),  # unused since then: a reply's last transcript entry
        ("messages", "context", "TEXT"),  # a user message: JSON, what went with it beside its text (chat.py)
        ("chats", "base_id", "INTEGER REFERENCES chat_base_texts(id) ON DELETE SET NULL"),  # the base its turns send (chat.py)
        ("books", "source_url", "TEXT"),  # a web book's address (ingest/webbook.py)
        ("books", "renamed", "INTEGER NOT NULL DEFAULT 0"),  # 1: the owner gave it its title (PUT /api/books/{id}/title)
        ("nodes", "marked_read_at", "TEXT"),  # when Mark read counted it as studied (learner/marking.py); NULL: read here, or not read
        ("sealed_tests", "chapter_ids", "TEXT"),  # JSON: the chapters an unseen test of kind span covers (learner/unseen.py)
        ("card_groups", "note_type_id", "INTEGER REFERENCES note_types(id)"),  # kind 'custom': its note type (cards/notetypes.py)
        ("nodes", "practice_declined", "TEXT"),  # why no practice is written for it (pipeline/build.py::build_concept); NULL: practised
        ("card_reschedules", "state", "TEXT"),  # kind 'start': the schedule an imported card came with (cards/schedule.py)
    ]

    def _migrate(self, con: sqlite3.Connection) -> None:
        for table, column, decl in self._ADDED_COLUMNS:
            have = {r["name"] for r in con.execute(f"PRAGMA table_info({table})")}
            if column not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
                if (table, column) == ("nodes", "marked_read_at"):
                    # Marked read before this was recorded: studied with no reading time and no
                    # answer while reading or practising (the Reader counts time to its concepts).
                    con.execute(
                        """UPDATE nodes SET marked_read_at = studied_at WHERE studied_at IS NOT NULL AND study_seconds = 0
                           AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = nodes.id AND e.source NOT IN ('diagnostic', 'prior', 'sealed'))"""
                    )
        # New material is read in the book's own text (the Reader). The model-written
        # explanation and worked example that scenarios used to carry are no longer served,
        # and are dropped from databases built before that.
        # (items: what was stored; llm_calls: the cached replies they were stored from).
        for table, column in (("items", "payload"), ("llm_calls", "response")):
            con.execute(
                f"""UPDATE {table} SET {column} = json_remove({column}, '$.explanation_md', '$.worked_example_md')
                    WHERE ({column} LIKE '%"explanation_md"%' OR {column} LIKE '%"worked_example_md"%') AND json_valid({column})"""
            )
        # Book modes came after the import from Study Reader: the books it added to the library (not
        # the ones it matched to a book already here, such as Perloff) are read, not studied. Done
        # once, so a book the owner later switches to Study stays Study.
        if con.execute("SELECT 1 FROM kv WHERE key = 'migrated:book_modes'").fetchone() is None:
            con.execute("BEGIN IMMEDIATE")
            try:
                con.execute("UPDATE books SET mode = 'read' WHERE id IN (SELECT book_id FROM book_imports WHERE matched = 'added' AND book_id IS NOT NULL)")
                con.execute("INSERT OR IGNORE INTO kv (key, value) VALUES ('migrated:book_modes', '1')")
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        self._price_chat_turns(con)
        self._drop_unread_ladders(con)
        self._record_card_starts(con)

    def _record_card_starts(self, con: sqlite3.Connection) -> None:
        """Imported schedules a replay can't give were not logged before 31 December 2026, so a
        changed rating lost them: record those still untouched (schedule.backfill_starts). Done
        once, in one transaction; the importers have recorded them since."""
        done = "SELECT 1 FROM kv WHERE key = 'migrated:card_starts'"
        if con.execute(done).fetchone() is not None:
            return
        con.execute("BEGIN IMMEDIATE")
        try:
            if con.execute(done).fetchone() is None:  # not done by another process meanwhile
                if con.execute("SELECT 1 FROM cards LIMIT 1").fetchone() is not None:
                    from .cards.schedule import backfill_starts

                    backfill_starts(self, con)
                con.execute("INSERT INTO kv (key, value) VALUES ('migrated:card_starts', '1')")
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise

    @staticmethod
    def _drop_unread_ladders(con: sqlite3.Connection) -> None:
        """Faded sequences after worked examples (`ladder` stops) gave way to one whole problem
        (`example` stops, December 2026). A unit holding one that has been neither opened nor
        read, and whose text no chat base holds (a new layout could hold back blocks the base
        already sent), goes back to plain text with its stops, to be laid out again by the next
        prepare job. Units already opened or read keep theirs."""
        con.execute("BEGIN IMMEDIATE")
        try:
            ids = [
                r[0]
                for r in con.execute(
                    """SELECT u.id FROM reader_units u WHERE u.read_at IS NULL AND u.opened_at IS NULL AND u.status = 'ready'
                       AND EXISTS (SELECT 1 FROM reader_stops s WHERE s.unit_id = u.id AND s.kind = 'ladder')
                       AND NOT EXISTS (SELECT 1 FROM chat_base_texts b, json_each(b.units) j WHERE b.chapter_id = u.chapter_id AND j.value = u.id)"""
                )
            ]
            for uid in ids:
                con.execute("DELETE FROM reader_stops WHERE unit_id = ?", [uid])
                con.execute("UPDATE reader_units SET status = 'text' WHERE id = ?", [uid])
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise

    @staticmethod
    def _price_chat_turns(con: sqlite3.Connection) -> None:
        """Chat turns metered before their cost was worked out from their own tokens carry Claude
        Code's running total for the session, which includes the turns before (pricing.py). Each
        is priced again from the tokens kept with it, once: a row so priced is marked."""
        from .pricing import turn_cost

        rows = con.execute(
            """SELECT id, model, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, usage FROM llm_calls
               WHERE key LIKE 'chat:%' AND (usage IS NULL OR NOT json_valid(usage) OR json_extract(usage, '$.priced') IS NULL)"""
        ).fetchall()
        for r in rows:
            meta = json.loads(r["usage"]) if r["usage"] and r["usage"].startswith("{") else {}
            tokens = {"input_tokens": r["input_tokens"], "output_tokens": r["output_tokens"], "cache_read_input_tokens": r["cache_read_tokens"], "cache_creation_input_tokens": r["cache_write_tokens"]}
            cost = turn_cost(r["model"], tokens)
            meta = {**meta, "priced": "sdk" if cost is None else "tokens", "sdk_total_usd": r["cost_usd"]}
            con.execute("UPDATE llm_calls SET cost_usd = ?, usage = ? WHERE id = ?", [r["cost_usd"] if cost is None else cost, json.dumps(meta), r["id"]])

    def connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        con.execute("PRAGMA synchronous=NORMAL")
        return con

    def _shared(self) -> sqlite3.Connection:
        """This thread's reused connection (see the module's note), opened on first use."""
        local = self._local
        con = getattr(local, "con", None)
        if con is None or local.pid != os.getpid():
            # check_same_thread is off only so that a connection can be closed from another thread
            # once its own has ended (worker threads come and go); it is used by its own thread alone.
            con = sqlite3.connect(self.path, timeout=30, isolation_level=None, check_same_thread=False)
            con.row_factory = sqlite3.Row
            con.execute("PRAGMA foreign_keys=ON")
            con.execute("PRAGMA synchronous=NORMAL")
            local.con, local.pid = con, os.getpid()
            with self._open_lock:
                for thread, old in [(t, c) for t, c in self._open if not t.is_alive()]:
                    old.close()
                    self._open.remove((thread, old))
                self._open.append((threading.current_thread(), con))
        elif con.in_transaction:  # never expected: each statement commits by itself
            con.rollback()
        return con

    def _execute(self, sql: str, params: Iterable[Any], fetch):
        cur = self._shared().execute(sql, tuple(params))
        try:
            return fetch(cur)
        finally:
            cur.close()  # ends the statement, so it holds no read snapshot

    def all(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        return self._execute(sql, params, lambda cur: cur.fetchall())

    def one(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Row | None:
        return self._execute(sql, params, lambda cur: cur.fetchone())

    def val(self, sql: str, params: Iterable[Any] = (), default: Any = None) -> Any:
        row = self.one(sql, params)
        return default if row is None or row[0] is None else row[0]

    def run(self, sql: str, params: Iterable[Any] = ()) -> int:
        """Execute one statement; returns lastrowid."""
        return self._execute(sql, params, lambda cur: cur.lastrowid or 0)

    def insert(self, table: str, **cols: Any) -> int:
        names = ", ".join(cols)
        marks = ", ".join("?" for _ in cols)
        return self.run(f"INSERT INTO {table} ({names}) VALUES ({marks})", list(cols.values()))

    def update(self, table: str, id_: int, **cols: Any) -> None:
        if not cols:
            return
        sets = ", ".join(f"{k} = ?" for k in cols)
        self.run(f"UPDATE {table} SET {sets} WHERE id = ?", [*cols.values(), id_])

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        con = self.connect()
        try:
            con.execute("BEGIN IMMEDIATE")
            yield con
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise
        finally:
            con.close()

    # tiny key/value store for things like "which items are in the audit sample"
    def kv_get(self, key: str, default: Any = None) -> Any:
        v = self.val("SELECT value FROM kv WHERE key = ?", [key])
        return default if v is None else json.loads(v)

    def kv_set(self, key: str, value: Any) -> None:
        self.run(
            "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [key, json.dumps(value)],
        )


def _close_all(cons: list[tuple[threading.Thread, sqlite3.Connection]], lock: threading.Lock) -> None:
    """Close the reused connections when the DB is dropped (tests open many)."""
    with lock:
        for _, con in cons:
            try:
                con.close()
            except sqlite3.Error:
                pass
        cons.clear()


_db: DB | None = None


def get_db() -> DB:
    global _db
    if _db is None:
        from .config import get_settings

        _db = DB(get_settings().db_path)
    return _db


def current_db() -> DB | None:
    """The database in use, if one has been opened, without opening one."""
    return _db


def set_db(db: DB | None) -> None:
    """Tests point the app at a temporary database."""
    global _db
    _db = db
