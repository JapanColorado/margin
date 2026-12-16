"""Note types (docs/api.md, "Note types"; cards/notetypes.py, cards/notetype_ai.py): the template
language, checking, the CRUD endpoints, cards of a note type in Practice, editing a note type under
its cards, and Claude's design, fill and convert with a stand-in model."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from margin import llm as llm_mod
from margin.cards import notetype_ai, notetypes, store
from margin.cards.notetypes import FIELD_CLOSE as C
from margin.cards.notetypes import FIELD_OPEN as O
from margin.cards.notetypes import NoteType, NoteTypeError

from .cards_util import card_next

EVENT = {
    "name": "Event",
    "fields": [{"name": "Event"}, {"name": "Date"}, {"name": "Why"}],
    "templates": [
        {"name": "Date", "front": "<div class=event>{{Event}}</div>", "back": "{{FrontSide}}<hr id=answer><div class=date>{{Date}}</div>{{#Why}}<div>{{Why}}</div>{{/Why}}"},
        {"name": "Event", "front": "{{#Date}}<div class=date>{{Date}}</div>{{/Date}}", "back": "{{FrontSide}}<hr id=answer>{{Event}}"},
    ],
    "css": ".card { text-align: center; } .night_mode .date { color: #fc9; }",
}  # fmt: skip


@pytest.fixture
def client(env):
    from margin.api.app import create_app

    _, db, script = env
    with TestClient(create_app()) as c:
        yield c, db, script


def fake(handler):
    """Install a stand-in model for this test (the env fixture puts its own back afterwards)."""
    f = llm_mod.FakeLLM(handler)
    llm_mod.set_llm(f)
    return f


def new_type(c, body=EVENT) -> dict:
    r = c.post("/api/note-types", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def make(c, nt_id: int, fields: dict, deck="History") -> list[dict]:
    r = c.post("/api/cards", json={"type": "custom", "note_type_id": nt_id, "fields": fields, "deck": deck})
    assert r.status_code == 200, r.text
    return r.json()["cards"]


def make_plain(c, type_: str, fields: dict) -> list[dict]:
    r = c.post("/api/cards", json={"type": type_, "fields": fields, "deck": "Old"})
    assert r.status_code == 200, r.text
    return r.json()["cards"]


# ---------------------------------------------------------------- the template language


def test_render_sections_filters_and_marks():
    values = {"Front": "Gauss", "Back": "*flux*", "Extra": "", "Hint": "<b>closed</b> surface"}
    assert notetypes.render("{{Front}}", values) == f"{O}Gauss{C}"
    assert notetypes.render("{{Front}}", values, marks=False) == "Gauss"
    assert notetypes.render("{{ front }}", values, marks=False) == "Gauss"  # names match without case or spaces
    assert notetypes.render("a{{#Extra}}[{{Extra}}]{{/Extra}}b{{^Extra}}none{{/Extra}}", values, marks=False) == "abnone"
    assert notetypes.render("{{#Back}}<i>{{Back}}</i>{{/Back}}{{^Back}}x{{/Back}}", values, marks=False) == "<i>*flux*</i>"
    assert notetypes.render("{{#Front}}{{#Back}}both{{/Back}}{{/Front}}", values, marks=False) == "both"  # nested
    assert notetypes.render("{{text:Hint}}", values, marks=False) == "closed surface"
    assert notetypes.render("{{type:Back}}|{{tts en_US:Front}}|{{Tags}}|{{Deck}}", values) == "|||"
    assert notetypes.render("<!-- {{Front}} -->{{Back}}", values, marks=False) == "*flux*"
    front = notetypes.render("{{Front}}", values)
    assert notetypes.render("{{FrontSide}}<hr id=answer>{{Back}}", values, front) == f"{O}Gauss{C}<hr id=answer>{O}*flux*{C}"
    assert notetypes.strip_marks(front) == "Gauss"
    assert notetypes.render("{{Missing}}", values) == ""


def test_card_ords_and_card_data():
    nt = notetypes.clean(EVENT["name"], [f["name"] for f in EVENT["fields"]], EVENT["templates"], EVENT["css"])
    assert notetypes.card_ords(nt, {"Event": "Battle of Hastings", "Date": "1066", "Why": ""}) == [0, 1]
    assert notetypes.card_ords(nt, {"Event": "Battle of Hastings", "Date": "", "Why": ""}) == [0]  # an empty front makes no card
    assert notetypes.card_ords(nt, {"Event": "<b> </b>&nbsp;", "Date": "", "Why": ""}) == []
    assert notetypes.card_ords(nt, {"Event": '<img src="a.png">', "Date": "", "Why": ""}) == [0]  # an image is not blank
    data = notetypes.card_data(nt, {"Event": "Hastings", "Date": "1066", "Why": "Normans"}, 0)
    assert data["type"] == "custom" and data["template"] == "Date" and data["html"]
    assert data["question"] == f"<div class=event>{O}Hastings{C}</div>"
    assert data["answer"].startswith(data["question"] + "<hr id=answer>") and f"{O}Normans{C}" in data["answer"]


def test_clean_refuses_bad_note_types():
    ok = [{"name": "Card 1", "front": "{{A}}", "back": ""}]
    for fields, templates, message in [
        ([], ok, "at least one field"),
        (["A", "a"], ok, "Two fields"),
        (["A", "Front:Side"], ok, "can't hold"),
        (["A", "Tags"], ok, "something else"),
        (["A", " "], ok, "needs a name"),
        (["A"], [], "at least one card template"),
        (["A"], [{"name": "x", "front": "  ", "back": "{{A}}"}], "front is empty"),
        ([f"F{i}" for i in range(31)], ok, "At most"),
    ]:
        with pytest.raises(NoteTypeError, match=message):
            notetypes.clean("T", fields, templates)
    with pytest.raises(NoteTypeError, match="needs a name"):
        notetypes.clean("  ", ["A"], ok)
    nt = notetypes.clean("  My   type ", [" A  b "], [{"name": "", "front": "{{A b}}", "back": ""}])
    assert nt.name == "My type" and nt.fields == ["A b"] and nt.templates[0]["name"] == "Card 1"


def test_clean_css():
    css = '@import url("https://evil.example/x.css"); .card { background: url(https://evil.example/t.png) } .b { background: url("pic.png") } .c { background: url(/api/media/x.jpg) }'
    out = notetypes.clean_css(css)
    assert "@import" not in out and "evil" not in out
    assert "background: none" in out and 'url("/api/media/pic.png")' in out and 'url("/api/media/x.jpg")' in out
    assert notetypes.clean_css(".a { background: url(../secret) }") == ".a { background: none }"
    with pytest.raises(NoteTypeError):
        notetypes.clean_css("x" * (notetypes.MAX_CSS_CHARS + 1))


# ---------------------------------------------------------------- the CRUD endpoints and cards of a note type


def test_create_list_get_and_cards_in_practice(client):
    c, db, _ = client
    nt = new_type(c)
    assert nt["fields"] == ["Event", "Date", "Why"] and len(nt["templates"]) == 2 and nt["notes"] == 0 and nt["cards"] == 0
    assert c.post("/api/note-types", json={**EVENT, "fields": []}).status_code == 422
    assert c.get(f"/api/note-types/{nt['id']}").json()["name"] == "Event"
    assert c.get("/api/note-types/999").status_code == 404

    cards = make(c, nt["id"], {"Event": "Battle of **Hastings**", "Date": "1066", "Why": "Normans"})
    assert [(x["ord"], x["type"], x["note_type_id"]) for x in cards] == [(0, "custom", nt["id"]), (1, "custom", nt["id"])]
    assert cards[0]["question"] == "Battle of Hastings" and cards[0]["answer"] == "1066 Normans"
    (only,) = make(c, nt["id"], {"Event": "Magna Carta", "Date": ""})  # no date: the date-first card is not made
    assert only["ord"] == 0
    assert c.post("/api/cards", json={"type": "custom", "fields": {"Event": "x"}}).status_code == 422  # no note_type_id
    assert c.post("/api/cards", json={"type": "custom", "note_type_id": nt["id"], "fields": {"Date": "", "Event": ""}}).status_code == 422
    listed = c.get("/api/note-types").json()["note_types"]
    assert [(x["name"], x["notes"], x["cards"]) for x in listed] == [("Event", 2, 3)]

    shown = card_next({"card": cards[0]["id"]})["card"]
    assert shown["self_rated"] and shown["type"] == "custom" and shown["prompt"]["html"]
    assert "Hastings" in shown["prompt"]["question"] and "1066" not in json.dumps(shown) and "Normans" not in json.dumps(shown)
    assert shown["note_type"] == {"id": nt["id"], "name": "Event", "css": EVENT["css"], "template": shown["note_type"]["template"]} and shown["note_type"]["template"] in (1, 2)
    revealed = c.post(f"/api/cards/{cards[0]['id']}/reveal", json={"version": shown["version"]}).json()
    assert "1066" in revealed["answer"]["answer"] and revealed["pending"]
    assert c.post(f"/api/cards/reviews/{revealed['review_id']}/rate", json={"rating": 3}).json()["rating"] == 3


def test_editing_a_note_type_under_its_cards(client):
    c, db, _ = client
    nt = new_type(c)
    a = make(c, nt["id"], {"Event": "Hastings", "Date": "1066", "Why": "Normans"})
    b = make(c, nt["id"], {"Event": "Waterloo", "Date": "1815", "Why": ""})
    c.post(f"/api/cards/{a[1]['id']}/reveal", json={})  # a reviewed card of the template about to go
    edit = {
        "name": "Dated event",
        "fields": [{"name": "Happening", "from_name": "Event"}, {"name": "Year", "from_name": "Date"}],  # Why is dropped
        "templates": [{"name": "Forward", "front": "{{Happening}}", "back": "{{FrontSide}}<hr id=answer>{{Year}}", "from_index": 0}],
        "css": "",
    }
    check = c.post(f"/api/note-types/{nt['id']}/check", json=edit).json()
    assert check == {"fields_emptied": {"Why": 1}, "cards_deleted": 2, "reviewed_deleted": 1, "loses": True}
    assert c.patch(f"/api/note-types/{nt['id']}", json=edit).status_code == 409
    assert store.card(db, a[1]["id"]) is not None  # nothing changed
    bad = {**edit, "fields": [{"name": "Happening", "from_name": "Event"}, {"name": "Year", "from_name": "Event"}]}
    assert c.patch(f"/api/note-types/{nt['id']}", json={**bad, "confirm": True}).status_code == 422

    saved = c.patch(f"/api/note-types/{nt['id']}", json={**edit, "confirm": True}).json()
    assert saved["name"] == "Dated event" and saved["fields"] == ["Happening", "Year"] and saved["cards"] == 2
    assert store.card(db, a[1]["id"]) is None and store.card(db, b[1]["id"]) is None
    assert store.card(db, a[0]["id"]) is not None  # its card of the kept template stays, same id
    detail = c.get(f"/api/cards/{a[0]['id']}").json()
    assert detail["fields"] == {"Happening": "Hastings", "Year": "1066"}
    assert "Hastings" in store.data(store.card(db, a[0]["id"]))["question"]
    # Nothing lost: no confirm needed. A template whose front is empty for every note leaves them with no card: refused.
    rename = {**edit, "fields": [{"name": "Happening", "from_name": "Happening"}, {"name": "Year", "from_name": "Year"}], "templates": [{**edit["templates"][0], "from_index": 0}]}
    assert c.patch(f"/api/note-types/{nt['id']}", json={**rename, "css": ".card{}"}).status_code == 200
    empty = {**rename, "templates": [{"name": "X", "front": "{{#Nothing}}x{{/Nothing}}", "back": "", "from_index": 0}]}
    assert c.patch(f"/api/note-types/{nt['id']}", json=empty).status_code == 422


def test_delete_refused_while_in_use(client):
    c, db, _ = client
    nt = new_type(c)
    (card, _) = make(c, nt["id"], {"Event": "Hastings", "Date": "1066"})
    assert c.delete(f"/api/note-types/{nt['id']}").status_code == 409
    c.post("/api/cards/bulk", json={"action": "delete", "ids": [x["id"] for x in store.group_cards(db, card["group_id"])]})
    assert c.delete(f"/api/note-types/{nt['id']}").json() == {"deleted": 1}
    assert c.get(f"/api/note-types/{nt['id']}").status_code == 404


def test_a_card_changed_into_a_note_type_keeps_its_id_and_reviews(client):
    c, db, _ = client
    nt = new_type(c)
    (card,) = make_plain(c, "self_check", {"front": "Hastings", "back": "1066"})
    revealed = c.post(f"/api/cards/{card['id']}/reveal", json={}).json()
    c.post(f"/api/cards/reviews/{revealed['review_id']}/rate", json={"rating": 3})
    r = c.patch(f"/api/cards/{card['id']}", json={"type": "custom", "note_type_id": nt["id"], "fields": {"Event": "Hastings", "Date": "1066"}})
    assert r.status_code == 200, r.text
    rows = store.group_cards(db, card["group_id"])
    assert [x["ord"] for x in rows] == [0, 1] and rows[0]["id"] == card["id"] and len(store.reviews(db, card["id"])) == 1
    group = store.group(db, card["group_id"])
    assert group["kind"] == "custom" and group["note_type_id"] == nt["id"]
    assert c.patch(f"/api/cards/{card['id']}", json={"type": "custom", "note_type_id": 999, "fields": {"Event": "x"}}).status_code == 404


# ---------------------------------------------------------------- with Claude


def designer(reply):
    """A stand-in for the maker role's note-type design: `reply` (or reply(prompt) when callable)."""
    calls = []

    def handler(role, system, prompt, schema, docs):
        assert role == notetype_ai.ROLE and "<request>" in prompt
        calls.append(prompt)
        return reply(prompt) if callable(reply) else reply

    return handler, calls


DESIGNED = {
    "name": "Era and event",
    "fields": [{"name": "Event", "from_name": None}, {"name": "Date", "from_name": None}],
    "templates": [{"name": "Date", "front": "<div class=event>{{Event}}</div>", "back": "{{FrontSide}}<hr id=answer><div class=date>{{Date}}</div>", "from_index": None}],
    "css": '@import url("https://fonts.example/x.css"); .card { font-family: Georgia, serif; } .date { font-size: 2em; color: rgba(0,0,0,.6) } .night_mode .date { color: rgba(255,255,255,.7) }',
    "summary": "  An event on the front, its date large on the back.  ",
}  # fmt: skip


def test_design_returns_a_cleaned_draft(client):
    c, db, _ = client
    handler, calls = designer(DESIGNED)
    fake(handler)
    assert c.post("/api/note-types/design", json={"request": "  "}).status_code == 422
    out = c.post("/api/note-types/design", json={"request": "event on the front, the date large on the back"}).json()
    draft = out["note_type"]
    assert out["summary"] == "An event on the front, its date large on the back."
    assert draft["name"] == "Era and event" and [f["name"] for f in draft["fields"]] == ["Event", "Date"]
    assert "@import" not in draft["css"] and ".night_mode .date" in draft["css"]
    assert all(f["from_name"] is None for f in draft["fields"]) and draft["templates"][0]["from_index"] is None
    assert "the date large" in calls[0] and "<current>" not in calls[0] and "<sample_notes>" not in calls[0]
    assert c.post("/api/note-types", json=draft).status_code == 200  # the page can save it as it is


def test_restyle_keeps_references_to_current_and_drops_others(client):
    c, db, _ = client
    nt = new_type(c)
    make(c, nt["id"], {"Event": "Battle of Hastings", "Date": "1066", "Why": "Normans"})
    current = {**EVENT, "fields": [{"name": "Event", "from_name": "Event"}, {"name": "Year", "from_name": "Date"}, {"name": "Why", "from_name": "Why"}],
               "templates": [{**t, "from_index": i} for i, t in enumerate(EVENT["templates"])]}  # fmt: skip
    current["templates"][0]["back"] = "{{FrontSide}}<hr id=answer>{{Year}}"
    current["templates"][1]["front"] = "{{Year}}"
    reply = {
        "name": "Event",
        "fields": [{"name": "Event", "from_name": "Event"}, {"name": "Year", "from_name": "Year"}, {"name": "Notes", "from_name": "Nope"}, {"name": "Again", "from_name": "Event"}],
        "templates": [
            {"name": "Date", "front": "<div class=event>{{Event}}</div>", "back": "{{FrontSide}}<hr id=answer>{{Year}}", "from_index": 0},
            {"name": "New", "front": "{{Notes}}", "back": "{{Again}}", "from_index": 7},
            {"name": "Dup", "front": "{{Year}}", "back": "", "from_index": 0},
        ],
        "css": ".card { font-size: 1.2em }", "summary": "Bigger text.",
    }  # fmt: skip
    handler, calls = designer(reply)
    fake(handler)
    out = c.post("/api/note-types/design", json={"request": "bigger text", "current": current, "note_type_id": nt["id"]}).json()["note_type"]
    assert [f["from_name"] for f in out["fields"]] == ["Event", "Year", None, None]
    assert [t["from_index"] for t in out["templates"]] == [0, None, None]
    prompt = calls[0]
    assert "<current>" in prompt and '"index": 1' in prompt and "<sample_notes>" in prompt
    assert '"Year": "1066"' in prompt  # the samples use the editor's (renamed) field names
    assert c.post("/api/note-types/design", json={"request": "x", "note_type_id": 999}).status_code == 404


def test_design_is_asked_again_once_then_refused(client):
    c, db, _ = client
    bad = {**DESIGNED, "templates": [{"name": "x", "front": "{{Event}}<script>alert(1)</script>", "back": "", "from_index": None}]}
    unknown = {**DESIGNED, "templates": [{"name": "x", "front": "{{Era}}", "back": "", "from_index": None}]}
    replies = [bad, DESIGNED]
    handler, calls = designer(lambda prompt: replies.pop(0))
    fake(handler)
    out = c.post("/api/note-types/design", json={"request": "events"})
    assert out.status_code == 200 and len(calls) == 2 and "could not be used" in calls[1] and "script" in calls[1]

    replies[:] = [unknown, {"name": "", "fields": [], "templates": [], "css": "", "summary": ""}]
    calls.clear()
    r = c.post("/api/note-types/design", json={"request": "events again"})
    assert r.status_code == 502 and "could not be used" in r.json()["detail"] and len(calls) == 2
    assert "names era, which is not one of the fields" in calls[1]  # the reason for the retry

    def broken(role, system, prompt, schema, docs):
        raise llm_mod.LLMError("down")

    fake(broken)
    assert c.post("/api/note-types/design", json={"request": "events"}).status_code == 502


def filler(make_fields):
    """A stand-in for the fill request: make_fields(card) -> the proposal for one card of <cards>."""
    calls = []

    def handler(role, system, prompt, schema, docs):
        assert role == notetype_ai.ROLE and "<note_type>" in prompt
        cards = json.loads(prompt.split("<cards>\n", 1)[1].split("\n</cards>", 1)[0])
        calls.append(cards)
        return {"notes": [{"id": card["id"], "fields": [{"name": k, "value": v} for k, v in make_fields(card).items()], "problem": None} for card in cards]}

    return handler, calls


def test_fill_moves_words_and_refuses_new_ones(client):
    c, db, _ = client
    nt = new_type(c)
    (a,) = make_plain(c, "self_check", {"front": "When was the Battle of *Hastings*?", "back": "In **1066**; the Normans won."})
    (b,) = make_plain(c, "self_check", {"front": "When was Waterloo?", "back": "1815"})
    both = make_plain(c, "both_ways", {"front": "Magna Carta", "back": "1215"})
    mine = make(c, nt["id"], {"Event": "Agincourt", "Date": "1415"})[0]

    def split(card):
        if "Waterloo" in card.get("front", ""):  # writes a word the card did not have
            return {"Event": "Battle of Waterloo", "Date": "1815"}
        if card.get("front") == "Magna Carta":  # puts everything in a field no front shows
            return {"Event": "", "Date": "", "Why": "Magna Carta 1215"}
        return {"Event": "Battle of Hastings", "Date": "1066", "Why": "The Normans won"}  # rearranged, case and marks changed

    handler, calls = filler(split)
    fake(handler)
    ids = [a["id"], b["id"], both[0]["id"], both[1]["id"], mine["id"], 99999]
    notes = c.post(f"/api/note-types/{nt['id']}/fill", json={"card_ids": ids}).json()["notes"]
    assert [n["group_id"] for n in notes] == [a["group_id"], b["group_id"], both[0]["group_id"], mine["group_id"]]  # a group once; unknown ids skipped
    first, second, third, fourth = notes
    assert first["fields"] == {"Event": "Battle of Hastings", "Date": "1066", "Why": "The Normans won"} and first["problem"] is None
    assert first["type"] == "self_check" and first["before"] == "When was the Battle of Hastings? · In 1066; the Normans won."
    assert second["fields"] is None and second["problem"] == "Claude added words the card did not have: battle, of."
    assert third["card_ids"] == [both[0]["id"], both[1]["id"]] and third["fields"] is None and "make no card" in third["problem"]
    assert fourth["problem"] == "Already of this note type." and fourth["fields"] is None
    assert len(calls) == 1 and len(calls[0]) == 3  # one request, without the note already of this type
    assert calls[0][0]["type"] == "Self-check" and calls[0][0]["back"] == "In **1066**; the Normans won."

    (img,) = make_plain(c, "self_check", {"front": "Hastings", "back": "1066"})
    handler, _ = filler(lambda card: {"Event": 'Hastings <img src="https://x.example/p.png">', "Date": "1066"})
    fake(handler)
    (note,) = c.post(f"/api/note-types/{nt['id']}/fill", json={"card_ids": [img["id"]]}).json()["notes"]
    assert note["fields"] is None and "image or link" in note["problem"]


def test_fill_at_most_twenty_notes(client):
    c, db, _ = client
    nt = new_type(c)
    ids = [make_plain(c, "self_check", {"front": f"Q{i}", "back": "A"})[0]["id"] for i in range(21)]
    handler, calls = filler(lambda card: {"Event": card["front"], "Date": card["back"]})
    fake(handler)
    r = c.post(f"/api/note-types/{nt['id']}/fill", json={"card_ids": ids})
    assert r.status_code == 422 and not calls
    both = make_plain(c, "both_ways", {"front": "F", "back": "B"})
    assert len(c.post(f"/api/note-types/{nt['id']}/fill", json={"card_ids": ids[:19] + [x["id"] for x in both]}).json()["notes"]) == 20
    assert c.post("/api/note-types/999/fill", json={"card_ids": ids[:1]}).status_code == 404


def test_convert_moves_groups_and_keeps_cards(client):
    c, db, _ = client
    nt = new_type(c)
    (a,) = make_plain(c, "self_check", {"front": "When was Hastings?", "back": "1066"})
    pair = make_plain(c, "both_ways", {"front": "Magna Carta", "back": "1215"})
    for card in (a, pair[1]):
        c.post(f"/api/cards/{card['id']}/reveal", json={})
    notes = [{"group_id": a["group_id"], "fields": {"Event": "Hastings", "Date": "1066"}}, {"group_id": pair[0]["group_id"], "fields": {"Event": "Magna Carta", "Date": "1215"}}]

    bad = [notes[0], {"group_id": pair[0]["group_id"], "fields": {"Event": "", "Date": ""}}]
    r = c.post(f"/api/note-types/{nt['id']}/convert", json={"notes": bad})
    assert r.status_code == 422 and "Magna Carta" in r.json()["detail"]
    assert store.group(db, a["group_id"])["kind"] == "self_check"  # nothing converted

    assert c.post(f"/api/note-types/{nt['id']}/convert", json={"notes": notes}).json() == {"converted": 2}
    for card in (a, *pair):
        row = store.card(db, card["id"])
        assert row is not None and store.group(db, card["group_id"])["note_type_id"] == nt["id"]
    assert store.group_cards(db, a["group_id"])[0]["id"] == a["id"]
    assert len(store.reviews(db, a["id"])) == 1 and len(store.reviews(db, pair[1]["id"])) == 1
    assert "Hastings" in store.data(store.card(db, a["id"]))["question"] and store.data(store.card(db, pair[1]["id"]))["template"] == "Event"
    assert len(store.group_cards(db, a["group_id"])) == 2  # the self-check's one card, and the date-first card added
    assert c.get(f"/api/note-types/{nt['id']}").json()["notes"] == 2
    assert c.post(f"/api/note-types/{nt['id']}/convert", json={"notes": [{"group_id": 99999, "fields": {"Event": "x"}}]}).status_code == 404


def test_words_and_check_fill():
    nt = NoteType(1, "T", ["A", "B"], [{"name": "c", "front": "{{A}}", "back": "{{B}}"}])
    source = ["What is $\\frac{a}{b}$, said <b>Gauss</b>?", "{{c1::Flux::a hint}}"]
    assert notetype_ai.added_words(source, ["\\(\\frac{a}{b}\\)", "GAUSS: what is, said"]) == []
    assert notetype_ai.added_words(source, ["flux", "hint"]) == []
    assert notetype_ai.added_words(source, ["\\(\\dfrac{a}{b}\\)", "Gauss's law"]) == ["\\dfrac", "gauss's", "law"]
    assert notetype_ai.added_words(["Coulomb’s law"], ["Coulomb", "coulomb's LAW"]) == []
    assert notetype_ai.check_fill(nt, source, {"A": "Gauss", "B": "flux"}) == ({"A": "Gauss", "B": "flux"}, None)
    assert notetypes.clean_fields(nt, {"a": "x", "B": None, "C": "dropped"}) == {"A": "x", "B": ""}
    assert notetype_ai.check_fill(nt, source, {"A": "", "B": "flux"}) == (None, "These fields make no card: every card's front is empty.")
    fields, problem = notetype_ai.check_fill(nt, source, {"A": "a b c d e f g h"})
    assert fields is None and problem == "Claude added words the card did not have: c, d, e, f, g and 1 more."
