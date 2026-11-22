"""Stage 0 study flow: Predict -> Collide -> Explain -> instruction -> practise.

The hard rules live here, server-side: no exact value, explanation or solution is returned
until the learner has committed an attempt on that item in the session.
"""

from __future__ import annotations

import logging
from datetime import timedelta

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..grading import prediction_tolerance, prediction_verdict
from ..llm import LLMError, get_llm
from ..pipeline import prompts
from ..pipeline.verify import _snap, default_params, render_text
from ..sandbox.pyrunner import run_exact
from ..util import jdump, jload, now, now_iso, parse_iso
from .common import (
    chapter_summary,
    citation_views,
    db,
    grade,
    item_view,
    need,
    node_citations,
    parse_answer,
    scenario_view,
    sealed_test_view,
)

router = APIRouter(prefix="/api")
log = logging.getLogger("crucible.study")

_exact_cache: dict[tuple, float] = {}


def _item(item_id: int, roles: tuple[str, ...]):
    d = db()
    row = need(d.one("SELECT * FROM items WHERE id = ?", [item_id]), "item")
    if row["role"] not in roles or row["sealed"]:
        raise HTTPException(404, "item not found")  # sealed items do not exist as far as study is concerned
    return row


def _is_epub(d, book_id: int) -> bool:
    return d.val("SELECT format FROM books WHERE id = ?", [book_id]) == "epub"


# ---------------------------------------------------------------- chapter + session


@router.get("/chapters/{chapter_id}")
def chapter_detail(chapter_id: int) -> dict:
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    out = chapter_summary(d, c)
    book = d.one("SELECT title FROM books WHERE id = ?", [c["book_id"]])
    concepts = []
    for n in d.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [chapter_id]):
        ready = d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified'", [n["id"]], 0) > 0
        nv = d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n["id"]], 0)
        concepts.append(
            {
                "node_id": n["id"],
                "name": n["name"],
                "description": n["description"],
                "kind": n["kind"],
                "order": n["ord"],
                "ready": ready,
                "n_variants": nv,
                "studied_at": n["studied_at"],
                "study_seconds": round(n["study_seconds"] or 0, 1),
            }
        )
    tests = d.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [chapter_id])
    out.update({"book_id": c["book_id"], "book_title": book["title"], "concepts": concepts, "sealed_tests": [sealed_test_view(d, t) for t in tests]})
    return out


class SessionBody(BaseModel):
    kind: str = "study"
    chapter_id: int
    node_ids: list[int] | None = None


@router.post("/sessions")
def start_session(body: SessionBody) -> dict:
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [body.chapter_id]), "chapter")
    ready = [
        n
        for n in d.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [body.chapter_id])
        if d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified'", [n["id"]], 0) > 0
    ]
    if body.node_ids:
        wanted = set(body.node_ids)
        queue = [n["id"] for n in ready if n["id"] in wanted]
    else:
        queue = [n["id"] for n in ready if n["studied_at"] is None]
    sid = d.insert("sessions", kind="study", book_id=c["book_id"], chapter_id=c["id"], started_at=now_iso())
    return {"session_id": sid, "queue": queue}


class EndBody(BaseModel):
    active_seconds: float
    want_to_return: int | None = None
    note: str | None = None


@router.post("/sessions/{session_id}/end")
def end_session(session_id: int, body: EndBody) -> dict:
    d = db()
    need(d.one("SELECT id FROM sessions WHERE id = ?", [session_id]), "session")
    wtr = body.want_to_return if body.want_to_return in (1, 2, 3, 4, 5) else None
    d.update("sessions", session_id, ended_at=now_iso(), active_seconds=max(0.0, body.active_seconds), want_to_return=wtr, note=body.note)
    return {"ok": True}


# ---------------------------------------------------------------- predict / collide


@router.get("/concepts/{node_id}/scenario")
def scenario(node_id: int) -> dict:
    d = db()
    row = d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [node_id])
    return scenario_view(need(row, "scenario"))


def _clean_params(payload: dict, given: dict | None) -> dict:
    out = default_params(payload.get("params") or [])
    for p in payload.get("params") or []:
        if given and p["name"] in given:
            try:
                out[p["name"]] = _snap(p, float(given[p["name"]]))
            except (TypeError, ValueError):
                raise HTTPException(422, f"parameter {p['name']} must be a number") from None
    return out


async def _exact_for(row, payload: dict, params: dict) -> float:
    if params == default_params(payload.get("params") or []):
        return row["exact"]
    key = (row["id"], tuple(sorted(params.items())))
    if key not in _exact_cache:
        res = (await run_exact(payload["exact_py"], [params]))[0]
        if not res.ok:
            raise HTTPException(500, f"could not compute the exact value for these parameters: {res.error}")
        _exact_cache[key] = res.value
    return _exact_cache[key]


class PredictBody(BaseModel):
    session_id: int
    text: str
    confidence: int
    params: dict[str, float] | None = None
    latency_ms: int = 0


@router.post("/items/{item_id}/predict")
async def predict(item_id: int, body: PredictBody) -> dict:
    d = db()
    row = _item(item_id, ("prediction",))
    need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    p = jload(row["payload"], {})
    ans = p.get("answer") or {}
    value = parse_answer(body.text, ans)
    params = _clean_params(p, body.params)
    exact = await _exact_for(row, p, params)
    verdict = prediction_verdict(value, exact, ans)
    conf = body.confidence if body.confidence in (1, 2, 3) else 2
    aid = d.insert(
        "attempts",
        session_id=body.session_id, item_id=item_id, phase="predict", response=body.text, value=value, params=jdump(params),
        exact=exact, correct=int(verdict == "hit"), verdict=verdict, confidence=conf, latency_ms=body.latency_ms, ts=now_iso(),
    )
    return {"attempt_id": aid, "value": value, "exact": exact, "verdict": verdict, "abs_error": abs(value - exact), "confident_miss": verdict == "miss" and conf == 3}


def _predicted(d, item_id: int, session_id: int):
    return d.one("SELECT * FROM attempts WHERE item_id = ? AND session_id = ? AND phase = 'predict' ORDER BY id LIMIT 1", [item_id, session_id])


class ExactBody(BaseModel):
    session_id: int
    params: dict[str, float]


@router.post("/items/{item_id}/exact")
async def exact_value(item_id: int, body: ExactBody) -> dict:
    d = db()
    row = _item(item_id, ("prediction",))
    if _predicted(d, item_id, body.session_id) is None:
        raise HTTPException(403, "Commit a prediction first.")
    p = jload(row["payload"], {})
    return {"exact": await _exact_for(row, p, _clean_params(p, body.params))}


class ExplainBody(BaseModel):
    text: str
    seconds: float = 0


@router.post("/attempts/{attempt_id}/explain")
def explain(attempt_id: int, body: ExplainBody) -> dict:
    d = db()
    need(d.one("SELECT id FROM attempts WHERE id = ?", [attempt_id]), "attempt")
    d.update("attempts", attempt_id, explain_text=body.text[:8000], explain_seconds=max(0.0, body.seconds))
    return {"ok": True}


# ---------------------------------------------------------------- instruction


@router.get("/items/{item_id}/instruction")
def instruction(item_id: int, session_id: int) -> dict:
    d = db()
    row = _item(item_id, ("prediction",))
    att = _predicted(d, item_id, session_id)
    if att is None:
        raise HTTPException(403, "Instruction unlocks after you commit a prediction.")
    p = jload(row["payload"], {})
    misconception = None
    naive = p.get("naive")
    if naive and att["verdict"] != "hit" and jload(att["params"], {}) == default_params(p.get("params") or []):
        tol = prediction_tolerance(p.get("answer") or {})
        if abs(att["value"] - naive["value"]) <= max(tol["abs"], tol["rel"] * abs(naive["value"]), 1e-9):
            misconception = naive.get("why_md")
    return {
        "explanation_md": p.get("explanation_md") or "",
        "worked_example_md": p.get("worked_example_md"),
        "misconception_md": misconception,
        "citations": citation_views(d, p.get("citations") or [], _is_epub(d, row["book_id"])),
    }


class BridgeBody(BaseModel):
    attempt_id: int


@router.post("/items/{item_id}/bridge")
async def bridge(item_id: int, body: BridgeBody) -> dict:
    """A few sentences tying the prepared explanation to what THIS learner predicted and wrote."""
    d = db()
    row = _item(item_id, ("prediction",))
    att = need(d.one("SELECT * FROM attempts WHERE id = ? AND item_id = ? AND phase = 'predict'", [body.attempt_id, item_id]), "attempt")
    p = jload(row["payload"], {})
    params = jload(att["params"], {})
    conf = {1: "low", 2: "medium", 3: "high"}.get(att["confidence"], "medium")
    prompt = (
        f"## The scenario\n{render_text(p.get('setup_md', ''), params)}\n\n{render_text(p.get('question_md', ''), params)}\n\n"
        f"## What happened\nThe learner predicted {att['value']:.6g} with {conf} confidence. "
        f"The true value is {att['exact']:.6g} (verdict: {att['verdict']}).\n\n"
        f"## The learner's own account of the result\n{(att['explain_text'] or '').strip() or '(they wrote nothing)'}\n\n"
        + (f"## The tempting wrong line of reasoning for this scenario\n{p['naive']['why_md']}\n\n" if p.get("naive") else "")
        + f"## The prepared explanation they will read next\n{p.get('explanation_md', '')}\n\n"
        "Write the bridge."
    )
    try:
        text = await get_llm().text("tutor", prompts.BRIDGE_SYSTEM, prompt)
    except (LLMError, Exception) as e:  # the session must go on without it
        log.warning("bridge unavailable: %s", e)
        raise HTTPException(503, "The tutor is unavailable right now.") from None
    return {"bridge_md": text.strip()}


# ---------------------------------------------------------------- practice


@router.get("/concepts/{node_id}/variants")
def variants(node_id: int) -> list[dict]:
    d = db()
    rows = d.all("SELECT * FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified' AND sealed = 0 ORDER BY id", [node_id])
    return [item_view(r) for r in rows]


class AnswerBody(BaseModel):
    session_id: int
    text: str | None = None
    choice_index: int | None = None
    confidence: int = 2
    latency_ms: int = 0


@router.post("/items/{item_id}/answer")
def answer(item_id: int, body: AnswerBody) -> dict:
    d = db()
    row = _item(item_id, ("variant",))
    need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    if row["kind"] == "choice" and body.choice_index is None:
        raise HTTPException(422, "Choose an option.")
    g = grade(row, body.text, body.choice_index)
    p = jload(row["payload"], {})
    aid = d.insert(
        "attempts",
        session_id=body.session_id, item_id=item_id, phase="answer", response=body.text, value=g["value"], choice_index=g["choice_index"],
        exact=row["exact"], correct=int(g["correct"]), confidence=body.confidence if body.confidence in (1, 2, 3) else 2,
        latency_ms=body.latency_ms, ts=now_iso(),
    )
    return {
        "attempt_id": aid,
        "correct": g["correct"],
        "value": g["value"],
        "exact": row["exact"] if row["kind"] == "numeric" else None,
        "correct_index": g["display_correct_index"],
        "solution_md": p.get("solution_md") or "",
        "citations": node_citations(d, row["node_id"]),
    }


class CompleteBody(BaseModel):
    session_id: int
    seconds: float


@router.post("/concepts/{node_id}/complete")
def complete(node_id: int, body: CompleteBody) -> dict:
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ?", [node_id]), "concept")
    secs = max(0.0, min(body.seconds, 4 * 3600))
    d.run("UPDATE nodes SET studied_at = ?, study_seconds = study_seconds + ? WHERE id = ?", [now_iso(), secs, node_id])
    d.run("UPDATE chapters SET study_seconds = study_seconds + ? WHERE id = ?", [secs, n["chapter_id"]])
    return {"ok": True}


class ReportBody(BaseModel):
    reason: str
    note: str | None = None


@router.post("/items/{item_id}/report")
def report(item_id: int, body: ReportBody) -> dict:
    """"Report error": retire the item now, and put its siblings at the front of the audit queue."""
    d = db()
    row = need(d.one("SELECT * FROM items WHERE id = ?", [item_id]), "item")
    d.insert("item_reports", item_id=item_id, reason=body.reason[:200], note=body.note, ts=now_iso())
    d.update("items", item_id, status="retired")
    if row["node_id"] is not None:
        d.run("UPDATE items SET audit_sample = 1 WHERE node_id = ? AND sealed = 0 AND status = 'verified'", [row["node_id"]])
    return {"ok": True}


# ---------------------------------------------------------------- baseline timer + completion


class TimerBody(BaseModel):
    action: str


@router.post("/chapters/{chapter_id}/timer")
def timer(chapter_id: int, body: TimerBody) -> dict:
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    if body.action == "start":
        if c["timer_started_at"] is None:
            d.update("chapters", chapter_id, timer_started_at=now_iso())
    elif body.action == "stop":
        if c["timer_started_at"] is not None:
            elapsed = max(0.0, (now() - parse_iso(c["timer_started_at"])).total_seconds())
            d.run("UPDATE chapters SET study_seconds = study_seconds + ?, timer_started_at = NULL WHERE id = ?", [elapsed, chapter_id])
    else:
        raise HTTPException(400, "action must be start or stop")
    c = d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
    return {"total_seconds": round(c["study_seconds"] or 0, 1), "running_since": c["timer_started_at"]}


@router.post("/chapters/{chapter_id}/study-complete")
def study_complete(chapter_id: int) -> dict:
    """Stamp the end of study and start the clock on the sealed tests."""
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    if c["timer_started_at"] is not None:
        timer(chapter_id, TimerBody(action="stop"))
    if c["study_completed_at"] is None:
        done = now()
        d.update("chapters", chapter_id, study_completed_at=done.isoformat(timespec="seconds"))
        for t in d.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id]):
            d.update("sealed_tests", t["id"], available_at=(done + timedelta(days=t["delay_days"] or 0)).isoformat(timespec="seconds"))
    return chapter_summary(d, d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]))
