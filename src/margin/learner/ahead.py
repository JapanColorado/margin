"""Generation just ahead of reading (docs/margin-plan.md 5.5), and the book's mode.

A Study book's material is written a section or two ahead of the reader, not a chapter or a few
days in advance. The reading position is the unit opened last (`reader_units.opened_at`). The
"prepare" job (pipeline/build.py) then writes, where it is missing, for the next units after it
(`prepare.ahead_units`, two by default), and for the unit being read itself if it was opened
before its questions were written:

  text     the chapter's pages, concepts and units (pages that were only cleaned locally are
           transcribed first), when a target falls in a chapter not yet cut into units
  units    each target unit laid out with its stops (pipeline/reader.layout_unit)
  pools    practice pools for the target units' concepts that have none: variants with the
           tempting wrong answer, and review stock, all verified
  chapter  once per chapter, when a unit of it is first opened: unseen-test forms, the
           end-of-chapter exercises not held out turned into practice, placement items

Everything is decided from what is missing, never from a chapter's number or how it was built:
a chapter prepared in full long ago has nothing missing, and one with units but no practice
pool gets its pools as reading approaches it. A concept already read whose practice was never
written (its section was read before it was laid out, or in a reading-only chapter of an
experiment since withdrawn) gets its pool too.

A **plain** chapter gets none of the authoring: its units are shown without stops, and nothing
is written for it but its text. Every chapter of a **Read only** book (`books.mode = 'read'`) is
plain, its units cut without a model; its only model calls are transcribing pages whose text
layer cannot be trusted (`limits.transcribe`) and finding chapters in a PDF without bookmarks.
The self-experiment (experiment.py) decides per chapter: a running experiment's reading-only
chapters are plain in a Study book, and its Margin chapters are not plain in a Read-only one.
`plain_chapter` is the one question asked per chapter, `plain_chapters` the same for a book.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..config import get_settings
from ..db import DB
from ..ingest.pdf import is_front_or_back_matter
from ..util import now_iso

MODES = ("study", "read")


# ---------------------------------------------------------------------- modes


def book_mode(db: DB, book_id: int) -> str:
    return db.val("SELECT mode FROM books WHERE id = ?", [book_id], "study")


def read_only(db: DB, book_id: int) -> bool:
    return book_mode(db, book_id) == "read"


def plain_chapter(db: DB, chapter_id: int) -> bool:
    """This chapter is read without stops, its concepts are not practised, and nothing is written
    for it but its text: its book is Read only (unless a running experiment gives the chapter to
    Margin), or a running experiment gives it to reading only."""
    from ..experiment import arm

    mode = db.val("SELECT b.mode FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [chapter_id], "study")
    a = arm(db, chapter_id)
    return a != "margin" if mode == "read" else a == "baseline"


def plain_chapters(db: DB, book_id: int) -> set[int]:
    """The book's plain chapters (see plain_chapter)."""
    from ..experiment import arms

    a = arms(db, book_id)
    if read_only(db, book_id):
        return {r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ?", [book_id])} - {c for c, x in a.items() if x == "margin"}
    return {c for c, x in a.items() if x == "baseline"}


# ---------------------------------------------------------------------- the reading position


def open_unit(db: DB, unit_id: int) -> None:
    """The unit has been opened in the Reader: it is now the book's reading position."""
    db.run("UPDATE reader_units SET opened_at = ? WHERE id = ?", [now_iso(), unit_id])


def position(db: DB, book_id: int) -> Any | None:
    """The unit opened last, or None when none has been opened."""
    return db.one("SELECT * FROM reader_units WHERE book_id = ? AND opened_at IS NOT NULL ORDER BY opened_at DESC, id DESC LIMIT 1", [book_id])


def last_read_at(db: DB, book_id: int) -> str | None:
    """When the book was last read (the Library lists books by it): the latest of a section opened
    or finished in the Reader, a note written on it (not one of Margin's misprint notes), and a message sent in a chat on its text (not
    one started beside a card or problem in Practice). Notes and chats brought over from Study
    Reader keep their own times, so its books are placed by when they were last used there. None
    for a book never opened."""
    return db.val(
        """SELECT MAX(t) FROM (
             SELECT MAX(opened_at) AS t FROM reader_units WHERE book_id = ?
             UNION ALL SELECT MAX(read_at) FROM reader_units WHERE book_id = ?
             UNION ALL SELECT MAX(updated_at) FROM notes WHERE book_id = ?
                       AND NOT (COALESCE(source_ref, '') LIKE 'typo:%' AND updated_at = created_at)
             UNION ALL SELECT MAX(m.created_at) FROM messages m JOIN chats c ON c.id = m.chat_id
                       WHERE c.book_id = ? AND c.card_id IS NULL AND c.item_id IS NULL AND m.role = 'user'
           )""",
        [book_id] * 4,
    )


def chapters_in_order(db: DB, book_id: int) -> list[Any]:
    """The book's chapters in reading order, front and back matter left out."""
    return [c for c in db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord, id", [book_id]) if not is_front_or_back_matter(c["title"])]


def _units(db: DB, chapter_id: int) -> list[Any]:
    return db.all("SELECT id, ord, status, read_at, opened_at FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])


def units_to_write(db: DB, chapter_id: int, plain: bool) -> bool:
    """The chapter must be (re)cut into units before its units can be targeted: it has none, or
    (a Study chapter) none of them has been laid out, read or opened and its pages have not yet
    been made ready for reading (pipeline/reader.prepare_units)."""
    rows = _units(db, chapter_id)
    if not rows:
        return True
    if plain:
        return False
    if any(r["status"] == "ready" or r["read_at"] or r["opened_at"] for r in rows):
        return False
    return not db.kv_get(f"reader:text:{chapter_id}")


def nodes_to_extract(db: DB, chapter_id: int) -> bool:
    """A Study chapter whose concepts have not been extracted yet (one whose extraction found
    nothing, or that has no text, is not tried again)."""
    if db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [chapter_id], 0):
        return False
    return db.val("SELECT graph_status FROM chapters WHERE id = ?", [chapter_id]) not in ("ready", "error")


@dataclass
class Targets:
    units: list[int] = field(default_factory=list)  # unit ids to have ready, in reading order
    text: list[int] = field(default_factory=list)  # chapters to cut into units (or give concepts) first


def _walk(db: DB, book_id: int, after: Any | None, n: int, plain: bool, out: Targets) -> None:
    """The next n unread units after `after` (a unit row; None: from the book's start), in book
    order across chapters. A chapter that must be cut into units first ends the walk: its units
    are not known until then."""
    chapters = chapters_in_order(db, book_id)
    if after is not None:
        at = db.val("SELECT ord FROM chapters WHERE id = ?", [after["chapter_id"]], 0)
        chapters = [c for c in chapters if c["id"] == after["chapter_id"] or c["ord"] > at]
    taken = 0
    for ch in chapters:
        own = after is not None and ch["id"] == after["chapter_id"]
        if not own and units_to_write(db, ch["id"], plain):
            if ch["id"] not in out.text:
                out.text.append(ch["id"])
            return
        if not plain and nodes_to_extract(db, ch["id"]) and ch["id"] not in out.text:
            out.text.append(ch["id"])
        for u in _units(db, ch["id"]):
            if own and u["ord"] <= after["ord"]:
                continue
            if u["read_at"] is not None:
                continue
            if u["id"] not in out.units:
                out.units.append(u["id"])
            taken += 1
            if taken >= n:
                return


def targets(db: DB, book_id: int, start: int | None = None) -> Targets:
    """What should be ready for reading soon: the unit being read (the one opened last) if it is
    unread, and the `prepare.ahead_units` unread units after it; with `start` (the unit Today
    offers next, or the one Prepare now was pressed on), that unit and the one after it too. With
    nothing opened and no `start`, reading starts where Today's "Continue reading" would open."""
    n = max(1, get_settings().prepare_ahead_units)
    plain = read_only(db, book_id)
    out = Targets()
    pos = position(db, book_id)
    if start is None and pos is None:
        first = (None if plain else study_start(db, book_id)) or resume_unit(db, book_id)
        if first is None:
            _walk(db, book_id, None, n, plain, out)
            return out
        start = first["id"]
    if start is not None:
        u = db.one("SELECT * FROM reader_units WHERE id = ? AND book_id = ?", [start, book_id])
        if u is not None:
            if u["read_at"] is None:
                out.units.append(u["id"])
            if not plain and nodes_to_extract(db, u["chapter_id"]) and u["chapter_id"] not in out.text:
                out.text.append(u["chapter_id"])
            _walk(db, book_id, u, 1 if pos is not None else n, plain, out)
    if pos is not None:
        if pos["read_at"] is None and pos["id"] not in out.units:
            out.units.insert(0, pos["id"])
        if not plain and nodes_to_extract(db, pos["chapter_id"]) and pos["chapter_id"] not in out.text:
            out.text.append(pos["chapter_id"])
        _walk(db, book_id, pos, n, plain, out)
    return out


def study_start(db: DB, book_id: int) -> Any | None:
    """The unit Today's "Continue reading" opens in a Study book (learner/reading.py): the earliest
    unit that introduces a concept on the learning frontier."""
    from . import model as lm
    from . import plan as plan_mod
    from . import reading, scheduler

    g = scheduler.load_graph(db, book_id)
    if not g.nodes:
        return None
    states = lm.states_for_book(db, book_id)
    path = plan_mod.path_set(db, book_id, g)
    learn = [c.node_id for c in scheduler.candidates(db, book_id, None, path, g, states) if c.kind == "learn" and c.ready]
    units = reading.next_units(db, g, states, learn, path=path)
    return db.one("SELECT * FROM reader_units WHERE id = ?", [units[0]["id"]]) if units else None


def _start_chapter(db: DB, book_id: int, chapters: list[Any]) -> Any:
    """The chapter reading starts in with nothing opened: the one holding the page last open in
    another app (book_imports.last_page), else the book's first."""
    page = db.val("SELECT last_page FROM book_imports WHERE book_id = ? AND last_page IS NOT NULL ORDER BY id LIMIT 1", [book_id])
    return next((c for c in chapters if page is not None and c["page_start"] <= page <= c["page_end"]), chapters[0])


def first_unread(db: DB, book_id: int, after: Any | None = None, chapter_id: int | None = None) -> tuple[Any | None, int | None]:
    """The first unread unit in book order after the unit `after` (else from the start of chapter
    `chapter_id`, else of the book), passing over sections already read, whole chapters marked
    read included: (unit row, its chapter). A chapter not cut into units yet ends the walk: (None,
    that chapter). (None, None) when everything from there on has been read."""
    chapters = chapters_in_order(db, book_id)
    if after is not None:
        at = db.val("SELECT ord FROM chapters WHERE id = ?", [after["chapter_id"]], 0)
        chapters = [c for c in chapters if c["id"] == after["chapter_id"] or c["ord"] > at]
    elif chapter_id is not None:
        at = db.val("SELECT ord FROM chapters WHERE id = ?", [chapter_id], 0)
        chapters = [c for c in chapters if c["id"] == chapter_id or c["ord"] > at]
    for ch in chapters:
        rows = _units(db, ch["id"])
        if not rows:
            return None, ch["id"]
        for u in rows:
            if after is not None and ch["id"] == after["chapter_id"] and u["ord"] <= after["ord"]:
                continue
            if u["read_at"] is None:
                return db.one("SELECT * FROM reader_units WHERE id = ?", [u["id"]]), ch["id"]
    return None, None


def resume_unit(db: DB, book_id: int) -> Any | None:
    """Where reading picks up with nothing opened yet: the first unread unit from the chapter that
    holds the page last open in another app (book_imports.last_page), else from the book's start,
    passing over sections already read (or marked read). None when the chapter it reaches has no
    units yet."""
    chapters = chapters_in_order(db, book_id)
    if not chapters:
        return None
    return first_unread(db, book_id, chapter_id=_start_chapter(db, book_id, chapters)["id"])[0]


def resume_chapter(db: DB, book_id: int) -> int | None:
    """The chapter reading continues in: the reading position's, else the one `resume_unit` starts in."""
    pos = position(db, book_id)
    if pos is not None:
        return pos["chapter_id"]
    chapters = chapters_in_order(db, book_id)
    if not chapters:
        return None
    return _start_chapter(db, book_id, chapters)["id"]


def resume(db: DB, book_id: int) -> dict:
    """Where "Continue reading" on the book's page and in the Library goes: {"chapter_id",
    "unit_id"}. The unit being read (opened last) while it is unread; once it is read, the next
    unread unit after it (sections marked read are passed over), or the chapter after it when that
    chapter is not cut into units yet. With nothing opened, the chapter reading starts in, or the
    first after it not wholly read, with no unit. Everything read: where reading stopped."""
    pos = position(db, book_id)
    if pos is not None:
        if pos["read_at"] is None:
            return {"chapter_id": pos["chapter_id"], "unit_id": pos["id"]}
        u, ch = first_unread(db, book_id, after=pos)
        if u is not None:
            return {"chapter_id": u["chapter_id"], "unit_id": u["id"]}
        if ch is not None:
            return {"chapter_id": ch, "unit_id": None}
        return {"chapter_id": pos["chapter_id"], "unit_id": pos["id"]}
    start = resume_chapter(db, book_id)
    if start is None:
        return {"chapter_id": None, "unit_id": None}
    _u, ch = first_unread(db, book_id, chapter_id=start)
    return {"chapter_id": ch or start, "unit_id": None}


def next_plain(db: DB, book_id: int) -> Any | None:
    """What "Continue reading" opens in a Read-only book: the unit being read if it is unread,
    else the next unread unit after it in book order, passing over sections already read (None
    when the chapter it reaches has no units yet); with nothing opened, `resume_unit`."""
    pos = position(db, book_id)
    if pos is None:
        return resume_unit(db, book_id)
    if pos["read_at"] is None:
        return pos
    return first_unread(db, book_id, after=pos)[0]


# ---------------------------------------------------------------------- what is missing


def pools_missing(db: DB, unit_ids: list[int]) -> list[int]:
    """Concepts introduced in these units that have never had practice written (no variant at all,
    verified or not: a concept whose problems were all turned down is not tried again here).
    Units of plain chapters have none to write."""
    if not unit_ids:
        return []
    marks = ",".join("?" * len(unit_ids))
    rows = db.all(
        f"""SELECT a.node_id, u.book_id, u.chapter_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id JOIN reader_units u ON u.id = a.unit_id
            WHERE a.unit_id IN ({marks}) AND n.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'variant')
            ORDER BY u.chapter_id, u.ord, a.after_block, n.ord""",
        unit_ids,
    )
    plain: set[int] = set().union(*(plain_chapters(db, b) for b in {r["book_id"] for r in rows}))
    return list(dict.fromkeys(r["node_id"] for r in rows if r["chapter_id"] not in plain))


def met_without_pool(db: DB, book_id: int) -> list[int]:
    """Concepts already read (or otherwise studied) whose practice has never been written: a
    section read before its questions were, or a reading-only chapter of an experiment since
    withdrawn. Plain chapters left out."""
    plain = plain_chapters(db, book_id)
    rows = db.all(
        """SELECT n.id, n.chapter_id FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' AND n.studied_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'variant')
           ORDER BY c.ord, n.ord, n.id""",
        [book_id],
    )
    return [r["id"] for r in rows if r["chapter_id"] not in plain]


def pools_needed(db: DB, book_id: int, unit_ids: list[int]) -> list[int]:
    """The concepts whose practice pools the prepare job writes: those the next units introduce,
    then those already read without one."""
    return list(dict.fromkeys([*pools_missing(db, unit_ids), *met_without_pool(db, book_id)]))


def placement_wanted(db: DB, chapter_id: int) -> bool:
    """The placement quiz may cover this chapter and something in it is still to be learned: a
    chapter whose every concept has been studied (read, or marked read) needs no placement items."""
    from ..diagnostic import scope

    book_id = db.val("SELECT book_id FROM chapters WHERE id = ?", [chapter_id])
    if chapter_id not in set(scope.eligible_chapter_ids(db, book_id)):
        return False
    return bool(db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active' AND studied_at IS NULL", [chapter_id], 0))


def chapter_material_missing(db: DB, chapter_id: int, placement: bool = True) -> bool:
    """A chapter's once-only material is missing: its unseen-test forms, its exercises turned
    into practice, or (where the placement quiz may cover it and something in it is still to be
    learned: `placement_wanted`) placement items. `placement`: count the placement items too."""
    if not db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [chapter_id], 0):
        return False
    if not db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0):
        return True
    if db.kv_get(f"exercise_practice:{chapter_id}") is None:
        return True
    if not placement or not placement_wanted(db, chapter_id):
        return False
    from ..pipeline.build import placement_need

    per_node = max(1, get_settings().diag_items_per_node)
    return any(placement_need(db, n["id"], per_node) is not None for n in db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active'", [chapter_id]))


def opened_chapters(db: DB, book_id: int) -> list[int]:
    """Chapters reading has reached, in the order it first did: a unit of them opened in the
    Reader, or read (marked read without being opened, too)."""
    rows = db.all(
        """SELECT u.chapter_id, MIN(COALESCE(u.opened_at, u.read_at)) AS first FROM reader_units u
           WHERE u.book_id = ? AND (u.opened_at IS NOT NULL OR u.read_at IS NOT NULL) GROUP BY u.chapter_id ORDER BY first, u.chapter_id""",
        [book_id],
    )
    return [r["chapter_id"] for r in rows]


def study_units(db: DB, book_id: int, unit_ids: list[int]) -> list[int]:
    """These units, less those of plain chapters (nothing is laid out or written for them)."""
    if not unit_ids:
        return []
    plain = plain_chapters(db, book_id)
    if not plain:
        return list(unit_ids)
    marks = ",".join("?" * len(unit_ids))
    of = {r["id"]: r["chapter_id"] for r in db.all(f"SELECT id, chapter_id FROM reader_units WHERE id IN ({marks})", unit_ids)}
    return [u for u in unit_ids if of.get(u) not in plain]


def needs(db: DB, book_id: int, start: int | None = None) -> dict[str, list[int]]:
    """What the prepare job should write ahead of the reading: {"text": chapter ids, "units": unit
    ids to lay out, "pools": node ids, "chapter": chapter ids}. Plain chapters (all of a Read-only
    book's, an experiment's reading-only ones) only ever need text."""
    t = targets(db, book_id, start)
    units = study_units(db, book_id, t.units)
    plain = plain_chapters(db, book_id)
    marks = ",".join("?" * len(units)) or "NULL"
    laid = {r["id"] for r in db.all(f"SELECT id FROM reader_units WHERE id IN ({marks}) AND status = 'ready'", units)}
    chapters = [
        c for c in opened_chapters(db, book_id)
        if c not in plain and not is_front_or_back_matter(db.val("SELECT title FROM chapters WHERE id = ?", [c], "")) and chapter_material_missing(db, c)
    ]  # fmt: skip
    return {"text": t.text, "units": [u for u in units if u not in laid], "pools": pools_needed(db, book_id, units), "chapter": chapters}


def anything_needed(db: DB, book_id: int, start: int | None = None) -> bool:
    return any(needs(db, book_id, start).values())
