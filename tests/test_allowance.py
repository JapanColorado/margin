"""Practice's daily limits (learner/practice.py): the allowance of new concepts, shared with "prove
it" pairs; concepts marked read waiting for the placement quiz; the review cap with carry-over; and
the same counts from Today, Practice and the offline batch. On the graph of test_practice_queue."""

from __future__ import annotations

from margin import util
from margin.cards import schedule as cs
from margin.config import get_settings
from margin.learner import model as lm
from margin.learner import practice

from .test_learner import answer, day
from .test_practice_queue import NOW, WHEN, book, client, line, mixed  # noqa: F401  (fixtures)


def studied(b, key: str, when, marked: bool = False) -> None:
    stamp = when.isoformat(timespec="seconds")
    b["db"].run("UPDATE nodes SET studied_at = ?, marked_read_at = ? WHERE id = ?", [stamp, stamp if marked else None, b["nodes"][key]])


def concepts(b, tier: str, mix: practice.Mix, when=WHEN) -> list[str]:
    return [x for t, x in line(b, mix, when) if t == tier]


def test_the_allowance_lets_in_the_most_recently_read_and_refills_the_next_day(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    whole = practice.Mix(books=(bid,))
    get_settings().new_concepts_per_day = 1
    # d was read at day 5.95 and c left borderline at 5.9: one gets in, the most recent.
    c = practice.counts(d, whole, WHEN)
    assert (c["practice"], c["prove"], c["new_later"]) == (1, 0, 1)
    assert concepts(mixed, "fresh", whole) == ["d"] and concepts(mixed, "prove", whole) == []

    # Answering d introduces it: it stays (in learning) and the allowance is spent for today.
    answer(mixed, "d", 0, False, day(6.01), context="practice")
    c = practice.counts(d, whole, day(6.02))
    assert (c["practice"], c["prove"], c["new_later"]) == (1, 0, 1), "d in learning, c still waits"
    assert practice.limits(d, day(6.02)).new_left == 0

    # The next day the allowance refills: the "prove it" pair on c gets it.
    c = practice.counts(d, whole, day(7))
    assert (c["prove"], c["new_later"]) == (1, 0)
    assert concepts(mixed, "prove", whole, day(7)) == ["c"]


def test_prove_pairs_share_the_allowance(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    whole = practice.Mix(books=(bid,))
    get_settings().new_concepts_per_day = 0
    c = practice.counts(d, whole, WHEN)
    assert (c["practice"], c["prove"], c["new_later"]) == (0, 0, 2) and c["due"] == 2, "reviews are not new material"
    get_settings().new_concepts_per_day = 2
    c = practice.counts(d, whole, WHEN)
    assert (c["practice"], c["prove"], c["new_later"]) == (1, 1, 0)
    # A pair begun today is one introduction: the second problem is not held back.
    answer(mixed, "c", 0, True, day(6.01), source="review", context="prove")
    get_settings().new_concepts_per_day = 1
    assert practice.counts(d, whole, day(6.02))["prove"] == 1


def test_a_chosen_chapter_offers_the_rest_as_extra_practice(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    ch1, ch2 = mixed["chapters"]
    get_settings().new_concepts_per_day = 0
    ch = practice.Mix(chapters=(ch2,))
    c = practice.counts(d, ch, WHEN)
    assert c["practice"] == 0 and c["new_later"] == 1 and c["extra"] == 5, "d's five problems, offered beyond the queue"
    assert practice.next_entry(d, ch, WHEN)["next"]["reason"] == "extra"


def test_marked_read_concepts_wait_for_the_placement_quiz(mixed):
    d, bid, n = mixed["db"], mixed["book_id"], mixed["nodes"]
    whole = practice.Mix(books=(bid,))
    studied(mixed, "d", day(5.95), marked=True)
    c = practice.counts(d, whole, WHEN)
    assert (c["practice"], c["new_later"]) == (0, 0), "neither served nor counted"
    assert "d" not in [x for _t, x in line(mixed, whole)]
    ch2 = mixed["chapters"][1]
    assert practice.counts(d, practice.Mix(chapters=(ch2,)), WHEN)["extra"] == 0, "nor offered as extra practice in its chapter"

    # The quiz finds it not known: practised as just read, through the allowance.
    lm.apply_diagnostic(d, bid, {n["d"]: 0.2}, when=day(5.97))
    assert concepts(mixed, "fresh", whole) == ["d"]

    # Known instead: it goes to reviews, not due for weeks.
    lm.apply_diagnostic(d, bid, {n["d"]: 0.97}, when=day(5.98))
    assert "d" not in [x for _t, x in line(mixed, whole)]
    assert any(x == "d" for _t, x in line(mixed, whole, day(40)))


def test_an_answer_on_a_marked_concept_decides_without_the_quiz(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    whole = practice.Mix(books=(bid,))
    studied(mixed, "d", day(5.95), marked=True)
    answer(mixed, "d", 0, False, day(5.96), source="read", context="read")  # a stop in the Reader
    assert "d" in concepts(mixed, "fresh", whole)


def test_the_review_cap_serves_the_least_remembered_and_carries_the_rest(mixed):
    d, bid, ids = mixed["db"], mixed["book_id"], mixed["cards"]
    whole = practice.Mix(books=(bid,))
    get_settings().max_reviews_per_day = 2
    due = concepts(mixed, "due", whole)
    assert len(due) == 2 and due[0] == "faded" and "fresh" not in due, "two of the four, the least likely to be recalled first"
    c = practice.counts(d, whole, WHEN)
    assert c["due"] + c["cards_due"] == 2
    # Answered today counts against the cap (the fixture's schedule had no review log: give it one).
    d.insert("card_reviews", card_id=ids["faded"], rating=3, source="import", reviewed_at=NOW - 100 * 86400)
    cs.review(d, ids["faded"], 3, NOW + 60)
    assert practice.limits(d, day(6.01)).reviews_left == 1
    assert reviews(d, whole, day(6.01)) == 1
    # The carried-over reviews come back the next day.
    assert reviews(d, whole, day(7)) == 2
    # Cards in learning are never capped.
    get_settings().max_reviews_per_day = 0
    later = day(6.02)  # the learning card is due
    got = [w for w in practice._today(d, whole, later)[0] if w.tier == "due"]
    assert reviews(d, whole, later) == 0 and ids["learning"] in [w.card["id"] for w in got if w.card is not None]


def reviews(d, mix, when) -> int:
    return sum(1 for w in practice._today(d, mix, when)[0] if w.review)


def test_today_practice_and_the_offline_batch_agree(client, mixed):
    d, bid = mixed["db"], mixed["book_id"]
    get_settings().new_concepts_per_day = 1
    get_settings().max_reviews_per_day = 3
    today = client.get("/api/today").json()
    nxt = client.get("/api/practice/next").json()
    assert today["practice"] == nxt["counts"]
    (tb,) = today["books"]
    assert tb["practice"] == client.get("/api/practice/next", params={"book": bid}).json()["counts"]
    c = today["practice"]
    assert c["due"] + c["cards_due"] == 3 and c["practice"] + c["prove"] == 1 and c["new_later"] == 1
    scopes = client.get("/api/practice/scopes").json()
    assert scopes["all"]["due"] == c["due"] + c["cards_due"] + c["practice"] + c["prove"]
    assert scopes["books"][0]["due"] == tb["practice"]["due"] + tb["practice"]["cards_due"] + tb["practice"]["practice"] + tb["practice"]["prove"]
    batch = practice.batch(d, practice.Mix(), when=util.now())
    nodes = {(e["context"], e["node_id"]) for e in batch if e["kind"] == "item"}
    assert sum(1 for ctx, _ in nodes if ctx == "review") == c["due"]
    assert sum(1 for ctx, _ in nodes if ctx in ("practice", "prove")) == c["practice"] + c["prove"]
    assert sum(1 for e in batch if e["kind"] == "card" and e["reason"] == "due") == c["cards_due"]
