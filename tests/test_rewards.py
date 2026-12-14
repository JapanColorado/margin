"""Rewards: XP, combos, the daily goal, streaks with freezes, levels and achievements, counted on
the server from card reviews and concept attempts (ported from Study Reader's test_gamify.py)."""

from __future__ import annotations

import collections
import time
from datetime import datetime, timezone

from margin import rewards
from margin.cards import schedule, store

from .cards_util import NOW, add_book, self_check_cards

DAY = 86400


def cards(db, n=1) -> list[int]:
    deck = store.ensure_deck(db, "D")
    ids = []
    for i in range(n):
        g = store.add_group(db, "self_check", {"front": f"Q{i}?", "back": f"A{i}."}, deck, now=NOW - 30 * DAY)
        ids += [c["id"] for c in store.group_cards(db, g)]
    return ids


def concept_attempt(db, at: float, *, phase="answer", node=True, sealed=False) -> int:
    """A concept attempt at `at` (a new item each time, as reviews are fresh surfaces)."""
    book = db.val("SELECT id FROM books LIMIT 1") or add_book(db)
    ch = db.val("SELECT id FROM chapters LIMIT 1") or db.insert("chapters", book_id=book, number=1, ord=1, title="One", page_start=1, page_end=3)
    node_id = db.val("SELECT id FROM nodes LIMIT 1") or db.insert("nodes", book_id=book, chapter_id=ch, key="k", name="Conditioning", description="d")
    item = db.insert(
        "items", book_id=book, chapter_id=ch, node_id=node_id if node else None, role="variant", kind="numeric", payload="{}", sealed=int(sealed), created_at="2026-01-01T00:00:00+00:00"
    )
    session = db.insert("sessions", kind="study", book_id=book, started_at="2026-01-01T00:00:00+00:00")
    ts = datetime.fromtimestamp(at, timezone.utc).isoformat(timespec="seconds")
    return db.insert("attempts", session_id=session, item_id=item, phase=phase, correct=1, ts=ts)


def kinds(events):
    return [e["kind"] for e in events]


def test_levels_and_multiplier():
    assert rewards.level(0)["level"] == 1 and rewards.level(99)["level"] == 1
    lv = rewards.level(130)
    assert (lv["level"], lv["into"], lv["need"], lv["title"]) == (2, 30, 150, "Novice")
    assert rewards.level(rewards.level_xp(10))["title"] == "Student"
    assert [rewards.multiplier(c) for c in (0, 4, 5, 12, 200)] == [1.0, 1.0, 1.1, 1.2, rewards.MAX_MULTIPLIER]


def test_xp_goal_and_achievements(env):
    settings, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    settings.rewards_daily_goal = 2
    schedule.review(db, card, 1, now=NOW)
    events = rewards.catch_up(db)
    assert events[0]["kind"] == "xp" and events[0]["xp"] == rewards.BASE_XP + rewards.NEW_XP and events[0]["id"]
    assert "first" in {e.get("achievement") for e in events} and "goal" not in kinds(events)
    # XP never depends on how it went. A concept attempt counts as much as a card.
    concept_attempt(db, NOW + 60)
    events = rewards.catch_up(db)
    assert events[0]["xp"] == rewards.BASE_XP + rewards.NEW_XP and "goal" in kinds(events)  # its concept's first attempt
    concept_attempt(db, NOW + 90)
    events = rewards.catch_up(db)
    assert events[0]["xp"] == rewards.BASE_XP and "goal" not in kinds(events)  # once a day
    assert rewards.catch_up(db) == []  # nothing new
    status = rewards.status(db, NOW + 180)
    assert status["xp"] == 40 and status["today"] == 3 and status["goal_met"] and status["streak"] == 1 and status["enabled"]
    assert {a["id"] for a in status["achievements"] if a["unlocked_at"]} >= {"first", "goal_1"}
    assert status["last_event_id"] == rewards.events_since(db, 0)[-1]["id"]


def test_what_earns_nothing(env):
    _, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    concept_attempt(db, NOW, phase="sealed")
    concept_attempt(db, NOW, phase="diagnostic")
    concept_attempt(db, NOW, sealed=True)
    schedule.review(db, card, 3, now=NOW - DAY, source="import")  # another app's history: a day, no XP
    assert rewards.catch_up(db) == [] and rewards.status(db, NOW)["xp"] == 0
    assert rewards.status(db, NOW)["streak"] == 1  # yesterday's imported review


def test_combos_and_sittings(env):
    _, db, _ = env
    ids = cards(db, 6)
    rewards.load(db, NOW)
    for i, card in enumerate(ids[:5]):
        schedule.review(db, card, 3, now=NOW + 30 * i)
    events = rewards.catch_up(db)
    combo = [e for e in events if e["kind"] == "combo"]
    assert combo == [{"id": combo[0]["id"], "kind": "combo", "at": NOW + 120, "combo": 5, "multiplier": 1.1}]
    xp = [e["xp"] for e in events if e["kind"] == "xp"]
    assert xp == [15, 15, 15, 15, round(15 * 1.1)]
    status = rewards.status(db, NOW + 150)
    assert status["combo"] == 5 and status["sitting"] == {"attempts": 5, "xp": sum(xp), "best_combo": 5}
    schedule.review(db, ids[5], 3, now=NOW + 120 + rewards.COMBO_PAUSE)  # a long pause starts the combo over
    assert [e["combo"] for e in rewards.catch_up(db) if e["kind"] == "xp"] == [1]
    assert rewards.status(db, NOW + 4000)["sitting"] is None and rewards.status(db, NOW + 4000)["combo"] == 0


def test_streak_freezes(env):
    _, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    for day in (5, 4, 3):
        schedule.review(db, card, 3, now=NOW - day * DAY)
    rewards.catch_up(db)
    status = rewards.status(db, NOW - 2 * DAY)  # not practiced yet today
    assert status["streak"] == 3 and status["at_risk"] and status["freezes"] == rewards.START_FREEZES
    # The day after, the freeze covers the missed day: the streak survives.
    status = rewards.status(db, NOW - DAY)
    assert status["streak"] == 3 and status["freezes"] == 0 and status["heat"]["frozen"]
    concept_attempt(db, NOW - DAY)
    rewards.catch_up(db)
    assert rewards.status(db, NOW - DAY)["streak"] == 4
    # Two days missed with no freezes left: a fresh start.
    status = rewards.status(db, NOW + 2 * DAY)
    assert status["streak"] == 0 and status["lapsed"] and status["longest_streak"] == 3


def test_a_week_of_streak_earns_a_freeze(env):
    _, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    earned = []
    for day in range(6, -1, -1):
        schedule.review(db, card, 3, now=NOW - day * DAY)
        earned += [e for e in rewards.catch_up(db) if e["kind"] == "freeze"]
    assert [(e["kind"], e["freezes"]) for e in earned] == [("freeze", rewards.START_FREEZES + 1)]


def test_a_late_offline_review_counts_when_it_syncs(env):
    _, db, _ = env
    a, b = cards(db, 2)
    rewards.load(db, NOW)
    schedule.review(db, a, 3, now=NOW)
    rewards.catch_up(db)
    schedule.review(db, b, 3, now=NOW - 3600, source="offline")  # answered on the phone an hour before
    events = rewards.catch_up(db)
    assert events[0]["kind"] == "xp" and events[0]["at"] == NOW - 3600 and rewards.status(db, NOW)["today"] == 2


def test_late_attempts_have_a_combo_of_their_own_and_give_back_a_freeze(env, monkeypatch):
    """Attempts synced from a phone, older than the last one counted: they neither break nor
    stretch the live combo, a day's goal counts once, and a freeze spent on a day they cover comes back."""
    _, db, _ = env
    monkeypatch.setattr(rewards, "daily_goal", lambda: 2)
    ids = cards(db, 8)
    rewards.load(db, NOW - 2 * DAY)
    schedule.review(db, ids[0], 3, now=NOW - 2 * DAY)  # practised two days ago, then nothing until today
    rewards.catch_up(db)
    schedule.review(db, ids[1], 3, now=NOW)
    schedule.review(db, ids[2], 3, now=NOW + 30)
    events = rewards.catch_up(db)
    assert "freeze_spent" in kinds(events) and kinds(events).count("goal") == 1
    state = rewards.load(db)
    assert len(state["frozen"]) == 1 and state["combo"]["n"] == 2
    freezes = state["freezes"]
    # Answered on the phone yesterday (one of the frozen days) and earlier today, synced now.
    yesterday = NOW - DAY
    schedule.review(db, ids[3], 3, now=yesterday, source="offline")
    schedule.review(db, ids[4], 3, now=yesterday + 20, source="offline")
    schedule.review(db, ids[5], 3, now=NOW - 600, source="offline")
    late = rewards.catch_up(db)
    assert [e["combo"] for e in late if e["kind"] == "xp"] == [1, 2, 1]
    assert kinds(late).count("goal") == 1, "yesterday's goal is met; today's was already"
    state = rewards.load(db)
    assert state["freezes"] == freezes + 1 and state["frozen"] == [], "yesterday's freeze given back"
    assert state["combo"]["n"] == 2 and state["combo"]["last"] == NOW + 30, "the live combo goes on"
    schedule.review(db, ids[6], 3, now=NOW + 60)
    assert [e["combo"] for e in rewards.catch_up(db) if e["kind"] == "xp"] == [3]


def test_state_is_made_from_the_logs(env):
    _, db, _ = env
    (card,) = cards(db)
    for i in range(3):
        schedule.review(db, card, 3, now=NOW - (2 - i) * DAY)
    concept_attempt(db, NOW - DAY)
    state = rewards.load(db, NOW)
    assert state["xp"] == 4 * rewards.BASE_XP + 2 * rewards.NEW_XP
    assert {"first", "streak_3"} <= state["achievements"].keys()
    assert rewards.catch_up(db) == [] and rewards.events_since(db, 0) == []  # unlocked quietly


def test_finishing_a_session(env):
    _, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    events = rewards.finished(db, caught_up=True, quick=False, now=NOW)
    assert "goal" not in kinds(events) and [e["achievement"] for e in events] == ["caught_up"]  # nothing practiced today: no goal
    schedule.review(db, card, 3, now=NOW)
    events = rewards.finished(db, caught_up=True, quick=True, now=NOW + 10)
    assert kinds(events)[0] == "xp"  # the review it caught up on
    assert "goal" in kinds(events) and {"goal_1", "quick"} <= {e.get("achievement") for e in events}


def test_a_baseline_from_another_app(env):
    _, db, _ = env
    (card,) = cards(db)
    rewards.load(db, NOW)
    today = schedule.day_of(NOW, None)
    from datetime import timedelta

    days = {(today - timedelta(days=d)).isoformat(): 4 for d in (1, 2, 3)}
    state = rewards.set_baseline(
        db, xp=5000, days=days, freezes=2, achievements={"first": NOW - 9 * DAY, "reviews_100": NOW - 5 * DAY}, goals=3,
        events=[{"kind": "level", "at": NOW - 5 * DAY, "level": 12}],
    )
    assert state["xp"] == 5000 and state["achievements"]["attempts_100"] == NOW - 5 * DAY
    status = rewards.status(db, NOW)
    assert status["streak"] == 3 and status["freezes"] == 2 and status["level"] == rewards.level(5000)["level"]
    assert rewards.events_since(db, 0) == []  # the history isn't new
    schedule.review(db, card, 3, now=NOW)
    rewards.catch_up(db)
    assert rewards.status(db, NOW)["streak"] == 4
    # Setting it again replaces it.
    assert rewards.set_baseline(db, xp=100)["xp"] == 100 + rewards.BASE_XP + rewards.NEW_XP
    assert db.val("SELECT COUNT(*) FROM reward_events WHERE ref = 'baseline'") == 0


def test_rewards_can_be_hidden(env):
    settings, db, _ = env
    settings.rewards_enabled = False
    assert rewards.status(db, NOW)["enabled"] is False  # still kept


def test_practice_days_match_day_of_across_clock_changes(env, monkeypatch):
    _, db, _ = env
    card = self_check_cards(db)[0]
    monkeypatch.setenv("TZ", "XST5XDT,M3.2.0/4:30,M11.1.0/4:30")  # clocks change across the 4 am rollover
    time.tzset()
    try:
        start = datetime(2026, 3, 1, 4).timestamp()
        moments = [s + d for _, s, _, _ in schedule.day_spans(start, start + 300 * DAY, None)[::3] for d in (-3601, -1800, -0.0004, 0, 1800, 3601)]
        for t in moments:
            db.insert("card_reviews", card_id=card, rating=3, source="practice", reviewed_at=t)
        expected = collections.Counter(schedule.day_of(t, None) for t in moments)
        assert rewards.practice_days(db, tz=None) == expected
    finally:
        monkeypatch.undo()
        time.tzset()


def test_reset_starts_rewards_over_and_keeps_the_learning_data(env):
    _, db, _ = env
    a, b, c = cards(db, 3)
    rewards.load(db, NOW - 4 * DAY)
    for day in (3, 2, 1):
        schedule.review(db, a, 3, now=NOW - day * DAY)
    concept_attempt(db, NOW - DAY)
    assert rewards.catch_up(db)
    before = rewards.status(db, NOW - DAY)
    assert before["xp"] > 0 and before["streak"] == 3 and any(x["unlocked_at"] for x in before["achievements"])
    n_reviews, n_attempts = db.val("SELECT COUNT(*) FROM card_reviews"), db.val("SELECT COUNT(*) FROM attempts")
    last_event = rewards.last_event_id(db)

    rewards.reset(db, now=NOW - 3600)
    status = rewards.status(db, NOW - 1800)
    assert (status["xp"], status["level"], status["streak"], status["longest_streak"], status["today"]) == (0, 1, 0, 0, 0)
    assert status["freezes"] == rewards.START_FREEZES and not status["lapsed"] and not status["goal_met"]
    assert not any(x["unlocked_at"] for x in status["achievements"])
    assert len(status["heat"]["days"]) == 3, "the practice calendar still shows every day"
    assert db.val("SELECT COUNT(*) FROM card_reviews") == n_reviews and db.val("SELECT COUNT(*) FROM attempts") == n_attempts
    assert rewards.last_event_id(db) == last_event, "the events stay, so their ids are never reused"
    # Nothing replays the old attempts back in: not a catch-up, not loading the state again.
    assert rewards.catch_up(db) == [] and rewards.load(db)["xp"] == 0
    # An answer given on the phone before the reset, synced after it, earns nothing either.
    schedule.review(db, b, 3, now=NOW - 7200, source="offline")
    assert rewards.catch_up(db) == [] and rewards.status(db, NOW - 1800)["xp"] == 0

    # Practice after the reset counts from scratch: first steps again, a one-day streak.
    schedule.review(db, c, 3, now=NOW)
    events = rewards.catch_up(db)
    assert events[0]["kind"] == "xp" and "first" in {e.get("achievement") for e in events}
    status = rewards.status(db, NOW)
    assert status["xp"] == rewards.BASE_XP + rewards.NEW_XP and status["streak"] == 1 and status["today"] == 1
