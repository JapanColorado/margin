"""What material the next few sessions will need that does not exist yet. The "prepare" job
(pipeline/build.py) writes it, so that a session never waits on a model."""

from __future__ import annotations

from datetime import datetime

from ..db import DB
from ..util import now as _now
from . import model as lm
from . import plan as plan_mod
from . import scheduler as sch

MAX_APPRENTICE = 4
MAX_MISSIONS = 2
MAX_FAILED_TRIES = 2


def needs(db: DB, book_id: int, when: datetime | None = None) -> dict[str, list[int]]:
    """Node ids by kind of material: review (fresh problems, recall and oral prompts, one-tap
    questions), study (a simulation and practice problems), read (a chapter's reading to lay
    out), apprentice (an episode) or explain (a prompt), by the node's arm of the in-app A/B,
    and mission (a pair)."""
    when = when or _now()
    out = sch.stock_needs(db, book_id, when)
    g = sch.load_graph(db, book_id)
    states = lm.states_for_book(db, book_id)
    cands = sch.candidates(db, book_id, when, plan_mod.path_set(db, book_id, g), g, states)
    has_scenario = {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM items WHERE book_id = ? AND role = 'prediction' AND status = 'verified'", [book_id])}

    # The "argue" material, for nodes that are about to be, or have just been, studied: an
    # apprentice episode or an explain-it-yourself prompt, by the node's arm. Both arms are
    # held to the same conditions, so which nodes get exposed does not depend on the arm.
    upcoming = [c.node_id for c in cands if c.kind == "learn"][:3]
    recent = [r["id"] for r in db.all("SELECT id FROM nodes WHERE book_id = ? AND status = 'active' AND studied_at IS NOT NULL ORDER BY studied_at DESC LIMIT 8", [book_id])]
    apprentice: list[int] = []
    explain: list[int] = []
    for nid in upcoming + recent:
        if nid in g.excluded or nid not in has_scenario or nid in apprentice or nid in explain:
            continue
        if db.val("SELECT exposed_at FROM ab_assignments WHERE experiment = 'apprentice' AND node_id = ?", [nid]) is not None:
            continue
        if sch.ab_arm(db, nid) == "apprentice":
            rows = db.all("SELECT status, used_at FROM apprentice_episodes WHERE node_id = ?", [nid])
            ready = any(r["status"] == "verified" and r["used_at"] is None for r in rows)
        else:
            rows = db.all("SELECT i.status, (SELECT MIN(a.ts) FROM attempts a WHERE a.item_id = i.id) AS used_at FROM items i WHERE i.node_id = ? AND i.role = 'explain'", [nid])
            ready = any(r["status"] == "verified" and r["used_at"] is None for r in rows)
        if ready or sum(1 for r in rows if r["status"] == "rejected") >= MAX_FAILED_TRIES:
            continue
        (apprentice if sch.ab_arm(db, nid) == "apprentice" else explain).append(nid)
    out["apprentice"] = apprentice[:MAX_APPRENTICE]
    out["explain"] = explain[:MAX_APPRENTICE]

    # Missions: one pair per learned node, oldest first.
    with_mission = {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM missions WHERE book_id = ?", [book_id])}
    learned = [(st.first_studied_at, nid) for nid, st in states.items() if st.learned and st.first_studied_at and nid not in g.excluded and nid not in with_mission]
    out["mission"] = [nid for _, nid in sorted(learned)[:MAX_MISSIONS]]
    return out


def anything_needed(db: DB, book_id: int) -> bool:
    return any(needs(db, book_id).values())
