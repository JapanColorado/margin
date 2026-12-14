"""Which chapters the placement quiz may cover, and which of them are still to be placed.

A chapter never gets placement items, never appears in a placement quiz and is never offered
one when it is front or back matter.

`BookScope` gathers what the book and chapter views need in a few queries, so listing a book
does not repeat them per chapter.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from ..db import DB
from ..ingest.pdf import is_front_or_back_matter
from ..util import jload

# Learner events that are not study: a placement result, a profile prior (older databases), a sealed test, and the
# learner marking a placed concept as not known.
NOT_STUDY_SQL = "('diagnostic', 'prior', 'sealed', 'unknown')"
ACTIVE_JOB_SQL = "('queued', 'running', 'paused')"
# Learner events that show what a concept is, beside the placement quiz's: any answer on it (in
# the Reader or Practice) or the learner's own "not known" mark.
EVIDENCE_SQL = "('diagnostic', 'prior', 'sealed')"
# A concept marked read (not read here) that nothing has shown known or not known yet: what a
# placement check after Mark read places. `n` is the nodes row.
UNPROVEN_MARKED_SQL = f"""(n.marked_read_at IS NOT NULL AND n.studied_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id AND e.source NOT IN {EVIDENCE_SQL}))"""
# A placement check after Mark read asks at most this many questions per chapter (and never more
# than the quiz's own limit, diagnostic.max_items).
CHECK_ITEMS_PER_CHAPTER = 8


def excluded_chapters(db: DB, book_id: int) -> dict[int, str]:
    """{chapter id: why the placement quiz must leave it alone}: "matter" (front or back matter)."""
    return {c["id"]: "matter" for c in db.all("SELECT id, title FROM chapters WHERE book_id = ?", [book_id]) if is_front_or_back_matter(c["title"])}


def eligible_chapter_ids(db: DB, book_id: int) -> list[int]:
    """Chapters the placement quiz may cover, in book order."""
    excluded = excluded_chapters(db, book_id)
    return [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]) if r["id"] not in excluded]


def job_active(db: DB, book_id: int, kind: str) -> bool:
    return db.val(f"SELECT COUNT(*) FROM jobs WHERE book_id = ? AND kind = ? AND status IN {ACTIVE_JOB_SQL}", [book_id, kind], 0) > 0


def chapters_with_items(db: DB, book_id: int, before: str | None = None) -> set[int]:
    """Chapters with at least one verified placement item on an active concept (created at or
    before `before`, when given)."""
    sql = """SELECT DISTINCT n.chapter_id FROM items i JOIN nodes n ON n.id = i.node_id
             WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active'"""
    args: list = [book_id]
    if before:
        sql += " AND i.created_at <= ?"
        args.append(before)
    return {r["chapter_id"] for r in db.all(sql, args)}


def run_covered(db: DB, run) -> set[int]:
    """The chapters a finished run placed. Runs from before this was recorded count as covering
    every chapter that had placement items when they finished."""
    s = jload(run["summary"], {})
    if s.get("covered_chapter_ids") is not None:
        return {int(c) for c in s["covered_chapter_ids"]}
    return chapters_with_items(db, run["book_id"], run["finished_at"])


def covered_chapter_ids(db: DB, book_id: int) -> set[int]:
    out: set[int] = set()
    for run in db.all("SELECT * FROM diagnostic_runs WHERE book_id = ? AND status = 'finished'", [book_id]):
        out |= run_covered(db, run)
    return out


def studied_chapter_ids(db: DB, book_id: int) -> set[int]:
    rows = db.all(
        f"""SELECT DISTINCT n.chapter_id FROM learner_events e JOIN nodes n ON n.id = e.node_id
            WHERE e.book_id = ? AND e.source NOT IN {NOT_STUDY_SQL}""",
        [book_id],
    )
    return {r["chapter_id"] for r in rows}


@dataclass
class BookScope:
    book_id: int
    excluded: dict[int, str] = field(default_factory=dict)  # chapter id -> "matter"
    covered_nodes: dict[int, int] = field(default_factory=dict)  # chapter id -> concepts with a verified placement item
    covered: set[int] = field(default_factory=set)  # chapters placed by a finished quiz
    taken: bool = False
    bank_job: bool = False
    topup: list[int] = field(default_factory=list)  # see topup_chapter_ids
    check: list[int] = field(default_factory=list)  # see check_chapter_ids


def book_scope(db: DB, book_id: int) -> BookScope:
    sc = BookScope(book_id=book_id, excluded=excluded_chapters(db, book_id))
    for r in db.all(
        """SELECT n.chapter_id, COUNT(DISTINCT n.id) AS k FROM items i JOIN nodes n ON n.id = i.node_id
           WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active' GROUP BY n.chapter_id""",
        [book_id],
    ):
        sc.covered_nodes[r["chapter_id"]] = r["k"]
    sc.taken = db.val("SELECT COUNT(*) FROM diagnostic_runs WHERE book_id = ? AND status = 'finished'", [book_id], 0) > 0
    sc.covered = covered_chapter_ids(db, book_id) if sc.taken else set()
    sc.bank_job = job_active(db, book_id, "diagnostic_bank")
    sc.check = check_chapter_ids(db, book_id, sc)
    sc.topup = [c for c in topup_chapter_ids(db, book_id, sc) if c not in sc.check]
    return sc


def topup_chapter_ids(db: DB, book_id: int, sc: BookScope | None = None) -> list[int]:
    """Chapters to offer a short top-up quiz for: the quiz was taken, these chapters have
    placement items now, no finished quiz covered them, nothing in them has been studied, and
    no job is still writing their items."""
    sc = sc or book_scope(db, book_id)
    if not sc.taken:
        return []
    studied = studied_chapter_ids(db, book_id)
    out = []
    for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]):
        c = r["id"]
        if c in sc.excluded or not sc.covered_nodes.get(c) or c in sc.covered or c in studied:
            continue
        if sc.bank_job:
            continue
        out.append(c)
    return out


def check_chapter_ids(db: DB, book_id: int, sc: BookScope | None = None) -> list[int]:
    """Chapters to offer a placement check for after Mark read: concepts of them were marked read
    and nothing has shown yet whether they are known (`UNPROVEN_MARKED_SQL`), every one of those
    has its placement items (or has been given up on, `pipeline.build.placement_need`), and no
    quiz covering the chapter has finished since it was marked. Not for a chapter the quiz must
    leave alone (front or back matter), nor while the quiz's own job may still write items."""
    from ..config import get_settings

    sc = sc or book_scope(db, book_id)
    if sc.bank_job:
        return []
    per_node = max(1, get_settings().diag_items_per_node)
    rows = db.all(
        f"""SELECT n.chapter_id, MAX(n.marked_read_at) AS marked,
                   SUM(CASE WHEN EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'diagnostic' AND i.status = 'verified') THEN 1 ELSE 0 END) AS covered,
                   SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'diagnostic' AND i.status = 'verified')
                             AND (SELECT COUNT(*) FROM items i WHERE i.node_id = n.id AND i.role = 'diagnostic' AND i.status = 'rejected') < ? THEN 1 ELSE 0 END) AS pending
            FROM nodes n WHERE n.book_id = ? AND n.status = 'active' AND {UNPROVEN_MARKED_SQL}
            GROUP BY n.chapter_id""",
        [2 * per_node, book_id],
    )
    if not rows:
        return []
    placed_at: dict[int, str] = {}
    for run in db.all("SELECT * FROM diagnostic_runs WHERE book_id = ? AND status = 'finished'", [book_id]):
        for c in run_covered(db, run):
            placed_at[c] = max(placed_at.get(c, ""), run["finished_at"] or "")
    want = {r["chapter_id"]: r for r in rows if r["covered"] and not r["pending"] and placed_at.get(r["chapter_id"], "") < r["marked"]}
    order = [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]
    return [c for c in order if c in want and c not in sc.excluded]
