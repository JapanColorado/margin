"""Marking chapters or sections read without reading them in Margin, and undoing it (POST
/api/books/{id}/mark-read and /mark-unread; design.md 2.2b). Exactly one of whole chapters or
sections is asked for at a time: the book's page marks a chapter, its contents page a section.

Marking a section read does what finishing it in the Reader does (`reading.mark_read`, with no
time): its read mark, and the concepts anchored to it count as studied, so in a Study book they
wait in Practice and the prepare job writes their practice where it is missing
(`ahead.met_without_pool`). A whole chapter marked read in a Study book goes further: all its
active concepts count as studied, those anchored to no section too (reading the whole chapter
met them). In a Study book a chapter whose every section is read, however it got there, has its
reading marked complete (`complete_if_read`, as POST /chapters/{id}/study-complete does), so its
unseen tests open after their delay; the Reader does the same when its last section is finished.
In a Read-only book only the read marks show (no Practice, no unseen tests); as in the Reader, the
concepts anchored to the sections (of a book once studied) count as studied, which matters only
if it is switched to Study. A chapter read counts for the order of reading (learner/ahead.py):
the chapters that come after it on the map open.

A chapter not yet cut into sections (its text never prepared) cannot be marked at once: a job of
kind `mark_read` (`pipeline/build.py::run_mark_read_job`) prepares its text, in a Study book finds
its concepts where they have not been found, cuts its sections without a model (none is laid out
with stops: they will not be read here), marks it (`mark_whole`), then starts the prepare job.

Mark unread undoes it as far as is safe. The sections' read marks go. Their concepts (for a
whole chapter of a Study book, all its concepts) are no longer studied, so they leave Practice,
unless the learner has practice history on them: an answer on one of their questions or a
learning event other than the placement quiz's, a sealed test's or a "not known" mark. Such a
concept stays as it is, with its history. Nothing else of a concept is touched, so one the
placement quiz placed goes back to exactly where the quiz left it. The chapters the sections are
in are no longer complete, and their unseen tests not taken lock again (`reset.reopen_chapters`),
unless one of them has been taken. Practice questions already written stay (they are needed when
the chapter is read later), and so do the reading position (the section opened last) and time
spent. The undo runs in one transaction, and its dry run is that transaction rolled back
(`reset.in_transaction`), so the confirmation's counts are exactly what it does.

A chapter of a running self-experiment is never marked either way: its arm decides how it is
read, and when its reading is complete (the chapter page's Mark reading complete).
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from ..config import get_settings
from ..db import DB
from ..util import now
from . import ahead
from .reset import _fill, _ids, in_transaction, reopen_chapters

# Model time to write a chapter's practice in the background (its concepts' practice problems
# and review stock, its exercises as practice, its unseen tests), measured on the server in
# December 2026: about 13 minutes a chapter, most of it the chapter's exercises.
PRACTICE_MINUTES_PER_CHAPTER = 13


class MarkError(Exception):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------------- helpers


def _marks(ids: list[int]) -> str:
    return ",".join("?" * len(ids)) or "NULL"


def _chapter_ref(db: DB, chapter_id: int) -> dict:
    c = db.one("SELECT id, number, title FROM chapters WHERE id = ?", [chapter_id])
    return {"id": c["id"], "number": c["number"], "title": c["title"]}


def _check_book(db: DB, book_id: int) -> Any:
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book is None:
        raise MarkError("book not found", 404)
    return book


def _check_chapters(db: DB, book_id: int, chapter_ids: list[int]) -> list[int]:
    ids = list(dict.fromkeys(int(c) for c in chapter_ids))
    if not ids:
        raise MarkError("Choose at least one chapter, or leave chapter_ids out for the whole book.")
    mine = {r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ?", [book_id])}
    stray = [c for c in ids if c not in mine]
    if stray:
        raise MarkError(f"chapter {stray[0]} is not in this book")
    order = {r["id"]: i for i, r in enumerate(db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord, id", [book_id]))}
    return sorted(ids, key=lambda c: order[c])


def in_experiment(db: DB, book_id: int) -> set[int]:
    """Chapters of a running (registered) self-experiment: never marked here."""
    from ..experiment import arms

    return set(arms(db, book_id))


def _refuse_experiment(db: DB, left_out: list[int]) -> None:
    names = [_chapter_ref(db, c) for c in left_out]
    what = f"Chapter {names[0]['number']}" if len(names) == 1 and names[0]["number"] is not None else "These chapters" if len(names) > 1 else f"“{names[0]['title']}”"
    raise MarkError(f"{what} {'is' if len(names) == 1 else 'are'} part of your running self-experiment, which decides how {'it is' if len(names) == 1 else 'they are'} read.", 409)


def _units_of(db: DB, chapter_ids: list[int]) -> list[Any]:
    return db.all(f"SELECT id, chapter_id, ord, read_at FROM reader_units WHERE chapter_id IN ({_marks(chapter_ids)}) ORDER BY chapter_id, ord", chapter_ids)


def _anchored(db_or_con, unit_ids: list[int]) -> list[int]:
    """Active concepts anchored to these units."""
    if not unit_ids:
        return []
    sql = f"SELECT DISTINCT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id IN ({_marks(unit_ids)}) AND n.status = 'active'"
    if isinstance(db_or_con, sqlite3.Connection):
        return _ids(db_or_con, sql, unit_ids)
    return [r["node_id"] for r in db_or_con.all(sql, unit_ids)]


def _chapter_concepts(db_or_con, chapter_ids: list[int]) -> list[int]:
    if not chapter_ids:
        return []
    sql = f"SELECT id FROM nodes WHERE chapter_id IN ({_marks(chapter_ids)}) AND status = 'active'"
    if isinstance(db_or_con, sqlite3.Connection):
        return _ids(db_or_con, sql, chapter_ids)
    return [r["id"] for r in db_or_con.all(sql, chapter_ids)]


def complete_chapters(con: sqlite3.Connection, chapter_ids: list[int], when: datetime | None = None) -> list[int]:
    """Mark these chapters' reading complete (those not already): the stamp, and each of their
    unseen tests opens its delay after it (a test written later takes its time from the stamp:
    pipeline/build.py::build_sealed). Returns the chapters stamped now."""
    when = when or now()
    stamp = when.isoformat(timespec="seconds")
    done: list[int] = []
    for cid in chapter_ids:
        if con.execute("UPDATE chapters SET study_completed_at = ? WHERE id = ? AND study_completed_at IS NULL", [stamp, cid]).rowcount:
            done.append(cid)
            for t in con.execute("SELECT id, delay_days FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [cid]).fetchall():
                con.execute("UPDATE sealed_tests SET available_at = ? WHERE id = ?", [(when + timedelta(days=t["delay_days"] or 0)).isoformat(timespec="seconds"), t["id"]])
    return done


def complete_chapter(db: DB, chapter_id: int) -> None:
    with db.tx() as con:
        complete_chapters(con, [chapter_id])


def practised(con: sqlite3.Connection, node_ids: list[int]) -> set[int]:
    """Concepts the learner has practice history on: an answer on one of their questions (sealed
    and placement questions aside), or a learning event that is not the placement quiz's, a sealed
    test's or a "not known" mark."""
    from ..diagnostic.scope import NOT_STUDY_SQL

    if not node_ids:
        return set()
    _fill(con, "_m_nodes", node_ids)
    out = set(_ids(con, f"SELECT DISTINCT node_id FROM learner_events WHERE node_id IN (SELECT id FROM _m_nodes) AND source NOT IN {NOT_STUDY_SQL}"))
    out |= set(
        _ids(
            con,
            """SELECT DISTINCT i.node_id FROM attempts a JOIN items i ON i.id = a.item_id
               WHERE i.node_id IN (SELECT id FROM _m_nodes) AND i.sealed = 0 AND i.role != 'diagnostic' AND a.phase != 'diagnostic'""",
        )
    )
    return out


def _test_delays(db: DB, chapter_id: int) -> list[int]:
    rows = db.all("SELECT delay_days FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [chapter_id])
    return [int(r["delay_days"] or 0) for r in rows] or [int(d) for d in (get_settings().sealed_delays_days or [7])]


# ---------------------------------------------------------------------- mark read


@dataclass
class _Scope:
    whole: list[int] = field(default_factory=list)  # whole chapters
    units: list[int] = field(default_factory=list)  # sections asked for one by one
    left_out: list[int] = field(default_factory=list)  # running experiment's chapters


def _scope(db: DB, book_id: int, chapter_ids: list[int] | None, unit_ids: list[int] | None) -> _Scope:
    """Whole chapters or sections, never both; a running experiment's chapters left out (409 when
    nothing else is left)."""
    if (chapter_ids is None) == (unit_ids is None):
        raise MarkError("Give chapter_ids or unit_ids (one of them).")
    out = _Scope()
    sections: list[Any] = []
    if unit_ids is not None:
        ids = list(dict.fromkeys(int(u) for u in unit_ids))
        if not ids:
            raise MarkError("Choose at least one section.")
        sections = db.all(f"SELECT id, chapter_id, book_id FROM reader_units WHERE id IN ({_marks(ids)}) ORDER BY chapter_id, ord", ids)
        if len(sections) != len(ids) or any(u["book_id"] != book_id for u in sections):
            raise MarkError("section not found in this book", 404)
        chapters: list[int] = []
    else:
        chapters = _check_chapters(db, book_id, chapter_ids or [])
    running = in_experiment(db, book_id)
    out.left_out = list(dict.fromkeys([c for c in chapters if c in running] + [u["chapter_id"] for u in sections if u["chapter_id"] in running]))
    out.whole = [c for c in chapters if c not in running]
    out.units = [u["id"] for u in sections if u["chapter_id"] not in running]
    if out.left_out and not out.whole and not out.units:
        _refuse_experiment(db, out.left_out)
    return out


def _chapters_of(db_or_con, unit_ids: list[int]) -> list[int]:
    if not unit_ids:
        return []
    sql = f"SELECT DISTINCT chapter_id FROM reader_units WHERE id IN ({_marks(unit_ids)})"
    if isinstance(db_or_con, sqlite3.Connection):
        return _ids(db_or_con, sql, unit_ids)
    return [r["chapter_id"] for r in db_or_con.all(sql, unit_ids)]


def _all_read(db_or_con, chapter_id: int, also: set[int] | None = None) -> bool:
    """Every unit of the chapter is read (counting `also` as read); False for one with no units."""
    also = also or set()
    sql, args = "SELECT id, read_at FROM reader_units WHERE chapter_id = ?", [chapter_id]
    rows = db_or_con.execute(sql, args).fetchall() if isinstance(db_or_con, sqlite3.Connection) else db_or_con.all(sql, args)
    return bool(rows) and all(r["read_at"] is not None or r["id"] in also for r in rows)


def complete_if_read(con: sqlite3.Connection, chapter_ids: list[int]) -> list[int]:
    """A Study book's chapter whose every unit is read has its reading marked complete
    (`complete_chapters`): reading its last section in the Reader, or marking it read, does what
    "Mark reading complete" did. Not in a Read-only book, nor for a plain chapter or one of a
    running self-experiment, whose arm decides when its reading is complete. Returns those stamped."""
    done: list[int] = []
    for cid in chapter_ids:
        row = con.execute("SELECT b.mode, c.study_completed_at FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [cid]).fetchone()
        if row is None or row["mode"] == "read" or row["study_completed_at"] is not None or not _all_read(con, cid):
            continue
        in_arm = con.execute(
            "SELECT 1 FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id WHERE e.status = 'registered' AND u.condition IS NOT NULL AND u.chapter_id = ?", [cid]
        ).fetchone()
        if in_arm is None:
            done += complete_chapters(con, [cid])
    return done


def mark_read(db: DB, book_id: int, chapter_ids: list[int] | None = None, unit_ids: list[int] | None = None, dry_run: bool = False) -> dict:
    """Mark sections read: whole chapters (`chapter_ids`) or sections (`unit_ids`). Sections are
    marked now; chapters not yet cut into sections are returned in `to_prepare` for a job to cut
    and mark. The report says what is (or, for a dry run, would be) done; see docs/api.md."""
    book = _check_book(db, book_id)
    study = book["mode"] != "read"
    sc = _scope(db, book_id, chapter_ids, unit_ids)
    units = _units_of(db, sc.whole)
    cut = {u["chapter_id"] for u in units}
    to_prepare = [c for c in sc.whole if c not in cut]
    whole_cut = [c for c in sc.whole if c in cut]
    scope_units = [u["id"] for u in units] + sc.units
    unread = [r["id"] for r in db.all(f"SELECT id FROM reader_units WHERE id IN ({_marks(scope_units)}) AND read_at IS NULL", scope_units)] if scope_units else []
    touched = list(dict.fromkeys([*whole_cut, *_chapters_of(db, sc.units)]))

    # The concepts that count as studied: those anchored to the sections, and in a Study book
    # every concept of a whole chapter (of the chapters still to be cut, those already found).
    concepts = set(_anchored(db, scope_units)) | (set(_chapter_concepts(db, sc.whole)) if study else set())
    marks = _marks(sorted(concepts))
    new = [r["id"] for r in db.all(f"SELECT id FROM nodes WHERE id IN ({marks}) AND studied_at IS NULL", sorted(concepts))] if concepts else []
    no_practice = [
        r["id"] for r in db.all(f"SELECT n.id FROM nodes n WHERE n.id IN ({marks}) AND NOT EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'variant')", sorted(concepts))
    ] if concepts else []  # fmt: skip
    unmapped = [c for c in to_prepare if ahead.nodes_to_extract(db, c)] if study else []
    report: dict[str, Any] = {
        "book_id": book_id,
        "mode": book["mode"],
        "dry_run": dry_run,
        "sections": len(unread),
        "already_read": len(scope_units) - len(unread),
        "to_prepare": [_chapter_ref(db, c) for c in to_prepare],
        "concepts": len(new) if study else 0,
        "unmapped": [_chapter_ref(db, c) for c in unmapped],
        "completed": [],
        "practice": {"concepts": 0, "chapters": 0, "minutes": 0},
        "placement_check": False,
        "left_out": [_chapter_ref(db, c) for c in sc.left_out],
        "job_id": None,
        "prepare_job_id": None,
    }
    if study:
        # Chapters whose every section is read once these are: their reading is complete.
        now_read = set(scope_units)
        complete = [c for c in touched if db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [c]) is None and _all_read(db, c, now_read)]
        complete += [c for c in to_prepare if db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [c]) is None]
        report["completed"] = [{**_chapter_ref(db, c), "test_days": _test_delays(db, c)} for c in complete]
        # Chapters whose practice is still to be written: concepts with none, the once-only
        # material of a chapter read (its unseen tests, its exercises as practice), or a chapter
        # not cut yet whose concepts are still to be found.
        need = {db.val("SELECT chapter_id FROM nodes WHERE id = ?", [n]) for n in no_practice}
        need |= {c for c in touched if ahead.chapter_material_missing(db, c, placement=False)}
        need |= set(unmapped)
        need |= {c for c in to_prepare if c not in unmapped and _chapter_concepts(db, [c]) and ahead.chapter_material_missing(db, c, placement=False)}
        report["practice"] = {"concepts": len(no_practice), "chapters": len(need), "minutes": PRACTICE_MINUTES_PER_CHAPTER * len(need)}
        # Concepts newly marked read in a chapter the placement quiz may cover: a short placement
        # check is offered once their placement questions are written (diagnostic/scope.py).
        from ..diagnostic import scope as dscope

        eligible = set(dscope.eligible_chapter_ids(db, book_id))
        marked_in = {db.val("SELECT chapter_id FROM nodes WHERE id = ?", [n]) for n in new} | set(unmapped)
        report["placement_check"] = bool(marked_in & eligible)
    if dry_run:
        return report
    _apply(db, book_id, whole_cut, scope_units, study)
    return report


def _apply(db: DB, book_id: int, whole: list[int], unit_ids: list[int], study: bool) -> None:
    """Sections read (as `reading.mark_read` with no time), their anchored concepts studied, in a
    Study book each whole chapter's every concept studied, and every chapter now read through
    complete (`complete_if_read`)."""
    stamp = now().isoformat(timespec="seconds")
    with db.tx() as con:
        if unit_ids:
            con.execute(f"UPDATE reader_units SET read_at = COALESCE(read_at, ?) WHERE id IN ({_marks(unit_ids)})", [stamp, *unit_ids])
        concepts = set(_anchored(con, unit_ids)) | (set(_chapter_concepts(con, whole)) if study else set())
        if concepts:
            ids = sorted(concepts)
            # Marked, not read here: the placement check may say what is known (diagnostic/scope.py).
            con.execute(f"UPDATE nodes SET marked_read_at = ? WHERE id IN ({_marks(ids)}) AND studied_at IS NULL", [stamp, *ids])
            con.execute(f"UPDATE nodes SET studied_at = COALESCE(studied_at, ?) WHERE id IN ({_marks(ids)})", [stamp, *ids])
        if study:
            complete_if_read(con, list(dict.fromkeys([*whole, *_chapters_of(con, unit_ids)])))


def mark_whole(db: DB, book_id: int, chapter_ids: list[int]) -> int:
    """Mark these chapters read whole, as `mark_read` does (the `mark_read` job, once it has cut
    them into sections). A chapter that a running experiment has taken meanwhile is left alone.
    Returns the sections marked."""
    running = in_experiment(db, book_id)
    chapters = [c for c in chapter_ids if c not in running]
    units = _units_of(db, chapters)
    _apply(db, book_id, chapters, [u["id"] for u in units], not ahead.read_only(db, book_id))
    return sum(1 for u in units if u["read_at"] is None)


# ---------------------------------------------------------------------- mark unread


def mark_unread(db: DB, book_id: int, chapter_ids: list[int] | None = None, unit_ids: list[int] | None = None, dry_run: bool = False) -> dict:
    """Mark sections unread: whole chapters (`chapter_ids`) or sections (`unit_ids`). See the
    module's docstring for what goes and what stays; the report is in docs/api.md."""
    book = _check_book(db, book_id)
    study = book["mode"] != "read"
    sc = _scope(db, book_id, chapter_ids, unit_ids)
    whole, left_out = sc.whole, sc.left_out
    units = [u["id"] for u in _units_of(db, whole)] + sc.units
    touched = list(dict.fromkeys([*whole, *_chapters_of(db, sc.units)]))

    def work(con: sqlite3.Connection) -> dict:
        out: dict[str, Any] = {"book_id": book_id, "mode": book["mode"], "dry_run": dry_run}
        _fill(con, "_m_units", units)
        out["sections"] = con.execute("UPDATE reader_units SET read_at = NULL WHERE id IN (SELECT id FROM _m_units) AND read_at IS NOT NULL").rowcount
        concepts = set(_anchored(con, units)) | (set(_chapter_concepts(con, whole)) if study else set())
        studied = _ids(con, f"SELECT id FROM nodes WHERE id IN ({_marks(sorted(concepts))}) AND studied_at IS NOT NULL", sorted(concepts)) if concepts else []
        kept = practised(con, studied)
        out_ = [n for n in studied if n not in kept]
        if out_:
            con.execute(f"UPDATE nodes SET studied_at = NULL, marked_read_at = NULL WHERE id IN ({_marks(out_)})", out_)
        out["concepts_out"], out["concepts_kept"] = (len(out_), len(kept)) if study else (0, 0)
        reopened: list[int] = []
        tests_kept: list[int] = []
        if study and touched:
            done = _ids(con, f"SELECT id FROM chapters WHERE id IN ({_marks(touched)}) AND study_completed_at IS NOT NULL", touched)
            taken = set(_ids(con, f"SELECT DISTINCT chapter_id FROM sealed_tests WHERE kind = 'chapter' AND taken_at IS NOT NULL AND chapter_id IN ({_marks(done)})", done)) if done else set()
            reopened = [c for c in done if c not in taken]
            tests_kept = [c for c in done if c in taken]
            reopen_chapters(con, reopened)
        out["reopened"] = reopened
        out["tests_kept"] = tests_kept
        return out

    out = in_transaction(db, work, dry_run)
    out["reopened"] = [_chapter_ref(db, c) for c in out["reopened"]]
    out["tests_kept"] = [_chapter_ref(db, c) for c in out["tests_kept"]]
    out["left_out"] = [_chapter_ref(db, c) for c in left_out]
    return out
