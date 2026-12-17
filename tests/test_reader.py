"""The Reader: the book's own text in units, with verified stops (pipeline/reader.py, api/reader.py)."""

from __future__ import annotations

from margin.pipeline import reader
from margin.util import jdump, jload


def test_blocks_leave_out_the_exercises_and_units_split_long_sections():
    para = "word " * 500
    md = f"# 3 Choice\n\nIntro text.\n\n## 3.1 First\n\n{para}\n\n### Sub A\n\n{para}\n\n{para}\n\n### Sub B\n\n{para}\n\n{para}\n\n{para}\n\n## 3.2 Second\n\n{para}\n\n[Figure 3.1: A curve. It slopes down.]\n\n$$x = 1$$\n\n## EXERCISES\n\n1. Do this.\n\n## 2. More Exercises\n\n2.1 And this."
    blocks = reader.split_blocks([(1, md)])
    assert not any("Do this" in b["md"] or "And this" in b["md"] for b in blocks)
    assert [b["type"] for b in blocks if b["type"] in ("figure", "math")] == ["figure", "math"]
    units = reader.make_units(blocks, "Choice")
    assert [u.title for u in units] == ["3 Choice", "3.1 First: Sub B", "3.2 Second"]
    assert all(u.n_words <= reader.MAX_WORDS for u in units)
    assert all([b["i"] for b in u.blocks] == list(range(len(u.blocks))) for u in units)
    # Nothing of the book is lost or reordered by the split.
    assert [b["md"] for u in units for b in u.blocks] == [b["md"] for b in blocks]


def test_layout_rules():
    blocks = [{"i": i, "type": t, "md": "w " * 50, **({"level": 2} if t == "heading" else {})} for i, t in enumerate(["heading", "para", "para", "math", "para", "heading", "para", "para"])]
    prob = {"kind": "numeric"}
    out = {
        "cut": [0, 1, 3, 4, 99],  # a heading, a protected block, an equation, a fine one, nonsense
        "asides": [2],
        "stops": [
            {"kind": "predict", "after_block": 1, "reveal_to": 2, "problem": prob},
            {"kind": "recall", "after_block": 1, "reveal_to": 7, "problem": prob},  # recall hides nothing; 1 is not inside the span above
            {"kind": "predict", "after_block": 4, "reveal_to": 6, "problem": prob},  # hides a section heading
            {"kind": "recall", "after_block": 6, "reveal_to": None, "problem": prob},  # inside the worked example
            {"kind": "finish", "after_block": 2, "reveal_to": 3, "problem": prob},  # no such kind
        ],
        "examples": [{"from_block": 6, "to_block": 7, "concept": None}, {"from_block": 7, "to_block": 7, "concept": None}],
    }
    cut, asides, stops, examples, notes = reader.clean_layout(out, blocks, protected={1})
    assert cut == {4}
    assert asides == set()  # block 2 is held back by the predict stop, so it cannot also be folded
    assert [(s["kind"], s["after_block"], s["reveal_to"]) for s in stops] == [("predict", 1, 2), ("recall", 1, None)]
    assert examples == [{"from_block": 6, "to_block": 7, "concept": None}]
    assert len(notes) == 4
    # An editor that calls most of the text filler is ignored.
    cut, *_ = reader.clean_layout({"cut": [1, 2, 4, 6]}, blocks, protected=set())
    assert cut == set()


def test_stops_are_not_required_where_there_is_nothing_to_ask():
    assert reader.stop_budget(400) == (0, 2), "a short section, such as an introduction"
    assert reader.stop_budget(700) == (1, 2)
    assert reader.stop_budget(1300) == (2, 4)
    assert reader.stop_budget(1300, n_concepts=0) == (0, 4), "a section that introduces no concept"
    assert reader.stops_wanted(0, 2) == "at most 2 stops"
    assert reader.stops_wanted(2, 4) == "between 2 and 4 stops"


def _unit(db, ch):
    return db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch])


async def test_chapter_build_lays_out_the_reading(graph_book):
    _client, db, _book, _ch1, ch2, script = graph_book
    assert ("smith", "reader") in script.calls and ("smith", "example") in script.calls
    u = _unit(db, ch2)
    assert u["status"] == "ready"
    blocks = jload(u["blocks"], [])
    text = " ".join(b["md"] for b in blocks)
    assert "Conditioning by Counting" in text and "at least one shows a six. What is the probability" not in text  # no exercises
    # The text is the book's: every block is found in the chapter's page text.
    page = " ".join(r["markdown"] for r in db.all("SELECT markdown FROM pages WHERE book_id = ? ORDER BY page_no", [u["book_id"]]))
    squash = lambda s: "".join(s.split())  # noqa: E731
    assert all(squash(b["md"]) in squash(page) for b in blocks)
    stops = db.all("SELECT * FROM reader_stops WHERE unit_id = ? ORDER BY ord", [u["id"]])
    assert [s["kind"] for s in stops] == ["recall", "predict", "example"]
    items = db.all("SELECT * FROM items WHERE role = 'reader' AND chapter_id = ?", [ch2])
    assert items and all(i["status"] == "verified" for i in items)
    # After the book's worked example, one whole problem, its solution the full working.
    example = stops[2]
    assert example["reveal_to"] is None and example["payload"] is None
    got = jload(db.val("SELECT payload FROM items WHERE id = ?", [example["item_id"]]), {})
    assert got["stop"] == "example" and "Three of the four have a head" in got["solution_md"]
    # Every concept of the chapter has its place in the text.
    n_nodes = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch2])
    assert db.val("SELECT COUNT(*) FROM reader_anchors a JOIN reader_units u ON u.id = a.unit_id WHERE u.chapter_id = ?", [ch2]) == n_nodes
    # Building again changes nothing and asks the model nothing.
    from .conftest import build_chapter

    n_calls = len(script.calls)
    await build_chapter(db, ch2)
    assert len(script.calls) == n_calls


async def test_nothing_is_shown_before_an_answer(graph_book):
    client, db, _book, _ch1, ch2, _script = graph_book
    u = _unit(db, ch2)
    v = client.get(f"/api/reader/units/{u['id']}").json()
    predict = next(s for s in v["stops"] if s["kind"] == "predict")
    recall = next(s for s in v["stops"] if s["kind"] == "recall")
    held = [b for b in v["blocks"] if b["type"] == "hidden"]
    assert [b["i"] for b in held] == list(range(predict["after_block"] + 1, predict["reveal_to"] + 1)) and all("md" not in b for b in held)
    assert predict["result"] is None and "exact" not in predict["item"] and "solution_md" not in predict["item"]

    # A wrong answer the author foresaw gets its one-line note; the passage is now shown.
    r = client.post(f"/api/reader/items/{predict['item']['item_id']}/answer", json={"text": "1/2", "confidence": 2}).json()
    assert r["result"]["correct"] is False and "known to be even" in r["result"]["note_md"] and abs(r["result"]["exact"] - 2 / 3) < 1e-9
    assert not [b for b in r["unit"]["blocks"] if b["type"] == "hidden"]
    assert r["learner"] is None or r["learner"]["node_id"]

    # "I have no idea" is an answer: wrong, and no guess at what the learner was thinking.
    r = client.post(f"/api/reader/items/{recall['item']['item_id']}/answer", json={"unknown": True}).json()
    assert r["result"] == {**r["result"], "correct": False, "unknown": True, "note_md": None}
    assert r["result"]["correct_index"] is not None
    att = db.one("SELECT * FROM attempts WHERE id = ?", [r["result"]["attempt_id"]])
    assert att["context"] == "read"
    ev = db.one("SELECT * FROM learner_events WHERE attempt_id = ?", [att["id"]])
    assert ev is None or ev["source"] == "read"

    # The problem after a worked example: posed whole, its working only once it is answered.
    example = next(s for s in r["unit"]["stops"] if s["kind"] == "example")
    assert example["result"] is None and "solution_md" not in example["item"] and "exact" not in example["item"]
    assert "Two fair coins" in example["item"]["setup_md"]
    r = client.post(f"/api/reader/items/{example['item']['item_id']}/answer", json={"text": "1/2", "confidence": 2}).json()
    assert r["result"]["correct"] is False and "only one of the two coins" in r["result"]["note_md"]
    assert "Three of the four have a head" in r["result"]["solution_md"]

    # Only reader questions are answered here.
    other = db.one("SELECT id FROM items WHERE role = 'variant' AND status = 'verified' LIMIT 1")
    assert client.post(f"/api/reader/items/{other['id']}/answer", json={"text": "1"}).status_code == 404


def test_the_last_section_of_a_chapter_leads_on_to_the_next(graph_book):
    """Once a chapter's last section is read, its view names the chapter Continue reading opens
    next; no other section does, and the last one only once it is read."""
    from margin.learner import ahead

    client, db, book_id, ch1, ch2, _script = graph_book
    units = [r["id"] for r in db.all("SELECT id FROM reader_units WHERE chapter_id = ? ORDER BY ord", [ch2])]
    assert units
    assert all(client.get(f"/api/reader/units/{u}").json()["next_chapter"] is None for u in units), "not before it is read"
    for u in units[:-1]:
        assert client.post(f"/api/reader/units/{u}/done", json={"seconds": 60}).json()["next_chapter"] is None
    done = client.post(f"/api/reader/units/{units[-1]}/done", json={"seconds": 60}).json()
    nu, ch = ahead.next_place(db, book_id)
    assert ch == ch1 != ch2, "chapter 1 is still unread"
    assert done["next_unit_id"] is None
    assert done["next_chapter"] == {"chapter_id": ch1, "title": db.val("SELECT title FROM chapters WHERE id = ?", [ch1]), "unit_id": nu["id"] if nu else None}
    assert client.get(f"/api/reader/units/{units[-1]}").json()["next_chapter"] == done["next_chapter"], "and when opened again"


def test_continue_reading_opens_the_next_unit_then_practice_follows(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    book = next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)
    read = book["read"]
    assert book["sections"]["read"] == 0 and book["sections"]["total"] >= 1 and book["chapters"]["read"] == 0 and book["chapters"]["total"] >= 2
    unit = client.get(f"/api/reader/units/{read['unit_id']}").json()
    assert unit["book_title"] == db.val("SELECT title FROM books WHERE id = ?", [book_id])  # the breadcrumb: Library / Book / Chapter
    taught = [c["node_id"] for c in unit["concepts"]]
    assert read["n_units"] >= 1 and all(db.val("SELECT studied_at FROM nodes WHERE id = ?", [n]) is None for n in taught)
    assert client.get("/api/practice/next", params={"book": book_id}).json()["counts"]["practice"] == 0

    done = client.post(f"/api/reader/units/{read['unit_id']}/done", json={"seconds": 300}).json()
    u = db.one("SELECT * FROM reader_units WHERE id = ?", [read["unit_id"]])
    assert done["read_at"] and u["read_at"] is not None and u["read_seconds"] == 300
    studied = [r["id"] for r in db.all("SELECT id FROM nodes WHERE studied_at IS NOT NULL")]
    assert studied
    # Practice on what was read is waiting now, if those concepts have problems.
    with_problems = [n for n in studied if db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n])]
    nxt = client.get("/api/practice/next", params={"book": book_id}).json()
    assert nxt["counts"]["practice"] == len(with_problems)
    if with_problems:
        assert nxt["next"]["context"] == "practice" and nxt["next"]["node_id"] in with_problems
    # Read once: "Continue reading" moves on.
    again_book = next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)
    again = again_book["read"]
    assert again is None or again["unit_id"] != read["unit_id"]
    assert again_book["sections"]["read"] == 1

    contents = client.get(f"/api/chapters/{ch2}/reader").json()
    assert [x["title"] for x in contents["units"]] and all("est_minutes" in x for x in contents["units"])


def test_no_idea_on_an_ordinary_question(graph_book):
    client, db, _book, _ch1, _ch2, _script = graph_book
    for kind in ("numeric",):
        it = db.one("SELECT * FROM items WHERE role = 'variant' AND status = 'verified' AND kind = ? LIMIT 1", [kind])
        r = client.post(f"/api/items/{it['id']}/answer", json={"unknown": True, "context": "practice"}).json()
        assert r["correct"] is False and r["value"] is None and r["exact"] == it["exact"] and r["note_md"] is None
        att = db.one("SELECT * FROM attempts WHERE id = ?", [r["attempt_id"]])
        assert att["correct"] == 0 and att["confidence"] == 1 and '"unknown"' in att["grade"]


def test_a_figure_shown_as_a_picture_drops_its_description(tmp_path):
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 80), "Figure 1.1 A Falling Line", fontsize=10)
    page.draw_rect(pymupdf.Rect(72, 90, 300, 240))
    page.insert_text((80, 110), "The line falls as price rises in this box.", fontsize=8)
    page.insert_textbox(pymupdf.Rect(72, 300, 520, 400), "After the figure the chapter goes on to discuss what the falling line means for buyers.", fontsize=10)
    path = tmp_path / "fig.pdf"
    doc.save(str(path))
    md = (
        "[Figure 1.1: A Falling Line.]\n\nThe line falls as price rises in this box.\n\n"
        "Description of the figure: a single downward sloping segment drawn between two unlabelled axes.\n\n"
        "After the figure the chapter goes on to discuss what the falling line means for buyers.\n\n[Figure 9.9: Not On The Page.]\n\nA description that stays because no drawing was found for it at all."
    )
    blocks = reader.split_blocks([(1, md)])
    reader.attach_figures(str(path), blocks)
    assert [(b["type"], b.get("role")) for b in blocks] == [("figure", None), ("para", "described"), ("para", "described"), ("para", None), ("figure", None), ("para", None)]
    fig = blocks[0]
    assert fig["figure"]["page"] == 1 and blocks[3]["md"].startswith("After the figure")  # the book's own next paragraph is untouched
    assert "figure" not in blocks[4]  # no drawing found: its description stays as text
    assert reader.words(blocks[1]) == 0
    assert reader.render_clip_png(path, 1, fig["figure"]["clip"])[:4] == b"\x89PNG"


def test_a_caption_is_told_from_a_paragraph_that_begins_with_the_label(tmp_path):
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    # The text begins a paragraph with the label, far from the drawing; the caption is beside it.
    page.insert_textbox(pymupdf.Rect(72, 60, 520, 120), "Figure 2.10 shows several curves that differ in how they respond to price.", fontsize=10)
    page.insert_text((72, 300), "Figure 2.10 Constant-Elasticity Demand Curves", fontsize=10)
    page.draw_rect(pymupdf.Rect(72, 310, 300, 460))
    path = tmp_path / "cap.pdf"
    doc.save(str(path))
    with pymupdf.open(str(path)) as d:
        clip = reader.locate_figure(d[0], "Figure 2.10")
    assert clip is not None and clip[1] > 250 and clip[3] >= 460


def test_a_figure_placed_by_the_older_rule_is_placed_again(graph_book, tmp_path):
    """The page as a printed web reader lays it out: the last figure's caption box carried over at
    the top, a paragraph naming the next figure, then that figure's drawing over its label. The
    older rule took the paragraph for the caption and kept the box above it; the chapter's units
    are placed again once."""
    import pymupdf

    _client, db, book_id, _ch1, ch2, _script = graph_book
    doc = pymupdf.open()
    page = doc.new_page()
    page.draw_rect(pymupdf.Rect(92, 32, 520, 283), color=(0.8, 0.8, 0.8), fill=(0.9, 0.9, 0.9))
    page.insert_textbox(pymupdf.Rect(103, 73, 493, 153), "Real GDP per Person in the U.S. Economy Real GDP measures the total income.", fontsize=10)
    page.insert_textbox(pymupdf.Rect(90, 301, 518, 414), "Figure 1-2 shows the U.S. inflation rate. You can see that inflation varies over time.", fontsize=10)
    page.draw_rect(pymupdf.Rect(92, 440, 520, 677))
    page.insert_text((103, 700), "FIGURE 1-2", fontsize=10)
    path = tmp_path / "printed.pdf"
    doc.save(str(path))
    db.run("UPDATE books SET source_path = ?, format = 'pdf' WHERE id = ?", [str(path), book_id])
    u = _unit(db, ch2)
    blocks = jload(u["blocks"], [])
    stale = [83.7, 25.5, 525.8, 420.1]
    blocks.append({"type": "figure", "md": "[Figure 1-2: U.S. inflation rate.]", "page": 1, "label": "Figure 1-2", "figure": {"page": 1, "clip": stale}, "i": len(blocks)})
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [jdump(blocks), u["id"]])
    db.kv_set(f"reader:described:{ch2}", 2)  # the migration as it was before: it ran, and kept the box

    reader.mark_described_in_units(db, ch2)
    clip = jload(db.val("SELECT blocks FROM reader_units WHERE id = ?", [u["id"]]), [])[-1]["figure"]["clip"]
    assert clip[1] > 420 and clip[3] >= 677  # the drawing and its label, not the paragraph and the box above
    assert db.kv_get(f"reader:described:{ch2}") == 3


def test_a_figure_printed_past_the_section_is_shown_where_the_text_names_it(graph_book):
    client, db, _book_id, _ch1, ch2, _script = graph_book
    u = _unit(db, ch2)
    blocks = jload(u["blocks"], [])
    n = len(blocks)
    blocks.append({"type": "para", "md": "The cases are counted in Figure 9.1, and Figures 9.2 and 9.3 count them again.", "page": blocks[-1]["page"], "i": n})
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [jdump(blocks), u["id"]])
    last = db.val("SELECT MAX(ord) FROM reader_units WHERE chapter_id = ?", [ch2])

    def unit_with(ord_: int, labels: list[str]) -> int:
        fb = [{"type": "heading", "md": "Elsewhere", "page": 1, "level": 2, "i": 0}]
        fb += [{"type": "figure", "md": f"[{k}: A drawing.]", "page": 1, "label": k, "figure": {"page": 1, "clip": [0, 0, 100, 100]}, "i": j + 1} for j, k in enumerate(labels)]
        return db.run(
            "INSERT INTO reader_units (book_id, chapter_id, ord, title, page_start, page_end, n_words, blocks, status, created_at) VALUES (?, ?, ?, 'Elsewhere', 1, 1, 10, ?, 'text', ?)",
            [u["book_id"], ch2, ord_, jdump(fb), "2026-01-01T00:00:00+00:00"],
        )

    before = unit_with(u["ord"] - 1, ["Figure 9.2"])  # shown already, before this section
    after = unit_with(last + 1, ["Figure 9.1", "Figure 9.2", "Figure 9.3"])
    v = client.get(f"/api/reader/units/{u['id']}").json()
    got = [(f["after_block"], f["unit_id"], f["block"]["i"], f["block"]["label"], f["block"]["image"]) for f in v["figures_ahead"]]
    assert got == [(n, after, 1, "Figure 9.1", True), (n, after, 3, "Figure 9.3", True)]
    # Its own section still shows it, and names nothing further on.
    assert client.get(f"/api/reader/units/{after}").json()["figures_ahead"] == []
    assert before
    # Every figure number named can be tapped: the figure from wherever it is printed (9.2 is
    # also earlier in the chapter, and that one comes first: same chapter, the earlier section).
    assert sorted((f["key"], f["unit_id"], f["block"]["i"]) for f in v["figure_refs"]) == [("9.1", after, 1), ("9.2", before, 1), ("9.3", after, 3)]
    # A figure a prediction holds back in its own section is not shown ahead of it, nor shown
    # when tapped until that question is answered.
    item = db.val("SELECT item_id FROM reader_stops WHERE unit_id = ? AND kind = 'predict'", [u["id"]])
    db.run("INSERT INTO reader_stops (unit_id, ord, kind, after_block, reveal_to, item_id) VALUES (?, 0, 'predict', 0, 1, ?)", [after, item])
    v = client.get(f"/api/reader/units/{u['id']}").json()
    assert [f["block"]["label"] for f in v["figures_ahead"]] == ["Figure 9.3"]
    assert sorted(f["key"] for f in v["figure_refs"]) == ["9.2", "9.3"]
    client.post(f"/api/reader/items/{item}/answer", json={"unknown": True})
    v = client.get(f"/api/reader/units/{u['id']}").json()
    assert sorted(f["key"] for f in v["figure_refs"]) == ["9.1", "9.2", "9.3"]


def test_a_figure_named_from_another_chapter_can_be_tapped(graph_book):
    client, db, _book_id, ch1, ch2, _script = graph_book
    u = _unit(db, ch2)
    blocks = jload(u["blocks"], [])
    n = len(blocks)
    blocks.append({"type": "para", "md": "Recall Figure 8.1 from the last chapter; Figure 8.2 is not in the book.", "page": blocks[-1]["page"], "i": n})
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [jdump(blocks), u["id"]])
    ob = [{"type": "heading", "md": "Before", "page": 1, "level": 2, "i": 0}, {"type": "figure", "md": "[Figure 8.1: A tree of cases.]", "page": 1, "label": "Figure 8.1", "i": 1}]
    other = db.run(
        "INSERT INTO reader_units (book_id, chapter_id, ord, title, page_start, page_end, n_words, blocks, status, created_at) VALUES (?, ?, 0, 'Before', 1, 1, 10, ?, 'text', ?)",
        [u["book_id"], ch1, jdump(ob), "2026-01-01T00:00:00+00:00"],
    )
    refs = client.get(f"/api/reader/units/{u['id']}").json()["figure_refs"]
    assert refs == [{"key": "8.1", "unit_id": other, "block": {**refs[0]["block"], "i": 1, "label": "Figure 8.1", "image": False, "md": "[Figure 8.1: A tree of cases.]"}}]


# ---------------------------------------------------------------------- citations in the Reader


def test_a_citation_carries_its_place_in_the_reader(graph_book):
    from margin.anchors import reduced

    client, db, book_id, _ch1, ch2, _script = graph_book
    cite = db.one(
        "SELECT nc.node_id, nc.quote, k.page_start FROM node_citations nc JOIN chunks k ON k.id = nc.chunk_id JOIN nodes n ON n.id = nc.node_id "
        "WHERE n.chapter_id = ? AND n.status = 'active' ORDER BY nc.id LIMIT 1",
        [ch2],
    )
    got = client.get(f"/api/nodes/{cite['node_id']}").json()["citations"]
    c = next(x for x in got if x["quote"] == cite["quote"])
    u = db.one("SELECT * FROM reader_units WHERE id = ?", [c["unit_id"]])
    assert u is not None and u["chapter_id"] == ch2
    # The block it names is where the quote begins.
    block = next(b for b in jload(u["blocks"], []) if b["i"] == c["block"])
    assert reduced(cite["quote"])[:24] in reduced(block["md"])

    # An answer's citations carry it too.
    it = db.one("SELECT * FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified' LIMIT 1", [cite["node_id"]])
    if it is not None:
        r = client.post(f"/api/items/{it['id']}/answer", json={"unknown": True, "context": "practice"}).json()
        assert any(x["unit_id"] == c["unit_id"] and x["block"] == c["block"] for x in r["citations"])

    # A card's page: the first block on it, in the book's units.
    p = client.get(f"/api/books/{book_id}/pages/{block['page']}/place").json()
    first = next(b for b in jload(db.val("SELECT blocks FROM reader_units WHERE id = ?", [p["unit_id"]]), []) if b["i"] == p["block"])
    assert first["page"] == block["page"]
    assert client.get(f"/api/books/{book_id}/pages/9999/place").json() == {"unit_id": None, "block": None}

    # A chapter with no units yet: no place (the page or the chunk is shown instead).
    db.run("DELETE FROM reader_units WHERE chapter_id = ?", [ch2])
    got = client.get(f"/api/nodes/{cite['node_id']}").json()["citations"]
    assert got and all(x["unit_id"] is None and x["block"] is None for x in got)


def test_an_excerpt_moves_nothing_and_shows_only_what_the_reader_does(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    u = _unit(db, ch2)
    n_jobs = db.val("SELECT COUNT(*) FROM jobs", [], 0)
    opened = u["opened_at"]
    ex = client.get(f"/api/reader/units/{u['id']}/excerpt").json()
    # Nothing moves: not the reading position, and no job starts.
    assert db.val("SELECT opened_at FROM reader_units WHERE id = ?", [u["id"]]) == opened
    assert db.val("SELECT COUNT(*) FROM jobs", [], 0) == n_jobs
    # The book's blocks alone, those a predict stop keeps back still hidden (no text, a page).
    assert "stops" not in ex and "concepts" not in ex and ex["book_id"] == book_id and ex["paged"] is True
    predict = db.one("SELECT * FROM reader_stops WHERE unit_id = ? AND kind = 'predict'", [u["id"]])
    held = [b for b in ex["blocks"] if b["type"] == "hidden"]
    assert [b["i"] for b in held] == list(range(predict["after_block"] + 1, predict["reveal_to"] + 1))
    assert all("md" not in b and b["page"] is not None for b in held)
    hidden_md = {b["i"]: b["md"] for b in jload(u["blocks"], [])}
    assert not any(hidden_md[b["i"]] in str(ex) for b in held)
    # The working of the problem after a worked example is in its stop, never in the excerpt.
    item = db.val("SELECT item_id FROM reader_stops WHERE unit_id = ? AND kind = 'example'", [u["id"]])
    assert item and jload(db.val("SELECT payload FROM items WHERE id = ?", [item]), {})["solution_md"] not in str(ex)

    # Once the predict stop is answered, its blocks are shown, as in the Reader.
    client.post(f"/api/reader/items/{predict['item_id']}/answer", json={"unknown": True})
    ex = client.get(f"/api/reader/units/{u['id']}/excerpt").json()
    assert not [b for b in ex["blocks"] if b["type"] == "hidden"]

    # A Study section not reached (plain text, neither opened nor read) is not shown: its stops,
    # and what they will keep back, are not written yet.
    db.run("UPDATE reader_units SET status = 'text', opened_at = NULL, read_at = NULL WHERE id = ?", [u["id"]])
    assert client.get(f"/api/reader/units/{u['id']}/excerpt").status_code == 403
    # Opened in the Reader, it is reached.
    db.run("UPDATE reader_units SET opened_at = ? WHERE id = ?", ["2026-01-01T00:00:00+00:00", u["id"]])
    assert client.get(f"/api/reader/units/{u['id']}/excerpt").status_code == 200
    assert client.get("/api/reader/units/999999/excerpt").status_code == 404


def _legacy_ladder(db, unit_id: int) -> int:
    """A faded sequence as units laid out before December 2026 hold one, after the unit's
    example stop: a problem with its first step worked and its last asked, then one with both
    asked. Its items are copies of the example's."""
    stop = db.one("SELECT * FROM reader_stops WHERE unit_id = ? AND kind = 'example'", [unit_id])
    src = db.one("SELECT * FROM items WHERE id = ?", [stop["item_id"]])
    copy = lambda: db.insert("items", **{c: src[c] for c in src.keys() if c != "id"})  # noqa: E731
    a, b, c = copy(), copy(), copy()
    payload = {
        "from_block": stop["after_block"],
        "step_names": ["Count the outcomes", "Divide"],
        "rungs": [
            {"title": "Two Coins", "setup_md": "Two fair coins are tossed.", "steps": [{"work_md": "There are four outcomes.", "item_id": None}, {"work_md": "Three of four: $3/4$.", "item_id": a}]},
            {"title": "Two Coins Again", "setup_md": "Two fair coins are tossed.", "steps": [{"work_md": "Four outcomes, worked.", "item_id": b}, {"work_md": "Three of four, worked.", "item_id": c}]},
        ],
    }
    return db.insert("reader_stops", unit_id=unit_id, ord=9, kind="ladder", after_block=stop["after_block"], node_id=stop["node_id"], payload=jdump(payload))


def test_a_faded_sequence_laid_out_before_still_reads(graph_book):
    client, db, _book, _ch1, ch2, _script = graph_book
    u = _unit(db, ch2)
    _legacy_ladder(db, u["id"])
    v = client.get(f"/api/reader/units/{u['id']}").json()
    ladder = next(s for s in v["stops"] if s["kind"] == "ladder")
    first, last = ladder["rungs"]
    assert [s["state"] for s in first["steps"]] == ["shown", "ask"] and first["steps"][1]["work_md"] is None
    assert [s["state"] for s in last["steps"]] == ["ask", "locked"] and last["steps"][1]["item"] is None
    r = client.post(f"/api/reader/items/{last['steps'][0]['item']['item_id']}/answer", json={"text": "3/4", "confidence": 3}).json()
    assert r["result"]["correct"] is True
    last = next(s for s in r["unit"]["stops"] if s["kind"] == "ladder")["rungs"][1]
    assert [s["state"] for s in last["steps"]] == ["done", "ask"] and last["steps"][0]["work_md"] == "Four outcomes, worked."
    # The excerpt never holds a step's working.
    assert "worked." not in str(client.get(f"/api/reader/units/{u['id']}/excerpt").json())


async def test_unread_units_with_a_faded_sequence_are_laid_out_again(graph_book):
    from margin.db import DB
    from margin.jobs import create_job
    from margin.pipeline.build import Builder, JobCtx

    _client, db, book_id, _ch1, ch2, _script = graph_book
    uid = _unit(db, ch2)["id"]
    _legacy_ladder(db, uid)
    # Opened (or read), it keeps its stops.
    db.run("UPDATE reader_units SET opened_at = '2026-12-01T00:00:00+00:00' WHERE id = ?", [uid])
    DB(db.path)  # opening the database migrates it
    assert db.val("SELECT COUNT(*) FROM reader_stops WHERE unit_id = ? AND kind = 'ladder'", [uid], 0) == 1
    # Neither opened nor read: plain text again, its stops gone, until it is laid out again.
    db.run("UPDATE reader_units SET opened_at = NULL WHERE id = ?", [uid])
    DB(db.path)
    assert db.val("SELECT status FROM reader_units WHERE id = ?", [uid]) == "text"
    assert db.val("SELECT COUNT(*) FROM reader_stops WHERE unit_id = ?", [uid], 0) == 0
    await reader.layout_units(Builder(JobCtx(db, create_job(db, "prepare", book_id))), ch2, [uid])
    assert [r["kind"] for r in db.all("SELECT kind FROM reader_stops WHERE unit_id = ? ORDER BY ord", [uid])] == ["recall", "predict", "example"]


async def test_a_faded_sequence_not_yet_reached_gives_way_to_a_whole_problem(graph_book):
    from margin.jobs import create_job
    from margin.learner import ahead
    from margin.pipeline.build import Builder, JobCtx

    client, db, book_id, _ch1, ch2, _script = graph_book
    uid = _unit(db, ch2)["id"]
    _legacy_ladder(db, uid)
    db.run("DELETE FROM reader_stops WHERE unit_id = ? AND kind = 'example'", [uid])  # as a unit laid out before had it
    db.run("UPDATE reader_units SET opened_at = '2026-12-01T00:00:00+00:00' WHERE id = ?", [uid])  # being read, the problems not reached
    others = [(s["id"], s["kind"], s["after_block"], s["reveal_to"], s["item_id"]) for s in db.all("SELECT * FROM reader_stops WHERE unit_id = ? AND kind != 'ladder' ORDER BY ord", [uid])]
    assert others and reader.ladders_to_swap(db, [uid]) == [uid]
    assert uid in ahead.needs(db, book_id, uid)["units"]  # the prepare job takes it up
    await reader.layout_units(Builder(JobCtx(db, create_job(db, "prepare", book_id))), ch2, [uid])
    stops = db.all("SELECT * FROM reader_stops WHERE unit_id = ? ORDER BY ord", [uid])
    # The other stops, and so what they hold back, are as they were; the sequence is one whole problem.
    assert [(s["id"], s["kind"], s["after_block"], s["reveal_to"], s["item_id"]) for s in stops if s["kind"] != "example"] == others
    assert [s["kind"] for s in stops].count("example") == 1 and "ladder" not in [s["kind"] for s in stops]
    assert uid not in ahead.needs(db, book_id, uid)["units"] and reader.ladders_to_swap(db, [uid]) == []
    assert any(s["kind"] == "example" for s in client.get(f"/api/reader/units/{uid}").json()["stops"])

    # A sequence with a step already answered stays.
    _legacy_ladder(db, uid)
    ladder = next(s for s in client.get(f"/api/reader/units/{uid}").json()["stops"] if s["kind"] == "ladder")
    client.post(f"/api/reader/items/{ladder['rungs'][0]['steps'][1]['item']['item_id']}/answer", json={"unknown": True})
    assert reader.ladders_to_swap(db, [uid]) == []
