"""Stage 2: the plan, the daily session, the small queues, and the measures of memory and
calibration. The algorithms live in crucible/learner/; this file is their HTTP surface."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from .. import grader
from ..config import get_settings
from ..jobs import create_job
from ..learner import director, measures, scheduler
from ..learner import model as lm
from ..learner import plan as plan_mod
from ..llm import get_llm
from ..util import jdump, jload, now, now_iso, parse_iso
from .common import db, flag_unknown, item_view, need, node_citations, node_view, sealed_test_view

router = APIRouter(prefix="/api")
log = logging.getLogger("crucible.learn")

STALE_SESSION = timedelta(hours=18)

# ---------------------------------------------------------------- settings the learner changes at run time

DEFAULT_USER_SETTINGS = {
    "timezone": "",  # IANA name; empty = this machine's zone
    "micro_times": ["10:30", "15:30"],  # local times of the micro-retrieval pings
    "bedtime": "22:30",  # the pre-sleep five is offered half an hour before
    "push": False,
    "redact_names": [],  # extra names to strip from chat exports before anything leaves the machine
}


def user_settings(d=None) -> dict:
    d = d or db()
    return {**DEFAULT_USER_SETTINGS, **(d.kv_get("user_settings", {}) or {})}


def tzinfo():
    name = user_settings().get("timezone") or ""
    if name:
        try:
            return ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError):
            pass
    return datetime.now().astimezone().tzinfo or timezone.utc


def local_now(when: datetime | None = None) -> datetime:
    return (when or now()).astimezone(tzinfo())


def local_day(when: datetime | None = None) -> str:
    return local_now(when).date().isoformat()


def day_start(when: datetime | None = None) -> datetime:
    """Local midnight, as a UTC instant."""
    loc = local_now(when)
    return loc.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)


class SettingsBody(BaseModel):
    timezone: str | None = None
    micro_times: list[str] | None = None
    bedtime: str | None = None
    push: bool | None = None
    redact_names: list[str] | None = None


def _hhmm(s: str) -> str:
    try:
        h, m = s.strip().split(":")
        if not (0 <= int(h) < 24 and 0 <= int(m) < 60):
            raise ValueError
        return f"{int(h):02d}:{int(m):02d}"
    except ValueError:
        raise HTTPException(422, f"{s!r} is not a time of day (use HH:MM)") from None


@router.get("/settings")
def get_settings_() -> dict:
    s = get_settings()
    # `push` is derived: notifications are switched on and off per device, by subscribing it.
    n_devices = db().val("SELECT COUNT(*) FROM push_subscriptions", default=0)
    return {**user_settings(), "push": n_devices > 0, "calibration_levels": s.calibration_levels, "target_retention": s.target_retention, "prepare_auto": s.prepare_auto}


@router.put("/settings")
def put_settings(body: SettingsBody) -> dict:
    d = db()
    cur = user_settings(d)
    if body.timezone is not None:
        if body.timezone:
            try:
                ZoneInfo(body.timezone)
            except (ZoneInfoNotFoundError, ValueError):
                raise HTTPException(422, f"unknown time zone {body.timezone!r}") from None
        cur["timezone"] = body.timezone
    if body.micro_times is not None:
        cur["micro_times"] = sorted({_hhmm(t) for t in body.micro_times})[:6]
    if body.bedtime is not None:
        cur["bedtime"] = _hhmm(body.bedtime)
    if body.push is not None:
        cur["push"] = body.push
    if body.redact_names is not None:
        cur["redact_names"] = [n.strip() for n in body.redact_names if n.strip()][:50]
    d.kv_set("user_settings", cur)
    return get_settings_()


# ---------------------------------------------------------------- plan


def plan_view(d, book_id: int) -> dict:
    p = plan_mod.get_plan(d, book_id)
    return {**p, "path_node_ids": plan_mod.path_nodes(d, book_id), "forecast": plan_mod.forecast(d, book_id)}


class PlanBody(BaseModel):
    goal_chapter_ids: list[int] = []
    goal_node_ids: list[int] = []
    daily_minutes: int = 45
    days_per_week: int = 5
    exam_date: str | None = None


@router.get("/books/{book_id}/plan")
def get_plan(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return plan_view(d, book_id)


@router.put("/books/{book_id}/plan")
def put_plan(book_id: int, body: PlanBody) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    if not 5 <= body.daily_minutes <= 240:
        raise HTTPException(422, "daily_minutes must be between 5 and 240")
    if not 1 <= body.days_per_week <= 7:
        raise HTTPException(422, "days_per_week must be between 1 and 7")
    if body.exam_date:
        try:
            datetime.fromisoformat(body.exam_date)
        except ValueError:
            raise HTTPException(422, "exam_date must be an ISO date") from None
    chapters = {r["id"] for r in d.all("SELECT id FROM chapters WHERE book_id = ?", [book_id])}
    nodes = {r["id"] for r in d.all("SELECT id FROM nodes WHERE book_id = ? AND status = 'active'", [book_id])}
    plan_mod.set_plan(
        d, book_id, goal_chapter_ids=[c for c in body.goal_chapter_ids if c in chapters], goal_node_ids=[n for n in body.goal_node_ids if n in nodes],
        daily_minutes=body.daily_minutes, days_per_week=body.days_per_week, exam_date=body.exam_date,
    )
    return plan_view(d, book_id)


# ---------------------------------------------------------------- preparing material ahead of time


def prepare_spend_today(d) -> float:
    return float(
        d.val(
            "SELECT COALESCE(SUM(c.cost_usd), 0) FROM llm_calls c JOIN jobs j ON j.id = c.job_id WHERE j.kind = 'prepare' AND c.ts >= ?",
            [day_start().isoformat(timespec="seconds")],
            0.0,
        )
    )


def active_prepare_job(d, book_id: int) -> int | None:
    row = d.one("SELECT id FROM jobs WHERE book_id = ? AND kind = 'prepare' AND status IN ('queued', 'running', 'paused') ORDER BY id DESC LIMIT 1", [book_id])
    return row["id"] if row else None


def maybe_prepare(request: Request, d, book_id: int, force: bool = False) -> int | None:
    """Start the background job that writes upcoming material, if any is needed and today's
    budget for it is not spent. Returns the job id (also when one is already running)."""
    s = get_settings()
    within_budget = force or prepare_spend_today(d) < s.prepare_max_usd_per_day
    row = d.one("SELECT id, status, resume_at FROM jobs WHERE book_id = ? AND kind = 'prepare' AND status IN ('queued', 'running', 'paused') ORDER BY id DESC LIMIT 1", [book_id])
    if row is not None:
        # A job that stopped at yesterday's budget, or was left queued by a restart, is picked up
        # again rather than left to block every later one.
        runner = request.app.state.runner
        stopped_at_budget = row["status"] == "paused" and row["resume_at"] is None
        orphaned = row["status"] == "queued" and not runner.is_tracked(row["id"])
        if (stopped_at_budget or orphaned) and within_budget and (force or s.prepare_auto):
            runner.start(row["id"])
        return row["id"]
    if not force and not s.prepare_auto:
        return None
    if not within_budget:
        return None
    from ..learner import stock

    if not stock.anything_needed(d, book_id):
        return None
    job_id = create_job(d, "prepare", book_id, force=force)
    request.app.state.runner.start(job_id)
    return job_id


@router.post("/books/{book_id}/prepare")
async def prepare(book_id: int, request: Request) -> dict:
    """Write upcoming material now: fresh review problems, the next concepts' study material,
    apprentice episodes, missions and oral prompts."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return {"job_id": maybe_prepare(request, d, book_id, force=True)}


# ---------------------------------------------------------------- today


def _session_view(row) -> dict:
    return {
        "id": row["id"],
        "book_id": row["book_id"],
        "session_id": row["session_id"],
        "day": row["day"],
        "status": row["status"],
        "minutes": row["minutes"],
        "light": bool(row["light"]),
        "blocks": jload(row["blocks"], []),
        "forecast": row["forecast"],
        "actual": row["actual"],
        "n_graded": row["n_graded"],
        "summary": jload(row["summary"], None),
        "started_at": row["started_at"],
        "ended_at": row["ended_at"],
    }


def _active(d, book_id: int):
    row = d.one("SELECT * FROM daily_sessions WHERE book_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1", [book_id])
    if row is not None and row["started_at"] and now() - parse_iso(row["started_at"]) > STALE_SESSION:
        d.update("daily_sessions", row["id"], status="abandoned")
        return None
    return row


def _node_card(g: scheduler.Graph, nid: int, minutes: float) -> dict:
    n = g.nodes[nid]
    return {"node_id": nid, "name": n["name"], "description": n["description"], "chapter_id": n["chapter_id"], "chapter_title": n["ch_title"], "chapter_number": n["ch_number"], "minutes": round(minutes, 1)}


@router.get("/books/{book_id}/today")
def today(book_id: int, minutes: int | None = None, light: bool = False, prefer_node_id: int | None = None) -> dict:
    """`minutes`, `light` and `prefer_node_id` only shape `preview`: what a session started with
    those choices would contain."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    when = now()
    g = scheduler.load_graph(d, book_id)
    states = lm.states_for_book(d, book_id)
    path = plan_mod.path_set(d, book_id, g)
    cands = scheduler.candidates(d, book_id, when, path, g, states)
    plan = plan_view(d, book_id)
    active = _active(d, book_id)
    done_today = d.one("SELECT * FROM daily_sessions WHERE book_id = ? AND status = 'done' AND day = ? ORDER BY id DESC LIMIT 1", [book_id, local_day(when)])
    want = min(240, max(3, minutes)) if minutes else (10 if light else plan["daily_minutes"])
    comp = director.compose(d, book_id, minutes=want, light=light, prefer_node=prefer_node_id, when=when)
    week_ago = (when - timedelta(days=7)).isoformat(timespec="seconds")
    wk = d.one("SELECT COUNT(*) AS n, COALESCE(SUM(s.active_seconds), 0) AS secs FROM daily_sessions ds JOIN sessions s ON s.id = ds.session_id WHERE ds.book_id = ? AND ds.status = 'done' AND ds.ended_at >= ?", [book_id, week_ago])
    tests = [sealed_test_view(d, t) for t in d.all("SELECT * FROM sealed_tests WHERE book_id = ? AND taken_at IS NULL", [book_id])]
    live = [nid for nid in g.order if nid not in g.excluded]
    needs = comp["needs"]
    return {
        "book_id": book_id,
        "day": local_day(when),
        "plan": plan,
        "counts": {
            "total": len(live),
            "learned": sum(1 for n in live if states[n].learned),
            "mastered": sum(1 for n in live if states[n].mastered),
            "due": sum(1 for c in cands if c.kind == "review" and c.due),
            "prove": sum(1 for c in cands if c.kind == "prove"),
            "learnable": sum(1 for c in cands if c.kind == "learn" and c.ready),
            "waiting_for_material": sum(1 for c in cands if c.kind == "learn" and not c.ready),
        },
        "session": _session_view(active) if active is not None else None,
        "done_today": _session_view(done_today) if done_today is not None else None,
        "preview": {
            "minutes": want,
            "est_minutes": comp["est_minutes"],
            "blocks": [{"type": b["type"], "title": b["title"], "est_minutes": b["est_minutes"], "n_items": len(b.get("items", [])) or None} for b in comp["blocks"]],
        },
        "frontier": [_node_card(g, c.node_id, c.minutes) for c in scheduler.frontier_options(g, cands)],
        "micro": {"n": len(scheduler.micro_queue(d, book_id, when))},
        "presleep": {"n": len(scheduler.presleep_queue(d, book_id, day_start(when), when))},
        "stock": {"review_needed": len(needs["review"]), "study_needed": len(needs["study"]), "job_id": active_prepare_job(d, book_id), "spent_today_usd": round(prepare_spend_today(d), 3), "auto": get_settings().prepare_auto},
        "sealed_available": sum(1 for t in tests if t["status"] == "available"),
        "week": {"sessions": wk["n"], "minutes": round((wk["secs"] or 0) / 60)},
        "due_forecast": director.due_forecast(d, book_id, when, days=7),
    }


# ---------------------------------------------------------------- daily sessions


class StartBody(BaseModel):
    minutes: int | None = None
    light: bool = False
    prefer_node_id: int | None = None


@router.post("/books/{book_id}/daily-sessions")
def start_daily(book_id: int, body: StartBody | None = None) -> dict:
    """Start today's session (or return the one in progress)."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    body = body or StartBody()
    active = _active(d, book_id)
    if active is not None:
        return _session_view(active)
    plan = plan_mod.get_plan(d, book_id)
    minutes = body.minutes or (10 if body.light else plan["daily_minutes"])
    if not 3 <= minutes <= 240:
        raise HTTPException(422, "minutes must be between 3 and 240")
    comp = director.compose(d, book_id, minutes=minutes, light=body.light, prefer_node=body.prefer_node_id)
    if all(b["type"] in ("forecast", "close") for b in comp["blocks"]):
        raise HTTPException(409, "Nothing is due and nothing new is ready. Build study material for the next chapter, or let the prepare job finish.")
    sid = d.insert("sessions", kind="daily", book_id=book_id, started_at=now_iso())
    did = d.insert(
        "daily_sessions", book_id=book_id, session_id=sid, day=local_day(), status="active", minutes=minutes, light=int(body.light),
        blocks=jdump(comp["blocks"]), created_at=now_iso(), started_at=now_iso(),
    )
    d.update("sessions", sid, ref_id=did)
    return _session_view(d.one("SELECT * FROM daily_sessions WHERE id = ?", [did]))


@router.get("/daily-sessions/{daily_id}")
def get_daily(daily_id: int) -> dict:
    return _session_view(need(db().one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]), "session"))


class ForecastBody(BaseModel):
    score: float


@router.post("/daily-sessions/{daily_id}/forecast")
def forecast(daily_id: int, body: ForecastBody) -> dict:
    """Before the session: what share of today's graded items will you get right?"""
    d = db()
    row = need(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]), "session")
    blocks = jload(row["blocks"], [])
    for b in blocks:
        if b["type"] == "forecast":
            b["done"] = True
    d.update("daily_sessions", daily_id, forecast=min(1.0, max(0.0, body.score)), blocks=jdump(blocks))
    return _session_view(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]))


class BlockDone(BaseModel):
    seconds: float = 0
    item_id: int | None = None  # one item of a recall / practice block; omit to finish the whole block


@router.post("/daily-sessions/{daily_id}/blocks/{index}/done")
def block_done(daily_id: int, index: int, body: BlockDone) -> dict:
    from .study import add_study_time

    d = db()
    row = need(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]), "session")
    blocks = jload(row["blocks"], [])
    if not 0 <= index < len(blocks):
        raise HTTPException(404, "no such block")
    b = blocks[index]
    secs = max(0.0, min(body.seconds, 3 * 3600))
    if body.item_id is not None and "items" in b:
        it = next((x for x in b["items"] if x["item_id"] == body.item_id), None)
        if it is None:
            raise HTTPException(404, "that item is not in this block")
        it["done"] = True
        add_study_time(d, it["node_id"], secs)
        b["done"] = all(x["done"] for x in b["items"])
    else:
        b["done"] = True
        if "items" in b:
            left = [x for x in b["items"] if not x["done"]]
            for x in left:
                x["done"] = True
                add_study_time(d, x["node_id"], secs / len(left))
        elif b["type"] == "read":
            from ..learner import reading

            reading.mark_read(d, b["unit_id"], secs)
        elif b.get("node_id") is not None:
            add_study_time(d, b["node_id"], secs)
            if b["type"] == "concept":
                d.run("UPDATE nodes SET studied_at = COALESCE(studied_at, ?) WHERE id = ?", [now_iso(), b["node_id"]])
    d.update("daily_sessions", daily_id, blocks=jdump(blocks))
    return _session_view(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]))


class EndBody(BaseModel):
    active_seconds: float = 0
    want_to_return: int | None = None
    note: str | None = None
    tomorrow_forecast: float | None = None  # predicted share of tomorrow's recall items you will get right


@router.post("/daily-sessions/{daily_id}/end")
async def end_daily(daily_id: int, body: EndBody, request: Request) -> dict:
    d = db()
    row = need(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]), "session")
    if row["status"] == "done":
        return _session_view(row)
    sid = row["session_id"]
    # The score a session is forecast and judged on is its reviews and practice. Questions
    # answered while reading new material (context 'read') are part of being taught, not of it.
    graded = d.all(
        """SELECT a.correct, a.score, i.node_id FROM attempts a JOIN items i ON i.id = a.item_id
           WHERE a.session_id = ? AND a.phase != 'predict' AND a.correct IS NOT NULL AND a.pending = 0 AND COALESCE(a.context, '') != 'read'""",
        [sid],
    )
    n = len(graded)
    k = sum(r["correct"] for r in graded)
    events = d.all("SELECT e.*, n.name FROM learner_events e JOIN nodes n ON n.id = e.node_id WHERE e.session_id = ? AND e.source != 'implicit'", [sid])
    started = row["started_at"] or now_iso()
    mastered = [r["name"] for r in d.all("SELECT n.name FROM learner_state s JOIN nodes n ON n.id = s.node_id WHERE s.book_id = ? AND s.mastered_at >= ?", [row["book_id"], started])]
    missed = sorted({e["name"] for e in events if e["source"] not in ("predict", "read") and e["correct"] is not None and e["correct"] < lm.PASS_SCORE})
    blocks = jload(row["blocks"], [])
    tomorrow = now() + timedelta(days=1)
    summary = {
        "n_graded": n,
        "n_correct": k,
        "score": k / n if n else None,
        "forecast": row["forecast"],
        "n_concepts": sum(1 if b["type"] == "concept" else len(b.get("node_ids") or []) for b in blocks if b["type"] in ("concept", "read") and b["done"]),
        "n_retrievals": sum(1 for e in events if e["source"] in ("review", "recall", "micro", "presleep")),
        "newly_mastered": mastered,
        "missed": missed,
        "due_tomorrow": sum(1 for st in lm.states_for_book(d, row["book_id"]).values() if st.due_at is not None and st.due_at <= tomorrow),
        "presleep": len(scheduler.presleep_queue(d, row["book_id"], day_start())),
        "plan": plan_mod.forecast(d, row["book_id"]),
    }
    wtr = body.want_to_return if body.want_to_return in (1, 2, 3, 4, 5) else None
    d.update(
        "daily_sessions", daily_id, status="done", ended_at=now_iso(), actual=summary["score"], n_graded=n, summary=jdump(summary),
        tomorrow_forecast=None if body.tomorrow_forecast is None else min(1.0, max(0.0, body.tomorrow_forecast)),
    )
    d.update("sessions", sid, ended_at=now_iso(), active_seconds=max(0.0, body.active_seconds), want_to_return=wtr, note=body.note)
    try:
        maybe_prepare(request, d, row["book_id"])
    except Exception as e:  # never fail the end of a session over background work
        log.warning("could not start the prepare job: %s", e)
    return _session_view(d.one("SELECT * FROM daily_sessions WHERE id = ?", [daily_id]))


# ---------------------------------------------------------------- correcting the placement quiz


def _drop_node(d, row, node_id: int) -> None:
    """Take a concept out of what is left of a daily session: its unanswered questions, and a
    mission or oral explanation on it. They are marked done and `dropped`, not removed."""
    blocks = jload(row["blocks"], [])
    changed = False
    for b in blocks:
        if "items" in b:
            for it in b["items"]:
                if it["node_id"] == node_id and not it["done"]:
                    it["done"] = it["dropped"] = changed = True
            if b["items"] and all(x["done"] for x in b["items"]):
                b["done"] = True
        elif b.get("node_id") == node_id and b["type"] in ("mission", "oral") and not b["done"]:
            b["done"] = b["dropped"] = changed = True
    if changed:
        d.update("daily_sessions", row["id"], blocks=jdump(blocks))


def _restore_node(d, row, node_id: int) -> None:
    """Undo `_drop_node`: what was dropped comes back, except a question already answered in
    this session (it was marked after the answer), which stays done."""
    blocks = jload(row["blocks"], [])
    changed = False
    for b in blocks:
        if "items" in b:
            back = [it for it in b["items"] if it["node_id"] == node_id and it.pop("dropped", False)]
            for it in back:
                it["done"] = d.one("SELECT 1 FROM attempts WHERE item_id = ? AND session_id = ? AND phase = 'answer'", [it["item_id"], row["session_id"]]) is not None
            if back:
                b["done"] = all(x["done"] for x in b["items"])
                changed = True
        elif b.get("node_id") == node_id and b.pop("dropped", False):
            b["done"] = False
            changed = True
    if changed:
        d.update("daily_sessions", row["id"], blocks=jdump(blocks))


def _unknown_result(d, node_id: int, active) -> dict:
    if active is not None:
        active = d.one("SELECT * FROM daily_sessions WHERE id = ?", [active["id"]])
    return {"node": node_view(d, d.one("SELECT * FROM nodes WHERE id = ?", [node_id])), "daily_session": _session_view(active) if active is not None else None}


@router.delete("/concepts/{node_id}/mark-unknown")
def unmark_unknown(node_id: int) -> dict:
    """Take a "not known" mark back, while no lesson has taught the concept since: it stands
    again as the placement quiz (and any answers since) left it, and what the mark dropped
    from the session in progress returns."""
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    if node_id not in lm.marked_unknown(d, n["book_id"]):
        raise HTTPException(409, "This concept is not marked as not known, or it has been taught since.")
    lm.unmark_unknown(d, node_id)
    active = _active(d, n["book_id"])
    if active is not None:
        _restore_node(d, active, node_id)
    return _unknown_result(d, node_id, active)


@router.post("/concepts/{node_id}/mark-unknown")
def mark_unknown(node_id: int) -> dict:
    """The placement quiz was wrong about this concept: the learner does not know it. Its
    estimate and review schedule are dropped, so it is taught as a new concept, and it leaves
    what remains of today's session. Only for a concept the quiz placed and no lesson taught."""
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    if node_id not in lm.can_mark_unknown(d, node_id=node_id):
        raise HTTPException(409, "Only a concept the placement quiz placed, and that you have not been taught yet, can be marked as not known.")
    active = _active(d, n["book_id"])
    lm.mark_unknown(d, node_id, session_id=active["session_id"] if active is not None else None)
    if active is not None:
        _drop_node(d, active, node_id)
    return _unknown_result(d, node_id, active)


# ---------------------------------------------------------------- the control arm's activity


@router.get("/concepts/{node_id}/self-explain")
def self_explain_context(node_id: int) -> dict:
    """What the learner explains: the scenario, what they predicted, what was true, and the
    tempting answer. Only after a prediction exists (403 before)."""
    from ..pipeline.verify import default_params, render_text

    d = db()
    need(d.one("SELECT id FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    sc = need(d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [node_id]), "scenario")
    att = d.one("SELECT * FROM attempts WHERE item_id = ? AND phase = 'predict' ORDER BY id LIMIT 1", [sc["id"]])
    if att is None:
        raise HTTPException(403, "Predict first: this explanation comes after the scenario.")
    p = jload(sc["payload"], {})
    values = default_params(p.get("params") or [])
    naive = p.get("naive")
    return {
        "item_id": sc["id"], "title": p.get("title"), "setup_md": render_text(p.get("setup_md") or "", values), "question_md": render_text(p.get("question_md") or "", values),
        "exact": sc["exact"], "unit": (p.get("answer") or {}).get("unit"),
        "your_prediction": att["value"] if jload(att["params"], {}) == values else None,
        "tempting": {"value": naive["value"], "why_md": naive.get("why_md") or ""} if naive else None,
    }


class SelfExplainBody(BaseModel):
    session_id: int
    text: str
    seconds: float = 0


@router.post("/concepts/{node_id}/self-explain")
async def self_explain(node_id: int, body: SelfExplainBody) -> dict:
    """The time-matched alternative to the Flawed Apprentice: explain, in your own words, why
    the tempting answer to this concept's scenario is wrong. Graded against the prepared
    explanation; counts as the A/B's exposure for this node."""
    d = db()
    node = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    sc = need(d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [node_id]), "scenario")
    if d.one("SELECT 1 FROM attempts WHERE item_id = ? AND phase = 'predict' LIMIT 1", [sc["id"]]) is None:
        raise HTTPException(403, "Predict first: this explanation comes after the scenario.")
    p = jload(sc["payload"], {})
    points = [f"States the idea correctly: {node['description']}"]
    if p.get("naive"):
        points.insert(0, f"Identifies the mistaken reasoning and what it overlooks: {p['naive']['why_md']}")
    question = f"{p.get('setup_md', '')}\n\n{p.get('question_md', '')}\n\nExplain in your own words why the tempting answer to this is wrong, and what the right way to think about it is."
    graded, pending = None, False
    try:
        graded = await grader.grade_free(get_llm(), question_md=question, points=points, answer=body.text)
    except Exception as e:
        log.warning("grader unavailable: %s", e)
        pending = True
    aid = d.insert(
        "attempts", session_id=body.session_id, item_id=sc["id"], phase="self_explain", response=body.text[:8000],
        correct=None if graded is None else int(graded["passed"]), score=None if graded is None else graded["score"],
        grade=jdump(graded) if graded else None, explain_seconds=max(0.0, body.seconds), pending=int(pending), context="self_explain", ts=now_iso(),
    )
    d.run("UPDATE ab_assignments SET exposed_at = COALESCE(exposed_at, ?) WHERE experiment = 'apprentice' AND node_id = ?", [now_iso(), node_id])
    return {
        "attempt_id": aid, "pending": pending, "score": None if graded is None else graded["score"],
        "points": graded["points"] if graded else [{"point_md": x, "met": None, "note": ""} for x in points],
        "wrong_claims": graded["wrong_claims"] if graded else [], "feedback_md": graded["feedback_md"] if graded else "",
        # Checked against the book: the passage the concept comes from, not a model's explanation.
        "model_answer_md": "",
        "citations": node_citations(d, node_id),
    }


# ---------------------------------------------------------------- the small queues


@router.get("/books/{book_id}/micro")
def micro(book_id: int) -> dict:
    """Up to three one-tap questions on the nodes most at risk of being forgotten."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return {"items": flag_unknown(d, [item_view(r) for r in scheduler.micro_queue(d, book_id)])}


@router.get("/books/{book_id}/presleep")
def presleep(book_id: int) -> dict:
    """The day's hardest five, for a last look before sleep."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return {"items": flag_unknown(d, [{**item_view(r), "repeat": rep} for r, rep in scheduler.presleep_queue(d, book_id, day_start())])}


# ---------------------------------------------------------------- measures


@router.get("/books/{book_id}/memory")
def memory(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    out = measures.memory_report(d, book_id)
    out["due_forecast"] = director.due_forecast(d, book_id, days=14)
    return out


@router.get("/calibration")
def calibration(book_id: int | None = None) -> dict:
    return measures.calibration_ledger(db(), book_id)
