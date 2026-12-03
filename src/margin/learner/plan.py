"""The plan: goal nodes, the path to them through the prerequisite graph, a daily time
budget, and a forecast completion date that is recomputed from the learner's own pace."""

from __future__ import annotations

import heapq
import math
from datetime import datetime, timedelta

from ..config import get_settings
from ..db import DB
from ..util import jdump, jload, now_iso, parse_iso
from ..util import now as _now
from . import model as lm
from . import scheduler as sch

AVG_EARLY_INTERVAL_DAYS = 8.0  # typical gap between reviews of a node in its first weeks
MAX_REVIEW_SHARE = 0.6


def get_plan(db: DB, book_id: int) -> dict:
    """The stored plan, or the defaults (goal: the whole book) when none has been set."""
    s = get_settings()
    row = db.one("SELECT * FROM plans WHERE book_id = ?", [book_id])
    if row is None:
        return {"book_id": book_id, "goal_chapter_ids": [], "goal_node_ids": [], "daily_minutes": s.session_minutes, "days_per_week": s.days_per_week, "exam_date": None, "is_default": True}
    return {
        "book_id": book_id,
        "goal_chapter_ids": jload(row["goal_chapter_ids"], []),
        "goal_node_ids": jload(row["goal_node_ids"], []),
        "daily_minutes": row["daily_minutes"],
        "days_per_week": row["days_per_week"],
        "exam_date": row["exam_date"],
        "is_default": False,
    }


def set_plan(db: DB, book_id: int, *, goal_chapter_ids: list[int], goal_node_ids: list[int], daily_minutes: int, days_per_week: int, exam_date: str | None) -> None:
    db.run(
        """INSERT INTO plans (book_id, goal_chapter_ids, goal_node_ids, daily_minutes, days_per_week, exam_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_id) DO UPDATE SET goal_chapter_ids = excluded.goal_chapter_ids, goal_node_ids = excluded.goal_node_ids,
               daily_minutes = excluded.daily_minutes, days_per_week = excluded.days_per_week, exam_date = excluded.exam_date,
               updated_at = excluded.updated_at""",
        [book_id, jdump(goal_chapter_ids), jdump(goal_node_ids), daily_minutes, days_per_week, exam_date, now_iso(), now_iso()],
    )


def path_nodes(db: DB, book_id: int, g: sch.Graph | None = None) -> list[int] | None:
    """The goal nodes and everything they rest on, in an order that respects prerequisites.
    None when no goal is set (the whole book is the goal)."""
    plan = get_plan(db, book_id)
    if not plan["goal_chapter_ids"] and not plan["goal_node_ids"]:
        return None
    g = g or sch.load_graph(db, book_id)
    goal_ch = set(plan["goal_chapter_ids"])
    goals = {i for i, n in g.nodes.items() if n["chapter_id"] in goal_ch} | {i for i in plan["goal_node_ids"] if i in g.nodes}
    need, todo = set(goals), list(goals)
    while todo:
        for p, _ in g.parents[todo.pop()]:
            if p not in need:
                need.add(p)
                todo.append(p)
    return topological(g, need)


def path_set(db: DB, book_id: int, g: sch.Graph | None = None) -> set[int] | None:
    p = path_nodes(db, book_id, g)
    return None if p is None else set(p)


def topological(g: sch.Graph, subset: set[int]) -> list[int]:
    """Prerequisites first; ties broken by book order."""
    pos = {nid: i for i, nid in enumerate(g.order)}
    indeg = {n: sum(1 for p, _ in g.parents[n] if p in subset) for n in subset}
    heap = [(pos[n], n) for n in subset if indeg[n] == 0]
    heapq.heapify(heap)
    out: list[int] = []
    while heap:
        _, n = heapq.heappop(heap)
        out.append(n)
        for c in g.children[n]:
            if c in subset:
                indeg[c] -= 1
                if indeg[c] == 0:
                    heapq.heappush(heap, (pos[c], c))
    out += sorted((n for n in subset if n not in set(out)), key=lambda n: pos[n])  # a cycle slipped through
    return out


def forecast(db: DB, book_id: int, when: datetime | None = None, g: sch.Graph | None = None, states: dict[int, lm.State_] | None = None) -> dict:
    """How far along the path the learner is and when, at their measured pace, they finish it.

    New material: (nodes left) x (their median minutes per concept). Reviews take a share of
    every session: the current load from the memory model (each remembered node comes back
    once per interval) plus the load the remaining nodes will add while they are young."""
    when = when or _now()
    s = get_settings()
    g = g or sch.load_graph(db, book_id)
    states = states or lm.states_for_book(db, book_id)
    plan = get_plan(db, book_id)
    path = path_nodes(db, book_id, g)
    ids = [n for n in (path if path is not None else g.order) if n not in g.excluded]
    remaining = [n for n in ids if not states[n].learned]
    n_mastered = sum(1 for n in ids if states[n].mastered)
    c_min, r_min = sch.concept_minutes(db, book_id), sch.review_minutes(db)
    per_week = max(1, min(7, plan["days_per_week"]))
    daily = max(5, plan["daily_minutes"])

    reviews_per_day = sum(
        1.0 / max(1.0, lm.interval_days(st.stability, s.target_retention))
        for n, st in states.items()
        if st.stability is not None and n not in g.excluded
    )
    reviews_per_day += 0.5 * len(remaining) / AVG_EARLY_INTERVAL_DAYS  # averaged over the learning period
    review_per_session = min(MAX_REVIEW_SHARE * daily, reviews_per_day * r_min * 7 / per_week)
    capacity = max(1.0, daily - review_per_session)
    minutes_left = len(remaining) * c_min
    sessions_left = math.ceil(minutes_left / capacity) if remaining else 0
    date = (when + timedelta(days=sessions_left * 7 / per_week)).date().isoformat() if remaining else None
    on_track = None
    if plan["exam_date"] and remaining:
        try:
            on_track = date <= parse_iso(plan["exam_date"]).date().isoformat()
        except ValueError:
            on_track = None
    return {
        "n_path": len(ids),
        "n_learned": len(ids) - len(remaining),
        "n_mastered": n_mastered,
        "n_remaining": len(remaining),
        "minutes_per_concept": round(c_min, 1),
        "minutes_left": round(minutes_left),
        "review_minutes_per_session": round(review_per_session, 1),
        "sessions_left": sessions_left,
        "date": date,
        "on_track": on_track,
    }
