"""Answering practice questions, the chapter page, reporting an item, and the baseline timer.

The hard rule lives here, server-side: no exact value, explanation or solution is returned
until the learner has committed an attempt on that item.
"""

from __future__ import annotations

import logging
from datetime import timedelta, timezone

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import grader
from ..learner import model as lm
from ..llm import get_llm
from ..util import jdump, jload, now, now_iso, parse_iso
from .common import (
    chapter_summary,
    db,
    flag_unknown,
    grade,
    graph_reveal,
    item_view,
    need,
    node_citations,
    sealed_test_view,
)

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.study")


def _item(item_id: int, roles: tuple[str, ...]):
    d = db()
    row = need(d.one("SELECT * FROM items WHERE id = ?", [item_id]), "item")
    if row["role"] not in roles or row["sealed"]:
        raise HTTPException(404, "item not found")  # sealed items do not exist as far as study is concerned
    return row


# ---------------------------------------------------------------- chapter


@router.get("/chapters/{chapter_id}")
def chapter_detail(chapter_id: int) -> dict:
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    out = chapter_summary(d, c)
    book = d.one("SELECT title FROM books WHERE id = ?", [c["book_id"]])
    concepts = []
    for n in d.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [chapter_id]):
        nv = d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified' AND sealed = 0", [n["id"]], 0)
        concepts.append(
            {
                "node_id": n["id"],
                "name": n["name"],
                "description": n["description"],
                "kind": n["kind"],
                "order": n["ord"],
                "ready": nv > 0,
                "n_variants": nv,
                "studied_at": n["studied_at"],
                "study_seconds": round(n["study_seconds"] or 0, 1),
            }
        )
    tests = d.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [chapter_id])
    out.update({"book_id": c["book_id"], "book_title": book["title"], "concepts": concepts, "sealed_tests": [sealed_test_view(d, t) for t in tests]})
    return out


# ---------------------------------------------------------------- practice


ANSWERABLE = ("variant", "recall")
CONTEXTS = ("practice", "review", "prove")


class AnswerBody(BaseModel):
    session_id: int | None = None  # omitted in Practice: the day's ambient session
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None  # a graph item's answer (GraphAnswer): marks | curve + direction | x, y
    confidence: int = 2
    latency_ms: int = 0
    context: str | None = None  # practice (default) | review | prove: what Practice served it as
    unknown: bool = False  # "I have no idea": an answer, counted wrong; no grading call, no note on a mistake


def ambient_session(d, book_id: int) -> int:
    """The session that answers given outside a sitting (Practice, an apprentice episode, a
    mission) are logged under: one per book per local day."""
    from .learn import local_day

    day = local_day()
    row = d.one("SELECT id FROM sessions WHERE kind = 'ambient' AND book_id = ? AND note = ?", [book_id, day])
    return row["id"] if row else d.insert("sessions", kind="ambient", book_id=book_id, started_at=now_iso(), note=day)


def add_study_time(d, node_id: int | None, seconds: float) -> None:
    """Time on a node counts toward its chapter's study time (the experiment's denominator)."""
    if node_id is None or seconds <= 0:
        return
    secs = min(seconds, 4 * 3600)
    d.run("UPDATE nodes SET study_seconds = study_seconds + ? WHERE id = ?", [secs, node_id])
    d.run("UPDATE chapters SET study_seconds = study_seconds + ? WHERE id = (SELECT chapter_id FROM nodes WHERE id = ?)", [secs, node_id])


def _at(ts: str):
    """A stored time, aware (Margin writes UTC)."""
    t = parse_iso(ts)
    return t if t.tzinfo is not None else t.replace(tzinfo=timezone.utc)


def _source_for(role: str, context: str) -> str:
    if role == "recall":
        return "recall"
    return "review" if context in ("review", "prove") else "practice"


async def commit_answer(d, row, body: AnswerBody, *, when=None, client_id: str | None = None) -> dict:
    """Grade and record one answer to an unsealed item. Shared by the live endpoint and the
    offline sync, which replays answers given on the phone at their own times (`when`; a surface
    is a repeat only if it was answered before then) under the device's id for them (`client_id`)."""
    ts = when.isoformat(timespec="seconds") if when else now_iso()
    context = body.context if body.context in CONTEXTS else "practice"
    session_id = body.session_id if body.session_id is not None else ambient_session(d, row["book_id"])
    p = jload(row["payload"], {})
    conf: int | None = body.confidence if body.confidence in (1, 2, 3) else 2
    earlier = [r["ts"] for r in d.all("SELECT ts FROM attempts WHERE item_id = ? AND phase = 'answer'", [row["id"]])]
    repeat = bool(earlier) if when is None else any(_at(t) < when for t in earlier)
    out: dict = {"citations": node_citations(d, row["node_id"]), "unknown": bool(body.unknown)}

    if body.unknown:
        conf = 1 if conf is not None else None
    if row["kind"] == "free":
        text = (body.text or "").strip()
        graded, pending = None, 0
        try:
            if body.unknown:
                graded = {"score": 0.0, "passed": False, "points": [{"point_md": x, "met": False, "note": ""} for x in p.get("points") or []], "wrong_claims": [], "feedback_md": ""}
                raise LookupError
            graded = await grader.grade_free(
                get_llm(), question_md=(p.get("setup_md") or "") + "\n\n" + (p.get("question_md") or ""), points=p.get("points") or [],
                answer=text, role="grader",
            )
        except LookupError:
            pass
        except Exception as e:  # practice goes on: the learner checks their own answer against the model answer
            log.warning("grader unavailable: %s", e)
            pending = 1
        score = graded["score"] if graded else None
        correct = None if graded is None else int(graded["passed"])
        aid = d.insert(
            "attempts",
            session_id=session_id, item_id=row["id"], phase="answer", response=text, correct=correct, score=score, grade=jdump(graded) if graded else None,
            confidence=conf, latency_ms=body.latency_ms, context=context, pending=pending, ts=ts, client_id=client_id,
        )
        out.update(
            {
                "attempt_id": aid, "correct": bool(correct) if correct is not None else None, "value": None, "exact": None, "correct_index": None,
                "solution_md": p.get("model_answer_md") or "", "score": score, "pending": bool(pending),
                "points": graded["points"] if graded else [{"point_md": x, "met": None, "note": ""} for x in p.get("points") or []],
                "wrong_claims": graded["wrong_claims"] if graded else [], "feedback_md": graded["feedback_md"] if graded else "",
            }
        )
        learner_correct = score
    else:
        if row["kind"] == "choice" and body.choice_index is None and not body.unknown:
            raise HTTPException(422, "Choose an option.")
        is_graph = row["kind"] == "graph"
        if body.unknown:
            from .common import grade_lenient

            g = grade_lenient(row, None, None, None)
        else:
            g = grade(row, body.text, body.choice_index, body.graph)
        aid = d.insert(
            "attempts",
            session_id=session_id, item_id=row["id"], phase="answer", response=jdump(body.graph) if is_graph and not body.unknown else body.text, value=g["value"], choice_index=g["choice_index"],
            exact=row["exact"], correct=int(g["correct"]), confidence=conf, latency_ms=body.latency_ms, context=context,
            grade=jdump({"unknown": True}) if body.unknown else None, ts=ts, client_id=client_id,
        )
        from .reader import note_for

        out["note_md"] = note_for(row, d.one("SELECT * FROM attempts WHERE id = ?", [aid]))
        out.update(
            {
                "attempt_id": aid, "correct": g["correct"], "value": g["value"], "exact": row["exact"] if row["kind"] == "numeric" else None,
                "correct_index": g["display_correct_index"], "solution_md": p.get("solution_md") or p.get("why_md") or "",
            }
        )
        if is_graph:
            out["graph"] = graph_reveal(p)
        learner_correct = bool(g["correct"])
    out["learner"] = lm.record(
        d, row["node_id"], source=_source_for(row["role"], context), correct=learner_correct, item=row, attempt_id=aid, session_id=session_id,
        confidence=conf, latency_ms=body.latency_ms, repeat=repeat, when=when,
    )
    if body.session_id is None:
        add_study_time(d, row["node_id"], body.latency_ms / 1000 + 8)
    return out


@router.get("/items/{item_id}")
def get_item(item_id: int) -> dict:
    """One unsealed, answerable item, without its answer."""
    return flag_unknown(db(), [item_view(_item(item_id, ANSWERABLE))])[0]


@router.post("/items/{item_id}/answer")
async def answer(item_id: int, body: AnswerBody) -> dict:
    d = db()
    row = _item(item_id, ANSWERABLE)
    if row["status"] != "verified":
        raise HTTPException(404, "item not found")
    if body.session_id is not None:
        need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    return await commit_answer(d, row, body)


class SpotCheckBody(BaseModel):
    agree: bool
    score: float | None = None  # the learner's own score (0..1) when they disagree, or when the grader was unavailable
    note: str | None = None


@router.post("/attempts/{attempt_id}/spot-check")
def spot_check(attempt_id: int, body: SpotCheckBody) -> dict:
    """The learner's check on a model-graded answer. A disagreement replaces the grade, and
    the learner model is recomputed from its log with the corrected outcome."""
    d = db()
    att = need(d.one("SELECT a.*, i.node_id, i.kind FROM attempts a JOIN items i ON i.id = a.item_id WHERE a.id = ?", [attempt_id]), "attempt")
    # Model-graded answers: free-text items and mission boundary answers (which hang off a
    # numeric item, so the item's kind does not say).
    if att["kind"] != "free" and att["phase"] != "mission_boundary":
        raise HTTPException(400, "Only model-graded answers can be spot-checked.")
    score = att["score"]
    if not body.agree or att["pending"]:
        if body.score is None:
            raise HTTPException(422, "Give your own score when you disagree with the grade.")
        score = min(1.0, max(0.0, body.score))
    d.run(
        """INSERT INTO grade_checks (attempt_id, agree, score, note, ts) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(attempt_id) DO UPDATE SET agree = excluded.agree, score = excluded.score, note = excluded.note, ts = excluded.ts""",
        [attempt_id, int(body.agree and not att["pending"]), score, body.note, now_iso()],
    )
    learner = None
    if score != att["score"] or att["pending"]:
        d.update("attempts", attempt_id, score=score, correct=int(score >= grader.PASS_SCORE), pending=0)
        ev = d.one("SELECT id FROM learner_events WHERE attempt_id = ?", [attempt_id])
        if ev:
            d.run("UPDATE learner_events SET correct = ?, error_type = ? WHERE id = ?", [score, None if score >= grader.PASS_SCORE else "wrong", ev["id"]])
            learner = {"node_id": att["node_id"], **lm.view(lm.rebuild_node(d, att["node_id"]))}
        elif att["phase"] == "answer" and att["node_id"] is not None:
            # An answer the grader never saw: the learner's own score is the evidence. (Mission
            # boundary answers are never evidence for the learner model, graded or not.)
            item = d.one("SELECT * FROM items WHERE id = ?", [att["item_id"]])
            lm.record(d, att["node_id"], source=_source_for(item["role"], att["context"] or "practice"), correct=score, item=item, attempt_id=attempt_id,
                      session_id=att["session_id"], confidence=att["confidence"], latency_ms=att["latency_ms"])
            learner = {"node_id": att["node_id"], **lm.view(lm.get_state(d, att["node_id"]))}
    return {"ok": True, "score": score, "learner": learner}


class ReportBody(BaseModel):
    reason: str
    note: str | None = None


@router.post("/items/{item_id}/report")
def report(item_id: int, body: ReportBody) -> dict:
    """"Report error": retire the item now."""
    d = db()
    need(d.one("SELECT id FROM items WHERE id = ?", [item_id]), "item")
    d.insert("item_reports", item_id=item_id, reason=body.reason[:200], note=body.note, ts=now_iso())
    d.update("items", item_id, status="retired")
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
