"""Measures of the learner and of the learner model.

  memory_report        retention curves, and how well the model's predicted recall matched what
                       happened (Stage 2's two measures).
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


def memory_report(db: DB, book_id: int, when: datetime | None = None) -> dict:
    rows = db.all(
        f"""SELECT correct, recall_pred, success_pred, elapsed_days FROM learner_events
            WHERE book_id = ? AND source IN {RETRIEVALS} AND credit >= 1 AND repeat = 0 AND correct IS NOT NULL""",
        [book_id],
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

    states = lm.states_for_book(db, book_id)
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
    graded = [r for r in rows if r["phase"] != "predict"]
    preds = [r for r in rows if r["phase"] == "predict"]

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

    fwhere, fargs = ("AND book_id = ?", [book_id]) if book_id else ("", [])
    forecasts = [
        {"daily_session_id": r["id"], "day": r["day"], "forecast": r["forecast"], "actual": r["actual"], "n_graded": r["n_graded"]}
        for r in db.all(f"SELECT * FROM daily_sessions WHERE status = 'done' AND forecast IS NOT NULL AND actual IS NOT NULL {fwhere} ORDER BY id", fargs)
    ]
    ferr = [f["forecast"] - f["actual"] for f in forecasts]
    return {
        "levels": by_level(graded),
        "n": len(graded),
        "brier": brier(graded),
        "overconfidence": offset(graded),
        "by_topic": by_topic,
        "trend": trend,
        "predictions": {"levels": by_level(preds), "n": len(preds), "brier": brier(preds)},
        "forecasts": forecasts,
        "forecast_bias": sum(ferr) / len(ferr) if ferr else None,  # > 0: you expect to do better than you do
        "forecast_mae": sum(abs(e) for e in ferr) / len(ferr) if ferr else None,
    }
