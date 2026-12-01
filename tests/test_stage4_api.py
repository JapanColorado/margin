"""Stage 4 through the API: capstones, the cumulative exam, the spot-check record, push pings,
the access token, and the offline bundle with its sync."""

from __future__ import annotations

import base64
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from crucible import push, util
from crucible.jobs import create_job
from crucible.learner import model as lm
from crucible.pipeline.build import run_job
from crucible.util import now_iso
from tests.conftest import RECALL


def unseal(blob: str) -> dict:
    return json.loads(base64.b64decode(blob))


async def test_capstones_sim_and_memo(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    assert client.get(f"/api/chapters/{ch2}/capstone").json() == {"capstone": None, "job_id": None}
    await run_job(create_job(db, "capstone", book_id, chapter_ids=[ch2]))
    cap = client.get(f"/api/chapters/{ch2}/capstone").json()["capstone"]
    assert cap["kind"] == "sim" and "function model" in cap["starter_js"] and cap["params"][0]["name"] == "n" and cap["submissions"] == []
    assert "reference_js" not in json.dumps(cap) and "exact_py" not in json.dumps(cap)
    checks = {c["name"]: c for c in json.loads(db.val("SELECT verification FROM capstones WHERE id = ?", [cap["id"]]))["checks"]}
    assert checks["reference"]["ok"] and checks["starter"]["ok"]

    assert client.post(f"/api/capstones/{cap['id']}/submit", json={"js": "return 1"}).status_code == 422
    r = client.post(f"/api/capstones/{cap['id']}/submit", json={"js": cap["starter_js"]}).json()
    assert not r["passed"] and r["score"] < 1 and r["hint_md"] and any(not c["ok"] for c in r["checks"])
    good = "function model(params) { return Math.pow(params.n, 3); }"
    r = client.post(f"/api/capstones/{cap['id']}/submit", json={"js": good}).json()
    assert r["passed"] and r["score"] == 1 and r["hint_md"] is None and all(c["ok"] and c["expected"] == c["got"] for c in r["checks"])
    cap = client.get(f"/api/chapters/{ch2}/capstone").json()["capstone"]
    assert [s["passed"] for s in cap["submissions"]] == [False, True] and cap["best_score"] == 1

    script.capstone_kind = "memo"
    await run_job(create_job(db, "capstone", book_id, chapter_ids=[ch1]))
    memo = client.get(f"/api/chapters/{ch1}/capstone").json()["capstone"]
    assert memo["kind"] == "memo" and memo["starter_js"] is None and memo["n_points"] == 2
    r = client.post(f"/api/capstones/{memo['id']}/submit", json={"text": RECALL["model_answer_md"]}).json()
    assert r["passed"] and r["score"] == 1 and r["model_answer_md"] and all(p["met"] for p in r["points"])

    # A starter that already solves the task leaves nothing to do: rejected.
    orig = script.__call__
    script.capstone_kind = "sim"
    from crucible import llm as llm_mod

    def lazy(role, system, prompt, schema, docs):
        out = orig(role, system, prompt, schema, docs)
        return {**out, "starter_js": out["reference_js"]} if "Design the capstone" in prompt else out

    llm_mod.set_llm(llm_mod.FakeLLM(lazy))
    await run_job(create_job(db, "capstone", book_id, chapter_ids=[ch2]))
    last = db.one("SELECT status, verification FROM capstones ORDER BY id DESC LIMIT 1")
    assert last["status"] == "rejected" and "nothing left to do" in last["verification"]


async def test_cumulative_exam_is_sealed_and_new(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    assert client.post(f"/api/books/{book_id}/cumulative-exam", json={}).status_code == 409
    for n in db.all("SELECT id FROM nodes WHERE book_id = ? AND status = 'active'", [book_id]):
        for it in db.all("SELECT * FROM items WHERE node_id = ? AND role = 'variant' LIMIT 2", [n["id"]]) or [None, None]:
            lm.record(db, n["id"], source="practice", correct=True, item=it, kind="numeric")
        db.run("UPDATE nodes SET studied_at = ? WHERE id = ?", [now_iso(), n["id"]])
    n_before = db.val("SELECT COUNT(*) FROM items WHERE sealed = 1")
    await run_job(create_job(db, "cumulative_exam", book_id, n_items=6))
    t = db.one("SELECT * FROM sealed_tests WHERE kind = 'cumulative'")
    ids = json.loads(t["item_ids"])
    assert len(ids) == 6 and db.val("SELECT COUNT(*) FROM items WHERE sealed = 1") == n_before + 6
    rows = db.all(f"SELECT sealed, source, form, role FROM items WHERE id IN ({','.join('?' * len(ids))})", ids)
    assert all(r["sealed"] == 1 and r["source"] == "far_transfer" and r["form"] == "cumulative" for r in rows)
    listed = next(x for x in client.get("/api/sealed-tests").json() if x["id"] == t["id"])
    assert listed["kind"] == "cumulative" and listed["status"] == "available" and listed["n_items"] == 6
    assert client.get(f"/api/items/{ids[0]}").status_code == 404, "sealed items do not exist outside their test"
    start = client.post(f"/api/sealed-tests/{t['id']}/start", json={}).json()
    done = client.post(f"/api/sealed-tests/{t['id']}/submit", json={"session_id": start["session_id"], "seconds": 60, "answers": []}).json()
    assert done["n_items"] == 6 and done["score"] == 0
    assert db.val("SELECT COUNT(*) FROM learner_events WHERE source = 'sealed' AND far_sealed = 1") == 6


async def test_push_pings_are_content_free_and_fire_once(graph_book, monkeypatch):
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

    # Give the book a micro queue: a studied node with an unseen one-tap item.
    await run_job(create_job(db, "prepare", book_id, force=True))
    node = db.one("SELECT node_id FROM items WHERE role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1")["node_id"]
    for it in db.all("SELECT * FROM items WHERE node_id = ? AND role = 'variant' LIMIT 2", [node]):
        lm.record(db, node, source="practice", correct=True, item=it)
    db.run("UPDATE nodes SET studied_at = ? WHERE id = ?", [now_iso(), node])
    from crucible.pipeline.build import Builder, JobCtx

    await Builder(JobCtx(db, None)).build_review_stock(db.val("SELECT chapter_id FROM nodes WHERE id = ?", [node]), [node])
    assert client.get(f"/api/books/{book_id}/micro").json()["items"]

    local = datetime.now().astimezone()
    slot = (local - timedelta(minutes=3)).strftime("%H:%M")
    st = client.put("/api/settings", json={"micro_times": [slot], "bedtime": (local + timedelta(hours=5)).strftime("%H:%M"), "push": False}).json()
    assert st["push"] is True, "push is per device: it is on while any device is subscribed, whatever is sent"
    # A polling client (the Android app) is told the same slot, kind, count and book, and when to ask next.
    due = client.get("/api/push/due").json()
    assert [(x["kind"], x["slot"]) for x in due["due"]] == [("micro", f"{local.date().isoformat()} {slot}")]
    assert set(due["due"][0]) == {"kind", "slot", "n", "book_id"} and due["due"][0]["n"] >= 1 and due["due"][0]["book_id"] == book_id
    assert datetime.fromisoformat(due["next_at"]) == local.replace(second=0, microsecond=0) + timedelta(hours=4, minutes=30), "the next slot: half an hour before bedtime"
    assert db.val("SELECT COUNT(*) FROM push_log") == 0 and client.get("/api/push/due").json() == due, "polling is read-only"
    fired = push.tick(db)
    assert len(fired) == 1 and fired[0]["kind"] == "micro" and fired[0]["n_sent"] == 1
    assert set(sent[-1]) == {"to", "kind", "n", "book_id"} and sent[-1]["kind"] == "micro" and sent[-1]["n"] >= 1, "a count and a kind: no content"
    assert push.tick(db) == [], "each slot fires once"
    assert push.due_slots({"micro_times": ["10:30"], "bedtime": "22:30"}, local.replace(hour=22, minute=5)) == [("presleep", f"{local.date().isoformat()} 22:30")]
    assert push.due_slots({"micro_times": ["10:30"], "bedtime": "22:30"}, local.replace(hour=12, minute=0)) == []

    # A subscription the browser has dropped is removed, and with no device left nothing is sent.
    status["code"] = 410
    assert client.post("/api/push/test").json() == {"sent": 0, "n_devices": 0}
    assert client.get("/api/settings").json()["push"] is False
    db.run("DELETE FROM push_log")
    assert push.tick(db) == []


def test_next_push_slot():
    tz = timezone(timedelta(hours=9))
    noon = datetime(2026, 11, 30, 12, 0, tzinfo=tz)
    s = {"micro_times": ["10:30", "15:00"], "bedtime": "23:00"}
    assert push.next_slot(s, noon) == noon.replace(hour=15)
    assert push.next_slot(s, noon.replace(hour=22)) == noon.replace(hour=22, minute=30), "half an hour before bedtime"
    assert push.next_slot(s, noon.replace(hour=22, minute=30)) == datetime(2026, 12, 1, 10, 30, tzinfo=tz), "strictly after now, else tomorrow"
    assert push.next_slot({"micro_times": [], "bedtime": None}, noon) is None


def test_access_token_guards_the_api(env, monkeypatch):
    s = env[0]
    s.server_token = "s3cret-token"
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        assert client.get("/api/books").status_code == 401
        assert client.get("/api/auth").json() == {"required": True, "ok": False}
        assert client.get("/api/books", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.get("/api/books", headers={"Authorization": "Bearer s3cret-token"}).status_code == 200
        assert client.post("/api/auth", json={"token": "nope"}).status_code == 401
        ok = client.post("/api/auth", json={"token": "s3cret-token"})
        assert ok.json() == {"ok": True, "required": True} and "crucible_token" in ok.headers["set-cookie"] and "HttpOnly" in ok.headers["set-cookie"]
        assert client.get("/api/books").status_code == 200, "the cookie now carries the token"
    s.server_token = ""
    with TestClient(create_app()) as client:
        assert client.get("/api/books").status_code == 200 and client.get("/api/auth").json() == {"required": False, "ok": True}


async def test_offline_bundle_and_sync(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    await run_job(create_job(db, "prepare", book_id, force=True))
    bundle = client.get(f"/api/books/{book_id}/offline-bundle", params={"sessions": 2}).json()
    assert len(bundle["sessions"]) == 2 and bundle["sessions"][1]["provisional"] and bundle["calibration_levels"] == [0.4, 0.7, 0.95]
    s1, s2 = bundle["sessions"]
    assert "apprentice" not in [b["type"] for b in s1["blocks"]], "an apprentice needs its referee: not offline"
    concept = next(b for b in s1["blocks"] if b["type"] == "read")
    practice = next(b for b in s1["blocks"] if b["type"] == "practice")
    # The reading travels with the session: the unit as it stands, and (encoded) what its
    # questions hold back.
    unit = s1["units"][str(concept["unit_id"])]
    held = [b for b in unit["view"]["blocks"] if b["type"] == "hidden"]
    kept = unseal(unit["sealed"])
    assert held and all("md" not in b for b in held) and all(kept["blocks"][str(b["i"])]["md"] for b in held)
    predict = next(st for st in unit["view"]["stops"] if st["kind"] == "predict")
    key = kept["answers"][str(predict["item"]["item_id"])]
    assert key["exact"] == pytest.approx(2 / 3) and key["mistakes"][0]["value"] == 0.5 and "exact" not in json.dumps(predict["item"])
    ladder = next(st for st in unit["view"]["stops"] if st["kind"] == "ladder")
    assert all(step["work_md"] for rung in kept["ladders"][str(ladder["id"])] for step in rung)
    tries = [st for st in unit["view"]["stops"] if st["kind"] == "try"]
    sc = s1["scenarios"][str(tries[0]["node_id"])]
    assert "exact" not in json.dumps(sc["view"]) and "function trial" in sc["view"]["sim"]["js"]
    hidden = unseal(sc["sealed"])
    assert hidden["exact"] == pytest.approx(1 / 11) and hidden["explanation_md"] == ""
    first = practice["items"][0]
    ans = unseal(s1["items"][str(first["item_id"])]["sealed"])
    assert ans["kind"] == "numeric" and ans["exact"] is not None and "exact" not in json.dumps(s1["items"][str(first["item_id"])]["view"])
    # The second session supposes the first went well: it moves on, and reuses nothing.
    c2 = next(b for b in s2["blocks"] if b["type"] == "read")
    assert c2["unit_id"] != concept["unit_id"]
    ids1 = {it["item_id"] for b in s1["blocks"] for it in b.get("items", [])}
    ids2 = {it["item_id"] for b in s2["blocks"] for it in b.get("items", [])}
    assert not ids1 & ids2
    assert db.val("SELECT COUNT(*) FROM daily_sessions") == 0, "composing a bundle starts nothing"

    # ---- the session is done on the phone, two days ago, and synced now
    t0 = util.now() - timedelta(days=2)
    ts = lambda m: (t0 + timedelta(minutes=m)).isoformat(timespec="seconds")  # noqa: E731
    sc_item = sc["view"]["item_id"]
    events = [
        {"type": "forecast", "ts": ts(0), "score": 0.7},
        {"type": "predict", "ts": ts(1), "item_id": sc_item, "text": "1/6", "confidence": 3, "latency_ms": 20000},
        {"type": "explain", "ts": ts(2), "item_id": sc_item, "text": "I treated the other die as a fresh roll.", "seconds": 40},
        {"type": "read_answer", "ts": ts(3), "item_id": predict["item"]["item_id"], "text": "0.5", "confidence": 2, "latency_ms": 9000},
        {"type": "read_answer", "ts": ts(4), "item_id": ladder["rungs"][0]["steps"][-1]["item"]["item_id"], "unknown": True},
        {"type": "block_done", "ts": ts(6), "block": s1["blocks"].index(concept), "seconds": 300},
    ]
    for k, it in enumerate(practice["items"]):
        a = unseal(s1["items"][str(it["item_id"])]["sealed"])
        events.append({"type": "answer", "ts": ts(8 + k), "item_id": it["item_id"], "text": str(a["exact"]), "confidence": 2, "latency_ms": 30000, "context": "practice"})
        events.append({"type": "block_done", "ts": ts(8 + k), "block": s1["blocks"].index(practice), "item_id": it["item_id"], "seconds": 40})
    events.append({"type": "answer", "ts": ts(20), "item_id": 999999, "text": "1"})
    body = {"sessions": [{"started_at": ts(0), "ended_at": ts(25), "minutes": 45, "blocks": s1["blocks"], "events": events, "active_seconds": 1300, "want_to_return": 4}]}
    out = client.post(f"/api/books/{book_id}/offline-sync", json=body).json()["sessions"][0]
    assert not out["duplicate"] and out["summary"]["n_graded"] == len(practice["items"]) and out["summary"]["score"] == 1 and out["summary"]["forecast"] == 0.7
    assert [e["ok"] for e in out["events"]].count(False) == 1 and out["events"][-1]["error"] == "item not found"
    reads = db.all("SELECT a.*, i.id AS iid FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.role = 'reader' ORDER BY a.id")
    assert [(r["correct"], r["ts"]) for r in reads] == [(0, ts(3)), (0, ts(4))] and db.val("SELECT read_at FROM reader_units WHERE id = ?", [concept["unit_id"]]) is not None
    node = practice["items"][0]["node_id"]
    st = lm.get_state(db, node)
    assert st.learned and st.last_review_at < util.now() - timedelta(days=1.9), "evidence carries the time it happened, not the time it was synced"
    assert db.val("SELECT ts FROM attempts WHERE item_id = ? AND phase = 'predict'", [sc_item]) == ts(1)
    assert db.val("SELECT explain_text FROM attempts WHERE item_id = ? AND phase = 'predict'", [sc_item]).startswith("I treated")
    assert db.val("SELECT studied_at FROM nodes WHERE id = ?", [node]) is not None
    ds = db.one("SELECT * FROM daily_sessions")
    assert ds["status"] == "done" and ds["started_at"] == ts(0) and ds["ended_at"] == ts(25)
    # Sending the same session again changes nothing.
    again = client.post(f"/api/books/{book_id}/offline-sync", json=body).json()["sessions"][0]
    assert again["duplicate"] and db.val("SELECT COUNT(*) FROM daily_sessions") == 1
    # Two days on, the memory has visibly faded and a review is close.
    assert st.recall(util.now()) < 0.95 and st.due_at < util.now() + timedelta(days=2)


def test_grading_record(graph_book):
    client, db, book_id, ch1, ch2, _ = graph_book
    assert client.get("/api/grading").json() == {"n_graded": 0, "n_checked": 0, "n_agree": 0, "agreement": None, "mean_abs_difference": None, "n_self_graded": 0}
