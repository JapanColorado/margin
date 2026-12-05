"""The book's own figures named in a question.

A question may lean on a figure of the book: "Use the firm in panel a of Figure 9.2". The learner
then sees that figure above the question: its picture, cut from the page as the Reader shows it
(a Reader figure block, served by GET /api/reader/units/{unit_id}/figures/{block}). An item keeps
the link in its payload, `book_figures: [{label, chapter_id, unit_id, block}]`, and `view` (for
`item_view`) finds it again by its label if the chapter's units were written since.

The Verifier holds every question to this (`BookFigures.check`, through verify.check_book_figures):

- a figure named by its number ("Figure 9.2", "Fig. 9.2", "Figures 9.2 and 9.3", "panel a of
  Figure 9.2") must be one of the book's figure blocks with a picture, and is linked;
- a figure pointed at without a number ("the textbook's diagram", "the figure above", or "as in
  the figure" on a question that draws nothing itself) cannot be shown, so the question is
  rejected; with a number named as well, the pointer is taken to mean that figure;
- a Reader stop may lean on a figure the learner has just read past: one in its own unit at or
  before the stop needs no link (named or not); one elsewhere in the book is linked; one further
  on in its own unit is rejected (it has not been read yet, or a prediction keeps it back).

Only the question's own text counts (title, setup, question, options), never the solution shown
after it. Tables are not figures here.

`recheck` runs the same check over a book's items written before it existed (`margin
recheck-figures`).
"""

from __future__ import annotations

import functools
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..util import jdump, jload

QUESTION_FIELDS = ("title", "setup_md", "question_md")

_NUM = r"(?:\d+(?:[.\-]\d+)*|[A-Z](?:[.\-]\d+)+)"
# Capitalised only: "figure" in lower case is too often a number ("a figure of 25").
_ONE = re.compile(rf"\b(?:Figure|FIGURE|Fig\.?)\s*({_NUM})(?![.\-]?\d)")
_MANY = re.compile(rf"\b(?:Figures|FIGURES|Figs\.?)\s*({_NUM}[a-z]?(?:\s*(?:,|and|&)\s*{_NUM}[a-z]?)*)")
_IN_LIST = re.compile(_NUM)

_PIC = r"(?:figure|diagram|graph|chart|drawing|picture|illustration)s?"
_BOOK = r"(?:text(?:book)?|book|chapter|reading|section|passage)"
# Pointers at the book's picture without a number: never shown with the question.
_VAGUE_BOOK = re.compile(
    rf"\b(?:{_BOOK})['’]s\s+(?:own\s+)?{_PIC}\b"
    rf"|\b{_PIC}\s+(?:in|from|of)\s+the\s+{_BOOK}\b"
    rf"|\bthe\s+(?:text(?:book)?|book)\s+{_PIC}\b",
    re.I,
)
# Pointers at a picture beside the question: fine when the question draws one (`figure_js`).
_VAGUE_SHOWN = re.compile(
    rf"\b(?:the|this)\s+{_PIC}\s+(?:above|below)\b"
    rf"|\b(?:above|below)\s+{_PIC}\b"
    rf"|\bas\s+(?:shown\s+)?in\s+the\s+{_PIC}\b"
    rf"|\b(?:shown|drawn|pictured|depicted|illustrated|plotted)\s+in\s+the\s+{_PIC}\b"
    rf"|\bthe\s+{_PIC}\s+shows?\b",
    re.I,
)


def key_of(number: str) -> str:
    """"9-2" and "9.2" are the same figure."""
    return number.strip().upper().replace("-", ".")


def label_key(label: str | None) -> str | None:
    """"Figure 9.2" -> "9.2"."""
    m = re.search(_NUM, label or "")
    return key_of(m.group(0)) if m else None


def question_text(p: dict) -> str:
    """What the learner reads before answering."""
    parts = [p.get(k) or "" for k in QUESTION_FIELDS]
    parts += [o for o in p.get("options_md") or [] if isinstance(o, str)]
    return "\n".join(x for x in parts if isinstance(x, str))


def named(text: str) -> list[str]:
    """The figure numbers a text names, each once, in order (as keys)."""
    out: list[str] = []
    for m in _MANY.finditer(text):
        out += [key_of(n) for n in _IN_LIST.findall(m.group(1))]
    for m in _ONE.finditer(text):
        out.append(key_of(m.group(1)))
    return list(dict.fromkeys(out))


def vague(text: str, own_figure: bool) -> str | None:
    """A pointer at a figure without its number (the words), or None."""
    m = _VAGUE_BOOK.search(text) or (None if own_figure else _VAGUE_SHOWN.search(text))
    return " ".join(m.group(0).split()) if m else None


@dataclass(frozen=True)
class Fig:
    """One figure block of the book."""

    key: str
    label: str
    chapter_id: int
    chapter_ord: int
    unit_id: int | None  # None: from a chapter's pages not cut into units yet
    unit_ord: int
    block: int | None
    figure: dict | None  # {page, clip} (PDF) or {file} (web): the picture, when the book has one

    @property
    def image(self) -> bool:
        return bool(self.figure)

    def link(self) -> dict:
        return {"label": self.label, "chapter_id": self.chapter_id, "unit_id": self.unit_id, "block": self.block}


def _figs_of(blocks: list[dict], chapter_id: int, chapter_ord: int, unit_id: int | None, unit_ord: int) -> list[Fig]:
    out = []
    for k, b in enumerate(blocks):
        if b.get("type") != "figure" or not b.get("label"):
            continue
        key = label_key(b["label"])
        if key:
            out.append(Fig(key, b["label"], chapter_id, chapter_ord, unit_id, unit_ord, b.get("i", k) if unit_id is not None else None, b.get("figure") or None))
    return out


class BookFigures:
    """A book's figures, read when first needed (most questions name none)."""

    def __init__(self, db, book_id: int, chapter_id: int | None = None):
        self.db = db
        self.book_id = book_id
        self.chapter_id = chapter_id
        self._figs: list[Fig] | None = None
        self._book: Any = None

    def for_chapter(self, chapter_id: int) -> BookFigures:
        """The same book's figures, preferring this chapter's (shares what was read)."""
        other = BookFigures(self.db, self.book_id, chapter_id)
        other._figs, other._book = self.figs(), self._book
        if chapter_id not in {f.chapter_id for f in other._figs} and not self.db.val("SELECT 1 FROM reader_units WHERE chapter_id = ? LIMIT 1", [chapter_id]):
            other._figs = other._figs + other._from_pages(chapter_id)
        return other

    @property
    def book(self) -> Any:
        if self._book is None:
            self._book = self.db.one("SELECT id, format, source_path FROM books WHERE id = ?", [self.book_id])
        return self._book

    def figs(self) -> list[Fig]:
        if self._figs is None:
            rows = self.db.all(
                """SELECT u.id, u.chapter_id, u.ord, u.blocks, c.ord AS chapter_ord FROM reader_units u JOIN chapters c ON c.id = u.chapter_id
                   WHERE u.book_id = ? AND u.blocks LIKE '%"figure"%' ORDER BY c.ord, u.ord""",
                [self.book_id],
            )
            figs = [f for r in rows for f in _figs_of(jload(r["blocks"], []), r["chapter_id"], r["chapter_ord"], r["id"], r["ord"])]
            cid = self.chapter_id
            if cid is not None and not self.db.val("SELECT 1 FROM reader_units WHERE chapter_id = ? LIMIT 1", [cid]):
                figs += self._from_pages(cid)
            self._figs = figs
        return self._figs

    def _from_pages(self, chapter_id: int) -> list[Fig]:
        """A chapter whose practice is written before its units (a whole-chapter build): its
        figures found as the units will find them, without writing anything."""
        from . import reader

        book = self.book
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        if ch is None or book is None or book["format"] != "pdf" or not Path(book["source_path"] or "").exists():
            return []
        blocks = reader.split_blocks(reader.chapter_pages(self.db, ch))
        if not any(b["type"] == "figure" for b in blocks):
            return []
        reader.attach_figures(book["source_path"], blocks)
        return _figs_of(blocks, chapter_id, ch["ord"], None, -1)

    def _rank(self, f: Fig) -> tuple:
        here = next((x.chapter_ord for x in self.figs() if x.chapter_id == self.chapter_id), None)
        return (f.chapter_id != self.chapter_id, abs(f.chapter_ord - here) if here is not None else 0, f.chapter_ord, f.unit_ord, f.block or 0)

    def check(self, p: dict, *, own_figure: bool = False, at: tuple[int, int] | None = None) -> tuple[list[dict], list[Fig], str | None]:
        """(links to store, the figures the learner sees with the question, why it cannot stand
        or None). `own_figure`: the question draws a figure of its own. `at`: a Reader stop's
        (unit id, block it comes after)."""
        text = question_text(p)
        keys = named(text)
        if not keys:
            words = vague(text, own_figure)
            if words is None:
                return [], [], None
            if at is not None:
                before = [f for f in self.figs() if f.unit_id == at[0] and f.block is not None and f.block <= at[1]]
                if before:
                    return [], [f for f in before if f.image][-1:], None
            return [], [], (
                f'points at a figure the learner does not see ("{words}"): name the book\'s figure by its number ("Figure 9.2") '
                "when it is in the text you were given, or draw it with `figure_js`"
            )
        links: list[dict] = []
        shown: list[Fig] = []
        for key in keys:
            label = f"Figure {key}"
            cands = [f for f in self.figs() if f.key == key]
            if at is not None:
                here = [f for f in cands if f.unit_id == at[0]]
                read = [f for f in here if f.block is not None and f.block <= at[1]]
                if read:
                    shown += [f for f in read if f.image][:1]
                    continue
                if here:
                    return [], [], f"names {label}, which comes after this question in the section: the learner has not read it yet"
            pics = sorted((f for f in cands if f.image), key=self._rank)
            if not pics:
                why = "which the book has no picture of" if cands else "which is not among the book's figures"
                return [], [], f"names {label}, {why}: the learner would not see it"
            links.append(pics[0].link())
            shown.append(pics[0])
        return links, shown, None

    def image(self, f: Fig) -> tuple[str, bytes, str] | None:
        """(label, bytes, media type) of a figure's picture, for a model to see; None if the book's
        file is not here."""
        book = self.book
        if not f.figure or book is None:
            return None
        if f.figure.get("file"):
            path = Path(book["source_path"] or "") / f.figure["file"]
            kind = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}.get(path.suffix.lower().lstrip("."))
            return (f.label, path.read_bytes(), kind) if kind and path.is_file() else None
        png = _clip_png(book["source_path"] or "", int(f.figure["page"]), tuple(f.figure["clip"]))
        return (f.label, png, "image/png") if png else None


@functools.lru_cache(maxsize=64)
def _clip_png(path: str, page: int, clip: tuple[float, ...]) -> bytes | None:
    from . import reader

    if not Path(path).exists():
        return None
    try:
        return reader.render_clip_png(path, page, list(clip), zoom=1.6)
    except Exception:
        return None


# ---------------------------------------------------------------------- serving


def _block_at(db, book_id: int, unit_id: int, block: int) -> dict | None:
    u = db.one("SELECT blocks FROM reader_units WHERE id = ? AND book_id = ?", [unit_id, book_id])
    return next((b for b in jload(u["blocks"], []) if b.get("i") == block), None) if u else None


def _find(db, book_id: int, label: str, chapter_id: int | None) -> tuple[int, int] | None:
    """(unit id, block) of the figure with this label, the item's chapter first."""
    m = re.search(_NUM, label or "")
    if not m:
        return None
    key = label_key(label)
    rows = db.all(
        """SELECT u.id, u.chapter_id, u.blocks FROM reader_units u JOIN chapters c ON c.id = u.chapter_id
           WHERE u.book_id = ? AND u.blocks LIKE ? ORDER BY u.chapter_id != ?, c.ord, u.ord""",
        [book_id, f"%{m.group(0)}%", chapter_id or 0],
    )
    for r in rows:
        for f in _figs_of(jload(r["blocks"], []), r["chapter_id"], 0, r["id"], 0):
            if f.key == key and f.image:
                return f.unit_id, f.block  # type: ignore[return-value]
    return None


def view(db, book_id: int, links: list[dict] | None) -> list[dict]:
    """BookFigureRef for each stored link that still has a picture: [{unit_id, block, label}]."""
    out = []
    for link in links or []:
        label, uid, blk = link.get("label") or "", link.get("unit_id"), link.get("block")
        b = _block_at(db, book_id, uid, blk) if uid is not None and blk is not None else None
        if b is None or b.get("type") != "figure" or not b.get("figure") or label_key(b.get("label")) != label_key(label):
            found = _find(db, book_id, label, link.get("chapter_id"))
            cid = link.get("chapter_id")
            if found is None and cid and not db.val("SELECT 1 FROM reader_units WHERE chapter_id = ? LIMIT 1", [cid]):
                # Linked before its chapter was cut into units (a placement question, say): cut
                # them now, as opening the chapter's contents would (no model call).
                from . import reader

                if reader.ensure_units(db, cid):
                    found = _find(db, book_id, label, cid)
            if found is None:
                continue
            uid, blk = found
        out.append({"unit_id": uid, "block": blk, "label": label})
    return out


def figure_urls(views: list[dict]) -> list[str]:
    """Where the page fetches each picture (kept with an offline batch)."""
    return [f"/api/reader/units/{f['unit_id']}/figures/{f['block']}" for f in views]


# ---------------------------------------------------------------------- items written before the check


RECHECK_ROLES = ("variant", "recall", "reader", "diagnostic", "sealed_test", "sealed_check")


def reader_positions(db, book_id: int) -> tuple[dict[int, tuple[int, int]], set[int]]:
    """({reader item id: (unit id, block its stop comes after)}, ids of faded problems' steps)."""
    at: dict[int, tuple[int, int]] = {}
    steps: set[int] = set()
    for s in db.all("SELECT s.* FROM reader_stops s JOIN reader_units u ON u.id = s.unit_id WHERE u.book_id = ?", [book_id]):
        if s["item_id"] is not None:
            at[s["item_id"]] = (s["unit_id"], s["after_block"])
        rungs = (jload(s["payload"], {}) or {}).get("rungs") or [] if s["kind"] == "ladder" else []
        for rung in rungs:
            for st in rung.get("steps") or []:
                if st.get("item_id") is not None:
                    at[st["item_id"]] = (s["unit_id"], s["after_block"])
                    steps.add(st["item_id"])
    return at, steps


def recheck(db, book_id: int, *, apply: bool) -> list[dict]:
    """Hold a book's verified items to the figure rule. Each one that names a figure gets an
    action: `link` (its links stored, or brought up to date), `retire` (unresolvable: taken out
    of use, as a deleted concept's items are; a Reader stop's row goes with it), or `report`
    (unresolvable but kept: an unseen-test item, whose test must not change under a running
    measurement, a faded problem's step, or a Reader stop already answered). Items that name
    none and have no links are left alone. Idempotent: run again, it finds nothing to do but
    the reports. `apply` False changes nothing."""
    figs = BookFigures(db, book_id)
    at, steps = reader_positions(db, book_id)
    marks = ",".join("?" * len(RECHECK_ROLES))
    rows = db.all(f"SELECT * FROM items WHERE book_id = ? AND status = 'verified' AND role IN ({marks}) ORDER BY id", [book_id, *RECHECK_ROLES])
    by_chapter: dict[int, BookFigures] = {}
    out: list[dict] = []
    for row in rows:
        p = jload(row["payload"], {})
        if row["role"] == "reader" and row["id"] not in at:
            continue  # a stop that is no longer in its unit: never served
        text = question_text(p)
        had = p.get("book_figures") or []
        if not had and not named(text) and vague(text, bool(p.get("figure"))) is None:
            continue
        f = by_chapter.get(row["chapter_id"])
        if f is None:
            f = by_chapter[row["chapter_id"]] = figs.for_chapter(row["chapter_id"])
        links, _shown, problem = f.check(p, own_figure=bool(p.get("figure")), at=at.get(row["id"]) if row["role"] == "reader" else None)
        entry = {"item_id": row["id"], "role": row["role"], "sealed": bool(row["sealed"]), "chapter_id": row["chapter_id"], "named": named(text)}
        if problem is None:
            if links == had:
                continue
            entry.update(action="link", links=links)
            if apply:
                db.run("UPDATE items SET payload = ? WHERE id = ?", [jdump({**p, "book_figures": links or None}), row["id"]])
        else:
            entry["reason"] = problem
            answered = row["role"] == "reader" and db.val("SELECT 1 FROM attempts WHERE item_id = ? LIMIT 1", [row["id"]])
            if row["sealed"] or row["id"] in steps or answered:
                entry["action"] = "report"
            else:
                entry["action"] = "retire"
                if apply:
                    with db.tx() as con:
                        con.execute("UPDATE items SET status = 'retired' WHERE id = ?", [row["id"]])
                        con.execute("DELETE FROM reader_stops WHERE item_id = ?", [row["id"]])
        out.append(entry)
    return out


__all__ = ["BookFigures", "Fig", "named", "vague", "question_text", "view", "figure_urls", "recheck"]
