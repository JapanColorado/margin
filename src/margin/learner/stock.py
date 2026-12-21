"""What material is missing. The "prepare" job (pipeline/build.py) writes what the next sections
need just ahead of the reading (learner/ahead.py) and review stock for concepts coming due, so
that Read and Practice never wait on a model."""

from __future__ import annotations

from datetime import datetime

from ..db import DB
from ..util import now as _now
from . import scheduler as sch


def needs(db: DB, book_id: int, when: datetime | None = None, start: int | None = None, n: int | None = None) -> dict[str, list[int]]:
    """What the prepare job should write: the material the next sections need (learner/ahead.py:
    "text", "units", "pools", "chapter"), and "review", fresh problems and recall prompts for
    concepts already met that come due with too few unseen problems left, and "formulas",
    concepts read whose formula card is still to be decided (pipeline/formulas.py). A plain
    chapter (all of a Read-only book's) needs nothing but text."""
    from ..pipeline import formulas
    from . import ahead

    out = ahead.needs(db, book_id, start, n)
    pools = set(out["pools"])
    out["review"] = [n for n in sch.stock_needs(db, book_id, when or _now())["review"] if n not in pools]  # a pool brings its review stock
    out["formulas"] = formulas.needed(db, book_id)
    return out


def anything_needed(db: DB, book_id: int, start: int | None = None, n: int | None = None) -> bool:
    return any(needs(db, book_id, start=start, n=n).values())
