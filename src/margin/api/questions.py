"""The Questions page's own endpoints beyond the cards API (docs/api.md, "Questions"): error reports
on cards, Make a deck / Improve with Claude (drafts, cards/maker.py) and undoing a rewrite.
Migrating from Anki is api/anki.py.

"Report error" on a card (Practice) records a `card_reports` row and suspends the card, so it
leaves practice at once; the browser finds reported cards with `is:reported`, and "Mark fixed"
closes the reports and unsuspends the card if the report suspended it.
"""

from __future__ import annotations

import json
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..cards import maker, store
from ..cards.store import clock
from ..jobs import create_job, job_view
from .cards import card_detail, iso
from .common import db, need

router = APIRouter(prefix="/api")

REPORT_REASONS = ("wrong_answer", "unclear", "typo", "other")


# ---------------------------------------------------------------- error reports


class CardReportBody(BaseModel):
    reason: Literal["wrong_answer", "unclear", "typo", "other"]
    note: str = ""


@router.post("/cards/{card_id}/report")
def report_card(card_id: int, body: CardReportBody) -> dict:
    """"Report error" on a card: kept until marked fixed, and the card is suspended meanwhile."""
    d = db()
    row = need(store.card(d, card_id), "card")
    suspends = not row["suspended"]
    now = clock()
    with d.tx() as con:
        con.execute("INSERT INTO card_reports (card_id, reason, note, suspended, created_at) VALUES (?,?,?,?,?)", (card_id, body.reason, body.note.strip()[:2000], int(suspends), now))
        if suspends:
            con.execute("UPDATE cards SET suspended = 1, updated_at = ? WHERE id = ?", (now, card_id))
    return card_detail(d, store.card(d, card_id))


@router.post("/cards/{card_id}/report/resolve")
def resolve_reports(card_id: int) -> dict:
    """"Mark fixed": close the card's reports, and bring it back to practice if a report took it out."""
    d = db()
    need(store.card(d, card_id), "card")
    now = clock()
    with d.tx() as con:
        took_out = con.execute("SELECT 1 FROM card_reports WHERE card_id = ? AND resolved_at IS NULL AND suspended = 1", (card_id,)).fetchone()
        con.execute("UPDATE card_reports SET resolved_at = ? WHERE card_id = ? AND resolved_at IS NULL", (now, card_id))
        if took_out:
            con.execute("UPDATE cards SET suspended = 0, updated_at = ? WHERE id = ?", (now, card_id))
    return card_detail(d, store.card(d, card_id))


# ---------------------------------------------------------------- rewrites


@router.post("/cards/{card_id}/undo-rewrite")
def undo_rewrite(card_id: int) -> dict:
    """Put back what Improve with Claude rewrote (the card keeps its schedule and history)."""
    d = db()
    need(store.card(d, card_id), "card")
    if not maker.undo_rewrite(d, card_id):
        raise HTTPException(409, "This card has no rewrite to undo.")
    return card_detail(d, store.card(d, card_id))


# ---------------------------------------------------------------- Make a deck / Improve with Claude


def item_view(d, it) -> dict:
    """A draft item: its proposed cards (each with the cards it makes, as practice shows them, and
    the Verifier's verdict for a calculation or choice card) and, for a rewrite, the card as it is."""
    checks = maker._checks(it)
    parts = [
        {
            "type": spec["kind"], "fields": spec["fields"], "tags": spec.get("tags", []), "cards": maker.previews(spec),
            "check": checks[n] if n < len(checks) else None, "verified": spec["kind"] in maker.VERIFIED,
        }
        for n, spec in enumerate(maker.specs(it["proposal"]))
    ]  # fmt: skip
    now = None
    row = store.card(d, it["card_id"]) if it["card_id"] is not None else None
    if row is not None:
        group = store.group(d, row["group_id"])
        deck = store.deck(d, row["deck_id"])
        now = {"type": group["kind"], "fields": json.loads(group["fields"]), "tags": group["tags"].split(), "card": json.loads(row["data"]), "deck": deck["name"] if deck else ""}
    return {
        "id": it["id"], "number": it["number"], "card_id": it["card_id"], "status": it["status"], "reason": it["reason"],
        "checked": bool(it["checked"]), "edited": bool(it["edited"]), "flagged": any(c is not None and not c["ok"] for c in checks), "parts": parts, "now": now,
    }  # fmt: skip


def _settle(d, row):
    """A draft whose job stopped without finishing it (an error, or cancelled) is an error."""
    if row["status"] != "pending" or not row["job_id"]:
        return row
    job = d.one("SELECT status, error FROM jobs WHERE id = ?", [row["job_id"]])
    if job is None or job["status"] in ("error", "cancelled"):
        why = "It was stopped." if job is not None and job["status"] == "cancelled" else ((job["error"] or "").splitlines() or ["The job failed."])[0] if job is not None else "The job is gone."
        d.update("deck_drafts", row["id"], status="error", error=why, updated_at=clock())
        return maker.draft(d, row["id"])
    return row


def draft_view(d, row, items: bool = True) -> dict:
    row = _settle(d, row)
    request = json.loads(row["request"] or "{}")
    job = d.one("SELECT * FROM jobs WHERE id = ?", [row["job_id"]]) if row["job_id"] else None
    st = maker._state(row)
    out = {
        "id": row["id"], "mode": row["mode"], "title": row["title"], "deck": row["deck"], "status": row["status"], "note": row["note"], "error": row["error"],
        "request": {k: request.get(k) for k in ("description", "source_title", "instructions", "count", "parent")},
        "asks": [{"feedback": a["feedback"], "done": bool(a.get("done")), "error": a.get("error")} for a in st.get("asks", [])],
        "can_retry": row["status"] == "error" or (row["status"] == "ready" and (bool(st.get("failed")) or d.one("SELECT 1 FROM draft_items WHERE draft_id = ? AND status = 'error' AND card_id IS NOT NULL", [row["id"]]) is not None)),
        "counts": maker.counts(d, row["id"]), "job": job_view(d, job) if job is not None else None,
        "created_at": iso(row["created_at"]), "updated_at": iso(row["updated_at"]),
    }  # fmt: skip
    if items:
        out["items"] = [item_view(d, it) for it in maker.live_items(d, row["id"])]
    return out


def _draft(d, draft_id: int):
    return need(maker.draft(d, draft_id), "draft")


def _start(request: Request, d, draft_id: int) -> None:
    job_id = create_job(d, maker.JOB_KIND, 0, draft_id=draft_id)
    d.update("deck_drafts", draft_id, job_id=job_id)
    request.app.state.runner.start(job_id)


def _maker_call(fn, *args, **kw):
    try:
        return fn(*args, **kw)
    except maker.MakerError as e:
        raise HTTPException(422, str(e)) from None
    except LookupError as e:
        raise HTTPException(404, str(e)) from None


@router.get("/deck-drafts")
def list_drafts() -> list[dict]:
    d = db()
    return [draft_view(d, r, items=False) for r in maker.drafts(d)]


@router.get("/deck-drafts/sources")
def draft_sources() -> list[dict]:
    """What a new deck can be made from: the library's books, chapters and their sections."""
    return maker.sources(db())


class DraftIn(BaseModel):
    mode: Literal["new", "improve"]
    description: str = ""  # new: what the deck should cover
    material: str = ""  # new: pasted text to draw on
    chapter_id: int | None = None  # new: a chapter of a book...
    unit_id: int | None = None  # ...or one of its sections (a Reader unit)
    parent: str = ""  # new: the deck to put it under
    card_ids: list[int] = []  # improve: the cards
    instructions: str = ""  # improve: what the learner wants


@router.post("/deck-drafts")
async def create_draft(body: DraftIn, request: Request) -> dict:
    """Start a draft: a job writes it, and the page polls GET /api/deck-drafts/{id}."""
    d = db()
    if body.mode == "new":
        draft_id = _maker_call(maker.start_new, d, body.description, body.material, body.chapter_id, body.unit_id, body.parent)
    else:
        draft_id = _maker_call(maker.start_improve, d, body.card_ids, body.instructions)
    _start(request, d, draft_id)
    return draft_view(d, maker.draft(d, draft_id))


@router.get("/deck-drafts/{draft_id}")
def get_draft(draft_id: int) -> dict:
    d = db()
    return draft_view(d, _draft(d, draft_id))


class DraftPatch(BaseModel):
    deck: str | None = None  # the deck new cards go into
    checked: bool | None = None  # tick or untick every proposed item


@router.patch("/deck-drafts/{draft_id}")
def change_draft(draft_id: int, body: DraftPatch) -> dict:
    d = db()
    _draft(d, draft_id)
    if body.deck is not None:
        _maker_call(maker.set_deck, d, draft_id, body.deck)
    if body.checked is not None:
        _maker_call(maker.tick_all, d, draft_id, body.checked)
    return draft_view(d, maker.draft(d, draft_id))


class DraftCardIn(BaseModel):
    type: str
    fields: dict
    tags: list[str] = []


class DraftItemPatch(BaseModel):
    checked: bool | None = None  # kept (saved) or not
    parts: list[DraftCardIn] | None = None  # the learner's own version of the proposed card(s)
    drop: bool = False  # a new card leaves the draft; a rewrite is withdrawn (the card stays as it is)


@router.patch("/deck-drafts/{draft_id}/items/{item_id}")
def change_draft_item(draft_id: int, item_id: int, body: DraftItemPatch) -> dict:
    d = db()
    _draft(d, draft_id)
    parts = [{"kind": p.type, "fields": p.fields, "tags": p.tags} for p in body.parts] if body.parts is not None else None
    _maker_call(maker.edit_item, d, draft_id, item_id, checked=body.checked, parts=parts, drop=body.drop)
    return draft_view(d, maker.draft(d, draft_id))


class AskIn(BaseModel):
    feedback: str


@router.post("/deck-drafts/{draft_id}/ask")
async def ask_draft(draft_id: int, body: AskIn, request: Request) -> dict:
    """A follow-up ("make #4 harder"): Claude changes the draft as it stands."""
    d = db()
    _draft(d, draft_id)
    _maker_call(maker.ask, d, draft_id, body.feedback)
    _start(request, d, draft_id)
    return draft_view(d, maker.draft(d, draft_id))


@router.post("/deck-drafts/{draft_id}/retry")
async def retry_draft(draft_id: int, request: Request) -> dict:
    """Ask again for what failed."""
    d = db()
    _settle(d, _draft(d, draft_id))
    _maker_call(maker.retry, d, draft_id)
    _start(request, d, draft_id)
    return draft_view(d, maker.draft(d, draft_id))


@router.post("/deck-drafts/{draft_id}/save")
def save_draft(draft_id: int) -> dict:
    """Add the ticked new cards and apply the ticked rewrites; the draft is then gone."""
    d = db()
    _draft(d, draft_id)
    out = _maker_call(maker.apply, d, draft_id)
    deck = store.deck(d, out["deck_id"]) if out["deck_id"] else None
    return {"added": len(out["added"]), "rewritten": len(out["rewritten"]), "deck_id": out["deck_id"], "deck": deck["name"] if deck else None, "card_ids": out["added"] + out["rewritten"]}


@router.delete("/deck-drafts/{draft_id}")
async def discard_draft(draft_id: int, request: Request) -> dict:
    d = db()
    row = _draft(d, draft_id)
    if row["job_id"]:
        request.app.state.runner.cancel(row["job_id"])
    maker.discard(d, draft_id)
    return {"deleted": True}
