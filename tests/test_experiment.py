"""The self-experiment proper: pre-registration frozen before randomisation, matched pairs,
sealed forms at three delays, and the paired report."""

from __future__ import annotations

import json
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from crucible import experiment as ex
from crucible import util
from crucible.ingest.structure import add_book
from crucible.pipeline.build import run_job
from crucible.util import jdump, now_iso


@pytest.fixture
def app(env, pdf_path):
    _s, db, script = env
    book_id, _ = add_book(pdf_path)
    from crucible.api.app import create_app

    with TestClient(create_app()) as client:
        yield client, db, book_id, script
    util.shift_clock(None)


def test_bootstrap_interval_brackets_the_geometric_mean():
    ratios = [1.2, 1.8, 2.4, 1.5, 0.9, 2.0]
    lo, hi = ex.bootstrap_gm(ratios)
    assert lo < ex._gm(ratios) < hi and 0.9 <= lo and hi <= 2.4
    assert ex.bootstrap_gm([1.5]) == (None, None)


async def test_register_freezes_then_randomises_and_builds_three_delays(app):
    client, db, book_id, script = app
    ch = [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]
    assert client.get(f"/api/books/{book_id}/experiment").json() is None
    assert client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0]]]}).status_code == 422
    assert client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0], ch[0]]]}).status_code == 422
    e = client.post(f"/api/books/{book_id}/experiment", json={"name": "Pilot", "pairs": [[ch[0], ch[1]]]}).json()
    assert e["status"] == "draft" and e["seed"] is None and e["prereg_sha"] is None and all(u["condition"] is None for u in e["units"])
    assert "Counting Outcomes" in e["prereg_md"] and "1.3x" in e["prereg_md"] and e["summary"]["kill_rule"]["status"] == "not_registered"
    assert client.post(f"/api/books/{book_id}/experiment", json={"pairs": [[ch[0], ch[1]]]}).status_code == 409

    edited = client.put(f"/api/experiments/{e['id']}", json={"prereg_md": e["prereg_md"] + "\nI expect about 1.5x."}).json()
    assert edited["prereg_md"].endswith("I expect about 1.5x.")
    reg = client.post(f"/api/experiments/{e['id']}/register").json()
    assert reg["status"] == "registered" and reg["prereg_sha"] == util.sha(edited["prereg_md"]) and reg["seed"] and reg["registered_at"]
    conds = sorted(u["condition"] for u in reg["units"])
    assert conds == ["baseline", "crucible"], "one unit of the pair to each arm"
    assert client.put(f"/api/experiments/{e['id']}", json={"prereg_md": "changed my mind"}).status_code == 409
    assert client.delete(f"/api/experiments/{e['id']}").status_code == 409
    assert client.post(f"/api/experiments/{e['id']}/register").status_code == 409

    for j in reg["job_ids"]:
        await run_job(j)
    got = client.get(f"/api/experiments/{e['id']}").json()
    for u in got["units"]:
        assert u["stage0_status"] == "ready" and [t["delay_days"] for t in u["tests"]] == [1, 7, 28]
        built_as = db.val("SELECT condition FROM chapters WHERE id = ?", [u["chapter_id"]])
        assert built_as == u["condition"]
    # The three forms of a unit share no item.
    forms = [set(json.loads(r["item_ids"])) for r in db.all("SELECT item_ids FROM sealed_tests WHERE chapter_id = ? ORDER BY delay_days", [ch[0]])]
    assert not (forms[0] & forms[1]) and not (forms[1] & forms[2]) and not (forms[0] & forms[2])
    # A unit that has been touched cannot enter a later experiment.
    assert db.one("SELECT 1 FROM experiments WHERE status = 'draft'") is None
    assert client.post(f"/api/books/{book_id}/experiment", json={"pairs": [[ch[0], ch[1]]]}).status_code == 422


def test_assignment_depends_on_the_frozen_text(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    ch = [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]
    eid = ex.create(db, book_id, "A", [[ch[0], ch[1]]])
    seen = set()
    for text in ("one", "two", "three", "four", "five", "six", "seven", "eight"):
        db.update("experiments", eid, status="draft", prereg_md=text)
        seen.add(tuple(ex.register(db, eid)["crucible"]))
    assert len(seen) == 2, "a different text gives a different draw: the text cannot be tuned to an assignment already seen"


def test_report_pairs_efficiencies_and_reads_the_kill_rule(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    # Six synthetic units in three pairs.
    chapters = [db.insert("chapters", book_id=book_id, number=10 + i, ord=10 + i, title=f"Unit {i}", page_start=1, page_end=1) for i in range(6)]
    eid = ex.create(db, book_id, "Full", [chapters[0:2], chapters[2:4], chapters[4:6]])
    ex.register(db, eid)
    item_ids = jdump(list(range(1, 9)))
    #                 (crucible hours, score@28), (baseline hours, score@28)
    plan = [((1.0, 0.8), (2.0, 0.8)), ((1.5, 0.9), (3.0, 0.6)), ((2.0, 0.5), (2.0, 0.75))]
    for (pair, (cru, base)) in zip((1, 2, 3), plan):
        for u in db.all("SELECT * FROM experiment_units WHERE experiment_id = ? AND pair_no = ?", [eid, pair]):
            hours, score = cru if u["condition"] == "crucible" else base
            db.update("chapters", u["chapter_id"], study_seconds=hours * 3600, stage0_status="ready", condition=u["condition"], study_completed_at=now_iso())
            for d in (1, 7, 28):
                db.insert("sealed_tests", kind="chapter", book_id=book_id, chapter_id=u["chapter_id"], label=f"+{d}d", delay_days=d, item_ids=item_ids,
                          available_at=now_iso(), score=score if d == 28 else None, taken_at=now_iso() if d == 28 else None)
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
        unit = db.one("SELECT chapter_id FROM experiment_units WHERE experiment_id = ? AND pair_no = 3 AND condition = 'crucible'", [eid])["chapter_id"]
        db.run("UPDATE sealed_tests SET item_ids = '[1, 2, 3]' WHERE chapter_id = ? AND delay_days = 28", [unit])
        v = ex.view(db, db.one("SELECT * FROM experiments WHERE id = ?", [eid]))
        assert v["summary"]["by_delay"]["28"]["n_pairs"] == 2 and len(v["summary"]["excluded"]) == 1 and "only 3 verified" in v["summary"]["excluded"][0]
    finally:
        util.shift_clock(None)
