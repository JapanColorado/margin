"""The grading spot-check record, push notifications (the daily reminder) and the access token.
Offline practice is api/offline.py."""

from __future__ import annotations

import asyncio
import hmac
import logging

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from .. import access, push
from ..config import get_settings
from ..util import jload
from .common import db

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
    if not token or access.internal(request.headers):  # Claude's MCP container (access.py)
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
