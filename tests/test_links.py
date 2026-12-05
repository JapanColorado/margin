"""Links between chapters: every job that maps a chapter's concepts links it to the chapters
before it (pipeline/build.py::link_chapters, linking_plan), in whatever order the chapters are
mapped, and `margin build links` links what an older job left unlinked."""

from __future__ import annotations

import asyncio

import pytest

from margin.ingest.structure import add_book
from margin.jobs import create_job
from margin.pipeline.build import linking_plan, run_job
from margin.util import now_iso


def chapter_ids(db, book_id: int) -> tuple[int, int]:
    rows = db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    return rows[0]["id"], rows[1]["id"]


def cross_links(db, book_id: int) -> set[tuple]:
    """The links between chapters, by chapter number and concept key (ids depend on the order)."""
    rows = db.all(
        """SELECT ca.number AS a_ch, a.key AS a_key, cb.number AS b_ch, b.key AS b_key, e.type FROM edges e
           JOIN nodes a ON a.id = e.src JOIN nodes b ON b.id = e.dst JOIN chapters ca ON ca.id = a.chapter_id JOIN chapters cb ON cb.id = b.chapter_id
           WHERE e.book_id = ? AND e.status = 'active' AND a.chapter_id != b.chapter_id""",
        [book_id],
    )
    return {(r["a_ch"], r["a_key"], r["b_ch"], r["b_key"], r["type"]) for r in rows}


def reconcile_prompts(llm_calls: list) -> list[str]:
    return [p for role, p in llm_calls if role == "cartographer" and "## Earlier components" in p]


EXPECTED = {(1, "k0", 2, "k0", "prerequisite")}  # the scripted model links the first earlier concept to the first of the chapter


async def test_a_chapter_job_links_its_chapter_before_writing_its_material(env, pdf_path):
    _s, db, script = env
    book_id, _ = add_book(pdf_path)
    ch1, ch2 = chapter_ids(db, book_id)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[ch1]))
    assert db.kv_get(f"reconciled:{book_id}") == [ch1] and ("cartographer", "reconcile") not in script.calls  # nothing before chapter 1

    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch2]))
    assert db.kv_get(f"reconciled:{book_id}") == [ch1, ch2]
    assert cross_links(db, book_id) == EXPECTED
    assert script.calls.count(("cartographer", "reconcile")) == 1
    linked = script.calls.index(("cartographer", "reconcile"))
    assert linked < script.calls.index(("smith", "concept")), "linked before its practice is written"


@pytest.mark.parametrize("order", ["in order", "out of order"])
async def test_the_links_are_the_same_whatever_order_the_chapters_are_mapped_in(env, pdf_path, order):
    from margin import llm as llm_mod

    _s, db, script = env
    book_id, _ = add_book(pdf_path)
    ch1, ch2 = chapter_ids(db, book_id)
    first, second = (ch1, ch2) if order == "in order" else (ch2, ch1)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[first]))
    if order == "out of order":
        # Chapter 2 is mapped before chapter 1: it waits for it rather than being linked to nothing.
        plan = linking_plan(db, book_id)
        assert plan["ready"] == [] and [(c["id"], why) for c, why in plan["waiting"]] == [(ch2, "chapter 1 is not mapped yet")]
        assert db.kv_get(f"reconciled:{book_id}", []) == [] and cross_links(db, book_id) == set()
    await run_job(create_job(db, "graph", book_id, chapter_ids=[second]))
    assert db.kv_get(f"reconciled:{book_id}") == [ch1, ch2]
    assert cross_links(db, book_id) == EXPECTED
    assert script.calls.count(("cartographer", "reconcile")) == 1
    # Chapter 2 was asked about every concept of chapter 1.
    (prompt,) = reconcile_prompts(llm_mod.get_llm().calls)
    for n in db.all("SELECT * FROM nodes WHERE chapter_id = ?", [ch1]):
        assert f"- {n['id']} [ch 1] {n['name']}" in prompt
    assert linking_plan(db, book_id) == {"ready": [], "waiting": []}


async def test_a_running_experiment_keeps_its_chapters_unlinked_until_it_ends(env, pdf_path):
    _s, db, script = env
    book_id, _ = add_book(pdf_path)
    ch1, ch2 = chapter_ids(db, book_id)
    eid = db.insert("experiments", book_id=book_id, name="E", status="registered", prereg_md="#", prereg_sha="x", registered_at=now_iso(), seed=1, created_at=now_iso())
    db.insert("experiment_units", experiment_id=eid, chapter_id=ch2, pair_no=1, condition="margin")
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    assert db.kv_get(f"reconciled:{book_id}") == [ch1] and cross_links(db, book_id) == set()
    assert [why for _c, why in linking_plan(db, book_id)["waiting"]] == ["a self-experiment is running"]
    assert [c["id"] for c, _n in linking_plan(db, book_id, during_experiment=True)["ready"]] == [ch2]

    db.update("experiments", eid, status="withdrawn", withdrawn_at=now_iso())
    await run_job(create_job(db, "graph", book_id, link_only=True))
    assert cross_links(db, book_id) == EXPECTED and script.calls.count(("cartographer", "reconcile")) == 1


async def test_a_read_only_book_is_not_linked(env, pdf_path):
    _s, db, _ = env
    book_id, _ = add_book(pdf_path)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    db.kv_set(f"reconciled:{book_id}", [])
    db.update("books", book_id, mode="read")
    assert linking_plan(db, book_id) == {"ready": [], "waiting": []}


def test_the_links_command_dry_run_then_real_run_then_nothing(env, pdf_path):
    """An older book: both chapters mapped, chapter 2 never linked (as a job that found concepts
    without linking left it). The dry run lists it and the calls; the real run links it; a second
    run asks the model nothing."""
    from typer.testing import CliRunner

    from margin import llm as llm_mod
    from margin.cli import app as cli

    _s, db, script = env
    book_id, _ = add_book(pdf_path)
    ch1, ch2 = chapter_ids(db, book_id)
    asyncio.run(run_job(create_job(db, "graph", book_id, chapter_ids=[])))
    db.kv_set(f"reconciled:{book_id}", [ch1])
    db.run("DELETE FROM edges WHERE book_id = ? AND src IN (SELECT id FROM nodes WHERE chapter_id = ?) AND dst IN (SELECT id FROM nodes WHERE chapter_id = ?)", [book_id, ch1, ch2])
    assert cross_links(db, book_id) == set()
    asked = len(llm_mod.get_llm().calls)
    runner = CliRunner()

    r = runner.invoke(cli, ["build", "links", str(book_id), "--dry-run"])
    assert r.exit_code == 0, r.output
    assert "Would link 1 chapter(s)" in r.output and "1 model call(s)" in r.output and "2. Conditional Probability" in r.output
    assert len(llm_mod.get_llm().calls) == asked and db.kv_get(f"reconciled:{book_id}") == [ch1]

    r = runner.invoke(cli, ["build", "links", str(book_id)])
    assert r.exit_code == 0, r.output
    assert db.kv_get(f"reconciled:{book_id}") == [ch1, ch2] and cross_links(db, book_id) == EXPECTED
    assert len(llm_mod.get_llm().calls) == asked + 1 and script.calls.count(("cartographer", "reconcile")) == 2

    r = runner.invoke(cli, ["build", "links", str(book_id)])
    assert r.exit_code == 0 and "Nothing to link" in r.output
    assert len(llm_mod.get_llm().calls) == asked + 1
    assert db.val("SELECT COUNT(*) FROM jobs WHERE book_id = ? AND kind = 'graph'", [book_id]) == 2  # the second run started no job
