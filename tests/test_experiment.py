"""The self-experiment, on any book (experiment.py): pre-registration frozen before randomisation,
matched pairs of untouched chapters, both arms read in Margin's Reader (one with its stops and
practice, one without), unseen tests at three delays, the paired report, and withdrawal."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from margin import experiment as ex
from margin import util
from margin.db import DB
from margin.diagnostic import scope
from margin.ingest.structure import add_book
from margin.jobs import create_job
from margin.learner import ahead, practice, scheduler
from margin.pipeline.build import run_job
from margin.util import jdump, jload, now_iso

from . import conftest


@pytest.fixture(autouse=True)
def small_units(monkeypatch):
    """Each section of the fixture book is a unit of its own (as in tests/test_ahead.py)."""
    from margin.pipeline import reader

    monkeypatch.setattr(reader, "MIN_WORDS", 5)


@pytest.fixture
def app(env, pdf_path, monkeypatch):
    s, db, script = env
    s.prepare_auto = False
    monkeypatch.setattr(ex, "FORM_TARGET", 2)  # fewer far-transfer rounds: each question is checked in the sandbox
    book_id, _ = add_book(pdf_path)
    from margin.api.app import create_app

    with TestClient(create_app()) as client:
        yield client, db, book_id, script
    util.shift_clock(None)


async def done(client, job_id: int) -> dict:
    for _ in range(3000):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "error", "paused", "cancelled"):
            assert job["status"] == "done", job
            return job
        await asyncio.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish")


def chapter_ids(db, book_id: int) -> list[int]:
    return [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]


def units_of(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])


def anchored(db, chapter_id: int) -> list[int]:
    """The chapter's units that introduce a concept, in order."""
    return [u["id"] for u in units_of(db, chapter_id) if db.val("SELECT COUNT(*) FROM reader_anchors WHERE unit_id = ?", [u["id"]], 0)]


def n_items(db, chapter_id: int, role: str) -> int:
    return db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = ?", [chapter_id, role], 0)


async def registered(client, db, book_id: int, name: str = "Pilot") -> tuple[dict, int, int]:
    """Both chapters of the fixture book as one pair, registered and prepared. Returns (the
    experiment, its Margin chapter, its reading-only chapter)."""
    ch = chapter_ids(db, book_id)
    e = client.post(f"/api/books/{book_id}/experiment", json={"name": name, "pairs": [ch]}).json()
    reg = client.post(f"/api/experiments/{e['id']}/register").json()
    for j in reg["job_ids"]:
        await done(client, j)
    arm = {u["condition"]: u["chapter_id"] for u in reg["units"]}
    return client.get(f"/api/experiments/{e['id']}").json(), arm["margin"], arm["baseline"]


def test_bootstrap_interval_brackets_the_geometric_mean():
    ratios = [1.2, 1.8, 2.4, 1.5, 0.9, 2.0]
    lo, hi = ex.bootstrap_gm(ratios)
    assert lo < ex._gm(ratios) < hi and 0.9 <= lo and hi <= 2.4
    assert ex.bootstrap_gm([1.5]) == (None, None)


async def test_register_freezes_then_randomises_and_prepares_only_what_the_chapters_need(app):
    """On chapters never prepared: registration writes their text, concepts and sections, the
    same for both arms, and their unseen tests at +1, +7 and +28 days, and nothing else."""
    client, db, book_id, script = app
    ch = chapter_ids(db, book_id)
    page = client.get(f"/api/books/{book_id}/experiment").json()
    assert page["current"] is None and page["past"] == [] and page["mode"] == "study" and page["book_title"] == "A Tiny Book of Chance"
    assert [c["id"] for c in page["chapters"]] == ch and all(c["problem"] is None for c in page["chapters"])
    assert client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0]]]}).status_code == 422
    assert client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0], ch[0]]]}).status_code == 422
    e = client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0], ch[1]]]}).json()
    assert e["status"] == "draft" and e["seed"] is None and e["prereg_sha"] is None and all(u["condition"] is None for u in e["units"])
    assert e["book_title"] == "A Tiny Book of Chance" and e["withdrawn_at"] is None
    text = e["prereg_md"]
    assert "Counting Outcomes" in text and "1.3x" in text and "1, 7 and 28 days" in text and "Margin's Reader" in text and "8 weeks" in text
    assert "textbook" not in text.lower(), "the new comparison: both arms are read in Margin"
    assert e["summary"]["kill_rule"]["status"] == "not_registered"
    assert client.post(f"/api/books/{book_id}/experiment", json={"pairs": [[ch[0], ch[1]]]}).status_code == 409, "one experiment per book at a time"
    # A drafted chapter is not prepared on its own: it must stay untouched until registration.
    assert client.post(f"/api/books/{book_id}/build", json={"kind": "chapter", "chapter_ids": [ch[0]]}).status_code == 409
    assert client.get(f"/api/books/{book_id}/experiment").json()["current"]["id"] == e["id"]

    edited = client.put(f"/api/experiments/{e['id']}", json={"prereg_md": e["prereg_md"] + "\nI expect about 1.5x."}).json()
    assert edited["prereg_md"].endswith("I expect about 1.5x.")
    reg = client.post(f"/api/experiments/{e['id']}/register").json()
    assert reg["status"] == "registered" and reg["prereg_sha"] == util.sha(edited["prereg_md"]) and reg["seed"] and reg["registered_at"]
    assert sorted(u["condition"] for u in reg["units"]) == ["baseline", "margin"], "one chapter of the pair to each arm"
    assert len(reg["job_ids"]) == 1 and db.val("SELECT kind FROM jobs WHERE id = ?", [reg["job_ids"][0]]) == "experiment"
    assert client.put(f"/api/experiments/{e['id']}", json={"prereg_md": "changed my mind"}).status_code == 409
    assert client.delete(f"/api/experiments/{e['id']}").status_code == 409
    assert client.post(f"/api/experiments/{e['id']}/register").status_code == 409
    await done(client, reg["job_ids"][0])

    got = client.get(f"/api/experiments/{e['id']}").json()
    for u in got["units"]:
        cid = u["chapter_id"]
        assert u["stage0_status"] == "ready" and u["prepared"] and [t["delay_days"] for t in u["tests"]] == [1, 7, 28]
        assert all(t["experiment_id"] == e["id"] and t["condition"] == u["condition"] for t in u["tests"])
        # The same for both arms: sections cut from the same text, nothing laid out, no practice,
        # no placement questions; chapters.condition is no longer written.
        assert units_of(db, cid) and all(x["status"] == "text" for x in units_of(db, cid))
        assert n_items(db, cid, "variant") == 0 and n_items(db, cid, "diagnostic") == 0 and db.kv_get(f"exercise_practice:{cid}") is None
        assert db.val("SELECT condition FROM chapters WHERE id = ?", [cid]) is None
    forms = [set(json.loads(r["item_ids"])) for r in db.all("SELECT item_ids FROM sealed_tests WHERE chapter_id = ? ORDER BY delay_days", [ch[0]])]
    assert all(forms) and not (forms[0] & forms[1]) and not (forms[1] & forms[2]) and not (forms[0] & forms[2])
    assert db.val("SELECT COUNT(*) FROM sealed_tests WHERE experiment_id = ?", [e["id"]]) == 6
    # Neither is in the placement quiz while it runs, and neither may join another experiment.
    assert set(scope.excluded_chapters(db, book_id)) >= set(ch)
    assert all(c["problem"] for c in client.get(f"/api/books/{book_id}/experiment").json()["chapters"])
    assert [x["id"] for x in client.get("/api/experiments").json()] == [e["id"]]


async def test_the_arms_in_use(app, env):
    """A reading-only chapter shows no stops, gets no practice and is left out of the schedule,
    the placement quiz and Practice; its time in the Reader counts, as a Margin chapter's does,
    and the Margin chapter gets its stops and practice as the reading reaches it."""
    client, db, book_id, script = app
    env[0].prepare_ahead_units = 1
    exp, margin_ch, base_ch = await registered(client, db, book_id)
    assert ahead.plain_chapter(db, base_ch) and not ahead.plain_chapter(db, margin_ch)
    assert ahead.plain_chapters(db, book_id) == {base_ch}

    # Reading only: no stops, no concepts shown, nothing written ahead of it.
    base_units = [u["id"] for u in units_of(db, base_ch)]
    view = client.get(f"/api/reader/units/{base_units[0]}").json()
    assert view["plain"] and view["stops"] == [] and view["concepts"] == [] and view["n_stops"] == 0 and view["more_job_id"] is None
    assert client.get(f"/api/chapters/{base_ch}/reader").json()["plain"]
    need = ahead.needs(db, book_id, base_units[0])
    assert need["units"] == [] and need["pools"] == [] and base_ch not in need["chapter"]
    n = len(script.calls)
    await run_job(create_job(db, "prepare", book_id, force=True, start=base_units[0]))
    assert all(u["status"] == "text" for u in units_of(db, base_ch)) and n_items(db, base_ch, "variant") == 0
    assert not [c for c in script.calls[n:] if c[1] in ("reader", "concept", "review_stock")]
    client.post(f"/api/reader/units/{base_units[0]}/done", json={"seconds": 600})
    base_nodes = {r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active'", [base_ch])}
    g = scheduler.load_graph(db, book_id)
    assert base_nodes and base_nodes <= g.excluded
    assert not any(c.node_id in base_nodes for c in scheduler.candidates(db, book_id, util.now()))
    assert all(r["id"] != base_ch for b in practice.scopes(db)["books"] for r in b["chapters"])
    assert client.post(f"/api/concepts/{next(iter(base_nodes))}/more").status_code == 409
    assert client.post(f"/api/books/{book_id}/build", json={"kind": "chapter", "chapter_ids": [base_ch]}).status_code == 409

    # With Margin: its first section is laid out with stops and its concepts get practice.
    margin_units = anchored(db, margin_ch)
    client.get(f"/api/reader/units/{margin_units[0]}")
    await run_job(create_job(db, "prepare", book_id, force=True, start=margin_units[0]))
    assert db.val("SELECT status FROM reader_units WHERE id = ?", [margin_units[0]]) == "ready" and n_items(db, margin_ch, "variant") > 0
    # (The scripted editor's stops pass the checks in chapter 2 only, so the arm is seen by what
    # the Reader shows of the concepts.)
    view = client.get(f"/api/reader/units/{margin_units[0]}").json()
    assert not view["plain"] and view["concepts"] and ("smith", "reader") in script.calls
    client.post(f"/api/reader/units/{margin_units[0]}/done", json={"seconds": 300})

    # Study time counts the same way in both arms: the Reader's.
    got = {u["chapter_id"]: u for u in client.get(f"/api/experiments/{exp['id']}").json()["units"]}
    assert got[base_ch]["study_seconds"] == 600 and got[margin_ch]["study_seconds"] == 300
    summary = {c["id"]: c for c in client.get(f"/api/books/{book_id}").json()["chapters"]}
    assert summary[base_ch]["condition"] == "baseline" and summary[margin_ch]["condition"] == "margin"
    assert summary[base_ch]["placement"]["excluded_reason"] == "experiment"


async def test_withdrawing_makes_the_chapters_ordinary_again(app, env):
    client, db, book_id, script = app
    env[0].prepare_ahead_units = 1
    exp, margin_ch, base_ch = await registered(client, db, book_id)
    base_units = anchored(db, base_ch)
    client.get(f"/api/reader/units/{base_units[0]}")
    client.post(f"/api/reader/units/{base_units[0]}/done", json={"seconds": 600})
    client.post(f"/api/chapters/{base_ch}/study-complete")
    # Its +1-day test taken a day later: a result, which withdrawing keeps as the record.
    t1 = db.one("SELECT * FROM sealed_tests WHERE chapter_id = ? AND delay_days = 1", [base_ch])
    util.shift_clock(timedelta(days=1, hours=1))
    start = client.post(f"/api/sealed-tests/{t1['id']}/start").json()
    client.post(f"/api/sealed-tests/{t1['id']}/submit", json={"session_id": start["session_id"], "seconds": 60, "answers": []})
    before = {t["id"]: t for t in db.all("SELECT * FROM sealed_tests WHERE kind = 'chapter'")}

    w = client.post(f"/api/experiments/{exp['id']}/withdraw").json()
    assert w["status"] == "withdrawn" and w["withdrawn_at"] and w["summary"]["kill_rule"]["status"] == "withdrawn"
    assert w["prereg_sha"] == exp["prereg_sha"] and w["seed"] == exp["seed"] and w["prereg_md"] == exp["prereg_md"], "the record stays"
    rec = {u["chapter_id"]: u for u in w["units"]}
    assert [t["id"] for t in rec[base_ch]["tests"]] == [t1["id"]] and rec[margin_ch]["tests"] == []
    assert rec[base_ch]["study_seconds"] == 600 and rec[base_ch]["completed_at"]
    # Each chapter keeps its ordinary test (+7), holding the questions of the tests deleted.
    for cid in (margin_ch, base_ch):
        left = db.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [cid])
        waiting = [t for t in left if not t["taken_at"]]
        assert [t["delay_days"] for t in waiting] == [7] and waiting[0]["experiment_id"] is None
        gone = [t for t in before.values() if t["chapter_id"] == cid and not t["taken_at"]]
        assert set(jload(waiting[0]["item_ids"])) == {i for t in gone for i in jload(t["item_ids"])}
    assert db.val("SELECT experiment_id FROM sealed_tests WHERE id = ?", [t1["id"]]) == exp["id"]
    assert db.val("SELECT available_at FROM sealed_tests WHERE chapter_id = ? AND delay_days = 7", [base_ch]), "its clock still runs from completion"
    tests = {t["id"]: t for t in client.get("/api/sealed-tests").json()}
    assert tests[t1["id"]]["experiment_id"] == exp["id"] and tests[t1["id"]]["condition"] == "baseline"
    kept = db.val("SELECT id FROM sealed_tests WHERE chapter_id = ? AND delay_days = 7", [base_ch])
    assert tests[kept]["experiment_id"] is None and tests[kept]["condition"] is None

    # Idempotent: again, nothing more changes.
    def snapshot():
        return (db.all("SELECT * FROM sealed_tests ORDER BY id"), db.all("SELECT * FROM experiment_units ORDER BY id"), dict(db.one("SELECT * FROM experiments")))

    snap = snapshot()
    again = ex.withdraw(db, exp["id"])
    assert again["tests_deleted"] == 0 and again["withdrawn_at"] == w["withdrawn_at"]
    assert client.post(f"/api/experiments/{exp['id']}/withdraw").status_code == 200
    assert snapshot() == snap

    # Ordinary chapters: no arm, stops shown, scheduled, in Practice and in the placement quiz.
    assert ex.arms(db) == {} and not ahead.plain_chapter(db, base_ch) and ahead.plain_chapters(db, book_id) == set()
    assert scheduler.load_graph(db, book_id).excluded == set()
    assert set(scope.eligible_chapter_ids(db, book_id)) >= {margin_ch, base_ch}
    assert not client.get(f"/api/reader/units/{base_units[0]}").json()["plain"]
    page = client.get(f"/api/books/{book_id}/experiment").json()
    assert page["current"] is None and [p["id"] for p in page["past"]] == [exp["id"]] and page["past"][0]["status"] == "withdrawn"
    assert all(c["problem"] for c in page["chapters"]), "a chapter once in an experiment cannot join another"
    # Generation just ahead writes what the reading-only chapter never had: the next section's
    # stops and the practice of the concepts already read in it.
    read_nodes = [r["node_id"] for r in db.all("SELECT node_id FROM reader_anchors WHERE unit_id = ?", [base_units[0]])]
    assert read_nodes and set(read_nodes) <= set(ahead.needs(db, book_id)["pools"])
    await run_job(create_job(db, "prepare", book_id, force=True))
    for nid in read_nodes:
        assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [nid]), nid
    after = [u for u in units_of(db, base_ch) if u["ord"] > db.val("SELECT ord FROM reader_units WHERE id = ?", [base_units[0]])]
    assert after and after[0]["status"] == "ready"
    assert any(c.node_id in read_nodes for c in scheduler.candidates(db, book_id, util.now()))
    assert client.post(f"/api/books/{book_id}/build", json={"kind": "chapter", "chapter_ids": [base_ch]}).status_code == 200
    assert client.post("/api/experiments/999/withdraw").status_code == 404


async def test_withdrawing_while_registration_is_preparing_stops_it_cleanly(app):
    client, db, book_id, script = app
    ch = chapter_ids(db, book_id)
    e = client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [ch]}).json()
    ex.register(db, e["id"])
    job = create_job(db, "experiment", book_id, experiment_id=e["id"])
    ex.withdraw(db, e["id"])
    await run_job(job)
    assert db.val("SELECT COUNT(*) FROM sealed_tests") == 0 and all(db.val("SELECT stage0_status FROM chapters WHERE id = ?", [c]) == "none" for c in ch)
    draft = client.post(f"/api/books/{book_id}/experiment", json={"name": "Again", "pairs": [ch]}).json()
    assert client.post(f"/api/experiments/{draft['id']}/withdraw").status_code == 409, "a draft is deleted, not withdrawn"
    assert client.delete(f"/api/experiments/{draft['id']}").json() == {"ok": True}


async def test_a_read_only_book(app, env):
    """Read only: the chapter given to Margin is studied (stops, practice); the other is read as
    the rest of the book is, and both are cut into sections the same way."""
    client, db, book_id, script = app
    env[0].prepare_ahead_units = 1
    assert client.put(f"/api/books/{book_id}/mode", json={"mode": "read"}).status_code == 200
    assert client.get(f"/api/books/{book_id}/experiment").json()["mode"] == "read"
    exp, margin_ch, base_ch = await registered(client, db, book_id)
    assert ahead.plain_chapters(db, book_id) == {base_ch} and not ahead.plain_chapter(db, margin_ch)
    for cid in (margin_ch, base_ch):
        assert db.kv_get(f"reader:text:{cid}") and db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [cid])
    margin_units = anchored(db, margin_ch)
    client.get(f"/api/reader/units/{margin_units[0]}")
    await run_job(create_job(db, "prepare", book_id, force=True, start=margin_units[0]))
    assert db.val("SELECT status FROM reader_units WHERE id = ?", [margin_units[0]]) == "ready" and n_items(db, margin_ch, "variant") > 0 and n_items(db, base_ch, "variant") == 0
    view = client.get(f"/api/reader/units/{margin_units[0]}").json()
    assert not view["plain"] and view["concepts"]
    assert client.get(f"/api/reader/units/{units_of(db, base_ch)[0]['id']}").json()["plain"]
    assert scheduler.load_graph(db, book_id).excluded == {r["id"] for r in db.all("SELECT id FROM nodes WHERE chapter_id = ?", [base_ch])}
    assert [r["id"] for b in practice.scopes(db)["books"] for r in b["chapters"]] == [margin_ch]
    # Withdrawn, the whole book is Read only again.
    ex.withdraw(db, exp["id"])
    assert ahead.plain_chapters(db, book_id) == set(chapter_ids(db, book_id))


async def test_a_book_without_end_of_chapter_exercises(env, tmp_path, monkeypatch):
    """Its unseen tests come from far-transfer questions alone, written in rounds until each of
    the three forms has enough (or the rounds run out)."""
    from margin.pipeline import build

    s, db, script = env
    s.prepare_auto = False
    plain = [(title, [(k, t) for k, t in blocks if not t.startswith(("Exercises", "1. ", "2. "))]) for title, blocks in conftest.CHAPTERS]
    monkeypatch.setattr(conftest, "CHAPTERS", plain)
    book_id, _ = add_book(conftest.make_pdf(tmp_path / "no-exercises.pdf"))
    ch = chapter_ids(db, book_id)
    eid = ex.create(db, book_id, "No exercises", [ch])
    ex.register(db, eid)
    await run_job(create_job(db, "experiment", book_id, experiment_id=eid))
    assert not db.val("SELECT COUNT(*) FROM chunks WHERE book_id = ? AND kind = 'exercises'", [book_id])
    for cid in ch:
        k = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [cid])
        forms = db.all("SELECT * FROM sealed_tests WHERE chapter_id = ? ORDER BY delay_days", [cid])
        sizes = [len(jload(t["item_ids"])) for t in forms]
        assert [t["delay_days"] for t in forms] == [1, 7, 28] and min(sizes) >= 1
        assert sum(sizes) == min(k * build.SEALED_TRANSFER_ROUNDS, len(ex.DELAYS) * ex.FORM_TARGET), "one more question per concept a round"
        assert all(r["source"] == "far_transfer" for r in db.all("SELECT source FROM items WHERE chapter_id = ? AND role = 'sealed_test'", [cid]))
    assert sum(1 for c in script.calls if c[1] == "transfer") == len(ch) * build.SEALED_TRANSFER_ROUNDS


def test_which_chapters_may_join(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    ch = chapter_ids(db, book_id)
    matter = db.insert("chapters", book_id=book_id, number=None, ord=99, title="Index", page_start=2, page_end=2)
    assert ex.chapter_choices(db, book_id) == [{"id": ch[0], "number": 1, "title": "Counting Outcomes", "problem": None}, {"id": ch[1], "number": 2, "title": "Conditional Probability", "problem": None}]
    db.run("UPDATE chapters SET study_seconds = 30 WHERE id = ?", [ch[0]])
    assert "already been opened or studied" in ex.unit_problem(db, db.one("SELECT * FROM chapters WHERE id = ?", [ch[0]]))
    with pytest.raises(ValueError, match="opened or studied"):
        ex.create(db, book_id, "X", [ch])
    db.run("UPDATE chapters SET study_seconds = 0 WHERE id = ?", [ch[0]])
    nid = db.insert("nodes", book_id=book_id, chapter_id=ch[1], key="k", name="K", kind="concept", description="d", ord=0)
    db.insert("learner_events", node_id=nid, book_id=book_id, source="diagnostic", correct=1, ts=now_iso())
    assert "already met" in ex.unit_problem(db, db.one("SELECT * FROM chapters WHERE id = ?", [ch[1]]))
    with pytest.raises(ValueError, match="front or back matter"):
        ex.create(db, book_id, "X", [[ch[0], matter]])
    with pytest.raises(ValueError, match="not in this book"):
        ex.create(db, book_id, "X", [[ch[0], 12345]])


def test_assignment_depends_on_the_frozen_text(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    ch = chapter_ids(db, book_id)
    eid = ex.create(db, book_id, "A", [[ch[0], ch[1]]])
    seen = set()
    for text in ("one", "two", "three", "four", "five", "six", "seven", "eight"):
        db.update("experiments", eid, status="draft", prereg_md=text)
        seen.add(tuple(ex.register(db, eid)["margin"]))
    assert len(seen) == 2, "a different text gives a different draw: the text cannot be tuned to an assignment already seen"


def test_report_pairs_efficiencies_and_reads_the_kill_rule(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    # Six synthetic chapters in three pairs.
    chapters = [db.insert("chapters", book_id=book_id, number=10 + i, ord=10 + i, title=f"Unit {i}", page_start=1, page_end=1) for i in range(6)]
    eid = ex.create(db, book_id, "Full", [chapters[0:2], chapters[2:4], chapters[4:6]])
    ex.register(db, eid)
    item_ids = jdump(list(range(1, 9)))
    #                 (margin hours, score@28), (reading-only hours, score@28)
    plan = [((1.0, 0.8), (2.0, 0.8)), ((1.5, 0.9), (3.0, 0.6)), ((2.0, 0.5), (2.0, 0.75))]
    for pair, (cru, base) in zip((1, 2, 3), plan):
        for u in db.all("SELECT * FROM experiment_units WHERE experiment_id = ? AND pair_no = ?", [eid, pair]):
            hours, score = cru if u["condition"] == "margin" else base
            db.update("chapters", u["chapter_id"], study_seconds=hours * 3600, stage0_status="ready", study_completed_at=now_iso())
            for d in (1, 7, 28):
                db.insert("sealed_tests", kind="chapter", book_id=book_id, chapter_id=u["chapter_id"], label=f"+{d}d", delay_days=d, item_ids=item_ids, experiment_id=eid,
                          available_at=now_iso(), score=score if d == 28 else None, taken_at=now_iso() if d == 28 else None)  # fmt: skip
    v = ex.view(db, db.one("SELECT * FROM experiments WHERE id = ?", [eid]))
    assert [p["speedup"]["28"] for p in v["pairs"]] == [2.0, 3.0, 0.667]
    s28 = v["summary"]["by_delay"]["28"]
    assert s28["n_pairs"] == 3 and s28["speedup"] == pytest.approx((2.0 * 3.0 * (2 / 3)) ** (1 / 3), rel=1e-3)
    assert s28["ci_low"] < s28["speedup"] < s28["ci_high"]
    assert v["summary"]["by_delay"]["7"] == {"n_pairs": 0, "speedup": None, "ci_low": None, "ci_high": None}
    assert v["summary"]["kill_rule"]["status"] == "too_early"
    util.shift_clock(timedelta(weeks=9))
    try:
        v = ex.view(db, db.one("SELECT * FROM experiments WHERE id = ?", [eid]))
        assert v["summary"]["kill_rule"]["status"] == "met" and v["summary"]["kill_rule"]["weeks_elapsed"] >= 9
        # A form with too few verified items is excluded, and said to be.
        unit = db.one("SELECT chapter_id FROM experiment_units WHERE experiment_id = ? AND pair_no = 3 AND condition = 'margin'", [eid])["chapter_id"]
        db.run("UPDATE sealed_tests SET item_ids = '[1, 2, 3]' WHERE chapter_id = ? AND delay_days = 28", [unit])
        v = ex.view(db, db.one("SELECT * FROM experiments WHERE id = ?", [eid]))
        assert v["summary"]["by_delay"]["28"]["n_pairs"] == 2 and len(v["summary"]["excluded"]) == 1 and "only 3 verified" in v["summary"]["excluded"][0]
        # Withdrawn, the report is the record as it stood: study after it changes nothing.
        ex.withdraw(db, eid)
        db.run("UPDATE chapters SET study_seconds = study_seconds * 10")
        w = ex.view(db, db.one("SELECT * FROM experiments WHERE id = ?", [eid]))
        assert w["summary"]["kill_rule"]["status"] == "withdrawn" and "9.0 weeks after registration" in w["summary"]["kill_rule"]["text"]
        assert [p["speedup"]["28"] for p in w["pairs"]] == [2.0, 3.0, None] and w["summary"]["by_delay"]["28"]["n_pairs"] == 2
        assert all(len(u["tests"]) == 1 for u in w["units"]), "the tests taken before it was withdrawn"
    finally:
        util.shift_clock(None)


# ---------------------------------------------------------------- the live database's experiment


def live_shaped(path: Path) -> None:
    """A database made by schema.sql before this change, shaped as the live one was on 3 December
    2026: Perloff (book 2) with 18 prepared chapters (ids 34-51), an experiment registered on
    chapters 9-18 in five pairs (reading only: 10, 12, 14, 15, 18, which have no practice),
    chapters.condition set on every one, chapters 1-8 with one +7-day test each, 9-18 with +1,
    +7 and +28, none taken, 43 attempts, and the owner reading chapter 3."""
    con = sqlite3.connect(path)
    con.executescript((Path(__file__).parent / "fixtures" / "schema_before_withdraw.sql").read_text())
    t = "2026-11-30T12:00:00+00:00"
    con.execute("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at) VALUES (1, 'Other', 'pdf', '/o', 'a', 10, ?)", [t])
    con.execute("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at) VALUES (2, 'Microeconomics', 'pdf', '/p', 'b', 900, ?)", [t])
    baseline_numbers = {10, 12, 14, 15, 18}
    item = 0
    for n in range(1, 19):
        cid = 33 + n
        con.execute(
            "INSERT INTO chapters (id, book_id, number, ord, title, page_start, page_end, condition, stage0_status, graph_status, study_seconds) VALUES (?, 2, ?, ?, ?, ?, ?, ?, 'ready', 'ready', ?)",
            [cid, n, n, f"Chapter {n}", n * 40, n * 40 + 39, "baseline" if n in baseline_numbers else "margin", 1800.0 if n <= 3 else 0.0],
        )
        nodes = []
        for k in range(3):
            con.execute("INSERT INTO nodes (book_id, chapter_id, key, name, kind, description, ord, studied_at) VALUES (2, ?, ?, ?, 'concept', 'd', ?, ?)", [cid, f"c{n}-{k}", f"C{n}.{k}", k, t if n <= 2 else None])
            nodes.append(con.execute("SELECT last_insert_rowid()").fetchone()[0])
        for d in [7] if n <= 8 else [1, 7, 28]:
            ids = []
            for _ in range(5):
                item += 1
                con.execute(
                    "INSERT INTO items (id, book_id, chapter_id, node_id, role, kind, sealed, status, payload, form, created_at) VALUES (?, 2, ?, ?, 'sealed_test', 'numeric', 1, 'verified', '{}', ?, ?)",
                    [item, cid, nodes[0], f"+{d}d", t],
                )
                ids.append(item)
            con.execute("INSERT INTO sealed_tests (kind, book_id, chapter_id, label, delay_days, item_ids) VALUES ('chapter', 2, ?, ?, ?, ?)", [cid, f"+{d}d", d, json.dumps(ids)])
        if n not in baseline_numbers:
            for _ in range(4):
                item += 1
                con.execute("INSERT INTO items (id, book_id, chapter_id, node_id, role, kind, status, payload, created_at) VALUES (?, 2, ?, ?, 'variant', 'numeric', 'verified', '{}', ?)", [item, cid, nodes[1], t])
    con.execute(
        "INSERT INTO experiments (id, book_id, name, status, prereg_md, prereg_sha, registered_at, seed, created_at) VALUES (1, 2, 'Perloff chapters 9-18', 'registered', '# text', 'abc', ?, 42, ?)", [t, t]
    )
    for pair, (a, b) in enumerate([(9, 10), (11, 12), (13, 14), (15, 16), (17, 18)], 1):
        for n in (a, b):
            con.execute("INSERT INTO experiment_units (experiment_id, chapter_id, pair_no, condition) VALUES (1, ?, ?, ?)", [33 + n, pair, "baseline" if n in baseline_numbers else "margin"])
    con.execute("INSERT INTO sessions (id, kind, book_id, started_at) VALUES (1, 'ambient', 2, ?)", [t])
    for i in range(43):
        con.execute("INSERT INTO attempts (session_id, item_id, phase, correct, ts) VALUES (1, ?, 'answer', 1, ?)", [16 + i % 4, t])
    con.commit()
    con.close()


def test_withdrawing_the_live_experiment(env, tmp_path):
    path = tmp_path / "live.db"
    live_shaped(path)
    db = DB(path)  # the migration: new columns, every row kept
    assert {"study_seconds", "completed_at"} <= {r["name"] for r in db.all("PRAGMA table_info(experiment_units)")}
    assert "withdrawn_at" in {r["name"] for r in db.all("PRAGMA table_info(experiments)")}
    assert db.val("SELECT COUNT(*) FROM attempts") == 43 and db.val("SELECT COUNT(*) FROM sealed_tests") == 8 + 30 and db.val("SELECT COUNT(*) FROM experiment_units") == 10
    assert db.val("SELECT status FROM experiments WHERE id = 1") == "registered" and db.val("SELECT condition FROM chapters WHERE id = 43") == "baseline"
    baseline_ids = [43, 45, 47, 48, 51]
    assert ex.arms(db, 2) == {**{c: "baseline" for c in baseline_ids}, **{c: "margin" for c in (42, 44, 46, 49, 50)}}
    assert ahead.plain_chapters(db, 2) == set(baseline_ids)
    assert set(baseline_ids) <= set(scope.excluded_chapters(db, 2))
    before: dict[int, list] = {}
    for t in db.all("SELECT * FROM sealed_tests ORDER BY id"):
        before.setdefault(t["chapter_id"], []).append(t)
    n_items_before = db.val("SELECT COUNT(*) FROM items")

    out = ex.withdraw(db, 1)
    assert out["tests_deleted"] == 20 and out["results_kept"] == 0 and sorted(out["chapters"]) == list(range(42, 52))
    assert sorted(k["chapter_id"] for k in out["tests_kept"]) == list(range(42, 52)) and {k["label"] for k in out["tests_kept"]} == {"+7d"}
    exp = db.one("SELECT * FROM experiments WHERE id = 1")
    assert exp["status"] == "withdrawn" and exp["withdrawn_at"] and exp["prereg_sha"] == "abc" and exp["seed"] == 42 and exp["prereg_md"] == "# text"
    assert db.val("SELECT COUNT(*) FROM experiment_units WHERE experiment_id = 1 AND condition IS NOT NULL AND study_seconds = 0") == 10
    for cid in range(34, 52):
        tests = db.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [cid])
        assert [t["delay_days"] for t in tests] == [7], cid
        assert set(jload(tests[0]["item_ids"])) == {i for t in before[cid] for i in jload(t["item_ids"])}, "the +7 test holds every unseen question"
    assert db.val("SELECT COUNT(*) FROM sealed_tests") == 18 and db.val("SELECT COUNT(*) FROM attempts") == 43
    assert db.val("SELECT COUNT(*) FROM items") == n_items_before, "no question is deleted"

    # Idempotent.
    def snapshot():
        return (db.all("SELECT * FROM sealed_tests ORDER BY id"), dict(db.one("SELECT * FROM experiments WHERE id = 1")), db.all("SELECT * FROM experiment_units ORDER BY id"))

    snap = snapshot()
    again = ex.withdraw(db, 1)
    assert again["tests_deleted"] == 0 and again["results_kept"] == 0 and snapshot() == snap

    # The former reading-only chapters are ordinary: no arm, scheduled, placeable, and their
    # practice is written when the reading reaches them (they have no sections yet: their text is
    # cut then, as any chapter's is; tests/test_ahead.py covers a chapter like that).
    assert ex.arms(db) == {} and ahead.plain_chapters(db, 2) == set()
    assert scheduler.load_graph(db, 2).excluded == set()
    assert set(baseline_ids) <= set(scope.eligible_chapter_ids(db, 2))
    assert ahead.units_to_write(db, 43, False) and ahead.chapter_material_missing(db, 43)
    v = ex.view(db, exp)
    assert v["status"] == "withdrawn" and v["summary"]["kill_rule"]["status"] == "withdrawn" and all(u["tests"] == [] for u in v["units"])
    with pytest.raises(LookupError):
        ex.withdraw(db, 2)


def test_the_cli_withdraws(env):
    from typer.testing import CliRunner

    from margin.cli import app as cli

    _s, db, _ = env
    db.run("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at) VALUES (2, 'B', 'pdf', '/p', 'b', 9, ?)", [now_iso()])
    for cid in (1, 2):
        db.run("INSERT INTO chapters (id, book_id, number, ord, title, page_start, page_end) VALUES (?, 2, ?, ?, ?, 1, 1)", [cid, cid, cid, f"Ch {cid}"])
        for d in (1, 7, 28):
            db.run("INSERT INTO sealed_tests (kind, book_id, chapter_id, label, delay_days, item_ids) VALUES ('chapter', 2, ?, ?, ?, '[]')", [cid, f"+{d}d", d])
    db.run("INSERT INTO experiments (id, book_id, name, status, seed, created_at, registered_at) VALUES (1, 2, 'E', 'registered', 1, ?, ?)", [now_iso(), now_iso()])
    db.run("INSERT INTO experiment_units (experiment_id, chapter_id, pair_no, condition) VALUES (1, 1, 1, 'margin'), (1, 2, 1, 'baseline')")
    runner = CliRunner()
    r = runner.invoke(cli, ["experiment", "withdraw", "1"])
    assert r.exit_code == 0, r.output
    assert "withdrawn" in r.output and "unseen tests deleted: 4" in r.output and "chapter 1 +7d" in r.output
    r = runner.invoke(cli, ["experiment", "withdraw", "1"])
    assert r.exit_code == 0 and "unseen tests deleted: 0" in r.output
    assert "experiment 1: E (B, 1 pair(s)) withdrawn" in runner.invoke(cli, ["experiment", "list"]).output
    assert runner.invoke(cli, ["experiment", "withdraw", "7"]).exit_code == 1
