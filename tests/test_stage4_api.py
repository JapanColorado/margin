"""Through the API: push pings, the access token, the offline practice batch with its sync, and
the spot-check record."""

from __future__ import annotations

import base64
import json
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from margin import push, util
from margin.learner import model as lm
from margin.util import now_iso


def unseal(blob: str) -> dict:
    return json.loads(base64.b64decode(blob))


def test_push_pings_are_content_free_and_fire_once(graph_book, monkeypatch):
    client, db, book_id, ch1, ch2, script = graph_book
    key = client.get("/api/push/key").json()
    assert len(base64.urlsafe_b64decode(key["public_key"] + "==")) == 65 and key["n_devices"] == 0
    assert client.get("/api/push/key").json()["public_key"] == key["public_key"], "the key pair is generated once"
    assert client.post("/api/push/subscribe", json={"subscription": {"endpoint": "http://insecure", "keys": {}}}).status_code == 422
    sub = {"endpoint": "https://push.example/abc", "keys": {"p256dh": "BPk", "auth": "xyz"}, "expirationTime": None}
    assert client.post("/api/push/subscribe", json={"subscription": sub}).json()["n_devices"] == 1

    sent: list[dict] = []
    status = {"code": 201}

    def fake_send(vapid, subscription, payload):
        sent.append({"to": subscription["endpoint"], **payload})
        return status["code"]

    monkeypatch.setattr(push, "_send_one", fake_send)
    assert client.post("/api/push/test").json() == {"sent": 1, "n_devices": 1}
    assert sent[-1] == {"to": "https://push.example/abc", "kind": "test", "n": 0, "book_id": None}

    # No kind of ping is defined at the moment: nothing is ever due.
    assert push.KINDS == {} and client.get("/api/push/due").json() == {"due": [], "next_at": None} and push.tick(db) == []

    # The plumbing, with a kind registered: a slot three minutes ago, and one five hours on.
    local = datetime.now().astimezone()
    slots = [(local - timedelta(minutes=3)).strftime("%H:%M"), (local + timedelta(hours=5)).strftime("%H:%M")]
    monkeypatch.setitem(push.KINDS, "reminder", push.Kind(times=lambda settings: slots, count=lambda d, b: 4 if b == book_id else 0))
    st = client.put("/api/settings", json={"push": False}).json()
    assert st["push"] is True, "push is per device: it is on while any device is subscribed, whatever is sent"
    # A polling client (the Android app) is told the same slot, kind, count and book, and when to ask next.
    due = client.get("/api/push/due").json()
    assert due["due"] == [{"kind": "reminder", "slot": f"{local.date().isoformat()} {slots[0]}", "n": 4, "book_id": book_id}]
    assert datetime.fromisoformat(due["next_at"]) == local.replace(second=0, microsecond=0) + timedelta(hours=5)
    assert db.val("SELECT COUNT(*) FROM push_log") == 0 and client.get("/api/push/due").json() == due, "polling is read-only"
    fired = push.tick(db)
    assert len(fired) == 1 and fired[0]["kind"] == "reminder" and fired[0]["n_sent"] == 1
    assert sent[-1] == {"to": "https://push.example/abc", "kind": "reminder", "n": 4, "book_id": book_id}, "a count and a kind: no content"
    assert push.tick(db) == [], "each slot fires once"

    # A subscription the browser has dropped is removed, and with no device left nothing is sent.
    status["code"] = 410
    assert client.post("/api/push/test").json() == {"sent": 0, "n_devices": 0}
    assert client.get("/api/settings").json()["push"] is False
    db.run("DELETE FROM push_log")
    assert push.tick(db) == []


def test_next_push_slot(monkeypatch):
    tz = timezone(timedelta(hours=9))
    noon = datetime(2026, 11, 30, 12, 0, tzinfo=tz)
    assert push.next_slot({}, noon) is None
    monkeypatch.setitem(push.KINDS, "a", push.Kind(times=lambda s: ["10:30", "15:00"], count=lambda d, b: 0))
    monkeypatch.setitem(push.KINDS, "b", push.Kind(times=lambda s: ["22:30"], count=lambda d, b: 0))
    assert push.next_slot({}, noon) == noon.replace(hour=15)
    assert push.next_slot({}, noon.replace(hour=22)) == noon.replace(hour=22, minute=30)
    assert push.next_slot({}, noon.replace(hour=22, minute=30)) == datetime(2026, 12, 1, 10, 30, tzinfo=tz), "strictly after now, else tomorrow"
    assert push.due_slots({}, noon.replace(hour=22, minute=35)) == [("b", "2026-11-30 22:30")]
    assert push.due_slots({}, noon) == []


def test_access_token_guards_the_api(env, monkeypatch):
    s = env[0]
    s.server_token = "s3cret-token"
    from margin.api.app import create_app

    with TestClient(create_app()) as client:
        assert client.get("/api/books").status_code == 401
        assert client.get("/api/auth").json() == {"required": True, "ok": False}
        assert client.get("/api/books", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.get("/api/books", headers={"Authorization": "Bearer s3cret-token"}).status_code == 200
        assert client.post("/api/auth", json={"token": "nope"}).status_code == 401
        ok = client.post("/api/auth", json={"token": "s3cret-token"})
        assert ok.json() == {"ok": True, "required": True} and "margin_token" in ok.headers["set-cookie"] and "HttpOnly" in ok.headers["set-cookie"]
        assert client.get("/api/books").status_code == 200, "the cookie now carries the token"
    s.server_token = ""
    with TestClient(create_app()) as client:
        assert client.get("/api/books").status_code == 200 and client.get("/api/auth").json() == {"required": False, "ok": True}


def test_offline_practice_batch_and_sync(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    nodes = [r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [ch2])]
    db.run(f"UPDATE nodes SET studied_at = ? WHERE id IN ({','.join('?' * len(nodes))})", [now_iso(), *nodes])
    bundle = client.get(f"/api/books/{book_id}/offline-bundle", params={"n": 5}).json()
    assert bundle["book_id"] == book_id and bundle["calibration_levels"] == [0.4, 0.7, 0.95]
    batch = bundle["batch"]
    assert len(batch) == 5 and all(e["kind"] == "item" and e["context"] == "practice" for e in batch)
    assert len({e["item"]["item_id"] for e in batch}) == 5, "no question twice"
    assert batch[0]["node_id"] != batch[1]["node_id"], "concepts are interleaved"
    for e in batch:
        # The answer travels encoded, never in the question's view.
        assert "exact" not in json.dumps(e["item"]) and unseal(e["sealed"])["kind"] == "numeric"
    assert db.val("SELECT COUNT(*) FROM attempts") == 0, "making a batch answers nothing"

    # ---- the batch is answered on the phone, two days ago, and synced now
    t0 = util.now() - timedelta(days=2)
    ts = lambda m: (t0 + timedelta(minutes=m)).isoformat(timespec="seconds")  # noqa: E731
    events = []
    for k, e in enumerate(batch[:4]):
        a = unseal(e["sealed"])
        events.append({"type": "answer", "ts": ts(k + 1), "item_id": e["item"]["item_id"], "text": str(a["exact"]), "confidence": 2, "latency_ms": 30000, "context": "practice"})
    events.append({"type": "answer", "ts": ts(6), "item_id": batch[4]["item"]["item_id"], "unknown": True, "context": "practice"})
    events.append({"type": "answer", "ts": ts(7), "item_id": 999999, "text": "1"})
    body = {"sessions": [{"started_at": ts(0), "ended_at": ts(8), "events": events}]}
    out = client.post(f"/api/books/{book_id}/offline-sync", json=body).json()["sessions"][0]
    assert not out["duplicate"] and [e["ok"] for e in out["events"]] == [True] * 5 + [False] and out["events"][-1]["error"] == "item not found"
    assert [e["correct"] for e in out["events"][:5]] == [True, True, True, True, False]
    assert [r["ts"] for r in db.all("SELECT ts FROM attempts ORDER BY id")] == [ts(m) for m in (1, 2, 3, 4, 6)], "evidence carries the time it happened"
    sess = db.one("SELECT * FROM sessions WHERE id = ?", [out["session_id"]])
    assert sess["kind"] == "offline" and sess["started_at"] == ts(0) and sess["ended_at"] == ts(8)
    st = lm.get_state(db, batch[0]["node_id"])
    assert st.last_review_at < util.now() - timedelta(days=1.9)
    # Sending the same run again changes nothing.
    again = client.post(f"/api/books/{book_id}/offline-sync", json=body).json()["sessions"][0]
    assert again["duplicate"] and db.val("SELECT COUNT(*) FROM attempts") == 5
    assert client.post(f"/api/books/{book_id}/offline-sync", json={"sessions": [{"started_at": "yesterday", "events": []}]}).status_code == 422


def test_grading_record(graph_book):
    client, db, book_id, ch1, ch2, _ = graph_book
    assert client.get("/api/grading").json() == {"n_graded": 0, "n_checked": 0, "n_agree": 0, "agreement": None, "mean_abs_difference": None, "n_self_graded": 0}
