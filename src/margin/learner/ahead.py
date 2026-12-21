"""Generation just ahead of reading, and the book's mode.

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
  chapter  once per chapter, when a unit of it is first opened: unseen-test material, the
           end-of-chapter exercises not held out turned into practice, placement items

Everything is decided from what is missing, never from a chapter's number or how it was built:
a chapter prepared in full long ago has nothing missing, and one with units but no practice
pool gets its pools as reading approaches it. A concept already read whose practice was never
written (its section was read before it was laid out) gets its pool too.

A **plain** chapter gets none of the authoring: its units are shown without stops, and nothing
is written for it but its text. Every chapter of a **Read only** book (`books.mode = 'read'`) is
plain, its units cut without a model; its only model calls are transcribing pages whose text
layer cannot be trusted (`limits.transcribe`) and finding chapters in a PDF without bookmarks.
`plain_chapter` is the one question asked per chapter, `plain_chapters` the same for a book.

**The order of reading** is the map's, not the book's: a chapter opens once the
chapters it comes after on the map are read (`chapter_links`, `standing`), and "Continue reading"
goes on from the chapter read last into the chapters open (`reading_order`, `next_place`). The
targets above walk the same order.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterator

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
    for it but its text: its book is Read only."""
    return db.val("SELECT b.mode FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [chapter_id], "study") == "read"


def plain_chapters(db: DB, book_id: int) -> set[int]:
    """The book's plain chapters (see plain_chapter): all of a Read-only book's, none of a Study
    book's."""
    if read_only(db, book_id):
        return {r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ?", [book_id])}
    return set()


# ---------------------------------------------------------------------- the reading position


def open_unit(db: DB, unit_id: int, when: str | None = None) -> None:
    """The unit has been opened in the Reader: it is now the book's reading position. `when`: an
    opening on the device without a connection, synced later (api/offline_read.py), which never
    moves the time back, so an old opening does not move the position back either."""
    if when is None:
        db.run("UPDATE reader_units SET opened_at = ? WHERE id = ?", [now_iso(), unit_id])
    else:
        db.run("UPDATE reader_units SET opened_at = ? WHERE id = ? AND (opened_at IS NULL OR opened_at < ?)", [when, unit_id, when])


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


# ---------------------------------------------------------------------- the order of reading


def chapter_links(db: DB, book_id: int) -> dict[int, tuple[list[int], bool]]:
    """What each chapter comes after, by the concept map: {chapter id: (after, linked)} for every
    chapter in reading order (front and back matter left out). `linked`: `after` holds the map's
    arrows into the chapter, the ones the book view draws: of the earlier chapters some concept of
    it needs (an active prerequisite link), the two it needs most, counting only those it needs two
    or more links from when there are such, less one already reached through the other (A -> C is
    dropped when A -> B -> C is drawn). A chapter with no arrow (not mapped yet, or no link found)
    comes after the chapter before it, as the book view hangs it under that one (`linked` False;
    the first chapter comes after none); for a numbered chapter, the numbered one before it, so an
    unnumbered opening such as an "Introduction" holds back nothing. web/src/components/chapterLinks.ts draws these."""
    chapters = chapters_in_order(db, book_id)
    ids = [c["id"] for c in chapters]
    chapter_of = {r["id"]: r["chapter_id"] for r in db.all("SELECT id, chapter_id FROM nodes WHERE book_id = ? AND status = 'active'", [book_id])}
    weight: dict[tuple[int, int], int] = {}
    for e in db.all("SELECT src, dst FROM edges WHERE book_id = ? AND status = 'active' AND type = 'prerequisite'", [book_id]):
        a, b = chapter_of.get(e["src"]), chapter_of.get(e["dst"])
        if a is None or b is None or a == b:
            continue
        weight[(a, b)] = weight.get((a, b), 0) + 1
    # The book view's chapters: those with concepts, in reading order.
    mapped = [c for c in ids if c in set(chapter_of.values())]
    order = {c: i for i, c in enumerate(mapped)}
    main: dict[int, list[int]] = {}
    for c in mapped:
        earlier = sorted(((a, n) for (a, b), n in weight.items() if b == c and a in order and order[a] < order[c]), key=lambda x: (-x[1], order[x[0]]))
        strong = [x for x in earlier if x[1] >= 2]
        main[c] = [a for a, _ in (strong or earlier)[:2]]

    def reaches(start: int, target: int, skip_direct: bool, seen: set[int]) -> bool:
        for p in main.get(start, []):
            if p == target:
                if not skip_direct:
                    return True
                continue
            if p in seen:
                continue
            seen.add(p)
            if reaches(p, target, False, seen):
                return True
        return False

    drawn = {c: [p for p in main[c] if not reaches(c, p, True, set())] for c in mapped}
    out: dict[int, tuple[list[int], bool]] = {}
    numbered: int | None = None  # the last numbered chapter so far
    for i, c in enumerate(chapters):
        cid = c["id"]
        if drawn.get(cid):
            out[cid] = (drawn[cid], True)
        elif c["number"] is not None:
            # A numbered chapter follows the numbered one before it: an unnumbered opening (an
            # "Introduction", a preface the title check let through) holds nothing back.
            out[cid] = ([numbered] if numbered is not None else [], False)
        else:
            out[cid] = ([ids[i - 1]] if i > 0 else [], False)
        if c["number"] is not None:
            numbered = cid
    return out


def known_units(db: DB, book_id: int) -> set[int]:
    """Unread units of a Study book whose concepts are all known already (the placement quiz, or
    practice): reading passes over them, and they count as read for the order of reading. A unit
    that introduces no concept, or one of a plain chapter, is never known."""
    if read_only(db, book_id):
        return set()
    from . import model as lm

    rows = db.all(
        """SELECT a.unit_id, a.node_id, u.chapter_id FROM reader_anchors a JOIN reader_units u ON u.id = a.unit_id JOIN nodes n ON n.id = a.node_id
           WHERE u.book_id = ? AND u.read_at IS NULL AND n.status = 'active'""",
        [book_id],
    )
    if not rows:
        return set()
    plain = plain_chapters(db, book_id)
    states = lm.states_for_book(db, book_id)
    nodes: dict[int, list[int]] = {}
    for r in rows:
        if r["chapter_id"] not in plain:
            nodes.setdefault(r["unit_id"], []).append(r["node_id"])
    return {u for u, ns in nodes.items() if all(n in states and states[n].learned for n in ns)}


@dataclass
class Standing:
    """Where the book's reading stands, for the order of reading."""

    links: dict[int, tuple[list[int], bool]] | None  # None: a Read-only book, nothing waits
    finished: set[int]  # units read, or known already
    read: set[int]  # chapters read (see chapter_read)

    def after(self, chapter_id: int) -> list[int]:
        """The chapters this one comes after that are not read yet: it is open once there are none."""
        if self.links is None:
            return []
        return [c for c in self.links.get(chapter_id, ([], False))[0] if c not in self.read]


def standing(db: DB, book_id: int) -> Standing:
    """The book's chapters read, and what each waits for. A chapter is read when its reading is
    complete (chapters.study_completed_at), or it has units and every one is read or known."""
    finished = {r["id"] for r in db.all("SELECT id FROM reader_units WHERE book_id = ? AND read_at IS NOT NULL", [book_id])} | known_units(db, book_id)
    units: dict[int, list[int]] = {}
    for r in db.all("SELECT id, chapter_id FROM reader_units WHERE book_id = ?", [book_id]):
        units.setdefault(r["chapter_id"], []).append(r["id"])
    read = {c["id"] for c in db.all("SELECT id FROM chapters WHERE book_id = ? AND study_completed_at IS NOT NULL", [book_id])}
    read |= {c for c, us in units.items() if all(u in finished for u in us)}
    return Standing(None if read_only(db, book_id) else chapter_links(db, book_id), finished, read)


def _start_chapter(db: DB, book_id: int, chapters: list[Any]) -> Any:
    """The chapter reading starts in with nothing opened: the one holding the page last open in
    another app (book_imports.last_page), else the book's first."""
    page = db.val("SELECT last_page FROM book_imports WHERE book_id = ? AND last_page IS NOT NULL ORDER BY id LIMIT 1", [book_id])
    return next((c for c in chapters if page is not None and c["page_start"] <= page <= c["page_end"]), chapters[0])


def reading_order(db: DB, book_id: int, after: Any | None = None, st: Standing | None = None) -> Iterator[tuple[int, Any | None]]:
    """What is read next, in order, from the unit `after` (None: nothing opened yet): (chapter id,
    unit row), or (chapter id, None) for a chapter with no units yet, which ends the walk (its
    units are not known until it is cut). The rest of the chapter being read comes first: its
    units after `after`, then any it passed by. Once it is through (each unit given is taken as
    read), the next open chapter not read yet after it in book order, else from the book's start.
    With nothing opened: the chapter an imported book was left at (`_start_chapter`) if it is open
    and not read, else the first open chapter from the start. Units read or known are passed over.
    A Read-only book's chapters are all open."""
    chapters = chapters_in_order(db, book_id)
    if not chapters:
        return
    ids = [c["id"] for c in chapters]
    st = st or standing(db, book_id)
    read = set(st.read)
    finished = set(st.finished)

    def is_open(c: int) -> bool:
        return st.links is None or all(p in read for p in st.links.get(c, ([], False))[0])

    cur: int | None = None
    at: int | None = None  # the ord of `after` in its chapter
    last = -1  # the index from which the next chapter is looked for
    if after is not None:
        cur, at = after["chapter_id"], after["ord"]
        last = ids.index(cur) if cur in ids else -1
    else:
        start = _start_chapter(db, book_id, chapters)["id"]
        last = ids.index(start) - 1
        if start not in read and is_open(start):
            cur = start
    while True:
        if cur is None:
            nxt = [c for c in ids[last + 1 :] + ids[: last + 1] if c not in read and is_open(c)]
            if not nxt:
                return
            cur, at = nxt[0], None
        rows = _units(db, cur)
        if not rows:
            yield cur, None
            return
        pending = [u for u in rows if u["id"] not in finished and (after is None or u["id"] != after["id"])]
        if at is not None:
            pending = [u for u in pending if u["ord"] > at] + [u for u in pending if u["ord"] <= at]
        for u in pending:
            finished.add(u["id"])
            yield cur, db.one("SELECT * FROM reader_units WHERE id = ?", [u["id"]])
        read.add(cur)
        last = ids.index(cur) if cur in ids else last
        cur = None


def next_place(db: DB, book_id: int, st: Standing | None = None) -> tuple[Any | None, int | None]:
    """Where "Continue reading" goes (Today, the book's page, the Library): (unit row, its chapter),
    or (None, a chapter with no units yet), or (None, None) when everything is read. The unit
    opened last while it is unread, else the next in `reading_order` from it."""
    pos = position(db, book_id)
    if pos is not None and pos["read_at"] is None:
        return pos, pos["chapter_id"]
    for ch, u in reading_order(db, book_id, pos, st):
        return u, ch
    return None, None


def resume(db: DB, book_id: int, st: Standing | None = None) -> dict:
    """Book.resume: {"chapter_id", "unit_id"} from `next_place`; with everything read, where
    reading stopped (the unit opened last, else the book's first chapter)."""
    u, ch = next_place(db, book_id, st)
    if u is not None:
        return {"chapter_id": u["chapter_id"], "unit_id": u["id"]}
    if ch is not None:
        return {"chapter_id": ch, "unit_id": None}
    pos = position(db, book_id)
    if pos is not None:
        return {"chapter_id": pos["chapter_id"], "unit_id": pos["id"]}
    chapters = chapters_in_order(db, book_id)
    return {"chapter_id": chapters[0]["id"] if chapters else None, "unit_id": None}


# ---------------------------------------------------------------------- what to have ready


@dataclass
class Targets:
    units: list[int] = field(default_factory=list)  # unit ids to have ready, in reading order
    text: list[int] = field(default_factory=list)  # chapters to cut into units (or give concepts) first


def _walk(db: DB, book_id: int, after: Any | None, n: int, plain: bool, out: Targets) -> None:
    """The next n units after `after` (a unit row; None: from where reading starts) in the order
    of reading. A chapter that must be cut into units first ends the walk: its units are not
    known until then."""
    taken = 0
    entered: set[int] = {after["chapter_id"]} if after is not None else set()
    for ch, u in reading_order(db, book_id, after):
        if ch not in entered:
            entered.add(ch)
            if u is None or units_to_write(db, ch, plain):
                if ch not in out.text:
                    out.text.append(ch)
                return
        if u is None:
            return
        if not plain and nodes_to_extract(db, ch) and ch not in out.text:
            out.text.append(ch)
        if u["id"] not in out.units:
            out.units.append(u["id"])
        taken += 1
        if taken >= n:
            return


def targets(db: DB, book_id: int, start: int | None = None, n: int | None = None) -> Targets:
    """What should be ready for reading soon: the unit being read (the one opened last) if it is
    unread, and the `prepare.ahead_units` units after it in the order of reading; with `start`
    (the unit Today offers next, or the one Prepare now was pressed on), that unit and the one
    after it too. With nothing opened and no `start`, reading starts where "Continue reading"
    would open, and that unit and the n after it are wanted. `n`: walk further than
    `prepare.ahead_units` (keeping sections for offline reading, api/offline_read.py)."""
    n = max(1, get_settings().prepare_ahead_units, n or 0)
    plain = read_only(db, book_id)
    out = Targets()
    pos = position(db, book_id)
    if start is None and pos is None:
        first, ch = next_place(db, book_id)
        if first is None:
            if ch is not None:
                out.text.append(ch)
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


# ---------------------------------------------------------------------- what is missing


def pools_missing(db: DB, unit_ids: list[int]) -> list[int]:
    """Concepts introduced in these units that have never had practice written (no variant at all,
    verified or not: a concept whose problems were all turned down is not tried again here, nor
    one whose practice the author declined). Units of plain chapters have none to write."""
    if not unit_ids:
        return []
    marks = ",".join("?" * len(unit_ids))
    rows = db.all(
        f"""SELECT a.node_id, u.book_id, u.chapter_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id JOIN reader_units u ON u.id = a.unit_id
            WHERE a.unit_id IN ({marks}) AND n.status = 'active' AND n.practice_declined IS NULL
              AND NOT EXISTS (SELECT 1 FROM items i WHERE i.node_id = n.id AND i.role = 'variant')
            ORDER BY u.chapter_id, u.ord, a.after_block, n.ord""",
        unit_ids,
    )
    plain: set[int] = set().union(*(plain_chapters(db, b) for b in {r["book_id"] for r in rows}))
    return list(dict.fromkeys(r["node_id"] for r in rows if r["chapter_id"] not in plain))


def met_without_pool(db: DB, book_id: int) -> list[int]:
    """Concepts already read (or otherwise studied) whose practice has never been written: a
    section read before its questions were, or a chapter of a book switched from Read only to
    Study. Plain chapters left out, and concepts whose practice the author declined."""
    plain = plain_chapters(db, book_id)
    rows = db.all(
        """SELECT n.id, n.chapter_id FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' AND n.studied_at IS NOT NULL AND n.practice_declined IS NULL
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
    """The placement quiz may cover this chapter and something in it is still to be learned or
    placed: a concept not read, or one marked read that nothing has shown known or not known yet
    (the placement check after Mark read, diagnostic/scope.py). A chapter read here throughout
    needs no placement items."""
    from ..diagnostic import scope

    book_id = db.val("SELECT book_id FROM chapters WHERE id = ?", [chapter_id])
    if chapter_id not in set(scope.eligible_chapter_ids(db, book_id)):
        return False
    return bool(
        db.val(f"SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = ? AND n.status = 'active' AND (n.studied_at IS NULL OR {scope.UNPROVEN_MARKED_SQL})", [chapter_id], 0)
    )


def chapter_material_missing(db: DB, chapter_id: int, placement: bool = True) -> bool:
    """A chapter's once-only material is missing: its unseen-test material, its exercises turned
    into practice, or (where the placement quiz may cover it and something in it is still to be
    learned: `placement_wanted`) placement items. `placement`: count the placement items too."""
    if not db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [chapter_id], 0):
        return False
    from . import unseen

    if not unseen.material_built(db, chapter_id):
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


def needs(db: DB, book_id: int, start: int | None = None, n: int | None = None) -> dict[str, list[int]]:
    """What the prepare job should write ahead of the reading: {"text": chapter ids, "units": unit
    ids to lay out (or whose faded sequence to replace), "pools": node ids, "chapter": chapter
    ids}. Plain chapters (all of a Read-only book's) only ever need text."""
    t = targets(db, book_id, start, n)
    units = study_units(db, book_id, t.units)
    plain = plain_chapters(db, book_id)
    marks = ",".join("?" * len(units)) or "NULL"
    laid = {r["id"] for r in db.all(f"SELECT id FROM reader_units WHERE id IN ({marks}) AND status = 'ready'", units)}
    chapters = [
        c for c in opened_chapters(db, book_id)
        if c not in plain and not is_front_or_back_matter(db.val("SELECT title FROM chapters WHERE id = ?", [c], "")) and chapter_material_missing(db, c)
    ]  # fmt: skip
    from ..pipeline.reader import ladders_to_swap

    swap = set(ladders_to_swap(db, [u for u in units if u in laid]))  # a faded sequence to replace (pipeline/reader.swap_ladders)
    return {"text": t.text, "units": [u for u in units if u not in laid or u in swap], "pools": pools_needed(db, book_id, units), "chapter": chapters}


def anything_needed(db: DB, book_id: int, start: int | None = None, n: int | None = None) -> bool:
    return any(needs(db, book_id, start, n).values())
