"""Stage 2 through the HTTP API: prepare material, run a daily session, come back after a few
days for spaced reviews, and read the measures. The model is scripted; time is shifted."""

from __future__ import annotations

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from crucible import util
from crucible.ingest.structure import add_book
from crucible.jobs import create_job
from crucible.learner import model as lm
from crucible.pipeline.build import Builder, JobCtx, run_job
from tests.conftest import RECALL


def do_concept(client, sid: int, node_id: int, text: str = "1/6") -> dict:
    sc = client.get(f"/api/concepts/{node_id}/scenario").json()
    pr = client.post(f"/api/items/{sc['item_id']}/predict", json={"session_id": sid, "text": text, "confidence": 3, "params": {}, "latency_ms": 5000}).json()
    client.post(f"/api/attempts/{pr['attempt_id']}/explain", json={"text": "I treated the other die as a fresh roll.", "seconds": 30})
    ins = client.get(f"/api/items/{sc['item_id']}/instruction", params={"session_id": sid}).json()
    assert ins["explanation_md"] == "" and ins["citations"]  # the book's passage, nothing model-written
    return pr


def answer_reader(client, sid: int, view: dict, db) -> dict:
    """Answer a question of the Reader correctly."""
    from crucible.api.common import option_order

    row = db.one("SELECT * FROM items WHERE id = ?", [view["item_id"]])
    body = {"session_id": sid, "confidence": 2, "latency_ms": 20000}
    if row["kind"] == "choice":
        body["choice_index"] = option_order(row["id"], len(view["options_md"])).index(row["correct_index"])
    else:
        body["text"] = str(row["exact"])
    return client.post(f"/api/reader/items/{view['item_id']}/answer", json=body).json()


def answer_item(client, sid: int | None, it: dict, db, right: bool = True, context: str = "practice", confidence: int = 2) -> dict:
    view = client.get(f"/api/items/{it['item_id']}").json()
    body = {"session_id": sid, "confidence": confidence, "latency_ms": 40000, "context": context}
    if view["kind"] == "numeric":
        exact = db.val("SELECT exact FROM items WHERE id = ?", [it["item_id"]])
        body["text"] = str(exact if right else (exact + 0.3 if exact < 0.6 else exact - 0.3))
    elif view["kind"] == "choice":
        row = db.one("SELECT * FROM items WHERE id = ?", [it["item_id"]])
        from crucible.api.common import option_order

        order = option_order(row["id"], len(view["options_md"]))
        correct_display = order.index(row["correct_index"])
        body["choice_index"] = correct_display if right else (correct_display + 1) % len(order)
    else:
        body["text"] = RECALL["model_answer_md"] if right else RECALL["wrong_answer_md"]
    r = client.post(f"/api/items/{it['item_id']}/answer", json=body)
    assert r.status_code == 200, r.text
    return r.json()


async def test_prepare_then_a_first_session_then_spaced_reviews(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book

    # Chapter 2's concepts rest on a chapter 1 concept. Chapter 1 has no practice material yet,
    # but it can be read: new material needs only the book's own text.
    t = client.get(f"/api/books/{book_id}/today").json()
    assert t["counts"]["total"] == 6 and t["counts"]["learnable"] >= 1 and t["counts"]["waiting_for_material"] == 0
    assert t["stock"]["study_needed"] >= 1 and t["session"] is None and t["plan"]["is_default"]
    assert "read" in [b["type"] for b in t["preview"]["blocks"]]
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND status = 'text'", [ch1]) >= 1, "the plain text is there before any model call"

    await run_job(create_job(db, "prepare", book_id, force=True))
    t = client.get(f"/api/books/{book_id}/today").json()
    assert t["counts"]["learnable"] >= 1 and t["frontier"] and t["frontier"][0]["chapter_id"] == ch1
    assert [b["type"] for b in t["preview"]["blocks"]][0] == "forecast" and t["preview"]["minutes"] == 45
    light = client.get(f"/api/books/{book_id}/today", params={"light": True}).json()["preview"]
    assert light["minutes"] == 10 and "read" not in [b["type"] for b in light["blocks"]], "the preview follows the options chosen"
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND status = 'text'", [ch1]) == 0, "the prepare job laid the next reading out"

    # ---- day 0: the first session
    s1 = client.post(f"/api/books/{book_id}/daily-sessions", json={"minutes": 45}).json()
    sid, did = s1["session_id"], s1["id"]
    assert client.post(f"/api/books/{book_id}/daily-sessions", json={}).json()["id"] == did, "a session in progress is resumed"
    types = [b["type"] for b in s1["blocks"]]
    assert types[0] == "forecast" and types[-1] == "close" and "read" in types and "concept" not in types and "practice" in types
    client.post(f"/api/daily-sessions/{did}/forecast", json={"score": 0.9})

    node_ids = []
    for i, b in enumerate(s1["blocks"]):
        if b["type"] == "read":
            assert b["title"] == "Read" and b["node_ids"] and all(n.startswith("Idea") for n in b["node_names"])
            unit = client.get(f"/api/reader/units/{b['unit_id']}").json()
            assert unit["status"] == "ready" and unit["chapter_id"] == ch1
            for stop in unit["stops"]:
                if stop["kind"] in ("recall", "predict"):
                    r = answer_reader(client, sid, stop["item"], db)
                    assert r["result"]["correct"]
                elif stop["kind"] == "try":
                    assert client.get(f"/api/concepts/{stop['node_id']}/self-explain").status_code == 403, "nothing about the answer before a prediction"
                    pr = do_concept(client, sid, stop["node_id"])
                    assert pr["verdict"] == "miss"
            node_ids += b["node_ids"]
            client.post(f"/api/daily-sessions/{did}/blocks/{i}/done", json={"seconds": 300 * len(b["node_ids"])})
        elif b["type"] == "self_explain":
            ctx = client.get(f"/api/concepts/{b['node_id']}/self-explain").json()
            assert ctx["exact"] == pytest.approx(1 / 11) and ctx["your_prediction"] == pytest.approx(1 / 6) and ctx["tempting"]["value"] == pytest.approx(1 / 6)
            assert "{{" not in ctx["setup_md"] and b["title"] == "Explain it yourself" and b["node_name"]
            r = client.post(f"/api/concepts/{b['node_id']}/self-explain", json={"session_id": sid, "text": "I treated the other die as a fresh roll; conditioning keeps only outcomes where the condition holds.", "seconds": 60}).json()
            assert r["score"] is not None and r["model_answer_md"]
            client.post(f"/api/daily-sessions/{did}/blocks/{i}/done", json={"seconds": 60})
        elif b["type"] == "practice":
            assert all(it["reason"] == "new" for it in b["items"])
            for k, it in enumerate(b["items"]):
                miss = k == len(b["items"]) - 1  # one miss, on the last concept
                res = answer_item(client, sid, it, db, right=not miss)
                assert res["learner"] is not None and (res["correct"] is (not miss))
                client.post(f"/api/daily-sessions/{did}/blocks/{i}/done", json={"seconds": 50, "item_id": it["item_id"]})
    assert node_ids, "the session taught something"
    first = node_ids[0]
    assert db.val("SELECT studied_at FROM nodes WHERE id = ?", [first]) is not None
    assert db.val("SELECT study_seconds FROM nodes WHERE id = ?", [first]) >= 300
    done = client.get(f"/api/daily-sessions/{did}").json()
    assert all(b["done"] for b in done["blocks"] if b["type"] not in ("close", "apprentice", "mission", "oral"))

    end = client.post(f"/api/daily-sessions/{did}/end", json={"active_seconds": 900, "want_to_return": 4, "tomorrow_forecast": 0.8}).json()
    sm = end["summary"]
    assert end["status"] == "done" and sm["n_graded"] >= 2 and 0 < sm["score"] < 1 and sm["forecast"] == 0.9 and sm["n_concepts"] == len(node_ids)
    assert sm["missed"] and sm["plan"]["n_learned"] >= 1
    st = lm.get_state(db, first)
    assert st.learned and not st.mastered and st.stability is not None

    # The day's misses are queued for a last look before sleep.
    ps = client.get(f"/api/books/{book_id}/presleep").json()["items"]
    assert len(ps) >= 1
    r = answer_item(client, None, ps[0], db, context="presleep")
    assert r["correct"] and db.val("SELECT COUNT(*) FROM sessions WHERE kind = 'ambient'") == 1

    # ---- three days later: the concept is due, and reviews need fresh surfaces
    util.shift_clock(timedelta(days=3))
    t = client.get(f"/api/books/{book_id}/today").json()
    assert t["counts"]["due"] >= 1 and t["stock"]["review_needed"] >= 1 and t["done_today"] is None
    await run_job(create_job(db, "prepare", book_id, force=True))
    assert ("smith", "review_stock") in script.calls
    roles = {r["role"]: r["n"] for r in db.all("SELECT role, COUNT(*) n FROM items WHERE node_id = ? AND status = 'verified' GROUP BY role", [first])}
    assert roles["recall"] == 1 and roles["oral"] == 1 and roles["micro"] == 2 and roles["variant"] >= 5
    hard = db.one("SELECT difficulty FROM items WHERE node_id = ? AND role = 'variant' ORDER BY id DESC LIMIT 1", [first])
    assert hard["difficulty"] == 0.5

    s2 = client.post(f"/api/books/{book_id}/daily-sessions", json={"minutes": 45}).json()
    recall = next(b for b in s2["blocks"] if b["type"] == "recall")
    mine = [it for it in recall["items"] if it["node_id"] == first]
    assert mine and not mine[0]["repeat"], "a review is a surface never seen before"
    res = answer_item(client, s2["session_id"], mine[0], db, context="review", confidence=3)
    if mine[0]["kind"] == "free":
        assert res["score"] == 1.0 and all(p["met"] for p in res["points"]) and res["solution_md"]
    assert res["correct"] and res["learner"]["mastered"], "two distinct surfaces, more than a day apart"
    assert res["learner"]["recall_before"] < 1
    client.post(f"/api/daily-sessions/{s2['id']}/end", json={"active_seconds": 300})

    # One-tap questions for the phone.
    mq = client.get(f"/api/books/{book_id}/micro").json()["items"]
    assert mq and mq[0]["role"] == "micro" and len(mq[0]["options_md"]) == 3
    n_ledger = client.get("/api/calibration", params={"book_id": book_id}).json()["n"]
    got = answer_item(client, None, mq[0], db, context="micro")
    assert got["correct"] and got["learner"]["node_name"]
    assert db.val("SELECT confidence FROM attempts WHERE id = ?", [got["attempt_id"]]) is None
    assert client.get("/api/calibration", params={"book_id": book_id}).json()["n"] == n_ledger, "a one-tap answer states no confidence"

    # ---- the measures
    mem = client.get(f"/api/books/{book_id}/memory").json()
    assert mem["n_reviews"] >= 1 and mem["retention_curve"] and mem["model_calibration"]["n"] >= 4 and mem["n_mastered"] >= 1
    assert 0 <= mem["model_calibration"]["brier"] <= 1 and len(mem["due_forecast"]) == 14 and mem["weather"]["fog"] >= 1
    cal = client.get("/api/calibration", params={"book_id": book_id}).json()
    assert cal["n"] >= 4 and len(cal["levels"]) == 3 and cal["by_topic"] and cal["forecasts"][0]["forecast"] == 0.9
    assert cal["predictions"]["n"] >= 1 and cal["brier"] is not None

    graph = client.get(f"/api/books/{book_id}/graph").json()
    node = next(n for n in graph["nodes"] if n["id"] == first)
    assert node["learner"]["mastered"] and node["learner"]["weather"] == "clear" and node["studied_at"]
    assert any(n["learner"] is None for n in graph["nodes"]), "untouched nodes stay fogged"


async def test_free_text_answers_are_graded_and_can_be_overruled(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    await run_job(create_job(db, "prepare", book_id, force=True))
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    await Builder(JobCtx(db, None)).build_review_stock(ch2, [node])
    item = db.one("SELECT id FROM items WHERE node_id = ? AND role = 'recall' AND status = 'verified'", [node])["id"]
    view = client.get(f"/api/items/{item}").json()
    assert view["kind"] == "free" and view["free"] == {"seconds": None, "spoken": False} and "points" not in view and "model_answer_md" not in str(view)
    sid = client.post("/api/sessions", json={"kind": "study", "chapter_id": ch2}).json()["session_id"]

    wrong = client.post(f"/api/items/{item}/answer", json={"session_id": sid, "text": RECALL["wrong_answer_md"], "confidence": 3, "context": "review"}).json()
    assert wrong["correct"] is False and wrong["score"] < 0.6 and wrong["wrong_claims"] and wrong["solution_md"].startswith("Conditioning keeps")
    p_low = lm.get_state(db, node).p
    # The learner overrules the grader: the log is corrected and the model recomputed.
    assert client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": False}).status_code == 422
    checked = client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": False, "score": 1.0}).json()
    assert checked["score"] == 1.0 and checked["learner"]["node_id"] == node and checked["learner"]["p_mastery"] > p_low
    assert client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": True}).json()["learner"] is None, "agreeing changes nothing"
    assert lm.get_state(db, node).p > p_low
    assert db.val("SELECT correct FROM attempts WHERE id = ?", [wrong["attempt_id"]]) == 1

    # When the grader is unreachable the answer is kept, ungraded, and the learner grades it.
    from crucible import llm as llm_mod

    def down(role, *a):
        raise llm_mod.LLMError("offline")

    oral = db.one("SELECT id FROM items WHERE node_id = ? AND role = 'oral' AND status = 'verified'", [node])["id"]
    assert client.get(f"/api/items/{oral}").json()["free"] == {"seconds": 90, "spoken": True}
    llm_mod.set_llm(llm_mod.FakeLLM(down))
    r = client.post(f"/api/items/{oral}/answer", json={"session_id": sid, "text": "Conditioning keeps the outcomes where the condition holds.", "spoken": True}).json()
    assert r["pending"] is True and r["correct"] is None and r["learner"] is None and r["solution_md"]
    assert client.post(f"/api/attempts/{r['attempt_id']}/spot-check", json={"agree": True, "score": 0.7}).json()["score"] == 0.7
    assert db.val("SELECT COUNT(*) FROM learner_events WHERE attempt_id = ?", [r["attempt_id"]]) == 1


async def test_plan_and_settings(graph_book):
    client, db, book_id, ch1, ch2, _ = graph_book
    p = client.get(f"/api/books/{book_id}/plan").json()
    assert p["is_default"] and p["forecast"]["n_path"] == 6
    goal = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    p = client.put(f"/api/books/{book_id}/plan", json={"goal_node_ids": [goal], "daily_minutes": 20, "days_per_week": 3, "exam_date": "2030-01-01"}).json()
    assert not p["is_default"] and p["forecast"]["n_path"] == 2 and p["forecast"]["on_track"] is True
    assert client.put(f"/api/books/{book_id}/plan", json={"daily_minutes": 2}).status_code == 422
    s = client.put("/api/settings", json={"timezone": "Europe/Berlin", "micro_times": ["9:05", "16:30"], "bedtime": "23:00"}).json()
    assert s["micro_times"] == ["09:05", "16:30"] and s["calibration_levels"] == [0.4, 0.7, 0.95]
    assert client.put("/api/settings", json={"timezone": "Mars/Olympus"}).status_code == 422
    assert client.put("/api/settings", json={"bedtime": "25:00"}).status_code == 422


async def test_ending_a_session_starts_the_prepare_job_within_its_daily_budget(graph_book, env):
    """prepare.auto: after a session, upcoming material is written in the background, unless
    today's budget for it is already spent."""
    import asyncio

    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    first = create_job(db, "prepare", book_id, force=True)
    await run_job(first)
    db.update("jobs", first, status="done")  # as the job runner would have left it
    s.prepare_auto = True

    def one_session() -> None:
        ds = client.post(f"/api/books/{book_id}/daily-sessions", json={"minutes": 15}).json()
        for i, b in enumerate(ds["blocks"]):
            if b["type"] == "concept":
                do_concept(client, ds["session_id"], b["node_id"])
                client.post(f"/api/daily-sessions/{ds['id']}/blocks/{i}/done", json={"seconds": 60})
            elif b["type"] == "practice":
                for it in b["items"]:
                    answer_item(client, ds["session_id"], it, db)
                    client.post(f"/api/daily-sessions/{ds['id']}/blocks/{i}/done", json={"seconds": 30, "item_id": it["item_id"]})
        client.post(f"/api/daily-sessions/{ds['id']}/end", json={"active_seconds": 200})

    # The cap is already spent: nothing starts.
    s.prepare_max_usd_per_day = 0.0
    n_jobs = db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'")
    one_session()
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs
    # With budget, the studied concept's review material is written without being asked for.
    s.prepare_max_usd_per_day = 3.0
    one_session()
    job = db.one("SELECT * FROM jobs WHERE kind = 'prepare' ORDER BY id DESC LIMIT 1")
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs + 1 and "force" in job["params"] and '"force": false' in job["params"]
    for _ in range(600):
        if client.get(f"/api/jobs/{job['id']}").json()["status"] in ("done", "error"):
            break
        await asyncio.sleep(0.2)
    assert client.get(f"/api/jobs/{job['id']}").json()["status"] == "done"
    assert ("smith", "review_stock") in script.calls
    assert client.get(f"/api/books/{book_id}/today").json()["stock"]["auto"] is True

    # A prepare job that stopped at a previous day's budget is resumed, not left to block the next one.
    db.update("jobs", job["id"], status="paused", resume_at=None)
    one_session()
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs + 1, "no second job: the paused one was picked up"
    for _ in range(600):
        if client.get(f"/api/jobs/{job['id']}").json()["status"] in ("done", "error"):
            break
        await asyncio.sleep(0.2)
    assert client.get(f"/api/jobs/{job['id']}").json()["status"] == "done"
