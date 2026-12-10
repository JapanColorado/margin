"""Which part of the book to read next, and what reading it records.

New material is met by reading the book's own text (pipeline/reader.py), one unit at a sitting,
in the book's order (Today's "Continue reading"). A unit is due when it introduces a concept on the learning frontier, so
sections whose concepts the placement quiz found known are passed over (they stay readable
from the chapter's contents). Short units that introduce no concept (a chapter's opening)
are read on the way to the unit they lead into.
"""

from __future__ import annotations

from typing import Any

from ..db import DB
from ..pipeline import reader
from ..util import now_iso
from . import model as lm


def _unit_stats(db: DB, unit_ids: list[int]) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for uid in unit_ids:
        # A stop is about a minute; a whole problem after a worked example about three; a faded
        # sequence (written before December 2026) about five.
        n = {r["kind"]: r["n"] for r in db.all("SELECT kind, COUNT(*) AS n FROM reader_stops WHERE unit_id = ? GROUP BY kind", [uid])}
        n_ladder, n_example = n.get("ladder", 0), n.get("example", 0)
        out[uid] = {"n_stops": sum(n.values()), "stop_load": sum(n.values()) + 2 * n_example + 4 * n_ladder}
    return out


def unit_summary(db: DB, u: Any, stats: dict | None = None) -> dict:
    st = stats or _unit_stats(db, [u["id"]])[u["id"]]
    return {
        "id": u["id"],
        "chapter_id": u["chapter_id"],
        "ord": u["ord"],
        "title": u["title"],
        "page_start": u["page_start"],
        "page_end": u["page_end"],
        "n_words": u["n_words"],
        "status": u["status"],
        "read_at": u["read_at"],
        "n_stops": st["n_stops"],
        "est_minutes": reader.unit_minutes(u["n_words"], st["stop_load"]),
    }


def new_nodes_of(db: DB, unit_id: int, g, states: dict[int, lm.State_]) -> list[int]:
    """The unit's concepts the learner has neither studied nor been found to know."""
    rows = db.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block, n.ord", [unit_id])
    return [r["node_id"] for r in rows if r["node_id"] in states and r["node_id"] not in g.excluded and not states[r["node_id"]].learned and g.nodes[r["node_id"]]["studied_at"] is None]


def next_units(
    db: DB, g, states: dict[int, lm.State_], learn_ids: list[int], *, path: set[int] | None = None, prefer_node: int | None = None,
    exclude_units: set[int] | None = None, budget_minutes: float = 30.0,
) -> list[dict]:
    """The reading for one session: the earliest unit of the book that introduces a learnable
    concept (on the plan's path if there is one), preceded by any unread opening units that
    fit. Each entry is a unit summary with `new_nodes`."""
    exclude_units = exclude_units or set()
    chapters: list[int] = []
    for nid in learn_ids:
        ch = g.nodes[nid]["chapter_id"]
        if ch not in chapters:
            chapters.append(ch)
    for ch in chapters[:4]:
        reader.ensure_units(db, ch)
    if not learn_ids:
        return []
    marks = ",".join("?" * len(learn_ids))
    rows = db.all(
        f"""SELECT a.node_id, u.id AS unit_id, u.ord AS u_ord, c.ord AS c_ord FROM reader_anchors a
            JOIN reader_units u ON u.id = a.unit_id JOIN chapters c ON c.id = u.chapter_id WHERE a.node_id IN ({marks})""",
        learn_ids,
    )
    rows = [r for r in rows if r["unit_id"] not in exclude_units]
    if not rows:
        return []
    preferred = next((r for r in rows if r["node_id"] == prefer_node), None) if prefer_node is not None else None
    target = preferred or min(rows, key=lambda r: (path is not None and r["node_id"] not in path, r["c_ord"], r["u_ord"]))
    unit = db.one("SELECT * FROM reader_units WHERE id = ?", [target["unit_id"]])
    picked = [unit]
    # Unread units just before it that introduce nothing (the chapter's opening, a bridge).
    spent = unit_summary(db, unit)["est_minutes"]
    for prev in db.all("SELECT * FROM reader_units WHERE chapter_id = ? AND ord < ? ORDER BY ord DESC", [unit["chapter_id"], unit["ord"]]):
        if prev["read_at"] is not None or prev["id"] in exclude_units or db.val("SELECT COUNT(*) FROM reader_anchors WHERE unit_id = ?", [prev["id"]], 0):
            break
        est = unit_summary(db, prev)["est_minutes"]
        if spent + est > budget_minutes:
            break
        picked.insert(0, prev)
        spent += est
    out = []
    for u in picked:
        out.append({**unit_summary(db, u), "new_nodes": new_nodes_of(db, u["id"], g, states)})
    return out


def mark_read(db: DB, unit_id: int, seconds: float = 0.0) -> None:
    """The learner has read a unit: its concepts count as studied (practice and reviews follow),
    and the time goes to them, or to the chapter when the unit introduces none. The chapter's last
    unread unit marks its reading complete (marking.complete_if_read)."""
    u = db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
    if u is None:
        return
    secs = max(0.0, min(float(seconds or 0.0), 4 * 3600))
    now = now_iso()
    db.run("UPDATE reader_units SET read_at = COALESCE(read_at, ?), read_seconds = read_seconds + ? WHERE id = ?", [now, secs, unit_id])
    nodes = [r["node_id"] for r in db.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active'", [unit_id])]
    for nid in nodes:
        db.run("UPDATE nodes SET studied_at = COALESCE(studied_at, ?), study_seconds = study_seconds + ? WHERE id = ?", [now, secs / len(nodes), nid])
    if secs > 0:
        db.run("UPDATE chapters SET study_seconds = study_seconds + ? WHERE id = ?", [secs, u["chapter_id"]])
    from .marking import complete_if_read

    with db.tx() as con:
        complete_if_read(con, [u["chapter_id"]])
