"""anchors.py: quotes placed in a book's Reader units whatever the extraction did to them."""

from __future__ import annotations

import json

from margin import anchors
from margin.util import now_iso


def _book(db, units: list[list[dict]], page_start: int = 1) -> tuple[int, list[int]]:
    book = db.insert("books", title="Elasticity", format="pdf", source_path="/e.pdf", sha256="e", n_pages=20, created_at=now_iso())
    ch = db.insert("chapters", book_id=book, number=2, ord=0, title="Elasticity", page_start=page_start, page_end=page_start + 9)
    ids = []
    for ord_, blocks in enumerate(units):
        pages = [b["page"] for b in blocks]
        ids.append(db.insert(
            "reader_units", book_id=book, chapter_id=ch, ord=ord_, title=f"Part {ord_}", page_start=min(pages), page_end=max(pages),
            blocks=json.dumps(blocks), created_at=now_iso(),
        ))  # fmt: skip
    return book, ids


UNITS = [
    [
        {"i": 0, "type": "heading", "md": "## 2.1 The price elasticity of demand", "page": 4},
        {"i": 1, "type": "text", "md": "The **firm's** equilibrium price falls when demand is elastic: $\\varepsilon = -1.5$ at $Q_1 = 80 - 4p$.", "page": 4},
        {"i": 2, "type": "text", "md": "A demand curve is *inelastic* where a 1% rise in price lowers the quantity demanded by less than 1%.", "page": 5},
    ],
    [
        {"i": 0, "type": "text", "md": "Elasticity matters for revenue. A demand curve is *inelastic* where a 1% rise in price lowers the quantity demanded by less than 1%.", "page": 9},
        {"i": 1, "type": "text", "md": "Taxes fall mostly on the side of the market that is less elastic, as Figure 2.4 shows.", "page": 9},
    ],
]


def test_reduce_forgives_extraction(env):
    r = anchors.reduced
    assert r("The ﬁrm’s equi-\nlibrium price, ε = −1.5, at Q₁ = 80 − 4p") == r(
        "The **firm's** equilibrium price, $\\varepsilon = -1.5$, at $Q_1 = 80 - 4p$"
    )
    assert r("ΔQ/Q") == r("$\\Delta Q/Q$")
    assert r("café") == r("café")
    assert r("see [the figure](http://example.org/f.png) <sup>2</sup>") == r("see the figure 2")


def test_place_across_ligatures_hyphens_and_latex(env):
    _, db, _ = env
    book, (u0, _) = _book(db, UNITS)
    a = anchors.place(db, book, "ﬁrm’s equi-\nlibrium price falls when demand is elastic: ε = −1.5", page=4)
    assert a is not None and a.placed
    assert (a.unit_id, a.start_block, a.end_block) == (u0, 1, 1)
    md = UNITS[0][1]["md"]
    assert md[a.start_offset :].startswith("firm's") and md[: a.end_offset].endswith("-1.5")


def test_place_spans_blocks_and_uses_context_to_choose(env):
    _, db, _ = env
    book, (u0, u1) = _book(db, UNITS)
    # The same sentence is in both units: the context (and the page) choose.
    quote = "A demand curve is inelastic where a 1% rise in price lowers the quantity demanded by less than 1%."
    a = anchors.place(db, book, quote, context_before="Elasticity matters for revenue.", page=None)
    assert a.unit_id == u1 and a.start_block == 0
    b = anchors.place(db, book, quote, page=5)
    assert b.unit_id == u0 and b.start_block == 2
    # A quote running over a block boundary.
    c = anchors.place(db, book, "at Q1 = 80 - 4p. A demand curve is inelastic", page=4)
    assert (c.unit_id, c.start_block, c.end_block) == (u0, 1, 2)


def test_close_match_and_misses(env):
    _, db, _ = env
    book, (_, u1) = _book(db, UNITS)
    # One OCR slip in a long quote is forgiven ...
    a = anchors.place(db, book, "Taxes fall mostIy on the side of the market that is less elastic", page=9)
    assert a is not None and a.unit_id == u1 and a.start_block == 1
    # ... a short one must match exactly, and a quote not in the book is not placed.
    assert anchors.place(db, book, "Taxes fall mostIy", page=9) is None
    assert anchors.place(db, book, "Consumer surplus is the area under the demand curve above the price", page=9) is None
    assert anchors.place(db, book, "ok", page=9) is None


def test_replace_unplaced_after_units_appear(env):
    _, db, _ = env
    book = db.insert("books", title="Later", format="pdf", source_path="/l.pdf", sha256="l", n_pages=20, created_at=now_iso())
    chat = db.insert("chats", book_id=book, title="t", created_at=now_iso(), updated_at=now_iso())
    msg = db.insert("messages", chat_id=chat, role="user", text="q", created_at=now_iso())
    quote = "Taxes fall mostly on the side of the market that is less elastic"
    pid = db.insert("passages", message_id=msg, book_id=book, kind="text", created_at=now_iso(), **anchors.unplaced(quote, page=9).columns())
    nid = db.insert("notes", book_id=book, body="b", created_at=now_iso(), updated_at=now_iso(), **anchors.unplaced("not in the book at all, really", page=2).columns())
    assert anchors.replace_unplaced(db, book) == 0  # no units yet
    ch = db.insert("chapters", book_id=book, number=2, ord=0, title="Elasticity", page_start=1, page_end=10)
    db.insert("reader_units", book_id=book, chapter_id=ch, ord=0, title="P", page_start=9, page_end=9, blocks=json.dumps(UNITS[1]), created_at=now_iso())
    assert anchors.replace_unplaced(db, book) == 1
    assert db.one("SELECT unit_id FROM passages WHERE id = ?", [pid])["unit_id"] is not None
    assert db.one("SELECT unit_id, quote FROM notes WHERE id = ?", [nid])["unit_id"] is None


def test_context_on_page():
    page = "Some words before the quote. The firm’s equi-\nlibrium price is here. And after it comes more."
    assert anchors.context_on_page(page, "firm's equilibrium price") == ("Some words before the quote. The", "is here. And after it comes more.")
    assert anchors.context_on_page(page, "nowhere on this page") == ("", "")


def test_long_quote_running_across_units(env):
    _, db, _ = env
    long_a = " ".join(f"Sentence {i} of the first part explains how a tax shifts the supply curve upward." for i in range(6))
    long_b = " ".join(f"Sentence {i} of the second part shows who bears the burden of the tax." for i in range(6))
    book, (u0, u1) = _book(db, [
        [{"i": 0, "type": "text", "md": "Before it all.", "page": 4}, {"i": 1, "type": "text", "md": long_a, "page": 4}],
        [{"i": 0, "type": "text", "md": long_b, "page": 5}, {"i": 1, "type": "text", "md": "After it all.", "page": 5}],
    ])  # fmt: skip
    a = anchors.place(db, book, long_a + " " + long_b, page=4)
    assert a is not None and (a.unit_id, a.start_block, a.end_block, a.start_offset) == (u0, 1, 1, 0)
    assert a.end_offset == len(long_a) - 1  # just past its last letter, as every anchor ends


def test_short_quote_is_not_placed_far_from_its_page(env):
    _, db, _ = env
    book, (u0, u1) = _book(db, UNITS)
    assert anchors.place(db, book, "elasticity matters", page=9).unit_id == u1
    assert anchors.place(db, book, "Taxes fall mostly", page=4) is None  # only on page 9, and too short to trust there
    assert anchors.place(db, book, "Taxes fall mostly", page=None).unit_id == u1
