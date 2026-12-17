"""Map again (pipeline/remap.py, POST /api/books/{id}/remap): chapters nothing has started are
cleared and mapped afresh; started ones keep everything; concepts merged in from other chapters
are given back first; the book is linked again."""

from __future__ import annotations

import time

from margin.jobs import create_job
from margin.pipeline import graphops
from margin.pipeline.build import run_job
from margin.pipeline.remap import RemapError, remap, started_chapter_ids
from margin.util import jload, now_iso


def _wait(client, job_id: int) -> dict:
    for _ in range(600):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] not in ("queued", "running"):
            return job
        time.sleep(0.1)
    raise AssertionError("the job did not finish")


def _snapshot(db, chapter_id: int) -> dict:
    return {
        "nodes": [r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY id", [chapter_id])],
        "items": db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ?", [chapter_id], 0),
        "units": [(r["status"], r["blocks"]) for r in db.all("SELECT status, blocks FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])],
    }


def test_map_again_redoes_unstarted_chapters_only(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    # Chapter 1 has been started (one of its concepts read); chapter 2 has all its material but nothing read.
    db.run("UPDATE nodes SET studied_at = ? WHERE id = (SELECT MIN(id) FROM nodes WHERE chapter_id = ?)", [now_iso(), ch1])
    before1, before2 = _snapshot(db, ch1), _snapshot(db, ch2)
    had_placement = db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = 'diagnostic'", [ch2], 0)
    assert before2["items"] and any(s == "ready" for s, _ in before2["units"]) and had_placement
    assert db.val("SELECT COUNT(*) FROM reader_stops s JOIN reader_units u ON u.id = s.unit_id WHERE u.chapter_id = ?", [ch2], 0)

    dry = client.post(f"/api/books/{book_id}/remap", json={"dry_run": True}).json()
    assert [c["id"] for c in dry["chapters"]] == [ch2] and [c["id"] for c in dry["kept"]] == [ch1]
    assert dry["concepts"] == len(db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch2])) and dry["job_id"] is None
    assert _snapshot(db, ch2) == before2, "a dry run changes nothing"

    extracts = script.calls.count(("cartographer", "extract"))
    rep = client.post(f"/api/books/{book_id}/remap", json={}).json()
    assert [c["id"] for c in rep["chapters"]] == [ch2] and rep["job_id"]
    assert _wait(client, rep["job_id"])["status"] == "done"

    assert _snapshot(db, ch1) == before1, "a started chapter keeps everything"
    after = _snapshot(db, ch2)
    assert after["nodes"] and not set(after["nodes"]) & set(before2["nodes"]), "new concepts"
    assert script.calls.count(("cartographer", "extract")) == extracts + 1, "asked afresh, not from the cache"
    assert all(s == "text" for s, _ in after["units"]), "its sections wait to be laid out again"
    assert not any(b.get("role") == "cut" for _, blocks in after["units"] for b in jload(blocks, []))
    assert not db.val("SELECT COUNT(*) FROM reader_stops s JOIN reader_units u ON u.id = s.unit_id WHERE u.chapter_id = ?", [ch2], 0)
    assert db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = 'diagnostic' AND status = 'verified'", [ch2], 0), "placement items written again"
    assert not db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role IN ('variant', 'reader', 'sealed_test')", [ch2], 0)
    assert db.kv_get(f"sealed_built:{ch2}") is None and db.kv_get(f"remap:{ch2}") == 1
    assert ch2 in db.kv_get(f"reconciled:{book_id}"), "linked again"
    assert db.val("SELECT graph_status FROM chapters WHERE id = ?", [ch2]) == "ready"

    # Nothing left to redo once both are started.
    db.run("UPDATE reader_units SET read_at = ? WHERE chapter_id = ?", [now_iso(), ch2])
    again = client.post(f"/api/books/{book_id}/remap", json={}).json()
    assert again["chapters"] == [] and {c["id"] for c in again["kept"]} == {ch1, ch2} and again["job_id"] is None


def test_what_counts_as_started(graph_book):
    _client, db, book_id, ch1, ch2, _ = graph_book
    assert started_chapter_ids(db, book_id) == set()
    item = db.one("SELECT id, chapter_id FROM items WHERE chapter_id = ? AND role = 'variant' LIMIT 1", [ch2])
    sid = db.insert("sessions", kind="ambient", book_id=book_id, started_at=now_iso())
    db.insert("attempts", session_id=sid, item_id=item["id"], phase="answer", ts=now_iso())
    assert started_chapter_ids(db, book_id) == {ch2}
    # A section only opened, or an unseen test not taken, holds no progress.
    db.run("UPDATE reader_units SET opened_at = ? WHERE chapter_id = ?", [now_iso(), ch1])
    test = db.insert("sealed_tests", kind="span", book_id=book_id, chapter_ids=f"[{ch1}]", label="t", item_ids="[]")
    assert started_chapter_ids(db, book_id) == {ch2}
    db.update("sealed_tests", test, taken_at=now_iso())
    assert started_chapter_ids(db, book_id) == {ch1, ch2}


async def test_concepts_merged_in_are_given_back(graph_book):
    _client, db, book_id, ch1, ch2, script = graph_book
    # Linking found a chapter 2 concept the same as one of chapter 1's: it was folded into it, its items moving across.
    f = db.one("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY id LIMIT 1", [ch2])
    target = db.val("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY id LIMIT 1", [ch1])
    own_items = {r["id"] for r in db.all("SELECT id FROM items WHERE node_id = ?", [f["id"]])}
    own_cites = db.val("SELECT COUNT(*) FROM node_citations WHERE node_id = ?", [f["id"]], 0)
    assert own_items and own_cites
    graphops.merge_nodes(db, f["id"], target)
    assert db.val("SELECT status FROM nodes WHERE id = ?", [f["id"]]) == "merged"

    rep = remap(db, book_id, [ch1])
    assert [c["id"] for c in rep["chapters"]] == [ch1] and rep["relinked"] == 1
    assert tuple(db.one("SELECT status, merged_into FROM nodes WHERE id = ?", [f["id"]])) == ("active", None)
    assert {r["id"] for r in db.all("SELECT id FROM items WHERE node_id = ?", [f["id"]])} == own_items
    assert db.val("SELECT COUNT(*) FROM node_citations WHERE node_id = ?", [f["id"]], 0) == own_cites
    assert not db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [ch1], 0)
    assert db.kv_get(f"reconciled:{book_id}") == [], "chapter 2 is linked again too"

    await run_job(create_job(db, "graph", book_id, chapter_ids=[ch1]))
    assert db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch1], 0)
    assert set(db.kv_get(f"reconciled:{book_id}")) == {ch1, ch2}


def test_map_again_is_refused_while_the_book_is_busy(graph_book):
    client, db, book_id, ch1, _ch2, _ = graph_book
    other = db.insert("books", title="Other", format="pdf", source_path="/x", sha256="other", n_pages=1, created_at=now_iso())
    assert client.post(f"/api/books/{book_id}/remap", json={"chapter_ids": [999999], "dry_run": True}).status_code == 400
    assert client.post("/api/books/999999/remap", json={"dry_run": True}).status_code == 404
    job = create_job(db, "prepare", book_id)
    r = client.post(f"/api/books/{book_id}/remap", json={"dry_run": True})
    assert r.status_code == 409 and "prepared" in r.json()["detail"]
    db.update("jobs", job, status="done")
    run = db.insert("diagnostic_runs", book_id=book_id, time_budget_seconds=60, max_items=5, seed=1, started_at=now_iso())
    assert client.post(f"/api/books/{book_id}/remap", json={"dry_run": True}).status_code == 409
    db.update("diagnostic_runs", run, status="abandoned")
    db.update("books", other, mode="read")
    try:
        remap(db, other)
    except RemapError as e:
        assert e.status == 422
    else:
        raise AssertionError("a Read-only book has no map to redo")
    assert client.post(f"/api/books/{book_id}/remap", json={"chapter_ids": [ch1], "dry_run": True}).status_code == 200


def test_map_all_resets_started_chapters_and_marks_read_again(graph_book, monkeypatch):
    client, db, book_id, _ch1, ch2, _ = graph_book
    from margin.api import learn
    from margin.learner.marking import mark_read

    prepared: list[int] = []
    monkeypatch.setattr(learn, "start_prepare", lambda _runner, _d, bid, **_kw: prepared.append(bid))

    # Chapter 2 read through (marked read) and one of its problems answered.
    mark_read(db, book_id, [ch2])
    item = db.one("SELECT id FROM items WHERE chapter_id = ? AND role = 'variant' LIMIT 1", [ch2])
    sid = db.insert("sessions", kind="ambient", book_id=book_id, started_at=now_iso())
    db.insert("attempts", session_id=sid, item_id=item["id"], phase="answer", ts=now_iso())
    old = {r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ?", [ch2])}
    n_units = db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ?", [ch2], 0)
    assert n_units and ch2 in started_chapter_ids(db, book_id)
    assert [c["id"] for c in client.post(f"/api/books/{book_id}/remap", json={"dry_run": True}).json()["kept"]] == [ch2]

    dry = client.post(f"/api/books/{book_id}/remap", json={"dry_run": True, "force": True}).json()
    assert [c["id"] for c in dry["forced"]] == [ch2] and dry["kept"] == [] and dry["progress"]["answers"] == 1
    assert db.val("SELECT COUNT(*) FROM attempts", [], 0) == 1, "a dry run changes nothing"

    rep = client.post(f"/api/books/{book_id}/remap", json={"force": True}).json()
    assert ch2 in [c["id"] for c in rep["chapters"]]
    assert _wait(client, rep["job_id"])["status"] == "done"
    new = db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch2])
    assert new and not {n["id"] for n in new} & old
    assert db.val("SELECT COUNT(*) FROM attempts", [], 0) == 0 and db.val("SELECT COUNT(*) FROM sessions WHERE id = ?", [sid], 0) == 0
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND read_at IS NOT NULL", [ch2], 0) == n_units, "read again"
    assert all(n["studied_at"] and n["marked_read_at"] for n in new), "the new concepts wait for a placement quiz, as after Mark read"
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is not None
    assert prepared == [book_id], "the prepare job follows, to write their practice"
