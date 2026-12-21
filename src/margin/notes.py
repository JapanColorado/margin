"""Notes on passages of a book, after the Qt-free half of Study Reader's
notes.py: a book's notes in reading order, the unplaced ones apart, and their Markdown export.

A note is anchored like a chat's passage (anchors.py): to the Reader unit and blocks it was made
on, with its quote and some context, so that re-transcription can put it back; one that cannot be
placed keeps its page and is listed apart as "unplaced".

Some notes are Margin's own: a misprint the transcriber suspected on a page it copied as printed
(`flag_typos`, source_ref `typo:...`). Such a note quotes the book wherever the misprint is, held
passages included, so it is shown only where its passage is: placed in a section the learner has
reached, on no block a stop still keeps back (`visible`). Once edited it counts as the learner's.
"""

from __future__ import annotations

import re

from . import anchors
from .db import DB
from .util import now_iso, sha

TYPO_REF = "typo:"
TYPO_LABEL = "Possible misprint in the book:"


def note_view(r) -> dict:
    keys = r.keys()
    return {
        "id": r["id"], "book_id": r["book_id"], "body": r["body"], "quote": r["quote"], "page": r["page"],
        "unit_id": r["unit_id"], "start_block": r["start_block"], "start_offset": r["start_offset"],
        "end_block": r["end_block"], "end_offset": r["end_offset"],
        "unit_title": r["unit_title"] if "unit_title" in keys else None,
        "chapter_id": r["chapter_id"] if "chapter_id" in keys else None,
        "chapter_title": r["chapter_title"] if "chapter_title" in keys else None,
        "created_at": r["created_at"], "updated_at": r["updated_at"],
    }  # fmt: skip


def flag_typos(d: DB, book_id: int, page: int, typos: list[dict]) -> int:
    """Notes for the misprints the transcriber suspected on a page (1-based), each on its quote.
    Re-runnable: one note per (book, page, quote), never written twice. Returns how many were added."""
    added = 0
    for t in typos:
        quote, note = " ".join(str(t.get("quote") or "").split()), " ".join(str(t.get("note") or "").split())
        if not quote or not note:
            continue
        ref = f"{TYPO_REF}{book_id}:{page}:{sha(anchors.reduced(quote) or quote)[:16]}"
        if d.val("SELECT 1 FROM notes WHERE source_ref = ?", [ref]):
            continue
        a = anchors.place(d, book_id, quote, page=page) or anchors.unplaced(quote, page=page)
        now = now_iso()
        d.insert("notes", book_id=book_id, body=f"{TYPO_LABEL} {note}", **a.columns(), source_ref=ref, created_at=now, updated_at=now)
        added += 1
    return added


def is_typo(r) -> bool:
    """One of Margin's misprint notes, not edited by the learner."""
    ref = r["source_ref"] if "source_ref" in r.keys() else None
    return bool(ref) and str(ref).startswith(TYPO_REF) and r["updated_at"] == r["created_at"]


def visible(d: DB, rows: list) -> list:
    """The notes (rows) the learner may see now: all of their own; of Margin's misprint notes, only
    those placed in a section reached, on no block still held back (module docstring)."""
    from . import chat
    from .learner import ahead

    out: list = []
    seen: dict[int, set[int] | None] = {}  # unit id -> its hidden blocks, None if not reached
    for r in rows:
        if not is_typo(r):
            out.append(r)
            continue
        uid, lo = r["unit_id"], r["start_block"]
        if uid is None or lo is None:
            continue
        if uid not in seen:
            u = d.one("SELECT * FROM reader_units WHERE id = ?", [uid])
            seen[uid] = chat.hidden_now(d, uid) if u is not None and chat.reached(u, ahead.plain_chapter(d, u["chapter_id"])) else None
        hidden = seen[uid]
        hi = r["end_block"] if r["end_block"] is not None else lo
        if hidden is not None and not any(i in hidden for i in range(lo, hi + 1)):
            out.append(r)
    return out


def book_notes(d: DB, book_id: int) -> tuple[list[dict], list[dict]]:
    """(placed, unplaced): the placed notes in reading order (chapter, unit, where in the unit),
    the unplaced ones by page."""
    placed = d.all(
        """SELECT n.*, u.title AS unit_title, c.id AS chapter_id, c.title AS chapter_title FROM notes n
           JOIN reader_units u ON u.id = n.unit_id JOIN chapters c ON c.id = u.chapter_id
           WHERE n.book_id = ? ORDER BY c.ord, u.ord, n.start_block, n.start_offset, n.id""",
        [book_id],
    )
    unplaced = d.all("SELECT * FROM notes WHERE book_id = ? AND unit_id IS NULL ORDER BY page IS NULL, page, id", [book_id])
    return [note_view(r) for r in visible(d, placed)], [note_view(r) for r in visible(d, unplaced)]


def get(d: DB, note_id: int) -> dict | None:
    r = d.one(
        """SELECT n.*, u.title AS unit_title, c.id AS chapter_id, c.title AS chapter_title FROM notes n
           LEFT JOIN reader_units u ON u.id = n.unit_id LEFT JOIN chapters c ON c.id = u.chapter_id WHERE n.id = ?""",
        [note_id],
    )
    return note_view(r) if r else None


def create(
    d: DB, book_id: int, unit_id: int | None, quote: str, context_before: str = "", context_after: str = "", page: int | None = None, body: str = "",
    source_ref: str | None = None, when: str | None = None,
) -> int:  # fmt: skip
    """A note on a passage. `source_ref` and `when`: one written on the device without a
    connection (api/offline_read.py), kept by the device's id for it, at the time it was written."""
    a = anchors.place(d, book_id, quote, context_before, context_after, page, unit_id=unit_id) or anchors.unplaced(quote, context_before, context_after, page)
    now = when or now_iso()
    return d.insert("notes", book_id=book_id, body=body, **a.columns(), created_at=now, updated_at=now, **({"source_ref": source_ref} if source_ref else {}))


def to_markdown(title: str, placed: list[dict], unplaced: list[dict]) -> str:
    """A book's notes as a Markdown document, in reading order: each passage quoted, then its note,
    under its chapter and section; those not placed in the text at the end, by page."""
    lines = [f"# Notes on {title}", ""]
    chapter = unit = None

    def quote(n: dict) -> list[str]:
        q = " ".join(str(n["quote"] or "").split())
        out = [f"> {q}" + (f" (p. {n['page']})" if n["page"] else ""), ""] if q else []
        if body := str(n["body"] or "").strip():
            out += [body, ""]
        return out

    for n in placed:
        if n["chapter_title"] != chapter:
            chapter, unit = n["chapter_title"], None
            lines += [f"## {chapter}", ""]
        if n["unit_title"] != unit and n["unit_title"] != chapter:
            unit = n["unit_title"]
            lines += [f"### {unit}", ""]
        lines += quote(n)
    if unplaced:
        lines += ["## Not placed in the text", ""]
        for n in unplaced:
            lines += quote(n)
    return "\n".join(lines).rstrip() + "\n"


def export_name(title: str) -> str:
    """A file name for a book's exported notes."""
    stem = re.sub(r"[\\/:*?\"<>|\x00-\x1f]+", " ", title)
    return f"{' '.join(stem.split())[:80] or 'Book'} notes.md"
