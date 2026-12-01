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
    # Chapter 1 is textbook only, so it has no placement questions: the bank covers chapter 2's three concepts.
    assert len(books) == 1 and books[0]["graph"]["status"] == "ready" and books[0]["diagnostic_bank"]["n_nodes_covered"] == 3
    by_id = {c["id"]: c for c in books[0]["chapters"]}
    assert by_id[ch2]["stage0"] == {"status": "ready", "n_concepts": 3, "n_items": 12, "n_rejected": 0}
    assert by_id[ch1]["condition"] == "baseline"
    assert by_id[ch1]["placement"]["status"] == "excluded" and by_id[ch1]["placement"]["excluded_reason"] == "textbook_only"
    assert by_id[ch2]["placement"] == {"status": "ready", "excluded_reason": None, "n_nodes_covered": 3, "topup": False}
    bank = books[0]["diagnostic_bank"]
    assert bank["n_nodes_total"] == 3 and bank["taken"] is False and bank["topup_chapter_ids"] == [] and books[0]["n_concepts_studied"] == 0
    assert client.get("/api/usage").json()["calls"] == 0  # the scripted model records nothing
    assert client.get("/api/nope").status_code == 404
    png = client.get(f"/api/books/{book_id}/pages/1/image")
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    assert client.get(f"/api/books/{book_id}/pages/99/image").status_code == 404


def test_study_flow_enforces_attempt_before_answer(built):
    client, db, book_id, ch1, ch2 = built
    detail = client.get(f"/api/chapters/{ch2}").json()
    assert [c["ready"] for c in detail["concepts"]] == [True, True, True] and detail["sealed_tests"][0]["status"] == "locked"
    assert len(detail["concepts"]) == 3
    node, node2 = detail["concepts"][0]["node_id"], detail["concepts"][1]["node_id"]
    sid = db.insert("sessions", kind="daily", book_id=book_id, started_at="2026-01-01T00:00:00+00:00")
    # The study sessions, the explain step, the instruction and the bridge of the old flow are gone.
    assert client.post("/api/sessions", json={"kind": "study", "chapter_id": ch2}).status_code in (404, 405)

    sc = client.get(f"/api/concepts/{node}/scenario").json()
    item = sc["item_id"]
    assert "{{n}}" in sc["setup_md"] and sc["params"][0]["name"] == "n" and "function trial" in sc["sim"]["js"]
    assert sc["sim"]["kind"] == "trial" and sc["sim"]["outcome"] == "bernoulli" and sc["sim"]["sweep_param"] is None
    assert "exact" not in sc and "explanation_md" not in sc and "exact_py" not in json.dumps(sc)

    # Nothing is revealed before a prediction is committed.
    assert client.get(f"/api/items/{item}/instruction", params={"session_id": sid}).status_code == 404
    assert client.post(f"/api/items/{item}/exact", json={"session_id": sid, "params": {"n": 8}}).status_code == 403

    bad = client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "one sixth", "confidence": 3, "params": {}, "latency_ms": 10})
    assert bad.status_code == 422 and "0.3" in bad.json()["detail"]
    assert client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "1.5", "confidence": 3, "params": {}, "latency_ms": 10}).status_code == 422

    pr = client.post(f"/api/items/{item}/predict", json={"session_id": sid, "text": "1/6", "confidence": 3, "params": {"n": 6}, "latency_ms": 4000}).json()
    assert pr["verdict"] == "miss" and pr["confident_miss"] is True and pr["exact"] == pytest.approx(1 / 11) and pr["value"] == pytest.approx(1 / 6)

    # After the prediction: a note on the answer only because it is the tempting one, and the
    # book's own passage. No model-written explanation, and no live tutor.
    assert pr["misconception_md"].startswith("If you treat") and pr["citations"][0]["page"] == 2 and pr["citations"][0]["quote"]
    assert pr["learner"]["p_mastery"] is not None
    assert db.one("SELECT source, correct FROM learner_events WHERE attempt_id = ?", [pr["attempt_id"]])["source"] == "try"
    assert client.post(f"/api/attempts/{pr['attempt_id']}/explain", json={"text": "x", "seconds": 1}).status_code in (404, 405)
    assert client.post(f"/api/items/{item}/bridge", json={"attempt_id": pr["attempt_id"]}).status_code in (404, 405)
    # Slider exploration: the exact value for other parameters comes from the sandbox.
    assert client.post(f"/api/items/{item}/exact", json={"session_id": sid, "params": {"n": 8}}).json()["exact"] == pytest.approx(1 / 15)

    variants = client.get(f"/api/concepts/{node}/variants").json()
    assert len(variants) == 3 and all("solution_md" not in v and v["answer"]["kind"] == "probability" and v["seen"] is False for v in variants)
    by_title = {v["title"]: v for v in variants}
    right = client.post(f"/api/items/{by_title['Two Coins']['item_id']}/answer", json={"session_id": sid, "text": "75%", "confidence": 2, "latency_ms": 1}).json()
    assert right["correct"] is True and right["solution_md"] and right["exact"] == pytest.approx(0.75)
    wrong = client.post(f"/api/items/{by_title['Even Then High']['item_id']}/answer", json={"session_id": sid, "text": "0.5", "confidence": 3, "latency_ms": 1}).json()
    assert wrong["correct"] is False and wrong["exact"] == pytest.approx(2 / 3)

    # Practising a concept on demand: the problems not yet attempted come first.
    again = client.get(f"/api/concepts/{node}/variants").json()
    assert [v["seen"] for v in again] == [False, True, True] and again[0]["title"] not in ("Two Coins", "Even Then High")

    # A hit carries no misconception note; and a simulation can be tried outside any sitting.
    item2 = client.get(f"/api/concepts/{node2}/scenario").json()["item_id"]
    hit = client.post(f"/api/items/{item2}/predict", json={"text": "0.09", "confidence": 1, "params": {}, "latency_ms": 1}).json()
    assert hit["verdict"] == "hit" and hit["confident_miss"] is False and hit["misconception_md"] is None
    assert client.post(f"/api/items/{item2}/exact", json={"params": {"n": 8}}).status_code == 200

    # Reporting an error retires the item.
    client.post(f"/api/items/{item2}/report", json={"reason": "wrong answer"})
    assert client.get(f"/api/concepts/{node2}/scenario").status_code == 404


def test_sealed_items_never_leak_and_tests_grade_leniently(built):
    client, db, book_id, ch1, ch2 = built
    sealed = db.one("SELECT id FROM items WHERE sealed = 1 AND role = 'sealed_test' AND chapter_id = ?", [ch2])["id"]
    sid = db.insert("sessions", kind="daily", book_id=book_id, started_at="2026-01-01T00:00:00+00:00")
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
    # The quiz places chapter 2 only: chapter 1 is textbook only.
    assert prog["status"] == "running" and prog["n_answered"] == 0 and sum(prog["counts"].values()) == 3 and prog["chapter_ids"] is None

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
    assert fin["progress"]["status"] == "finished" and fin["progress"]["covered_chapter_ids"] == [ch2]
    nodes = client.get(f"/api/books/{book_id}/graph").json()["nodes"]
    assert all((n["p_mastery"] is not None) == (n["chapter_id"] == ch2) for n in nodes) and any(n["state"] == "cleared" for n in nodes)
    # What will not be taught: the concepts placed as known. Those placed just below get a
    # two-question check first (test_learner.py), so they are not counted.
    from crucible.learner import model as lm

    placed = [n["p_mastery"] for n in nodes if n["p_mastery"] is not None]
    assert fin["progress"]["n_not_taught"] == sum(1 for p in placed if p >= lm.PLACED_LEARNED) == fin["progress"]["counts"]["cleared"]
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


def _answer_all(client, db, run: int, right: bool = True) -> list[int]:
    """Answer every question the quiz asks (correctly, or "I don't know"); returns the concepts asked."""
    asked = []
    for _ in range(20):
        nxt = client.get(f"/api/diagnostic/{run}/next").json()
        if nxt["done"]:
            break
        item = nxt["item"]
        row = db.one("SELECT * FROM items WHERE id = ?", [item["item_id"]])
        asked.append(row["node_id"])
        if not right:
            body = {"item_id": item["item_id"], "dont_know": True, "confidence": 1, "latency_ms": 5}
        elif item["kind"] == "choice":
            correct_text = json.loads(row["payload"])["options_md"][row["correct_index"]]
            body = {"item_id": item["item_id"], "choice_index": item["options_md"].index(correct_text), "confidence": 3, "latency_ms": 5}
        else:
            body = {"item_id": item["item_id"], "text": repr(row["exact"]), "confidence": 3, "latency_ms": 5}
        assert client.post(f"/api/diagnostic/{run}/answer", json=body).status_code == 200
    return asked


async def test_a_chapter_prepared_after_the_quiz_gets_a_top_up(env, pdf_path):
    """Placement questions come with each chapter; a chapter prepared after the quiz was taken is
    offered a short quiz over its own concepts, which keeps the earlier placement of the others."""
    _, db, _script = env
    book_id, _ = add_book(pdf_path)
    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    ch2 = db.val("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])
    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch1], baseline=False))
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        book = client.get(f"/api/books/{book_id}").json()
        bank = book["diagnostic_bank"]
        assert bank["status"] == "ready" and bank["n_nodes_covered"] == 3 and bank["taken"] is False and bank["topup_chapter_ids"] == []
        assert book["graph"]["status"] == "none" and book["graph"]["n_nodes"] == 3  # prepared without the whole-book map
        assert client.post(f"/api/books/{book_id}/diagnostic", json={"chapter_ids": [ch2]}).status_code == 409  # chapter 2 has no questions yet

        run1 = client.post(f"/api/books/{book_id}/diagnostic", json={"max_items": 10}).json()["run_id"]
        _answer_all(client, db, run1, right=True)
        fin1 = client.post(f"/api/diagnostic/{run1}/finish").json()["progress"]
        assert fin1["covered_chapter_ids"] == [ch1] and fin1["chapter_ids"] is None
        placed1 = {r["id"]: r["p_mastery"] for r in db.all("SELECT id, p_mastery FROM nodes WHERE chapter_id = ?", [ch1])}
        assert all(p is not None for p in placed1.values())
        book = client.get(f"/api/books/{book_id}").json()
        assert book["diagnostic_bank"]["taken"] is True and book["diagnostic_bank"]["topup_chapter_ids"] == []
        assert next(c for c in book["chapters"] if c["id"] == ch1)["placement"]["status"] == "taken"

        # Chapter 2 is prepared later: it comes with placement questions and is offered a top-up.
        job = create_job(db, "chapter", book_id, chapter_ids=[ch2], baseline=False)
        assert client.get(f"/api/books/{book_id}").json()["diagnostic_bank"]["topup_chapter_ids"] == []  # not while it is being prepared
        await run_job(job)
        db.update("jobs", job, status="done")  # what the job runner records
        book = client.get(f"/api/books/{book_id}").json()
        assert book["diagnostic_bank"]["topup_chapter_ids"] == [ch2]
        by_id = {c["id"]: c for c in book["chapters"]}
        assert by_id[ch2]["placement"]["status"] == "ready" and by_id[ch2]["placement"]["topup"] is True and by_id[ch1]["placement"]["topup"] is False
        assert client.get(f"/api/chapters/{ch2}").json()["placement"]["topup"] is True

        # Starting a quiz while another runs sets the first aside: it places nothing and cannot go on.
        stale = client.post(f"/api/books/{book_id}/diagnostic", json={"chapter_ids": [ch2]}).json()
        first_item = client.get(f"/api/diagnostic/{stale['run_id']}/next").json()["item"]
        topup = client.post(f"/api/books/{book_id}/diagnostic", json={"chapter_ids": [ch2], "max_items": 10}).json()
        assert topup["chapter_ids"] == [ch2] and sum(topup["counts"].values()) == 3  # it counts chapter 2's concepts only
        old = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [stale["run_id"]])
        assert old["status"] == "abandoned" and db.one("SELECT ended_at FROM sessions WHERE id = ?", [old["session_id"]])["ended_at"]
        assert client.get(f"/api/diagnostic/{stale['run_id']}/next").status_code == 409
        r = client.post(f"/api/diagnostic/{stale['run_id']}/answer", json={"item_id": first_item["item_id"], "dont_know": True, "confidence": 1})
        assert r.status_code == 409 and "set aside" in r.json()["detail"]
        assert client.post(f"/api/diagnostic/{stale['run_id']}/finish").status_code == 409
        assert client.get(f"/api/books/{book_id}/diagnostic/latest").json()["run_id"] == topup["run_id"]

        # The top-up asks only about chapter 2 and writes estimates only there.
        ch2_nodes = {r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ?", [ch2])}
        asked = _answer_all(client, db, topup["run_id"], right=False)
        assert asked and set(asked) <= ch2_nodes
        fin2 = client.post(f"/api/diagnostic/{topup['run_id']}/finish").json()["progress"]
        assert fin2["covered_chapter_ids"] == [ch2] and fin2["chapter_ids"] == [ch2] and sum(fin2["counts"].values()) == 3
        assert {r["id"]: r["p_mastery"] for r in db.all("SELECT id, p_mastery FROM nodes WHERE chapter_id = ?", [ch1])} == placed1
        assert all(db.val("SELECT p_mastery FROM nodes WHERE id = ?", [n]) is not None for n in ch2_nodes)
        assert client.get(f"/api/books/{book_id}").json()["diagnostic_bank"]["topup_chapter_ids"] == []
        assert db.val("SELECT COUNT(*) FROM learner_events WHERE source = 'diagnostic' AND node_id IN (SELECT id FROM nodes WHERE chapter_id = ?)", [ch1]) == 3


async def test_a_queued_chapter_says_so_and_is_not_queued_twice(env, pdf_path):
    _, db, _ = env
    book_id, _ = add_book(pdf_path)
    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    job = create_job(db, "chapter", book_id, chapter_ids=[ch1], baseline=False)
    db.update("jobs", job, status="paused")  # waiting (a usage limit, say): not started again here
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        book = client.get(f"/api/books/{book_id}").json()
        assert next(c for c in book["chapters"] if c["id"] == ch1)["stage0"]["status"] == "queued"
        assert book["diagnostic_bank"]["status"] == "building"  # its placement questions are on their way
        assert client.post(f"/api/books/{book_id}/build", json={"kind": "chapter", "chapter_ids": [ch1]}).json() == {"job_id": job}
        assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'chapter'") == 1
        db.update("chapters", ch1, stage0_status="building")
        assert client.get(f"/api/chapters/{ch1}").json()["stage0"]["status"] == "building"
