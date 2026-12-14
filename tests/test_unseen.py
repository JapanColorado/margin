"""Unseen tests across chapters read (learner/unseen.py): the cadence, the delay, one at a time,
older per-chapter tests hidden, Today's line, the prepare job writing it."""

from __future__ import annotations

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from margin import util
from margin.learner import unseen
from margin.learner.marking import complete_chapters
from margin.util import jdump, jload


@pytest.fixture
def hand_book(env):
    """A Study book made by hand: seven chapters of one concept and one section each, every
    chapter's unseen-test material written (two held-out exercises, two far-transfer problems,
    one placement check item). Yields (client, settings, db, book_id, {number: chapter id})."""
    s, db, _ = env
    s.prepare_auto = False
    now = util.now_iso()
    book_id = db.insert("books", title="Hand made", format="pdf", source_path="/nowhere", sha256="hand", n_pages=14, created_at=now)
    ch: dict[int, int] = {}
    for n in range(1, 8):
        cid = ch[n] = db.insert("chapters", book_id=book_id, number=n, ord=n, title=f"Chapter {n} title", page_start=2 * n - 1, page_end=2 * n)
        db.insert("chunks", book_id=book_id, chapter_id=cid, ord=0, page_start=2 * n - 1, page_end=2 * n, text=f"Text of chapter {n}.")
        db.insert("reader_units", book_id=book_id, chapter_id=cid, ord=1, title=f"{n}.1", blocks="[]", created_at=now, status="ready")
        nid = db.insert("nodes", book_id=book_id, chapter_id=cid, key=f"c{n}", name=f"Concept {n}", description="-", status="active")
        for k, (role, source) in enumerate([("sealed_test", "textbook_exercise")] * 2 + [("sealed_test", "far_transfer")] * 2 + [("sealed_check", "generated")]):
            payload = {"title": f"Q{n}.{k}", "question_md": f"What is {n} + {k}?", "answer": {"kind": "number"}}
            db.insert("items", book_id=book_id, chapter_id=cid, node_id=nid, role=role, kind="numeric", source=source, sealed=1, status="verified", payload=jdump(payload), exact=n + k, created_at=now)
        db.kv_set(unseen.built_key(cid), True)
    from margin.api.app import create_app

    with TestClient(create_app()) as client:
        yield client, s, db, book_id, ch
    util.shift_clock(None)


def complete(db, *chapter_ids, days_ago: float = 0) -> None:
    with db.tx() as con:
        complete_chapters(con, list(chapter_ids), when=util.now() - timedelta(days=days_ago))


def today_line(client, book_id):
    return next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)["unseen_test"]


def test_one_test_per_five_chapters_read_opening_after_the_delay(hand_book):
    client, s, db, book_id, ch = hand_book
    assert s.tests_chapters_per_test == 5 and s.tests_delay_days == 7

    # Four chapters read: no test yet.
    complete(db, ch[1], ch[2], ch[3], ch[4])
    assert unseen.write_due(db, book_id) is None and client.get("/api/sealed-tests").json() == []
    assert today_line(client, book_id) is None

    # The fifth: one test across all five, opening a week after the last of them.
    complete(db, ch[5])
    tid = unseen.write_due(db, book_id)
    assert tid is not None
    [t] = client.get("/api/sealed-tests").json()
    assert t["id"] == tid and t["kind"] == "span" and t["label"] == "chapters 1–5" and t["chapter_ids"] == [ch[n] for n in range(1, 6)]
    assert t["status"] == "locked" and t["chapter_id"] is None
    assert util.parse_iso(t["available_at"]) - util.now() > timedelta(days=6.9)
    # Three questions a chapter, every chapter drawn on, the exercises and far-transfer problems first.
    row = db.one("SELECT * FROM sealed_tests WHERE id = ?", [tid])
    items = db.all(f"SELECT chapter_id, role FROM items WHERE id IN ({','.join('?' * 15)})", jload(row["item_ids"]))
    assert len(items) == 15 and {i["chapter_id"] for i in items} == {ch[n] for n in range(1, 6)} and all(i["role"] == "sealed_test" for i in items)
    assert client.post(f"/api/sealed-tests/{tid}/start", json={}).status_code == 403
    assert today_line(client, book_id) is None, "not ready yet: Today says nothing"

    # Two more chapters read while it waits untaken: no second test.
    complete(db, ch[6], ch[7])
    assert unseen.write_due(db, book_id) is None and len(client.get("/api/sealed-tests").json()) == 1

    # A week on, it is ready: Today's line names it.
    util.shift_clock(timedelta(days=7, hours=1))
    assert client.get("/api/sealed-tests").json()[0]["status"] == "available"
    assert today_line(client, book_id) == {"id": tid, "label": "chapters 1–5"}

    # Taken: its score is a result, and the chapters read since wait for five of their own.
    started = client.post(f"/api/sealed-tests/{tid}/start", json={}).json()
    answers = [{"item_id": it["item_id"], "text": "0", "confidence": 2, "latency_ms": 5} for it in started["items"]]
    res = client.post(f"/api/sealed-tests/{tid}/submit", json={"session_id": started["session_id"], "seconds": 60, "answers": answers}).json()
    assert res["n_items"] == 15
    assert today_line(client, book_id) is None
    assert [t["status"] for t in client.get("/api/sealed-tests").json()] == ["taken"]
    assert [c["id"] for c in unseen.pending(db, book_id)] == [ch[6], ch[7]]
    # Measurement only: no concept's state moved, nothing scheduled.
    assert db.val("SELECT COUNT(*) FROM learner_events WHERE source != 'sealed'", [], 0) == 0


def test_a_test_waits_for_the_chapters_material_and_catches_up_in_one(hand_book):
    client, s, db, book_id, ch = hand_book
    # A chapter whose material is not written yet does not count.
    db.run("DELETE FROM kv WHERE key = ?", [unseen.built_key(ch[3])])
    complete(db, *(ch[n] for n in range(1, 6)), days_ago=30)
    assert unseen.write_due(db, book_id) is None
    complete(db, ch[6], ch[7], days_ago=20)
    tid = unseen.write_due(db, book_id)
    t = db.one("SELECT * FROM sealed_tests WHERE id = ?", [tid])
    # Six chapters at once (a catch-up), at most fifteen questions; long past its delay.
    assert t["label"] == "chapters 1, 2 and 4–7" and len(jload(t["item_ids"])) == 15
    assert unseen.chapters_of(t) == [ch[n] for n in (1, 2, 4, 5, 6, 7)]
    assert today_line(client, book_id)["id"] == tid
    # Its material written later, chapter 3 waits for the next test.
    db.kv_set(unseen.built_key(ch[3]), True)
    assert [c["id"] for c in unseen.pending(db, book_id)] == [ch[3]]


def test_the_setting_and_a_read_only_book(hand_book):
    client, s, db, book_id, ch = hand_book
    s.tests_chapters_per_test = 2
    s.tests_delay_days = 0
    complete(db, ch[1], ch[2])
    assert today_line(client, book_id)["label"] == "chapters 1 and 2"
    db.run("UPDATE books SET mode = 'read' WHERE id = ?", [book_id])
    db.run("DELETE FROM sealed_tests")
    assert unseen.write_due(db, book_id) is None


def test_older_tests_are_hidden_until_taken(hand_book):
    client, s, db, book_id, ch = hand_book
    item = lambda n: db.val("SELECT id FROM items WHERE chapter_id = ? AND role = 'sealed_test' ORDER BY id LIMIT 1", [ch[n]])  # noqa: E731
    old = db.insert("sealed_tests", kind="chapter", book_id=book_id, chapter_id=ch[1], label="+7d", delay_days=7, item_ids=jdump([item(1)]), available_at=util.now_iso())
    check = db.insert("sealed_tests", kind="diagnostic_check", book_id=book_id, label="diagnostic check", delay_days=0, item_ids=jdump([item(2)]), available_at=util.now_iso())
    exam = db.insert("sealed_tests", kind="cumulative", book_id=book_id, label="exam", delay_days=0, item_ids=jdump([item(3)]), taken_at=util.now_iso(), score=1.0)
    taken = db.insert("sealed_tests", kind="chapter", book_id=book_id, chapter_id=ch[2], label="+7d", delay_days=7, item_ids=jdump([item(2)]), available_at=util.now_iso(), taken_at=util.now_iso(), score=0.5, n_correct=1)
    listed = client.get("/api/sealed-tests").json()
    assert [t["id"] for t in listed] == [taken] and listed[0]["chapter_ids"] == [ch[2]]
    for tid in (old, check, exam):
        assert client.post(f"/api/sealed-tests/{tid}/start", json={"force": True}).status_code == 404
    # The chapter's page shows only what is listed.
    assert [t["id"] for t in client.get(f"/api/chapters/{ch[2]}").json()["sealed_tests"]] == [taken]
    assert client.get(f"/api/chapters/{ch[1]}").json()["sealed_tests"] == []
    # A chapter whose own test was taken is covered; the hidden test's questions, never started, can be drawn on.
    complete(db, *(ch[n] for n in range(1, 7)))
    tid = unseen.write_due(db, book_id)
    t = db.one("SELECT * FROM sealed_tests WHERE id = ?", [tid])
    assert unseen.chapters_of(t) == [ch[n] for n in (1, 3, 4, 5, 6)] and item(1) in jload(t["item_ids"])
    assert item(2) not in jload(t["item_ids"])


async def test_the_prepare_job_writes_the_test(hand_book):
    from margin.jobs import create_job
    from margin.pipeline.build import run_job

    client, s, db, book_id, ch = hand_book
    complete(db, *(ch[n] for n in range(1, 6)))
    await run_job(create_job(db, "prepare", book_id))
    [t] = db.all("SELECT * FROM sealed_tests WHERE book_id = ?", [book_id])
    assert t["kind"] == "span" and t["label"] == "chapters 1–5"
