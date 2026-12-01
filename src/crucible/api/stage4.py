"""Stage 4: capstones, the cumulative far-transfer exam, the grading spot-check record, push
notifications, the access token, and the offline bundle for the installed phone app."""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
from datetime import timedelta

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from .. import grader, push
from ..config import get_settings
from ..jobs import create_job
from ..learner import director, scheduler
from ..learner import model as lm
from ..llm import get_llm
from ..pipeline import verify
from ..sandbox.jsrunner import run_model
from ..sandbox.pyrunner import run_exact
from ..util import jdump, jload, now, now_iso, parse_iso
from .common import citation_views, db, graph_reveal, item_view, need, node_citations, option_order, scenario_view

router = APIRouter(prefix="/api")
log = logging.getLogger("crucible.stage4")

# ================================================================ capstones


def _capstone_view(d, c) -> dict:
    p = jload(c["payload"], {})
    subs = d.all("SELECT id, ts, score FROM capstone_submissions WHERE capstone_id = ? ORDER BY id", [c["id"]])
    return {
        "id": c["id"],
        "chapter_id": c["chapter_id"],
        "kind": c["kind"],
        "title": p.get("title"),
        "brief_md": p.get("brief_md") or "",
        "params": p.get("params") or [],
        "starter_js": p.get("starter_js") if c["kind"] == "sim" else None,
        "n_points": len(p.get("points") or []) or None,
        "submissions": [{"id": s["id"], "ts": s["ts"], "score": s["score"], "passed": s["score"] is not None and s["score"] >= grader.PASS_SCORE} for s in subs],
        "best_score": max((s["score"] for s in subs if s["score"] is not None), default=None),
    }


@router.get("/chapters/{chapter_id}/capstone")
def get_capstone(chapter_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    c = d.one("SELECT * FROM capstones WHERE chapter_id = ? AND status = 'verified' ORDER BY id DESC LIMIT 1", [chapter_id])
    job = d.one("SELECT id FROM jobs WHERE kind = 'capstone' AND status IN ('queued', 'running', 'paused') AND params LIKE ? ORDER BY id DESC LIMIT 1", [f"%[{chapter_id}]%"])
    return {"capstone": _capstone_view(d, c) if c is not None else None, "job_id": job["id"] if job else None}


@router.post("/chapters/{chapter_id}/capstone")
async def build_capstone(chapter_id: int, request: Request) -> dict:
    d = db()
    ch = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    if d.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [chapter_id], 0) == 0:
        raise HTTPException(409, "This chapter has no concepts yet.")
    job_id = create_job(d, "capstone", ch["book_id"], chapter_ids=[chapter_id])
    request.app.state.runner.start(job_id)
    return {"job_id": job_id}


class CapstoneSubmit(BaseModel):
    text: str | None = None
    js: str | None = None


@router.post("/capstones/{capstone_id}/submit")
async def submit_capstone(capstone_id: int, body: CapstoneSubmit) -> dict:
    """A simulation capstone is checked by running the learner's model against the exact
    answer across the parameter ranges; a written one is graded against its rubric."""
    d = db()
    c = need(d.one("SELECT * FROM capstones WHERE id = ? AND status = 'verified'", [capstone_id]), "capstone")
    p = jload(c["payload"], {})
    if c["kind"] == "sim":
        js = (body.js or "").strip()
        if "function model" not in js:
            raise HTTPException(422, "Your code must define `function model(params)`.")
        sets = verify.param_sets(p.get("params") or [], f"capstone-submit-{capstone_id}")
        ex, got = await asyncio.gather(run_exact(p["exact_py"], sets), run_model(js, sets))
        checks = []
        for s_, e, g in zip(sets, ex, got):
            ok = bool(g.ok and e.ok and abs(g.value - e.value) <= max(1e-6, 2e-3 * abs(e.value)))
            checks.append({"params": s_, "expected": e.value if e.ok else None, "got": g.value if g.ok else None, "ok": ok, "error": None if g.ok else g.error})
        score = sum(1 for x in checks if x["ok"]) / len(checks) if checks else 0.0
        passed = score == 1.0
        result = {"kind": "sim", "score": score, "passed": passed, "checks": checks, "hint_md": None if passed else (p.get("hint_md") or None)}
        d.insert("capstone_submissions", capstone_id=capstone_id, js=js[:20000], score=score if passed else min(score, 0.59), grade=jdump(result), ts=now_iso())
        return result
    text = (body.text or "").strip()
    try:
        graded = await grader.grade_free(get_llm(), question_md=p.get("brief_md") or "", points=p.get("points") or [], answer=text, role="examiner")
    except Exception as e:
        log.warning("examiner unavailable: %s", e)
        raise HTTPException(503, "The examiner is unavailable right now; your text was not submitted.") from None
    result = {
        "kind": c["kind"], "score": graded["score"], "passed": graded["passed"], "points": graded["points"], "wrong_claims": graded["wrong_claims"],
        "feedback_md": graded["feedback_md"], "model_answer_md": p.get("model_answer_md") or "", "citations": citation_views(d, p.get("citations") or [], False),
    }
    d.insert("capstone_submissions", capstone_id=capstone_id, text=text[:20000], score=graded["score"], grade=jdump(result), ts=now_iso())
    return result


# ================================================================ cumulative exam


class ExamBody(BaseModel):
    n_items: int = 12


@router.post("/books/{book_id}/cumulative-exam")
async def cumulative_exam(book_id: int, request: Request, body: ExamBody | None = None) -> dict:
    """Write a new sealed far-transfer exam across everything studied so far."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    n = max(4, min(30, (body or ExamBody()).n_items))
    studied = d.val("SELECT COUNT(*) FROM nodes n JOIN learner_state s ON s.node_id = n.id WHERE n.book_id = ? AND n.studied_at IS NOT NULL AND s.p_mastery >= ?", [book_id, lm.LEARNED], 0)
    if studied < 4:
        raise HTTPException(409, "A cumulative exam needs at least four studied concepts.")
    job_id = create_job(d, "cumulative_exam", book_id, n_items=n)
    request.app.state.runner.start(job_id)
    return {"job_id": job_id}


# ================================================================ grading record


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

COOKIE = "crucible_token"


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


# ================================================================ offline bundle + sync

OFFLINE_BLOCKS = {"forecast", "recall", "read", "concept", "self_explain", "practice", "mission", "oral", "close"}  # an apprentice needs its referee


def _seal(obj: dict) -> str:
    """Answers travel with an offline session so the phone can grade without the server. They
    are encoded, not encrypted: this keeps them out of casual sight, nothing more."""
    return base64.b64encode(json.dumps(obj, ensure_ascii=False).encode()).decode()


def _item_answer(d, row) -> dict:
    p = jload(row["payload"], {})
    out: dict = {"kind": row["kind"], "solution_md": p.get("solution_md") or p.get("why_md") or p.get("model_answer_md") or "", "citations": node_citations(d, row["node_id"])}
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
def offline_bundle(book_id: int, sessions: int = 2) -> dict:
    """The next `sessions` sessions with everything needed to run them without the server:
    questions, simulations, and (encoded) answers for local grading. Free-text answers are
    checked by the learner against the model answer and graded properly on sync. The second
    session is provisional: it assumes the first goes well."""
    from . import learn

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    plan = learn.plan_mod.get_plan(d, book_id)
    out_sessions = []
    used: set[int] = set()
    assume: set[int] = set()
    read_units: set[int] = set()
    for k in range(max(1, min(3, sessions))):
        comp = director.compose(d, book_id, minutes=plan["daily_minutes"], when=now() + timedelta(days=k), exclude_items=used, assume_learned=assume, exclude_units=read_units)
        blocks = [b for b in comp["blocks"] if b["type"] in OFFLINE_BLOCKS]
        if all(b["type"] in ("forecast", "close") for b in blocks):
            break
        items: dict[str, dict] = {}
        scenarios: dict[str, dict] = {}
        missions: dict[str, dict] = {}
        nodes: dict[str, dict] = {}
        units: dict[str, dict] = {}
        for b in blocks:
            if b["type"] == "read":
                from . import reader as reader_api

                view, sealed, sims = reader_api.offline_unit(d, b["unit_id"])
                units[str(b["unit_id"])] = {"view": view, "sealed": _seal(sealed)}
                for sc in sims:  # the simulations offered after the passages they illustrate
                    p = jload(sc["payload"], {})
                    scenarios[str(sc["node_id"])] = {
                        "view": scenario_view(sc),
                        "sealed": _seal({"exact": sc["exact"], "answer": p.get("answer") or {}, "naive": None, "explanation_md": "", "worked_example_md": None, "citations": []}),
                    }
                read_units.add(b["unit_id"])
                assume.update(b.get("node_ids") or [])
            for it in b.get("items", []):
                row = d.one("SELECT * FROM items WHERE id = ?", [it["item_id"]])
                items[str(row["id"])] = {"view": item_view(row), "sealed": _seal(_item_answer(d, row))}
                used.add(row["id"])
            if b["type"] == "oral":
                row = d.one("SELECT * FROM items WHERE id = ?", [b["item_id"]])
                items[str(row["id"])] = {"view": item_view(row), "sealed": _seal(_item_answer(d, row))}
                used.add(row["id"])
            if b["type"] in ("concept", "self_explain"):
                n = d.one("SELECT * FROM nodes WHERE id = ?", [b["node_id"]])
                nodes[str(n["id"])] = {"name": n["name"], "description": n["description"], "citations": node_citations(d, n["id"])}
                sc = d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [b["node_id"]])
                if sc is not None:
                    p = jload(sc["payload"], {})
                    scenarios[str(b["node_id"])] = {
                        "view": scenario_view(sc),
                        "sealed": _seal(
                            {
                                "exact": sc["exact"], "answer": p.get("answer") or {}, "naive": {"value": p["naive"]["value"], "why_md": p["naive"].get("why_md")} if p.get("naive") else None,
                                # No model-written explanation travels any more: the book's passage does.
                                "explanation_md": "", "worked_example_md": None, "citations": node_citations(d, b["node_id"]),
                            }
                        ),
                    }
                if b["type"] == "concept":
                    assume.add(b["node_id"])
            if b["type"] == "mission":
                from .stage3 import _mission_view, _tool_order

                m = d.one("SELECT * FROM missions WHERE id = ?", [b["mission_id"]])
                mp = jload(m["payload"], {})
                order = _tool_order(m["id"], len(mp["tools"]))
                answers = {}
                for iid in mp["case_item_ids"]:
                    row = d.one("SELECT * FROM items WHERE id = ?", [iid])
                    ip = jload(row["payload"], {})
                    answers[str(iid)] = {
                        "exact": row["exact"], "integer": bool((ip.get("answer") or {}).get("integer")),
                        "correct_tool_index": order.index(ip["correct_tool"]), "solution_md": ip.get("solution_md") or "",
                    }
                missions[str(m["id"])] = {"view": _mission_view(d, m), "sealed": _seal({"cases": answers, "pair_type": m["pair_type"], "boundary_model_answer_md": mp["boundary"].get("model_answer_md") or "", "boundary_points": mp["boundary"].get("points") or []})}
        out_sessions.append({"minutes": plan["daily_minutes"], "provisional": k > 0, "blocks": blocks, "items": items, "scenarios": scenarios, "missions": missions, "nodes": nodes, "units": units})
    return {"book_id": book_id, "generated_at": now_iso(), "calibration_levels": get_settings().calibration_levels, "sessions": out_sessions}


class OfflineEvent(BaseModel):
    type: str  # forecast | predict | explain | answer | read_answer | self_explain | mission_case | mission_boundary | block_done
    ts: str
    item_id: int | None = None
    node_id: int | None = None
    mission_id: int | None = None
    block: int | None = None
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    tool_index: int | None = None
    confidence: int = 2
    latency_ms: int = 0
    seconds: float = 0
    score: float | None = None
    params: dict[str, float] | None = None
    context: str | None = None
    spoken: bool = False
    unknown: bool = False  # answer, read_answer: "I have no idea"


class OfflineSession(BaseModel):
    started_at: str
    ended_at: str | None = None
    minutes: int = 45
    blocks: list[dict]
    events: list[OfflineEvent]
    active_seconds: float = 0
    want_to_return: int | None = None


class SyncBody(BaseModel):
    sessions: list[OfflineSession]


@router.post("/books/{book_id}/offline-sync")
async def offline_sync(book_id: int, body: SyncBody, request: Request) -> dict:
    """Replay sessions done on the phone while it was offline, with their original timestamps,
    through the same code that handles live answers. Free-text answers get their real grade now."""
    from . import learn, stage3, study

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    results = []
    for s in body.sessions:
        if d.one("SELECT 1 FROM daily_sessions WHERE book_id = ? AND started_at = ?", [book_id, s.started_at]):
            results.append({"started_at": s.started_at, "duplicate": True, "events": []})
            continue  # this session was already synced
        try:
            started = parse_iso(s.started_at)
        except ValueError:
            raise HTTPException(422, f"bad timestamp {s.started_at!r}") from None
        sid = d.insert("sessions", kind="daily", book_id=book_id, started_at=s.started_at)
        did = d.insert(
            "daily_sessions", book_id=book_id, session_id=sid, day=learn.local_day(started), status="active", minutes=s.minutes,
            blocks=jdump(s.blocks), created_at=s.started_at, started_at=s.started_at,
        )
        d.update("sessions", sid, ref_id=did)
        ev_out = []
        for ev in s.events:
            try:
                when = parse_iso(ev.ts)
                res: dict = {"type": ev.type, "item_id": ev.item_id, "ok": True}
                if ev.type == "forecast" and ev.score is not None:
                    d.update("daily_sessions", did, forecast=min(1.0, max(0.0, ev.score)))
                elif ev.type == "predict":
                    row = study._item(ev.item_id, ("prediction",))
                    r = await study.commit_prediction(d, row, study.PredictBody(session_id=sid, text=ev.text or "", confidence=ev.confidence, params=ev.params, latency_ms=ev.latency_ms), when=when)
                    res["attempt_id"] = r["attempt_id"]
                elif ev.type == "explain":
                    att = d.one("SELECT id FROM attempts WHERE session_id = ? AND item_id = ? AND phase = 'predict' ORDER BY id DESC LIMIT 1", [sid, ev.item_id])
                    if att:
                        d.update("attempts", att["id"], explain_text=(ev.text or "")[:8000], explain_seconds=max(0.0, ev.seconds))
                elif ev.type == "answer":
                    row = study._item(ev.item_id, study.ANSWERABLE)
                    r = await study.commit_answer(d, row, study.AnswerBody(session_id=sid, text=ev.text, choice_index=ev.choice_index, graph=ev.graph, confidence=ev.confidence, latency_ms=ev.latency_ms, context=ev.context, spoken=ev.spoken, unknown=ev.unknown), when=when)
                    res.update({k: r.get(k) for k in ("attempt_id", "correct", "score", "points", "feedback_md", "pending")})
                elif ev.type == "read_answer":
                    from . import reader as reader_api

                    row = need(d.one("SELECT * FROM items WHERE id = ? AND role = 'reader' AND status = 'verified'", [ev.item_id]), "item")
                    r = reader_api.commit_reader_answer(
                        d, row, reader_api.ReaderAnswer(session_id=sid, text=ev.text, choice_index=ev.choice_index, graph=ev.graph, confidence=ev.confidence, latency_ms=ev.latency_ms, unknown=ev.unknown), when=when
                    )
                    res.update({"attempt_id": r["result"]["attempt_id"], "correct": r["result"]["correct"]})
                elif ev.type == "self_explain":
                    r = await learn.self_explain(ev.node_id, learn.SelfExplainBody(session_id=sid, text=ev.text or "", seconds=ev.seconds))
                    res.update({k: r.get(k) for k in ("attempt_id", "score", "points", "feedback_md", "pending")})
                elif ev.type == "mission_case":
                    r = stage3.answer_case(ev.mission_id, ev.item_id, stage3.CaseBody(session_id=sid, tool_index=ev.tool_index or 0, text=ev.text or "", confidence=ev.confidence, latency_ms=ev.latency_ms))
                    res.update({"tool_correct": r["tool_correct"], "correct": r["correct"]})
                elif ev.type == "mission_boundary":
                    r = await stage3.answer_boundary(ev.mission_id, stage3.BoundaryBody(session_id=sid, text=ev.text or ""))
                    res.update({k: r.get(k) for k in ("attempt_id", "score", "points", "feedback_md", "pending")})
                elif ev.type == "block_done" and ev.block is not None:
                    learn.block_done(did, ev.block, learn.BlockDone(seconds=ev.seconds, item_id=ev.item_id))
                else:
                    res = {"type": ev.type, "ok": False, "error": "unknown event"}
            except HTTPException as e:
                res = {"type": ev.type, "item_id": ev.item_id, "ok": False, "error": str(e.detail)}
            ev_out.append(res)
        end = await learn.end_daily(did, learn.EndBody(active_seconds=s.active_seconds, want_to_return=s.want_to_return), request)
        if s.ended_at:
            d.update("daily_sessions", did, ended_at=s.ended_at)
            d.update("sessions", sid, ended_at=s.ended_at)
        results.append({"started_at": s.started_at, "duplicate": False, "daily_session_id": did, "summary": end["summary"], "events": ev_out})
    return {"sessions": results}
