"""Fitting the memory model to the learner's own reviews.

FSRS's 21 parameters (initial stabilities, how difficulty moves, how stability grows on a
success and falls on a lapse, the shape of the forgetting curve) start at py-fsrs's defaults,
which were fitted to many Anki users. With enough history of one's own, `fsrs.Optimizer`
(which needs PyTorch) fits them to it. Fitting is manual only: `crucible fit`, or the button on
the System page; a reset goes back to the defaults. Either way every node's history is then
replayed through the parameters now in use (`model.rebuild_node`), so stored stability,
difficulty and due dates are what a replay gives.

What the optimiser learns from is exactly what moves the memory model: each node is one "card"
(every surface of a node is a review of the same problem family), and its reviews are the
events `model.replay_rating` gives a rating to (practice, review, recall, presleep, micro,
mission and oral answers on surfaces not seen before), in timestamp order. Left out:

- sealed tests, which are measurement only and never move memory;
- implicit credit to prerequisites, which refreshes memory by a fraction without an observed
  outcome, so it has no rating to learn from;
- nodes whose memory began with the diagnostic clearing them (a provisional stability, not a
  first review): the optimiser can only start a card from a first rating, as fsrs-rs drops
  histories that do not begin with one.
"""

from __future__ import annotations

import importlib.util
import threading
from datetime import datetime, timezone

from fsrs import Rating

from ..db import DB
from ..util import now_iso, parse_iso
from . import model as lm

# py-fsrs's optimiser learns only from reviews a day or more after the card's previous one, and
# only from the first 64 reviews of each card. With fewer such reviews than one mini-batch (512)
# it does not fit at all and hands back the defaults; refusing below that, with the count, is
# clearer than a "fit" that changed nothing.
MIN_REVIEWS = 512
MAX_SEQ_LEN = 64

_running = threading.Lock()


class FitError(Exception):
    """A fit that cannot be done; the message says why, in words for the learner."""

    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


def _utc(ts: str) -> datetime:
    d = parse_iso(ts)
    return d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d.astimezone(timezone.utc)


def histories(db: DB) -> dict[int, list[tuple[datetime, int, int | None]]]:
    """{node id: [(when, rating, latency_ms), ...]} in timestamp order: every review that moves
    the memory model, for the nodes whose memory began with a review (see the module notes)."""
    from ..diagnostic.model import CLEARED

    out: dict[int, list[tuple[datetime, int, int | None]]] = {}
    seeded: set[int] = set()
    rows = db.all(
        """SELECT e.node_id, e.ts, e.source, e.correct, e.rating, e.repeat, e.latency_ms, e.p_after FROM learner_events e
           JOIN nodes n ON n.id = e.node_id WHERE e.source IN ('diagnostic', 'unknown', 'practice', 'review', 'recall', 'presleep', 'micro', 'mission', 'oral')
           ORDER BY e.ts, e.id"""
    )
    for r in rows:
        nid = r["node_id"]
        if r["source"] == "unknown":  # marked as not known: its memory starts again with the next review
            seeded.discard(nid)
            out.pop(nid, None)
            continue
        if nid in seeded:
            continue
        if r["source"] == "diagnostic":
            if nid not in out and r["p_after"] is not None and lm.clip(r["p_after"]) >= CLEARED:
                seeded.add(nid)
            continue
        rating = lm.replay_rating(r)
        if rating is not None:
            out.setdefault(nid, []).append((_utc(r["ts"]), rating, r["latency_ms"]))
    return out


def count_reviews(hist: dict[int, list[tuple[datetime, int, int | None]]]) -> int:
    """How many reviews the optimiser learns from: those a day or more after the card's
    previous review, among each card's first MAX_SEQ_LEN (as py-fsrs counts them)."""
    n = 0
    for revs in hist.values():
        revs = revs[:MAX_SEQ_LEN]
        n += sum(1 for a, b in zip(revs, revs[1:]) if (b[0] - a[0]).days > 0)
    return n


def review_logs(hist: dict[int, list[tuple[datetime, int, int | None]]]) -> list:
    from fsrs import ReviewLog

    return [ReviewLog(card_id=nid, rating=Rating(rating), review_datetime=when, review_duration=lat or None) for nid, revs in hist.items() for when, rating, lat in revs]


def optimizer_available() -> bool:
    """Whether the optimiser's dependencies are installed (without importing PyTorch, which is slow)."""
    return all(importlib.util.find_spec(m) is not None for m in ("torch", "pandas", "tqdm"))


def _optimise(logs: list) -> list[float]:
    try:
        from fsrs import Optimizer
    except ImportError as e:
        raise FitError(f"Fitting needs PyTorch, which fsrs's optimiser uses, and it is not installed ({e}). Run `pixi install` in the repository.", 503) from e
    w = Optimizer(logs).compute_optimal_parameters()
    if not w:
        raise FitError("The optimiser did not find parameters that fit these reviews; the current ones are kept.", 500)
    return [float(x) for x in w]


def status(db: DB) -> dict:
    hist = histories(db)
    rec = lm.fitted_parameters(db)
    return {
        "reviews": count_reviews(hist),
        "min_reviews": MIN_REVIEWS,
        "nodes": len(hist),
        "fitted": rec is not None,
        "fitted_at": rec.get("fitted_at") if rec else None,
        "fitted_reviews": rec.get("reviews") if rec else None,
        "parameters": list(lm.parameters(db)),
        "optimizer_available": optimizer_available(),
        "running": _running.locked(),
    }


def replay(db: DB) -> int:
    """Recompute every node's state from its event log with the parameters now in use."""
    ids = [r["node_id"] for r in db.all("SELECT DISTINCT e.node_id FROM learner_events e JOIN nodes n ON n.id = e.node_id ORDER BY e.node_id")]
    for nid in ids:
        lm.rebuild_node(db, nid)
    return len(ids)


def fit(db: DB, optimise=None) -> dict:
    """Fit FSRS's parameters to the learner's reviews, store them, and replay the history
    through them. Slow (seconds to minutes): call it off the event loop. `optimise(logs)`
    stands in for the optimiser in tests. Raises FitError with a readable message."""
    if not _running.acquire(blocking=False):
        raise FitError("A fit is already running.")
    try:
        hist = histories(db)
        n = count_reviews(hist)
        if n < MIN_REVIEWS:
            raise FitError(
                f"Not enough history to fit yet: {n} review{'' if n == 1 else 's'} so far, and a fit needs {MIN_REVIEWS}. "
                "Only reviews a day or more after the previous one on the same concept count. Until then the default parameters are the better bet."
            )
        w = (optimise or _optimise)(review_logs(hist))
        try:
            lm.valid_parameters(w)
        except ValueError as e:
            raise FitError(f"The optimiser returned unusable parameters ({e}); the current ones are kept.", 500) from e
        lm.use_parameters(db, {"parameters": list(w), "fitted_at": now_iso(), "reviews": n, "nodes": len(hist)})
        replayed = replay(db)
    finally:
        _running.release()
    return {**status(db), "replayed": replayed}


def reset(db: DB) -> dict:
    """Back to py-fsrs's default parameters, and replay the history through them."""
    if not _running.acquire(blocking=False):
        raise FitError("A fit is running; reset once it has finished.")
    try:
        lm.use_parameters(db, None)
        replayed = replay(db)
    finally:
        _running.release()
    return {**status(db), "replayed": replayed}
