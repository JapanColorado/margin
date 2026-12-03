"""Through the API: push pings (the daily reminder), the access token and the spot-check record.
Offline practice is tests/test_offline.py."""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from margin import push, rewards
from margin.cards import store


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

    # The daily reminder is off until a time is set.
    assert set(push.KINDS) == {"reminder"} and client.get("/api/settings").json()["reminder_at"] == ""
    assert client.get("/api/push/due").json() == {"due": [], "next_at": None} and push.tick(db) == []
    assert client.put("/api/settings", json={"reminder_at": "25:00"}).status_code == 422
    assert client.put("/api/settings", json={"reminder_at": "7:5"}).status_code == 422

    # Set three minutes ago: it is due now, with what Practice has waiting over everything.
    local = datetime.now().astimezone()
    slot = (local - timedelta(minutes=3)).strftime("%H:%M")
    st = client.put("/api/settings", json={"reminder_at": slot, "push": False}).json()
    assert st["reminder_at"] == slot and st["push"] is True, "push is per device: it is on while any device is subscribed, whatever is sent"
    for q in ("Q1", "Q2"):  # two new cards wait
        store.add_group(db, "self_check", {"front": q, "back": "A"}, store.ensure_deck(db, "D"))
    counts = client.get("/api/practice/next").json()["counts"]
    n = counts["due"] + counts["practice"] + counts["prove"] + counts["cards_due"] + counts["cards_new"]
    assert n > 0
    # A polling client (the Android app) is told the same slot, kind and count, and when to ask next.
    due = client.get("/api/push/due").json()
    assert due["due"] == [{"kind": "reminder", "slot": f"{local.date().isoformat()} {slot}", "n": n, "book_id": None}]
    assert datetime.fromisoformat(due["next_at"]) == local.replace(second=0, microsecond=0) - timedelta(minutes=3) + timedelta(days=1)
    assert db.val("SELECT COUNT(*) FROM push_log") == 0 and client.get("/api/push/due").json() == due, "polling is read-only"
    fired = push.tick(db)
    assert len(fired) == 1 and fired[0]["kind"] == "reminder" and fired[0]["n_sent"] == 1
    assert sent[-1] == {"to": "https://push.example/abc", "kind": "reminder", "n": n, "book_id": None}, "a count and a kind: no content"
    assert push.tick(db) == [], "each slot fires once"

    # The day's practice done (the daily goal reached): no reminder.
    db.run("DELETE FROM push_log")
    monkeypatch.setattr(rewards, "daily_goal", lambda: 1)
    assert push.due(db)["due"][0]["n"] == n and push.waiting(db, "reminder") == (n, None)
    item = client.get("/api/practice/next").json()["next"]
    if item["kind"] == "card":
        client.post(f"/api/cards/{item['card']['id']}/reveal", json={})
    else:
        client.post(f"/api/items/{item['item']['item_id']}/answer", json={"text": "1", "confidence": 2})
    assert push.due(db)["due"][0]["n"] == 0 and push.tick(db)[0]["n_sent"] == 0, "nothing sent"
    # Turned off again.
    client.put("/api/settings", json={"reminder_at": ""})
    assert client.get("/api/push/due").json() == {"due": [], "next_at": None}
    client.put("/api/settings", json={"reminder_at": slot})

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
    monkeypatch.setitem(push.KINDS, "a", push.Kind(times=lambda s: ["10:30", "15:00"], waiting=lambda d: (0, None)))
    monkeypatch.setitem(push.KINDS, "b", push.Kind(times=lambda s: ["22:30"], waiting=lambda d: (0, None)))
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


def test_grading_record(graph_book):
    client, db, book_id, ch1, ch2, _ = graph_book
    assert client.get("/api/grading").json() == {"n_graded": 0, "n_checked": 0, "n_agree": 0, "agreement": None, "mean_abs_difference": None, "n_self_graded": 0}
