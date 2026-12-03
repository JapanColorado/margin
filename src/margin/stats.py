"""Statistics on cards (Study Reader's stats.py): what was practiced and how well, what is coming
due, and how the cards' memory states are spread, for every card, a deck with the decks under it,
or a book's cards. JSON-ready for the Stats page (GET /api/cards/stats). Concepts can join later.
Days roll over at 4 am in the learner's time zone, as for practice (cards/schedule.py)."""

from __future__ import annotations

from datetime import date, timedelta

from .cards import schedule
from .cards.store import EVERYTHING, Scope, clock
from .db import DB

MATURE_DAYS = 21  # Anki's line between young and mature (learned) cards
FORECAST_DAYS = 30
RECENT_DAYS = 30
CALENDAR_DAYS = 365
RETENTION_PERIODS = (("today", 1), ("week", 7), ("month", 30), ("year", 365))

# (label, upper bound in days) for intervals and stabilities; the last bucket is open-ended.
DAY_BUCKETS = (
    ("< 1d", 1), ("1–2d", 3), ("3–6d", 7), ("1–2w", 14), ("2–4w", 28), ("1–3mo", 91),
    ("3–6mo", 182), ("6–12mo", 365), ("1–2y", 730), ("2y+", float("inf")),
)  # fmt: skip
RETRIEVABILITY_BUCKETS = (
    ("< 50%", 0.5), ("50–70%", 0.7), ("70–80%", 0.8), ("80–85%", 0.85), ("85–90%", 0.9), ("90–95%", 0.95), ("95–100%", 1.01),
)  # fmt: skip


def _bucket(value: float, buckets) -> int:
    for i, (_, upper) in enumerate(buckets):
        if value < upper:
            return i
    return len(buckets) - 1


def _histogram(values, buckets) -> list[dict]:
    counts = [0] * len(buckets)
    for v in values:
        counts[_bucket(v, buckets)] += 1
    return [{"label": label, "count": n} for (label, _), n in zip(buckets, counts)]


def _rate(passed: int, total: int) -> dict:
    return {"passed": passed, "total": total, "rate": passed / total if total else None}


def compute(db: DB, scope: Scope = EVERYTHING, now: float | None = None) -> dict:
    """Statistics for the cards in a scope (store.Scope: a deck with its subdecks, a book, ...)."""
    now = clock() if now is None else now
    tz = schedule.zone()
    today = schedule.day_of(now, tz)
    where, args = scope.sql("c.")
    decay = schedule.decay(db)
    # day_of for the many moments below (calling it for each row took seconds on a long log)
    first = db.val("SELECT MIN(t) FROM (SELECT MIN(reviewed_at) AS t FROM card_reviews UNION ALL SELECT MIN(created_at) FROM cards)")
    on_day = schedule.Days(max(first if first is not None else now, now - 20 * 365 * 86400), now + (FORECAST_DAYS + 1) * 86400, tz)

    # -- cards ----------------------------------------------------------------------------
    counts = {"new": 0, "learning": 0, "relearning": 0, "young": 0, "mature": 0, "suspended": 0, "total": 0}
    forecast = [0] * FORECAST_DAYS
    intervals, stabilities, difficulties, retrievabilities = [], [], [], []
    added: dict[date, int] = {}
    for c in db.all(f"SELECT stage, suspended, due, last_review, stability, difficulty, created_at FROM cards c WHERE {where}", args):
        counts["total"] += 1
        created = on_day(c["created_at"])
        if (today - created).days < RECENT_DAYS:
            added[created] = added.get(created, 0) + 1
        if c["suspended"]:
            counts["suspended"] += 1
            continue
        stage = c["stage"]
        if stage == 0:
            counts["new"] += 1
            continue
        interval = (c["due"] - c["last_review"]) / 86400 if c["last_review"] else None
        if stage == 1:
            counts["learning"] += 1
        elif stage == 3:
            counts["relearning"] += 1
        else:
            counts["mature" if interval is not None and interval >= MATURE_DAYS else "young"] += 1
        if stage in (2, 3) and interval is not None:
            intervals.append(interval)
        ahead = max((on_day(c["due"]) - today).days, 0)
        if ahead < FORECAST_DAYS:
            forecast[ahead] += 1
        if c["stability"]:
            stabilities.append(c["stability"])
            if c["last_review"]:
                retrievabilities.append(schedule.recall(c["stability"], c["last_review"], now, decay))
        if c["difficulty"] is not None:
            difficulties.append(c["difficulty"])

    # -- reviews --------------------------------------------------------------------------
    calendar: dict[date, int] = {}
    # (minutes are summed in ms while counting, so the order reviews come in can't change them)
    recent = {(today - timedelta(days=i)): {"first": 0, "missed": 0, "passed": 0, "minutes": 0} for i in range(RECENT_DAYS)}
    today_stats = {"reviews": 0, "minutes": 0, "missed": 0, "passed": 0, "new": 0}
    retention = {name: {"young": [0, 0], "mature": [0, 0]} for name, _ in RETENTION_PERIODS}
    total_reviews = 0
    last: dict[int, tuple[float, date]] = {}  # each card's latest review so far, and its day
    for r in db.all(
        f"SELECT r.card_id, r.rating, r.reviewed_at, r.duration FROM card_reviews r JOIN cards c ON c.id = r.card_id WHERE {where} ORDER BY r.reviewed_at, r.id",
        args,
    ):
        total_reviews += 1
        day = on_day(r["reviewed_at"])
        previous, previous_day = last.get(r["card_id"], (None, None))
        first = previous is None
        last[r["card_id"]] = r["reviewed_at"], day
        ago = (today - day).days
        passed = r["rating"] > 1
        if 0 <= ago < CALENDAR_DAYS:
            calendar[day] = calendar.get(day, 0) + 1
        if day in recent:
            bucket = recent[day]
            bucket["first" if first else "passed" if passed else "missed"] += 1
            bucket["minutes"] += r["duration"] or 0
        if ago == 0:
            today_stats["reviews"] += 1
            today_stats["minutes"] += r["duration"] or 0
            today_stats["missed" if r["rating"] == 1 else "passed"] += 1
            today_stats["new"] += first
        if previous is not None and previous_day < day:
            kind = "young" if (r["reviewed_at"] - previous) / 86400 < MATURE_DAYS else "mature"
            for name, days in RETENTION_PERIODS:
                if 0 <= ago < days:
                    retention[name][kind][0] += passed
                    retention[name][kind][1] += 1

    # -- streaks --------------------------------------------------------------------------
    current = 0
    d = today if today in calendar else today - timedelta(days=1)
    while d in calendar:
        current += 1
        d -= timedelta(days=1)
    longest = run = 0
    prev = None
    for d in sorted(calendar):
        run = run + 1 if prev is not None and (d - prev).days == 1 else 1
        longest = max(longest, run)
        prev = d
    span = (today - min(calendar)).days + 1 if calendar else 0

    n = today_stats["reviews"]
    estimated = sum(retrievabilities)
    return {
        "today": {**today_stats, "minutes": round(today_stats["minutes"] / 60000, 1), "pass_rate": today_stats["passed"] / n if n else None},
        "counts": counts,
        "calendar": {
            "start": (today - timedelta(days=CALENDAR_DAYS - 1)).isoformat(),
            "end": today.isoformat(),
            "days": [{"date": d.isoformat(), "count": calendar[d]} for d in sorted(calendar)],
            "streak": current, "longest": longest, "studied": len(calendar), "span": span,
            "studied_pct": len(calendar) / span if span else None,
        },  # fmt: skip
        "reviews": [
            {"date": d.isoformat(), **{k: (round(v / 60000, 1) if k == "minutes" else v) for k, v in recent[d].items()}} for d in sorted(recent)
        ],
        "forecast": [{"day": i, "date": (today + timedelta(days=i)).isoformat(), "count": forecast[i]} for i in range(FORECAST_DAYS)],
        "retention": {
            name: {"young": _rate(*v["young"]), "mature": _rate(*v["mature"]), "all": _rate(v["young"][0] + v["mature"][0], v["young"][1] + v["mature"][1])}
            for name, v in retention.items()
        },
        "distributions": {
            "interval": _histogram(intervals, DAY_BUCKETS),
            "stability": _histogram(stabilities, DAY_BUCKETS),
            "difficulty": [{"label": f"{i}–{i + 1}", "count": sum(1 for x in difficulties if min(max(int(x), 1), 9) == i)} for i in range(1, 10)],
            "retrievability": _histogram(retrievabilities, RETRIEVABILITY_BUCKETS),
        },
        "estimated": {
            "average_retrievability": estimated / len(retrievabilities) if retrievabilities else None,
            "remembered": round(estimated), "scheduled": len(retrievabilities),
        },  # fmt: skip
        "added": [{"date": (today - timedelta(days=i)).isoformat(), "count": added.get(today - timedelta(days=i), 0)} for i in reversed(range(RECENT_DAYS))],
        "settings": {
            "desired_retention": schedule.desired_retention(db),
            "custom_parameters": bool(db.kv_get(schedule.PARAMETERS_KEY)),
            "total_reviews": total_reviews,
            "optimizable_reviews": schedule.optimizable_reviews(db),
            "min_optimize_reviews": schedule.MIN_OPTIMIZE_REVIEWS,
        },
    }
