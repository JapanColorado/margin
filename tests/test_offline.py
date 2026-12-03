"""Offline practice (api/offline.py, plan 5.8): the batch for a scope, both sides in Practice's
order with their answers encoded, and the sync's replay rules: in the order given, at their own
times, once per event id, a card rebuilt when an answer is older than its last review, a concept
replayed in time order, short answers rated on the device kept as rated, rewards counted from the
synced attempts; and the same answers given online or synced give the same schedules and XP."""

from __future__ import annotations

import base64
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from margin import db as db_mod
from margin import rewards, util
from margin.cards import grading, schedule, store
from margin.learner import model as lm
from margin.util import jdump

from .cards_util import QUIZ, SELF_CHECKS
from .test_learner import book, day  # noqa: F401  (book is a fixture)
from .test_practice_queue import WHEN, mixed  # noqa: F401  (mixed is a fixture)


def unseal(blob: str) -> dict:
    return json.loads(base64.b64decode(blob))


def at(t: datetime) -> None:
    """Margin's clock set to t."""
    util.shift_clock(t - util.now())


@pytest.fixture
def api():
    from margin.api.app import create_app

    with TestClient(create_app()) as c:
        yield c
    util.shift_clock(None)


# ---------------------------------------------------------------- the batch


def test_a_batch_holds_both_sides_in_practices_order(mixed, api):  # noqa: F811
    d, n = mixed["db"], mixed["nodes"]
    keys = {v: k for k, v in n.items()}
    at(WHEN)
    before = (d.val("SELECT COUNT(*) FROM attempts"), d.val("SELECT COUNT(*) FROM card_reviews"))
    b = api.get("/api/practice/offline-batch", params={"book": mixed["book_id"]}).json()
    assert b["scope"]["books"] == [mixed["book_id"]] and b["calibration_levels"] == [0.4, 0.7, 0.95]
    line = [(e["reason"], store.data(store.card(d, e["card"]["id"]))["question"] if e["kind"] == "card" else keys[e["node_id"]]) for e in b["batch"]]
    due = [x for r, x in line if r == "due"]
    assert due[0] == "faded" and due[-1] == "fresh" and set(due[1:3]) == {"a", "b"}, "due work from both sides, the least likely to be recalled first"
    rest = [x for r, x in line if r != "due"]
    # A concept just read gets two problems, a "prove it" pair two; then the new cards, then the card in learning.
    assert rest == ["d", "d", "c", "c", "new1", "new2", "learning"], line
    items = [e for e in b["batch"] if e["kind"] == "item"]
    assert len({e["item"]["item_id"] for e in items}) == len(items), "no question twice"
    for e in items:
        assert "exact" not in json.dumps(e["item"]) and unseal(e["sealed"])["exact"] == 2.0 and not e["item"]["can_mark_unknown"]
    card = next(e for e in b["batch"] if e["kind"] == "card")
    assert "answer" not in json.dumps(card["card"]["prompt"]) and unseal(card["sealed"])["answer"] == "A", "a card's answer travels sealed"
    assert (d.val("SELECT COUNT(*) FROM attempts"), d.val("SELECT COUNT(*) FROM card_reviews")) == before, "making a batch answers nothing"
    assert len(api.get("/api/practice/offline-batch", params={"book": mixed["book_id"], "n": 3}).json()["batch"]) == 3
    # A deck holds cards only; a concept chosen fills up with its other problems (extra practice).
    deck = api.get("/api/practice/offline-batch", params={"deck": store.ensure_deck(d, "Other")}).json()["batch"]
    assert deck == [], "the deck's one card is not due"
    one = api.get("/api/practice/offline-batch", params={"node": n["a"]}).json()["batch"]
    assert [e["reason"] for e in one] == ["due", "extra"] and {e["node_id"] for e in one} == {n["a"]}, "its unanswered problems after the review"


def test_a_batch_names_the_images_its_cards_show(env, api):
    _, d, _ = env
    deck = store.ensure_deck(d, "Anatomy")
    store.add_group(d, "image_labels", {"image": "heart.png", "header": "The heart", "shapes": [{"ord": 1, "shape": "rect", "left": 0.1, "top": 0.1, "width": 0.2, "height": 0.1, "text": "Aorta"}]}, deck)
    store.add_group(d, "self_check", {"front": 'Which valve? <img src="valve.jpg">', "back": "![](/api/media/mitral.png) The mitral"}, deck)
    b = api.get("/api/practice/offline-batch").json()
    assert len(b["batch"]) == 2 and sorted(b["media"]) == ["/api/media/heart.png", "/api/media/mitral.png", "/api/media/valve.jpg"]
    shapes = b["batch"][0]["card"]["prompt"]["shapes"]
    assert all("text" not in s for s in shapes) and unseal(b["batch"][0]["sealed"])["shapes"][0]["text"] == "Aorta"


# ---------------------------------------------------------------- the sync

THE_TEA = "Rinsing removes the static electricity, and the tea calibrates the marmalade."


def seed(d) -> dict:
    """A small world, the same in every database it is made in: a book whose concept b needs a,
    numeric problems on both, a choice and a written problem on b; and the quiz's cards with a
    self-check."""
    bid = d.insert("books", title="T", format="pdf", source_path="/x", sha256="x", n_pages=2, created_at="2026-01-01T00:00:00+00:00")
    ch = d.insert("chapters", book_id=bid, number=1, ord=0, title="One", page_start=1, page_end=2)
    nodes = {k: d.insert("nodes", book_id=bid, chapter_id=ch, key=k, name=k.upper(), kind="concept", description=k, ord=i) for i, k in enumerate("ab")}
    d.insert("edges", book_id=bid, src=nodes["a"], dst=nodes["b"], type="prerequisite", confidence=0.9)
    items = {k: [d.insert("items", book_id=bid, chapter_id=ch, node_id=nodes[k], role="variant", kind="numeric", payload=jdump({"title": f"V{j} {k}", "answer": {"kind": "number"}}), exact=2.0, created_at="2026-01-01T00:00:00+00:00") for j in range(3)] for k in "ab"}
    items["choice"] = d.insert("items", book_id=bid, chapter_id=ch, node_id=nodes["b"], role="variant", kind="choice", payload=jdump({"question_md": "Which?", "options_md": ["x", "y", "z"]}), correct_index=1, created_at="2026-01-01T00:00:00+00:00")
    items["free"] = d.insert(
        "items", book_id=bid, chapter_id=ch, node_id=nodes["b"], role="variant", kind="free", created_at="2026-01-01T00:00:00+00:00",
        payload=jdump({"question_md": "Why rinse it?", "points": ["Rinsing removes static electricity", "Cold tea calibrates the marmalade"], "model_answer_md": "Static and calibration."}),
    )  # fmt: skip
    deck = store.ensure_deck(d, "Zorblatts")
    cards = {}
    for i, q in enumerate([*QUIZ, {"type": "self_check", **SELF_CHECKS[0]}]):
        kind = q["type"]
        fields = {k: v for k, v in q.items() if k != "type"} if kind == "self_check" else q
        g = store.add_group(d, kind, fields, deck, now=1_700_000_000 + i)
        cards[kind] = store.group_cards(d, g)[0]["id"]
    return {"book_id": bid, "nodes": nodes, "items": items, "cards": cards}


def fresh_db(tmp_path, name: str):
    db_mod.set_db(db_mod.DB(tmp_path / f"{name}.db"))
    return db_mod.get_db()


def base_time() -> datetime:
    """Noon, local time, two days ago: well inside a practice day."""
    loc = (util.now() - timedelta(days=2)).astimezone()
    return loc.replace(hour=12, minute=0, second=0, microsecond=0).astimezone(timezone.utc)


# What was answered, in order: (seconds after the start, the event without its time).
SESSION = [
    (0, {"id": "e1", "kind": "item", "item": ("a", 0), "text": "2", "confidence": 2, "latency_ms": 20000, "context": "practice"}),
    (30, {"id": "e2", "kind": "card", "card": "choice", "response": {"choice": 1}, "confidence": 3, "verdict": "correct", "rating": 4}),
    (35, {"id": "e3", "kind": "rate", "of": "e2", "rating": 3}),
    (60, {"id": "e4", "kind": "card", "card": "self_check", "response": None, "rating": 1}),
    (65, {"id": "e5", "kind": "rate", "of": "e4", "rating": 3}),
    (90, {"id": "e6", "kind": "item", "item": ("b", 0), "text": "3", "confidence": 3, "latency_ms": 15000, "context": "practice"}),
    (120, {"id": "e7", "kind": "card", "card": "calculation", "response": {"text": "41"}, "confidence": 2, "verdict": "correct", "rating": 3}),
    (150, {"id": "e8", "kind": "card", "card": "short_answer", "response": {"text": "Because of the tea."}, "confidence": 2}),
    (155, {"id": "e9", "kind": "rate", "of": "e8", "rating": 2}),
    (180, {"id": "e10", "kind": "item", "item": "choice", "choice_index": 1, "confidence": 2, "latency_ms": 9000, "context": "practice"}),
    (210, {"id": "e11", "kind": "item", "item": "free", "text": THE_TEA, "confidence": 2, "latency_ms": 40000, "context": "practice"}),
    (215, {"id": "e12", "kind": "score", "of": "e11", "score": 0.2}),
    (240, {"id": "e13", "kind": "item", "item": ("a", 1), "text": "2", "confidence": 3, "latency_ms": 12000, "context": "practice"}),
]


def offline_events(world: dict, t0: datetime, session=SESSION) -> list[dict]:
    out = []
    for secs, ev in session:
        e = {k: v for k, v in ev.items() if k not in ("item", "card")}
        e["ts"] = (t0 + timedelta(seconds=secs)).isoformat().replace("+00:00", "Z")
        if "item" in ev:
            e["item_id"] = world["items"][ev["item"][0]][ev["item"][1]] if isinstance(ev["item"], tuple) else world["items"][ev["item"]]
        if "card" in ev:
            e["card_id"] = world["cards"][ev["card"]]
        out.append(e)
    return out


def answer_online(api, world: dict, t0: datetime, session=SESSION) -> None:
    """The same answers through the live endpoints, each at its time."""
    reviews: dict[str, int] = {}
    attempts: dict[str, int] = {}
    for secs, ev in session:
        at(t0 + timedelta(seconds=secs))
        if ev["kind"] == "item":
            item = world["items"][ev["item"][0]][ev["item"][1]] if isinstance(ev["item"], tuple) else world["items"][ev["item"]]
            body = {k: ev[k] for k in ("text", "choice_index", "confidence", "latency_ms", "context") if k in ev}
            r = api.post(f"/api/items/{item}/answer", json=body)
            assert r.status_code == 200, r.text
            attempts[ev["id"]] = r.json()["attempt_id"]
        elif ev["kind"] == "card":
            cid = world["cards"][ev["card"]]
            if ev["response"] is None:
                r = api.post(f"/api/cards/{cid}/reveal", json={})
            else:
                r = api.post(f"/api/cards/{cid}/answer", json={"response": ev["response"], "confidence": ev["confidence"]})
            assert r.status_code == 200, r.text
            reviews[ev["id"]] = r.json()["review_id"]
        elif ev["kind"] == "rate":
            assert api.post(f"/api/cards/reviews/{reviews[ev['of']]}/rate", json={"rating": ev["rating"]}).status_code == 200
        # A score: online the learner is asked for one only when the grader was unreachable, and it was not.


def approx(x, **tol):
    return None if x is None else pytest.approx(x, **tol)


def snapshot(d, world: dict) -> dict:
    cards = {}
    for kind, cid in world["cards"].items():
        r = store.card(d, cid)
        cards[kind] = {
            "stage": r["stage"], "reps": r["reps"], "lapses": r["lapses"], "stability": approx(r["stability"], rel=1e-6),
            "difficulty": approx(r["difficulty"], rel=1e-6), "due": approx(r["due"], abs=2), "last_review": approx(r["last_review"], abs=2),
            "ratings": [(x["rating"], x["verdict"], x["was_new"]) for x in store.reviews(d, cid)],
        }  # fmt: skip
    nodes = {}
    for k, nid in world["nodes"].items():
        st = lm.get_state(d, nid)
        nodes[k] = {
            "p": approx(st.p, abs=1e-6), "stability": approx(st.stability, rel=1e-6), "reps": st.reps, "lapses": st.lapses,
            "due": st.due_at.isoformat() if st.due_at else None, "last": st.last_review_at.isoformat() if st.last_review_at else None,
            "events": [(r["source"], r["correct"], r["rating"], r["repeat"]) for r in d.all("SELECT * FROM learner_events WHERE node_id = ? ORDER BY ts, id", [nid])],
        }  # fmt: skip
    rewards.catch_up(d)  # as GET /api/rewards does
    status = rewards.status(d)
    return {
        "cards": cards, "nodes": nodes, "xp": status["xp"], "streak": status["streak"], "goals": rewards.load(d)["goals"],
        "achievements": sorted(a["id"] for a in status["achievements"] if a["unlocked_at"]),
        "attempts": [(r["item_id"], r["correct"], r["score"]) for r in d.all("SELECT item_id, correct, score FROM attempts ORDER BY ts, id")],
        "xp_events": [e["xp"] for e in rewards.events_since(d, 0) if e["kind"] == "xp"],
        "study_seconds": d.val("SELECT SUM(study_seconds) FROM nodes"),
    }


def test_answers_synced_late_give_what_the_same_answers_gave_online(env, tmp_path, monkeypatch):
    """The plan's test for Phase 5: a batch practised in airplane mode syncs with schedules and XP
    matching the same answers given online."""

    async def down(*a, **k):  # a short answer the learner rates either way (the grader is out)
        raise RuntimeError("offline")

    monkeypatch.setattr(grading, "grade_short", down)
    from margin.api.app import create_app

    t0 = base_time()
    online_db = fresh_db(tmp_path, "online")
    world = seed(online_db)
    with TestClient(create_app()) as c:
        at(t0 - timedelta(hours=1))
        c.get("/api/rewards")
        answer_online(c, world, t0)
        at(t0 + timedelta(days=1))
        online = snapshot(online_db, world)

    offline_db = fresh_db(tmp_path, "offline")
    assert seed(offline_db) == world
    with TestClient(create_app()) as c:
        at(t0 - timedelta(hours=1))
        c.get("/api/rewards")
        at(t0 + timedelta(days=1))
        out = c.post("/api/practice/offline-sync", json={"events": offline_events(world, t0)}).json()
        assert [e["ok"] for e in out["events"]] == [True] * len(SESSION) and not any(e["duplicate"] for e in out["events"])
        assert sum(e["xp"] for e in out["rewards"] if e["kind"] == "xp") == online["xp"]
        synced = snapshot(offline_db, world)
    util.shift_clock(None)
    assert synced == online


def test_the_sync_is_idempotent_by_event_id(env, api):
    _, d, script = env
    world = seed(d)
    t0 = base_time()
    events = offline_events(world, t0)
    first = api.post("/api/practice/offline-sync", json={"events": events}).json()
    counts = (d.val("SELECT COUNT(*) FROM attempts"), d.val("SELECT COUNT(*) FROM card_reviews"), rewards.status(d)["xp"])
    grader_calls = script.calls.count(("grader", "grade"))
    again = api.post("/api/practice/offline-sync", json={"events": events}).json()
    assert all(e["duplicate"] for e in again["events"]) and again["rewards"] == []
    assert [{k: v for k, v in e.items() if k != "duplicate"} for e in again["events"]] == [{k: v for k, v in e.items() if k != "duplicate"} for e in first["events"]], "the same answers back"
    assert (d.val("SELECT COUNT(*) FROM attempts"), d.val("SELECT COUNT(*) FROM card_reviews"), rewards.status(d)["xp"]) == counts, "nothing doubled"
    assert script.calls.count(("grader", "grade")) == grader_calls, "nothing graded twice"
    # Half of a batch already applied (the response was lost after the first events): the rest is applied, once.
    t1 = t0 + timedelta(hours=3)
    more = offline_events(world, t1, [(0, {"id": "f1", "kind": "item", "item": ("a", 2), "text": "2", "confidence": 2}), (30, {"id": "f2", "kind": "card", "card": "truefalse", "response": {"value": False}, "confidence": 2, "verdict": "correct", "rating": 3})])
    api.post("/api/practice/offline-sync", json={"events": more[:1]})
    mixed_send = api.post("/api/practice/offline-sync", json={"events": more}).json()["events"]
    assert [e["duplicate"] for e in mixed_send] == [True, False] and d.val("SELECT COUNT(*) FROM card_reviews") == counts[1] + 1
    # An answer whose record was never written (the server stopped half way) is found by its id.
    d.run("DELETE FROM offline_events WHERE id = 'f1'")
    assert api.post("/api/practice/offline-sync", json={"events": more[:1]}).json()["events"][0]["duplicate"]
    assert d.val("SELECT COUNT(*) FROM attempts WHERE client_id = 'f1'") == 1


def test_what_cannot_be_applied_is_reported_and_the_rest_goes_on(env, api):
    _, d, _ = env
    world = seed(d)
    t0 = base_time()
    store.delete_cards(d, [world["cards"]["truefalse"]])
    d.update("items", world["items"]["a"][2], status="retired")
    events = offline_events(world, t0, [
        (0, {"id": "g1", "kind": "card", "card": "choice", "response": {"choice": 0}, "confidence": 2, "verdict": "incorrect", "rating": 1}),
        (10, {"id": "g2", "kind": "item", "item": ("a", 2), "text": "2", "confidence": 2}),
        (20, {"id": "g3", "kind": "item", "item": ("a", 0), "text": "two", "confidence": 2}),
        (30, {"id": "g4", "kind": "rate", "of": "nothing", "rating": 3}),
        (40, {"id": "g5", "kind": "item", "item": ("a", 1), "text": "2", "confidence": 2}),
    ])  # fmt: skip
    events.insert(1, {"id": "g0", "kind": "card", "ts": events[0]["ts"], "card_id": 99999, "response": {"value": True}, "confidence": 2, "verdict": "correct", "rating": 3})
    out = api.post("/api/practice/offline-sync", json={"events": events}).json()["events"]
    assert [e["ok"] for e in out] == [True, False, False, False, False, True]
    assert "no longer exists" in out[1]["error"] and "withdrawn" in out[2]["error"] and "Could not read" in out[3]["error"] and "not synced" in out[4]["error"]
    assert store.reviews(d, world["cards"]["choice"])[0]["rating"] == 1 and d.val("SELECT COUNT(*) FROM attempts") == 1
    assert api.post("/api/practice/offline-sync", json={"events": events}).json()["events"][1] == {**out[1], "duplicate": True}, "refused once, refused again"


def test_an_answer_older_than_the_cards_last_review_rebuilds_its_schedule(env, api):
    settings, d, _ = env
    settings.cards_variants = False  # the same question each time
    world = seed(d)
    cid = world["cards"]["calculation"]
    t0 = base_time()
    at(t0 - timedelta(days=3))
    api.post(f"/api/cards/{cid}/answer", json={"response": {"text": "41"}, "confidence": 2})
    at(t0)
    api.post(f"/api/cards/{cid}/answer", json={"response": {"text": "41"}, "confidence": 3})
    at(t0 + timedelta(hours=2))
    # Answered on the phone a day before the second review, synced after it.
    phone = offline_events(world, t0 - timedelta(days=1), [(0, {"id": "h1", "kind": "card", "card": "calculation", "response": {"text": "40"}, "confidence": 2, "verdict": "incorrect", "rating": 1})])
    api.post("/api/practice/offline-sync", json={"events": phone})
    log = store.reviews(d, cid)
    assert [(r["rating"], r["source"]) for r in log] == [(3, "practice"), (1, "offline"), (4, "practice")], "in its place in the log"
    row = store.card(d, cid)
    replayed = schedule.replay(d, cid)
    assert row["reps"] == 3 and all(row[k] == replayed[k] for k in ("due", "stability", "difficulty", "stage", "lapses")), "the schedule the three in time order give"


def test_an_answer_older_than_a_concepts_last_evidence_replays_it_in_time_order(env, tmp_path, monkeypatch):
    from margin.api.app import create_app

    t0 = base_time()
    late = [(0, {"id": "k1", "kind": "item", "item": ("b", 0), "text": "5", "confidence": 3, "latency_ms": 10000, "context": "practice"})]
    rest = [(3600, {"id": "k2", "kind": "item", "item": ("b", 1), "text": "2", "confidence": 2, "latency_ms": 10000, "context": "practice"}),
            (7200, {"id": "k3", "kind": "item", "item": ("a", 0), "text": "2", "confidence": 2, "latency_ms": 10000, "context": "practice"})]  # fmt: skip
    # In time order (the reference).
    ref_db = fresh_db(tmp_path, "ref")
    world = seed(ref_db)
    with TestClient(create_app()) as c:
        at(t0 + timedelta(days=1))
        c.post("/api/practice/offline-sync", json={"events": offline_events(world, t0, late + rest)})
        ref = snapshot(ref_db, world)["nodes"]
    # The later ones answered online first; the phone's earlier one synced after them.
    db2 = fresh_db(tmp_path, "late")
    seed(db2)
    with TestClient(create_app()) as c:
        at(t0 + timedelta(days=1))
        c.post("/api/practice/offline-sync", json={"events": offline_events(world, t0, rest)})
        out = c.post("/api/practice/offline-sync", json={"events": offline_events(world, t0, late)}).json()
        assert out["events"][0]["correct"] is False
        got = snapshot(db2, world)["nodes"]
        ev = db2.one("SELECT * FROM learner_events WHERE attempt_id = ?", [out["events"][0]["attempt_id"]])
        refev = ref_db.one("SELECT * FROM learner_events WHERE source = 'practice' AND node_id = ? ORDER BY ts LIMIT 1", [world["nodes"]["b"]])
        assert (ev["p_before"], ev["s_before"], ev["recall_pred"]) == (refev["p_before"], refev["s_before"], refev["recall_pred"]), "recorded as if in its place"
    util.shift_clock(None)
    assert got == ref


def test_short_answers_rated_on_the_device_keep_that_rating(env, api):
    _, d, script = env
    world = seed(d)
    cid = world["cards"]["short_answer"]
    t0 = base_time()
    rated = offline_events(world, t0, [(0, {"id": "s1", "kind": "card", "card": "short_answer", "response": {"text": THE_TEA}, "confidence": 2}), (5, {"id": "s2", "kind": "rate", "of": "s1", "rating": 2})])
    out = api.post("/api/practice/offline-sync", json={"events": rated}).json()["events"]
    assert ("grader", "grade") not in script.calls, "not graded: the learner's own rating stands"
    assert out[1]["rating"] == 2 and store.reviews(d, cid)[-1]["rating"] == 2 and store.reviews(d, cid)[-1]["verdict"] is None
    # One left without a rating (the app was closed first) is graded on sync, as it would have been online.
    unrated = offline_events(world, t0 + timedelta(minutes=10), [(0, {"id": "s3", "kind": "card", "card": "short_answer", "response": {"text": THE_TEA}, "confidence": 3})])
    got = api.post("/api/practice/offline-sync", json={"events": unrated}).json()["events"][0]
    assert ("grader", "grade") in script.calls and got["verdict"] is not None and not got["pending"] and got["rating"] == grading.rating_for(got["verdict"], 3)


def test_a_written_answer_is_graded_on_sync_and_the_learners_score_stands_only_without_the_grader(env, api, monkeypatch):
    _, d, _ = env
    world = seed(d)
    t0 = base_time()
    events = offline_events(world, t0, [(0, {"id": "w1", "kind": "item", "item": "free", "text": THE_TEA, "confidence": 2}), (5, {"id": "w2", "kind": "score", "of": "w1", "score": 0.3})])
    out = api.post("/api/practice/offline-sync", json={"events": events}).json()["events"]
    assert out[0]["score"] == 1.0 and not out[0]["pending"] and out[1] == {**out[1], "self_score": 0.3, "score": 1.0, "self_graded": False}

    from margin import grader

    async def down(*a, **k):
        raise RuntimeError("offline")

    monkeypatch.setattr(grader, "grade_free", down)
    events = offline_events(world, t0 + timedelta(minutes=5), [(0, {"id": "w3", "kind": "item", "item": "free", "text": "Tea.", "confidence": 2}), (5, {"id": "w4", "kind": "score", "of": "w3", "score": 0.7})])
    out = api.post("/api/practice/offline-sync", json={"events": events}).json()["events"]
    assert out[0]["pending"] and out[1]["self_graded"] and out[1]["score"] == 0.7
    att = d.one("SELECT * FROM attempts WHERE id = ?", [out[0]["attempt_id"]])
    assert att["score"] == 0.7 and not att["pending"] and att["correct"] == 1


def test_offline_introductions_count_against_todays_new_cards(env, api, monkeypatch):
    _, d, _ = env
    world = seed(d)
    monkeypatch.setattr(schedule, "new_per_day", lambda db=None: 2)
    now = util.now()
    assert schedule.new_left_today(d) == 2
    one = offline_events(world, now - timedelta(minutes=1), [(0, {"id": "n1", "kind": "card", "card": "self_check", "response": None, "rating": 1})])
    api.post("/api/practice/offline-sync", json={"events": one})
    assert schedule.new_left_today(d) == 1


def test_rewards_come_from_the_synced_attempts(env, api):
    _, d, _ = env
    world = seed(d)
    rewards.load(d)
    t0 = base_time()
    # Practised online today; offline two days ago, synced now.
    at(t0 + timedelta(days=2))
    api.post(f"/api/cards/{world['cards']['calculation']}/answer", json={"response": {"text": "41"}, "confidence": 2})
    before = rewards.status(d)
    out = api.post("/api/practice/offline-sync", json={"events": offline_events(world, t0, SESSION[:7])}).json()
    xp = [e for e in out["rewards"] if e["kind"] == "xp"]
    assert len(xp) == 5 and xp[0]["at"] == t0.timestamp(), "XP for each synced answer, at the time it was given"
    assert [e["combo"] for e in xp] == [1, 2, 3, 4, 5], "a combo of their own, not the live one's"
    after = rewards.status(d)
    assert after["xp"] == before["xp"] + sum(e["xp"] for e in xp) and str(t0.astimezone().date()) in {x["date"] for x in after["heat"]["days"]}
