"""Practice's one queue (learner/practice.py): concept problems and cards in one line, the order of
plan section 5.2, and scopes made of decks, books, chapters, sections and concepts."""

from __future__ import annotations

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from margin import util
from margin.cards import schedule as cs
from margin.cards import store
from margin.learner import practice
from margin.learner import model as lm

from .test_learner import answer, book, day, study  # noqa: F401  (book is a fixture)

WHEN = day(6)
NOW = WHEN.timestamp()


def card(d, deck: str, *, book_id=None, node_id=None, page=None, tags=(), created: float = NOW - 3600, front: str = "Q") -> int:
    g = store.add_group(d, "self_check", {"front": front, "back": "A"}, store.ensure_deck(d, deck), tags=tags, book_id=book_id, node_id=node_id, page=page, now=created)
    return store.group_cards(d, g)[0]["id"]


def schedule_as(d, card_id: int, *, stage: int, stability: float, last_review: float, due: float) -> None:
    d.run("UPDATE cards SET stage = ?, stability = ?, difficulty = 5, last_review = ?, due = ?, reps = 3 WHERE id = ?", [stage, stability, last_review, due, card_id])


@pytest.fixture
def mixed(book):  # noqa: F811
    """The learner graph of test_learner (a -> b -> c in chapter 1, d in chapter 2) at day 6: a and b
    due for review, d just read, c a borderline "prove it" pair. With cards beside it: one due and
    nearly forgotten, one due and well remembered, two new ones and one in learning due in ten
    minutes; and cards in a deck of their own, in chapter 2 by page, and on concept d."""
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    study(book, "a", day(0))
    study(book, "b", day(0.02))
    lm.apply_diagnostic(d, bid, {n["c"]: 0.7}, when=day(5.9))
    d.run("UPDATE nodes SET studied_at = ? WHERE id = ?", [day(5.95).isoformat(), n["d"]])
    ids = {
        "faded": card(d, "Book cards", book_id=bid, page=0, front="faded"),
        "fresh": card(d, "Book cards", book_id=bid, page=0, front="fresh"),
        "new1": card(d, "Book cards", book_id=bid, page=0, created=NOW - 7200, front="new1"),
        "new2": card(d, "Book cards", book_id=bid, page=0, created=NOW - 3600, front="new2"),
        "learning": card(d, "Book cards", book_id=bid, page=0, front="learning"),
        "deck": card(d, "Other::Sub", front="deck"),
        "ch2": card(d, "Book cards", book_id=bid, page=1, tags=["T::Chapter_2::Part"], front="ch2"),
        "on_d": card(d, "Book cards", book_id=bid, node_id=n["d"], front="on_d"),
    }
    schedule_as(d, ids["faded"], stage=2, stability=1.0, last_review=NOW - 100 * 86400, due=NOW - 99 * 86400)
    schedule_as(d, ids["fresh"], stage=2, stability=1000.0, last_review=NOW - 10 * 86400, due=NOW - 3600)
    schedule_as(d, ids["learning"], stage=1, stability=0.5, last_review=NOW - 60, due=NOW + 600)
    for k in ("deck", "ch2", "on_d"):  # reviewed, not due for a month
        schedule_as(d, ids[k], stage=2, stability=60.0, last_review=NOW - 86400, due=NOW + 30 * 86400)
    return {**book, "cards": ids}


def line(b, mix: practice.Mix, when=WHEN) -> list[tuple[str, str]]:
    """The queue as (tier, what): a card's front, or a concept's key."""
    d = b["db"]
    concepts, _c, _b = practice._concepts(d, mix, when)
    keys = {v: k for k, v in b["nodes"].items()}
    out = []
    for w in practice.order(concepts + practice._cards(d, mix, when.timestamp())):
        out.append((w.tier, store.data(w.card)["question"] if w.card is not None else keys[w.slot.node_id]))
    return out


def test_due_work_from_both_sides_by_recall_then_just_read_then_prove_then_new_cards(mixed):
    d, n, ids = mixed["db"], mixed["nodes"], mixed["cards"]
    whole = practice.Mix(books=(mixed["book_id"],))
    got = line(mixed, whole)
    due = [x for t, x in got if t == "due"]
    assert due[0] == "faded" and due[-1] == "fresh" and set(due[1:3]) == {"a", "b"}, "the least likely to be recalled first, concepts and cards together"
    assert [x for t, x in got if t != "due"] == ["d", "c", "new1", "new2", "learning"]
    assert [t for t, _ in got] == sorted((t for t, _ in got), key=practice.TIERS.index)

    # One at a time: each answer moves the line on.
    first = practice.next_entry(d, whole, WHEN)
    assert first["next"]["kind"] == "card" and first["next"]["card"]["id"] == ids["faded"] and first["next"]["reason"] == "due"
    assert first["counts"] == {"due": 2, "practice": 1, "prove": 1, "extra": 0, "answered_today": 0, "cards_due": 2, "cards_new": 2, "cards_total": 7}
    assert "answer" not in first["next"]["card"]["prompt"], "a card's answer is not shown before it is answered"
    cs.review(d, ids["faded"], 3, NOW + 60)
    second = practice.next_entry(d, whole, day(6.001))
    assert second["next"]["kind"] == "item" and second["next"]["context"] == "review" and second["next"]["book_id"] == mixed["book_id"]
    assert second["counts"]["cards_due"] == 1 and second["counts"]["answered_today"] == 1
    key = next(k for k, v in n.items() if v == second["next"]["node_id"])
    answer(mixed, key, 3, True, day(6.002), source="review", context="review")
    third = practice.next_entry(d, whole, day(6.003))
    assert third["next"]["context"] == "review" and third["next"]["node_id"] != n[key] and third["counts"]["answered_today"] == 2


def test_new_cards_wait_for_todays_allowance(mixed, monkeypatch):
    d, ids = mixed["db"], mixed["cards"]
    monkeypatch.setattr(cs, "new_per_day", lambda db=None: 1)
    deck = practice.Mix(decks=(store.ensure_deck(d, "Book cards"),))
    assert practice.counts(d, deck, WHEN)["cards_new"] == 1
    cs.review(d, ids["new1"], 3, NOW)
    assert practice.counts(d, deck, day(6.01))["cards_new"] == 0
    assert all(t != "new" for t, _ in line(mixed, deck, day(6.01))), "today's new card was introduced"


def test_the_card_answered_last_gives_way_to_anything_else(mixed):
    d, ids = mixed["db"], mixed["cards"]
    deck = practice.Mix(decks=(store.ensure_deck(d, "Book cards"),))
    t = NOW + 1200  # the learning card is due now
    w = day(6) + timedelta(seconds=1200)
    assert practice.next_entry(d, deck, w)["next"]["card"]["id"] == ids["faded"]
    for k in ("faded", "fresh"):
        cs.review(d, ids[k], 3, t)
    nxt = practice.next_entry(d, deck, w)["next"]
    assert nxt["card"]["id"] == ids["learning"] and nxt["reason"] == "due"
    cs.review(d, ids["learning"], 1, t + 1)  # missed: due again in a minute
    later = day(6) + timedelta(seconds=1200 + 600)
    again = practice.next_entry(d, deck, later)["next"]
    assert ("due", "learning") in line(mixed, deck, later) and again["card"]["id"] != ids["learning"], "the card just missed waits for another"
    pair = (card(d, "Pair", front="missed"), card(d, "Pair", front="waiting"))
    cs.review(d, pair[0], 1, t + 700)
    pair_mix = practice.Mix(decks=(store.ensure_deck(d, "Pair"),))
    assert [x for _t, x in line(mixed, pair_mix, later + timedelta(seconds=300))] == ["missed", "waiting"]
    assert practice.next_entry(d, pair_mix, later + timedelta(seconds=300))["next"]["card"]["id"] == pair[1], "even for a new card"
    solo = card(d, "Solo", front="solo")
    cs.review(d, solo, 1, t + 700)
    back = practice.next_entry(d, practice.Mix(decks=(store.ensure_deck(d, "Solo"),)), later + timedelta(seconds=300))["next"]
    assert back["card"]["id"] == solo, "with nothing else in the scope, it comes back"


def test_scopes_decks_chapters_sections_concepts_and_unions(mixed):
    d, bid, n, ids = mixed["db"], mixed["book_id"], mixed["nodes"], mixed["cards"]
    ch1, ch2 = mixed["chapters"]

    def cards_in(mix):
        return {r["id"] for r in store.cards(d, scope=mix.card_scope())}

    book_cards = {ids[k] for k in ids if k != "deck"}
    assert cards_in(practice.Mix(books=(bid,))) == book_cards
    assert cards_in(practice.Mix(decks=(store.ensure_deck(d, "Other"),))) == {ids["deck"]}, "a deck holds its subdecks' cards"
    assert cards_in(practice.Mix(chapters=(ch2,))) == {ids["ch2"], ids["on_d"]}, "a chapter: cards on its concepts, or on its pages"
    assert cards_in(practice.Mix(chapters=(ch1,))) == book_cards - {ids["ch2"], ids["on_d"]}
    assert cards_in(practice.Mix(nodes=(n["d"],))) == {ids["on_d"]}
    assert cards_in(practice.Mix(tags=("T::Chapter_2",))) == {ids["ch2"]}
    assert cards_in(practice.Mix(decks=(store.ensure_deck(d, "Other"),), nodes=(n["d"],))) == {ids["deck"], ids["on_d"]}
    assert cards_in(practice.Mix()) == set(ids.values())

    # The concept side follows: decks and tags hold none, a chapter its concepts, a book all of them.
    assert [x for _, x in line(mixed, practice.Mix(decks=(store.ensure_deck(d, "Other"),)))] == []
    assert {x for _, x in line(mixed, practice.Mix(chapters=(ch1,))) if x in n} == {"a", "b", "c"}
    assert {x for _, x in line(mixed, practice.Mix(chapters=(ch2,))) if x in n} == {"d"}
    with_d = line(mixed, practice.Mix(nodes=(n["d"],)))
    assert {x for _, x in with_d} == {"d"}
    assert practice.Mix(nodes=(n["d"],)).one_book(d) == bid and practice.Mix(decks=(1,)).one_book(d) is None
    assert practice.Mix(books=(bid,)).whole_book() == bid and practice.Mix(books=(bid,), nodes=(n["d"],)).whole_book() is None
    both = practice.counts(d, practice.Mix(chapters=(ch2,), decks=(store.ensure_deck(d, "Other"),)), WHEN)
    assert both["practice"] == 1 and both["due"] == 0 and both["cards_total"] == 3

    # Everything: every book's concepts and every card.
    allc = practice.counts(d, practice.Mix(), WHEN)
    assert allc["due"] == 2 and allc["cards_due"] == 2 and allc["cards_total"] == 8


def test_forecast_adds_both_sides(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    f = practice.forecast(d, practice.Mix(books=(bid,)), WHEN, days=40)
    assert len(f) == 40 and f[0]["concepts"] == 2 and f[0]["cards"] == 3, "today holds the overdue and the learning card"
    assert sum(x["cards"] for x in f) == 5 and sum(x["concepts"] for x in f) >= 2
    assert sum(x["cards"] for x in practice.forecast(d, practice.Mix(decks=(store.ensure_deck(d, "Other"),)), WHEN, days=40)) == 1


def test_the_pickers_tree(mixed):
    d, bid = mixed["db"], mixed["book_id"]
    ch1, ch2 = mixed["chapters"]
    tree = practice.scopes(d, WHEN)
    assert tree["all"] == {"due": 4 + 2, "new": 2}
    (b,) = tree["books"]
    assert b["id"] == bid and [c["id"] for c in b["chapters"]] == [ch1, ch2] and b["sections"] == []
    one, two = b["chapters"]
    assert one["due"] == 2 + 1 + 2 and one["new"] == 2, "chapter 1: a, b due, c to confirm, and the cards on its page"
    assert two["due"] == 1 and two["new"] == 0, "chapter 2: d just read"
    assert [s["tag"] for s in two["sections"]] == ["T::Chapter_2", "T::Chapter_2::Part"], "a section sits in the chapter its first card's page is in"
    assert b["due"] == one["due"] + two["due"] and b["new"] == 2
    decks = {x["name"]: x for x in tree["decks"]}
    assert decks["Other"]["total"] == 1 and decks["Book cards"]["due"] == 2


@pytest.fixture
def client(mixed):
    from margin.api.app import create_app

    util.shift_clock(WHEN - util.now())  # conftest's env sets it back
    with TestClient(create_app()) as c:
        yield c


def test_the_endpoints(client, mixed):
    d, bid, n, ids = mixed["db"], mixed["book_id"], mixed["nodes"], mixed["cards"]
    ch1, ch2 = mixed["chapters"]
    r = client.get("/api/practice/next", params={"book": bid}).json()
    assert r["book_id"] == bid and r["next"]["kind"] == "card" and r["next"]["card"]["id"] == ids["faded"] and r["counts"]["cards_due"] == 2
    deck = store.ensure_deck(d, "Other")
    r = client.get("/api/practice/next", params=[("deck", deck), ("chapter", ch2)]).json()
    assert r["book_id"] is None and r["next"]["kind"] == "item" and r["next"]["node_id"] == n["d"] and r["counts"]["cards_total"] == 3
    assert client.get("/api/practice/next", params={"tag": "T::Chapter_2"}).json()["counts"]["cards_total"] == 1
    assert client.get("/api/practice/next", params={"deck": 9999}).status_code == 404
    assert client.get("/api/practice/next", params={"node": 9999}).status_code == 404
    everything = client.get("/api/practice/next").json()
    assert everything["book_id"] is None and everything["counts"]["cards_total"] == 8
    tree = client.get("/api/practice/scopes").json()
    assert tree["books"][0]["chapters"][0]["id"] == ch1 and tree["new_per_day"] == cs.new_per_day()
    f = client.get("/api/practice/forecast", params={"book": bid, "days": 3}).json()
    assert [x["cards"] for x in f][0] == 3 and len(f) == 3
    today = client.get("/api/today").json()
    assert today["practice"]["cards_due"] == 2 and today["practice"]["due"] == 2 and len(today["forecast"]) == 7
    (tb,) = today["books"]
    assert tb["practice"]["cards_due"] == 2 and tb["practice"]["cards_new"] == 2 and tb["practice"]["cards_total"] == 7
