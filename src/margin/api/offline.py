"""Offline practice: a batch of Practice's questions for a scope, carried to the phone
with their answers encoded, and the sync of what was answered without a connection.

The batch (`GET /api/practice/offline-batch`) is what Practice would serve in the scope if every
answer were right (learner/practice.py: batch): concept problems and cards, each with its answer
in `sealed` (base64 of JSON: encoded, not encrypted, so the phone can grade without the server),
and the images the page should keep (card images, and the book's figures shown with a question).

The sync (`POST /api/practice/offline-sync`) takes the device's events in the order they happened,
each with an id the device made and the time it happened, and replays them:

- `item`: an answer to a concept problem, through the same code as a live answer
  (study.commit_answer) at its own time. Free text is graded now by the grader.
- `card`: a card answered (or revealed) on the device, with the rating the device showed, at its
  own time (cards/schedule.review, which puts an answer older than the card's last review in its
  place and replays the card: `rebuild_card`). A short answer the learner rated on the device keeps
  that rating and is not graded; one left unrated is graded now.
- `rate`: a rating (or a short answer's verdict) changed on the device after the answer, as
  POST /api/cards/reviews/{id}/rate does.
- `score`: the learner's own score for a written answer, which stands only if the grader cannot be
  reached during the sync either (as the spot-check does online).

Every event is applied once: its id is kept in `offline_events` with what the sync answered, so a
batch sent again (a lost response, a second tap) changes nothing and gets the same answers back.
A concept answer older than something already in the concept's history is recorded, then the
concept is replayed in time order (`learner.model.rebuild_node`). Rewards are counted from the
synced attempts afterwards (rewards.catch_up), at the times they were given.
"""

from __future__ import annotations

import base64
import json
import logging
import re
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, Field

from .. import rewards
from ..cards import grading, model, schedule, store, variants
from ..config import get_settings
from ..learner import model as lm
from ..learner import practice
from ..llm import get_llm
from ..pipeline import bookfig
from ..util import jdump, jload, now, now_iso, parse_iso
from .common import db, graph_reveal, node_citations, option_order

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.offline")

MAX_EVENTS = 2000  # in one sync


def seal(obj: dict) -> str:
    """Answers travel with an offline batch so the phone can grade without the server. They are
    encoded, not encrypted: this keeps them out of casual sight, nothing more."""
    return base64.b64encode(json.dumps(obj, ensure_ascii=False).encode()).decode()


def item_key(d, row) -> dict:
    """What the phone needs to grade an item and show its result."""
    p = jload(row["payload"], {})
    out: dict = {"kind": row["kind"], "solution_md": p.get("solution_md") or p.get("model_answer_md") or "", "citations": node_citations(d, row["node_id"], place=False)}
    if row["kind"] == "numeric":
        out.update({"exact": row["exact"], "integer": bool((p.get("answer") or {}).get("integer"))})
        out["mistakes"] = [{"option": None, "value": m["value"], "why_md": m["why_md"]} for m in p.get("mistakes") or [] if m.get("value") is not None]
    elif row["kind"] == "choice":
        order = option_order(row["id"], len(p.get("options_md") or []))
        out["correct_index"] = order.index(row["correct_index"]) if row["correct_index"] in order else None
        out["mistakes"] = [{"option": order.index(m["option"]), "value": None, "why_md": m["why_md"]} for m in p.get("mistakes") or [] if m.get("option") in order]
    elif row["kind"] == "graph":
        out["graph"] = graph_reveal(p)
    else:
        out["points"] = p.get("points") or []
    return out


def card_key(data: dict) -> dict:
    """What the phone needs to grade a card (choice, true / false, calculation) and to show its
    answer: what the server sends once an attempt is recorded (cards.answer_view), with a
    calculation's tolerance and a short answer's key points."""
    from .cards import answer_view

    out = {"type": data.get("type"), **answer_view(data)}
    if data.get("type") == "calculation":
        out["tolerance"] = data.get("tolerance")
    if data.get("type") == "short_answer":
        out["points"] = grading.rubric_points(data)
    return out


def media_of(card: dict, key: dict) -> list[str]:
    """The images a card shows (served from /api/media/), for the page to keep with the batch."""
    p = card["prompt"]
    texts = [p.get("question"), *(p.get("choices") or []), key.get("answer"), key.get("explanation"), key.get("rubric")]
    joined = " ".join(str(t) for t in texts if t)
    refs = re.findall(r'<img[^>]+src="([^"]+)"', joined, re.I) + re.findall(r"!\[[^\]]*\]\(<?([^)>\s]+)>?\)", joined)
    if p.get("image"):
        refs.append(p["image"])
    return [model.media_url(n) for n in (model.media_name(r) for r in refs) if n]


@router.get("/practice/offline-batch")
def offline_batch(
    deck: list[int] = Query([]), book: list[int] = Query([]), chapter: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]),
    n: int | None = Query(None, ge=1, le=practice.BATCH_MAX),
) -> dict:  # fmt: skip
    """A batch of Practice's questions for a scope (the same query as GET /api/practice/next), in
    the order Practice would serve them if every answer were right, each with its answer encoded.
    Without n, a day's worth (learner/practice.py: batch)."""
    from .learn import mix_of

    d = db()
    mix = mix_of(d, deck, book, chapter, tag, node)
    entries, media = [], []
    for e in practice.batch(d, mix, n):
        if e["kind"] == "item":
            row = d.one("SELECT * FROM items WHERE id = ?", [e["item"]["item_id"]])
            media += bookfig.figure_urls(e["item"].get("book_figures") or [])
            entries.append({**e, "sealed": seal(item_key(d, row))})
        else:
            key = card_key(variants.shown(store.card(d, e["card"]["id"])))
            media += media_of(e["card"], key)
            entries.append({**e, "sealed": seal(key)})
    return {
        "generated_at": now_iso(),
        "scope": {"decks": list(mix.decks), "books": list(mix.books), "chapters": list(mix.chapters), "tags": list(mix.tags), "nodes": list(mix.nodes)},
        "calibration_levels": get_settings().calibration_levels,
        "batch": entries,
        "media": list(dict.fromkeys(media)),
    }


# ---------------------------------------------------------------- the sync


class OfflineEvent(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    kind: Literal["item", "card", "rate", "score", "read", "open", "done", "note_new", "note_edit", "note_delete"]
    ts: str
    # item: an answer to a concept problem
    item_id: int | None = None
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int | None = None
    latency_ms: int = 0
    context: str | None = None
    unknown: bool = False
    # card: answered (response) or revealed (no response), with the rating the device showed
    card_id: int | None = None
    version: str | None = None
    response: dict[str, Any] | None = None
    verdict: Literal["correct", "partial", "incorrect"] | None = None
    rating: int | None = None
    duration_ms: int = 0
    # rate / score: a change to an earlier event (by its id); note_edit / note_delete: the note_new
    # event that wrote the note, when it has no server id yet
    of: str | None = None
    score: float | None = None
    # read (an answer to a stop: item_id, text, choice_index, graph, confidence, latency_ms,
    # unknown as for `item`), open, done, and notes (api/offline_read.py)
    unit_id: int | None = None
    seconds: float | None = None
    book_id: int | None = None
    note_id: int | None = None
    body: str | None = None
    quote: str | None = None
    context_before: str | None = None
    context_after: str | None = None
    page: int | None = None


class SyncBody(BaseModel):
    events: list[OfflineEvent]


class Refused(Exception):
    """An event that cannot be applied, ever (its question is gone, say): reported, kept as applied."""


def _when(ts: str) -> datetime:
    """An event's time in UTC, no later than now (a phone clock ahead of the server's must not
    put an answer in the future)."""
    try:
        t = parse_iso(ts.replace("Z", "+00:00"))
    except ValueError:
        raise Refused(f"bad time {ts!r}") from None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return min(t.astimezone(timezone.utc), now()).replace(microsecond=0)


def _applied(d, event_id: str) -> dict | None:
    """What an event already applied came to, or None. Also an answer whose record of being
    applied was never written (the server stopped half way): its attempt or review carries the id."""
    row = d.one("SELECT result FROM offline_events WHERE id = ?", [event_id])
    if row is not None:
        return json.loads(row["result"])
    a = d.one("SELECT id, context FROM attempts WHERE client_id = ?", [event_id])
    if a is not None:
        return {"id": event_id, "kind": "read" if a["context"] == "read" else "item", "ok": True, "attempt_id": a["id"]}
    n = d.one("SELECT id FROM notes WHERE source_ref = ?", [f"offline:{event_id}"])
    if n is not None:
        return {"id": event_id, "kind": "note_new", "ok": True, "note_id": n["id"]}
    r = d.one("SELECT id, card_id FROM card_reviews WHERE source_ref = ?", [f"offline:{event_id}"])
    if r is not None:
        return {"id": event_id, "kind": "card", "ok": True, "review_id": r["id"], "card_id": r["card_id"]}
    return None


def _offline_session(d, book_id: int, when: datetime) -> int:
    """The session offline answers are logged under: one per book per local day they were given."""
    from .learn import local_day

    day = local_day(when)
    iso = when.isoformat(timespec="seconds")
    row = d.one("SELECT id, started_at, ended_at FROM sessions WHERE kind = 'offline' AND book_id = ? AND note = ?", [book_id, day])
    if row is None:
        return d.insert("sessions", kind="offline", book_id=book_id, started_at=iso, ended_at=iso, note=day)
    d.update("sessions", row["id"], started_at=min(row["started_at"], iso), ended_at=max(row["ended_at"] or iso, iso))
    return row["id"]


def _event_ts(r) -> datetime:
    t = parse_iso(r["ts"])
    return t if t.tzinfo is not None else t.replace(tzinfo=timezone.utc)


def _find_late(d, last_event: int, late: dict[int, set[int]]) -> None:
    """Evidence recorded after `last_event` that is older than something already in a concept's
    history (this one's, or a prerequisite credited by it): that concept is replayed in time order
    once the sync is done."""
    for e in d.all("SELECT id, node_id, ts FROM learner_events WHERE id > ?", [last_event]):
        later = d.all("SELECT ts FROM learner_events WHERE node_id = ? AND id <= ?", [e["node_id"], last_event])
        if any(_event_ts(x) > _event_ts(e) for x in later):
            late.setdefault(e["node_id"], set()).add(e["id"])
        elif e["node_id"] in late:
            late[e["node_id"]].add(e["id"])


async def _item(d, ev: OfflineEvent, when: datetime, late: dict[int, set[int]]) -> dict:
    from . import study

    if ev.item_id is None:
        raise Refused("no question")
    try:
        row = study._item(ev.item_id, study.ANSWERABLE)
    except HTTPException:
        raise Refused("This question no longer exists.") from None
    if row["status"] != "verified":
        raise Refused("This question was withdrawn.")
    last_event = d.val("SELECT MAX(id) FROM learner_events", default=0)
    sid = _offline_session(d, row["book_id"], when)
    body = study.AnswerBody(
        session_id=sid, text=ev.text, choice_index=ev.choice_index, graph=ev.graph, confidence=ev.confidence if ev.confidence in (1, 2, 3) else 2,
        latency_ms=max(0, ev.latency_ms), context=ev.context, unknown=ev.unknown,
    )  # fmt: skip
    try:
        r = await study.commit_answer(d, row, body, when=when, client_id=ev.id)
    except HTTPException as e:
        raise Refused(str(e.detail)) from None
    study.add_study_time(d, row["node_id"], body.latency_ms / 1000 + 8)
    _find_late(d, last_event, late)
    return {
        "item_id": row["id"], "attempt_id": r["attempt_id"], "correct": r.get("correct"), "score": r.get("score"), "points": r.get("points"),
        "feedback_md": r.get("feedback_md"), "pending": bool(r.get("pending")),
    }  # fmt: skip


def _shown_version(row, version: str | None) -> dict:
    """The version of the card the device showed, by its fingerprint; the card as it is now when
    that version is gone (edited since): the answer still counts, as Study Reader's sync did."""
    for candidate in (variants.shown(row), json.loads(row["data"]), json.loads(row["variant"]) if variants.is_varied(row) else None):
        if candidate is not None and (not version or variants.version(candidate) == version):
            return candidate
    return variants.shown(row)


async def _card(d, ev: OfflineEvent, when: datetime, rated_later: set[str], background: BackgroundTasks) -> dict:
    if ev.card_id is None:
        raise Refused("no card")
    row = store.card(d, ev.card_id)
    if row is None:
        raise Refused("This card no longer exists.")
    data = _shown_version(row, ev.version)
    kind = data.get("type")
    confidence = ev.confidence if ev.confidence in (1, 2, 3) else None
    grade, pending, verdict = None, False, None
    if ev.response is None:  # revealed: a provisional Missed, which the learner's rating replaces
        rating = 1
    elif kind in model.AUTO_GRADED:
        verdict = ev.verdict
        if verdict is None:
            try:
                verdict = grading.grade_local(data, ev.response)
            except grading.AnswerError as e:
                raise Refused(str(e)) from None
        rating = ev.rating if ev.rating in (1, 2, 3, 4) else grading.rating_for(verdict, confidence)
    elif kind == "short_answer":
        text = grading.response_text(ev.response)
        rating, pending = 1, True
        if ev.id not in rated_later and text:
            # Not rated on the device: the grader marks it now, as it would have online.
            try:
                grade = await grading.grade_short(get_llm(), data, text)
                verdict, pending = grade["verdict"], False
                rating = grading.rating_for(verdict, confidence)
            except Exception as e:  # noqa: BLE001 - it stays Missed until the learner rates it
                log.warning("card %s: grading an offline answer failed (%s)", ev.card_id, e)
    else:
        rating = ev.rating if ev.rating in (1, 2, 3, 4) else 1
    rid = schedule.review(
        d, ev.card_id, rating, when.timestamp(), response=ev.response, verdict=verdict, confidence=confidence, grade=grade, source="offline",
        duration=max(0, ev.duration_ms), source_ref=f"offline:{ev.id}",
    )  # fmt: skip
    # A new version of the card is asked for in the background, as after a live answer.
    after = store.card(d, ev.card_id)
    if after is not None and variants.enabled() and variants.wants_variant(after):
        background.add_task(variants.make, d, ev.card_id)
    return {
        "card_id": ev.card_id, "review_id": rid, "rating": rating, "verdict": verdict, "pending": pending,
        "grade": {k: grade[k] for k in ("score", "points", "wrong_claims", "feedback_md")} if grade else None,
    }  # fmt: skip


def _rate(d, ev: OfflineEvent, target: dict) -> dict:
    rid = target.get("review_id")
    if not rid or target.get("kind") != "card":
        raise Refused("Only a card's rating can be changed.")
    r = d.one("SELECT * FROM card_reviews WHERE id = ?", [rid])
    if r is None:
        raise Refused("That answer is gone.")
    if ev.rating is None and ev.verdict is None:
        raise Refused("Give a rating or a verdict.")
    if ev.rating is not None and ev.rating not in (1, 2, 3, 4):
        raise Refused("A rating is 1, 2, 3 or 4.")
    rating = ev.rating if ev.rating is not None else grading.rating_for(ev.verdict, r["confidence"])
    schedule.rerate(d, rid, rating, ev.verdict, set_verdict=ev.verdict is not None)
    return {"card_id": r["card_id"], "review_id": rid, "rating": rating, "verdict": ev.verdict if ev.verdict is not None else r["verdict"]}


def _score(d, ev: OfflineEvent, target: dict) -> dict:
    from . import study

    aid = target.get("attempt_id")
    if not aid or target.get("kind") != "item":
        raise Refused("Only a written answer can be scored.")
    if ev.score is None:
        raise Refused("Give your own score.")
    att = d.one("SELECT pending, score FROM attempts WHERE id = ?", [aid])
    if att is None:
        raise Refused("That answer is gone.")
    own = min(1.0, max(0.0, ev.score))
    if not att["pending"]:  # the grader marked it during the sync: its grade stands
        return {"attempt_id": aid, "self_score": own, "score": att["score"], "self_graded": False}
    study.spot_check(aid, study.SpotCheckBody(agree=False, score=own))
    return {"attempt_id": aid, "self_score": own, "score": own, "self_graded": True}


@router.post("/practice/offline-sync")
async def offline_sync(body: SyncBody, background: BackgroundTasks, request: Request) -> dict:
    """Replay what was answered on the device without a connection, in the order given, each
    event at its own time and once only (see the module's docstring). {"events": [one result per
    event, in order: {id, kind, ok, duplicate, error?, ...}], "rewards": [reward events earned]}."""
    if len(body.events) > MAX_EVENTS:
        raise HTTPException(413, f"At most {MAX_EVENTS} answers in one sync.")
    d = db()
    rewards.load(d)  # so the synced answers are counted as earned, not taken in quietly
    first_reward = rewards.last_event_id(d)
    from . import offline_read

    rated_later = {e.of for e in body.events if e.kind == "rate" and e.of}
    late: dict[int, set[int]] = {}
    results = []
    read_books: set[int] = set()  # books read on the device: what the next sections need is looked at once, after
    for ev in body.events:
        before = _applied(d, ev.id)
        if before is not None:
            results.append({**before, "duplicate": True})
            continue
        res: dict = {"id": ev.id, "kind": ev.kind}
        try:
            when = _when(ev.ts)
            if ev.kind == "item":
                res.update(await _item(d, ev, when, late))
            elif ev.kind == "card":
                res.update(await _card(d, ev, when, rated_later, background))
            elif ev.kind == "read":
                last_event = d.val("SELECT MAX(id) FROM learner_events", default=0)
                res.update(offline_read.apply_read(d, ev, when, lambda book_id: _offline_session(d, book_id, when)))
                _find_late(d, last_event, late)
            elif ev.kind == "open":
                res.update(offline_read.apply_open(d, ev, when))
            elif ev.kind == "done":
                res.update(offline_read.apply_done(d, ev, when))
            elif ev.kind.startswith("note_"):
                res.update(offline_read.apply_note(d, ev, when, _applied(d, ev.of) if ev.of else None))
            else:
                target = _applied(d, ev.of or "")
                if target is None or not target.get("ok"):
                    raise Refused("The answer it changes was not synced.")
                res.update(_rate(d, ev, target) if ev.kind == "rate" else _score(d, ev, target))
            res["ok"] = True
        except (Refused, ValueError, LookupError) as e:
            res.update(ok=False, error=str(e))
        d.run(
            "INSERT OR REPLACE INTO offline_events (id, kind, ts, attempt_id, review_id, result, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [ev.id, ev.kind, ev.ts, res.get("attempt_id"), res.get("review_id"), jdump(res), now_iso()],
        )
        results.append({**res, "duplicate": False})
        if res["ok"] and res.get("book_id") is not None and ev.kind in ("read", "open", "done"):
            read_books.add(res["book_id"])
        if ev.kind in ("item", "card", "read") and res["ok"]:
            # Counted now, as a live answer is (before a rating changed after it): the same XP as online.
            rewards.catch_up(d)
    for node_id, refresh in late.items():
        lm.rebuild_node(d, node_id, refresh=refresh)
    rewards.catch_up(d)
    for book_id in read_books:
        try:
            from .learn import maybe_prepare

            maybe_prepare(request, d, book_id)
        except Exception as e:  # noqa: BLE001 - never fail a sync over background work
            log.warning("could not start the prepare job: %s", e)
    return {"events": results, "rewards": rewards.events_since(d, first_reward)}
