"""The grading spot-check record, push notifications, the access token, and offline practice
for the installed phone app (a batch of Practice's questions, and the sync of the answers)."""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from .. import push
from ..config import get_settings
from ..learner import queue
from ..util import jload, now_iso, parse_iso
from .common import db, graph_reveal, need, node_citations, option_order

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.stage4")

# ================================================================ grading spot-checks


@router.get("/grading")
def grading_stats() -> dict:
    """How often the learner agreed with the model's grades on free-text answers."""
    d = db()
    n_graded = d.val("SELECT COUNT(*) FROM attempts WHERE score IS NOT NULL AND grade IS NOT NULL AND pending = 0", default=0)
    rows = d.all("SELECT g.agree, g.score AS own, a.grade FROM grade_checks g JOIN attempts a ON a.id = g.attempt_id")
    n = len(rows)
    agree = sum(r["agree"] for r in rows)
    diffs = []
    for r in rows:
        model = (jload(r["grade"], {}) or {}).get("score")
        if model is not None and r["own"] is not None:
            diffs.append(abs(model - r["own"]))
    return {
        "n_graded": n_graded, "n_checked": n, "n_agree": agree, "agreement": agree / n if n else None,
        "mean_abs_difference": sum(diffs) / len(diffs) if diffs else None,
        "n_self_graded": d.val("SELECT COUNT(*) FROM grade_checks g JOIN attempts a ON a.id = g.attempt_id WHERE a.grade IS NULL", default=0),
    }


# ================================================================ push


@router.get("/push/key")
def push_key() -> dict:
    d = db()
    return {"public_key": push.public_key(d), "n_devices": d.val("SELECT COUNT(*) FROM push_subscriptions", default=0)}


class SubBody(BaseModel):
    subscription: dict


@router.post("/push/subscribe")
def push_subscribe(body: SubBody) -> dict:
    d = db()
    try:
        push.subscribe(d, body.subscription)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    return {"ok": True, "n_devices": d.val("SELECT COUNT(*) FROM push_subscriptions", default=0)}


class UnsubBody(BaseModel):
    endpoint: str


@router.post("/push/unsubscribe")
def push_unsubscribe(body: UnsubBody) -> dict:
    d = db()
    push.unsubscribe(d, body.endpoint)
    return {"ok": True, "n_devices": d.val("SELECT COUNT(*) FROM push_subscriptions", default=0)}


@router.post("/push/test")
async def push_test() -> dict:
    d = db()
    sent = await asyncio.to_thread(push.send, d, {"kind": "test", "n": 0, "book_id": None})
    return {"sent": sent, "n_devices": d.val("SELECT COUNT(*) FROM push_subscriptions", default=0)}


@router.get("/push/due")
def push_due() -> dict:
    """For a client that polls instead of receiving Web Push (the Android app)."""
    return push.due(db())


async def push_loop() -> None:
    """Once a minute, send whatever pings are due. Started by the app's lifespan."""
    from ..db import get_db

    while True:
        try:
            await asyncio.to_thread(push.tick, get_db())
        except Exception as e:  # noqa: BLE001
            log.warning("push tick failed: %s", e)
        await asyncio.sleep(60)


# ================================================================ access token

COOKIE = "margin_token"


def token_ok(request: Request) -> bool:
    token = get_settings().server_token
    if not token:
        return True
    given = request.cookies.get(COOKIE) or ""
    auth = request.headers.get("authorization") or ""
    if auth.lower().startswith("bearer "):
        given = auth[7:].strip()
    return hmac.compare_digest(given.encode(), token.encode())


class AuthBody(BaseModel):
    token: str


@router.post("/auth")
def auth(body: AuthBody, response: Response, request: Request) -> dict:
    """Exchange the access token for a cookie (so pages, images and the service worker work)."""
    token = get_settings().server_token
    if token and not hmac.compare_digest(body.token.encode(), token.encode()):
        raise HTTPException(401, "That is not the access token.")
    if token:
        response.set_cookie(COOKIE, token, max_age=365 * 86400, httponly=True, samesite="lax", secure=request.url.scheme == "https")
    return {"ok": True, "required": bool(token)}


@router.get("/auth")
def auth_state(request: Request) -> dict:
    return {"required": bool(get_settings().server_token), "ok": token_ok(request)}


# ================================================================ offline practice: bundle + sync


def _seal(obj: dict) -> str:
    """Answers travel with an offline batch so the phone can grade without the server. They are
    encoded, not encrypted: this keeps them out of casual sight, nothing more."""
    return base64.b64encode(json.dumps(obj, ensure_ascii=False).encode()).decode()


def _item_answer(d, row) -> dict:
    p = jload(row["payload"], {})
    out: dict = {"kind": row["kind"], "solution_md": p.get("solution_md") or p.get("model_answer_md") or "", "citations": node_citations(d, row["node_id"])}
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


@router.get("/books/{book_id}/offline-bundle")
def offline_bundle(book_id: int, n: int = 20) -> dict:
    """A batch of up to `n` questions from Practice's queue for the book (learner/queue.py), in
    the order Practice would serve them if every answer were right, each with its answer encoded
    for local grading. Free-text answers are checked by the learner against the model answer and
    graded properly on sync."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    batch = []
    for e in queue.batch(d, queue.Scope(book_id), max(1, min(40, n))):
        row = d.one("SELECT * FROM items WHERE id = ?", [e["item"]["item_id"]])
        batch.append({**e, "sealed": _seal(_item_answer(d, row))})
    return {"book_id": book_id, "generated_at": now_iso(), "calibration_levels": get_settings().calibration_levels, "batch": batch}


class OfflineAnswer(BaseModel):
    type: str = "answer"
    ts: str
    item_id: int
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int = 2
    latency_ms: int = 0
    context: str | None = None
    unknown: bool = False  # "I have no idea"


class OfflineRun(BaseModel):
    started_at: str
    ended_at: str | None = None
    events: list[OfflineAnswer]


class SyncBody(BaseModel):
    sessions: list[OfflineRun]


@router.post("/books/{book_id}/offline-sync")
async def offline_sync(book_id: int, body: SyncBody) -> dict:
    """Replay answers given on the phone while it was offline, with their original timestamps,
    through the same code that handles live answers. Free-text answers get their real grade now.
    A run already synced (same start time) is skipped."""
    from . import study

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    results = []
    for s in body.sessions:
        if d.one("SELECT 1 FROM sessions WHERE book_id = ? AND kind = 'offline' AND started_at = ?", [book_id, s.started_at]):
            results.append({"started_at": s.started_at, "duplicate": True, "session_id": None, "events": []})
            continue
        try:
            parse_iso(s.started_at)
        except ValueError:
            raise HTTPException(422, f"bad timestamp {s.started_at!r}") from None
        sid = d.insert("sessions", kind="offline", book_id=book_id, started_at=s.started_at)
        ev_out = []
        for ev in s.events:
            try:
                if ev.type != "answer":
                    raise HTTPException(422, "unknown event")
                when = parse_iso(ev.ts)
                row = study._item(ev.item_id, study.ANSWERABLE)
                r = await study.commit_answer(
                    d, row,
                    study.AnswerBody(session_id=sid, text=ev.text, choice_index=ev.choice_index, graph=ev.graph, confidence=ev.confidence, latency_ms=ev.latency_ms, context=ev.context, unknown=ev.unknown),
                    when=when,
                )
                res = {"type": ev.type, "item_id": ev.item_id, "ok": True, **{k: r.get(k) for k in ("attempt_id", "correct", "score", "points", "feedback_md", "pending")}}
            except (HTTPException, ValueError) as e:
                res = {"type": ev.type, "item_id": ev.item_id, "ok": False, "error": str(getattr(e, "detail", e))}
            ev_out.append(res)
        d.update("sessions", sid, ended_at=s.ended_at or (s.events[-1].ts if s.events else s.started_at))
        results.append({"started_at": s.started_at, "duplicate": False, "session_id": sid, "events": ev_out})
    return {"sessions": results}
