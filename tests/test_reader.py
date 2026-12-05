"""The Reader: the book's own text in units, with verified stops (pipeline/reader.py, api/reader.py)."""

from __future__ import annotations

from margin.pipeline import reader
from margin.util import jload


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


def test_fading_leaves_more_to_the_learner_each_time():
    assert reader.fade_plan(1) == [1]
    assert reader.fade_plan(2) == [1, 2]
    assert reader.fade_plan(4) == [1, 2, 4]
    assert reader.fade_plan(6) == [1, 3, 6]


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


def _unit(db, ch):
    return db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch])


async def test_chapter_build_lays_out_the_reading(graph_book):
    _client, db, _book, _ch1, ch2, script = graph_book
    assert ("smith", "reader") in script.calls and ("smith", "ladder") in script.calls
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
    assert [s["kind"] for s in stops] == ["recall", "predict", "ladder"]
    items = db.all("SELECT * FROM items WHERE role = 'reader' AND chapter_id = ?", [ch2])
    assert items and all(i["status"] == "verified" for i in items)
    # Two steps fade over two problems: the last step, then both.
    rungs = jload(stops[2]["payload"], {})["rungs"]
    assert [[st["item_id"] is not None for st in r["steps"]] for r in rungs] == [[False, True], [True, True]]
    # Every concept of the chapter has its place in the text.
    n_nodes = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [ch2])
    assert db.val("SELECT COUNT(*) FROM reader_anchors a JOIN reader_units u ON u.id = a.unit_id WHERE u.chapter_id = ?", [ch2]) == n_nodes
    # Building again changes nothing and asks the model nothing.
    from margin.jobs import create_job
    from margin.pipeline.build import Builder, JobCtx

    n_calls = len(script.calls)
    await reader.build_reader(Builder(JobCtx(db, create_job(db, "prepare", u["book_id"]))), ch2)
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

    # A faded problem: worked steps are shown, the asked step's working only once it is answered,
    # and a later step's question (which shows the earlier working) only after that.
    ladder = next(s for s in r["unit"]["stops"] if s["kind"] == "ladder")
    first, last = ladder["rungs"]
    assert [s["state"] for s in first["steps"]] == ["shown", "ask"] and first["steps"][1]["work_md"] is None
    assert [s["state"] for s in last["steps"]] == ["ask", "locked"] and last["steps"][1]["item"] is None
    r = client.post(f"/api/reader/items/{last['steps'][0]['item']['item_id']}/answer", json={"text": "36", "confidence": 3}).json()
    assert r["result"]["correct"] is True and "36" in r["result"]["solution_md"]
    last = next(s for s in r["unit"]["stops"] if s["kind"] == "ladder")["rungs"][1]
    assert [s["state"] for s in last["steps"]] == ["done", "ask"] and "36" in last["steps"][0]["work_md"]

    # Only reader questions are answered here.
    other = db.one("SELECT id FROM items WHERE role = 'variant' AND status = 'verified' LIMIT 1")
    assert client.post(f"/api/reader/items/{other['id']}/answer", json={"text": "1"}).status_code == 404


def test_continue_reading_opens_the_next_unit_then_practice_follows(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    book = next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)
    read = book["read"]
    unit = client.get(f"/api/reader/units/{read['unit_id']}").json()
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
    again = next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)["read"]
    assert again is None or again["unit_id"] != read["unit_id"]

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
    # A faded problem's working is in its stop, never in the excerpt.
    ladder = jload(db.val("SELECT payload FROM reader_stops WHERE unit_id = ? AND kind = 'ladder'", [u["id"]]), {})
    works = [st["work_md"] for r in ladder["rungs"] for st in r["steps"] if st["item_id"] is not None]
    assert works and not any(w in str(ex) for w in works)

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
