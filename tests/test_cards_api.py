"""The cards API, driven the way the web UI will drive it: decks, cards, practice with its
ratings, variants, rewards, stats and media (docs/api.md, "Cards")."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from margin.cards import grading, store

from .cards_util import QUIZ, add_book, card_next, card_scopes

SHORT = {
    "type": "short_answer", "question": "Why is a zorblatt rinsed?", "answer": "To remove static and calibrate it.",
    "rubric": "- Rinsing removes static electricity\n- Cold tea calibrates the marmalade", "explanation": "Page 2.",
}  # fmt: skip


@pytest.fixture
def client(env):
    from margin.api.app import create_app

    _, db, script = env
    with TestClient(create_app()) as c:
        yield c, db, script


def make(c, type_, fields, deck="Zorblatts", **kw):
    r = c.post("/api/cards", json={"type": type_, "fields": fields, "deck": deck, **kw})
    assert r.status_code == 200, r.text
    return r.json()["cards"]


def test_decks(client):
    c, db, _ = client
    a = c.post("/api/decks", json={"name": " Physics :: Lesson 1 "}).json()
    assert a["name"] == "Physics::Lesson 1" and a["short"] == "Lesson 1" and a["depth"] == 1 and a["parent_id"]
    make(c, "self_check", {"front": "f", "back": "b"}, deck_id=a["id"])
    decks = c.get("/api/decks").json()
    assert [(d["name"], d["new"], d["total"]) for d in decks] == [("Physics", 1, 1), ("Physics::Lesson 1", 1, 1)]
    moved = c.patch(f"/api/decks/{decks[0]['id']}", json={"name": "Science::Physics"}).json()
    assert moved["name"] == "Science::Physics" and [d["name"] for d in c.get("/api/decks").json()] == ["Science", "Science::Physics", "Science::Physics::Lesson 1"]
    assert c.patch(f"/api/decks/{moved['id']}", json={"name": "Science::Physics::Inner"}).status_code == 422
    assert c.post("/api/decks", json={"name": " :: "}).status_code == 422
    assert c.delete(f"/api/decks/{moved['id']}").status_code == 409  # it holds a card (tests/test_questions.py)
    assert c.delete("/api/decks/999").status_code == 404


def test_cards_of_every_type(client):
    c, db, _ = client
    book = add_book(db)
    made = {}
    for q in QUIZ:
        made[q["type"]] = make(c, q["type"], q, book_id=book, page=2, tags=["Zorblatt::Ch 1", "exam"])
    made["self_check"] = make(c, "flashcard", {"front": "Front", "back": "Back"})  # an old name
    made["both_ways"] = make(c, "both_ways", {"front": "curl of a gradient", "back": "zero"})
    made["fill_in"] = make(c, "cloze", {"text": "{{c1::Gauss}}'s law and {{c2::flux}}"})
    made["image_labels"] = make(c, "image_labels", {"image": "/api/media/abc.png", "shapes": [{"ord": 1, "shape": "rect", "left": 0.1, "top": 0.1, "width": 0.2, "height": 0.1, "text": "Aorta"}]})
    assert [len(v) for v in made.values()] == [1, 1, 1, 1, 1, 2, 2, 1]
    assert made["choice"][0]["tags"] == ["Zorblatt::Ch_1", "exam"] and made["choice"][0]["book_id"] == book and made["choice"][0]["state"] == "new"
    assert made["self_check"][0]["type"] == "self_check" and made["fill_in"][0]["answer"] == "Gauss"
    for bad in ({"type": "fill_in", "fields": {"text": "no blanks"}}, {"type": "essay", "fields": {}}, {"type": "choice", "fields": {"question": "Q", "choices": ["a"], "answer": 0}}):
        assert c.post("/api/cards", json=bad).status_code == 422
    assert c.post("/api/cards", json={"type": "self_check", "fields": {"front": "f"}, "book_id": 999}).status_code == 404

    detail = c.get(f"/api/cards/{made['fill_in'][0]['id']}").json()
    assert detail["fields"]["text"].startswith("{{c1::Gauss}}") and detail["siblings"] == [made["fill_in"][1]["id"]] and detail["reviews"] == []
    assert c.get(f"/api/cards/{made['image_labels'][0]['id']}").json()["media"] == ["/api/media/abc.png"]
    assert c.get("/api/cards/99999").status_code == 404
    assert c.get("/api/cards/tags").json() == ["exam", "Zorblatt::Ch_1"]
    back = card_next({"card": made["both_ways"][1]["id"]})["card"]
    assert back["type"] == "both_ways" and back["prompt"]["type"] == "self_check" and back["prompt"]["question"] == "zero"  # its own type, drawn as a self-check


def test_browsing_and_editing(client):
    c, db, _ = client
    deck = c.post("/api/decks", json={"name": "Physics"}).json()
    (coulomb,) = make(c, "self_check", {"front": "Coulomb's law", "back": "F = kq1q2/r^2"}, deck="Physics", tags=["em"])
    gauss = make(c, "fill_in", {"text": "Gauss: flux = {{c1::Q/eps0}} and {{c2::closed surface}}"}, deck="Physics")
    (calc,) = make(c, "calculation", QUIZ[2])
    listing = c.get("/api/cards", params={"q": "deck:Physics", "sort": "question"}).json()
    assert listing["total"] == 3 and listing["cards"][0]["id"] == coulomb["id"]
    assert c.get("/api/cards", params={"q": "tag:em"}).json()["total"] == 1
    assert c.get("/api/cards", params={"deck": deck["id"], "limit": 1}).json()["total"] == 3
    assert len(c.get("/api/cards", params={"deck": deck["id"], "limit": 1, "offset": 1}).json()["cards"]) == 1
    assert c.get("/api/cards", params={"q": "is:buried"}).status_code == 422 and c.get("/api/cards", params={"sort": "nope"}).status_code == 422

    # Fields and tags belong to the group; deck, suspension and flag to the card.
    edited = c.patch(f"/api/cards/{gauss[0]['id']}", json={"fields": {"text": "Gauss: flux = {{c1::Q/ε0}} and {{c2::closed surface}}"}, "tags": ["em", "gauss"], "flag": 3, "suspended": True, "deck": "Physics::EM"}).json()
    assert "Q/ε0" in edited["answer"] and edited["tags"] == ["em", "gauss"] and edited["flag"] == 3 and edited["suspended"] and edited["deck"]["name"] == "Physics::EM"
    sibling = c.get(f"/api/cards/{gauss[1]['id']}").json()
    assert sibling["tags"] == ["em", "gauss"] and not sibling["suspended"] and sibling["deck"]["name"] == "Physics"
    assert c.patch(f"/api/cards/{calc['id']}", json={"varies": False}).json()["varies"] is False
    assert c.patch(f"/api/cards/{coulomb['id']}", json={"varies": True}).status_code == 422
    assert c.patch(f"/api/cards/{coulomb['id']}", json={"flag": 9}).status_code == 422
    assert c.patch(f"/api/cards/{coulomb['id']}", json={"type": "choice"}).status_code == 422  # fields that don't fit the type
    # Removing a never-reviewed blank removes its card.
    assert c.patch(f"/api/cards/{gauss[1]['id']}", json={"fields": {"text": "Gauss: flux = {{c1::Q/ε0}}"}}).status_code == 409

    bulk = c.post("/api/cards/bulk", json={"ids": [coulomb["id"], calc["id"]], "action": "add_tags", "tags": ["late"]}).json()
    assert bulk == {"changed": 2} and c.get("/api/cards", params={"q": "tag:late"}).json()["total"] == 2
    c.post("/api/cards/bulk", json={"ids": [coulomb["id"]], "action": "move", "deck": "Elsewhere"})
    assert c.get(f"/api/cards/{coulomb['id']}").json()["deck"]["name"] == "Elsewhere"
    assert c.post("/api/cards/bulk", json={"ids": [coulomb["id"]], "action": "explode"}).status_code == 422
    assert c.delete(f"/api/cards/{coulomb['id']}").json() == {"deleted": 1} and c.get(f"/api/cards/{coulomb['id']}").status_code == 404


def test_practice_never_shows_the_answer_before_an_attempt(client):
    c, db, _ = client
    (choice,) = make(c, "choice", QUIZ[0])
    nxt = card_next()
    card = nxt["card"]
    assert card["id"] == choice["id"] and card["new"] and card["tier"] == "new" and not card["self_rated"] and set(card["previews"]) == {"1", "2", "3", "4"}
    assert card["prompt"] == {"type": "choice", "question": "How many legs?", "html": False, "choices": QUIZ[0]["choices"]}
    assert "Page 1 says seven" not in json.dumps(nxt) and nxt["counts"]["new"] == 1 and nxt["left"] == 1

    assert c.post(f"/api/cards/{choice['id']}/answer", json={"response": {"choice": 1}, "confidence": 5}).status_code == 422  # no tap
    assert c.post(f"/api/cards/{choice['id']}/answer", json={"response": {}, "confidence": 2}).status_code == 422  # no choice
    out = c.post(f"/api/cards/{choice['id']}/answer", json={"response": {"choice": 1}, "confidence": 3, "version": card["version"], "duration_ms": 4000}).json()
    assert (out["verdict"], out["rating"], out["pending"]) == ("correct", 4, False)  # right at 95%: Easy
    assert out["answer"] == {"answer": 1, "explanation": "Page 1 says seven."} and out["schedule"]["state"] == "learned"
    assert "xp" in [e["kind"] for e in out["rewards"]]
    (review,) = c.get(f"/api/cards/{choice['id']}").json()["reviews"]
    assert (review["rating"], review["confidence"], review["verdict"], review["duration_ms"], review["was_new"]) == (4, 3, "correct", 4000, True)

    # A key press changes the derived rating: the schedule is replayed.
    rated = c.post(f"/api/cards/reviews/{out['review_id']}/rate", json={"rating": 2}).json()
    assert rated["rating"] == 2 and c.get(f"/api/cards/{choice['id']}").json()["reviews"][0]["rating"] == 2
    assert c.post(f"/api/cards/reviews/{out['review_id']}/rate", json={}).status_code == 422
    assert c.post("/api/cards/reviews/9999/rate", json={"rating": 3}).status_code == 404


def test_derived_ratings_and_wrong_answers(client):
    c, db, _ = client
    tf, calc = make(c, "truefalse", QUIZ[1])[0], make(c, "calculation", QUIZ[2])[0]
    wrong = c.post(f"/api/cards/{tf['id']}/answer", json={"response": {"value": True}, "confidence": 3}).json()
    assert (wrong["verdict"], wrong["rating"]) == ("incorrect", 1) and wrong["schedule"]["state"] == "learning"
    bad = c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "1/("}, "confidence": 2})
    assert bad.status_code == 422 and store.reviews(db, calc["id"]) == []  # nothing recorded
    right = c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "40.8"}, "confidence": 1}).json()
    assert (right["verdict"], right["rating"]) == ("correct", 2) and right["answer"]["value"] == 41 and right["answer"]["unit"] == "s"


def test_self_rated_cards_are_revealed_then_rated(client):
    c, db, _ = client
    (card,) = make(c, "fill_in", {"text": "{{c1::Gauss}}'s law", "extra": "Flux."})
    shown = card_next()["card"]
    assert shown["self_rated"] and shown["prompt"]["question"] == '<span class="cloze">[…]</span>\'s law' and "Flux" not in json.dumps(shown)
    assert c.post(f"/api/cards/{card['id']}/answer", json={"response": {}, "confidence": 2}).status_code == 409
    revealed = c.post(f"/api/cards/{card['id']}/reveal", json={"version": shown["version"]}).json()
    assert revealed["rating"] == 1 and revealed["pending"] and "Gauss" in revealed["answer"]["answer"] and revealed["answer"]["explanation"] == "Flux."
    after = c.post(f"/api/cards/reviews/{revealed['review_id']}/rate", json={"rating": 3}).json()
    row = store.card(db, card["id"])
    assert after["rating"] == 3 and row["reps"] == 1 and row["lapses"] == 0
    # The preview for "Got it" was the interval the rating then gave.
    assert revealed["previews"]["3"] == after["schedule"]["in"]

    (image,) = make(c, "image_labels", {"image": "/api/media/abc.png", "header": "The heart", "shapes": [{"ord": 1, "shape": "rect", "left": 0.1, "top": 0.1, "width": 0.2, "height": 0.1, "text": "Aorta"}]})
    prompt = card_next({"card": image["id"]})["card"]["prompt"]
    assert prompt["active"] == 1 and "Aorta" not in json.dumps(prompt)
    assert c.post(f"/api/cards/{image['id']}/reveal", json={}).json()["answer"]["shapes"][0]["text"] == "Aorta"


def test_short_answers_are_graded_and_can_be_overruled(client, monkeypatch):
    c, db, script = client
    (card,) = make(c, "short_answer", SHORT)
    full = c.post(f"/api/cards/{card['id']}/answer", json={"response": {"text": "Rinsing removes the static electricity, and the tea calibrates the marmalade."}, "confidence": 2}).json()
    assert (full["verdict"], full["rating"]) == ("correct", 3) and ("grader", "grade") in script.calls
    assert full["answer"]["rubric"] == SHORT["rubric"] and [p["met"] for p in full["grade"]["points"]] == [True, True]
    half = c.post(f"/api/cards/{card['id']}/answer", json={"response": {"text": "Rinsing removes the static electricity from it."}, "confidence": 3}).json()
    assert (half["verdict"], half["rating"]) == ("partial", 2)
    # Overruled: the verdict's rating at the confidence tapped.
    over = c.post(f"/api/cards/reviews/{half['review_id']}/rate", json={"verdict": "correct"}).json()
    assert (over["verdict"], over["rating"]) == ("correct", 4) and store.reviews(db, card["id"])[-1]["verdict"] == "correct"
    assert c.post(f"/api/cards/{card['id']}/answer", json={"response": {"text": " "}, "confidence": 2}).status_code == 422

    async def down(*a, **k):
        raise RuntimeError("offline")

    monkeypatch.setattr(grading, "grade_short", down)
    pending = c.post(f"/api/cards/{card['id']}/answer", json={"response": {"text": "Because of the tea."}, "confidence": 2}).json()
    assert pending["pending"] and pending["verdict"] is None and pending["rating"] == 1 and pending["answer"]["answer"] == SHORT["answer"]


def test_a_new_version_comes_back_verified(client):
    c, db, script = client
    (calc,) = make(c, "calculation", QUIZ[2])
    first = card_next()["card"]
    c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "41"}, "confidence": 2, "version": first["version"]})
    assert ("varier", "vary") in script.calls  # in the background, after the answer was returned
    again = card_next({"card": calc["id"]})["card"]
    assert again["varied"] and again["version"] != first["version"] and "three legs" in again["prompt"]["question"]
    # Graded against the version shown, even if another was stored since.
    out = c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "41"}, "confidence": 2, "version": first["version"]}).json()
    assert out["verdict"] == "correct"
    out = c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "18"}, "confidence": 2, "version": again["version"]}).json()
    assert out["verdict"] == "correct" and out["answer"]["answer"] == "18"
    assert c.post(f"/api/cards/{calc['id']}/answer", json={"response": {"text": "18"}, "confidence": 2, "version": "000000000000"}).status_code == 409
    # Turned off for the card: its version goes, and none is asked for.
    n = script.calls.count(("varier", "vary"))
    off = c.patch(f"/api/cards/{calc['id']}", json={"varies": False}).json()
    assert off["variant"] is None and not off["varied"]
    c.post(f"/api/cards/{calc['id']}/reveal", json={})
    assert script.calls.count(("varier", "vary")) == n


def test_scopes_counts_and_the_new_card_allowance(client):
    c, db, _ = client
    settings = __import__("margin.config", fromlist=["x"]).get_settings()
    book = add_book(db)
    for q in QUIZ:
        make(c, q["type"], q, book_id=book, tags=["The_Zorblatt_Manual::Chapter_1"])
    make(c, "self_check", {"front": "Elsewhere", "back": "b"}, deck="Other")
    scopes = card_scopes()
    assert [d["name"] for d in scopes["decks"]] == ["Other", "Zorblatts"] and scopes["counts"]["total"] == 5
    assert scopes["books"][0]["title"] == "The Zorblatt Manual" and scopes["books"][0]["sections"][0]["tag"] == "The_Zorblatt_Manual::Chapter_1"
    assert card_next({"book": book})["counts"]["total"] == 4
    assert card_next({"tag": "The_Zorblatt_Manual::Chapter_1"})["counts"]["total"] == 4
    settings.cards_new_per_day = 1
    first = card_next({"book": book})["card"]
    c.post(f"/api/cards/{first['id']}/answer", json={"response": {"choice": 1}, "confidence": 3})
    nxt = card_next({"book": book, "skip": first["id"]})
    assert nxt["card"] is None and nxt["counts"]["new"] == 0 and nxt["next_due"] and card_scopes()["new_left_today"] == 0
    # Skipped this session: never shown again in it.
    settings.cards_new_per_day = 20
    one = card_next({"book": book})["card"]["id"]
    assert card_next({"book": book, "exclude": one})["card"]["id"] != one


def test_rewards_and_stats(client):
    c, db, _ = client
    status = c.get("/api/rewards").json()
    assert status["xp"] == 0 and status["level"] == 1 and status["events"] == [] and status["enabled"] and len(status["achievements"]) == 23
    since = status["last_event_id"]
    (card,) = make(c, "truefalse", QUIZ[1])
    c.post(f"/api/cards/{card['id']}/answer", json={"response": {"value": False}, "confidence": 2})
    status = c.get("/api/rewards", params={"since": since}).json()
    assert status["xp"] == 15 and status["today"] == 1 and status["streak"] == 1
    assert [e["kind"] for e in status["events"]][:1] == ["xp"] and "first" in [e.get("achievement") for e in status["events"]]
    done = c.post("/api/rewards/finished", json={"caught_up": True}).json()
    assert "caught_up" in [e.get("achievement") for e in done["events"]] and done["goal_met"]
    deck = store.deck_by_name(db, "Zorblatts")["id"]
    s = c.get("/api/cards/stats", params={"deck": deck}).json()
    assert s["counts"]["total"] == 1 and s["today"]["reviews"] == 1 and len(s["forecast"]) == 30
    assert c.get("/api/cards/stats", params={"deck": deck + 100}).json()["counts"]["total"] == 0


def test_rewards_reset(client):
    c, db, _ = client
    (card,) = make(c, "truefalse", QUIZ[1])
    c.post(f"/api/cards/{card['id']}/answer", json={"response": {"value": False}, "confidence": 2})
    assert c.get("/api/rewards").json()["xp"] > 0
    out = c.post("/api/rewards/reset").json()
    assert (out["xp"], out["level"], out["streak"], out["today"], out["events"]) == (0, 1, 0, 0, [])
    assert not any(a["unlocked_at"] for a in out["achievements"])
    assert c.get("/api/rewards").json()["xp"] == 0, "a later catch-up does not bring it back"
    assert db.val("SELECT COUNT(*) FROM card_reviews") == 1, "the review stays"


def test_media(client):
    c, db, _ = client
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 64
    up = c.post("/api/media", files={"file": ("heart.png", png, "image/png")}).json()
    assert up["url"] == f"/api/media/{up['name']}" and up["name"].endswith(".png")
    assert c.post("/api/media", files={"file": ("again.png", png, "image/png")}).json() == up  # one file per content
    got = c.get(up["url"])
    assert got.status_code == 200 and got.content == png and got.headers["content-type"] == "image/png"
    assert c.post("/api/media", files={"file": ("notes.txt", b"hello", "text/plain")}).status_code == 415
    svg = c.post("/api/media", files={"file": ("x.svg", b"<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml")}).json()
    assert "sandbox" in c.get(svg["url"]).headers["content-security-policy"]
    for bad in ("..%2Fmargin.db", "nope.png", ".hidden"):
        assert c.get(f"/api/media/{bad}").status_code == 404


def test_fitting_the_fsrs_parameters(client, monkeypatch):
    from margin.cards import schedule

    c, db, _ = client
    st = c.get("/api/cards/fsrs").json()
    assert st["custom"] is False and len(st["parameters"]) == 21 and st["optimizable_reviews"] == 0 and st["min_optimize_reviews"] == schedule.MIN_OPTIMIZE_REVIEWS
    r = c.post("/api/cards/fsrs/optimize")
    assert r.status_code == 409 and "at least" in r.json()["detail"], "too few reviews: nothing is fitted"
    monkeypatch.setattr(schedule, "MIN_OPTIMIZE_REVIEWS", 0)
    import margin.api.cards as cards_api

    monkeypatch.setattr(cards_api, "fsrs_status", lambda d, real=cards_api.fsrs_status: {**real(d), "can_optimize": True})
    fitted = [w * 1.01 for w in schedule.parameters(None)]
    monkeypatch.setattr(schedule, "fit", lambda logs: fitted)
    r = c.post("/api/cards/fsrs/optimize").json()
    assert r["changed"] and r["custom"] and r["parameters"] == pytest.approx(fitted)
    assert c.post("/api/cards/fsrs/optimize").json()["changed"] is False, "the same fit again changes nothing"
    back = c.post("/api/cards/fsrs/reset").json()
    assert back["custom"] is False and back["parameters"] == pytest.approx(list(schedule.parameters(None)))
