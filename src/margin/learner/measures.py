"""Measures of the learner and of the learner model.

  memory_report        retention curves, and how well the model's predicted recall matched what
                       happened (Stage 2's two measures), for one book or every Study book.
  reading_report       sections read and time spent, by book and chapter (Stats).
  calibration_ledger   the learner's own calibration: confidence taps as probabilities, Brier
                       score per topic and over time, and session score forecasts (Stage 3).
"""

from __future__ import annotations

import math
from datetime import datetime

from ..config import get_settings
from ..db import DB
from ..util import parse_iso, wilson
from . import model as lm

ELAPSED_BINS = [(0, 1), (1, 3), (3, 7), (7, 14), (14, 30), (30, 90), (90, 10_000)]
PRED_BINS = [(0.0, 0.5), (0.5, 0.6), (0.6, 0.7), (0.7, 0.8), (0.8, 0.9), (0.9, 1.0001)]
RETRIEVALS = "('practice', 'review', 'recall', 'presleep', 'micro', 'mission', 'oral')"


def _brier(pairs: list[tuple[float, float]]) -> float | None:
    return sum((p - y) ** 2 for p, y in pairs) / len(pairs) if pairs else None


def _log_loss(pairs: list[tuple[float, float]]) -> float | None:
    if not pairs:
        return None
    eps = 1e-6
    return -sum(y * math.log(max(eps, p)) + (1 - y) * math.log(max(eps, 1 - p)) for p, y in pairs) / len(pairs)


def _study_book_ids(db: DB, book_id: int | None) -> list[int]:
    if book_id is not None:
        return [book_id]
    return [r["id"] for r in db.all("SELECT id FROM books WHERE mode != 'read' ORDER BY id")]


def memory_report(db: DB, book_id: int | None, when: datetime | None = None) -> dict:
    """One book's, or (book_id None) every Study book's together."""
    books = _study_book_ids(db, book_id)
    marks = ",".join("?" * len(books)) or "NULL"
    rows = db.all(
        f"""SELECT correct, recall_pred, success_pred, elapsed_days FROM learner_events
            WHERE book_id IN ({marks}) AND source IN {RETRIEVALS} AND credit >= 1 AND repeat = 0 AND correct IS NOT NULL""",
        books,
    )
    obs = [(r, 1.0 if r["correct"] >= lm.PASS_SCORE else 0.0) for r in rows]

    # Retention: reviews of something already in memory, by how long it had been.
    reviews = [(r, y) for r, y in obs if r["recall_pred"] is not None and r["elapsed_days"] is not None]
    curve = []
    for lo, hi in ELAPSED_BINS:
        inside = [(r, y) for r, y in reviews if lo <= r["elapsed_days"] < hi]
        if not inside:
            continue
        n = len(inside)
        k = sum(y for _, y in inside)
        ci = wilson(int(k), n)
        curve.append(
            {
                "days_lo": lo, "days_hi": None if hi >= 10_000 else hi, "n": n, "recalled": k / n, "ci_low": ci[0], "ci_high": ci[1],
                "predicted_recall": sum(r["recall_pred"] for r, _ in inside) / n,
                "predicted_success": sum(r["success_pred"] or 0 for r, _ in inside) / n,
            }
        )

    # Calibration of the model: predicted probability of a correct answer against outcomes.
    pairs = [(float(r["success_pred"]), y) for r, y in obs if r["success_pred"] is not None]
    bins = []
    for lo, hi in PRED_BINS:
        inside = [(p, y) for p, y in pairs if lo <= p < hi]
        if inside:
            n = len(inside)
            k = sum(y for _, y in inside)
            ci = wilson(int(k), n)
            bins.append({"p_lo": lo, "p_hi": min(1.0, hi), "n": n, "predicted": sum(p for p, _ in inside) / n, "observed": k / n, "ci_low": ci[0], "ci_high": ci[1]})
    base = sum(y for _, y in pairs) / len(pairs) if pairs else None
    brier = _brier(pairs)
    brier_base = _brier([(base, y) for _, y in pairs]) if pairs else None

    states = {nid: st for b in books for nid, st in lm.states_for_book(db, b).items()}
    when = when or lm._now()
    weather: dict[str, int] = {"fog": 0, "clear": 0, "cloudy": 0, "rain": 0, "storm": 0}
    for st in states.values():
        weather[lm.weather(st.recall(when))] += 1
    return {
        "n_reviews": len(reviews),
        "retention_curve": curve,
        "model_calibration": {
            "n": len(pairs),
            "bins": bins,
            "brier": brier,
            "brier_baseline": brier_base,  # always predicting the overall success rate
            "skill": None if not brier_base else 1 - brier / brier_base,
            "log_loss": _log_loss(pairs),
            "mean_predicted": sum(p for p, _ in pairs) / len(pairs) if pairs else None,
            "mean_observed": base,
        },
        "weather": weather,
        "n_learned": sum(1 for st in states.values() if st.learned),
        "n_mastered": sum(1 for st in states.values() if st.mastered),
        "n_transfer_verified": sum(1 for st in states.values() if st.transfer_verified_at),
        "n_nodes": len(states),
        "target_retention": get_settings().target_retention,
    }


def reading_report(db: DB, book_id: int | None = None) -> dict:
    """Sections read and time spent (chapters.study_seconds: reading, and time on a chapter's
    concepts), by book and chapter; only chapters with something read or timed, and (for every
    book) only books with any. {"books": [{book_id, title, mode, sections, sections_read, seconds,
    last_read_at, chapters: [{chapter_id, number, title, sections, sections_read, seconds,
    completed_at}]}]}"""
    where, args = ("WHERE id = ?", [book_id]) if book_id is not None else ("", [])
    out = []
    for b in db.all(f"SELECT id, title, mode FROM books {where} ORDER BY id", args):
        chapters = db.all(
            """SELECT c.id, c.number, c.title, c.study_seconds, c.study_completed_at,
                      COUNT(u.id) AS sections, COALESCE(SUM(u.read_at IS NOT NULL), 0) AS sections_read, MAX(u.read_at) AS last_read
               FROM chapters c LEFT JOIN reader_units u ON u.chapter_id = c.id WHERE c.book_id = ? GROUP BY c.id ORDER BY c.ord, c.id""",
            [b["id"]],
        )
        rows = [c for c in chapters if c["sections_read"] or (c["study_seconds"] or 0) >= 1]
        if not rows and book_id is None:
            continue
        out.append(
            {
                "book_id": b["id"], "title": b["title"], "mode": b["mode"],
                "sections": sum(c["sections"] for c in chapters), "sections_read": sum(c["sections_read"] for c in chapters),
                "seconds": round(sum(c["study_seconds"] or 0 for c in chapters)),
                "last_read_at": max((c["last_read"] for c in chapters if c["last_read"]), default=None),
                "chapters": [
                    {
                        "chapter_id": c["id"], "number": c["number"], "title": c["title"], "sections": c["sections"], "sections_read": c["sections_read"],
                        "seconds": round(c["study_seconds"] or 0), "completed_at": c["study_completed_at"],
                    }
                    for c in rows
                ],
            }
        )  # fmt: skip
    out.sort(key=lambda b: b["last_read_at"] or "", reverse=True)
    return {"books": out}


# ------------------------------------------------------------------ the learner's own calibration


def calibration_ledger(db: DB, book_id: int | None = None) -> dict:
    levels = get_settings().calibration_levels
    where, args = ("AND i.book_id = ?", [book_id]) if book_id else ("", [])
    rows = db.all(
        f"""SELECT a.confidence, a.correct, a.score, a.phase, a.ts, i.chapter_id, i.role, c.title AS chapter_title, c.number AS chapter_number
            FROM attempts a JOIN items i ON i.id = a.item_id JOIN chapters c ON c.id = i.chapter_id
            WHERE a.confidence IN (1, 2, 3) AND a.correct IS NOT NULL AND a.pending = 0 {where} ORDER BY a.id""",
        args,
    )
    graded = [r for r in rows if r["phase"] != "predict"]  # predictions on simulations (no longer offered) are left out

    def by_level(rs) -> list[dict]:
        out = []
        for lv in (1, 2, 3):
            inside = [r for r in rs if r["confidence"] == lv]
            n = len(inside)
            k = sum(1 for r in inside if r["correct"])
            lo, hi = wilson(k, n)
            out.append({"level": lv, "stated": levels[lv - 1], "n": n, "observed": k / n if n else None, "ci_low": lo, "ci_high": hi})
        return out

    def brier(rs) -> float | None:
        return _brier([(levels[r["confidence"] - 1], 1.0 if r["correct"] else 0.0) for r in rs])

    def offset(rs) -> float | None:  # > 0: overconfident
        return sum(levels[r["confidence"] - 1] - (1.0 if r["correct"] else 0.0) for r in rs) / len(rs) if rs else None

    topics: dict[int, list] = {}
    for r in graded:
        topics.setdefault(r["chapter_id"], []).append(r)
    by_topic = [
        {"chapter_id": cid, "title": rs[0]["chapter_title"], "number": rs[0]["chapter_number"], "n": len(rs), "brier": brier(rs), "overconfidence": offset(rs), "accuracy": sum(1 for r in rs if r["correct"]) / len(rs)}
        for cid, rs in topics.items()
    ]
    by_topic.sort(key=lambda t: -(t["overconfidence"] or 0))

    weeks: dict[str, list] = {}
    for r in graded:
        d = parse_iso(r["ts"]).date()
        iso = d.isocalendar()
        weeks.setdefault(f"{iso.year}-W{iso.week:02d}", []).append(r)
    trend = [{"week": w, "n": len(rs), "brier": brier(rs), "overconfidence": offset(rs)} for w, rs in sorted(weeks.items())]

    return {
        "levels": by_level(graded),
        "n": len(graded),
        "brier": brier(graded),
        "overconfidence": offset(graded),
        "by_topic": by_topic,
        "trend": trend,
    }
