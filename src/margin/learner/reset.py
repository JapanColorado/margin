"""Forget what Margin knows about the learner, for a whole book or for chosen chapters of it.

Progress goes: the learner model (state and its event log), answers, sessions, reading
position, placement results, unseen-test results, study time.
Material stays: the concept map, items, reader units' layouts and stops, sealed test forms,
apprentice episodes, missions; and so do the plan, the experiment's design and the learner's
checks on the material (reports, edge reviews).

A chapter reset is scoped through the concepts (`nodes.chapter_id`): a concept of a reset chapter
loses its state and every event in its log, and an answer goes with it when it was evidence
about such a concept (or was given on one of its items). Nothing recorded about another
chapter's concepts changes, so replaying them (`model.rebuild_node`) gives the same state as
before. A session is removed once nothing of another chapter is left in it; one that still
holds another chapter's answers is kept. An unseen test of a reset chapter is cleared whole
(and can be taken again once the chapter is marked as studied). A test across chapters (the
placement check) is cleared only when every question in it was on the reset chapters; otherwise
its record stays whole, only the reset concepts' events going.

Everything happens in one transaction, and a dry run is the same transaction rolled back, so
its counts are exactly what a real reset would remove.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from typing import Any

from ..db import DB
from ..util import jdump, jload


class ResetError(Exception):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


def _ids(con: sqlite3.Connection, sql: str, args: Iterable[Any] = ()) -> list[int]:
    return [r[0] for r in con.execute(sql, tuple(args)).fetchall()]


def _fill(con: sqlite3.Connection, table: str, ids: Iterable[int]) -> None:
    con.execute(f"CREATE TEMP TABLE IF NOT EXISTS {table} (id INTEGER PRIMARY KEY)")
    con.execute(f"DELETE FROM {table}")
    con.executemany(f"INSERT OR IGNORE INTO {table} (id) VALUES (?)", [(int(i),) for i in ids])


def _count(con: sqlite3.Connection, sql: str, args: Iterable[Any] = ()) -> int:
    return int(con.execute(sql, tuple(args)).fetchone()[0] or 0)


def _covered(con: sqlite3.Connection, run) -> set[int]:
    """The chapters a finished placement quiz placed (diagnostic.scope.run_covered, on this connection)."""
    s = jload(run["summary"], {}) or {}
    if s.get("covered_chapter_ids") is not None:
        return {int(c) for c in s["covered_chapter_ids"]}
    sql = """SELECT DISTINCT n.chapter_id FROM items i JOIN nodes n ON n.id = i.node_id
             WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active'"""
    args: list[Any] = [run["book_id"]]
    if run["finished_at"]:
        sql += " AND i.created_at <= ?"
        args.append(run["finished_at"])
    return set(_ids(con, sql, args))


def in_transaction(db: DB, work, dry_run: bool):
    """`work(con)` in one immediate transaction, committed, or rolled back for a dry run (so a dry
    run's counts are exactly what the real run changes). Returns what `work` returns."""
    con = db.connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        out = work(con)
        con.execute("ROLLBACK" if dry_run else "COMMIT")
        return out
    except BaseException:
        if con.in_transaction:
            con.execute("ROLLBACK")
        raise
    finally:
        con.close()


def reopen_chapters(con: sqlite3.Connection, chapter_ids: Iterable[int]) -> None:
    """These chapters' reading is no longer complete: their own unseen tests not yet taken lock
    again, and open after their delay once the chapter is next marked complete
    (POST /chapters/{id}/study-complete). Taken tests keep their results."""
    ids = [int(c) for c in chapter_ids]
    if not ids:
        return
    marks = ",".join("?" * len(ids))
    con.execute(f"UPDATE chapters SET study_completed_at = NULL WHERE id IN ({marks})", ids)
    con.execute(f"UPDATE sealed_tests SET available_at = NULL WHERE kind = 'chapter' AND taken_at IS NULL AND chapter_id IN ({marks})", ids)


def reset_progress(db: DB, book_id: int, chapter_ids: list[int] | None = None, dry_run: bool = False) -> dict:
    """Forget the learner's progress on a book (`chapter_ids` None) or on those chapters of it.
    Returns {"book_id", "chapter_ids", "dry_run", "removed": {key: count}}; see docs/api.md."""
    if db.one("SELECT id FROM books WHERE id = ?", [book_id]) is None:
        raise ResetError("book not found", 404)
    if chapter_ids is not None:
        chapter_ids = list(dict.fromkeys(int(c) for c in chapter_ids))
        if not chapter_ids:
            raise ResetError("Choose at least one chapter, or leave chapter_ids out to reset the whole book.")
        mine = {r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ?", [book_id])}
        stray = [c for c in chapter_ids if c not in mine]
        if stray:
            raise ResetError(f"chapter {stray[0]} is not in this book")
    run_ids = [r["id"] for r in db.all("SELECT id FROM diagnostic_runs WHERE book_id = ?", [book_id])]

    removed, rebuild = in_transaction(db, lambda con: _reset(con, book_id, chapter_ids), dry_run)

    if not dry_run:
        from ..diagnostic import service as diag

        for rid in run_ids:  # placement models cached in memory, rebuilt from what is left
            diag._models.pop(rid, None)
        if rebuild:
            from . import model as lm

            for nid in sorted(rebuild):
                lm.rebuild_node(db, nid)
    return {"book_id": book_id, "chapter_ids": chapter_ids, "dry_run": dry_run, "removed": removed}


def _reset(con: sqlite3.Connection, book_id: int, chapter_ids: list[int] | None) -> tuple[dict, set[int]]:
    whole = chapter_ids is None
    chapters = set(_ids(con, "SELECT id FROM chapters WHERE book_id = ?", [book_id])) if whole else set(chapter_ids or [])
    _fill(con, "_r_ch", chapters)
    _fill(con, "_r_nodes", _ids(con, "SELECT id FROM nodes WHERE book_id = ? AND chapter_id IN (SELECT id FROM _r_ch)", [book_id]))
    _fill(
        con, "_r_items",
        _ids(
            con,
            """SELECT id FROM items WHERE book_id = ? AND (node_id IN (SELECT id FROM _r_nodes)
                                                          OR (node_id IS NULL AND chapter_id IN (SELECT id FROM _r_ch)))""",
            [book_id],
        ),
    )
    reset_items = set(_ids(con, "SELECT id FROM _r_items"))
    removed: dict[str, int] = {}

    # ---- placement quizzes. A running one touching the reset is dropped whole; a finished one
    # loses its answers on the reset concepts, and is dropped once it placed nothing else.
    placement = 0
    runs_gone: list[int] = []
    force_sessions: set[int] = set()
    for run in con.execute("SELECT * FROM diagnostic_runs WHERE book_id = ?", [book_id]).fetchall():
        n_all = _count(con, "SELECT COUNT(*) FROM diagnostic_responses WHERE run_id = ?", [run["id"]])
        n_mine = _count(con, "SELECT COUNT(*) FROM diagnostic_responses WHERE run_id = ? AND node_id IN (SELECT id FROM _r_nodes)", [run["id"]])
        scoped = jload(run["chapter_ids"], None)
        within = bool(scoped) and {int(c) for c in scoped} <= chapters
        if whole:
            gone = True
        elif run["status"] == "running":
            gone = scoped is None or bool({int(c) for c in scoped} & chapters)
        elif run["status"] == "finished":
            gone = n_all == n_mine and not (_covered(con, run) - chapters)
        else:  # abandoned: nothing was placed from it
            gone = n_all == n_mine and (n_mine > 0 or within)
        if gone:
            runs_gone.append(run["id"])
            placement += n_all
            if run["session_id"]:
                force_sessions.add(run["session_id"])
            continue
        placement += n_mine
        con.execute("DELETE FROM diagnostic_responses WHERE run_id = ? AND node_id IN (SELECT id FROM _r_nodes)", [run["id"]])
        if run["status"] == "finished":
            covered = _covered(con, run)
            if covered & chapters:
                summary = jload(run["summary"], {}) or {}
                summary["covered_chapter_ids"] = sorted(covered - chapters)
                con.execute("UPDATE diagnostic_runs SET summary = ? WHERE id = ?", [jdump(summary), run["id"]])
    checks_of_gone = {jload(r["summary"], {}).get("check_test_id") for r in con.execute(f"SELECT summary FROM diagnostic_runs WHERE id IN ({','.join('?' * len(runs_gone))})", runs_gone)} if runs_gone else set()
    removed["placement"] = placement

    # ---- unseen tests: cleared (results go, the form stays), removed (a placement check whose
    # quiz is gone), or kept whole (a test across chapters with answers on other chapters).
    cleared: list[int] = []
    dropped: list[int] = []
    kept: list[int] = []
    n_taken_cleared = n_checks = 0
    for t in con.execute("SELECT * FROM sealed_tests WHERE book_id = ?", [book_id]).fetchall():
        items = set(jload(t["item_ids"], []) or [])
        all_reset = bool(items) and items <= reset_items
        if t["kind"] == "diagnostic_check":
            if whole or t["id"] in checks_of_gone or all_reset:
                dropped.append(t["id"])
                n_checks += 1
            else:
                kept.append(t["id"])
        elif whole or (t["chapter_id"] in chapters if t["chapter_id"] is not None else all_reset):
            cleared.append(t["id"])
            n_taken_cleared += int(t["taken_at"] is not None)
        else:
            kept.append(t["id"])
    removed["unseen_tests"] = n_taken_cleared
    removed["placement_checks"] = n_checks

    def test_sessions(test_ids: list[int]) -> set[int]:
        if not test_ids:
            return set()
        marks = ",".join("?" * len(test_ids))
        return set(_ids(con, f"SELECT id FROM sessions WHERE kind = 'sealed_test' AND ref_id IN ({marks})", test_ids)) | set(
            _ids(con, f"SELECT session_id FROM sealed_tests WHERE id IN ({marks}) AND session_id IS NOT NULL", test_ids)
        )

    force_sessions |= test_sessions(cleared + dropped)
    protect = test_sessions(kept) - force_sessions
    _fill(con, "_r_force", force_sessions)
    _fill(con, "_r_protect", protect)

    # ---- the learner model's evidence: everything about the reset concepts, and everything
    # recorded in a session that goes whole (a cleared test may hold an answer on a concept
    # merged into another chapter: that concept is replayed afterwards).
    con.execute("CREATE TEMP TABLE IF NOT EXISTS _r_ev (id INTEGER PRIMARY KEY, attempt_id INTEGER, node_id INTEGER, session_id INTEGER)")
    con.execute("DELETE FROM _r_ev")
    con.execute(
        """INSERT INTO _r_ev SELECT id, attempt_id, node_id, session_id FROM learner_events
           WHERE node_id IN (SELECT id FROM _r_nodes) OR session_id IN (SELECT id FROM _r_force)"""
    )
    rebuild = set(_ids(con, "SELECT DISTINCT node_id FROM _r_ev WHERE node_id NOT IN (SELECT id FROM _r_nodes)"))

    # ---- answers: those on the reset concepts' items or behind their events, unless they sit in
    # a test that is kept whole or are still evidence about another concept; and every answer
    # in a session that goes whole.
    _fill(
        con, "_r_att",
        _ids(
            con,
            """SELECT a.id FROM attempts a WHERE a.session_id IN (SELECT id FROM _r_force)
               OR (a.session_id NOT IN (SELECT id FROM _r_protect)
                   AND (a.item_id IN (SELECT id FROM _r_items) OR a.id IN (SELECT attempt_id FROM _r_ev WHERE attempt_id IS NOT NULL))
                   AND a.id NOT IN (SELECT e.attempt_id FROM learner_events e WHERE e.attempt_id IS NOT NULL AND e.id NOT IN (SELECT id FROM _r_ev)))""",
        ),
    )
    _fill(con, "_r_turns", _ids(con, "SELECT t.id FROM apprentice_turns t JOIN apprentice_episodes ep ON ep.id = t.episode_id WHERE ep.node_id IN (SELECT id FROM _r_nodes)"))

    # ---- sessions: every one of the book's, and any other that held something removed.
    cand = set(_ids(con, "SELECT id FROM sessions WHERE book_id = ?", [book_id])) | force_sessions
    cand |= set(_ids(con, "SELECT DISTINCT session_id FROM attempts WHERE id IN (SELECT id FROM _r_att)"))
    cand |= set(_ids(con, "SELECT DISTINCT session_id FROM _r_ev WHERE session_id IS NOT NULL"))
    cand |= set(_ids(con, "SELECT DISTINCT session_id FROM apprentice_turns WHERE id IN (SELECT id FROM _r_turns) AND session_id IS NOT NULL"))
    _fill(con, "_r_cand", cand)
    still = set(_ids(con, "SELECT DISTINCT session_id FROM attempts WHERE session_id IN (SELECT id FROM _r_cand) AND id NOT IN (SELECT id FROM _r_att)"))
    still |= set(_ids(con, "SELECT DISTINCT session_id FROM learner_events WHERE session_id IN (SELECT id FROM _r_cand) AND id NOT IN (SELECT id FROM _r_ev)"))
    still |= set(_ids(con, "SELECT DISTINCT session_id FROM apprentice_turns WHERE session_id IN (SELECT id FROM _r_cand) AND id NOT IN (SELECT id FROM _r_turns)"))
    # What each session was about, before the reset: the chapters it touched.
    scope: dict[int, set[int]] = {s: set() for s in cand}
    for sid, ch in con.execute(
        """SELECT id, chapter_id FROM sessions WHERE id IN (SELECT id FROM _r_cand) AND chapter_id IS NOT NULL
           UNION SELECT a.session_id, COALESCE(n.chapter_id, i.chapter_id) FROM attempts a JOIN items i ON i.id = a.item_id
                 LEFT JOIN nodes n ON n.id = i.node_id WHERE a.session_id IN (SELECT id FROM _r_cand)
           UNION SELECT e.session_id, n.chapter_id FROM learner_events e JOIN nodes n ON n.id = e.node_id WHERE e.session_id IN (SELECT id FROM _r_cand)
           UNION SELECT t.session_id, ep.chapter_id FROM apprentice_turns t JOIN apprentice_episodes ep ON ep.id = t.episode_id
                 WHERE t.session_id IN (SELECT id FROM _r_cand)"""
    ):
        scope[sid].add(ch)
    gone_sessions = {s for s in cand if s in force_sessions or (s not in still and (whole or (scope[s] and scope[s] <= chapters)))}
    _fill(con, "_r_sess", gone_sessions)

    # ---- write it
    removed["grade_checks"] = con.execute("DELETE FROM grade_checks WHERE attempt_id IN (SELECT id FROM _r_att)").rowcount
    removed["answers"] = con.execute("DELETE FROM attempts WHERE id IN (SELECT id FROM _r_att)").rowcount
    removed["events"] = con.execute("DELETE FROM learner_events WHERE id IN (SELECT id FROM _r_ev)").rowcount
    removed["concepts"] = con.execute("DELETE FROM learner_state WHERE node_id IN (SELECT id FROM _r_nodes)").rowcount
    removed["apprentice_turns"] = con.execute("DELETE FROM apprentice_turns WHERE id IN (SELECT id FROM _r_turns)").rowcount
    removed["apprentice_episodes"] = con.execute("UPDATE apprentice_episodes SET used_at = NULL WHERE node_id IN (SELECT id FROM _r_nodes) AND used_at IS NOT NULL").rowcount
    removed["missions"] = con.execute("UPDATE missions SET used_at = NULL WHERE node_id IN (SELECT id FROM _r_nodes) AND used_at IS NOT NULL").rowcount
    con.execute("UPDATE nodes SET p_mastery = NULL, mastery_source = NULL, studied_at = NULL, marked_read_at = NULL, study_seconds = 0 WHERE id IN (SELECT id FROM _r_nodes)")
    con.execute("UPDATE chapters SET study_seconds = 0 WHERE id IN (SELECT id FROM _r_ch)")
    removed["readings"] = con.execute(
        "UPDATE reader_units SET read_at = NULL, read_seconds = 0 WHERE chapter_id IN (SELECT id FROM _r_ch) AND (read_at IS NOT NULL OR read_seconds > 0)"
    ).rowcount

    if cleared:
        # Their results go; a placement check stays available.
        con.execute(
            f"UPDATE sealed_tests SET session_id = NULL, score = NULL, n_correct = NULL, seconds = NULL, taken_at = NULL WHERE id IN ({','.join('?' * len(cleared))})",
            cleared,
        )
    # A reset chapter's tests (taken or not, now cleared) unlock again when it is next marked as studied.
    reopen_chapters(con, chapters)
    if dropped:
        con.execute(f"DELETE FROM sealed_tests WHERE id IN ({','.join('?' * len(dropped))})", dropped)
    if runs_gone:
        marks = ",".join("?" * len(runs_gone))
        con.execute(f"DELETE FROM diagnostic_responses WHERE run_id IN ({marks})", runs_gone)
        con.execute(f"DELETE FROM diagnostic_runs WHERE id IN ({marks})", runs_gone)
    for table in ("diagnostic_runs", "sealed_tests"):
        con.execute(f"UPDATE {table} SET session_id = NULL WHERE session_id IN (SELECT id FROM _r_sess)")
    removed["sessions"] = con.execute("DELETE FROM sessions WHERE id IN (SELECT id FROM _r_sess)").rowcount

    order = ["concepts", "answers", "sessions", "unseen_tests", "placement", "readings"]
    return {k: removed[k] for k in order} | {k: v for k, v in removed.items() if k not in order}, rebuild
