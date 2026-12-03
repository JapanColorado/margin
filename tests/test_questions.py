"""The Questions page's backend beyond Phase 2's browser (docs/api.md, "Questions"): rescheduling
that a replay keeps, bulk actions on a selection, select-all, error reports, decks deleted only
when empty, and the Phase 8 tables added to a database made before them."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from margin.cards import schedule, store
from margin.db import DB

from .cards_util import NOW, quiz_cards, self_check_cards

SCHEDULE = ("stage", "due", "reps", "lapses", "stability", "difficulty", "last_review")


@pytest.fixture
def client(env):
    from margin.api.app import create_app

    _, db, script = env
    with TestClient(create_app()) as c:
        yield c, db, script


def columns(db, card_id):
    row = store.card(db, card_id)
    return {k: row[k] for k in SCHEDULE}


def rebuilt(db, card_id):
    """The card's schedule columns after a replay from its logs (rebuild_card), after scrambling them."""
    store.update_card(db, card_id, reps=99, due=0.0, stage=1)
    schedule.rebuild_card(db, card_id)
    return columns(db, card_id)


def close(a: dict, b: dict) -> bool:
    return all((a[k] is None and b[k] is None) or (a[k] is not None and b[k] is not None and abs(a[k] - b[k]) < 1e-6) for k in SCHEDULE)


def test_set_due_and_forget_are_replayed(env):
    _, db, _ = env
    card, other = self_check_cards(db)
    schedule.review(db, card, 3, now=NOW - 20 * 86400)
    schedule.review(db, card, 3, now=NOW - 10 * 86400)
    before = columns(db, card)

    # A due date set by hand: the card keeps its memory, and a replay keeps the date.
    assert schedule.set_due(db, [card, other], 30, now=NOW) == 1  # the new card stays new
    moved = columns(db, card)
    assert moved["stability"] == before["stability"] and moved["stage"] == 2
    assert schedule.day_of(moved["due"]) == schedule.day_of(schedule.day_after(NOW, 30))
    assert close(rebuilt(db, card), moved) and store.card(db, other)["stage"] == 0

    # Practised after the move: the review replays from the moved card.
    schedule.review(db, card, 3, now=NOW + 30 * 86400)
    after = columns(db, card)
    assert close(rebuilt(db, card), after)

    # A spread over a range lands inside it; today is 0.
    schedule.set_due(db, [card], 3, 7, now=NOW + 31 * 86400)
    day = schedule.day_of(store.card(db, card)["due"])
    assert schedule.day_of(schedule.day_after(NOW + 31 * 86400, 3)) <= day <= schedule.day_of(schedule.day_after(NOW + 31 * 86400, 7))
    schedule.set_due(db, [card], 0, now=NOW + 32 * 86400)
    assert store.card(db, card)["due"] <= NOW + 32 * 86400 + 1
    assert close(rebuilt(db, card), columns(db, card))

    # Forget: new again, and the replay agrees; practice after it starts over.
    schedule.forget(db, [card], now=NOW + 33 * 86400)
    assert rebuilt(db, card)["stage"] == 0 and store.card(db, card)["reps"] == 0
    schedule.review(db, card, 1, now=NOW + 34 * 86400)
    again = columns(db, card)
    assert again["reps"] == 1 and close(rebuilt(db, card), again)
    assert len(store.reviews(db, card)) == 4  # forgetting keeps the reviews


def test_bulk_actions_on_a_selection(client):
    c, db, _ = client
    ids = quiz_cards(db) + self_check_cards(db)
    for i in ids[:3]:  # practised yesterday by the clock the API reads
        schedule.review(db, i, 3, now=store.clock() - 86400)
    body = lambda action, **kw: c.post("/api/cards/bulk", json={"ids": ids, "action": action, **kw})
    assert body("set_due", days_from=5).json() == {"changed": 3}  # the three practised ones
    for i in ids[:3]:  # the API's today is the clock's
        assert schedule.day_of(store.card(db, i)["due"]) == schedule.day_of(schedule.day_after(store.clock(), 5))
    assert body("set_due", days_from=7, days_to=3).status_code == 422
    assert body("set_due").status_code == 422
    assert body("set_due", days_from=-1).status_code == 422
    assert body("flag", flag=4).json() == {"changed": len(ids)}
    assert c.get("/api/cards", params={"q": "flag:4"}).json()["total"] == len(ids)
    assert body("suspend").json() == {"changed": len(ids)} and c.get("/api/cards", params={"q": "is:suspended"}).json()["total"] == len(ids)
    body("unsuspend")
    body("add_tags", tags=["exam", "zorb"])
    body("remove_tags", tags=["zorb"])
    assert c.get("/api/cards", params={"q": "tag:exam -tag:zorb"}).json()["total"] == len(ids)
    body("forget")
    assert c.get("/api/cards", params={"q": "is:new"}).json()["total"] == len(ids)
    for i in ids[:3]:
        assert rebuilt(db, i)["stage"] == 0  # the forget is in the log
    body("move", deck="Elsewhere::Inner")
    assert c.get("/api/cards", params={"q": '"deck:Elsewhere::Inner"'}).json()["total"] == len(ids)


def test_select_all_returns_every_id_in_order(client):
    c, db, _ = client
    ids = quiz_cards(db) + self_check_cards(db, now=NOW + 100)
    got = c.get("/api/cards/ids", params={"q": "deck:Zorblatts", "sort": "added"}).json()["ids"]
    assert got == ids[:4]
    assert c.get("/api/cards/ids", params={"q": "", "sort": "added", "desc": True}).json()["ids"] == sorted(ids, key=lambda i: store.card(db, i)["created_at"], reverse=True)
    assert c.get("/api/cards/ids", params={"q": "is:buried"}).status_code == 422
    assert c.get("/api/cards/ids", params={"sort": "nope"}).status_code == 422
    deck = store.deck_by_name(db, "Facts")
    assert c.get("/api/cards/ids", params={"deck": deck["id"]}).json()["ids"] == ids[4:]


def test_reporting_an_error_on_a_card(client):
    c, db, _ = client
    card, other = self_check_cards(db)
    detail = c.post(f"/api/cards/{card}/report", json={"reason": "wrong_answer", "note": "Should be 42 seconds."}).json()
    assert detail["suspended"] and detail["reported"] and detail["reports"][0]["reason"] == "wrong_answer" and detail["reports"][0]["note"] == "Should be 42 seconds."
    listing = c.get("/api/cards", params={"q": "is:reported"}).json()
    assert listing["total"] == 1 and listing["cards"][0]["id"] == card and listing["cards"][0]["reported"]
    assert c.get("/api/cards", params={"q": "-is:reported"}).json()["total"] == 1
    assert c.post(f"/api/cards/{card}/report", json={"reason": "nonsense"}).status_code == 422
    assert c.post("/api/cards/999/report", json={"reason": "typo"}).status_code == 404

    fixed = c.post(f"/api/cards/{card}/report/resolve").json()
    assert not fixed["suspended"] and not fixed["reported"] and fixed["reports"] == []
    assert c.get("/api/cards", params={"q": "is:reported"}).json()["total"] == 0

    # A card suspended before the report stays suspended once fixed.
    c.patch(f"/api/cards/{other}", json={"suspended": True})
    c.post(f"/api/cards/{other}/report", json={"reason": "typo"})
    assert c.post(f"/api/cards/{other}/report/resolve").json()["suspended"]


def test_decks_are_deleted_only_when_empty(client):
    c, db, _ = client
    a = c.post("/api/decks", json={"name": "Physics::Lesson 1"}).json()
    card = c.post("/api/cards", json={"type": "self_check", "fields": {"front": "f", "back": "b"}, "deck_id": a["id"]}).json()["cards"][0]
    parent = store.deck_by_name(db, "Physics")
    r = c.delete(f"/api/decks/{parent['id']}")
    assert r.status_code == 409 and "holds 1 card" in r.json()["detail"]
    c.post("/api/cards/bulk", json={"ids": [card["id"]], "action": "move", "deck": "Elsewhere"})
    assert c.delete(f"/api/decks/{parent['id']}").json() == {"deleted_cards": 0}
    assert [d["name"] for d in c.get("/api/decks").json()] == ["Elsewhere"]


def test_the_phase_8_tables_join_a_database_made_before_them(tmp_path):
    """A database made by schema.sql before this change (tests/fixtures/schema_before_phase8.sql)
    gains the new tables, and keeps its rows."""
    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.executescript((Path(__file__).parent / "fixtures" / "schema_before_phase8.sql").read_text())
    con.execute("INSERT INTO decks (id, name, created_at) VALUES (1, 'Physics', 1.0)")
    con.execute("INSERT INTO card_groups (id, kind, fields, tags, created_at, updated_at) VALUES (1, 'self_check', '{\"front\": \"f\", \"back\": \"b\"}', '', 1.0, 1.0)")
    con.execute("INSERT INTO cards (id, group_id, ord, deck_id, data, due, created_at) VALUES (1, 1, 0, 1, '{}', 5.0, 1.0)")
    con.execute("INSERT INTO card_reviews (card_id, rating, source, reviewed_at) VALUES (1, 3, 'practice', 2.0)")
    con.commit()
    con.close()

    db = DB(path)
    tables = {r["name"] for r in db.all("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"deck_drafts", "draft_items", "card_rewrites", "card_reports", "card_reschedules", "card_imports"} <= tables
    assert db.val("SELECT COUNT(*) FROM cards") == 1 and db.val("SELECT COUNT(*) FROM card_reviews") == 1 and db.val("SELECT name FROM decks") == "Physics"
    assert db.val("SELECT COUNT(*) FROM card_reschedules") == 0
    DB(path)  # opening it again changes nothing
    assert db.val("SELECT COUNT(*) FROM cards") == 1
