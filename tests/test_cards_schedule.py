"""Scheduling cards: FSRS per card, the queue, the day, the new-card allowance, replay (ported
from Study Reader's test_practice.py and test_questions.py)."""

from __future__ import annotations

import random
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fsrs import Card, State

from margin.cards import schedule, store
from margin.db import DB

from .cards_util import NOW, add_book, assert_reveal_then_rate, quiz_cards, self_check_cards


def test_ratings_space_reviews_out(env):
    _, db, _ = env
    card_id = self_check_cards(db)[0]
    t = NOW
    for _ in range(4):
        schedule.review(db, card_id, 3, now=t)
        t = store.card(db, card_id)["due"]
    row = store.card(db, card_id)
    assert row["stage"] == 2 and row["due"] - NOW > 3 * 86400 and row["reps"] == 4
    schedule.review(db, card_id, 1, now=row["due"])
    assert store.card(db, card_id)["lapses"] == 1 and store.card(db, card_id)["stage"] == 3
    previews = schedule.previews(db, store.card(db, card_id), now=NOW)
    assert set(previews) == {1, 2, 3, 4} and all(previews.values())


def test_previewed_interval_is_the_one_scheduled(env, monkeypatch):
    _, db, _ = env
    monkeypatch.setattr(schedule, "format_interval", lambda seconds: seconds)  # previews in seconds
    for card_id in self_check_cards(db):
        t = NOW
        for _ in range(6):  # learned, with intervals long enough to be fuzzed
            row = store.card(db, card_id)
            random.seed(7)
            previews = schedule.previews(db, row, now=t)
            assert random.random() == random.Random(7).random()  # `random` is left as it was
            schedule.review(db, card_id, 3, now=t)
            after = store.card(db, card_id)
            assert after["due"] - t == previews[3]
            t = after["due"]
        assert after["stage"] == 2 and after["due"] - after["last_review"] > 30 * 86400


def test_replaying_a_card_gives_back_its_schedule(env):
    _, db, _ = env
    card_id = self_check_cards(db)[0]
    t = NOW
    for rating in (3, 3, 2, 3, 1, 3, 4):
        schedule.review(db, card_id, rating, now=t, duration=1000)
        t = store.card(db, card_id)["due"] + 3600
    before = dict(store.card(db, card_id))
    store.update_card(db, card_id, **schedule.new_schedule_columns(NOW))  # lose it
    assert schedule.rebuild_card(db, card_id)
    after = dict(store.card(db, card_id))
    for k in ("stage", "due", "reps", "lapses", "stability", "difficulty", "last_review", "fsrs"):
        assert after[k] == before[k], k
    assert not schedule.rebuild_card(db, self_check_cards(db, deck="Other")[0])  # no reviews: left as it is


def test_changing_a_rating_replays_the_card(env):
    _, db, _ = env
    card_id = self_check_cards(db)[0]
    first = schedule.review(db, card_id, 1, now=NOW)
    assert store.card(db, card_id)["stage"] == 1
    schedule.rerate(db, first, 4)
    row = store.card(db, card_id)
    assert row["stage"] == 2 and row["due"] - NOW > 86400 and store.reviews(db, card_id)[0]["rating"] == 4
    schedule.rerate(db, first, 2, "partial", set_verdict=True)
    assert store.reviews(db, card_id)[0]["verdict"] == "partial"
    with pytest.raises(ValueError):
        schedule.rerate(db, first, 5)


def test_a_late_review_goes_into_its_place(env):
    _, db, _ = env
    card_id = self_check_cards(db)[0]
    schedule.review(db, card_id, 3, now=NOW)
    schedule.review(db, card_id, 3, now=NOW + 3 * 86400)
    # An offline answer from between the two, synced afterwards.
    schedule.review(db, card_id, 1, now=NOW + 86400, source="offline")
    logs = store.reviews(db, card_id)
    assert [r["rating"] for r in logs] == [3, 1, 3] and [r["was_new"] for r in logs] == [1, 0, 0]
    assert store.card(db, card_id)["reps"] == 3 and store.card(db, card_id)["last_review"] == NOW + 3 * 86400
    # One older than every other becomes the introduction.
    schedule.review(db, card_id, 3, now=NOW - 86400, source="offline")
    assert [r["was_new"] for r in store.reviews(db, card_id)] == [1, 0, 0, 0] and store.card(db, card_id)["reps"] == 4


DAY = 86400


def imported(db, card_id: int, reviews=((3, -60), (3, -50)), **stored) -> dict:
    """Make a card one an importer brought over: these reviews (rating, days from NOW) in its log
    and, beside them, another app's schedule for it. Returns that schedule."""
    for i, (rating, days) in enumerate(reviews):
        db.insert("card_reviews", card_id=card_id, rating=rating, source="import", reviewed_at=NOW + days * DAY, was_new=int(i == 0), source_ref=f"study-reader:attempt:{card_id}{i}")
    last = NOW - 50 * DAY
    card = Card(card_id=card_id, state=State.Review, step=None, stability=90.0, difficulty=4.0, due=schedule.dt(NOW - DAY), last_review=schedule.dt(last))
    cols = {**schedule.schedule_columns(card), "reps": 7, "lapses": 1, **stored}
    store.update_card(db, card_id, **cols, created_at=NOW - 70 * DAY)
    return cols


def columns(db, card_id: int) -> dict:
    row = store.card(db, card_id)
    return {k: row[k] for k in schedule.SCHEDULE}


def starts(db) -> dict[int, tuple]:
    return {r["card_id"]: (r["at"], r["state"]) for r in db.all("SELECT * FROM card_reschedules WHERE kind = 'start'")}


def before_starts(db) -> None:
    """The database as it was before starting states were recorded."""
    db.run("DELETE FROM card_reschedules WHERE kind = 'start'")
    db.run("DROP INDEX card_reschedules_start")
    db.run("ALTER TABLE card_reschedules DROP COLUMN state")
    db.run("DELETE FROM kv WHERE key = 'migrated:card_starts'")


def test_starting_states_are_backfilled_once(env, monkeypatch):
    _, db, _ = env
    differs, no_log, moved, forgotten, reviewed, native = [self_check_cards(db, deck=f"D{i}")[0] for i in range(6)]
    fresh = self_check_cards(db, deck="Fresh")[0]
    imported(db, differs)
    imported(db, no_log, reviews=())
    imported(db, moved)
    schedule.set_due(db, [moved], 3, now=NOW - 2 * DAY)
    imported(db, forgotten)
    schedule.forget(db, [forgotten], now=NOW - 2 * DAY)
    imported(db, reviewed)
    schedule.review(db, reviewed, 3, now=NOW - DAY)
    for days in (-20, -17, -9):
        schedule.review(db, native, 3, now=NOW + days * DAY)
    replays = self_check_cards(db, deck="Replays")[0]
    imported(db, replays)
    schedule.rebuild_card(db, replays)
    before_starts(db)
    everything = lambda d: [tuple(r) for r in d.all("SELECT * FROM cards ORDER BY id")]  # noqa: E731
    before = everything(db)

    # Stopped half way (the container restarted): nothing is kept, and the next start does it all.
    real, calls = schedule.set_start, []

    def stop(*a, **kw):
        calls.append(1)
        if len(calls) == 2:
            raise KeyboardInterrupt
        return real(*a, **kw)

    monkeypatch.setattr(schedule, "set_start", stop)
    with pytest.raises(KeyboardInterrupt):
        DB(db.path)
    monkeypatch.setattr(schedule, "set_start", real)
    assert starts(db) == {} and db.kv_get("migrated:card_starts") is None and everything(db) == before

    db = DB(db.path)
    made = starts(db)
    assert set(made) == {differs, no_log, moved} and everything(db) == before
    assert made[differs][0] == NOW - 50 * DAY
    DB(db.path)
    assert starts(db) == made and everything(db) == before
    for card_id in (differs, no_log, moved, forgotten, native, replays):
        was = columns(db, card_id)
        schedule.rebuild_card(db, card_id)
        assert columns(db, card_id) == was, card_id
    for card_id in (differs, no_log, moved, forgotten, native, replays, fresh):
        assert_reveal_then_rate(db, card_id, NOW)


def test_a_starting_state_with_late_reviews_forget_and_a_date(env):
    _, db, _ = env
    a, b = self_check_cards(db)
    for card_id in (a, b):  # b has no log: its first review here is not an introduction
        cols = imported(db, card_id, reviews=((3, -60), (3, -50)) if card_id == a else ())
        with db.tx() as con:
            schedule.set_start(con, card_id, cols)
        schedule.review(db, card_id, 3, now=NOW)
        schedule.review(db, card_id, 2, now=NOW - 5 * DAY, source="offline")  # synced late
        assert columns(db, card_id)["reps"] == 9 and columns(db, card_id)["lapses"] == 1
        assert [r["was_new"] for r in store.reviews(db, card_id) if r["source"] != "import"] == [0, 0]
        first = schedule._review(schedule.scheduler(db), Card.from_json(cols["fsrs"]), card_id, 7, 2, NOW - 5 * DAY)
        second = schedule._review(schedule.scheduler(db), first, card_id, 8, 3, NOW)
        assert columns(db, card_id) == {**schedule.schedule_columns(second), "reps": 9, "lapses": 1}
        schedule.set_due(db, [card_id], 12, now=NOW + DAY)
        was = columns(db, card_id)
        schedule.rebuild_card(db, card_id)
        assert columns(db, card_id) == was
        # Forgotten, it starts afresh: nothing of the starting state is left.
        schedule.forget(db, [card_id], now=NOW + 2 * DAY)
        rid = schedule.review(db, card_id, 1, now=NOW + 3 * DAY)
        schedule.rerate(db, rid, 3)
        assert columns(db, card_id)["reps"] == 1 and store.reviews(db, card_id)[-1]["was_new"] == 1


def test_queue_order_new_card_allowance_and_suspension(env):
    settings, db, _ = env
    book = add_book(db)
    a, b, c, d = quiz_cards(db, book)
    here = store.Scope(books=[book])
    assert schedule.counts(db, here, NOW) == {"due": 0, "new": 4, "new_total": 4, "total": 4, "suspended": 0}
    assert schedule.next_card(db, here, NOW)["id"] == a  # new cards in the order they were added

    settings.cards_new_per_day = 1
    schedule.review(db, a, 1, now=NOW)  # introduced in practice: uses up today's one new card
    assert schedule.counts(db, here, NOW)["new"] == 0 and schedule.new_left_today(db, NOW) == 0
    # `a` is back in a minute; until then, with no new cards left today, it is shown early...
    assert schedule.next_card(db, here, NOW)["id"] == a and schedule.tier(store.card(db, a), NOW) == "ahead"
    # ...and once due it comes before anything else.
    assert schedule.counts(db, here, NOW + 120)["due"] == 1 and schedule.next_card(db, here, NOW + 120)["id"] == a
    # An imported review isn't counted against the allowance.
    schedule.review(db, b, 3, now=NOW, source="import")
    assert schedule.new_introduced_since(db, schedule.day_start(NOW)) == 1

    store.update_cards(db, [a, b, c, d], suspended=1)
    assert schedule.next_card(db, here, NOW + 3600) is None and schedule.counts(db, here, NOW)["suspended"] == 4
    store.update_cards(db, [a, b, c, d], suspended=0)
    settings.cards_new_per_day = 20
    # Skipping the card just shown, unless it's the only one; excluding cards skipped this session.
    first = schedule.next_card(db, here, NOW + 3600)
    second = schedule.next_card(db, here, NOW + 3600, skip=[first["id"]])
    third = schedule.next_card(db, here, NOW + 3600, skip=[first["id"], second["id"]])
    assert len({first["id"], second["id"], third["id"]}) == 3
    assert schedule.next_card(db, store.Scope(cards=[a]), NOW + 3600, skip=[a])["id"] == a
    assert schedule.next_card(db, store.Scope(cards=[a]), NOW + 3600, exclude=[a]) is None
    assert schedule.left_to_practice(db, here, NOW + 3600, exclude=[c]) == 3
    assert schedule.counts(db, when=NOW)["total"] == 4  # everything
    other = add_book(db, "Other")
    assert schedule.counts(db, store.Scope(books=[other]), NOW)["total"] == 0
    assert schedule.next_due(db, here, NOW) is not None


def test_practice_days_roll_over_at_4am(env, monkeypatch):
    _, db, _ = env
    monkeypatch.setenv("TZ", "America/Denver")
    import time

    time.tzset()
    try:
        late = datetime(2026, 3, 10, 2, 30).timestamp()  # the machine's zone, with no timezone setting
        assert datetime.fromtimestamp(schedule.day_start(late)) == datetime(2026, 3, 9, 4)
        assert datetime.fromtimestamp(schedule.next_day(late)) == datetime(2026, 3, 10, 4)
        # The learner's timezone setting wins over the machine's.
        db.kv_set("user_settings", {"timezone": "Asia/Tokyo"})
        tokyo = ZoneInfo("Asia/Tokyo")
        t = datetime(2026, 3, 10, 3, 59, tzinfo=tokyo).timestamp()
        assert datetime.fromtimestamp(schedule.day_start(t), tokyo) == datetime(2026, 3, 9, 4, tzinfo=tokyo)
        assert schedule.day_of(t).isoformat() == "2026-03-09" and schedule.day_of(t + 120).isoformat() == "2026-03-10"
    finally:
        monkeypatch.delenv("TZ")
        time.tzset()
    assert schedule.format_interval(30) == "1m" and schedule.format_interval(3 * 86400) == "3d" and schedule.format_interval(400 * 86400) == "1.1y"


def test_days_match_day_of_across_clock_changes(env, monkeypatch):
    import time

    for zone in ("America/New_York", "XST5XDT,M3.2.0/4:30,M11.1.0/4:30", "Australia/Lord_Howe"):
        monkeypatch.setenv("TZ", zone)
        time.tzset()
        lo, hi = datetime(2026, 1, 1).timestamp(), datetime(2026, 12, 31).timestamp()
        days = schedule.Days(lo, hi, None)  # None: the machine's zone
        for t in range(int(lo), int(hi), 1800):
            assert days(t) == schedule.day_of(t, None), (zone, t)
    monkeypatch.delenv("TZ")
    time.tzset()


def test_parameters_retention_forget_and_due_dates(env):
    settings, db, _ = env
    card_id = self_check_cards(db)[0]
    assert schedule.desired_retention(db) == 0.9 and len(schedule.parameters(db)) == 21
    settings.cards_desired_retention = 0.8
    schedule.set_parameters(db, list(schedule.parameters(None))[:19])  # FSRS-5's 19 weights are extended
    assert schedule.parameters(db)[19:] == (0.0, 0.5) and schedule.scheduler(db).desired_retention == 0.8
    with pytest.raises(ValueError):
        schedule.set_parameters(db, [1.0] * 7)

    schedule.review(db, card_id, 3, now=NOW, duration=4200)
    schedule.review(db, card_id, 3, now=store.card(db, card_id)["due"])
    reviewed = store.card(db, card_id)
    assert reviewed["stage"] == 2 and reviewed["stability"] and reviewed["last_review"]
    assert store.reviews(db, card_id)[0]["duration"] == 4200 and schedule.retrievability(db, reviewed, reviewed["due"]) > 0.5
    logs = schedule.review_logs(db)  # what a fit learns from
    assert [log.rating for log in logs] == [3, 3] and logs[0].review_duration == 4200 and schedule.optimizable_reviews(db) == 1

    assert schedule.set_due(db, [card_id], 3, now=NOW) == 1
    assert schedule.day_start(NOW) + 3 * 86400 - 3600 <= store.card(db, card_id)["due"] < schedule.next_day(NOW) + 3 * 86400 + 3600
    schedule.forget(db, [card_id], now=NOW)
    forgotten = store.card(db, card_id)
    assert (forgotten["stage"], forgotten["reps"], forgotten["fsrs"]) == (0, 0, "") and len(store.reviews(db, card_id)) == 2
    assert schedule.set_due(db, [card_id], 1, now=NOW) == 0  # new cards stay new
    schedule.set_parameters(db, [])
    assert schedule.parameters(db) == tuple(schedule.scheduler(None).parameters)


def test_forgotten_cards_count_as_new_again(env):
    settings, db, _ = env
    card_id = self_check_cards(db)[0]
    settings.cards_new_per_day = 1
    schedule.review(db, card_id, 3, now=NOW - 3 * 86400)
    schedule.forget(db, [card_id], now=NOW)
    schedule.review(db, card_id, 3, now=NOW)  # introduced again today: uses up the allowance
    assert schedule.new_left_today(db, NOW) == 0
    # Replay starts from the latest introduction.
    store.update_card(db, card_id, reps=99)
    schedule.rebuild_card(db, card_id)
    assert store.card(db, card_id)["reps"] == 1


def test_deck_counts_and_deck_scoped_queue(env):
    _, db, _ = env
    a, b = store.ensure_deck(db, "Top::A"), store.ensure_deck(db, "Top::B")
    store.add_group(db, "self_check", {"front": "1", "back": "x"}, a, now=NOW)
    store.add_group(db, "fill_in", {"text": "{{c1::x}} {{c2::y}}"}, b, now=NOW)
    counts = schedule.deck_counts(db, NOW)
    top = store.deck_by_name(db, "Top")["id"]
    assert counts[top]["new"] == 3 and counts[a]["new"] == 1 and counts[b]["total"] == 2
    assert schedule.counts(db, store.Scope(decks=[b]), NOW)["new"] == 2
    assert schedule.next_card(db, store.Scope(decks=[a]), NOW)["deck_id"] == a


def test_book_counts_sections_and_concept_scope(env):
    _, db, _ = env
    book = add_book(db)
    tags = ["The_Zorblatt_Manual::Chapter_1::Rinsing"]
    ids = quiz_cards(db, book, tags=tags)
    deck = store.ensure_deck(db, "Zorblatts")
    g = store.add_group(db, "self_check", {"front": "Storage?", "back": "Dark"}, deck, tags=["The_Zorblatt_Manual::Chapter_2"], book_id=book, page=0)
    assert schedule.book_counts(db, NOW)[book] == {"due": 0, "new": 5, "total": 5}
    secs = schedule.sections(db, NOW)[book]
    assert [s["tag"] for s in secs] == ["The_Zorblatt_Manual::Chapter_2", "The_Zorblatt_Manual::Chapter_1", "The_Zorblatt_Manual::Chapter_1::Rinsing"]
    assert secs[1]["total"] == 4 and secs[2]["parent"] == "The_Zorblatt_Manual::Chapter_1" and secs[0]["name"] == "Chapter 2"
    assert schedule.counts(db, store.Scope(tags=["The_Zorblatt_Manual::Chapter_1"]), NOW)["total"] == 4
    # A concept link scopes cards too (it never makes the concept model schedule them).
    ch = db.insert("chapters", book_id=book, number=1, ord=1, title="One", page_start=1, page_end=3)
    node = db.insert("nodes", book_id=book, chapter_id=ch, key="k", name="Rinsing", description="d")
    store.update_cards(db, ids[:2], node_id=node)
    assert schedule.counts(db, store.Scope(nodes=[node]), NOW)["total"] == 2
    assert store.group_cards(db, g)[0]["node_id"] is None
