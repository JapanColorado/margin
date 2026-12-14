"""Marking chapters and sections read without reading them here, and undoing it
(learner/marking.py, POST /api/books/{id}/mark-read and /mark-unread, the `mark_read` job).

The fixture book has two one-page chapters. `graph_book` (conftest) is a Study book mapped whole,
whose chapter 2 was prepared by a chapter job (sections laid out, practice, unseen test) and whose
chapter 1 has its concepts but no sections yet; `added` is the book added and nothing else. The
model is scripted, and which roles are called is asserted through `script.calls`."""

from __future__ import annotations

import asyncio
from datetime import timedelta

import pytest

from margin import util
from margin.jobs import create_job
from margin.learner import ahead
from margin.pipeline.build import run_job
from margin.util import parse_iso


@pytest.fixture(autouse=True)
def small_units(monkeypatch):
    """Each section of the fixture's one-page chapters a unit of its own (as in test_ahead.py)."""
    from margin.pipeline import reader

    monkeypatch.setattr(reader, "MIN_WORDS", 5)


@pytest.fixture
async def added(env, pdf_path):
    """The fixture book added and nothing else: no concepts, no sections, no page text. Yields
    (client, db, book_id, ch1, ch2, script)."""
    from fastapi.testclient import TestClient

    from margin.api.app import create_app
    from margin.ingest.structure import add_book

    s, db, script = env
    s.prepare_auto = False
    book_id, _ = add_book(pdf_path)
    ch1, ch2 = (db.val("SELECT id FROM chapters WHERE book_id = ? AND number = ?", [book_id, n]) for n in (1, 2))
    with TestClient(create_app()) as client:
        yield client, db, book_id, ch1, ch2, script
    util.shift_clock(None)


def units(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])


def concepts(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [chapter_id])


def mark(client, book_id: int, **body) -> dict:
    r = client.post(f"/api/books/{book_id}/mark-read", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def unmark(client, book_id: int, **body) -> dict:
    r = client.post(f"/api/books/{book_id}/mark-unread", json=body)
    assert r.status_code == 200, r.text
    return r.json()


async def done(client, job_id: int) -> dict:
    for _ in range(1800):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "error", "paused", "cancelled"):
            return job
        await asyncio.sleep(0.1)
    raise AssertionError(f"job {job_id} ({job['kind']}) did not finish: {job['status']} at {job['progress']}\n" + "\n".join(job["log_tail"]))


async def settle(client, db, book_id: int) -> None:
    """Wait for every job of the book (the mark job, then the prepare job it starts)."""
    for _ in range(20):
        live = db.all("SELECT id FROM jobs WHERE book_id = ? AND status IN ('queued', 'running')", [book_id])
        if not live:
            return
        for j in live:
            await done(client, j["id"])
    raise AssertionError("jobs kept coming")


def book_view(client, book_id: int) -> dict:
    return client.get(f"/api/books/{book_id}").json()


def summary_title(client, book_id: int, chapter_id: int) -> str:
    return next(c["title"] for c in book_view(client, book_id)["chapters"] if c["id"] == chapter_id)


def today_read(client, book_id: int) -> dict | None:
    return next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)["read"]


# ---------------------------------------------------------------------- a Study book


async def test_a_chapter_with_sections_marked_read_and_unread(graph_book):
    """A prepared chapter marked read: its sections read, every concept studied, its reading
    complete (the unseen test's clock starts), all at once and with no model call. Again: nothing
    more. Unread: the marks, the concepts and the completion go; its questions stay."""
    client, db, book_id, ch1, ch2, script = graph_book
    n_units, n_concepts = len(units(db, ch2)), len(concepts(db, ch2))
    assert n_units >= 2 and n_concepts >= 2
    items = db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ?", [ch2])
    calls = len(script.calls)

    dry = mark(client, book_id, chapter_ids=[ch2], dry_run=True)
    assert dry["sections"] == n_units and dry["already_read"] == 0 and dry["concepts"] == n_concepts
    assert dry["to_prepare"] == [] and dry["left_out"] == [] and dry["job_id"] is None
    assert [c["id"] for c in dry["completed"]] == [ch2] and dry["completed"][0]["test_days"] == [7]
    assert dry["practice"] == {"concepts": 0, "chapters": 0, "minutes": 0}, "the chapter job wrote its practice"
    assert all(u["read_at"] is None for u in units(db, ch2)), "a dry run changes nothing"

    rep = mark(client, book_id, chapter_ids=[ch2])
    assert {k: rep[k] for k in ("sections", "concepts")} == {"sections": n_units, "concepts": n_concepts}
    assert all(u["read_at"] for u in units(db, ch2)) and all(n["studied_at"] for n in concepts(db, ch2))
    assert all(u["status"] == "ready" for u in units(db, ch2)), "the sections keep their layout"
    completed = db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2])
    test = db.one("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [ch2])
    assert completed and parse_iso(test["available_at"]) - parse_iso(completed) == timedelta(days=7)
    assert script.calls[calls:] == [], "marking makes no model call"
    # Its concepts wait for the placement quiz, out of Practice (not counted, not served).
    assert client.get("/api/practice/next", params={"chapter": ch2}).json() == {"next": None, "counts": {**practice_counts(client, ch2)}, "book_id": book_id}
    assert practice_counts(client, ch2)["practice"] == 0 and practice_counts(client, ch2)["new_later"] == 0
    summary = next(c for c in book_view(client, book_id)["chapters"] if c["id"] == ch2)
    assert summary["reading"] == {"n_units": n_units, "n_read": n_units, "read": True, "after": [{"id": ch1, "number": 1, "title": summary_title(client, book_id, ch1)}]}
    assert summary["study"]["completed_at"], "read, though chapter 1, which it comes after, is not"

    again = mark(client, book_id, chapter_ids=[ch2])
    assert (again["sections"], again["already_read"], again["concepts"], again["completed"]) == (0, n_units, 0, [])
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) == completed

    dry = unmark(client, book_id, chapter_ids=[ch2], dry_run=True)
    assert (dry["sections"], dry["concepts_out"], dry["concepts_kept"]) == (n_units, n_concepts, 0)
    assert [c["id"] for c in dry["reopened"]] == [ch2] and dry["tests_kept"] == []
    assert all(u["read_at"] for u in units(db, ch2)), "a dry run changes nothing"
    rep = unmark(client, book_id, chapter_ids=[ch2])
    assert (rep["sections"], rep["concepts_out"]) == (n_units, n_concepts)
    assert not any(u["read_at"] for u in units(db, ch2)) and not any(n["studied_at"] for n in concepts(db, ch2))
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is None
    assert db.val("SELECT available_at FROM sealed_tests WHERE id = ?", [test["id"]]) is None, "the unseen test locks again"
    assert db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ?", [ch2]) == items, "its questions stay"
    assert client.get("/api/practice/next", params={"chapter": ch2}).json()["next"] is None
    assert unmark(client, book_id, chapter_ids=[ch2])["sections"] == 0, "and again: nothing more"


async def test_unread_keeps_concepts_with_practice_history_and_a_taken_unseen_test(graph_book):
    """A concept answered in Practice stays studied, with its history; one placed by the placement
    quiz alone goes back to where the quiz left it; a chapter whose unseen test was taken stays
    complete, and the test keeps its result."""
    from tests.test_stage2 import answer_item

    client, db, book_id, ch1, ch2, script = graph_book
    mark(client, book_id, chapter_ids=[ch2])
    # Chosen itself, a concept waiting for the placement quiz is offered as extra practice.
    nxt = client.get("/api/practice/next", params={"node": concepts(db, ch2)[0]["id"]}).json()["next"]
    answer_item(client, None, nxt["item"], db, context=nxt["context"])
    practised = nxt["item"]["node_id"]
    # Another concept has only a placement result, written as the quiz does.
    from margin.learner import model as lm

    placed = next(n["id"] for n in concepts(db, ch2) if n["id"] != practised)
    lm.apply_diagnostic(db, book_id, {placed: 0.6})
    db.run("UPDATE nodes SET p_mastery = 0.6, mastery_source = 'diagnostic' WHERE id = ?", [placed])
    state_before = tuple(db.one("SELECT p_mastery, stability FROM learner_state WHERE node_id = ?", [placed]))
    events = db.val("SELECT COUNT(*) FROM learner_events WHERE node_id = ?", [practised])

    rep = unmark(client, book_id, chapter_ids=[ch2])
    n_concepts = len(concepts(db, ch2))
    assert (rep["concepts_out"], rep["concepts_kept"]) == (n_concepts - 1, 1)
    assert db.val("SELECT studied_at FROM nodes WHERE id = ?", [practised]) is not None
    assert db.val("SELECT COUNT(*) FROM learner_events WHERE node_id = ?", [practised]) == events, "its history is kept"
    assert db.val("SELECT studied_at FROM nodes WHERE id = ?", [placed]) is None
    assert tuple(db.one("SELECT p_mastery, stability FROM learner_state WHERE node_id = ?", [placed])) == state_before, "the quiz's placement stands"

    # Marked read again; its unseen test is taken after the delay; then unread.
    mark(client, book_id, chapter_ids=[ch2])
    util.shift_clock(timedelta(days=8))
    t = next(t for t in client.get("/api/sealed-tests").json() if t["chapter_id"] == ch2)
    assert t["status"] == "available"
    s = client.post(f"/api/sealed-tests/{t['id']}/start", json={}).json()
    client.post(f"/api/sealed-tests/{t['id']}/submit", json={"session_id": s["session_id"], "seconds": 60, "answers": []})
    dry = unmark(client, book_id, chapter_ids=[ch2], dry_run=True)
    assert dry["reopened"] == [] and [c["id"] for c in dry["tests_kept"]] == [ch2]
    unmark(client, book_id, chapter_ids=[ch2])
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is not None
    assert db.val("SELECT taken_at FROM sealed_tests WHERE id = ?", [t["id"]]) is not None


def practice_counts(client, chapter_id: int) -> dict:
    return client.get("/api/practice/next", params={"chapter": chapter_id}).json()["counts"]


async def test_a_chapter_marked_read_is_offered_a_placement_check(graph_book):
    """Chapter 2 has its placement questions (its chapter job wrote them). Marked read, its
    concepts wait as just read, and a short placement check over them is offered on the book's
    page, the chapter's and Today, until a quiz covering it finishes. The check asks at most 8
    questions a chapter, and its verdict decides: concepts it finds known go to reviews when their
    memory says, the rest enter Practice (through the daily allowance, here wide open)."""
    from margin.config import get_settings
    from margin.learner import model as lm
    from tests.test_api import _answer_all

    client, db, book_id, ch1, ch2, script = graph_book
    get_settings().new_concepts_per_day = 100
    ids = [n["id"] for n in concepts(db, ch2)]
    assert mark(client, book_id, chapter_ids=[ch2], dry_run=True)["placement_check"] is True
    mark(client, book_id, chapter_ids=[ch2])
    assert all(n["marked_read_at"] for n in concepts(db, ch2))
    assert practice_counts(client, ch2)["practice"] == 0, "until the quiz, they wait outside Practice"
    bank = book_view(client, book_id)["diagnostic_bank"]
    assert bank["check_chapter_ids"] == [ch2] and bank["topup_chapter_ids"] == []
    assert client.get(f"/api/chapters/{ch2}").json()["placement"]["check"] is True
    assert next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)["placement_check"] == [ch2]

    run = client.post(f"/api/books/{book_id}/diagnostic", json={"chapter_ids": [ch2]}).json()
    assert run["max_items"] == 8 and sum(run["counts"].values()) == len(ids)
    asked = _answer_all(client, db, run["run_id"], right=True)
    assert asked and set(asked) <= set(ids)
    client.post(f"/api/diagnostic/{run['run_id']}/finish")
    assert book_view(client, book_id)["diagnostic_bank"]["check_chapter_ids"] == []
    assert next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)["placement_check"] == []
    known = [n for n in ids if lm.get_state(db, n).learned]
    assert known, "right answers place concepts as known"
    for n in known:
        assert lm.get_state(db, n).due_at is not None, "a concept found known has a review coming"
    counts = practice_counts(client, ch2)
    assert counts["practice"] + counts["prove"] == len(ids) - len(known) and counts["due"] == 0
    util.shift_clock(timedelta(days=40))
    assert practice_counts(client, ch2)["due"] >= len(known), "and is reviewed when it comes due"


async def test_a_placement_decides_for_a_concept_marked_read_until_it_is_answered(graph_book):
    """A concept marked read that the quiz placed as borderline gets the two-question check, not
    just-read practice; one read here keeps its practice whatever the quiz said. Once the check
    is answered, its answers decide."""
    from margin.learner import model as lm
    from tests.test_stage2 import answer_item

    from margin.config import get_settings

    client, db, book_id, ch1, ch2, script = graph_book
    get_settings().new_concepts_per_day = 100
    mark(client, book_id, chapter_ids=[ch2])
    marked, read_here, *_ = [n["id"] for n in concepts(db, ch2)]
    db.run("UPDATE nodes SET marked_read_at = NULL WHERE id = ?", [read_here])  # as if read in the Reader
    lm.apply_diagnostic(db, book_id, {marked: 0.6, read_here: 0.6})
    db.run(f"UPDATE nodes SET p_mastery = 0.6, mastery_source = 'diagnostic' WHERE id IN ({marked}, {read_here})")
    counts = practice_counts(client, ch2)
    assert (counts["practice"], counts["prove"]) == (1, 1), "the others still wait for the quiz"

    nxt = client.get("/api/practice/next", params={"node": marked}).json()["next"]
    assert nxt["context"] == "prove" and nxt["reason"] == "borderline"
    answer_item(client, None, nxt["item"], db, right=False, context=nxt["context"])
    st = lm.get_state(db, marked)
    assert not st.placed and not st.learned
    nxt = client.get("/api/practice/next", params={"node": marked}).json()["next"]
    assert nxt is None or nxt["context"] in ("prove", "practice"), "a pair begun is finished, then it is practised as just read"


async def test_concepts_marked_before_it_was_recorded_are_found(graph_book):
    """A database from before `nodes.marked_read_at`: the column is added in place, and concepts
    studied with no reading time and no answer count as marked read."""
    from margin.db import DB

    client, db, book_id, ch1, ch2, script = graph_book
    mark(client, book_id, chapter_ids=[ch2])
    marked, read_here, *_ = [n["id"] for n in concepts(db, ch2)]
    db.run("UPDATE nodes SET study_seconds = 30 WHERE id = ?", [read_here])
    with db.tx() as con:
        con.execute("ALTER TABLE nodes DROP COLUMN marked_read_at")
    again = DB(db.path)
    assert again.val("SELECT marked_read_at FROM nodes WHERE id = ?", [marked]) == again.val("SELECT studied_at FROM nodes WHERE id = ?", [marked])
    assert again.val("SELECT marked_read_at FROM nodes WHERE id = ?", [read_here]) is None
    assert again.val("SELECT COUNT(*) FROM nodes WHERE studied_at IS NULL AND marked_read_at IS NOT NULL") == 0


async def test_a_chapter_without_sections_is_cut_and_marked_by_a_job(graph_book, env):
    """Chapter 1 has concepts (the map) but no sections. Marking it read starts a `mark_read` job:
    its text, its sections cut without a model (none laid out), then all of it marked, every
    concept studied (those anchored to no section too) and its reading complete. Its concepts were
    found already, so nothing goes to the cartographer, and no page is transcribed again. The
    prepare job it then starts writes their practice and the chapter's unseen test, which opens
    7 days after the completion, and its placement questions for the check after Mark read; no stops."""
    client, db, book_id, ch1, ch2, script = graph_book
    env[0].prepare_auto = True
    assert units(db, ch1) == [] and concepts(db, ch1)
    dry = mark(client, book_id, chapter_ids=[ch1], dry_run=True)
    assert [c["id"] for c in dry["to_prepare"]] == [ch1] and dry["sections"] == 0 and dry["unmapped"] == []
    assert dry["concepts"] == len(concepts(db, ch1)) and [c["id"] for c in dry["completed"]] == [ch1]
    assert dry["practice"] == {"concepts": len(concepts(db, ch1)), "chapters": 1, "minutes": 13}
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'mark_read'", [], 0) == 0

    calls = len(script.calls)
    rep = mark(client, book_id, chapter_ids=[ch1])
    assert rep["job_id"] and rep["sections"] == 0
    await settle(client, db, book_id)
    assert client.get(f"/api/jobs/{rep['job_id']}").json()["status"] == "done"
    assert db.val("SELECT COUNT(*) FROM jobs WHERE book_id = ? AND kind = 'prepare' AND status = 'done'", [book_id], 0) == 1
    made = script.calls[calls:]
    assert not [c for c in made if c[1] in ("extract", "reconcile", "transcribe", "reader", "example")], made
    assert book_view(client, book_id)["diagnostic_bank"]["check_chapter_ids"] == [ch1], "its placement questions are written: the check is offered"
    cut = units(db, ch1)
    assert cut and all(u["read_at"] for u in cut) and all(u["status"] == "text" for u in cut), "cut and marked, none laid out"
    assert all(n["studied_at"] for n in concepts(db, ch1)), "every concept, anchored or not"
    for n in concepts(db, ch1):
        assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n["id"]]), n["name"]
    test = db.one("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [ch1])
    completed = db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch1])
    assert completed and test and parse_iso(test["available_at"]) - parse_iso(completed) == timedelta(days=7)
    assert db.kv_get(f"exercise_practice:{ch1}") is not None
    assert not any(ahead.needs(db, book_id).values())
    summary = next(c for c in book_view(client, book_id)["chapters"] if c["id"] == ch1)
    assert summary["reading"]["n_units"] == summary["reading"]["n_read"] == len(cut)


async def test_a_chapter_not_mapped_gets_its_concepts_found(added):
    """A Study book never mapped: marking a chapter read finds its concepts (one call of the
    cartographer, nothing else: its pages are not transcribed again for reading and no section is
    laid out), cuts it and marks it all."""
    client, db, book_id, ch1, ch2, script = added
    dry = mark(client, book_id, chapter_ids=[ch1], dry_run=True)
    assert [c["id"] for c in dry["unmapped"]] == [ch1] and dry["concepts"] == 0
    calls = len(script.calls)
    await run_job(create_job(db, "mark_read", book_id, chapter_ids=[ch1]))
    assert script.calls[calls:] == [("cartographer", "extract")]
    assert concepts(db, ch1) and all(n["studied_at"] for n in concepts(db, ch1))
    assert units(db, ch1) and all(u["read_at"] for u in units(db, ch1))
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch1]) is not None
    # Idempotent: run again, nothing more.
    calls = len(script.calls)
    await run_job(create_job(db, "mark_read", book_id, chapter_ids=[ch1]))
    assert script.calls[calls:] == []


async def test_sections_marked_one_by_one(graph_book):
    """A section alone: it and its concepts, the chapter's completion left alone. The last unread
    section of a chapter completes it, as the chapter's own Mark read does. A section's Mark
    unread takes the chapter out of complete again (its unseen test locks)."""
    client, db, book_id, ch1, ch2, script = graph_book
    first, *rest = units(db, ch2)
    assert rest
    rep = mark(client, book_id, unit_ids=[first["id"]])
    assert rep["sections"] == 1 and rep["completed"] == []
    assert db.val("SELECT read_at FROM reader_units WHERE id = ?", [first["id"]]) and not any(db.val("SELECT read_at FROM reader_units WHERE id = ?", [u["id"]]) for u in rest)
    anchored = {r["node_id"] for r in db.all("SELECT node_id FROM reader_anchors WHERE unit_id = ?", [first["id"]])}
    assert {n["id"] for n in concepts(db, ch2) if n["studied_at"]} == anchored
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is None
    # The rest: the chapter is read through, so complete.
    dry = mark(client, book_id, unit_ids=[u["id"] for u in rest], dry_run=True)
    assert dry["sections"] == len(rest) and [c["id"] for c in dry["completed"]] == [ch2]
    mark(client, book_id, unit_ids=[u["id"] for u in rest])
    completed = db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2])
    assert completed and db.val("SELECT available_at FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [ch2])
    # One section unread: the chapter is no longer complete.
    rep = unmark(client, book_id, unit_ids=[rest[-1]["id"]])
    assert rep["sections"] == 1 and [c["id"] for c in rep["reopened"]] == [ch2]
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is None
    assert db.val("SELECT available_at FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [ch2]) is None


async def test_finishing_the_last_section_in_the_reader_completes_the_chapter(graph_book):
    """Reading a chapter's sections in the Reader: the last one finished marks its reading complete."""
    client, db, book_id, ch1, ch2, script = graph_book
    *before, last = units(db, ch2)
    mark(client, book_id, unit_ids=[u["id"] for u in before])
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is None
    client.get(f"/api/reader/units/{last['id']}")
    client.post(f"/api/reader/units/{last['id']}/done", json={"seconds": 30})
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch2]) is not None


async def test_reading_position_and_generation_ahead_after_marking(graph_book, env):
    """With a section of chapter 1 open, marking chapter 1 read moves "Continue reading" (the book's
    page) and the targets of generation just ahead to chapter 2, past the marked sections; Today's
    next section is in chapter 2, which chapter 1 read opens. Unread: back to the section that was
    open."""
    client, db, book_id, ch1, ch2, script = graph_book
    env[0].prepare_ahead_units = 1
    client.get(f"/api/chapters/{ch1}/reader")
    u1 = units(db, ch1)[0]
    client.get(f"/api/reader/units/{u1['id']}")
    assert book_view(client, book_id)["resume"] == {"chapter_id": ch1, "unit_id": u1["id"]}
    mark(client, book_id, chapter_ids=[ch1])
    first2 = units(db, ch2)[0]
    assert book_view(client, book_id)["resume"] == {"chapter_id": ch2, "unit_id": first2["id"]}
    assert ahead.targets(db, book_id).units == [first2["id"]]
    assert not set(ahead.needs(db, book_id)["units"]) & {u["id"] for u in units(db, ch1)}
    read = today_read(client, book_id)
    assert read is not None and read["chapter_id"] == ch2
    unmark(client, book_id, chapter_ids=[ch1])
    assert book_view(client, book_id)["resume"] == {"chapter_id": ch1, "unit_id": u1["id"]}


async def test_a_running_experiments_chapter_is_left_alone(graph_book):
    """Marking leaves a running experiment's chapter alone and says so; naming that chapter alone
    is refused, either way."""
    from tests.conftest import reading_only

    client, db, book_id, ch1, ch2, script = graph_book
    await reading_only(db, book_id, ch1)
    for path in ("mark-read", "mark-unread"):
        r = client.post(f"/api/books/{book_id}/{path}", json={"chapter_ids": [ch1]})
        assert r.status_code == 409 and "experiment" in r.json()["detail"]
    rep = mark(client, book_id, chapter_ids=[ch1, ch2])
    assert [c["id"] for c in rep["left_out"]] == [ch1] and [c["id"] for c in rep["completed"]] == [ch2]
    assert not any(u["read_at"] for u in units(db, ch1)) and all(u["read_at"] for u in units(db, ch2))
    rep = unmark(client, book_id, chapter_ids=[ch1, ch2])
    assert [c["id"] for c in rep["left_out"]] == [ch1] and rep["sections"] == len(units(db, ch2))


def test_bad_requests(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    other = db.insert("books", title="Other", format="pdf", source_path="/x", sha256="y", n_pages=1, created_at=util.now_iso())
    stray = db.insert("chapters", book_id=other, number=1, ord=0, title="Elsewhere", page_start=1, page_end=1)
    assert client.post("/api/books/9999/mark-read", json={}).status_code == 404
    assert client.post(f"/api/books/{book_id}/mark-read", json={"chapter_ids": [stray]}).status_code == 422
    assert client.post(f"/api/books/{book_id}/mark-read", json={"chapter_ids": []}).status_code == 422
    assert client.post(f"/api/books/{book_id}/mark-read", json={"unit_ids": [999999]}).status_code == 404
    unit = units(db, ch2)[0]["id"]
    for path in ("mark-read", "mark-unread"):
        assert client.post(f"/api/books/{book_id}/{path}", json={}).status_code == 422, "neither: not the whole book any more"
        assert client.post(f"/api/books/{book_id}/{path}", json={"unit_ids": []}).status_code == 422
        assert client.post(f"/api/books/{book_id}/{path}", json={"chapter_ids": [ch2], "unit_ids": [unit]}).status_code == 422
    assert client.post(f"/api/books/{other}/mark-unread", json={"unit_ids": [unit]}).status_code == 404


# ---------------------------------------------------------------------- a Read-only book


async def test_read_only_book_marks_only_the_reading(added):
    """A Read-only book: the job cuts the chapters with their pages only cleaned locally (no model
    at all), the sections are marked read, nothing is studied or completed; the reading position,
    Today and the Library's order follow. Unread puts the Library's order back."""
    client, db, book_id, ch1, ch2, script = added
    client.put(f"/api/books/{book_id}/mode", json={"mode": "read"})
    s = util.now_iso()
    calls = len(script.calls)
    dry = mark(client, book_id, chapter_ids=[ch1], dry_run=True)
    assert dry["mode"] == "read" and [c["id"] for c in dry["to_prepare"]] == [ch1]
    assert (dry["concepts"], dry["completed"], dry["unmapped"], dry["practice"]["minutes"]) == (0, [], [], 0)
    rep = mark(client, book_id, chapter_ids=[ch1])
    await settle(client, db, book_id)
    assert client.get(f"/api/jobs/{rep['job_id']}").json()["status"] == "done"
    assert script.calls[calls:] == [], "a Read-only book's marking goes to no model"
    assert units(db, ch1) and all(u["read_at"] for u in units(db, ch1))
    assert db.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch1]) is None
    assert all(r["source"] == "local" for r in db.all("SELECT source FROM pages WHERE book_id = ? AND markdown IS NOT NULL", [book_id]))
    # "Continue reading" goes on in chapter 2 (not cut yet); Today's next section is in it once it is.
    assert book_view(client, book_id)["resume"] == {"chapter_id": ch2, "unit_id": None}
    assert ahead.needs(db, book_id)["text"] == [ch2]
    last = book_view(client, book_id)["last_read_at"]
    assert last is not None and last >= s, "marking read moves the book up the Library"
    await run_job(create_job(db, "prepare", book_id))
    first2 = units(db, ch2)[0]
    assert today_read(client, book_id)["unit_id"] == first2["id"]
    # Both chapters, then unread: everything back, and the Library's order with it.
    rep = mark(client, book_id, chapter_ids=[ch1, ch2])
    assert rep["sections"] == len(units(db, ch2)) and rep["completed"] == []
    rep = unmark(client, book_id, chapter_ids=[ch1, ch2], dry_run=True)
    assert rep["sections"] == len(units(db, ch1)) + len(units(db, ch2)) and (rep["concepts_out"], rep["reopened"]) == (0, [])
    unmark(client, book_id, chapter_ids=[ch1, ch2])
    assert book_view(client, book_id)["last_read_at"] is None
    assert today_read(client, book_id)["unit_id"] == units(db, ch1)[0]["id"]
