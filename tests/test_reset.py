"""Resetting progress on a book, or on chosen chapters of it (POST /api/books/{id}/reset).

Most tests use a hand-built two-chapter book (no model calls, no sandbox); the last one walks
a real session on the fixture book (`graph_book`) and resets the whole book."""

from __future__ import annotations

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from crucible import util
from crucible.learner import director, scheduler
from crucible.learner import model as lm
from crucible.util import jdump, jload, now_iso

NUM = {"answer": {"kind": "number"}}
MATERIAL = ("items", "nodes", "edges", "node_citations", "chunks", "pages", "chapters", "reader_units", "reader_stops", "reader_anchors", "sealed_tests", "plans", "capstones", "missions", "apprentice_episodes", "ab_assignments", "experiments", "experiment_units")
STATE_COLS = ("p_mastery", "stability", "difficulty", "last_review_at", "due_at", "reps", "lapses", "spaced_ok", "mastered_at", "transfer_n", "transfer_k", "transfer_verified_at", "calib_n", "calib_conf", "calib_hit", "first_studied_at")


def snapshot(d) -> dict:
    tables = [r["name"] for r in d.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")]
    return {t: [tuple(r) for r in d.all(f"SELECT * FROM {t} ORDER BY rowid")] for t in tables}


def material(d, book_id: int) -> dict:
    out = {}
    for t in MATERIAL:
        cols = {r["name"] for r in d.all(f"PRAGMA table_info({t})")}
        if "book_id" in cols:
            rows = d.all(f"SELECT * FROM {t} WHERE book_id = ? ORDER BY rowid", [book_id])
        else:
            rows = d.all(f"SELECT * FROM {t} ORDER BY rowid")
        out[t] = [tuple(r) for r in rows]
    # Progress lives in a few columns of material rows: leave those out of the comparison.
    skip = {"nodes": ("p_mastery", "mastery_source", "studied_at", "study_seconds"), "chapters": ("study_seconds", "timer_started_at", "study_completed_at"),
            "reader_units": ("read_at", "read_seconds"), "sealed_tests": ("available_at", "session_id", "score", "n_correct", "seconds", "taken_at"),
            "missions": ("used_at",), "apprentice_episodes": ("used_at",), "ab_assignments": ("exposed_at",)}
    for t, cols in skip.items():
        names = [r["name"] for r in d.all(f"PRAGMA table_info({t})")]
        keep = [i for i, n in enumerate(names) if n not in cols]
        out[t] = [tuple(row[i] for i in keep) for row in out[t]]
    return out


def node_record(d, node_id: int) -> tuple:
    st = d.one("SELECT * FROM learner_state WHERE node_id = ?", [node_id])
    events = [tuple(r) for r in d.all("SELECT * FROM learner_events WHERE node_id = ? ORDER BY id", [node_id])]
    n = d.one("SELECT p_mastery, mastery_source, studied_at, study_seconds FROM nodes WHERE id = ?", [node_id])
    return (tuple(st[c] for c in STATE_COLS) if st else None, events, tuple(n))


@pytest.fixture
def book(env):
    """Two chapters. Chapter 1: a -> b -> c; chapter 2: d needs c. Each concept has a scenario,
    five practice problems, a placement question and a sealed question; each chapter a reader
    unit with one stop and a sealed test."""
    s, d, _script = env
    s.prepare_auto = False
    bid = d.insert("books", title="T", format="pdf", source_path="/x", sha256="x", n_pages=2, created_at=now_iso())
    ch1 = d.insert("chapters", book_id=bid, number=1, ord=0, title="One", page_start=1, page_end=1)
    ch2 = d.insert("chapters", book_id=bid, number=2, ord=1, title="Two", page_start=2, page_end=2)
    nodes, items, units, tests = {}, {}, {}, {}
    for i, (key, ch) in enumerate([("a", ch1), ("b", ch1), ("c", ch1), ("d", ch2)]):
        nodes[key] = d.insert("nodes", book_id=bid, chapter_id=ch, key=key, name=key.upper(), kind="concept", description=f"about {key}", ord=i)
    for src, dst in [("a", "b"), ("b", "c"), ("c", "d")]:
        d.insert("edges", book_id=bid, src=nodes[src], dst=nodes[dst], type="prerequisite", confidence=0.9)
    for key, nid in nodes.items():
        ch = ch1 if key != "d" else ch2
        ins = lambda role, **kw: d.insert("items", book_id=bid, chapter_id=ch, node_id=nid, role=role, created_at=now_iso(), **kw)  # noqa: E731
        items[key] = {
            "prediction": ins("prediction", kind="numeric", payload=jdump({"title": f"S {key}", **NUM}), exact=1.0),
            "variant": [ins("variant", kind="numeric", payload=jdump({"title": f"V{k} {key}", **NUM}), exact=2.0) for k in range(5)],
            "diagnostic": ins("diagnostic", kind="numeric", payload=jdump({"title": f"D {key}", **NUM}), exact=4.0),
            "sealed": ins("sealed_test", kind="numeric", source="far_transfer", sealed=1, payload=jdump({"title": f"T {key}", **NUM}), exact=3.0),
        }
    for ch, keys in ((ch1, "abc"), (ch2, "d")):
        d.insert("chunks", book_id=bid, chapter_id=ch, ord=0, section="S", page_start=1, page_end=1, text=" ".join(f"The idea of {k}." for k in keys))
        blocks = [{"i": j, "type": "para", "md": f"The idea of {k}.", "page": 1} for j, k in enumerate(keys)]
        uid = d.insert("reader_units", book_id=bid, chapter_id=ch, ord=0, title=f"Unit {ch}", n_words=400, blocks=jdump(blocks), status="ready", created_at=now_iso())
        rid = d.insert("items", book_id=bid, chapter_id=ch, node_id=nodes[keys[0]], role="reader", kind="numeric", payload=jdump({"title": "R", **NUM}), exact=2.0, created_at=now_iso())
        d.insert("reader_stops", unit_id=uid, ord=0, kind="recall", after_block=0, item_id=rid, node_id=nodes[keys[0]])
        for j, k in enumerate(keys):
            d.insert("reader_anchors", node_id=nodes[k], unit_id=uid, after_block=j)
        units[ch] = {"id": uid, "stop_item": rid}
        tests[ch] = d.insert("sealed_tests", kind="chapter", book_id=bid, chapter_id=ch, label="+7d", delay_days=7, item_ids=jdump([items[k]["sealed"] for k in keys]))
    cap = d.insert("capstones", book_id=bid, chapter_id=ch2, kind="memo", payload=jdump({"brief_md": "x"}), created_at=now_iso())
    yield {"db": d, "book_id": bid, "nodes": nodes, "items": items, "chapters": (ch1, ch2), "units": units, "tests": tests, "capstone": cap}
    util.shift_clock(None)


def answer(client, item_id: int, session_id: int | None, text: str = "2", context: str = "practice") -> dict:
    r = client.post(f"/api/items/{item_id}/answer", json={"session_id": session_id, "text": text, "confidence": 2, "latency_ms": 30000, "context": context})
    assert r.status_code == 200, r.text
    return r.json()


def take_test(client, test_id: int) -> dict:
    start = client.post(f"/api/sealed-tests/{test_id}/start", json={})
    assert start.status_code == 200, start.text
    body = start.json()
    r = client.post(f"/api/sealed-tests/{test_id}/submit", json={"session_id": body["session_id"], "seconds": 60, "answers": [{"item_id": it["item_id"], "text": "3", "confidence": 2, "latency_ms": 1000} for it in body["items"]]})
    assert r.status_code == 200, r.text
    return r.json()


def make_progress(b) -> TestClient:
    """Progress on both chapters: a placement quiz, head starts, a finished daily session that
    spans the chapters, answers outside a session, reading with stops, unseen tests (one taken),
    a session in progress, a capstone submission, A/B exposures."""
    from crucible.api.app import create_app

    d, bid, n, it = b["db"], b["book_id"], b["nodes"], b["items"]
    ch1, ch2 = b["chapters"]
    client = TestClient(create_app())
    assert client.put(f"/api/books/{bid}/plan", json={"daily_minutes": 30, "days_per_week": 5}).status_code == 200
    # Placement: a finished quiz over the whole book, which placed a (chapter 1) and d (chapter 2).
    sid = d.insert("sessions", kind="diagnostic", book_id=bid, started_at=now_iso())
    run = d.insert("diagnostic_runs", book_id=bid, session_id=sid, status="finished", time_budget_seconds=600, max_items=10, seed=1, started_at=now_iso(), finished_at=now_iso(),
                   summary=jdump({"covered_chapter_ids": [ch1, ch2], "check_test_id": None}))
    d.update("sessions", sid, ref_id=run)
    for key, ok in (("a", 1), ("d", 0)):
        d.insert("diagnostic_responses", run_id=run, node_id=n[key], item_id=it[key]["diagnostic"], correct=ok, confidence=2, latency_ms=10, ts=now_iso())
        d.insert("attempts", session_id=sid, item_id=it[key]["diagnostic"], phase="diagnostic", correct=ok, confidence=2, latency_ms=10, ts=now_iso())
    placed = {n["a"]: 0.95, n["d"]: 0.2}
    for nid, p in placed.items():
        d.run("UPDATE nodes SET p_mastery = ?, mastery_source = 'diagnostic' WHERE id = ?", [p, nid])
    lm.apply_diagnostic(d, bid, placed)
    # Head starts from the profile.
    for key in ("b", "d"):
        d.insert("node_priors", node_id=n[key], prior=0.4, evidence="chat", created_at=now_iso())
    # A finished daily session spanning both chapters.
    s1 = d.insert("sessions", kind="daily", book_id=bid, started_at=now_iso())
    blocks = [{"type": "practice", "title": "Practice", "items": [{"item_id": it[k]["variant"][0], "node_id": n[k], "done": True} for k in "cbd"], "done": True}]
    d1 = d.insert("daily_sessions", book_id=bid, session_id=s1, day="2026-01-01", status="done", minutes=30, blocks=jdump(blocks), created_at=now_iso(), started_at=now_iso(), ended_at=now_iso())
    d.update("sessions", s1, ref_id=d1, ended_at=now_iso(), active_seconds=600)
    for k in "cbd":
        answer(client, it[k]["variant"][0], s1)
    # Outside a session (the ambient session of the day): practice on c, the pre-sleep five on d.
    answer(client, it["c"]["variant"][1], None)
    answer(client, it["d"]["variant"][1], None, context="presleep")
    # Reading, with the stop answered.
    for ch in (ch1, ch2):
        r = client.post(f"/api/reader/items/{b['units'][ch]['stop_item']}/answer", json={"text": "2", "confidence": 2, "latency_ms": 9000})
        assert r.status_code == 200, r.text
        assert client.post(f"/api/reader/units/{b['units'][ch]['id']}/done", json={"seconds": 240}).status_code == 200
    # Both chapters marked as studied; a week later chapter 2's unseen test is taken.
    for ch in (ch1, ch2):
        assert client.post(f"/api/chapters/{ch}/study-complete").status_code == 200
    util.shift_clock(timedelta(days=8))
    take_test(client, b["tests"][ch2])
    # Today's session, in progress, with answers on b and d.
    s2 = client.post(f"/api/books/{bid}/daily-sessions", json={"minutes": 30})
    assert s2.status_code == 200, s2.text
    s2 = s2.json()
    for k in "bd":
        answer(client, it[k]["variant"][2], s2["session_id"], context="review")
    # A capstone submission on chapter 2; both arms of the A/B exposed.
    d.insert("capstone_submissions", capstone_id=b["capstone"], text="memo", score=0.8, grade="{}", ts=now_iso())
    for key, arm in (("a", "apprentice"), ("d", "self_explain")):
        d.run("""INSERT INTO ab_assignments (experiment, node_id, arm, assigned_at, exposed_at) VALUES ('apprentice', ?, ?, ?, ?)
                 ON CONFLICT (experiment, node_id) DO UPDATE SET arm = excluded.arm, exposed_at = excluded.exposed_at""", [n[key], arm, now_iso(), now_iso()])
    b["run"], b["s1"], b["d1"], b["s2"] = run, s1, d1, s2
    return client


def test_a_dry_run_changes_nothing_and_counts_what_a_reset_removes(book):
    client = make_progress(book)
    d, bid = book["db"], book["book_id"]
    ch2 = book["chapters"][1]
    for chapters in ([ch2], None):
        before = snapshot(d)
        dry = client.post(f"/api/books/{bid}/reset", json={"chapter_ids": chapters, "dry_run": True})
        assert dry.status_code == 200, dry.text
        assert snapshot(d) == before, "a dry run writes nothing"
        out = dry.json()
        assert out["dry_run"] is True and out["book_id"] == bid and out["chapter_ids"] == chapters
        assert {"concepts", "answers", "sessions", "unseen_tests", "placement", "readings", "head_starts"} <= set(out["removed"])
        assert out["removed"]["answers"] > 0 and out["removed"]["unseen_tests"] == 1 and out["removed"]["placement"] >= 1
    whole_dry = out["removed"]
    real = client.post(f"/api/books/{bid}/reset", json={}).json()
    assert real["dry_run"] is False and real["chapter_ids"] is None and real["removed"] == whole_dry


@pytest.mark.parametrize("reset_ch", [0, 1])
def test_a_chapter_reset_leaves_the_other_chapter_exactly_as_it_was(book, reset_ch):
    client = make_progress(book)
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    ch_reset = book["chapters"][reset_ch]
    others = [nid for nid in n.values() if d.val("SELECT chapter_id FROM nodes WHERE id = ?", [nid]) != ch_reset]
    mine = [nid for nid in n.values() if nid not in others]
    for nid in others:  # replay once, so the stored state is exactly what a replay gives
        lm.rebuild_node(d, nid)
    before = {nid: node_record(d, nid) for nid in others}
    assert all(rec[0] is not None and rec[1] for rec in before.values())

    out = client.post(f"/api/books/{bid}/reset", json={"chapter_ids": [ch_reset]})
    assert out.status_code == 200, out.text
    assert out.json()["removed"]["concepts"] == len(mine)
    assert {nid: node_record(d, nid) for nid in others} == before, "nothing about the other chapter changed"
    for nid in others:
        lm.rebuild_node(d, nid)
    assert {nid: node_record(d, nid)[:2] for nid in others} == {nid: rec[:2] for nid, rec in before.items()}, "and a replay gives the same state"
    for nid in mine:
        assert node_record(d, nid) == (None, [], (None, None, None, 0.0)), "the reset concepts are not seen yet"
    # The other chapter's answers are all still there; none on the reset chapter's items is.
    marks = ",".join("?" * len(mine))
    assert d.val(f"SELECT COUNT(*) FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.node_id IN ({marks}) AND i.sealed = 0", mine) == 0
    assert d.val(f"SELECT COUNT(*) FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.node_id NOT IN ({marks})", mine) > 0
    # Every session left refers to something that still exists, and vice versa.
    assert d.val("SELECT COUNT(*) FROM attempts WHERE session_id NOT IN (SELECT id FROM sessions)") == 0
    assert d.val("SELECT COUNT(*) FROM learner_events WHERE session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions)") == 0
    # The session that spans both chapters is kept: it holds the other chapter's answers.
    assert d.one("SELECT id FROM daily_sessions WHERE id = ?", [book["d1"]]) is not None
    # Today's session in progress is set aside, so the Director composes afresh.
    assert d.val("SELECT status FROM daily_sessions WHERE id = ?", [book["s2"]["id"]]) == "abandoned"
    assert out.json()["removed"]["sessions_ended"] == 1
    assert client.get(f"/api/books/{bid}/today").json()["session"] is None


def test_resetting_chapter_two(book):
    client = make_progress(book)
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    ch1, ch2 = book["chapters"]
    mat = material(d, bid)
    out = client.post(f"/api/books/{bid}/reset", json={"chapter_ids": [ch2]}).json()["removed"]
    assert material(d, bid) == mat, "the material is all kept"
    assert out["concepts"] == 1 and out["unseen_tests"] == 1 and out["readings"] == 1 and out["head_starts"] == 1
    assert out["placement"] == 1 and out["capstone_submissions"] == 1 and out["ab_exposures"] == 1

    # d's practice problems are fresh surfaces again; b's seen ones are not.
    unseen = scheduler.unseen_items(d, bid)
    assert len(unseen[n["d"]]["variant"]) == 5 and len(unseen[n["b"]]["variant"]) == 3
    # Head starts and the A/B exposure: for chapter 2's concept only (the arm stays assigned).
    assert [r["node_id"] for r in d.all("SELECT node_id FROM node_priors")] == [n["b"]]
    ab = {r["node_id"]: (r["arm"], r["exposed_at"]) for r in d.all("SELECT * FROM ab_assignments")}
    assert ab[n["d"]] == ("self_explain", None) and ab[n["a"]][1] is not None
    # Reading position: chapter 2's unit is unread again, chapter 1's is not.
    assert d.val("SELECT read_at FROM reader_units WHERE id = ?", [book["units"][ch2]["id"]]) is None
    assert d.val("SELECT read_at FROM reader_units WHERE id = ?", [book["units"][ch1]["id"]]) is not None
    assert tuple(d.one("SELECT study_seconds, study_completed_at FROM chapters WHERE id = ?", [ch2])) == (0, None)
    assert d.val("SELECT study_completed_at FROM chapters WHERE id = ?", [ch1]) is not None
    # Placement: the quiz is kept for chapter 1 and forgets chapter 2.
    run = d.one("SELECT * FROM diagnostic_runs WHERE id = ?", [book["run"]])
    assert jload(run["summary"])["covered_chapter_ids"] == [ch1]
    assert [r["node_id"] for r in d.all("SELECT node_id FROM diagnostic_responses")] == [n["a"]]
    assert client.get(f"/api/chapters/{ch2}").json()["placement"]["status"] == "ready", "chapter 2 can be placed again"
    assert d.val("SELECT COUNT(*) FROM capstone_submissions") == 0

    # The unseen test still exists, unanswered and locked until the chapter is studied again.
    t = next(x for x in client.get("/api/sealed-tests").json() if x["id"] == book["tests"][ch2])
    assert t["status"] == "locked" and t["taken_at"] is None and t["score"] is None and t["available_at"] is None and t["n_items"] == 1
    assert d.val("SELECT COUNT(*) FROM learner_events WHERE source = 'sealed'") == 0
    assert client.post(f"/api/sealed-tests/{book['tests'][ch2]}/start", json={}).status_code == 403
    assert client.post(f"/api/chapters/{ch2}/study-complete").status_code == 200
    util.shift_clock(timedelta(days=16))
    assert next(x for x in client.get("/api/sealed-tests").json() if x["id"] == book["tests"][ch2])["status"] == "available"
    assert take_test(client, book["tests"][ch2])["n_correct"] == 1
    # Chapter 1's test was never taken; it stays scheduled.
    assert next(x for x in client.get("/api/sealed-tests").json() if x["id"] == book["tests"][ch1])["status"] == "available"


def test_resetting_the_whole_book(book):
    client = make_progress(book)
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    mat = material(d, bid)
    n_sessions = d.val("SELECT COUNT(*) FROM sessions")
    out = client.post(f"/api/books/{bid}/reset", json={"chapter_ids": None})
    assert out.status_code == 200, out.text
    removed = out.json()["removed"]
    assert removed["concepts"] == 4 and removed["head_starts"] == 2 and removed["readings"] == 2 and removed["placement"] == 2
    assert material(d, bid) == mat, "the material, concept map and plan are kept"
    assert d.one("SELECT * FROM plans WHERE book_id = ?", [bid])["daily_minutes"] == 30
    for t in ("learner_state", "learner_events", "daily_sessions", "diagnostic_runs"):
        assert d.val(f"SELECT COUNT(*) FROM {t} WHERE book_id = ?", [bid]) == 0, t
    for t in ("attempts", "diagnostic_responses", "node_priors", "grade_checks", "capstone_submissions", "sessions"):
        assert d.val(f"SELECT COUNT(*) FROM {t}") == 0, t
    assert d.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND (p_mastery IS NOT NULL OR studied_at IS NOT NULL OR study_seconds > 0)", [bid]) == 0
    assert d.val("SELECT COUNT(*) FROM sealed_tests WHERE book_id = ? AND (taken_at IS NOT NULL OR available_at IS NOT NULL)", [bid]) == 0
    assert d.val("SELECT COUNT(*) FROM ab_assignments WHERE exposed_at IS NOT NULL") == 0
    assert removed["sessions"] == n_sessions == 5  # the placement quiz, two daily sessions, the day's answers outside one, the test
    # Everything that reads progress still works, and starts over.
    today = client.get(f"/api/books/{bid}/today")
    assert today.status_code == 200, today.text
    t = today.json()
    assert t["counts"]["learned"] == 0 and t["counts"]["due"] == 0 and t["session"] is None and t["done_today"] is None
    for path in (f"/api/books/{bid}/graph", f"/api/books/{bid}/memory", f"/api/calibration?book_id={bid}", f"/api/chapters/{book['chapters'][0]}/reader", f"/api/books/{bid}/plan"):
        assert client.get(path).status_code == 200, path
    assert all(nd["learner"] is None for nd in client.get(f"/api/books/{bid}/graph").json()["nodes"])
    comp = director.compose(d, bid, minutes=30)
    reads = [b for b in comp["blocks"] if b["type"] == "read"]
    assert reads and reads[0]["unit_id"] == book["units"][book["chapters"][0]]["id"] and n["a"] in reads[0]["node_ids"], "the book is read from its start again"
    s = client.post(f"/api/books/{bid}/daily-sessions", json={"minutes": 30})
    assert s.status_code == 200, s.text


def test_head_starts_go_for_the_reset_chapter_only(book):
    from crucible.api.app import create_app

    d, bid, n = book["db"], book["book_id"], book["nodes"]
    ch1 = book["chapters"][0]
    for key in "abd":
        d.insert("node_priors", node_id=n[key], prior=0.5, evidence="chat", created_at=now_iso())
    client = TestClient(create_app())
    out = client.post(f"/api/books/{bid}/reset", json={"chapter_ids": [ch1]}).json()["removed"]
    assert out["head_starts"] == 2 and out["concepts"] == 0 and out["answers"] == 0 and out["sessions"] == 0
    assert [r["node_id"] for r in d.all("SELECT node_id FROM node_priors")] == [n["d"]]
    assert lm.get_state(d, n["a"]).p == pytest.approx(lm.PRIOR_DEFAULT) and lm.get_state(d, n["d"]).p == pytest.approx(min(lm.PRIOR_CAP_PROFILE, 0.5))


def test_unknown_books_and_chapters_are_refused(book):
    from crucible.api.app import create_app

    d, bid = book["db"], book["book_id"]
    other = d.insert("books", title="U", format="pdf", source_path="/y", sha256="y", n_pages=1, created_at=now_iso())
    foreign = d.insert("chapters", book_id=other, number=1, ord=0, title="Elsewhere", page_start=1, page_end=1)
    client = TestClient(create_app())
    assert client.post("/api/books/99999/reset", json={}).status_code == 404
    assert client.post(f"/api/books/{bid}/reset", json={"chapter_ids": []}).status_code == 422
    assert client.post(f"/api/books/{bid}/reset", json={"chapter_ids": [book["chapters"][0], foreign]}).status_code == 422
    assert client.post(f"/api/books/{bid}/reset", json={"chapter_ids": [123456]}).status_code == 422
    ok = client.post(f"/api/books/{bid}/reset")  # no body: the whole book
    assert ok.status_code == 200 and ok.json()["chapter_ids"] is None


async def test_a_real_session_then_a_whole_book_reset(graph_book):
    """The fixture book through the API: a placement quiz, a daily session that reads and
    practises, the pre-sleep five; then a dry run, a reset, and the book starts over."""
    from crucible.jobs import create_job
    from crucible.pipeline.build import run_job
    from tests.test_stage2 import answer_item, answer_reader, do_concept

    client, db, book_id, _ch1, _ch2, _script = graph_book
    await run_job(create_job(db, "prepare", book_id, force=True))
    prog = client.post(f"/api/books/{book_id}/diagnostic", json={"max_items": 3})
    assert prog.status_code == 200, prog.text
    run = prog.json()["run_id"]
    for _ in range(3):
        nxt = client.get(f"/api/diagnostic/{run}/next").json()
        if nxt["done"]:
            break
        client.post(f"/api/diagnostic/{run}/answer", json={"item_id": nxt["item"]["item_id"], "dont_know": True, "confidence": 1, "latency_ms": 5})
    assert client.post(f"/api/diagnostic/{run}/finish").status_code == 200

    s1 = client.post(f"/api/books/{book_id}/daily-sessions", json={"minutes": 45}).json()
    sid, did = s1["session_id"], s1["id"]
    first_unit = None
    for i, b in enumerate(s1["blocks"]):
        if b["type"] == "read":
            first_unit = first_unit or b["unit_id"]
            unit = client.get(f"/api/reader/units/{b['unit_id']}").json()
            for stop in unit["stops"]:
                if stop["kind"] in ("recall", "predict"):
                    answer_reader(client, sid, stop["item"], db)
                elif stop["kind"] == "try":
                    do_concept(client, sid, stop["node_id"])
            client.post(f"/api/daily-sessions/{did}/blocks/{i}/done", json={"seconds": 300})
        elif b["type"] == "practice":
            for it in b["items"]:
                answer_item(client, sid, it, db, right=False)
    assert first_unit is not None
    client.post(f"/api/daily-sessions/{did}/end", json={"active_seconds": 900})
    for it in client.get(f"/api/books/{book_id}/presleep").json()["items"][:1]:
        answer_item(client, None, it, db, context="presleep")
    assert db.val("SELECT COUNT(*) FROM learner_state WHERE book_id = ?", [book_id]) > 0

    mat = material(db, book_id)
    before = snapshot(db)
    dry = client.post(f"/api/books/{book_id}/reset", json={"dry_run": True}).json()
    assert snapshot(db) == before
    out = client.post(f"/api/books/{book_id}/reset", json={}).json()
    assert out["removed"] == dry["removed"] and out["removed"]["answers"] > 0 and out["removed"]["readings"] >= 1 and out["removed"]["placement"] >= 1
    assert material(db, book_id) == mat
    assert db.val("SELECT COUNT(*) FROM learner_state WHERE book_id = ?", [book_id]) == 0
    assert db.val("SELECT COUNT(*) FROM attempts") == 0 and db.val("SELECT COUNT(*) FROM sessions") == 0
    assert db.val("SELECT COUNT(*) FROM diagnostic_runs") == 0 and db.val("SELECT COUNT(*) FROM sealed_tests WHERE kind = 'diagnostic_check'") == 0
    assert client.get(f"/api/books/{book_id}/diagnostic/latest").json() is None
    t = client.get(f"/api/books/{book_id}/today").json()
    assert t["counts"]["learned"] == 0 and t["session"] is None and t["done_today"] is None
    s2 = client.post(f"/api/books/{book_id}/daily-sessions", json={"minutes": 45}).json()
    assert next(b["unit_id"] for b in s2["blocks"] if b["type"] == "read") == first_unit, "the same reading comes first again"
