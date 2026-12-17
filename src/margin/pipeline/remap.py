"""Map again: chapters not started yet get their concepts found afresh (Book → Map the book
again, or a chapter's menu → Map again).

Mapping is idempotent (`Builder.extract_nodes` leaves a chapter that has concepts alone), so a
mapped chapter is redone only by clearing it first. Only a chapter nothing has started may be
cleared (`started_chapter_ids`): any section read or marked read, study time, an answer to one of
its items, a concept's state or evidence, a card linked to a concept, a placement quiz that placed
it, an unseen test of it taken. That is what Reset progress would remove, and linked cards: a
section only opened (the reading position) or an unseen test not taken holds no progress. A
started chapter keeps its concepts and everything built on them.

Clearing a chapter (`remap`, one transaction; a dry run is the same transaction rolled back):

- Concepts of later chapters that linking merged into its concepts are given back their own
  identity first, with what the merge moved onto the surviving concept from their chapter: its
  items, citations, stops, and the edges to their chapter's other concepts.
- Its items of every role go (practice, stops, unseen-test material, placement items), and so do
  its concepts, with their citations, edges and anchors.
- Its sections keep their text (and so the notes, chat passages and audio placed on them): the
  layout's labels are taken off their blocks and their stops removed, so they are laid out again
  when reading comes near (`learner/ahead.py`).
- Its once-per-chapter records (exercises found, those held out, unseen-test material written)
  are forgotten, so they are written again for the new concepts when the chapter is opened.
- Every mapped chapter from the first one cleared on is unlinked (kv `reconciled:{book}`): their
  links into the cleared chapters went with the concepts, and the next mapping job links them
  again against the new ones.

The graph job then maps the cleared chapters (the Cartographer asked afresh: kv `remap:{chapter}`
salts its call, which would otherwise come back from the cache unchanged) and links the book, and
writes placement items again for the cleared chapters that had them.

Map all (`force`) clears started chapters too. Their progress goes first, in the same transaction,
exactly as Reset progress takes it (learner/reset.py: memory and mastery, answers, sessions,
placement and unseen-test results, read marks, study time); an unseen test not taken that held
one of the deleted items goes (a new one is written when due), and a taken one keeps its result
and the items that are left. Cards linked to their concepts stay, unlinked. What was read is noted
first (`remark`): once the new concepts are found, the graph job marks those sections read again
(a chapter read through, or complete, whole), as Mark read does, so the new concepts wait for a
placement quiz instead of the chapters being read again; then the prepare job writes their practice.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from ..db import DB
from ..learner.reset import in_transaction
from ..util import jdump, jload


class RemapError(Exception):
    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


def _marks(ids) -> str:
    return ",".join("?" * len(ids)) or "NULL"


def started_chapter_ids(db: DB, book_id: int) -> set[int]:
    """The book's chapters something of the learner's touches (module docstring): these keep their
    concepts."""
    from ..diagnostic import scope

    out: set[int] = set()
    for sql in (
        "SELECT id FROM chapters WHERE book_id = ? AND (study_completed_at IS NOT NULL OR study_seconds > 0)",
        "SELECT DISTINCT chapter_id FROM reader_units WHERE book_id = ? AND (read_at IS NOT NULL OR read_seconds > 0)",
        "SELECT DISTINCT chapter_id FROM nodes WHERE book_id = ? AND (studied_at IS NOT NULL OR marked_read_at IS NOT NULL OR p_mastery IS NOT NULL OR study_seconds > 0)",
        "SELECT DISTINCT n.chapter_id FROM learner_state s JOIN nodes n ON n.id = s.node_id WHERE n.book_id = ?",
        "SELECT DISTINCT n.chapter_id FROM learner_events e JOIN nodes n ON n.id = e.node_id WHERE n.book_id = ?",
        "SELECT DISTINCT n.chapter_id FROM diagnostic_responses r JOIN nodes n ON n.id = r.node_id WHERE n.book_id = ?",
        "SELECT DISTINCT n.chapter_id FROM cards k JOIN nodes n ON n.id = k.node_id WHERE n.book_id = ?",
        "SELECT DISTINCT i.chapter_id FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.book_id = ?",
        "SELECT DISTINCT n.chapter_id FROM attempts a JOIN items i ON i.id = a.item_id JOIN nodes n ON n.id = i.node_id WHERE i.book_id = ?",
    ):
        out |= {r[0] for r in db.all(sql, [book_id])}
    for t in db.all("SELECT chapter_id, chapter_ids FROM sealed_tests WHERE book_id = ? AND taken_at IS NOT NULL", [book_id]):
        if t["chapter_id"] is not None:
            out.add(t["chapter_id"])
        out |= {int(c) for c in jload(t["chapter_ids"], []) or []}
    out |= scope.covered_chapter_ids(db, book_id)
    return out


def _mapped(db: DB, book_id: int) -> list[Any]:
    """The book's chapters worth mapping that have concepts, in book order."""
    from .build import graph_chapters

    return [c for c in graph_chapters(db, book_id) if db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [c["id"]], 0) > 0]


def _ref(c) -> dict:
    return {"id": c["id"], "number": c["number"], "title": c["title"]}


def _kv_get(con: sqlite3.Connection, key: str, default: Any = None) -> Any:
    row = con.execute("SELECT value FROM kv WHERE key = ?", [key]).fetchone()
    return default if row is None else jload(row[0], default)


def _kv_set(con: sqlite3.Connection, key: str, value: Any) -> None:
    con.execute("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, jdump(value)])


def _unlayout(blocks: list[dict]) -> list[dict]:
    """A unit's blocks as they were before it was laid out: the layout's labels (filler cut,
    asides) taken off; a footnote's aside, which the text itself gives (reader.split_blocks), kept."""
    from .reader import _NOTE

    for b in blocks:
        role = b.get("role")
        if role == "cut" or (role == "aside" and not (b.get("type") == "quote" and _NOTE.match((b.get("md") or "").lstrip()))):
            del b["role"]
    return blocks


def _give_back(con: sqlite3.Connection, cleared: set[int], node_ids: list[int]) -> int:
    """Concepts of other chapters merged into one of `node_ids` become concepts of their own again,
    with what the merge moved from their chapter. Returns how many."""
    rows = con.execute(
        f"SELECT id, chapter_id, merged_into FROM nodes WHERE status = 'merged' AND merged_into IN ({_marks(node_ids)}) ORDER BY id", node_ids
    ).fetchall()
    n = 0
    for f in rows:
        if f["chapter_id"] in cleared:
            continue
        fid, cid, into = f["id"], f["chapter_id"], f["merged_into"]
        con.execute("UPDATE nodes SET status = 'active', merged_into = NULL WHERE id = ?", [fid])
        con.execute("UPDATE items SET node_id = ? WHERE node_id = ? AND chapter_id = ?", [fid, into, cid])
        con.execute("UPDATE node_citations SET node_id = ? WHERE node_id = ? AND chunk_id IN (SELECT id FROM chunks WHERE chapter_id = ?)", [fid, into, cid])
        con.execute("UPDATE reader_stops SET node_id = ? WHERE node_id = ? AND unit_id IN (SELECT id FROM reader_units WHERE chapter_id = ?)", [fid, into, cid])
        for e in con.execute(
            "SELECT e.* FROM edges e WHERE (e.src = ? OR e.dst = ?) AND e.status = 'active' AND (SELECT chapter_id FROM nodes WHERE id = CASE WHEN e.src = ? THEN e.dst ELSE e.src END) = ?",
            [into, into, into, cid],
        ).fetchall():
            src = fid if e["src"] == into else e["src"]
            dst = fid if e["dst"] == into else e["dst"]
            if src != dst and not con.execute("SELECT 1 FROM edges WHERE src = ? AND dst = ? AND type = ?", [src, dst, e["type"]]).fetchone():
                con.execute("UPDATE edges SET src = ?, dst = ? WHERE id = ?", [src, dst, e["id"]])
        n += 1
    return n


def remap(db: DB, book_id: int, chapter_ids: list[int] | None = None, dry_run: bool = False, force: bool = False) -> dict:
    """Clear the chapters given (None: every mapped one) that nothing has started (with `force`,
    started ones too), for the graph job to map again (module docstring). Returns {chapters:
    cleared, kept: mapped but started and left alone, forced: started ones cleared, progress: what
    Reset progress removed from those, concepts: how many the cleared chapters had, relinked: later
    chapters to be linked again, placement_chapter_ids: cleared chapters that had placement items,
    remark: {chapters, units} to mark read again}. RemapError when it may not run now."""
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book is None:
        raise RemapError("No such book.", 404)
    if book["mode"] == "read":
        raise RemapError("A Read-only book has no concept map.", 422)
    if db.val("SELECT COUNT(*) FROM jobs WHERE book_id = ? AND status IN ('queued', 'running', 'paused')", [book_id], 0):
        raise RemapError("Something is being prepared for this book. Try again when it is done.")
    if db.val("SELECT COUNT(*) FROM diagnostic_runs WHERE book_id = ? AND status = 'running'", [book_id], 0):
        raise RemapError("A placement quiz is under way for this book. Finish it first.")
    mapped = _mapped(db, book_id)
    if chapter_ids is not None:
        for cid in chapter_ids:
            if db.val("SELECT book_id FROM chapters WHERE id = ?", [cid]) != book_id:
                raise RemapError(f"Chapter {cid} is not in this book.", 400)
        wanted = set(chapter_ids)
        mapped = [c for c in mapped if c["id"] in wanted]
    started = started_chapter_ids(db, book_id)
    redo = mapped if force else [c for c in mapped if c["id"] not in started]
    kept = [] if force else [c for c in mapped if c["id"] in started]
    forced = [c["id"] for c in redo if c["id"] in started]
    cleared = {c["id"] for c in redo}
    rebuild: set[int] = set()

    def work(con: sqlite3.Connection) -> dict:
        report: dict[str, Any] = {
            "chapters": [_ref(c) for c in redo], "kept": [_ref(c) for c in kept], "forced": [_ref(c) for c in redo if c["id"] in started],
            "progress": {}, "concepts": 0, "relinked": 0, "placement_chapter_ids": [], "remark": {"chapters": [], "units": []},
        }  # fmt: skip
        if not redo:
            return report
        if forced:
            for cid in forced:
                units = con.execute("SELECT id, read_at FROM reader_units WHERE chapter_id = ? ORDER BY ord", [cid]).fetchall()
                read = [u["id"] for u in units if u["read_at"] is not None]
                complete = con.execute("SELECT study_completed_at FROM chapters WHERE id = ?", [cid]).fetchone()[0] is not None
                if units and (complete or len(read) == len(units)):
                    report["remark"]["chapters"].append(cid)
                else:
                    report["remark"]["units"] += read
            from ..learner.reset import _reset

            report["progress"], again = _reset(con, book_id, forced)
            rebuild.update(again)
        marks = _marks(cleared)
        args = list(cleared)
        node_ids = [r[0] for r in con.execute(f"SELECT id FROM nodes WHERE chapter_id IN ({marks})", args).fetchall()]
        report["concepts"] = con.execute(f"SELECT COUNT(*) FROM nodes WHERE chapter_id IN ({marks}) AND status = 'active'", args).fetchone()[0]
        report["placement_chapter_ids"] = [
            r[0] for r in con.execute(f"SELECT DISTINCT chapter_id FROM items WHERE chapter_id IN ({marks}) AND role IN ('diagnostic', 'sealed_check') ORDER BY chapter_id", args).fetchall()
        ]
        _give_back(con, cleared, node_ids)
        gone = {r[0] for r in con.execute(f"SELECT id FROM items WHERE chapter_id IN ({marks})", args).fetchall()}
        for t in con.execute("SELECT id, item_ids, taken_at FROM sealed_tests WHERE book_id = ?", [book_id]).fetchall():
            ids = [int(i) for i in jload(t["item_ids"], []) or []]
            if not set(ids) & gone:
                continue
            if t["taken_at"] is None:
                con.execute("DELETE FROM sealed_tests WHERE id = ?", [t["id"]])
            else:
                con.execute("UPDATE sealed_tests SET item_ids = ? WHERE id = ?", [jdump([i for i in ids if i not in gone]), t["id"]])
        con.execute(f"DELETE FROM items WHERE chapter_id IN ({marks})", args)
        for u in con.execute(f"SELECT id, blocks FROM reader_units WHERE chapter_id IN ({marks})", args).fetchall():
            con.execute("DELETE FROM reader_stops WHERE unit_id = ?", [u["id"]])
            con.execute("UPDATE reader_units SET blocks = ?, status = 'text' WHERE id = ?", [jdump(_unlayout(jload(u["blocks"], []))), u["id"]])
        con.execute(f"DELETE FROM nodes WHERE chapter_id IN ({marks})", args)
        con.execute(f"UPDATE chapters SET graph_status = 'none', stage0_status = 'none' WHERE id IN ({marks})", args)
        first = min(c["ord"] for c in redo)
        unlink = {r[0] for r in con.execute("SELECT id FROM chapters WHERE book_id = ? AND ord >= ?", [book_id, first]).fetchall()}
        linked = _kv_get(con, f"reconciled:{book_id}", []) or []
        report["relinked"] = len([c for c in linked if c in unlink and c not in cleared])
        _kv_set(con, f"reconciled:{book_id}", [c for c in linked if c not in unlink])
        for cid in cleared:
            for key in (f"exercises:{cid}", f"sealed_exercise_labels:{cid}", f"sealed_built:{cid}"):
                con.execute("DELETE FROM kv WHERE key = ?", [key])
            _kv_set(con, f"remap:{cid}", int(_kv_get(con, f"remap:{cid}", 0) or 0) + 1)
        return report

    report = in_transaction(db, work, dry_run)
    if forced and not dry_run:
        # As Reset progress does after its transaction: placement models cached in memory go, and
        # concepts of other chapters that lost evidence are replayed.
        from ..diagnostic import service as diag
        from ..learner import model as lm

        for r in db.all("SELECT id FROM diagnostic_runs WHERE book_id = ?", [book_id]):
            diag._models.pop(r["id"], None)
        for nid in sorted(rebuild):
            if db.val("SELECT COUNT(*) FROM nodes WHERE id = ?", [nid], 0):
                lm.rebuild_node(db, nid)
    return report
