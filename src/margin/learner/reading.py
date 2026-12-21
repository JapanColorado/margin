"""Reader units as summaries, the concepts a unit introduces, and what finishing a unit records
(`mark_read`).

Where "Continue reading" goes is not decided here but by learner/ahead.py (`next_place`, in the
order of reading the concept map gives).
"""

from __future__ import annotations

from datetime import datetime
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


def mark_read(db: DB, unit_id: int, seconds: float = 0.0, when: datetime | None = None) -> None:
    """The learner has read a unit: its concepts count as studied (practice and reviews follow),
    and the time goes to them, or to the chapter when the unit introduces none. The chapter's last
    unread unit marks its reading complete (marking.complete_if_read). `when`: read on the device
    without a connection, synced later (api/offline_read.py); the stamps are its time."""
    u = db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
    if u is None:
        return
    secs = max(0.0, min(float(seconds or 0.0), 4 * 3600))
    now = when.isoformat(timespec="seconds") if when else now_iso()
    db.run("UPDATE reader_units SET read_at = COALESCE(read_at, ?), read_seconds = read_seconds + ? WHERE id = ?", [now, secs, unit_id])
    nodes = [r["node_id"] for r in db.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active'", [unit_id])]
    for nid in nodes:
        db.run("UPDATE nodes SET studied_at = COALESCE(studied_at, ?), study_seconds = study_seconds + ? WHERE id = ?", [now, secs / len(nodes), nid])
    if secs > 0:
        db.run("UPDATE chapters SET study_seconds = study_seconds + ? WHERE id = ?", [secs, u["chapter_id"]])
    from .marking import complete_if_read

    with db.tx() as con:
        complete_if_read(con, [u["chapter_id"]], when)
