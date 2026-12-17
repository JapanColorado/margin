"""The book's own figures named in a question (pipeline/bookfig.py): resolved and shown with it,
or the question rejected; `margin recheck-figures` for questions written before."""

from __future__ import annotations

import pytest

from margin import llm as llm_mod
from margin.pipeline import bookfig, verify
from margin.pipeline.build import _insert_item, _problem_payload
from margin.util import jdump, jload, now_iso

from .conftest import view_item

CLIP = [50.0, 50.0, 300.0, 200.0]


def test_figures_named_and_pointed_at():
    assert bookfig.named("Use the firm in panel a of Figure 9.2. Its costs are $1.") == ["9.2"]
    assert bookfig.named("Figures 9.2 and 9.3, then Fig. 4-1 and Figure 3.11a") == ["9.2", "9.3", "4.1", "3.11"]
    assert bookfig.named("As in Figure 9.2, and again Figure 9.2.") == ["9.2"]
    assert bookfig.named("A figure of 25 dollars; Table 13.1; the figure 3 is odd.") == []
    assert bookfig.vague("the cost-inefficiency loss (area $C$ in the textbook's diagram).", False) == "textbook's diagram"
    assert bookfig.vague("Read the answer off the figure above.", False) == "the figure above"
    assert bookfig.vague("Read the answer off the figure above.", True) is None  # the question draws its own
    assert bookfig.vague("Draw the diagram with $q_1$ across; what is the area in the diagram?", False) is None
    assert bookfig.vague("A survey gives the figure stated.", False) is None
    # Only what the learner reads before answering: not the solution.
    p = {"setup_md": "Two goods.", "question_md": "Which is cheaper?", "options_md": ["A, as Figure 2.1 shows", "B"], "solution_md": "See Figure 2.9."}
    assert bookfig.named(bookfig.question_text(p)) == ["2.1"]


def _fig(i: int, label: str, crop: bool = True) -> dict:
    b = {"i": i, "type": "figure", "md": f"[{label}: A tree of outcomes.]", "page": 1, "label": label}
    if crop:
        b["figure"] = {"page": 1, "clip": CLIP}
    return b


def _para(i: int) -> dict:
    return {"i": i, "type": "para", "md": f"Paragraph {i} of the book.", "page": 1}


@pytest.fixture
def figbook(env, pdf_path):
    """The fixture book with two units in chapter 2: A has Figure 2.1 (a picture) at block 1; B
    has Figure 2.2 (a picture) at block 1 and Figure 2.3 (no picture found) at block 3. Yields
    (db, book_id, chapter row, unit A id, unit B id)."""
    from margin.ingest.structure import add_book

    _s, db, _script = env
    book_id, _ = add_book(pdf_path)
    ch = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 2", [book_id])
    ids = []
    for k, blocks in enumerate([[_para(0), _fig(1, "Figure 2.1"), _para(2), _para(3)], [_para(0), _fig(1, "Figure 2.2"), _para(2), _fig(3, "Figure 2.3", crop=False)]]):
        ids.append(
            db.insert("reader_units", book_id=book_id, chapter_id=ch["id"], ord=k, title=f"Unit {k}", page_start=1, page_end=1, n_words=40, blocks=jdump(blocks), status="text", created_at=now_iso())
        )
    return db, book_id, ch, ids[0], ids[1]


def _q(setup: str, question: str = "What is the probability that it is greater than three?") -> dict:
    return {
        "kind": "numeric", "title": "Even Then High", "setup_md": setup, "question_md": question,
        "answer": {"kind": "probability", "unit": None, "integer": False}, "options_md": None, "correct_index": None,
        "exact_py": "from fractions import Fraction\ndef exact(params):\n    return Fraction(2, 3)\n", "solution_md": "Count.",
    }  # fmt: skip


async def test_a_named_figure_is_linked_and_the_solver_sees_it(figbook):
    db, book_id, ch, _ua, ub = figbook
    figs = bookfig.BookFigures(db, book_id, ch["id"])
    rep, facts = await verify.verify_local(_q("A fair die is rolled, as in Figure 2.2, and the result is even."), figs)
    assert rep.ok and facts["book_figures"] == [{"label": "Figure 2.2", "chapter_id": ch["id"], "unit_id": ub, "block": 1}]
    assert [c["name"] for c in rep.checks if c["name"] == "book_figure"] == ["book_figure"]
    (label, png, kind), = facts["book_figure_images"]
    assert label == "Figure 2.2" and kind == "image/png" and png[:4] == b"\x89PNG"
    assert _problem_payload(_q("x"), facts)["book_figures"] == facts["book_figures"]

    # The blind solver gets the picture, and a figure that shows the answer rejects the question.
    seen: list = []
    script = llm_mod.get_llm().handler

    def handler(role, system, prompt, schema, docs):
        out = script(role, system, prompt, schema, docs)
        if role == "solver":
            seen.append((prompt, docs))
            for a in out.get("answers", []):
                a["figure_gives_answer"] = "GIVEAWAY" in prompt
        return out

    llm_mod.set_llm(llm_mod.FakeLLM(handler))
    (rep, facts), = await verify.verify_problems(llm_mod.get_llm(), [_q("A fair die is rolled, as in Figure 2.2, and the result is even.")], solver_model="m", figs=figs)
    assert rep.ok
    prompt, docs = seen[-1]
    assert "Figure 2.2 (image 1)" in prompt and len(docs) == 1 and docs[0].media_type == "image/png"
    (rep, _), = await verify.verify_problems(llm_mod.get_llm(), [_q("A fair die is rolled, as in Figure 2.2 (GIVEAWAY), and the result is even.")], solver_model="m", figs=figs)
    assert not rep.ok and "book_figure" in rep.failures()
    # A question that names no figure is untouched by the check.
    rep, facts = await verify.verify_local(_q("A fair die is rolled and the result is even."), figs)
    assert rep.ok and "book_figures" not in facts and all(c["name"] != "book_figure" for c in rep.checks)


async def test_a_figure_the_learner_would_not_see_rejects_the_question(figbook):
    db, book_id, ch, _ua, _ub = figbook
    figs = bookfig.BookFigures(db, book_id, ch["id"])
    for setup, why in [
        ("A fair die, as in Figure 2.3, is rolled and the result is even.", "no picture"),  # found, but no picture of it
        ("A fair die, as in Figure 7.7, is rolled and the result is even.", "not among the book's figures"),
        ("A fair die (the textbook's diagram) is rolled and the result is even.", "does not see"),  # pointed at without its number
    ]:
        rep, facts = await verify.verify_local(_q(setup), figs)
        assert not rep.ok and why in rep.failures() and "book_figures" not in facts, (setup, rep.failures())
    # Without the book's figures (cards) there is no such check.
    rep, _ = await verify.verify_local(_q("A fair die, as in Figure 7.7, is rolled and the result is even."))
    assert rep.ok


def test_reader_stops_lean_on_what_was_just_read(figbook):
    db, book_id, ch, ua, ub = figbook
    figs = bookfig.BookFigures(db, book_id, ch["id"])
    q = lambda s: {"setup_md": s, "question_md": "How many?"}  # noqa: E731
    # In its own unit, before the stop: no link, and the solver sees it.
    links, shown, problem = figs.check(q("Use Figure 2.1."), at=(ua, 2))
    assert problem is None and links == [] and [f.label for f in shown] == ["Figure 2.1"]
    links, shown, problem = figs.check(q("Use the figure above."), at=(ua, 2))
    assert problem is None and links == [] and [f.label for f in shown] == ["Figure 2.1"]
    # In another unit of the book: linked.
    links, _, problem = figs.check(q("Use Figure 2.2."), at=(ua, 2))
    assert problem is None and links == [{"label": "Figure 2.2", "chapter_id": ch["id"], "unit_id": ub, "block": 1}]
    # Later in its own unit: not read yet.
    links, _, problem = figs.check(q("Use Figure 2.2."), at=(ub, 0))
    assert links == [] and "not read it yet" in problem
    # Pointed at with no figure read: rejected; a figure without a picture, read past: fine.
    assert "does not see" in figs.check(q("Use the figure above."), at=(ub, 0))[2]
    assert figs.check(q("Use Figure 2.3."), at=(ub, 3))[2] is None


def test_item_view_shows_the_figure_and_finds_it_again(figbook):
    from fastapi.testclient import TestClient

    from margin.api.app import create_app

    db, _book_id, ch, _ua, ub = figbook
    link = {"label": "Figure 2.2", "chapter_id": ch["id"], "unit_id": ub, "block": 1}
    with db.tx() as con:
        item = _insert_item(con, None, "variant", "numeric", "generated", 0, True, {**_q("As in Figure 2.2."), "book_figures": [link]}, 2 / 3, None, {}, chapter=ch)
    with TestClient(create_app()) as client:
        v = view_item(item)
        assert v["book_figures"] == [{"unit_id": ub, "block": 1, "label": "Figure 2.2"}]
        r = client.get(f"/api/reader/units/{ub}/figures/1")
        assert r.content[:4] == b"\x89PNG" and r.headers["cache-control"] == "no-cache"
        # Asked again: unchanged costs a 304; placed again (a new crop) sends the new picture.
        assert client.get(f"/api/reader/units/{ub}/figures/1", headers={"If-None-Match": r.headers["etag"]}).status_code == 304
        blocks = jload(db.val("SELECT blocks FROM reader_units WHERE id = ?", [ub]), [])
        fig = next(b for b in blocks if b["i"] == 1)
        fig["figure"]["clip"] = [c + 1 for c in fig["figure"]["clip"]]
        db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [jdump(blocks), ub])
        again = client.get(f"/api/reader/units/{ub}/figures/1", headers={"If-None-Match": r.headers["etag"]})
        assert again.status_code == 200 and again.headers["etag"] != r.headers["etag"]
        # The units were written again since: found by its label.
        db.run("UPDATE items SET payload = json_set(payload, '$.book_figures[0].unit_id', 99999) WHERE id = ?", [item])
        assert view_item(item)["book_figures"] == [{"unit_id": ub, "block": 1, "label": "Figure 2.2"}]
        # Gone from the book: left out, the question still served.
        db.run("UPDATE reader_units SET blocks = '[]' WHERE id = ?", [ub])
        assert view_item(item)["book_figures"] == []


def test_recheck_links_retires_and_reports(figbook):
    db, book_id, ch, ua, ub = figbook

    def add(role: str, setup: str, sealed: int = 0, **extra) -> int:
        with db.tx() as con:
            return _insert_item(con, None, role, "numeric", "generated", sealed, True, {**_q(setup), **extra}, 2 / 3, None, {}, chapter=ch)

    linked = add("variant", "As in Figure 2.2.")
    vague = add("variant", "Area C in the textbook's diagram.")
    sealed = add("sealed_test", "As in Figure 7.7.", sealed=1)
    plain = add("variant", "No figure at all.")
    here = add("reader", "As in Figure 2.1.")
    later = add("reader", "As in Figure 2.2.")
    answered = add("reader", "As in Figure 2.3.")
    for k, (item, unit, after) in enumerate([(here, ua, 2), (later, ub, 0), (answered, ub, 0)]):
        db.insert("reader_stops", unit_id=unit, ord=k, kind="recall", after_block=after, item_id=item)
    sid = db.insert("sessions", kind="ambient", started_at=now_iso())
    db.insert("attempts", session_id=sid, item_id=answered, phase="answer", correct=0, ts=now_iso())

    def state():
        return {r["id"]: (r["status"], jload(r["payload"], {}).get("book_figures")) for r in db.all("SELECT id, status, payload FROM items WHERE book_id = ?", [book_id])}

    before = state()
    dry = bookfig.recheck(db, book_id, apply=False)
    assert state() == before
    assert {a["item_id"]: a["action"] for a in dry} == {linked: "link", vague: "retire", sealed: "report", later: "retire", answered: "report"}
    assert plain not in {a["item_id"] for a in dry} and here not in {a["item_id"] for a in dry}

    done = bookfig.recheck(db, book_id, apply=True)
    assert [(a["item_id"], a["action"]) for a in done] == [(a["item_id"], a["action"]) for a in dry]
    after = state()
    assert after[linked] == ("verified", [{"label": "Figure 2.2", "chapter_id": ch["id"], "unit_id": ub, "block": 1}])
    assert after[vague][0] == "retired" and after[later][0] == "retired"
    assert after[sealed] == ("verified", None) and after[answered] == ("verified", None) and after[here] == ("verified", None)
    assert db.val("SELECT COUNT(*) FROM reader_stops WHERE item_id = ?", [later]) == 0
    assert db.val("SELECT COUNT(*) FROM reader_stops WHERE item_id IN (?, ?)", [here, answered]) == 2
    # Again: nothing left to do but the reports.
    assert {a["item_id"]: a["action"] for a in bookfig.recheck(db, book_id, apply=True)} == {sealed: "report", answered: "report"}
    assert state() == after
