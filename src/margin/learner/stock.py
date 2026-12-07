"""What material is missing. The "prepare" job (pipeline/build.py) writes what the next sections
need just ahead of the reading (learner/ahead.py) and review stock for concepts coming due, so
that Read and Practice never wait on a model. A Flawed Apprentice episode or a transfer mission is written when the learner first
opens one from a concept (`open_material`), through a small job of its own."""

from __future__ import annotations

from datetime import datetime

from ..db import DB
from ..util import now as _now
from . import scheduler as sch

MAX_FAILED_TRIES = 4  # rejected attempts at a concept's apprentice episode (or mission) before it is given up


def needs(db: DB, book_id: int, when: datetime | None = None, start: int | None = None) -> dict[str, list[int]]:
    """What the prepare job should write: the material the next sections need (learner/ahead.py:
    "text", "units", "pools", "chapter"), and "review", fresh problems and recall prompts for
    concepts already met that come due with too few unseen problems left, and "formulas",
    concepts read whose formula card is still to be decided (pipeline/formulas.py). A plain
    chapter (all of a Read-only book's, an experiment's reading-only ones) needs nothing but text."""
    from ..pipeline import formulas
    from . import ahead

    out = ahead.needs(db, book_id, start)
    pools = set(out["pools"])
    out["review"] = [n for n in sch.stock_needs(db, book_id, when or _now())["review"] if n not in pools]  # a pool brings its review stock
    out["formulas"] = formulas.needed(db, book_id)
    return out


def anything_needed(db: DB, book_id: int, start: int | None = None) -> bool:
    return any(needs(db, book_id, start=start).values())


def has_practice(db: DB, node_id: int) -> bool:
    """The concept has verified practice problems: what the Flawed Apprentice and a mission need
    (the concept has been built, and its tempting wrong answer, if any, is known)."""
    return bool(db.val("SELECT 1 FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified' AND sealed = 0 LIMIT 1", [node_id]))


def material_state(db: DB, kind: str, node_id: int, fresh: bool = False) -> dict:
    """Where a concept's apprentice episode or mission stands: {"available", "ready_id", "job_id",
    "reason"}. `ready_id` is the one to open: the latest verified one (finished or not), or with
    `fresh` the latest verified one not yet started. Otherwise `job_id` is a job writing one now,
    or `available` is False with a `reason` when none can be had (or the caller may start a job)."""
    table = "apprentice_episodes" if kind == "apprentice" else "missions"
    rows = db.all(f"SELECT id, status, used_at FROM {table} WHERE node_id = ? ORDER BY id", [node_id])
    ready = next((r["id"] for r in reversed(rows) if r["status"] == "verified" and (not fresh or r["used_at"] is None)), None)
    job = db.one(
        "SELECT id FROM jobs WHERE kind = ? AND status IN ('queued', 'running', 'paused') AND json_extract(params, '$.node_id') = ? ORDER BY id DESC LIMIT 1",
        [kind, node_id],
    )
    out = {"available": True, "ready_id": ready, "job_id": job["id"] if job else None, "reason": None}
    if ready is not None or job is not None:
        return out
    if not has_practice(db, node_id):
        out.update(available=False, reason="This concept has no practice problems yet. They are written when its chapter is prepared.")
    elif sum(1 for r in rows if r["status"] == "rejected") >= MAX_FAILED_TRIES * (1 + sum(1 for r in rows if r["status"] == "verified")):
        out.update(available=False, reason="No more could be written for this concept that passed the checks.")
    return out
