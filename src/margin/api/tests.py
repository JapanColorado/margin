"""Sealed tests (the unseen tests): one across every few chapters read (learner/unseen.py)."""

from __future__ import annotations

import random

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..learner import model as lm
from ..learner import unseen
from ..util import jdump, jload, now_iso
from .common import db, grade_lenient, item_view, need, sealed_test_view

router = APIRouter(prefix="/api")

AUDIT_TARGET = 50

# ---------------------------------------------------------------- sealed tests


@router.get("/sealed-tests")
def list_tests() -> list[dict]:
    """The tests the learner sees (unseen.SHOWN): every span, and older tests (one per chapter, a
    placement check) only once taken. Not taken first, then the most recently taken."""
    d = db()
    return [sealed_test_view(d, t) for t in d.all(f"SELECT * FROM sealed_tests WHERE {unseen.SHOWN} ORDER BY (taken_at IS NOT NULL), COALESCE(available_at, '9999'), taken_at DESC, id")]


class StartBody(BaseModel):
    force: bool = False


@router.post("/sealed-tests/{test_id}/start")
def start_test(test_id: int, body: StartBody | None = None) -> dict:
    d = db()
    t = need(d.one("SELECT * FROM sealed_tests WHERE id = ?", [test_id]), "sealed test")
    if not unseen.shown(t):
        raise HTTPException(404, "This unseen test is no longer offered.")
    view = sealed_test_view(d, t)
    if view["status"] == "taken":
        raise HTTPException(409, "This test has already been taken; sealed items are used once.")
    if view["status"] == "locked" and not (body and body.force):
        raise HTTPException(403, "This test is not available yet.")
    ids = jload(t["item_ids"], [])
    rows = {r["id"]: r for r in d.all(f"SELECT * FROM items WHERE id IN ({','.join('?' * len(ids))})", ids)} if ids else {}
    order = [i for i in ids if i in rows]
    random.Random(f"test-{test_id}").shuffle(order)
    sid = d.insert("sessions", kind="sealed_test", book_id=t["book_id"], chapter_id=t["chapter_id"], ref_id=test_id, started_at=now_iso())
    return {"session_id": sid, "items": [item_view(rows[i]) for i in order]}


class TestAnswer(BaseModel):
    item_id: int
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int = 2
    latency_ms: int = 0


class SubmitBody(BaseModel):
    session_id: int
    seconds: float = 0
    answers: list[TestAnswer]


@router.post("/sealed-tests/{test_id}/submit")
def submit_test(test_id: int, body: SubmitBody) -> dict:
    d = db()
    t = need(d.one("SELECT * FROM sealed_tests WHERE id = ?", [test_id]), "sealed test")
    if t["taken_at"]:
        raise HTTPException(409, "This test has already been submitted.")
    need(d.one("SELECT id FROM sessions WHERE id = ? AND kind = 'sealed_test' AND ref_id = ?", [body.session_id, test_id]), "test session")
    ids = jload(t["item_ids"], [])
    given = {a.item_id: a for a in body.answers}
    per_item = []
    n_correct = 0
    for item_id in ids:
        row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
        if row is None:
            continue
        a = given.get(item_id)
        # A blank or unreadable answer is simply wrong: one bad box must not void the test.
        g = grade_lenient(row, a.text if a else None, a.choice_index if a else None, a.graph if a else None)
        given_text = jdump(a.graph) if a and a.graph and row["kind"] == "graph" else (a.text if a else None)
        n_correct += int(g["correct"])
        per_item.append({"item_id": item_id, "correct": g["correct"]})
        conf = a.confidence if a and a.confidence in (1, 2, 3) else None
        aid = d.insert(
            "attempts",
            session_id=body.session_id, item_id=item_id, phase="sealed", response=given_text, value=g["value"],
            choice_index=g["choice_index"], exact=row["exact"], correct=int(g["correct"]),
            confidence=conf, latency_ms=a.latency_ms if a else None, ts=now_iso(),
        )
        # Measurement only: logged, and it can mark a node "transfer verified", but it never
        # moves mastery or the review schedule.
        lm.record(
            d, row["node_id"], source="sealed", correct=bool(g["correct"]), item=row, attempt_id=aid, session_id=body.session_id,
            confidence=conf, latency_ms=a.latency_ms if a else None, transfer=row["source"] == "far_transfer",
        )
    n = len(per_item)
    score = n_correct / n if n else 0.0
    d.update("sealed_tests", test_id, session_id=body.session_id, score=score, n_correct=n_correct, seconds=max(0.0, body.seconds), taken_at=now_iso())
    d.update("sessions", body.session_id, ended_at=now_iso(), active_seconds=max(0.0, body.seconds))
    return {"score": score, "n_correct": n_correct, "n_items": n, "per_item": per_item}
