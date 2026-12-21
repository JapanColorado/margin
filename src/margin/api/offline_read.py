"""Offline reading: the next sections of a book carried to the device, and the sync of what was
read, answered and noted on them without a connection.

Keeping is two steps. `POST /api/books/{id}/prepare-offline {n}` starts (or extends) the prepare
job so that the next n sections in the order of reading have their stops written (learner/
ahead.py, `targets(n=...)`), outside the daily budget as Prepare now is. Once it is done,
`GET /api/reader/offline-batch?book=&n=` hands over those sections, changing nothing (no reading
position, no job):

- each section as the Reader shows it now (`unit_view`, held blocks `hidden`), with every stop not
  answered yet `sealed`: base64 of JSON (encoded, not encrypted, as offline practice's answers
  are) holding the question's key and, for a predict stop, the blocks it holds back and the
  figures the section offers once they are shown. The page decodes a seal only after the answer
  is recorded on the device (web/src/offline/readerApi.ts);
- the next kept section after each (`after`), so the device can go on across a chapter's end;
- the highlights and notes on them, the book's notes, and the pictures to keep (`media`).

The list stops at the first section that cannot be read offline as it should: a Study section
whose stops are not written (still `text`), or one with a faded problem still asking (an old
layout). Fewer than n sections may come back (`kept`).

The sync is api/offline.py's: the kinds `read` (an answer to a stop, through
`commit_reader_answer` at its own time), `open` (the reading position, never moved back by an old
opening), `done` (a section finished: `reading.mark_read` at its own time), and `note_new`,
`note_edit`, `note_delete` (the last write wins, as online) are applied here.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from .. import anchors, notes
from ..config import get_settings
from ..learner import ahead, reading
from ..pipeline import bookfig
from ..util import jload, now_iso
from .common import db, need
from .offline import Refused, item_key, seal
from .reader import ReaderAnswer, commit_reader_answer, unit_view

router = APIRouter(prefix="/api")

N_MAX = 40  # sections in one keep


class PrepareOfflineBody(BaseModel):
    n: int = Field(5, ge=1, le=N_MAX)


@router.post("/books/{book_id}/prepare-offline")
async def prepare_offline(book_id: int, body: PrepareOfflineBody, request: Request) -> dict:
    """Have the next n sections ready to keep for offline reading: their stops and their concepts'
    practice written now, outside the daily budget (Prepare now's rule). {"job_id"}: null when
    nothing is missing."""
    from .learn import maybe_prepare

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return {"job_id": maybe_prepare(request, d, book_id, force=True, n=body.n)}


def reader_key(d, row) -> dict:
    """What the device needs to grade a stop's question and show its result (reader/engine.ts's
    `ReaderAnswerKey`): what api/reader.py's result_view shows once it is answered."""
    p = jload(row["payload"], {})
    k = item_key(d, row)
    return {
        "kind": row["kind"], "exact": row["exact"] if row["kind"] == "numeric" else None, "integer": bool(k.get("integer")),
        "correct_index": k.get("correct_index"), "solution_md": p.get("solution_md") or "", "mistakes": k.get("mistakes") or [], "graph": k.get("graph"),
    }  # fmt: skip


def _held(stop: dict) -> range:
    return range(stop["after_block"] + 1, (stop["reveal_to"] or stop["after_block"]) + 1)


def _media(view: dict, extra: list[dict]) -> list[str]:
    """The pictures a kept section shows: its figure blocks, the figures it offers from elsewhere
    (now and once its predictions are answered), and those of its questions."""
    out: list[str] = []
    blocks = [b for b in view["blocks"] if b.get("type") == "figure" and b.get("image")]
    blocks += [b for e in extra for b in e.get("blocks") or [] if b.get("type") == "figure" and b.get("image")]
    out += bookfig.figure_urls([{"unit_id": view["id"], "block": b["i"]} for b in blocks])
    for f in [*view["figures_ahead"], *view["figure_refs"], *(f for e in extra for f in [*(e.get("figures_ahead") or []), *(e.get("figure_refs") or [])])]:
        if f["block"].get("image") or f["block"].get("figure"):
            out += bookfig.figure_urls([{"unit_id": f["unit_id"], "block": f["block"]["i"]}])
    for s in view["stops"]:
        if s["kind"] != "ladder":
            out += bookfig.figure_urls(s["item"].get("book_figures") or [])
    return out


def kept_unit(d, unit_id: int) -> dict | None:
    """One section for the device, or None when it cannot be read offline as it should."""
    view = unit_view(d, unit_id)
    if view["writing"] or (not view["plain"] and view["status"] != "ready"):
        return None
    if any(s["kind"] == "ladder" and any(st["state"] == "ask" for r in s["rungs"] for st in r["steps"]) for s in view["stops"]):
        return None
    view = {**view, "writing": False, "more_job_id": None, "next_chapter": None}
    sealed: dict[str, str] = {}
    extra: list[dict] = []
    reveal: set[int] = set()
    for s in view["stops"]:
        if s["kind"] == "ladder" or s["result"] is not None:
            continue
        row = d.one("SELECT * FROM items WHERE id = ?", [s["item"]["item_id"]])
        inside: dict[str, Any] = {"key": reader_key(d, row), "blocks": []}
        if s["reveal_to"] is not None:
            # Answered in order (the page stops at the first question not dealt with), so this
            # stop's view is the one with every earlier prediction answered too.
            reveal.add(s["id"])
            after = unit_view(d, unit_id, frozenset(reveal))
            inside["blocks"] = [b for b in after["blocks"] if b["i"] in _held(s) and b["type"] != "hidden"]
            inside["figures_ahead"] = after["figures_ahead"]
            inside["figure_refs"] = after["figure_refs"]
        extra.append(inside)
        sealed[str(row["id"])] = seal(inside)
    return {"view": view, "sealed": sealed, "media": _media(view, extra)}


def _marks(d, unit_id: int) -> dict:
    from .chat import unit_marks

    return unit_marks(unit_id)


@router.get("/reader/offline-batch")
def offline_batch(book: int = Query(...), n: int = Query(5, ge=1, le=N_MAX)) -> dict:
    """The next n sections of the book in the order of reading, for reading without a connection
    (module docstring). Records nothing."""
    from .chat import book_notes

    d = db()
    b = need(d.one("SELECT id, title FROM books WHERE id = ?", [book]), "book")
    ids = ahead.targets(d, book, n=n).units[:n]
    units: list[dict] = []
    for uid in ids:
        k = kept_unit(d, uid)
        if k is None:
            break
        units.append(k)
    for i, k in enumerate(units):
        nxt = units[i + 1]["view"] if i + 1 < len(units) else None
        k["after"] = {"unit_id": nxt["id"], "chapter_id": nxt["chapter_id"], "chapter_title": nxt["chapter_title"]} if nxt else None
        k["marks"] = _marks(d, k["view"]["id"])
    media = list(dict.fromkeys(m for k in units for m in k.pop("media")))
    return {
        "book_id": book, "book_title": b["title"], "generated_at": now_iso(), "asked": n, "kept": len(units), "units": units,
        "notes": book_notes(book), "media": media, "calibration_levels": get_settings().calibration_levels,
    }  # fmt: skip


# ---------------------------------------------------------------- the sync (called by api/offline.py)


def apply_read(d, ev, when: datetime, session_id_for) -> dict:
    """An answer to a stop, given on the device."""
    if ev.item_id is None:
        raise Refused("no question")
    row = d.one("SELECT * FROM items WHERE id = ? AND role = 'reader'", [ev.item_id])
    if row is None:
        raise Refused("This question no longer exists.")
    if row["status"] != "verified":
        raise Refused("This question was withdrawn.")
    body = ReaderAnswer(
        session_id=session_id_for(row["book_id"]), text=ev.text, choice_index=ev.choice_index, graph=ev.graph,
        confidence=ev.confidence if ev.confidence in (1, 2, 3) else 2, latency_ms=max(0, ev.latency_ms), unknown=ev.unknown,
    )  # fmt: skip
    try:
        r = commit_reader_answer(d, row, body, when=when, client_id=ev.id)
    except HTTPException as e:
        raise Refused(str(e.detail)) from None
    return {"item_id": row["id"], "attempt_id": r["result"]["attempt_id"], "correct": r["result"]["correct"], "book_id": row["book_id"]}


def _unit(d, unit_id: int | None):
    if unit_id is None:
        raise Refused("no section")
    u = d.one("SELECT id, book_id FROM reader_units WHERE id = ?", [unit_id])
    if u is None:
        raise Refused("This section no longer exists.")
    return u


def apply_open(d, ev, when: datetime) -> dict:
    u = _unit(d, ev.unit_id)
    ahead.open_unit(d, u["id"], when.isoformat(timespec="seconds"))
    return {"unit_id": u["id"], "book_id": u["book_id"]}


def apply_done(d, ev, when: datetime) -> dict:
    u = _unit(d, ev.unit_id)
    reading.mark_read(d, u["id"], ev.seconds or 0.0, when)
    return {"unit_id": u["id"], "book_id": u["book_id"]}


def apply_note(d, ev, when: datetime, target: dict | None) -> dict:
    """A note written, changed or deleted on the device. A change names the note by its server id
    (`note_id`) or by the `note_new` event that wrote it (`of`, through `target`). The last write
    wins; deleting a note already gone counts as done."""
    ts = when.isoformat(timespec="seconds")
    if ev.kind == "note_new":
        ref = f"offline:{ev.id}"
        if (had := d.val("SELECT id FROM notes WHERE source_ref = ?", [ref])) is not None:
            return {"note_id": had}
        if len(anchors.reduced(ev.quote or "")) < anchors.MIN_QUOTE:
            raise Refused("The passage is too short to note.")
        u = d.one("SELECT id, book_id FROM reader_units WHERE id = ?", [ev.unit_id]) if ev.unit_id is not None else None
        book_id = u["book_id"] if u else ev.book_id
        if book_id is None or d.one("SELECT id FROM books WHERE id = ?", [book_id]) is None:
            raise Refused("This book no longer exists.")
        nid = notes.create(
            d, book_id, u["id"] if u else None, ev.quote or "", ev.context_before or "", ev.context_after or "", ev.page, ev.body or "", source_ref=ref, when=ts,
        )  # fmt: skip
        return {"note_id": nid}
    note_id = ev.note_id if ev.note_id is not None else (target or {}).get("note_id")
    if note_id is None:
        raise Refused("The note it changes was not synced.")
    row = d.one("SELECT id, updated_at FROM notes WHERE id = ?", [note_id])
    if ev.kind == "note_delete":
        if row is not None:
            d.run("DELETE FROM notes WHERE id = ?", [note_id])
        return {"note_id": note_id}
    if row is None:
        raise Refused("This note was deleted.")
    if row["updated_at"] and row["updated_at"] > ts:  # changed later elsewhere: that change stands
        return {"note_id": note_id, "superseded": True}
    d.update("notes", note_id, body=ev.body or "", updated_at=ts)
    return {"note_id": note_id}


__all__ = ["router", "apply_read", "apply_open", "apply_done", "apply_note", "kept_unit", "reader_key"]
