"""Card statistics (ported from Study Reader's test_stats.py)."""

from __future__ import annotations

from margin import stats
from margin.cards import schedule, store

from .cards_util import add_book

NOW = 1_800_000_000.0
DAY = 86400


def today_start():
    return schedule.day_start(NOW) + 3600  # an hour into today's practice day, before NOW


def card(db, deck, front="Q", book_id=None, **sched):
    group = store.add_group(db, "self_check", {"front": front, "back": "A"}, store.ensure_deck(db, deck), book_id=book_id, now=NOW - 40 * DAY)
    (c,) = store.group_cards(db, group)
    if sched:
        store.update_card(db, c["id"], **sched)
    return c["id"]


def review(db, card_id, rating, at, duration=0):
    db.insert("card_reviews", card_id=card_id, rating=rating, source="practice", reviewed_at=at, duration=duration)


def test_empty(env):
    _, db, _ = env
    s = stats.compute(db, now=NOW)
    assert s["counts"]["total"] == 0 and s["today"]["reviews"] == 0 and s["today"]["pass_rate"] is None
    assert s["calendar"]["streak"] == 0 and s["calendar"]["days"] == [] and s["estimated"]["average_retrievability"] is None
    assert len(s["forecast"]) == 30 and len(s["reviews"]) == 30 and len(s["added"]) == 30
    assert s["retention"]["month"]["all"] == {"passed": 0, "total": 0, "rate": None}


def test_counts_forecast_and_distributions(env):
    _, db, _ = env
    TODAY = today_start()
    card(db, "A")  # new
    card(db, "A", stage=1, due=NOW + 600, last_review=NOW - 60, stability=0.5, difficulty=5)
    card(db, "A", stage=3, due=NOW - 100, last_review=NOW - 3 * DAY, stability=2, difficulty=8)
    card(db, "A", stage=2, due=NOW + 5 * DAY, last_review=NOW - 5 * DAY, stability=10, difficulty=3)  # young: 10 d
    card(db, "A", stage=2, due=TODAY - 10 * DAY, last_review=TODAY - 40 * DAY, stability=40, difficulty=2.5)  # mature, overdue
    card(db, "A", stage=2, due=NOW + 100 * DAY, last_review=NOW - DAY, stability=90, suspended=1)
    s = stats.compute(db, now=NOW)
    assert s["counts"] == {"new": 1, "learning": 1, "relearning": 1, "young": 1, "mature": 1, "suspended": 1, "total": 6}
    f = [d["count"] for d in s["forecast"]]
    assert f[0] == 3 and f[5] == 1 and sum(f) == 4  # learning + relearning + overdue today; young in 5 days
    assert sum(b["count"] for b in s["distributions"]["interval"]) == 3  # learned and relearning cards
    assert sum(b["count"] for b in s["distributions"]["stability"]) == 4
    assert [b["count"] for b in s["distributions"]["difficulty"]][1:3] == [1, 1]  # 2.5 -> "2–3", 3 -> "3–4"
    est = s["estimated"]
    assert est["scheduled"] == 4 and 0 < est["average_retrievability"] < 1
    assert s["added"][-11]["count"] == 0 and sum(d["count"] for d in s["added"]) == 0  # all added 40 days ago


def test_today_reviews_and_retention(env):
    _, db, _ = env
    TODAY = today_start()
    a = card(db, "A")
    b = card(db, "A")
    # a: first review 30 days ago, then a young review 25 days ago (pass), a mature one today (fail).
    review(db, a, 3, TODAY - 30 * DAY, 4000)
    review(db, a, 3, TODAY - 25 * DAY, 2000)
    review(db, a, 1, TODAY + 60, 60000)
    # b: first review today, and again the same day (not counted for retention).
    review(db, b, 1, TODAY + 120, 3000)
    review(db, b, 3, TODAY + 600, 3000)
    s = stats.compute(db, now=NOW)
    t = s["today"]
    assert (t["reviews"], t["missed"], t["passed"], t["new"]) == (3, 2, 1, 1)
    assert t["minutes"] == 1.1 and abs(t["pass_rate"] - 1 / 3) < 1e-9
    r = s["retention"]
    assert r["today"]["mature"] == {"passed": 0, "total": 1, "rate": 0.0} and r["today"]["young"]["total"] == 0
    assert r["month"]["young"] == {"passed": 1, "total": 1, "rate": 1.0} and r["month"]["all"]["total"] == 2
    assert r["week"]["all"]["total"] == 1
    last = s["reviews"][-1]
    assert (last["first"], last["missed"], last["passed"]) == (1, 1, 1) and last["minutes"] == 1.1
    assert s["reviews"][-26]["passed"] == 1 and s["settings"]["total_reviews"] == 5


def test_streaks(env):
    _, db, _ = env
    TODAY = today_start()
    a = card(db, "A")
    for days_ago in (0, 1, 2, 5, 6, 7, 8, 30):
        review(db, a, 3, TODAY - days_ago * DAY)
    cal = stats.compute(db, now=NOW)["calendar"]
    assert cal["streak"] == 3 and cal["longest"] == 4 and cal["studied"] == 8 and cal["span"] == 31
    assert cal["end"] == schedule.day_of(NOW).isoformat() and len(cal["days"]) == 8
    # Not practiced yet today: the streak still counts up to yesterday.
    db.run("DELETE FROM card_reviews WHERE reviewed_at >= ?", [schedule.day_start(NOW)])
    assert stats.compute(db, now=NOW)["calendar"]["streak"] == 2


def test_scope_by_deck_and_book(env):
    _, db, _ = env
    book = add_book(db, "A book")
    a = card(db, "Math::Calc")
    card(db, "Math")
    card(db, "Physics")
    card(db, "Physics", book_id=book)
    review(db, a, 3, today_start())
    math = store.deck_by_name(db, "Math")["id"]
    assert stats.compute(db, store.Scope(decks=[math]), now=NOW)["counts"]["total"] == 2
    assert stats.compute(db, store.Scope(decks=[store.deck_by_name(db, "Math::Calc")["id"]]), now=NOW)["today"]["reviews"] == 1
    assert stats.compute(db, store.Scope(decks=[store.deck_by_name(db, "Physics")["id"]]), now=NOW)["today"]["reviews"] == 0
    assert stats.compute(db, store.Scope(books=[book]), now=NOW)["counts"]["total"] == 1
    assert stats.compute(db, now=NOW)["counts"]["total"] == 4
