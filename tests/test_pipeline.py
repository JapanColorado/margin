"""The ingestion pipeline end to end, offline, against the scripted model."""

from __future__ import annotations

import json
import re

import pymupdf

from margin.ingest import epub as epub_mod
from margin.ingest import pdf as pdf_mod
from margin.ingest.structure import add_book
from margin.jobs import JobRunner, create_job
from margin.llm import BudgetExceeded, RateLimited
from margin.pipeline import graphops
from margin.pipeline.build import Builder, JobCtx, run_job

from .conftest import Scripted, build_chapter, make_pdf


def test_pdf_structure_from_bookmarks(env, pdf_path):
    _, db, _ = env
    book_id, needs_model = add_book(pdf_path)
    assert not needs_model
    chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    assert [(c["number"], c["title"], c["page_start"], c["page_end"]) for c in chapters] == [(1, "Counting Outcomes", 1, 1), (2, "Conditional Probability", 2, 2)]
    assert db.val("SELECT COUNT(*) FROM pages WHERE book_id = ?", [book_id]) == 2
    assert add_book(pdf_path)[0] == book_id  # same file, same book

    # A database moved to another machine: adding the file again re-links it, keeping the book.
    import os

    old_path = db.val("SELECT source_path FROM books WHERE id = ?", [book_id])
    os.unlink(old_path)
    db.update("books", book_id, source_path="/somewhere/else/book.pdf")
    assert add_book(pdf_path)[0] == book_id
    new_path = db.val("SELECT source_path FROM books WHERE id = ?", [book_id])
    assert os.path.exists(new_path) and db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [book_id]) == 2


def test_a_fuller_copy_of_the_same_book_is_relinked_and_a_lookalike_is_not(env, pdf_path, tmp_path):
    """The library holds an excerpt; the whole book arrives as a different file. Same pages in
    the same places: the book is kept, with what was built for it, and grows."""
    import os

    _, db, _ = env
    doc = pymupdf.open(str(pdf_path))
    toc = doc.get_toc()
    doc.select([0])
    doc.set_toc([[lvl, title, page if page == 1 else -1] for lvl, title, page in toc])  # bookmarks past the cut dangle
    excerpt = tmp_path / "excerpt.pdf"
    doc.save(str(excerpt))
    doc.close()

    book_id, _ = add_book(excerpt)
    assert db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [book_id]) == 1
    chapter_id = db.val("SELECT id FROM chapters WHERE book_id = ?", [book_id])
    db.run("UPDATE pages SET markdown = 'transcribed once', source = 'model' WHERE book_id = ? AND page_no = 1", [book_id])
    old_copy = db.val("SELECT source_path FROM books WHERE id = ?", [book_id])

    assert add_book(pdf_path) == (book_id, False)
    assert db.val("SELECT COUNT(*) FROM books") == 1
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    assert book["n_pages"] == 2 and os.path.exists(book["source_path"]) and not os.path.exists(old_copy)
    chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    assert [(c["id"] == chapter_id, c["number"], c["title"], c["page_start"]) for c in chapters] == [(True, 1, "Counting Outcomes", 1), (False, 2, "Conditional Probability", 2)]
    pages = db.all("SELECT * FROM pages WHERE book_id = ? ORDER BY page_no", [book_id])
    assert [pg["markdown"] for pg in pages] == ["transcribed once", None]  # stored work kept, new page added
    assert any("Re-linked" in n for n in db.kv_get(f"book_notes:{book_id}", []))
    assert add_book(pdf_path) == (book_id, False)  # and from now on it is simply the same file

    # Same bookmarks, different pages: another book, not another copy.
    other = pymupdf.open()
    for i in range(2):
        other.new_page().insert_textbox(pymupdf.Rect(72, 72, 520, 700), " ".join(f"unrelated{i}word{k}" for k in range(120)), fontsize=10)
    other.set_toc(toc)
    other.save(str(tmp_path / "lookalike.pdf"))
    other.close()
    assert add_book(tmp_path / "lookalike.pdf")[0] != book_id


async def test_pdf_without_bookmarks_uses_the_model(env, tmp_path):
    _, db, script = env
    book_id, needs_model = add_book(make_pdf(tmp_path / "plain.pdf", bookmarks=False))
    assert needs_model
    job = create_job(db, "structure", book_id)
    await run_job(job)
    assert [c["title"] for c in db.all("SELECT title FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])] == ["Counting Outcomes", "Conditional Probability"]
    assert ("structure", "structure") in script.calls


def test_page_needs_model_detects_maths(tmp_path):
    doc = pymupdf.open()
    plain = doc.new_page()
    plain.insert_textbox(pymupdf.Rect(72, 72, 520, 400), "Plain prose about chance. " * 30, fontsize=10)
    maths = doc.new_page()
    maths.insert_textbox(pymupdf.Rect(72, 72, 520, 400), "Then Pr(A | B) = Pr(A & B) / Pr(B) = x_1^2, as the rule says in words. " * 6, fontsize=10)
    blank = doc.new_page()
    blank.insert_text((72, 72), "7")
    assert not pdf_mod.page_needs_model(doc, 1)
    assert pdf_mod.page_needs_model(doc, 2)
    assert not pdf_mod.page_needs_model(doc, 3)


def test_epub_structure_and_maths(env, epub_path):
    _, db, _ = env
    info = epub_mod.read_epub(epub_path)
    assert [(c.number, c.title) for c in info.chapters] == [(1, "Counting Outcomes"), (2, "Conditional Probability")]
    md = info.docs[1].markdown
    assert md.startswith("# 2 Conditional Probability") and "## 2.2 Independence" in md
    assert r"$\Pr(A \mid B) = \frac{\Pr(A \& B)}{\Pr(B)}$" in md  # TeX annotation used verbatim
    assert r"$\frac{1}{6}$" in md  # bare MathML converted
    book_id, needs_model = add_book(epub_path)
    assert not needs_model and db.val("SELECT format FROM books WHERE id = ?", [book_id]) == "epub"
    assert db.val("SELECT COUNT(*) FROM pages WHERE book_id = ? AND markdown IS NOT NULL", [book_id]) == 2


def test_local_cleanup_drops_headers_and_footers_that_change(tmp_path):
    """A footer with the page number and the chapter or section title is on too few pages to be
    found by counting over the book: it is found by its place on the page."""
    import pymupdf

    from margin.ingest import transcribe as tr

    WORDS = ["Scarcity", "Budgets", "Tradeoffs", "Margins", "Sunk costs", "Frontiers", "Efficiency", "Growth", "Advantage", "Critics", "Models", "Values"]
    doc = pymupdf.open()
    sections = ["2.1 How Individuals Choose", "2.1 How Individuals Choose", "2.2 The Frontier", "2.2 The Frontier", "2.3 Objections", "2.3 Objections"]
    for i in range(12):
        page = doc.new_page()
        no = 30 + i
        if no % 2 == 0:  # left-hand page: number, then the chapter
            page.insert_text((72, 800), str(no), fontsize=8)
            page.insert_text((110, 800), "2 • Choice in a World of Scarcity", fontsize=8)
        else:  # right-hand page: the section, then the number
            page.insert_text((300, 800), f"{sections[i // 2]}", fontsize=8)
            page.insert_text((520, 800), str(no), fontsize=8)
        page.insert_text((72, 40), "Access for free at example.org", fontsize=8)
        top = {3: "Example 2.5", 4: "Example 2.6", 6: "7 .", 8: "21 ."}.get(i)
        if top:
            page.insert_text((72, 90), top, fontsize=10)
        page.insert_textbox(pymupdf.Rect(72, 110, 520, 400), f"{WORDS[i]} is what this page is about: scarcity forces a choice.", fontsize=10)
        if i in (9, 10):  # an exercise list that runs to the foot of two pages
            page.insert_text((72, 770), f"{4 + i} . Explain why {'the frontier bows outward' if i == 9 else 'a sunk cost is ignored'}.", fontsize=10)
    f = tr.Furniture(doc)
    running = tr.running_lines(doc)
    pages = [tr.clean_local_page(doc, p, running, 10.0, f) for p in range(1, 13)]
    text = "\n".join(pages)
    assert "Choice in a World of Scarcity" not in text and "The Frontier" not in text and "Objections" not in text
    assert "How Individuals Choose" not in text and "Access for free" not in text
    assert not re.search(r"\b(3\d|4[01])\b", text), text  # no page number survives
    for p in range(12):
        assert f"{WORDS[p]} is what this page is about" in pages[p]
    # What opens or closes a page but is content stays.
    assert "Example 2.5" in pages[3] and "Example 2.6" in pages[4]
    assert "7 ." in pages[6] and "21 ." in pages[8]
    assert "13 . Explain why" in pages[9] and "14 . Explain why" in pages[10]


async def test_chapter_material_is_verified_repaired_and_sealed(env, pdf_path):
    """A chapter's material as preparing just ahead writes it (tests/conftest.py::build_chapter
    runs the same steps for the whole chapter at once)."""
    s, db, script = env
    book_id, _ = add_book(pdf_path)
    ch = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 2", [book_id])
    job = await build_chapter(db, ch["id"])

    ch = db.one("SELECT * FROM chapters WHERE id = ?", [ch["id"]])
    assert ch["stage0_status"] == "ready"

    # Text was cleaned locally (transcribe = none): running head and page number are gone.
    text = "\n".join(r["text"] for r in db.all("SELECT text FROM chunks WHERE chapter_id = ? ORDER BY ord", [ch["id"]]))
    assert "A Tiny Book of Chance" not in text and "Conditioning by Counting" in text
    assert db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ? AND kind = 'exercises'", [ch["id"]]) >= 1

    # The component with no verifiable citation was dropped; the cycle edge was broken.
    nodes = db.all("SELECT * FROM nodes WHERE chapter_id = ? ORDER BY ord", [ch["id"]])
    assert [n["key"] for n in nodes] == ["k0", "k1", "k2"]
    prereq = graphops.prerequisite_pairs(db, book_id)
    assert len(prereq) == 2 and graphops.find_cycle(prereq) is None

    # Every concept has three verified variants, checked two ways (exact code and the blind solver),
    # no simulation and no prediction scenario, and its tempting wrong answer on one of them.
    for n in nodes:
        assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'prediction'", [n["id"]]) == 0
        variants = db.all("SELECT * FROM items WHERE node_id = ? AND role = 'variant' AND source != 'textbook_exercise' ORDER BY id", [n["id"]])
        assert len(variants) == 3 and all(v["status"] == "verified" for v in variants)
        for v in variants:
            assert [c["name"] for c in json.loads(v["verification"])["checks"]] == ["exact", "independent_solver"]
            assert "sim_js" not in json.loads(v["payload"])
        mis = json.loads(db.val("SELECT misconception FROM nodes WHERE id = ?", [n["id"]]))
        assert mis["value"] == 0.5 and mis["item_id"] == variants[1]["id"] and mis["why_md"].startswith("If you take the two coins")
        # A learner who gives that answer is told why it is wrong.
        assert {"value": 0.5, "why_md": mis["why_md"]} in json.loads(variants[1]["payload"])["mistakes"]

    # The first concept's first draft had a wrong answer; the verifier caught it and a repair fixed it.
    assert script.calls.count(("smith", "repair")) == 1
    first = db.one("SELECT verification FROM items WHERE node_id = ? AND role = 'variant' ORDER BY id LIMIT 1", [nodes[0]["id"]])
    assert json.loads(first["verification"])["repaired"] is True
    assert db.val("SELECT COUNT(*) FROM items WHERE status = 'rejected'") == 0

    # Sealed bank: held-out textbook exercises + one far-transfer item per concept; no test of the
    # chapter's own (one spans the chapters read: learner/unseen.py).
    sealed = db.all("SELECT * FROM items WHERE chapter_id = ? AND role = 'sealed_test'", [ch["id"]])
    assert all(i["sealed"] == 1 and i["status"] == "verified" for i in sealed)
    assert {i["source"] for i in sealed} == {"textbook_exercise", "far_transfer"}
    assert db.val("SELECT COUNT(*) FROM sealed_tests", [], 0) == 0 and db.kv_get(f"sealed_built:{ch['id']}") is True
    # The exercises not held out became practice in their concepts' pools, never one held out.
    held = {json.loads(i["payload"]).get("exercise_label") for i in sealed if i["source"] == "textbook_exercise"}
    practice = db.all("SELECT * FROM items WHERE chapter_id = ? AND role = 'variant' AND source = 'textbook_exercise'", [ch["id"]])
    labels = {json.loads(i["payload"])["exercise_label"] for i in practice}
    assert practice and all(i["sealed"] == 0 and i["status"] == "verified" for i in practice) and not labels & held, (labels, held)

    # Placement questions come with the chapter: a placement item and its sealed check per concept.
    assert script.calls.count(("smith", "diagnostic")) == 1
    for n in nodes:
        roles = [r["role"] for r in db.all("SELECT role FROM items WHERE node_id = ? AND role IN ('diagnostic', 'sealed_check') AND status = 'verified' ORDER BY id", [n["id"]])]
        assert roles == ["diagnostic", "sealed_check"], roles
    assert "placement questions for 3 of 3 concept(s)" in db.val("SELECT log FROM jobs WHERE id = ?", [job])

    # Running it again does nothing new: every step is idempotent.
    n_calls = len(script.calls)
    await build_chapter(db, ch["id"])
    assert len(script.calls) == n_calls


async def test_wrong_item_that_cannot_be_repaired_is_rejected(env, pdf_path):
    _, db, script = env
    from . import conftest

    real = conftest.Scripted.__call__

    def stubborn(self, role, system, prompt, schema, docs):
        if role == "smith" and "The verifier rejected" in prompt:
            self.calls.append((role, "repair"))
            return {"variants": [conftest.GOOD_A, conftest.GOOD_B, conftest.BAD], "misconception": conftest.MISCONCEPTION}  # still wrong
        return real(self, role, system, prompt, schema, docs)

    conftest.Scripted.__call__ = stubborn
    try:
        book_id, _ = add_book(pdf_path)
        ch = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 1", [book_id])
        await build_chapter(db, ch["id"])
    finally:
        conftest.Scripted.__call__ = real
    rejected = db.all("SELECT * FROM items WHERE status = 'rejected' AND role != 'reader'")  # (the scripted solver also trips on one reader question in this chapter)
    assert len(rejected) == 1 and rejected[0]["role"] == "variant"
    failed = [c for c in json.loads(rejected[0]["verification"])["checks"] if not c["ok"]]
    assert [c["name"] for c in failed] == ["independent_solver"] and "got 0.25" in failed[0]["detail"]
    # The rest of that concept still shipped.
    assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND status = 'verified' AND role = 'variant'", [rejected[0]["node_id"]]) == 2


async def test_turned_down_placement_questions_are_retried_then_left_alone(env, pdf_path):
    _, db, script = env
    from . import conftest

    book_id, _ = add_book(pdf_path)
    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    await run_job(create_job(db, "graph", book_id, chapter_ids=[ch1]))
    real = conftest.Scripted.__call__

    def wrong(self, role, system, prompt, schema, docs):
        if role == "smith" and "placement-test items" in prompt:
            self.calls.append((role, "diagnostic"))
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt, re.M)
            return {"items": [{"node": k, "problem": conftest.BAD} for k in keys for _ in range(2)]}
        return real(self, role, system, prompt, schema, docs)

    nodes = db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch1])
    rejected = lambda: {db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'rejected'", [n["id"]]) for n in nodes}  # noqa: E731
    conftest.Scripted.__call__ = wrong
    try:
        await run_job(create_job(db, "diagnostic_bank", book_id))
        assert script.calls.count(("smith", "diagnostic")) == 1 and rejected() == {2}
        # Every item turned down: the next run tries again (2 per concept, so up to 4 turned down) ...
        await run_job(create_job(db, "diagnostic_bank", book_id))
        assert script.calls.count(("smith", "diagnostic")) == 2 and rejected() == {4}
        # ... and then leaves those concepts alone, so reruns cannot keep spending model calls.
        await run_job(create_job(db, "diagnostic_bank", book_id))
        assert script.calls.count(("smith", "diagnostic")) == 2
    finally:
        conftest.Scripted.__call__ = real
    await run_job(create_job(db, "diagnostic_bank", book_id))
    assert script.calls.count(("smith", "diagnostic")) == 2
    assert db.val("SELECT COUNT(*) FROM items WHERE role = 'diagnostic' AND status = 'verified'") == 0


async def test_concepts_asked_of_a_chapter_scale_with_its_length(env, pdf_path, monkeypatch):
    """The Cartographer is asked for one concept per `words_per_concept` words of a chapter's
    reading, aiming at 1 at least (never padded to a fixed count): the fixture's chapters are
    short, so 1 each."""
    _, db, _ = env
    asked: list[int] = []
    real = Scripted.__call__

    def spy(self, role, system, prompt, schema, docs):
        m = re.search(r"Aim for about (\d+) components", prompt)
        if role == "cartographer" and m:
            asked.append(int(m.group(1)))
        return real(self, role, system, prompt, schema, docs)

    monkeypatch.setattr(Scripted, "__call__", spy)
    book_id, _ = add_book(pdf_path)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    assert asked == [1, 1]


async def test_a_chapter_that_develops_nothing_gets_no_concepts_and_no_questions(env, pdf_path, monkeypatch):
    """An introduction the Cartographer finds no concepts in is mapped (not tried again), and
    nothing is written for it: no practice pool, and its sections need no stop."""
    from margin.learner import ahead

    _, db, script = env
    real = Scripted.__call__

    def intro(self, role, system, prompt, schema, docs):
        if role == "cartographer" and "Extract the knowledge components" in prompt and "Counting Outcomes" in system:
            assert "has no components: return an empty `nodes` list" in prompt
            self.calls.append((role, "extract"))
            return {"nodes": [], "edges": []}
        return real(self, role, system, prompt, schema, docs)

    monkeypatch.setattr(Scripted, "__call__", intro)
    book_id, _ = add_book(pdf_path)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    ch1 = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    assert ch1["graph_status"] == "ready" and not db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [ch1["id"]])
    assert not ahead.nodes_to_extract(db, ch1["id"])
    b = Builder(JobCtx(db, None), db)
    assert await b.prepare_chapter_text(ch1["id"])
    units = [r["id"] for r in db.all("SELECT id FROM reader_units WHERE chapter_id = ?", [ch1["id"]])]
    assert ahead.pools_needed(db, book_id, units) == []
    assert script.calls.count(("cartographer", "extract")) == 2, "one per chapter, not asked again"


async def test_the_author_may_decline_to_practise_a_concept(env, pdf_path, monkeypatch):
    """A concept the chapter only previews: the concept task declines it, the reason is kept,
    and nothing more is written for it (no pool, review stock or placement question), while the
    chapter's other concepts are built as before."""
    from margin.learner import ahead, scheduler
    from margin.pipeline.build import placement_need

    _, db, script = env
    script.break_first_concept = False
    real = Scripted.__call__
    why = "The chapter only previews this; it is developed later."

    def decline(self, role, system, prompt, schema, docs):
        if role == "smith" and "Build the practice material" in prompt and "Component: Idea 0 " in prompt:
            assert "`declined`" in prompt
            self.calls.append((role, "declined"))
            return {"declined": why, "variants": [], "misconception": None}
        return real(self, role, system, prompt, schema, docs)

    monkeypatch.setattr(Scripted, "__call__", decline)
    book_id, _ = add_book(pdf_path)
    ch2 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])["id"]
    await build_chapter(db, ch2)
    nodes = db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [ch2])
    gone, kept = nodes[0], nodes[1:]
    assert gone["name"].startswith("Idea 0") and gone["practice_declined"] == why
    # Only model-written practice is declined: the book's own exercises on it stay practice, and
    # the stops on it stay with the reading.
    assert not db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND source != 'textbook_exercise' AND role != 'reader'", [gone["id"]]), "no problem, placement or unseen-test question"
    assert kept and all(db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n["id"]]) for n in kept)
    assert placement_need(db, gone["id"], 2) is None

    # Read: still not a pool to write, nor review stock to keep.
    db.run("UPDATE nodes SET studied_at = '2026-12-01T00:00:00+00:00' WHERE chapter_id = ?", [ch2])
    units = [r["id"] for r in db.all("SELECT id FROM reader_units WHERE chapter_id = ?", [ch2])]
    assert gone["id"] not in ahead.pools_needed(db, book_id, units)
    assert gone["id"] not in scheduler.stock_needs(db, book_id)["review"]
    b = Builder(JobCtx(db, None), db)
    _ch, _b, system, chunk_text = b.chapter_context(ch2)
    n_calls = len(script.calls)
    assert await b.build_concept(gone["id"], system, chunk_text) == {"skipped": True}
    assert await b.build_review_stock(ch2, [gone["id"]]) == {"variants": 0, "free": 0}
    assert len(script.calls) == n_calls, "no model call for a declined concept"


async def test_a_concept_declined_on_repair_is_declined_only_when_nothing_passed(env, pdf_path, monkeypatch):
    """When every first-draft problem is rejected and the repair round declines, the concept is
    declined; when some passed, those are kept and the decline is ignored."""
    from .conftest import BAD, GOOD_A

    _, db, script = env
    script.break_first_concept = False
    real = Scripted.__call__
    first: dict[str, list] = {"Idea 0": [BAD], "Idea 1": [GOOD_A, BAD]}

    def smith(self, role, system, prompt, schema, docs):
        if role == "smith" and "Build the practice material" in prompt:
            name = next((k for k in first if f"Component: {k} " in prompt), None)
            if name is not None:
                if "The verifier rejected" in prompt:
                    return {"declined": "Nothing honest to ask.", "variants": [], "misconception": None}
                return {"declined": None, "variants": first[name], "misconception": None}
        return real(self, role, system, prompt, schema, docs)

    monkeypatch.setattr(Scripted, "__call__", smith)
    book_id, _ = add_book(pdf_path)
    ch2 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])["id"]
    await build_chapter(db, ch2)
    n0, n1 = db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord LIMIT 2", [ch2])
    assert n0["practice_declined"] == "Nothing honest to ask."
    assert n1["practice_declined"] is None
    assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n1["id"]]) == 1


async def test_graph_and_diagnostic_bank(env, pdf_path):
    _, db, script = env
    book_id, _ = add_book(pdf_path)
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    nodes = db.all("SELECT * FROM nodes WHERE book_id = ? AND status = 'active'", [book_id])
    assert len(nodes) == 6
    # One cross-chapter prerequisite was added by reconciliation, from chapter 1 to chapter 2.
    cross = db.all(
        """SELECT e.* FROM edges e JOIN nodes a ON a.id = e.src JOIN nodes b ON b.id = e.dst
           WHERE a.chapter_id != b.chapter_id AND e.status = 'active'"""
    )
    assert len(cross) == 1 and cross[0]["type"] == "prerequisite"
    assert graphops.find_cycle(graphops.prerequisite_pairs(db, book_id)) is None
    assert db.kv_get(f"reconciled:{book_id}") and script.calls.count(("cartographer", "reconcile")) == 1

    await run_job(create_job(db, "diagnostic_bank", book_id))
    for n in nodes:
        roles = [r["role"] for r in db.all("SELECT role FROM items WHERE node_id = ? AND status = 'verified' ORDER BY id", [n["id"]])]
        assert roles == ["diagnostic", "sealed_check"], roles
    assert db.val("SELECT COUNT(*) FROM items WHERE role = 'sealed_check' AND sealed = 0") == 0
    assert db.val("SELECT COUNT(*) FROM items WHERE kind = 'choice' AND correct_index = 0") >= 1


async def test_model_transcription_path_and_fallback(env, pdf_path):
    s, db, script = env
    s.transcribe = "all"
    book_id, _ = add_book(pdf_path)
    ch = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    b = Builder(JobCtx(db, None))
    await b.prepare_text([ch["id"]])
    page = db.one("SELECT * FROM pages WHERE book_id = ? AND page_no = 1", [book_id])
    assert page["source"] == "model" and "Model transcription of page 1" in page["markdown"]
    assert ("transcribe", "transcribe") in script.calls


async def test_transcription_keeps_a_misprint_and_flags_it_in_a_note(env, pdf_path):
    from margin import llm as llm_mod

    s, db, script = env
    s.transcribe = "all"

    def with_typo(role, system, prompt, schema, docs):
        out = script(role, system, prompt, schema, docs)
        if role == "transcribe":
            for p in out["pages"]:
                p["typos"] = [{"quote": f"Model transcription of page {p['page']}", "note": "Probably $x^3$."}] if p["page"] == 1 else []
        return out

    llm_mod.set_llm(llm_mod.FakeLLM(with_typo))
    book_id, _ = add_book(pdf_path)
    ch = db.one("SELECT * FROM chapters WHERE book_id = ? AND number = 1", [book_id])
    await Builder(JobCtx(db, None)).prepare_text([ch["id"]])
    assert "Model transcription of page 1 with $x^2$" in db.val("SELECT markdown FROM pages WHERE book_id = ? AND page_no = 1", [book_id])
    rows = db.all("SELECT body, page, source_ref FROM notes WHERE book_id = ?", [book_id])
    assert [(r["body"], r["page"]) for r in rows] == [("Possible misprint in the book: Probably $x^3$.", 1)] and rows[0]["source_ref"].startswith("typo:")


async def test_job_runner_pauses_on_rate_limit_and_budget(env, pdf_path, monkeypatch):
    _, db, _ = env
    book_id, _ = add_book(pdf_path)
    job = create_job(db, "graph", book_id, chapter_ids=[])
    runner = JobRunner(db)

    async def limited(job_id, db_=None):
        raise RateLimited("usage limit", None)

    monkeypatch.setattr("margin.pipeline.build.run_job", limited)
    await runner._run(job, auto_resume=False)
    row = db.one("SELECT * FROM jobs WHERE id = ?", [job])
    assert row["status"] == "paused" and row["resume_at"] and "Usage limit" in row["error"]

    async def broke(job_id, db_=None):
        raise BudgetExceeded("over budget")

    monkeypatch.setattr("margin.pipeline.build.run_job", broke)
    await runner._run(job, auto_resume=False)
    row = db.one("SELECT * FROM jobs WHERE id = ?", [job])
    assert row["status"] == "paused" and "over budget" in row["error"]

    async def crash(job_id, db_=None):
        raise RuntimeError("boom")

    monkeypatch.setattr("margin.pipeline.build.run_job", crash)
    await runner._run(job, auto_resume=False)
    assert db.one("SELECT status FROM jobs WHERE id = ?", [job])["status"] == "error"
