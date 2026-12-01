"""The Director: composes one session across chapters, ahead of time.

    forecast -> warm recall -> read the next unit of the book, with its stops -> argue (Flawed
    Apprentice, or the time-matched self-explanation of the control arm) -> interleaved
    practice -> transfer mission -> oral explanation -> close

Everything is chosen from material that already exists and has been verified, so a composed
session needs no model call to start, and can be cached on the phone.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from ..config import get_settings
from ..db import DB
from ..util import jload, parse_iso
from ..util import now as _now
from . import model as lm
from . import plan as plan_mod
from . import reading
from . import scheduler as sch

APPRENTICE_MIN = 8.0
MISSION_MIN = 6.0
ORAL_MIN = 3.0
MAX_NEW_PROBLEMS = 6  # practice problems on the concepts just read, over all of them


def _title(row, fallback: str) -> str:
    return jload(row["payload"], {}).get("title") or fallback


def compose(
    db: DB, book_id: int, *, minutes: int, light: bool = False, prefer_node: int | None = None, when: datetime | None = None,
    exclude_items: set[int] | None = None, assume_learned: set[int] | None = None, exclude_units: set[int] | None = None,
) -> dict:
    """Returns {"blocks": [...], "needs": {...}}. Each block has type, title, est_minutes, done.

    `exclude_items` and `assume_learned` let a second session be composed before the first has
    been done (the phone caches two): it leaves out what the first uses (`exclude_units`: the
    units it reads) and supposes the first one's new concepts were learned."""
    when = when or _now()
    s = get_settings()
    g = sch.load_graph(db, book_id)
    states = lm.states_for_book(db, book_id)
    for nid in assume_learned or ():
        if nid in states and not states[nid].learned:
            states[nid].placed = False  # supposed studied in the first session
            states[nid].p = lm.LEARNED + 0.05
            states[nid].stability, states[nid].difficulty, states[nid].last_review_at = lm.first_stability(), 5.0, when - timedelta(days=1)
    path = plan_mod.path_set(db, book_id, g)
    cands = sch.candidates(db, book_id, when, path, g, states, assume_studied=assume_learned)
    pool = sch.unseen_items(db, book_id, ("variant", "recall", "oral"))
    c_min, r_min = sch.concept_minutes(db, book_id), sch.review_minutes(db)
    used: set[int] = set(exclude_items or ())
    blocks: list[dict] = [{"type": "forecast", "title": "Forecast your score", "est_minutes": 0.3, "done": False}]
    spent = 0.0
    name = lambda nid: g.nodes[nid]["name"]  # noqa: E731

    def retrieval(nid: int, reason: str, roles: tuple[str, ...] = ("variant", "recall")) -> dict | None:
        item, repeat = sch.pick_item(db, nid, states[nid], when, pool.get(nid), used, roles)
        if item is None:
            return None
        used.add(item["id"])
        return {"item_id": item["id"], "node_id": nid, "node_name": name(nid), "kind": item["kind"], "role": item["role"], "repeat": repeat, "reason": reason, "done": False}

    # ---- warm recall: the most valuable due reviews, and "prove it" pairs for borderline nodes
    due = [c for c in cands if c.kind == "review" and c.due]
    prove = [c for c in cands if c.kind == "prove"]
    n_warm = s.warm_recall if not light else max(s.warm_recall, 5)
    picked: list[tuple[int, str]] = [(c.node_id, c.reason) for c in due[:n_warm]]
    for c in prove[: max(0, (n_warm - len(picked)) // 2)]:
        picked += [(c.node_id, "prove"), (c.node_id, "prove")]
    reasons = dict(picked)
    counts: dict[int, int] = {}
    for nid, _ in picked:
        counts[nid] = counts.get(nid, 0) + 1
    order = sch.interleave(g, [nid for nid, k in counts.items() for _ in range(k)])
    warm = [r for r in (retrieval(nid, reasons[nid]) for nid in order) if r is not None]
    if warm:
        blocks.append({"type": "recall", "title": "Warm recall", "est_minutes": round(len(warm) * r_min, 1), "items": warm, "done": False})
        spent += len(warm) * r_min
    later_reviews = [c for c in due[n_warm:]]

    # ---- new material: the next unit of the book, read in the app
    learn = [c for c in cands if c.kind == "learn" and c.ready]
    reads: list[dict] = []
    if not light and minutes >= 10:
        reads = reading.next_units(db, g, states, [c.node_id for c in learn], path=path, prefer_node=prefer_node, exclude_units=exclude_units, budget_minutes=0.6 * minutes)
    new_nodes: list[int] = [nid for u in reads for nid in u["new_nodes"]]

    # ---- the "argue" block: one per session, for a node whose arm's material is ready
    argue: dict | None = None
    if not light and minutes >= 25:
        recent = [
            r["node_id"]
            for r in db.all(
                """SELECT n.id AS node_id FROM nodes n LEFT JOIN ab_assignments a ON a.node_id = n.id AND a.experiment = 'apprentice'
                   WHERE n.book_id = ? AND n.status = 'active' AND n.studied_at IS NOT NULL AND (a.exposed_at IS NULL)
                   ORDER BY n.studied_at DESC LIMIT 12""",
                [book_id],
            )
            if r["node_id"] not in g.excluded
        ]
        for nid in new_nodes + recent:
            arm = sch.ab_arm(db, nid)
            if arm == "apprentice":
                ep = db.one("SELECT id FROM apprentice_episodes WHERE node_id = ? AND status = 'verified' AND used_at IS NULL ORDER BY id LIMIT 1", [nid])
                if ep:
                    argue = {"type": "apprentice", "title": "Flawed Apprentice", "node_id": nid, "node_name": name(nid), "episode_id": ep["id"], "est_minutes": APPRENTICE_MIN, "done": False}
                    break
            else:
                # Explaining the tempting answer away needs a prediction to have been made: the
                # simulation is offered during the reading, so this comes in a later session.
                sc = db.one(
                    """SELECT i.id FROM items i WHERE i.node_id = ? AND i.role = 'prediction' AND i.status = 'verified'
                       AND EXISTS (SELECT 1 FROM attempts a WHERE a.item_id = i.id AND a.phase = 'predict') ORDER BY i.id LIMIT 1""",
                    [nid],
                )
                if sc:
                    argue = {"type": "self_explain", "title": "Explain it yourself", "node_id": nid, "node_name": name(nid), "item_id": sc["id"], "est_minutes": APPRENTICE_MIN, "done": False}
                    break

    for u in reads:
        blocks.append(
            {
                "type": "read", "title": "Read", "unit_id": u["id"], "unit_title": u["title"], "chapter_id": u["chapter_id"], "node_ids": u["new_nodes"],
                "node_names": [name(nid) for nid in u["new_nodes"]], "est_minutes": u["est_minutes"], "done": False,
            }
        )
        spent += u["est_minutes"]
    if argue is not None:
        blocks.append(argue)
        spent += APPRENTICE_MIN

    # ---- interleaved practice: each new concept's own problems, with reviews between them
    practice: list[dict] = []
    review_iter = iter(sch.interleave(g, [c.node_id for c in later_reviews]))
    review_reason = {c.node_id: c.reason for c in later_reviews}
    per_node = max(1, min(s.variants_per_concept, MAX_NEW_PROBLEMS // max(1, len(new_nodes))))  # a unit may introduce several concepts
    for nid in new_nodes:
        own = [r for r in pool.get(nid, {}).get("variant", []) if r["id"] not in used][:per_node]
        for k, r in enumerate(own):
            used.add(r["id"])
            practice.append({"item_id": r["id"], "node_id": nid, "node_name": name(nid), "kind": r["kind"], "role": r["role"], "repeat": False, "reason": "new", "done": False})
            # Never interleave on first exposure: a review is slotted in only after the first problem.
            if k >= 0 and spent + (len(practice) + 1) * r_min <= minutes:
                # Prefer a node this one is confused with, if it has been studied before.
                rel = next((x for x in g.related.get(nid, ()) if x not in new_nodes and x not in g.excluded and states[x].stability is not None and x not in {p["node_id"] for p in practice}), None)
                pick = rel if rel is not None else next(review_iter, None)
                if pick is not None:
                    it = retrieval(pick, "contrast" if rel is not None else review_reason.get(pick, "due"))
                    if it is not None:
                        practice.append(it)
    while spent + (len(practice) + 1) * r_min <= minutes:
        pick = next(review_iter, None)
        if pick is None:
            break
        it = retrieval(pick, review_reason.get(pick, "due"))
        if it is not None:
            practice.append(it)
    if practice:
        blocks.append({"type": "practice", "title": "Practice", "est_minutes": round(len(practice) * r_min, 1), "items": practice, "done": False})
        spent += len(practice) * r_min

    # ---- transfer mission
    if light or minutes >= 30:
        m = _mission(db, book_id, g, states, when)
        if m is not None:
            blocks.append({"type": "mission", "title": "Transfer mission", "mission_id": m["id"], "node_id": m["node_id"], "node_name": name(m["node_id"]), "est_minutes": MISSION_MIN, "done": False})
            spent += MISSION_MIN

    # ---- oral explanation
    if not light and minutes >= 40:
        cand = [(nid, v["oral"][0]) for nid, v in pool.items() if v.get("oral") and nid not in g.excluded and states[nid].learned and nid not in new_nodes]
        if cand:
            nid, item = min(cand, key=lambda x: states[x[0]].recall(when) or 1.0)
            blocks.append({"type": "oral", "title": "Explain aloud", "item_id": item["id"], "node_id": nid, "node_name": name(nid), "est_minutes": ORAL_MIN, "done": False})
            spent += ORAL_MIN

    blocks.append({"type": "close", "title": "Close", "est_minutes": 1.0, "done": False})
    needs = sch.stock_needs(db, book_id, when)
    blocked = [c.node_id for c in cands if c.kind == "learn" and not c.ready][:3]
    return {"blocks": blocks, "est_minutes": round(spent + 1.3, 1), "needs": needs, "waiting_for_material": blocked}


def _mission(db: DB, book_id: int, g: sch.Graph, states: dict[int, lm.State_], when: datetime) -> Any | None:
    rows = db.all("SELECT id, node_id FROM missions WHERE book_id = ? AND status = 'verified' AND used_at IS NULL ORDER BY id", [book_id])
    ok = [r for r in rows if r["node_id"] in states and r["node_id"] not in g.excluded and states[r["node_id"]].learned]
    if not ok:
        return None

    def age(r) -> float:
        first = states[r["node_id"]].first_studied_at
        return (when - parse_iso(first)).total_seconds() if first else 0.0

    # Transfer is better tested after a delay: prefer a node first studied at least a day ago.
    aged = [r for r in ok if age(r) >= 86400]
    return max(aged or ok, key=age)


def due_forecast(db: DB, book_id: int, when: datetime | None = None, days: int = 14) -> list[dict]:
    """How many nodes fall due on each of the next `days` days (today includes the overdue)."""
    when = when or _now()
    g = sch.load_graph(db, book_id)
    out = []
    dues = [st.due_at for nid, st in lm.states_for_book(db, book_id).items() if st.due_at is not None and nid not in g.excluded]
    for d in range(days):
        lo, hi = when + timedelta(days=d), when + timedelta(days=d + 1)
        n = sum(1 for x in dues if (x < hi if d == 0 else lo <= x < hi))
        out.append({"date": lo.date().isoformat(), "n_due": n})
    return out
