"""Make a deck with Claude and Improve with Claude (cards/maker.py, api/questions.py), with the
scripted `maker` in tests/conftest.py: drafts written by a job, calculation and choice cards run
through the Verifier with its disagreements flagged, follow-ups, retries, saving, and undoing a
rewrite. Nothing reaches the learner's cards before the draft is saved."""

from __future__ import annotations

import json
import time

import pytest
from fastapi.testclient import TestClient

from margin import llm as llm_mod
from margin.cards import maker, schedule, store

from .cards_util import NOW, add_book, quiz_cards, self_check_cards


@pytest.fixture
def client(env):
    from margin.api.app import create_app

    _, db, script = env
    with TestClient(create_app()) as c:
        yield c, db, script


def by_text(db, draft_id) -> dict:
    """The draft's items by the text of their first proposed card (or of the card they rewrite)."""
    out = {}
    for it in maker.live_items(db, draft_id):
        parts = maker.specs(it["proposal"])
        if parts:
            f = parts[0]["fields"]
            key = f.get("question") or f.get("front") or f.get("text")
        else:
            key = store.group(db, store.card(db, it["card_id"])["group_id"])["sort_text"] if it["card_id"] else it["reason"]
        out[key] = it
    return out


def check_names(it) -> list[str]:
    return [c["name"] for part in json.loads(it["checks"] or "[]") if part for c in part["checks"] if not c["ok"]]


async def test_a_new_deck_is_drafted_verified_then_saved(env):
    _, db, script = env
    draft_id = maker.start_new(db, "Zorblatt care, please", parent="Pets")
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    d = maker.draft(db, draft_id)
    assert (d["status"], d["deck"], d["note"], d["error"]) == ("ready", "Pets::Zorblatt care", "I left out storage.", "")
    items = by_text(db, draft_id)
    assert len(items) == 7 and store.count_cards(db) == 0  # nothing saved yet

    rinse = items["A zorblatt is rinsed for 6 seconds a leg and has three legs. What is its rinse time?"]
    soak = items["A zorblatt is soaked twice for 5 minutes and dried for 2. How long does it take?"]
    colour = items["Which colour are zorblatts?"]
    legs = items["How many legs do two zorblatts have?"]
    assert rinse["checked"] and json.loads(rinse["checks"])[0]["ok"]
    assert not soak["checked"] and "solver" in " ".join(check_names(soak))
    assert not colour["checked"] and check_names(colour)
    assert not legs["checked"] and check_names(legs) == ["exact"]
    assert items["What is a zorblatt rinsed in?"]["checks"] == "" and items["What is a zorblatt rinsed in?"]["checked"]
    error = next(it for it in maker.live_items(db, draft_id) if it["status"] == "error")
    assert "unusable card" in error["reason"]
    assert ("solver", "solve") in script.calls
    counts = maker.counts(db, draft_id)
    assert (counts["proposed"], counts["error"], counts["flagged"], counts["ticked"], counts["new_cards"]) == (6, 1, 3, 3, 4)

    # The learner edits the colour card (it says so, and is ticked), drops the soak one, and saves.
    maker.edit_item(db, draft_id, colour["id"], parts=[{"kind": "choice", "fields": {"question": "Which colour are zorblatts?", "choices": ["Green", "Blue", "Red"], "answer": 2}, "tags": ["colour"]}])
    edited = maker.item(db, colour["id"])
    assert edited["edited"] and edited["checked"]
    maker.edit_item(db, draft_id, soak["id"], drop=True)
    assert maker.item(db, soak["id"])["status"] == "removed"
    with pytest.raises(maker.MakerError):
        maker.edit_item(db, draft_id, error["id"], checked=True)  # an error can't be saved
    out = maker.apply(db, draft_id)
    assert len(out["added"]) == 5 and out["rewritten"] == [] and maker.draft(db, draft_id) is None
    deck = store.deck(db, out["deck_id"])
    assert deck["name"] == "Pets::Zorblatt care" and store.count_cards(db) == 5
    kinds = sorted(store.group(db, store.card(db, i)["group_id"])["kind"] for i in out["added"])
    assert kinds == ["calculation", "choice", "fill_in", "fill_in", "self_check"]


async def test_a_deck_from_a_chapter_links_its_cards_to_the_book(env):
    _, db, _ = env
    book = add_book(db)
    ch = db.insert("chapters", book_id=book, number=1, ord=1, title="Care", page_start=3, page_end=4)
    db.insert("chunks", book_id=book, chapter_id=ch, ord=0, text="Zorblatts are rinsed in cold tea for 41 seconds.", page_start=3, page_end=3)
    assert maker.sources(db)[0]["chapters"][0]["title"] == "Care"
    draft_id = maker.start_new(db, chapter_id=ch)
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    prompt = next(p for role, p in llm_mod.get_llm().calls if role == "maker")
    assert "cold tea for 41 seconds" in prompt and "<book_text title=" in prompt
    added = maker.apply(db, draft_id)["added"]
    row = store.card(db, added[0])
    assert row["book_id"] == book and row["page"] == 2 and "The_Zorblatt_Manual::Care" in store.group(db, row["group_id"])["tags"]
    with pytest.raises(maker.MakerError):
        maker.start_new(db)  # nothing to go on
    with pytest.raises(maker.MakerError):
        maker.start_new(db, chapter_id=999)


async def test_improving_cards_rewrites_splits_keeps_and_can_be_undone(env):
    _, db, _ = env
    quiz = quiz_cards(db)
    rinse_card, store_card = self_check_cards(db)
    schedule.review(db, store_card, 3, now=NOW)
    before = store.card(db, store_card)
    draft_id = maker.start_improve(db, quiz + [rinse_card, store_card], "make them active")
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    d = maker.draft(db, draft_id)
    assert d["status"] == "ready" and d["deck"] == "Zorblatts"
    items = {store.group(db, store.card(db, it["card_id"])["group_id"])["sort_text"]: it for it in maker.live_items(db, draft_id)}
    assert items["How many legs?"]["status"] == "kept"
    assert items["Store it near a window?"]["status"] == "kept" and "cards you answer stay that way" in items["Store it near a window?"]["reason"]
    assert items["Why rinse?"]["status"] == "error" and items["Why rinse?"]["reason"] == "Claude left this card out"
    boiled = items["Rinse time in $\\theta$ units?"]
    assert boiled["status"] == "proposed" and not boiled["checked"] and check_names(boiled) == ["stated_answer"]
    rinse = items["How long is a zorblatt rinsed?"]
    assert rinse["status"] == "proposed" and rinse["checked"] and json.loads(rinse["checks"])[0]["ok"]
    split = items["Where must a zorblatt never be stored?"]
    assert [p["kind"] for p in maker.specs(split["proposal"])] == ["truefalse", "choice"] and split["checked"]
    checks = json.loads(split["checks"])
    assert checks[0] is None and checks[1]["ok"]  # true/false isn't run through the Verifier

    # Retrying asks again only for the card left out (the scripted maker leaves it out again).
    maker.retry(db, draft_id)
    assert maker.item(db, items["Why rinse?"]["id"])["status"] == "pending"
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    assert maker.item(db, items["Why rinse?"]["id"])["status"] == "error"
    assert maker.item(db, rinse["id"])["status"] == "proposed" and len(maker.live_items(db, draft_id)) == 6

    out = maker.apply(db, draft_id)
    assert sorted(out["rewritten"]) == sorted([rinse_card, store_card]) and len(out["added"]) == 1
    rewritten = store.card(db, store_card)
    assert store.group(db, rewritten["group_id"])["kind"] == "truefalse"
    assert (rewritten["stage"], rewritten["due"], rewritten["reps"], rewritten["deck_id"]) == (before["stage"], before["due"], before["reps"], before["deck_id"])
    assert len(store.reviews(db, store_card)) == 1  # its history stays
    new_choice = store.card(db, out["added"][0])
    assert store.group(db, new_choice["group_id"])["kind"] == "choice" and new_choice["deck_id"] == before["deck_id"]
    assert store.group(db, store.card(db, quiz[2])["group_id"])["sort_text"] == "Rinse time in $\\theta$ units?"  # unticked: unchanged

    assert maker.undo_rewrite(db, store_card)
    back = store.card(db, store_card)
    group = store.group(db, back["group_id"])
    assert group["kind"] == "self_check" and json.loads(group["fields"])["front"] == "Where must a zorblatt never be stored?"
    assert back["due"] == before["due"] and store.card(db, out["added"][0]) is None  # the split's other card goes (never practised)
    assert not maker.undo_rewrite(db, store_card)


async def test_follow_ups_change_the_draft_as_it_stands(env):
    _, db, script = env
    draft_id = maker.start_new(db, "Zorblatt care")
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    numbers = {it["number"]: it for it in maker.live_items(db, draft_id)}
    colour = next(n for n, it in numbers.items() if "Which colour" in it["proposal"])
    with pytest.raises(maker.MakerError):
        maker.ask(db, draft_id, "  ")
    maker.ask(db, draft_id, f"drop #1, #{colour} as true or false, add one on rinsing, and rename the deck")
    assert maker.draft(db, draft_id)["status"] == "pending"
    with pytest.raises(maker.MakerError):
        maker.apply(db, draft_id)  # not while Claude is writing
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    d = maker.draft(db, draft_id)
    assert d["status"] == "ready" and d["deck"] == "Zorblatt basics" and ("maker", "follow-up") in script.calls
    assert maker.item(db, numbers[1]["id"])["status"] == "removed"
    tf = maker.item(db, numbers[colour]["id"])
    assert maker.specs(tf["proposal"])[0]["kind"] == "truefalse" and tf["checked"] and tf["checks"] == ""
    newest = maker.live_items(db, draft_id)[-1]
    assert newest["number"] == 8 and "rinsed for 6 seconds" in newest["proposal"] and json.loads(newest["checks"])[0]["ok"]
    # The follow-up was answered once: running the job again asks nothing more.
    calls = len(script.calls)
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    assert len([c for c in script.calls[calls:] if c[0] == "maker"]) == 0
    assert maker.mentioned("make #4 harder and #12-14 shorter") == {4, 12, 13, 14}


async def test_a_failed_request_can_be_retried(env):
    _, db, _ = env
    draft_id = maker.start_new(db, "nothing usable")
    await maker.run_job(db, llm_mod.get_llm(), draft_id)
    d = maker.draft(db, draft_id)
    assert d["status"] == "error" and "nothing to say" in d["error"]
    maker.retry(db, draft_id)
    assert maker.draft(db, draft_id)["status"] == "pending" and json.loads(maker.draft(db, draft_id)["state"])["tries"] == {"0": 1}


def wait(c, draft_id: int) -> dict:
    for _ in range(400):
        view = c.get(f"/api/deck-drafts/{draft_id}").json()
        if view["status"] != "pending":
            return view
        time.sleep(0.05)
    raise AssertionError("the draft was not written")


def test_drafts_through_the_api(client):
    c, db, _ = client
    assert c.post("/api/deck-drafts", json={"mode": "new"}).status_code == 422
    assert c.post("/api/deck-drafts", json={"mode": "improve", "card_ids": []}).status_code == 422
    view = c.post("/api/deck-drafts", json={"mode": "new", "description": "Zorblatt care", "parent": "Pets"}).json()
    assert view["status"] == "pending" and view["job"]["kind"] == "cards_draft"
    view = wait(c, view["id"])
    assert view["status"] == "ready" and view["deck"] == "Pets::Zorblatt care" and view["counts"]["flagged"] == 3
    flagged = [it for it in view["items"] if it["flagged"]]
    assert all(not it["checked"] and it["parts"][0]["check"]["ok"] is False for it in flagged)
    fill = next(it for it in view["items"] if it["parts"] and it["parts"][0]["type"] == "fill_in")
    assert len(fill["parts"][0]["cards"]) == 2  # one card per blank, as practice shows them
    assert c.get("/api/deck-drafts").json()[0]["id"] == view["id"] and "items" not in c.get("/api/deck-drafts").json()[0]

    view = c.patch(f"/api/deck-drafts/{view['id']}", json={"checked": False, "deck": "Pets::Zorblatts"}).json()
    assert view["counts"]["ticked"] == 0 and view["deck"] == "Pets::Zorblatts"
    view = c.patch(f"/api/deck-drafts/{view['id']}/items/{fill['id']}", json={"checked": True}).json()
    assert view["counts"]["ticked"] == 1
    edit = {"parts": [{"type": "self_check", "fields": {"front": "Legs?", "back": "Seven"}, "tags": []}]}
    view = c.patch(f"/api/deck-drafts/{view['id']}/items/{flagged[0]['id']}", json=edit).json()
    assert next(it for it in view["items"] if it["id"] == flagged[0]["id"])["edited"]
    bad = {"parts": [{"type": "fill_in", "fields": {"text": "no blanks"}, "tags": []}]}
    assert c.patch(f"/api/deck-drafts/{view['id']}/items/{fill['id']}", json=bad).status_code == 422
    saved = c.post(f"/api/deck-drafts/{view['id']}/save").json()
    assert (saved["added"], saved["rewritten"], saved["deck"]) == (3, 0, "Pets::Zorblatts")
    assert c.get(f"/api/deck-drafts/{view['id']}").status_code == 404

    # Improving, then undoing a rewrite from the card.
    rinse_card, _ = self_check_cards(db)
    view = wait(c, c.post("/api/deck-drafts", json={"mode": "improve", "card_ids": [rinse_card]}).json()["id"])
    item = view["items"][0]
    assert item["now"]["type"] == "self_check" and item["parts"][0]["type"] == "calculation" and item["checked"]
    assert c.post(f"/api/deck-drafts/{view['id']}/save").json()["rewritten"] == 1
    detail = c.get(f"/api/cards/{rinse_card}").json()
    assert detail["type"] == "calculation" and detail["rewritten_at"]
    assert c.post(f"/api/cards/{rinse_card}/undo-rewrite").json()["type"] == "self_check"
    assert c.post(f"/api/cards/{rinse_card}/undo-rewrite").status_code == 409

    # A follow-up and a discarded draft.
    view = wait(c, c.post("/api/deck-drafts", json={"mode": "new", "description": "Zorblatt care"}).json()["id"])
    asked = c.post(f"/api/deck-drafts/{view['id']}/ask", json={"feedback": "rename the deck"}).json()
    assert asked["status"] == "pending" and asked["asks"][0]["feedback"] == "rename the deck"
    assert wait(c, view["id"])["deck"] == "Zorblatt basics"
    assert c.post(f"/api/deck-drafts/{view['id']}/retry").status_code == 422  # nothing failed
    assert c.delete(f"/api/deck-drafts/{view['id']}").json() == {"deleted": True}
    assert c.get("/api/deck-drafts").json() == []
