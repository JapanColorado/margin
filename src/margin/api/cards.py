"""Cards, decks, card practice, rewards, card statistics and media (docs/api.md, "Cards").

Cards are scheduled by cards/schedule.py, apart from the concept model. Practice never shows a
card's answer, explanation or rubric before an attempt is recorded: an auto-graded card is
answered (`/answer`), a self-rated one revealed (`/reveal`, which records a provisional Missed
that the learner's rating then replaces). The card browser and editor (`GET /api/cards/{id}`) do
return the fields: they are the learner's own cards to edit, as in Anki's browser.
"""

from __future__ import annotations

import hashlib
import json
import logging
import mimetypes
import re
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import rewards
from .. import stats as stats_mod
from ..cards import grading, model, notetypes, schedule, search, store, variants
from ..cards.store import Scope, clock
from ..config import get_settings
from ..llm import get_llm
from .common import db, need

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api")

MEDIA_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp"}
MAX_MEDIA_BYTES = 20 * 1024 * 1024
BULK_ACTIONS = ("suspend", "unsuspend", "flag", "move", "delete", "forget", "set_due", "add_tags", "remove_tags")
MAX_DUE_DAYS = 36500


def iso(t: float | None) -> str | None:
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds") if t is not None else None


def scope_of(deck: list[int], book: list[int], tag: list[str], node: list[int], card: list[int]) -> Scope:
    return Scope(decks=deck, books=book, tags=[t for t in tag if t], nodes=node, cards=card)


# ---------------------------------------------------------------- views


def _deck_names(d) -> dict[int, str]:
    return {r["id"]: r["name"] for r in store.decks(d)}


def card_row(d, row, group=None, decks: dict[int, str] | None = None, now: float | None = None, decay: float | None = None, reported: bool | None = None) -> dict:
    """A card as the browser lists it, its question and answer as one line with each formula as
    \\(…\\) (the page draws them). decay (FSRS's, schedule.decay) and reported (an open error
    report, api/questions.py) are looked up when not given: a page of rows passes them in."""
    now = clock() if now is None else now
    group = group or store.group(d, row["group_id"])
    data = json.loads(row["data"])
    decks = decks if decks is not None else _deck_names(d)
    decay = schedule.decay(d) if decay is None else decay
    if reported is None:
        reported = d.one("SELECT 1 FROM card_reports WHERE card_id = ? AND resolved_at IS NULL", [row["id"]]) is not None
    interval = (row["due"] - row["last_review"]) / 86400 if row["stage"] > 0 and row["last_review"] else None
    return {
        "id": row["id"], "group_id": row["group_id"], "ord": row["ord"], "type": group["kind"], "note_type_id": group["note_type_id"],
        "deck": {"id": row["deck_id"], "name": decks.get(row["deck_id"], "")},
        "book_id": row["book_id"], "node_id": row["node_id"], "page": row["page"],
        "question": model.plain(data.get("question", ""), math=True)[:300] if group["kind"] == "custom" else model.sort_text(group["kind"], json.loads(group["fields"]), math=True), "answer": model.answer_text(data, math=True), "tags": group["tags"].split(),
        "state": ("new", "learning", "learned", "relearning")[row["stage"]], "due": iso(row["due"]) if row["stage"] else None,
        "interval_days": round(interval, 2) if interval is not None else None,
        "stability": row["stability"], "difficulty": row["difficulty"], "retrievability": schedule.recall(row["stability"], row["last_review"], now, decay),
        "reps": row["reps"], "lapses": row["lapses"], "suspended": bool(row["suspended"]), "flag": row["flag"],
        "varied": variants.is_varied(row), "varies": data.get("varies"),
        "created_at": iso(row["created_at"]), "updated_at": iso(max(row["updated_at"] or 0, group["updated_at"])),
        "source_ref": row["source_ref"], "reported": reported, "last_review": iso(row["last_review"]),
    }  # fmt: skip


def card_detail(d, row) -> dict:
    """A card for the editor: its row, its group's fields, the version practice shows, its
    siblings, and its reviews."""
    group = store.group(d, row["group_id"])
    out = card_row(d, row, group)
    out.update(
        fields=json.loads(group["fields"]), data=json.loads(row["data"]),
        variant=json.loads(row["variant"]) if variants.is_varied(row) else None,
        siblings=[c["id"] for c in store.group_cards(d, row["group_id"]) if c["id"] != row["id"]],
        media=[model.media_url(n) for n in model.media_files(group["kind"], json.loads(group["fields"]))],
        reviews=[review_row(r) for r in store.reviews(d, row["id"])],
        reports=[report_row(r) for r in d.all("SELECT * FROM card_reports WHERE card_id = ? AND resolved_at IS NULL ORDER BY id", [row["id"]])],
        rewritten_at=iso(d.val("SELECT MAX(created_at) FROM card_rewrites WHERE card_id = ?", [row["id"]])),
    )  # fmt: skip
    return out


def report_row(r) -> dict:
    """An open error report on a card ("Report error" in Practice)."""
    return {"id": r["id"], "reason": r["reason"], "note": r["note"], "suspended": bool(r["suspended"]), "created_at": iso(r["created_at"])}


def review_row(r) -> dict:
    return {
        "id": r["id"], "rating": r["rating"], "confidence": r["confidence"], "verdict": r["verdict"], "source": r["source"],
        "reviewed_at": iso(r["reviewed_at"]), "duration_ms": r["duration"], "was_new": bool(r["was_new"]),
    }  # fmt: skip


def prompt_view(data: dict) -> dict:
    """What practice shows before an attempt: nothing of the answer, explanation or rubric."""
    kind = data.get("type")
    out: dict[str, Any] = {"type": kind, "question": data.get("question", ""), "html": bool(data.get("html"))}
    if kind == "choice":
        out["choices"] = list(data.get("choices") or [])
    elif kind == "calculation":
        out["unit"] = data.get("unit", "")
    elif kind == "image_labels":
        out.update(image=data.get("image", ""), active=data.get("active"), shapes=[{k: v for k, v in s.items() if k != "text"} for s in data.get("shapes", [])])
    return out


def answer_view(data: dict) -> dict:
    """What is shown once the attempt is recorded."""
    out = grading.shown_answer(data)
    if data.get("type") == "image_labels":
        out["shapes"] = data.get("shapes", [])
        out["active"] = data.get("active")
    return out


def schedule_view(d, row) -> dict:
    now = clock()
    return {
        "state": ("new", "learning", "learned", "relearning")[row["stage"]], "due": iso(row["due"]),
        "in": schedule.format_interval(row["due"] - now) if row["stage"] else None, "reps": row["reps"], "lapses": row["lapses"],
    }  # fmt: skip


def practice_card(d, row, now: float) -> dict:
    data = variants.shown(row)
    deck = store.deck(d, row["deck_id"])
    group = store.group(d, row["group_id"])
    return {  # type: the card's own (a both-ways card's prompt is drawn as a self-check: prompt.type)
        "id": row["id"], "type": group["kind"], "version": variants.version(data), "varied": variants.is_varied(row) and data != json.loads(row["data"]),
        "prompt": prompt_view(data), "deck": {"id": row["deck_id"], "name": deck["name"] if deck else ""}, "book_id": row["book_id"], "node_id": row["node_id"],
        "page": row["page"], "new": row["stage"] == 0, "tier": schedule.tier(row, now), "self_rated": data.get("type") in model.SELF_RATED,
        "previews": {str(k): v for k, v in schedule.previews(d, row, now).items()}, "retrievability": schedule.retrievability(d, row, now),
        "flag": row["flag"], "tags": group["tags"].split(), "note_type": _note_type_style(d, group, row["ord"]),
    }  # fmt: skip


def _note_type_style(d, group, ord: int = 0) -> dict | None:
    """A note type's card: its note type's name and style sheet, which the page confines to the
    face, and its template's number (1-based: the face gets Anki's class card<n>)."""
    nt = store.group_note_type(d, group)
    return {"id": nt.id, "name": nt.name, "css": nt.css, "template": ord + 1} if nt is not None else None


def _graded_version(row, version: str | None) -> dict:
    """The version of a card the learner was shown, by the fingerprint the practice view gave."""
    shown = variants.shown(row)
    if not version or version == variants.version(shown):
        return shown
    for candidate in (json.loads(row["data"]), json.loads(row["variant"]) if variants.is_varied(row) else None):
        if candidate is not None and variants.version(candidate) == version:
            return candidate
    raise HTTPException(409, "This card changed since it was shown. Load it again.")


# ---------------------------------------------------------------- practice


class AnswerBody(BaseModel):
    response: dict[str, Any] = {}
    confidence: int
    version: str | None = None
    duration_ms: int = 0


class RevealBody(BaseModel):
    version: str | None = None
    duration_ms: int = 0


def _after_review(d, card_id: int, background: BackgroundTasks) -> list[dict]:
    """After a card's review is recorded: ask for its next version in the background, and count
    the rewards."""
    row = store.card(d, card_id)
    if row is not None and variants.enabled() and variants.wants_variant(row):
        background.add_task(variants.make, d, card_id)
    return rewards.catch_up(d)


@router.post("/cards/{card_id}/answer")
async def answer_card(card_id: int, body: AnswerBody, background: BackgroundTasks) -> dict:
    d = db()
    row = need(store.card(d, card_id), "card")
    data = _graded_version(row, body.version)
    kind = data.get("type")
    if kind in model.SELF_RATED:
        raise HTTPException(409, "You rate this card yourself: reveal it, then rate it.")
    if body.confidence not in (1, 2, 3):
        raise HTTPException(422, "Tap how sure you are first.")
    rewards.load(d)  # so this review is counted as earned, not taken in quietly
    now = clock()
    previews = schedule.previews(d, row, now)
    grade, pending = None, False
    if kind in model.AUTO_GRADED:
        try:
            verdict = grading.grade_local(data, body.response)
        except grading.AnswerError as e:
            raise HTTPException(422, str(e)) from None
        rating = grading.rating_for(verdict, body.confidence)
    else:
        text = grading.response_text(body.response)
        if not text:
            raise HTTPException(422, "Write an answer, or show the answer instead.")
        try:
            grade = await grading.grade_short(get_llm(), data, text)
            verdict = grade["verdict"]
            rating = grading.rating_for(verdict, body.confidence)
        except Exception as e:  # practice goes on: the learner rates their answer against the model answer
            log.warning("card %s: grading failed (%s)", card_id, e)
            verdict, rating, pending = None, 1, True
    rid = schedule.review(
        d, card_id, rating, now, response=body.response, verdict=verdict, confidence=body.confidence, grade=grade, duration=body.duration_ms
    )
    events = _after_review(d, card_id, background)
    after = store.card(d, card_id)
    return {
        "review_id": rid, "verdict": verdict, "rating": rating, "pending": pending, "answer": answer_view(data),
        "grade": {k: grade[k] for k in ("score", "points", "wrong_claims", "feedback_md")} if grade else None,
        "previews": {str(k): v for k, v in previews.items()}, "schedule": schedule_view(d, after), "rewards": events,
    }  # fmt: skip


@router.post("/cards/{card_id}/reveal")
def reveal_card(card_id: int, body: RevealBody, background: BackgroundTasks) -> dict:
    """Show the answer without answering (a self-rated card's only way; for others, "show me").
    Recorded at once as Missed, which the learner's rating then replaces."""
    d = db()
    row = need(store.card(d, card_id), "card")
    data = _graded_version(row, body.version)
    rewards.load(d)
    now = clock()
    previews = schedule.previews(d, row, now)
    rid = schedule.review(d, card_id, 1, now, duration=body.duration_ms)
    events = _after_review(d, card_id, background)
    return {
        "review_id": rid, "verdict": None, "rating": 1, "pending": data.get("type") in model.SELF_RATED, "answer": answer_view(data), "grade": None,
        "previews": {str(k): v for k, v in previews.items()}, "schedule": schedule_view(d, store.card(d, card_id)), "rewards": events,
    }  # fmt: skip


class RateBody(BaseModel):
    rating: int | None = None
    verdict: Literal["correct", "partial", "incorrect"] | None = None


@router.post("/cards/reviews/{review_id}/rate")
def rate_review(review_id: int, body: RateBody) -> dict:
    """Change a review's rating (a self-rated card's rating after its reveal, a derived rating the
    learner disagrees with) or overrule a short answer's verdict, which sets the rating it earns
    at the confidence tapped. The card's schedule is replayed."""
    d = db()
    r = need(d.one("SELECT * FROM card_reviews WHERE id = ?", [review_id]), "review")
    if body.rating is None and body.verdict is None:
        raise HTTPException(422, "Give a rating or a verdict.")
    if body.rating is not None and body.rating not in (1, 2, 3, 4):
        raise HTTPException(422, "A rating is 1, 2, 3 or 4.")
    rating = body.rating if body.rating is not None else grading.rating_for(body.verdict, r["confidence"])
    schedule.rerate(d, review_id, rating, body.verdict, set_verdict=body.verdict is not None)
    row = store.card(d, r["card_id"])
    return {"review_id": review_id, "rating": rating, "verdict": body.verdict if body.verdict is not None else r["verdict"], "schedule": schedule_view(d, row)}


# ---------------------------------------------------------------- scopes, stats, tags


def deck_rows(d, now: float | None = None, review_cap: int | None = None) -> list[dict]:
    counts = schedule.deck_counts(d, now, review_cap)
    rows = store.decks(d)
    by_name = {r["name"]: r["id"] for r in rows}
    return [
        {"id": r["id"], "name": r["name"], "short": r["name"].rsplit("::", 1)[-1], "parent_id": by_name.get(r["name"].rsplit("::", 1)[0]) if "::" in r["name"] else None,
         "depth": r["name"].count("::"), **counts.get(r["id"], {"due": 0, "new": 0, "total": 0})}
        for r in rows
    ]  # fmt: skip


@router.get("/cards/stats")
def card_stats(
    deck: list[int] = Query([]), book: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]), card: list[int] = Query([])
) -> dict:
    return stats_mod.compute(db(), scope_of(deck, book, tag, node, card))


# ---------------------------------------------------------------- the cards' FSRS parameters


def fsrs_status(d) -> dict:
    import importlib.util

    custom = bool(d.kv_get(schedule.PARAMETERS_KEY))
    return {
        "custom": custom, "parameters": list(schedule.parameters(d)), "optimizable_reviews": schedule.optimizable_reviews(d),
        "min_optimize_reviews": schedule.MIN_OPTIMIZE_REVIEWS, "can_optimize": importlib.util.find_spec("torch") is not None,
    }  # fmt: skip


@router.get("/cards/fsrs")
def get_fsrs() -> dict:
    """The FSRS weights cards are scheduled with: fitted (or imported) ones, or FSRS's defaults."""
    return fsrs_status(db())


def _optimize(d) -> dict:
    n = schedule.optimizable_reviews(d)
    if n < schedule.MIN_OPTIMIZE_REVIEWS:
        raise HTTPException(409, f"There are {n} reviews to learn from; fitting needs at least {schedule.MIN_OPTIMIZE_REVIEWS} (reviews of cards after their first). Until then FSRS's defaults are a better bet.")
    if not fsrs_status(d)["can_optimize"]:
        raise HTTPException(409, "Fitting needs PyTorch, which is not installed on this server (pixi installs it; the Docker image leaves it out).")
    old = schedule.parameters(d)
    try:
        weights = schedule.fit(schedule.review_logs(d))
    except Exception as e:  # the optimiser's own failures, reported as they are
        raise HTTPException(500, f"Fitting failed: {e}") from e
    changed = max(abs(a - b) for a, b in zip(old, weights)) >= 1e-4 if len(old) == len(weights) else True
    if changed:
        try:
            schedule.set_parameters(d, weights)
        except ValueError as e:
            raise HTTPException(422, f"These parameters cannot be used: {e}") from e
    return {**fsrs_status(d), "changed": changed}


@router.post("/cards/fsrs/optimize")
async def optimize_fsrs() -> dict:
    """Fit FSRS's weights to the card reviews and use them from now on (cards keep their memory
    state; later intervals follow the new weights). Takes seconds to minutes of PyTorch, off the
    event loop."""
    import asyncio

    return await asyncio.to_thread(_optimize, db())


@router.post("/cards/fsrs/reset")
def reset_fsrs() -> dict:
    """Back to FSRS's default weights."""
    d = db()
    schedule.set_parameters(d, None)
    return {**fsrs_status(d), "changed": True}


@router.get("/cards/tags")
def card_tags() -> list[str]:
    return store.all_tags(db())


# ---------------------------------------------------------------- browsing and editing


@router.get("/cards")
def list_cards(
    q: str = "", sort: str = "added", desc: bool = False, offset: int = 0, limit: int = Query(100, ge=1, le=1000),
    deck: list[int] = Query([]), book: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]), card: list[int] = Query([]),
) -> dict:  # fmt: skip
    """Cards a search finds (Anki's syntax, cards/search.py), in a scope, sorted by a browser column."""
    d = db()
    if sort not in search.SORTS:
        raise HTTPException(422, f"sort is one of {', '.join(search.SORTS)}")
    try:
        ids = search.card_ids(d, q, sort=sort, descending=desc)
    except search.SearchError as e:
        raise HTTPException(422, str(e)) from None
    scope = scope_of(deck, book, tag, node, card)
    if not scope.empty():
        inside = {r["id"] for r in store.cards(d, scope=scope)}
        ids = [i for i in ids if i in inside]
    page = ids[offset : offset + limit]
    rows = {r["id"]: r for r in store.cards(d, f"id IN ({','.join('?' * len(page))})", page)} if page else {}
    groups = {g["id"]: g for g in d.all(f"SELECT * FROM card_groups WHERE id IN ({','.join('?' * len(rows))})", [r["group_id"] for r in rows.values()])} if rows else {}
    decks = _deck_names(d)
    now = clock()
    decay = schedule.decay(d)
    reported = {r[0] for r in d.all(f"SELECT DISTINCT card_id FROM card_reports WHERE resolved_at IS NULL AND card_id IN ({','.join('?' * len(page))})", page)} if page else set()
    return {"total": len(ids), "cards": [card_row(d, rows[i], groups[rows[i]["group_id"]], decks, now, decay, i in reported) for i in page if i in rows]}


@router.get("/cards/ids")
def card_ids(
    q: str = "", sort: str = "added", desc: bool = False,
    deck: list[int] = Query([]), book: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]), card: list[int] = Query([]),
) -> dict:  # fmt: skip
    """The ids of every card a search finds, in order: the browser's "select all" across pages."""
    d = db()
    if sort not in search.SORTS:
        raise HTTPException(422, f"sort is one of {', '.join(search.SORTS)}")
    try:
        ids = search.card_ids(d, q, sort=sort, descending=desc)
    except search.SearchError as e:
        raise HTTPException(422, str(e)) from None
    scope = scope_of(deck, book, tag, node, card)
    if not scope.empty():
        inside = {r["id"] for r in store.cards(d, scope=scope)}
        ids = [i for i in ids if i in inside]
    return {"ids": ids}


class CardIn(BaseModel):
    type: str
    fields: dict[str, Any]
    note_type_id: int | None = None  # type "custom": its note type
    deck_id: int | None = None
    deck: str | None = None
    tags: list[str] = []
    book_id: int | None = None
    node_id: int | None = None
    page: int | None = None


def _deck_id(d, deck_id: int | None, name: str | None) -> int:
    if deck_id is not None:
        need(store.deck(d, deck_id), "deck")
        return deck_id
    return store.ensure_deck(d, name or store.DEFAULT_DECK)


def _note_type(d, kind: str, note_type_id: int | None) -> notetypes.NoteType | None:
    if kind != "custom":
        return None
    if note_type_id is None:
        raise HTTPException(422, "A card of a note type needs note_type_id.")
    return need(notetypes.get(d, note_type_id), "note type")


def _clean(kind: str, fields: dict, nt: notetypes.NoteType | None = None) -> tuple[str, dict]:
    kind = model.kind_name(kind)
    try:
        return kind, model.clean_fields(kind, fields, nt)
    except model.CardError as e:
        raise HTTPException(422, str(e)) from None


def _links(d, book_id: int | None, node_id: int | None) -> None:
    if book_id is not None:
        need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    if node_id is not None:
        need(d.one("SELECT id FROM nodes WHERE id = ?", [node_id]), "concept")


@router.post("/cards")
def create_card(body: CardIn) -> dict:
    """A new card (a fill-in-the-blank or both-ways self-check makes one per blank or side)."""
    d = db()
    nt = _note_type(d, model.kind_name(body.type), body.note_type_id)
    kind, fields = _clean(body.type, body.fields, nt)
    _links(d, body.book_id, body.node_id)
    deck_id = _deck_id(d, body.deck_id, body.deck)
    tags = [t for t in (model.clean_tag(t) for t in body.tags) if t]
    group_id = store.add_group(d, kind, fields, deck_id, tags=tags, book_id=body.book_id, node_id=body.node_id, page=body.page, nt=nt)
    return {"group_id": group_id, "cards": [card_row(d, c) for c in store.group_cards(d, group_id)]}


@router.get("/cards/{card_id}")
def get_card(card_id: int) -> dict:
    d = db()
    return card_detail(d, need(store.card(d, card_id), "card"))


class CardPatch(BaseModel):
    type: str | None = None
    fields: dict[str, Any] | None = None
    note_type_id: int | None = None  # type "custom": its note type (another one changes the card's note type)
    tags: list[str] | None = None
    deck_id: int | None = None
    deck: str | None = None
    suspended: bool | None = None
    flag: int | None = None
    varies: bool | None = None
    book_id: int | None = None
    node_id: int | None = None
    page: int | None = None


@router.patch("/cards/{card_id}")
def edit_card(card_id: int, body: CardPatch) -> dict:
    """Edit a card. Its type, fields and tags belong to its group, so they change its siblings
    too; deck, suspension, flag and links are this card's own. Fields that leave out a blank a
    reviewed card stands for keep that card (store.update_group)."""
    d = db()
    row = need(store.card(d, card_id), "card")
    group = store.group(d, row["group_id"])
    sent = body.model_fields_set
    fields = None
    kind = group["kind"]
    nt = None
    if body.fields is not None or body.type is not None or body.varies is not None or body.note_type_id is not None:
        new_kind = model.kind_name(body.type or group["kind"])
        nt = _note_type(d, new_kind, body.note_type_id if body.note_type_id is not None else group["note_type_id"])
        kind, fields = _clean(new_kind, body.fields if body.fields is not None else json.loads(group["fields"]), nt)
        if body.varies is not None:
            if kind not in variants.TYPES:
                raise HTTPException(422, "Only calculation and multiple-choice cards get new versions.")
            fields["varies"] = body.varies
    tags = [t for t in (model.clean_tag(t) for t in body.tags) if t] if body.tags is not None else None
    if fields is not None or tags is not None:
        try:
            store.update_group(d, row["group_id"], fields, tags, kind=kind, nt=nt)
        except model.CardError as e:
            raise HTTPException(422, str(e)) from None
    cols: dict[str, Any] = {}
    if body.deck_id is not None or body.deck is not None:
        cols["deck_id"] = _deck_id(d, body.deck_id, body.deck)
    if body.suspended is not None:
        cols["suspended"] = int(body.suspended)
    if body.flag is not None:
        if not 0 <= body.flag <= 7:
            raise HTTPException(422, "A flag is 0 (none) to 7.")
        cols["flag"] = body.flag
    if "book_id" in sent or "node_id" in sent:
        _links(d, body.book_id if "book_id" in sent else None, body.node_id if "node_id" in sent else None)
        cols.update({k: getattr(body, k) for k in ("book_id", "node_id") if k in sent})
    if "page" in sent:
        cols["page"] = body.page
    if cols:
        store.update_card(d, card_id, **cols, updated_at=clock())
    row = store.card(d, card_id)
    if row is None:  # an edit can't remove a reviewed card, but a never-reviewed one may go
        raise HTTPException(409, "The edit removed this card (its blank or side is gone).")
    return card_detail(d, row)


@router.delete("/cards/{card_id}")
def delete_card(card_id: int) -> dict:
    d = db()
    need(store.card(d, card_id), "card")
    store.delete_cards(d, [card_id])
    return {"deleted": 1}


class BulkBody(BaseModel):
    ids: list[int]
    action: str
    flag: int | None = None
    deck_id: int | None = None
    deck: str | None = None
    tags: list[str] = []
    days_from: int | None = None  # set_due: due in this many days (0 today), or spread from here...
    days_to: int | None = None  # ...to here


@router.post("/cards/bulk")
def bulk_cards(body: BulkBody) -> dict:
    """One action on many cards (the browser's selection). set_due leaves new cards new and says
    how many it moved; forget and set_due are logged, so a card's replay keeps them."""
    d = db()
    if body.action not in BULK_ACTIONS:
        raise HTTPException(422, f"action is one of {', '.join(BULK_ACTIONS)}")
    ids = [r["id"] for r in store.cards(d, f"id IN ({','.join('?' * len(body.ids))})", body.ids)] if body.ids else []
    now = clock()
    if body.action in ("suspend", "unsuspend"):
        store.update_cards(d, ids, suspended=int(body.action == "suspend"), updated_at=now)
    elif body.action == "flag":
        if body.flag is None or not 0 <= body.flag <= 7:
            raise HTTPException(422, "A flag is 0 (none) to 7.")
        store.update_cards(d, ids, flag=body.flag, updated_at=now)
    elif body.action == "move":
        store.update_cards(d, ids, deck_id=_deck_id(d, body.deck_id, body.deck), updated_at=now)
    elif body.action == "delete":
        store.delete_cards(d, ids)
    elif body.action == "forget":
        schedule.forget(d, ids, now)
    elif body.action == "set_due":
        lo, hi = body.days_from, body.days_to if body.days_to is not None else body.days_from
        if lo is None or not 0 <= lo <= hi <= MAX_DUE_DAYS:
            raise HTTPException(422, "Give a number of days (0 is today), or a range like 3 to 7.")
        return {"changed": schedule.set_due(d, ids, lo, hi, now)}
    else:
        groups = {r["group_id"] for r in store.cards(d, f"id IN ({','.join('?' * len(ids))})", ids)} if ids else set()
        tags = [t for t in (model.clean_tag(t) for t in body.tags) if t]
        (store.add_tags if body.action == "add_tags" else store.remove_tags)(d, groups, tags)
    return {"changed": len(ids)}


# ---------------------------------------------------------------- decks


class DeckIn(BaseModel):
    name: str


@router.get("/decks")
def list_decks() -> list[dict]:
    return deck_rows(db())


@router.post("/decks")
def create_deck(body: DeckIn) -> dict:
    d = db()
    if not store.deck_name(body.name):
        raise HTTPException(422, "A deck needs a name.")
    deck_id = store.ensure_deck(d, body.name)
    return next(r for r in deck_rows(d) if r["id"] == deck_id)


@router.patch("/decks/{deck_id}")
def rename_deck(deck_id: int, body: DeckIn) -> dict:
    """Rename a deck, or move it by changing its path (`A::B`); its subdecks go with it. Onto an
    existing deck's name, it merges into that deck."""
    d = db()
    need(store.deck(d, deck_id), "deck")
    if not store.deck_name(body.name):
        raise HTTPException(422, "A deck needs a name.")
    try:
        new_id = store.rename_deck(d, deck_id, body.name)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    return next(r for r in deck_rows(d) if r["id"] == new_id)


@router.delete("/decks/{deck_id}")
def delete_deck(deck_id: int) -> dict:
    """Delete a deck and the decks under it, when none of them holds a card (cards are moved or
    deleted first, from the browser, so a deck can't take a history with it by accident)."""
    d = db()
    need(store.deck(d, deck_id), "deck")
    held = store.count_cards(d, scope=Scope(decks=[deck_id]))
    if held:
        raise HTTPException(409, f"This deck holds {held} card{'s' if held != 1 else ''}. Move or delete them first.")
    store.delete_deck(d, deck_id)
    return {"deleted_cards": 0}


# ---------------------------------------------------------------- rewards


@router.get("/rewards")
def get_rewards(since: int | None = None) -> dict:
    """Rewards: level, XP, streak, goal, calendar, achievements, and the events earned after
    `since` (an event id; none: no events, only the status)."""
    d = db()
    rewards.catch_up(d)
    return {**rewards.status(d), "events": rewards.events_since(d, since) if since is not None else []}


class FinishedBody(BaseModel):
    caught_up: bool = False
    quick: bool = False


@router.post("/rewards/finished")
def rewards_finished(body: FinishedBody) -> dict:
    d = db()
    events = rewards.finished(d, body.caught_up, body.quick)
    return {**rewards.status(d), "events": events}


@router.post("/rewards/reset")
def rewards_reset() -> dict:
    """Start XP, level, achievements, streak and daily goals over (rewards.reset). No learning
    data changes: card reviews and attempts stay, and so do schedules."""
    d = db()
    rewards.catch_up(d)  # what was earned so far is settled first, so nothing is left pending past the reset
    rewards.reset(d)
    return {**rewards.status(d), "events": []}


# ---------------------------------------------------------------- media


def media_dir():
    p = get_settings().home / "media"
    p.mkdir(parents=True, exist_ok=True)
    return p


SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")


@router.post("/media")
async def upload_media(file: UploadFile = File(...)) -> dict:
    """Store an image for cards; fields refer to it by the URL returned. Named by its content, so
    the same image uploaded twice is one file."""
    data = await file.read(MAX_MEDIA_BYTES + 1)
    if len(data) > MAX_MEDIA_BYTES:
        raise HTTPException(413, "That image is too large (20 MB at most).")
    suffix = ("." + (file.filename or "").rsplit(".", 1)[-1].lower()) if "." in (file.filename or "") else mimetypes.guess_extension(file.content_type or "") or ""
    if suffix == ".jpe":
        suffix = ".jpg"
    if suffix not in MEDIA_TYPES:
        raise HTTPException(415, "Cards take images: PNG, JPEG, GIF, WebP, SVG, AVIF or BMP.")
    name = hashlib.sha256(data).hexdigest()[:24] + suffix
    path = media_dir() / name
    if not path.exists():
        path.write_bytes(data)
    return {"name": name, "url": model.media_url(name)}


@router.get("/media/{name}")
def get_media(name: str) -> FileResponse:
    if not SAFE_NAME.match(name) or ".." in name:
        raise HTTPException(404, "no such image")
    path = media_dir() / name
    if not path.is_file():
        raise HTTPException(404, "no such image")
    headers = {"Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff"}
    if path.suffix == ".svg":  # an SVG can hold script: never run it in the app's origin
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    return FileResponse(path, headers=headers)
