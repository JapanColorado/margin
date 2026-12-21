"""Offline reading (api/offline_read.py): the next sections kept with what their stops hold back
sealed, nothing recorded by keeping them, and the sync of what was read, answered and noted on the
device: at its own times, once per event id, the reading position never moved back, the last write
to a note winning."""

from __future__ import annotations

import base64
import json
from datetime import timedelta

from margin import util
from margin.learner import ahead
from margin.util import jload


def unseal(blob: str) -> dict:
    return json.loads(base64.b64decode(blob))


def first_unit(db, ch: int):
    return db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch])


def iso(t) -> str:
    return t.isoformat(timespec="seconds")


def sync(client, events: list[dict]) -> list[dict]:
    r = client.post("/api/practice/offline-sync", json={"events": events})
    assert r.status_code == 200, r.text
    return r.json()["events"]


def keep(client, db, ch2: int) -> tuple[int, dict]:
    u = first_unit(db, ch2)
    ahead.open_unit(db, u["id"])  # the reading position, as opening it online would set it
    b = client.get("/api/reader/offline-batch", params={"book": u["book_id"], "n": 3}).json()
    return u["id"], b


async def test_a_kept_section_holds_back_what_its_stops_hold_back_and_keeping_records_nothing(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    u = first_unit(db, ch2)
    ahead.open_unit(db, u["id"])
    before = (
        db.val("SELECT opened_at FROM reader_units WHERE id = ?", [u["id"]]), db.val("SELECT COUNT(*) FROM attempts"), db.val("SELECT COUNT(*) FROM jobs"),
    )  # fmt: skip
    b = client.get("/api/reader/offline-batch", params={"book": book_id, "n": 3}).json()
    assert b["kept"] >= 1 and b["asked"] == 3 and b["book_title"] and b["calibration_levels"] == [0.4, 0.7, 0.95]
    k = b["units"][0]
    v = k["view"]
    assert v["id"] == u["id"] and not v["writing"] and v["next_chapter"] is None

    predict = next(s for s in v["stops"] if s["kind"] == "predict")
    held = [b_ for b_ in v["blocks"] if b_["type"] == "hidden"]
    span = list(range(predict["after_block"] + 1, predict["reveal_to"] + 1))
    assert [x["i"] for x in held] == span
    stored = {x["i"]: x["md"] for x in jload(u["blocks"], [])}
    assert not any(stored[i] in json.dumps(k["view"]) for i in span), "held text travels sealed only"
    assert not any(stored[i] in json.dumps(k["marks"]) + json.dumps(b["notes"]) for i in span)

    # Each stop's seal: the key, and for a prediction the blocks it holds back.
    sealed = {int(i): unseal(s) for i, s in k["sealed"].items()}
    assert set(sealed) == {s["item"]["item_id"] for s in v["stops"] if s["kind"] != "ladder"}
    p = sealed[predict["item"]["item_id"]]
    assert [x["i"] for x in p["blocks"]] == span and [x["md"] for x in p["blocks"]] == [stored[i] for i in span]
    assert abs(p["key"]["exact"] - 2 / 3) < 1e-9 and any("known to be even" in m["why_md"] for m in p["key"]["mistakes"])
    assert "figure_refs" in p and "figures_ahead" in p
    recall = next(s for s in v["stops"] if s["kind"] == "recall")
    r = sealed[recall["item"]["item_id"]]
    assert r["blocks"] == [] and r["key"]["correct_index"] is not None and "exact" not in json.dumps(recall["item"])

    after = (
        db.val("SELECT opened_at FROM reader_units WHERE id = ?", [u["id"]]), db.val("SELECT COUNT(*) FROM attempts"), db.val("SELECT COUNT(*) FROM jobs"),
    )  # fmt: skip
    assert after == before, "keeping sections opens nothing, answers nothing, starts nothing"


async def test_the_list_stops_at_the_first_section_without_its_stops(graph_book):
    """Chapter 1 is cut into sections but not laid out: a keep from there holds nothing of it."""
    client, db, book_id, ch1, _ch2, _script = graph_book
    assert client.get(f"/api/chapters/{ch1}/reader").status_code == 200
    ahead.open_unit(db, first_unit(db, ch1)["id"])
    b = client.get("/api/reader/offline-batch", params={"book": book_id, "n": 5}).json()
    assert b["kept"] == 0 and b["units"] == []


async def test_prepare_offline_asks_the_job_for_n_sections(graph_book, monkeypatch):
    client, db, book_id, ch1, _ch2, _script = graph_book
    started: list[int] = []
    monkeypatch.setattr(client.app.state.runner, "start", lambda job_id: started.append(job_id))
    assert client.get(f"/api/chapters/{ch1}/reader").status_code == 200
    job_id = client.post(f"/api/books/{book_id}/prepare-offline", json={"n": 7}).json()["job_id"]
    assert job_id is not None and started == [job_id]
    params = jload(db.val("SELECT params FROM jobs WHERE id = ?", [job_id]), {})
    assert params["n"] == 7 and params["force"] is True
    # Asking again for fewer keeps the larger number; for more raises it.
    assert client.post(f"/api/books/{book_id}/prepare-offline", json={"n": 3}).json()["job_id"] == job_id
    assert jload(db.val("SELECT params FROM jobs WHERE id = ?", [job_id]), {})["n"] == 7
    client.post(f"/api/books/{book_id}/prepare-offline", json={"n": 9})
    assert jload(db.val("SELECT params FROM jobs WHERE id = ?", [job_id]), {})["n"] == 9
    assert client.post(f"/api/books/{book_id}/prepare-offline", json={"n": 99}).status_code == 422


async def test_reading_offline_is_synced_at_its_own_times(graph_book):
    client, db, _book_id, _ch1, ch2, _script = graph_book
    uid, b = keep(client, db, ch2)
    v = b["units"][0]["view"]
    predict = next(s for s in v["stops"] if s["kind"] == "predict")
    recall = next(s for s in v["stops"] if s["kind"] == "recall")
    t0 = util.now() - timedelta(hours=3)
    events = [
        {"id": "o1", "kind": "open", "ts": iso(t0), "unit_id": uid},
        {"id": "r1", "kind": "read", "ts": iso(t0 + timedelta(minutes=1)), "item_id": recall["item"]["item_id"], "unknown": True, "latency_ms": 4000},
        {"id": "r2", "kind": "read", "ts": iso(t0 + timedelta(minutes=2)), "item_id": predict["item"]["item_id"], "text": "1/2", "confidence": 2, "latency_ms": 9000},
        {"id": "d1", "kind": "done", "ts": iso(t0 + timedelta(minutes=9)), "unit_id": uid, "seconds": 480},
    ]
    res = sync(client, events)
    assert [r["ok"] for r in res] == [True] * 4 and not any(r["duplicate"] for r in res)
    assert res[2]["correct"] is False, "graded as online: 1/2 is the mistake the author foresaw"
    att = db.one("SELECT * FROM attempts WHERE client_id = 'r2'")
    assert att["context"] == "read" and att["ts"] == iso(t0 + timedelta(minutes=2))
    assert db.val("SELECT kind FROM sessions WHERE id = ?", [att["session_id"]]) == "offline"
    ev = db.one("SELECT * FROM learner_events WHERE attempt_id = ?", [att["id"]])
    assert ev is None or ev["source"] == "read"
    u = db.one("SELECT * FROM reader_units WHERE id = ?", [uid])
    assert u["read_at"] == iso(t0 + timedelta(minutes=9)) and u["read_seconds"] == 480
    assert u["opened_at"] > iso(t0), "opened online when kept, later than the offline opening: the position stays"
    # The view online now shows what the answer unlocked.
    view = client.get(f"/api/reader/units/{uid}").json()
    assert not [x for x in view["blocks"] if x["type"] == "hidden"]

    # Sent again (a lost response): nothing is done twice.
    again = sync(client, events)
    assert all(r["duplicate"] for r in again) and [r.get("attempt_id") for r in again] == [r.get("attempt_id") for r in res]
    assert db.val("SELECT read_seconds FROM reader_units WHERE id = ?", [uid]) == 480
    assert db.val("SELECT COUNT(*) FROM attempts WHERE client_id IN ('r1', 'r2')") == 2


async def test_an_old_opening_never_moves_the_position_back(graph_book):
    client, db, book_id, ch1, ch2, _script = graph_book
    assert client.get(f"/api/chapters/{ch1}/reader").status_code == 200
    a, b_ = first_unit(db, ch2)["id"], first_unit(db, ch1)["id"]
    later = util.now()
    ahead.open_unit(db, b_, iso(later))
    sync(client, [{"id": "o-old", "kind": "open", "ts": iso(later - timedelta(hours=1)), "unit_id": a}])
    assert ahead.position(db, book_id)["id"] == b_
    sync(client, [{"id": "o-new", "kind": "open", "ts": iso(later + timedelta(seconds=1) if later + timedelta(seconds=1) <= util.now() else util.now()), "unit_id": a}])
    assert db.val("SELECT opened_at FROM reader_units WHERE id = ?", [a]) >= db.val("SELECT opened_at FROM reader_units WHERE id = ?", [b_])


async def test_a_withdrawn_or_missing_question_is_refused_for_good(graph_book):
    client, db, _book_id, _ch1, ch2, _script = graph_book
    uid, b = keep(client, db, ch2)
    stop = b["units"][0]["view"]["stops"][0]
    db.run("UPDATE items SET status = 'retired' WHERE id = ?", [stop["item"]["item_id"]])
    t = iso(util.now())
    res = sync(client, [
        {"id": "w1", "kind": "read", "ts": t, "item_id": stop["item"]["item_id"], "unknown": True},
        {"id": "w2", "kind": "read", "ts": t, "item_id": 999999, "unknown": True},
        {"id": "w3", "kind": "done", "ts": t, "unit_id": 999999},
    ])  # fmt: skip
    assert [r["ok"] for r in res] == [False, False, False] and "withdrawn" in res[0]["error"]
    assert sync(client, [{"id": "w1", "kind": "read", "ts": t, "item_id": stop["item"]["item_id"], "unknown": True}])[0]["duplicate"]


async def test_notes_written_changed_and_deleted_offline(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    uid, b = keep(client, db, ch2)
    text = next(x["md"] for x in b["units"][0]["view"]["blocks"] if x["type"] == "para")
    quote = " ".join(text.split()[:6])
    online = client.post("/api/notes", json={"unit_id": uid, "quote": quote, "body": "online"}).json()
    t0 = util.now() - timedelta(hours=1)
    res = sync(client, [
        {"id": "n1", "kind": "note_new", "ts": iso(t0), "unit_id": uid, "book_id": book_id, "quote": quote, "body": "first"},
        {"id": "n2", "kind": "note_edit", "ts": iso(t0 + timedelta(minutes=1)), "of": "n1", "body": "second"},
        {"id": "n3", "kind": "note_edit", "ts": iso(t0 + timedelta(minutes=2)), "note_id": online["id"], "body": "older than online"},
        {"id": "n4", "kind": "note_new", "ts": iso(t0), "unit_id": uid, "book_id": book_id, "quote": "ab", "body": "too short"},
    ])  # fmt: skip
    assert [r["ok"] for r in res] == [True, True, True, False]
    nid = res[0]["note_id"]
    n = db.one("SELECT * FROM notes WHERE id = ?", [nid])
    assert n["body"] == "second" and n["created_at"] == iso(t0) and n["updated_at"] == iso(t0 + timedelta(minutes=1)) and n["unit_id"] == uid
    assert n["source_ref"] == "offline:n1"
    assert res[2].get("superseded") and db.val("SELECT body FROM notes WHERE id = ?", [online["id"]]) == "online", "the later write wins"
    marks = client.get(f"/api/reader/units/{uid}/marks").json()
    assert nid in [m["id"] for m in marks["notes"]]

    # Sent again: no second note. Deleting it, then again, is done once and stays done.
    assert sync(client, [{"id": "n1", "kind": "note_new", "ts": iso(t0), "unit_id": uid, "book_id": book_id, "quote": quote, "body": "first"}])[0]["duplicate"]
    assert db.val("SELECT COUNT(*) FROM notes WHERE source_ref = 'offline:n1'") == 1
    d1 = sync(client, [{"id": "x1", "kind": "note_delete", "ts": iso(util.now()), "of": "n1"}])
    d2 = sync(client, [{"id": "x2", "kind": "note_delete", "ts": iso(util.now()), "note_id": nid}])
    assert d1[0]["ok"] and d2[0]["ok"] and db.one("SELECT id FROM notes WHERE id = ?", [nid]) is None
    gone = sync(client, [{"id": "x3", "kind": "note_edit", "ts": iso(util.now()), "note_id": nid, "body": "late"}])
    assert not gone[0]["ok"] and "deleted" in gone[0]["error"]
