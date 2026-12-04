"""The learner's side: settings, the plan, Today, Practice, correcting the placement quiz, and the
measures of memory and calibration. The algorithms live in margin/learner/; this file is their
HTTP surface."""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, field_validator

from ..config import get_settings
from ..jobs import create_job
from ..learner import measures, reading, scheduler
from ..learner import model as lm
from ..learner import plan as plan_mod
from ..learner import practice, queue
from ..util import jload, now
from .common import db, need, node_view

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.learn")

# ---------------------------------------------------------------- settings the learner changes at run time

DEFAULT_USER_SETTINGS = {
    "timezone": "",  # IANA name; empty = this machine's zone
    "push": False,
    "interests": "",  # a few lines on the learner's work and interests: where missions are set
    "reminder_at": "",  # "HH:MM", local time of the daily reminder (push.py); empty = off
}
MAX_INTERESTS = 2000  # characters


def user_settings(d=None) -> dict:
    d = d or db()
    stored = d.kv_get("user_settings", {}) or {}
    out = {**DEFAULT_USER_SETTINGS, **{k: v for k, v in stored.items() if k in DEFAULT_USER_SETTINGS}}
    if "interests" not in stored:
        # Interests used to be kept in the profile (removed): carried over as lines of text.
        old = (d.kv_get("profile", {}) or {}).get("interests") or []
        out["interests"] = "\n".join(str(x) for x in old if str(x).strip())[:MAX_INTERESTS]
    return out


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
    push: bool | None = None
    interests: str | None = None
    reminder_at: str | None = None  # "HH:MM", or "" for no reminder

    @field_validator("reminder_at")
    @classmethod
    def _hhmm(cls, v: str | None) -> str | None:
        if v is None or v == "":
            return v
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", v.strip())
        if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
            raise ValueError("a time of day as HH:MM")
        return f"{int(m.group(1)):02d}:{m.group(2)}"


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
    if body.push is not None:
        cur["push"] = body.push
    if body.reminder_at is not None:
        cur["reminder_at"] = body.reminder_at
    if body.interests is not None:
        if len(body.interests) > MAX_INTERESTS:
            raise HTTPException(422, f"Keep your interests under {MAX_INTERESTS} characters.")
        cur["interests"] = body.interests.strip()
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


def maybe_prepare(
    request: Request, d, book_id: int, force: bool = False, start: int | None = None, chapter_ids: list[int] | None = None, ahead_only: bool = False
) -> int | None:
    """Start the background job that writes upcoming material, if any is needed and today's
    budget for it is not spent. Returns the job id (also when one is already running, which then
    takes `start` too). `start`: a unit to prepare with the one after it; `chapter_ids`: chapters
    whose text is wanted now; `ahead_only`: look only at what the next sections need (cheap
    enough for opening a unit), not at review stock."""
    return start_prepare(request.app.state.runner, d, book_id, force=force, start=start, chapter_ids=chapter_ids, ahead_only=ahead_only)


def start_prepare(
    runner, d, book_id: int, force: bool = False, start: int | None = None, chapter_ids: list[int] | None = None, ahead_only: bool = False
) -> int | None:
    """`maybe_prepare` on a job runner (jobs.JobRunner): also what a `mark_read` job does when it
    is done."""
    s = get_settings()
    within_budget = force or prepare_spend_today(d) < s.prepare_max_usd_per_day
    row = d.one("SELECT id, status, resume_at FROM jobs WHERE book_id = ? AND kind = 'prepare' AND status IN ('queued', 'running', 'paused') ORDER BY id DESC LIMIT 1", [book_id])
    if row is not None:
        if start is not None or force or chapter_ids:
            from ..pipeline.build import set_job_params

            extra: dict = {}
            if start is not None:
                extra["start"] = start
            if force:
                extra["force"] = True
            if chapter_ids:
                had = jload(d.val("SELECT params FROM jobs WHERE id = ?", [row["id"]]), {}).get("chapter_ids") or []
                extra["chapter_ids"] = list(dict.fromkeys([*had, *chapter_ids]))
            set_job_params(d, row["id"], **extra)
        # A job that stopped at yesterday's budget, or was left queued by a restart, is picked up
        # again rather than left to block every later one.
        stopped_at_budget = row["status"] == "paused" and row["resume_at"] is None
        orphaned = row["status"] == "queued" and not runner.is_tracked(row["id"])
        if (stopped_at_budget or orphaned) and within_budget and (force or s.prepare_auto):
            runner.start(row["id"])
        return row["id"]
    if not force and not s.prepare_auto:
        return None
    if not within_budget:
        return None
    from ..learner import ahead, stock

    if not chapter_ids:
        needed = any(ahead.needs(d, book_id, start).values()) if ahead_only else stock.anything_needed(d, book_id, start=start)
        if not needed:
            return None
    job_id = create_job(d, "prepare", book_id, force=force, **({"start": start} if start is not None else {}), **({"chapter_ids": chapter_ids} if chapter_ids else {}))
    runner.start(job_id)
    return job_id


class PrepareBody(BaseModel):
    unit_id: int | None = None  # prepare this unit (Today's next section) and the one after it


@router.post("/books/{book_id}/prepare")
async def prepare(book_id: int, request: Request, body: PrepareBody | None = None) -> dict:
    """Write upcoming material now, outside the daily budget: the next sections' questions and
    their concepts' practice (with `unit_id`, that unit and the one after it too), fresh review
    problems. A Read-only book: the next chapters' text."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    start = body.unit_id if body else None
    if start is not None:
        need(d.one("SELECT id FROM reader_units WHERE id = ? AND book_id = ?", [start, book_id]), "unit")
    return {"job_id": maybe_prepare(request, d, book_id, force=True, start=start)}


# ---------------------------------------------------------------- More practice


def more_job(d, *, node_id: int | None = None, unit_id: int | None = None) -> int | None:
    """The More practice job writing for this concept, or for this section, if one is running."""
    key, val = ("$.node_id", node_id) if node_id is not None else ("$.unit_id", unit_id)
    row = d.one(f"SELECT id FROM jobs WHERE kind = 'more' AND status IN ('queued', 'running', 'paused') AND json_extract(params, '{key}') = ? ORDER BY id DESC LIMIT 1", [val])
    return row["id"] if row else None


def _start_more(request: Request, d, book_id: int, node_ids: list[int], **ref) -> dict:
    from ..learner import ahead

    plain = ahead.plain_chapters(d, book_id)
    if plain and any(d.val("SELECT chapter_id FROM nodes WHERE id = ?", [n]) in plain for n in node_ids):
        if ahead.read_only(d, book_id):
            raise HTTPException(409, "This book is Read only: it has no practice problems. Switch it to Study on its page first.")
        raise HTTPException(409, "This chapter is read without questions for your experiment: it has no practice problems while the experiment runs.")
    if not node_ids:
        raise HTTPException(409, "This section introduces no concepts, so there is nothing to practise from it.")
    running = more_job(d, **ref)
    if running is not None:
        request.app.state.runner.start(running)  # no-op when it is already running
        return {"job_id": running, "node_ids": node_ids}
    job_id = create_job(d, "more", book_id, node_ids=node_ids, **ref)
    request.app.state.runner.start(job_id)
    return {"job_id": job_id, "node_ids": node_ids}


@router.post("/concepts/{node_id}/more")
async def more_for_concept(node_id: int, request: Request) -> dict:
    """More practice on a concept: a small job writes one extra round of verified problems for it.
    {"job_id", "node_ids"}; poll the job, then practise the concept."""
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    return _start_more(request, d, n["book_id"], [node_id], node_id=node_id)


@router.post("/reader/units/{unit_id}/more")
async def more_for_unit(unit_id: int, request: Request) -> dict:
    """More practice at a section's end: one extra round of verified problems for every concept the
    section introduces. {"job_id", "node_ids"}."""
    d = db()
    u = need(d.one("SELECT id, book_id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    nodes = [r["node_id"] for r in d.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block, n.ord", [unit_id])]
    return _start_more(request, d, u["book_id"], nodes, unit_id=unit_id)


# ---------------------------------------------------------------- Today: two doors


def _next_reading(d, book_id: int, g: scheduler.Graph, states: dict, cands: list, path) -> dict | None:
    """What "Continue reading" opens: the next unit of the book (learner/reading.py's choice),
    with the short units that lead into it read first."""
    learn = [c.node_id for c in cands if c.kind == "learn" and c.ready]
    units = reading.next_units(d, g, states, learn, path=path)
    if not units:
        return None
    first, target = units[0], units[-1]
    ch = d.one("SELECT title, number FROM chapters WHERE id = ?", [target["chapter_id"]])
    return {
        "unit_id": first["id"],
        "unit_title": first["title"],
        "chapter_id": first["chapter_id"],
        "chapter_title": ch["title"] if ch else "",
        "chapter_number": ch["number"] if ch else None,
        "est_minutes": round(sum(u["est_minutes"] for u in units), 1),
        "n_units": len(units),
        "new_concepts": [g.nodes[nid]["name"] for u in units for nid in u["new_nodes"]],
        "prepared": first["status"] == "ready",
    }


def _next_plain(d, book_id: int) -> dict | None:
    """"Continue reading" in a Read-only book: where the reading stands (learner/ahead.py)."""
    from ..learner import ahead

    u = ahead.next_plain(d, book_id)
    if u is None:
        return None
    ch = d.one("SELECT title, number FROM chapters WHERE id = ?", [u["chapter_id"]])
    return {
        "unit_id": u["id"], "unit_title": u["title"], "chapter_id": u["chapter_id"], "chapter_title": ch["title"] if ch else "",
        "chapter_number": ch["number"] if ch else None, "est_minutes": reading.unit_summary(d, u)["est_minutes"], "n_units": 1, "new_concepts": [],
        "prepared": True,
    }  # fmt: skip


def _today_book(d, b, when) -> dict:
    from ..learner import stock

    book_id = b["id"]
    plain = b["mode"] == "read"
    g = scheduler.load_graph(d, book_id)
    states = lm.states_for_book(d, book_id)
    path = plan_mod.path_set(d, book_id, g)
    _slots, counts, _g, _s = queue.slots(d, queue.Scope(book_id), when)
    counts.pop("last_node_id", None)
    mix = practice.Mix(books=(book_id,))
    counts.update(practice.card_counts(d, mix, when.timestamp()))
    counts["answered_today"] += practice.cards_answered_today(d, mix, when.timestamp())
    if plain:
        read = _next_plain(d, book_id)
        needs = stock.needs(d, book_id, when)
    else:
        cands = scheduler.candidates(d, book_id, when, path, g, states)
        read = _next_reading(d, book_id, g, states, cands, path)
        needs = stock.needs(d, book_id, when, start=read["unit_id"] if read else None)
    live = [nid for nid in g.order if nid not in g.excluded]
    return {
        "book_id": book_id,
        "title": b["title"],
        "mode": b["mode"],
        "read": read,
        "practice": counts,
        "concepts": {"total": len(live), "learned": sum(1 for n in live if states[n].learned), "mastered": sum(1 for n in live if states[n].mastered)},
        "plan": plan_view(d, book_id),
        "stock": {
            "review_needed": len(needs["review"]), "units_needed": len(needs["units"]), "pools_needed": len(needs["pools"]), "text_needed": len(needs["text"]),
            "job_id": active_prepare_job(d, book_id), "spent_today_usd": round(prepare_spend_today(d), 3), "auto": get_settings().prepare_auto,
        },
    }  # fmt: skip


@router.get("/today")
def today() -> dict:
    """Every book in progress (one whose text has been prepared for reading): its mode, what to
    read next (the next unit), what is waiting in Practice for it (its concepts and its cards), its
    plan and what is still to be prepared. Books with the most recent activity come first. Also what is
    waiting in all of Practice, cards outside any book included. The coming week's forecast is
    GET /api/practice/forecast."""
    d = db()
    when = now()
    rows = d.all(
        """SELECT b.*, (SELECT MAX(a.ts) FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.book_id = b.id) AS answered,
                  (SELECT MAX(u.read_at) FROM reader_units u WHERE u.book_id = b.id) AS read
           FROM books b WHERE EXISTS (SELECT 1 FROM chunks c JOIN chapters ch ON ch.id = c.chapter_id WHERE ch.book_id = b.id)
           ORDER BY b.id"""
    )
    rows.sort(key=lambda r: max(r["answered"] or "", r["read"] or "", r["created_at"] or ""), reverse=True)
    return {"day": local_day(when), "books": [_today_book(d, r, when) for r in rows], "practice": practice.counts(d, practice.Mix(), when)}


# ---------------------------------------------------------------- Practice


def mix_of(d, deck: list[int], book: list[int], chapter: list[int], tag: list[str], node: list[int]) -> practice.Mix:
    """A Practice scope from the query, every id checked."""
    for table, ids, what in (("books", book, "book"), ("chapters", chapter, "chapter"), ("decks", deck, "deck")):
        for i in ids:
            need(d.one(f"SELECT id FROM {table} WHERE id = ?", [i]), what)
    for i in node:
        need(d.one("SELECT id FROM nodes WHERE id = ? AND status = 'active'", [i]), "concept")
    return practice.Mix(tuple(deck), tuple(book), tuple(chapter), tuple(t for t in tag if t), tuple(node))


@router.get("/practice/next")
async def practice_next(
    request: Request, deck: list[int] = Query([]), book: list[int] = Query([]), chapter: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]),
) -> dict:  # fmt: skip
    """The next question in Practice, concept problem or card, within a scope: any union of decks,
    books, chapters, card tags (sections) and concepts; none is everything.
    {"next": {"kind": "item", "item", "context", "reason", "repeat", "node_id", "node_name",
    "chapter_id"} | {"kind": "card", "reason", "card"} | null, "counts": {...}, "book_id"}. Answer
    an item with POST /api/items/{id}/answer (passing `context`), a card with POST
    /api/cards/{id}/answer or /reveal; then ask again. See learner/practice.py for the order."""
    d = db()
    mix = mix_of(d, deck, book, chapter, tag, node)
    out = practice.next_entry(d, mix)
    whole = mix.whole_book()
    if out["next"] is None and out["counts"]["answered_today"] and whole is not None:
        # Practice has run out after some answers (as finishing a unit of reading does): the moment
        # to top up upcoming material in the background, within the day's budget.
        try:
            maybe_prepare(request, d, whole)
        except Exception as e:  # never let topping up break Practice
            log.warning("could not start the prepare job: %s", e)
    return {**out, "book_id": mix.one_book(d)}


@router.get("/practice/scopes")
def practice_scopes() -> dict:
    """What Practice can cover, with what is waiting in each: decks, and books with their chapters
    and card sections (learner/practice.py: scopes)."""
    return practice.scopes(db())


@router.get("/practice/forecast")
def practice_forecast(
    deck: list[int] = Query([]), book: list[int] = Query([]), chapter: list[int] = Query([]), tag: list[str] = Query([]), node: list[int] = Query([]),
    days: int = Query(7, ge=1, le=90),
) -> list[dict]:  # fmt: skip
    """How many concepts and cards fall due on each of the coming days, within a scope."""
    d = db()
    return practice.forecast(d, mix_of(d, deck, book, chapter, tag, node), days=days)


# ---------------------------------------------------------------- correcting the placement quiz


def _unknown_result(d, node_id: int) -> dict:
    return {"node": node_view(d, d.one("SELECT * FROM nodes WHERE id = ?", [node_id]))}


@router.delete("/concepts/{node_id}/mark-unknown")
def unmark_unknown(node_id: int) -> dict:
    """Take a "not known" mark back, while no lesson has taught the concept since: it stands
    again as the placement quiz (and any answers since) left it."""
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    if node_id not in lm.marked_unknown(d, n["book_id"]):
        raise HTTPException(409, "This concept is not marked as not known, or it has been taught since.")
    lm.unmark_unknown(d, node_id)
    return _unknown_result(d, node_id)


@router.post("/concepts/{node_id}/mark-unknown")
def mark_unknown(node_id: int) -> dict:
    """The placement quiz was wrong about this concept: the learner does not know it. Its
    estimate and review schedule are dropped, so it is taught as a new concept (and Practice stops
    serving it until then). Only for a concept the quiz placed and no lesson taught."""
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    if node_id not in lm.can_mark_unknown(d, node_id=node_id):
        raise HTTPException(409, "Only a concept the placement quiz placed, and that you have not been taught yet, can be marked as not known.")
    lm.mark_unknown(d, node_id)
    return _unknown_result(d, node_id)


# ---------------------------------------------------------------- measures


@router.get("/books/{book_id}/memory")
def memory(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    out = measures.memory_report(d, book_id)
    out["due_forecast"] = queue.due_forecast(d, book_id, days=14)
    return out


@router.get("/calibration")
def calibration(book_id: int | None = None) -> dict:
    return measures.calibration_ledger(db(), book_id)
