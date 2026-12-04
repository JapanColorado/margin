"""SQLite access. One short-lived connection per operation keeps this safe to call from the
API event loop, job tasks and worker threads alike; WAL mode keeps readers unblocked."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing, contextmanager
from importlib import resources
from pathlib import Path
from typing import Any, Iterable, Iterator


class DB:
    def __init__(self, path: Path | str):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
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
        ("sealed_tests", "experiment_id", "INTEGER"),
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
        # Withdrawing an experiment (experiment.py): what each unit stood at, kept as the record
        ("experiments", "withdrawn_at", "TEXT"),
        ("experiment_units", "study_seconds", "REAL"),
        ("experiment_units", "completed_at", "TEXT"),
    ]

    def _migrate(self, con: sqlite3.Connection) -> None:
        for table, column, decl in self._ADDED_COLUMNS:
            have = {r["name"] for r in con.execute(f"PRAGMA table_info({table})")}
            if column not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
        # New material is read in the book's own text (the Reader). The model-written
        # explanation and worked example that scenarios used to carry are no longer served,
        # and are dropped from databases built before that.
        # (items: what was stored; llm_calls: the cached replies they were stored from).
        for table, column in (("items", "payload"), ("llm_calls", "response")):
            con.execute(
                f"""UPDATE {table} SET {column} = json_remove({column}, '$.explanation_md', '$.worked_example_md')
                    WHERE ({column} LIKE '%"explanation_md"%' OR {column} LIKE '%"worked_example_md"%') AND json_valid({column})"""
            )
        # Margin was called Crucible: chapters studied with the app (rather than the experiment's
        # baseline) were stored with the condition 'crucible'.
        for table in ("chapters", "experiment_units"):
            con.execute(f"UPDATE {table} SET condition = 'margin' WHERE condition = 'crucible'")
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

    def all(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        with closing(self.connect()) as con:
            return con.execute(sql, tuple(params)).fetchall()

    def one(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Row | None:
        with closing(self.connect()) as con:
            return con.execute(sql, tuple(params)).fetchone()

    def val(self, sql: str, params: Iterable[Any] = (), default: Any = None) -> Any:
        row = self.one(sql, params)
        return default if row is None or row[0] is None else row[0]

    def run(self, sql: str, params: Iterable[Any] = ()) -> int:
        """Execute one statement; returns lastrowid."""
        with closing(self.connect()) as con:
            cur = con.execute(sql, tuple(params))
            return cur.lastrowid or 0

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
