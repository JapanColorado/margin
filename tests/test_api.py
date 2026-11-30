"""The HTTP API, driven the way the web UI drives it."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from crucible.ingest.structure import add_book
from crucible.jobs import create_job
from crucible.pipeline.build import run_job
from crucible.util import iso_in


@pytest.fixture
async def built(env, pdf_path):
    """A book with chapter 2 built for study, chapter 1 as baseline, the graph and the diagnostic bank."""
    _, db, script = env
    book_id, _ = add_book(pdf_path)
    ch1 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])["id"]
    ch2 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])["id"]
    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch2], baseline=False))
    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch1], baseline=True))
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    await run_job(create_job(db, "diagnostic_bank", book_id))
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        yield client, db, book_id, ch1, ch2


def test_health_and_library(built):
    client, db, book_id, ch1, ch2 = built
    h = client.get("/api/health").json()
    assert h["auth_mode"] == "subscription" and {c["name"] for c in h["checks"]} >= {"node", "sandbox", "auth"}
    books = client.get("/api/books").json()
    assert len(books) == 1 and books[0]["graph"]["status"] == "ready" and books[0]["diagnostic_bank"]["n_nodes_covered"] == 6
    by_id = {c["id"]: c for c in books[0]["chapters"]}
    assert by_id[ch2]["stage0"] == {"status": "ready", "n_concepts": 3, "n_items": 12, "n_rejected": 0}
    assert by_id[ch1]["condition"] == "baseline"
    assert client.get("/api/usage").json()["calls"] == 0  # the scripted model records nothing
    assert client.get("/api/nope").status_code == 404
    png = client.get(f"/api/books/{book_id}/pages/1/image")
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    assert client.get(f"/api/books/{book_id}/pages/99/image").status_code == 404


def test_study_flow_enforces_attempt_before_answer(built):
    client, db, book_id, ch1, ch2 = built
    detail = client.get(f"/api/chapters/{ch2}").json()
    assert [c["ready"] for c in detail["concepts"]] == [True, True, True] and detail["sealed_tests"][0]["status"] == "locked"
    sess = client.post("/api/sessions", json={"kind": "study", "chapter_id": ch2}).json()
    sid, node = sess["session_id"], sess["queue"][0]
    assert len(sess["queue"]) == 3

    sc = client.get(f"/api/concepts/{node}/scenario").json()
    item = sc["item_id"]
    assert "{{n}}" in sc["setup_md"] and sc["params"][0]["name"] == "n" and "function trial" in sc["sim"]["js"]
    assert sc["sim"]["kind"] == "trial" and sc["sim"]["outcome"] == "bernoulli" and sc["sim"]["sweep_param"] is None
    assert "exact" not in sc and "explanation_md" not in sc and "exact_py" not in json.dumps(sc)

    # Nothing is revealed before a prediction is committed.
    assert client.get(f"/api/items/{item}/instruction", params={"session_id": sid}).status_code == 403
    assert client.post(f"/api/items/{item}/exact", json={"session_id": sid, "params": {"n": 8}}).status_code == 403

    bad = client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "one sixth", "confidence": 3, "params": {}, "latency_ms": 10})
    assert bad.status_code == 422 and "0.3" in bad.json()["detail"]
    assert client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "1.5", "confidence": 3, "params": {}, "latency_ms": 10}).status_code == 422

    pr = client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "1/6", "confidence": 3, "params": {"n": 6}, "latency_ms": 4000}).json()
    assert pr["verdict"] == "miss" and pr["confident_miss"] is True and pr["exact"] == pytest.approx(1 / 11) and pr["value"] == pytest.approx(1 / 6)

    assert client.post(f"/api/attempts/{pr['attempt_id']}/explain", json={"text": "I treated the other die as a fresh roll.", "seconds": 40}).json() == {"ok": True}
    ins = client.get(f"/api/items/{item}/instruction", params={"session_id": sid}).json()
    assert ins["explanation_md"] and ins["misconception_md"].startswith("If you treat") and ins["citations"][0]["page"] == 2
    assert client.post(f"/api/items/{item}/bridge", json={"attempt_id": pr["attempt_id"]}).json()["bridge_md"].startswith("You treated")
    # Slider exploration: the exact value for other parameters comes from the sandbox.
    assert client.post(f"/api/items/{item}/exact", json={"session_id": sid, "params": {"n": 8}}).json()["exact"] == pytest.approx(1 / 15)

    variants = client.get(f"/api/concepts/{node}/variants").json()
    assert len(variants) == 3 and all("solution_md" not in v and v["answer"]["kind"] == "probability" for v in variants)
    by_title = {v["title"]: v for v in variants}
    right = client.post(f"/api/items/{by_title['Two Coins']['item_id']}/answer", json={"session_id": sid, "text": "75%", "confidence": 2, "latency_ms": 1}).json()
    assert right["correct"] is True and right["solution_md"] and right["exact"] == pytest.approx(0.75)
    wrong = client.post(f"/api/items/{by_title['Even Then High']['item_id']}/answer", json={"session_id": sid, "text": "0.5", "confidence": 3, "latency_ms": 1}).json()
    assert wrong["correct"] is False and wrong["exact"] == pytest.approx(2 / 3)

    client.post(f"/api/concepts/{node}/complete", json={"session_id": sid, "seconds": 300})
    client.post(f"/api/sessions/{sid}/end", json={"active_seconds": 320, "want_to_return": 4})
    detail = client.get(f"/api/chapters/{ch2}").json()
    assert detail["study"]["total_seconds"] == 300 and detail["concepts"][0]["studied_at"]
    assert len(client.post("/api/sessions", json={"kind": "study", "chapter_id": ch2}).json()["queue"]) == 2

    # A hit carries no misconception note.
    node2 = sess["queue"][1]
    item2 = client.get(f"/api/concepts/{node2}/scenario").json()["item_id"]
    hit = client.post(f"/api/items/{item2}/predict", json={"session_id": sid, "text": "0.09", "confidence": 1, "params": {}, "latency_ms": 1}).json()
    assert hit["verdict"] == "hit" and hit["confident_miss"] is False
    assert client.get(f"/api/items/{item2}/instruction", params={"session_id": sid}).json()["misconception_md"] is None

    # Reporting an error retires the item.
    client.post(f"/api/items/{item2}/report", json={"reason": "wrong answer"})
    assert client.get(f"/api/concepts/{node2}/scenario").status_code == 404


def test_sealed_items_never_leak_and_tests_grade_leniently(built):
    client, db, book_id, ch1, ch2 = built
    sealed = db.one("SELECT id FROM items WHERE sealed = 1 AND role = 'sealed_test' AND chapter_id = ?", [ch2])["id"]
    sid = client.post("/api/sessions", json={"kind": "study", "chapter_id": ch2}).json()["session_id"]
    assert client.post(f"/api/items/{sealed}/answer", json={"session_id": sid, "text": "0.5", "confidence": 2}).status_code == 404
    assert client.post(f"/api/audit/{sealed}", json={"verdict": "correct"}).status_code == 404

    tests = client.get("/api/sealed-tests").json()
    t = next(x for x in tests if x["chapter_id"] == ch2)
    assert t["status"] == "locked" and t["label"] == "+7d" and t["available_at"] is None
    assert client.post(f"/api/sealed-tests/{t['id']}/start", json={}).status_code == 403

    done = client.post(f"/api/chapters/{ch2}/study-complete").json()
    assert done["study"]["completed_at"]
    t = next(x for x in client.get("/api/sealed-tests").json() if x["id"] == t["id"])
    assert t["status"] == "locked" and t["available_at"] > iso_in(6.9)

    started = client.post(f"/api/sealed-tests/{t['id']}/start", json={"force": True}).json()
    items = started["items"]
    assert len(items) == t["n_items"] and all("solution_md" not in json.dumps(i) for i in items)
    answers = []
    for i, it in enumerate(items):
        row = db.one("SELECT exact, kind FROM items WHERE id = ?", [it["item_id"]])
        if i == 0:
            answers.append({"item_id": it["item_id"], "text": "not a number", "confidence": 1, "latency_ms": 5})  # unreadable => wrong, not a 422
        elif i == 1:
            continue  # unanswered => wrong
        else:
            answers.append({"item_id": it["item_id"], "text": repr(row["exact"]), "confidence": 3, "latency_ms": 5})
    res = client.post(f"/api/sealed-tests/{t['id']}/submit", json={"session_id": started["session_id"], "seconds": 600, "answers": answers})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["n_items"] == len(items) and body["n_correct"] == len(items) - 2 and set(body) == {"score", "n_correct", "n_items", "per_item"}
    assert client.post(f"/api/sealed-tests/{t['id']}/start", json={"force": True}).status_code == 409  # sealed items are used once

    # Baseline chapter: timer, completion, test; then the experiment report compares the two arms.
    assert client.post(f"/api/chapters/{ch1}/timer", json={"action": "start"}).json()["running_since"]
    db.run("UPDATE chapters SET timer_started_at = ? WHERE id = ?", [iso_in(-1 / 24), ch1])  # pretend an hour passed
    stopped = client.post(f"/api/chapters/{ch1}/timer", json={"action": "stop"}).json()
    assert 3590 < stopped["total_seconds"] < 3620 and stopped["running_since"] is None
    client.post(f"/api/chapters/{ch1}/study-complete")
    bt = next(x for x in client.get("/api/sealed-tests").json() if x["chapter_id"] == ch1)
    bs = client.post(f"/api/sealed-tests/{bt['id']}/start", json={"force": True}).json()
    client.post(f"/api/sealed-tests/{bt['id']}/submit", json={"session_id": bs["session_id"], "seconds": 60, "answers": []})
    db.run("UPDATE chapters SET study_seconds = 1800 WHERE id = ?", [ch2])
    rep = client.get("/api/experiments").json()
    units = {u["chapter_id"]: u for u in rep["units"]}
    assert units[ch2]["condition"] == "crucible" and units[ch2]["efficiency"] == pytest.approx(body["score"] / 0.5, rel=1e-3)
    assert units[ch1]["efficiency"] == 0 and rep["summary"]["speedup"] is None and "pilot" not in rep["summary"]["note"]


def test_audit_queue_and_error_rate(built):
    client, db, book_id, ch1, ch2 = built
    first = client.get("/api/audit/next", params={"book_id": book_id}).json()
    item = first["item"]
    assert first["stats"]["audited"] == 0 and item["verification"]["checks"] and item["book_id"] == book_id and item["sim"]["estimand"] == "mean"
    assert db.val("SELECT COUNT(*) FROM items WHERE audit_sample = 1 AND sealed = 1") == 0  # sealed items are never sampled
    stats = client.post(f"/api/audit/{item['item_id']}", json={"verdict": "wrong", "category": "wrong_answer", "note": "off by one"}).json()
    assert stats["wrong"] == 1 and stats["error_rate"] == 1.0 and stats["by_category"] == {"wrong_answer": 1}
    assert db.val("SELECT status FROM items WHERE id = ?", [item["item_id"]]) == "retired"
    seen = {item["item_id"]}
    for _ in range(4):
        nxt = client.get("/api/audit/next", params={"book_id": book_id}).json()["item"]
        assert nxt["item_id"] not in seen
        seen.add(nxt["item_id"])
        stats = client.post(f"/api/audit/{nxt['item_id']}", json={"verdict": "correct"}).json()
    assert stats["audited"] == 5 and stats["error_rate"] == pytest.approx(0.2) and 0 < stats["ci_low"] < 0.2 < stats["ci_high"] < 1


def test_graph_editing_keeps_the_graph_acyclic_and_logs_edits(built):
    client, db, book_id, ch1, ch2 = built
    g = client.get(f"/api/books/{book_id}/graph").json()
    assert g["stats"]["n_nodes"] == 6 and g["stats"]["by_type"]["prerequisite"] == 5 and all(n["state"] == "unknown" for n in g["nodes"])
    prereq = [e for e in g["edges"] if e["type"] == "prerequisite"]
    chain = next(e for e in prereq)
    # Closing a cycle is refused.
    assert client.post(f"/api/books/{book_id}/edges", json={"src": chain["dst"], "dst": chain["src"], "type": "prerequisite"}).status_code == 409
    assert client.post(f"/api/books/{book_id}/edges", json={"src": chain["dst"], "dst": chain["src"], "type": "confused_with"}).status_code == 200

    detail = client.get(f"/api/nodes/{chain['src']}").json()
    assert detail["citations"] and detail["edges_out"]
    renamed = client.patch(f"/api/nodes/{chain['src']}", json={"name": "Counting equally likely outcomes"}).json()
    assert renamed["name"] == "Counting equally likely outcomes"

    # Review: wrong deletes the edge, wrong_direction flips it; precision counts only "correct".
    rv = client.get(f"/api/books/{book_id}/graph/review/next").json()
    assert rv["edge"] and rv["src"]["node"]["id"] == rv["edge"]["src"] and rv["stats"]["reviewed"] == 0
    stats = client.post(f"/api/edges/{rv['edge']['id']}/review", json={"verdict": "wrong"}).json()
    assert stats["reviewed"] == 1 and stats["precision"] == 0.0
    assert db.val("SELECT status FROM edges WHERE id = ?", [rv["edge"]["id"]]) == "deleted"
    rv2 = client.get(f"/api/books/{book_id}/graph/review/next").json()
    assert rv2["edge"]["id"] != rv["edge"]["id"]
    stats = client.post(f"/api/edges/{rv2['edge']['id']}/review", json={"verdict": "correct"}).json()
    assert stats["precision"] == 0.5 and stats["by_verdict"] == {"wrong": 1, "correct": 1}

    # Merge and delete.
    nodes = client.get(f"/api/books/{book_id}/graph").json()["nodes"]
    a, b = nodes[-1]["id"], nodes[-2]["id"]
    merged = client.post(f"/api/nodes/{a}/merge", json={"into_id": b}).json()
    assert merged["id"] == b and client.get(f"/api/nodes/{a}").status_code == 404
    assert client.delete(f"/api/nodes/{nodes[0]['id']}").json() == {"ok": True}
    g2 = client.get(f"/api/books/{book_id}/graph").json()
    assert g2["stats"]["n_nodes"] == 4
    from crucible.pipeline import graphops

    assert graphops.find_cycle(graphops.prerequisite_pairs(db, book_id)) is None
    actions = [r["action"] for r in db.all("SELECT action FROM graph_edits ORDER BY id")]
    assert {"edge_added", "node_edited", "edge_deleted", "node_merged", "node_deleted"} <= set(actions)
    assert "removed the prerequisite edge" in graphops.edits_for_prompt(db, book_id)


def test_adaptive_diagnostic_run(built):
    client, db, book_id, ch1, ch2 = built
    assert client.get(f"/api/books/{book_id}/diagnostic/latest").json() is None
    prog = client.post(f"/api/books/{book_id}/diagnostic", json={"time_budget_min": 20, "max_items": 10}).json()
    run = prog["run_id"]
    assert prog["status"] == "running" and prog["n_answered"] == 0 and sum(prog["counts"].values()) == 6

    asked = []
    for step in range(10):
        nxt = client.get(f"/api/diagnostic/{run}/next").json()
        if nxt["done"]:
            break
        item = nxt["item"]
        assert client.get(f"/api/diagnostic/{run}/next").json()["item"]["item_id"] == item["item_id"]  # stable across reloads
        assert "solution_md" not in json.dumps(item) and item["role"] == "diagnostic"
        row = db.one("SELECT * FROM items WHERE id = ?", [item["item_id"]])
        asked.append(row["node_id"])
        if step == 2:
            body = {"item_id": item["item_id"], "dont_know": True, "confidence": 1, "latency_ms": 5}
        elif item["kind"] == "choice":
            correct_text = json.loads(row["payload"])["options_md"][row["correct_index"]]
            body = {"item_id": item["item_id"], "choice_index": item["options_md"].index(correct_text), "confidence": 3, "latency_ms": 5}
        else:
            body = {"item_id": item["item_id"], "text": repr(row["exact"]), "confidence": 3, "latency_ms": 5}
        res = client.post(f"/api/diagnostic/{run}/answer", json=body).json()
        assert set(res) == {"progress"}  # deliberately no right/wrong feedback
    assert len(asked) == len(set(asked)) >= 2
    assert client.post(f"/api/diagnostic/{run}/answer", json={"item_id": 1, "text": "1", "confidence": 2}).status_code == 409

    fin = client.post(f"/api/diagnostic/{run}/finish").json()
    assert fin["progress"]["status"] == "finished"
    nodes = client.get(f"/api/books/{book_id}/graph").json()["nodes"]
    assert all(n["p_mastery"] is not None for n in nodes) and any(n["state"] == "cleared" for n in nodes)
    if fin["check_test_id"]:
        check = next(t for t in client.get("/api/sealed-tests").json() if t["id"] == fin["check_test_id"])
        assert check["kind"] == "diagnostic_check" and check["status"] == "available"
    # A run survives a server restart: the model is rebuilt from the stored answers.
    from crucible.diagnostic import service

    service._models.clear()
    assert client.get(f"/api/books/{book_id}/diagnostic/latest").json()["status"] == "finished"


def test_upload_delete_and_job_endpoints(env, pdf_path, epub_path):
    _, db, _ = env
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        up = client.post("/api/books", files={"file": ("tiny.epub", epub_path.read_bytes(), "application/epub+zip")}).json()
        assert up["job_id"] is None and up["book"]["format"] == "epub" and len(up["book"]["chapters"]) == 2
        assert client.post("/api/books", files={"file": ("notes.txt", b"hello", "text/plain")}).status_code == 400
        assert client.post("/api/books", files={"file": ("broken.pdf", b"not a pdf", "application/pdf")}).status_code == 400
        bid = up["book"]["id"]
        assert client.get(f"/api/books/{bid}/pages/1/image").status_code == 404
        assert client.post(f"/api/books/{bid}/build", json={"kind": "diagnostic_bank"}).status_code == 409  # no graph yet
        assert client.post(f"/api/books/{bid}/build", json={"kind": "chapter"}).status_code == 400
        ch = up["book"]["chapters"][0]["id"]
        patched = client.patch(f"/api/chapters/{ch}", json={"title": "Counting"}).json()
        assert patched["title"] == "Counting"
        job_id = client.post(f"/api/books/{bid}/build", json={"kind": "graph"}).json()["job_id"]
        job = client.get(f"/api/jobs/{job_id}").json()
        assert job["kind"] == "graph" and job["status"] in ("running", "done")
        assert client.get("/api/jobs").json()[0]["id"] == job_id
        assert client.delete(f"/api/books/{bid}").json() == {"ok": True}
        assert client.get("/api/books").json() == []


def test_memory_model_fit_and_reset(env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from crucible.api.app import create_app
    from crucible.learner import fit as fit_mod
    from crucible.learner import model as lm
    from crucible.util import now_iso

    _, db, _ = env
    bid = db.insert("books", title="T", format="pdf", source_path="/x", sha256="x", n_pages=1, created_at=now_iso())
    ch = db.insert("chapters", book_id=bid, number=1, ord=0, title="One", page_start=1, page_end=1)
    nid = db.insert("nodes", book_id=bid, chapter_id=ch, key="a", name="A", description="x")
    t0 = datetime(2026, 3, 2, 9, tzinfo=timezone.utc)
    for gap in (0, 2, 5, 12):
        ts = (t0 + timedelta(days=gap)).isoformat(timespec="seconds")
        db.insert("learner_events", node_id=nid, book_id=bid, ts=ts, source="review", correct=1.0, rating=3, kind="numeric", p_before=0.1)
    lm.rebuild_node(db, nid)
    stability = lm.get_state(db, nid).stability

    with TestClient(create_app()) as client:
        st = client.get("/api/memory-model").json()
        assert st["reviews"] == 3 and st["min_reviews"] == 512 and st["fitted"] is False and st["fitted_at"] is None and st["running"] is False
        assert len(st["parameters"]) == 21 and isinstance(st["optimizer_available"], bool)
        r = client.post("/api/memory-model/fit")
        assert r.status_code == 409 and "3 reviews so far, and a fit needs 512" in r.json()["detail"]

        monkeypatch.setattr(fit_mod, "MIN_REVIEWS", 3)
        w = list(lm.DEFAULT_PARAMETERS)
        w[20] = 0.4
        monkeypatch.setattr(fit_mod, "_optimise", lambda logs: w)
        out = client.post("/api/memory-model/fit").json()
        assert out["fitted"] and out["fitted_reviews"] == 3 and out["replayed"] == 1 and out["parameters"][20] == 0.4 and out["fitted_at"]
        assert client.get("/api/memory-model").json()["fitted"] is True
        memory = next(c for c in client.get("/api/health").json()["checks"] if c["name"] == "memory model")
        assert "fitted" in memory["detail"] and "3 of your reviews" in memory["detail"]

        back = client.post("/api/memory-model/reset").json()
        assert back["fitted"] is False and back["parameters"] == list(lm.DEFAULT_PARAMETERS)
        assert "default parameters" in next(c for c in client.get("/api/health").json()["checks"] if c["name"] == "memory model")["detail"]
    assert lm.get_state(db, nid).stability == stability
