"""speech.py's rules, ported with Study Reader's tests (tests/test_speech.py there)."""

import pytest

from margin.audio.speech import (
    MAX_CHARS, align_tokens, ends_sentence, math_symbols, sentence_ends, speak_text, speak_word, tex_to_speech,
)


@pytest.mark.parametrize("tex, spoken", [
    (r"\frac{a}{b}", "a over b"),
    (r"\dfrac{a+b}{c}", "the fraction a plus b over c"),
    (r"\frac12", "1 over 2"),
    (r"x^2 + y^3 = z^n", "x squared plus y cubed equals z to the n"),
    (r"x^{n+1}", "x to the power of n plus 1"),
    (r"A^T A^{-1} f'", "A transpose A inverse f prime"),
    (r"x_1 + x_{ij} + a_{n+1}", "x 1 plus x sub i j plus a sub n plus 1"),
    (r"\sqrt{x} + \sqrt[3]{y} + \sqrt[n]{z}", "the square root of x plus the cube root of y plus the n-th root of z"),
    (r"\alpha + \Gamma + \varepsilon", "alpha plus capital gamma plus epsilon"),
    (r"a \le b \neq c > d \approx e", "a is less than or equal to b is not equal to c is greater than d is approximately e"),
    (r"\sum_{i=1}^{n} x_i", "the sum from i equals 1 to n of x i"),
    (r"\int_a^b f(x)\,dx", "the integral from a to b of f of x d x"),
    (r"\lim_{x\to 0} f(x)", "the limit as x goes to 0 of f of x"),
    (r"f: A \to B", "f A to B"),
    (r"x \in \mathbb{R}", "x in the reals"),
    (r"\text{if } x > 0", "if x is greater than 0"),
    (r"\foo{xy}", "x y"),
    (r"\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}", "the matrix 1, 2; 3, 4"),
    (r"\left| x \right| + \|v\|", "the absolute value of x plus the norm of v"),
    (r"P(A \mid B) = P(A | B)", "P of A given B equals P of A given B"),
    (r"\hat{x} + \vec{v}", "x hat plus vector v"),
    (r"\binom{n}{k}", "n choose k"),
    (r"\log_2 n + \ln x + n!", "log base 2 n plus natural log x plus n factorial"),
    (r"\max_{x} f(x)", "the max over x of f of x"),
    (r"\begin{cases} 1 & x>0 \\ 0 & \text{otherwise}\end{cases}", "1 x is greater than 0, 0 otherwise"),
    (r"123 + 4.5", "123 plus 4.5"),
])
def test_tex_to_speech(tex, spoken):
    assert tex_to_speech(tex) == spoken


@pytest.mark.parametrize("tex", [r"\frac{a", "}}^", r"\sqrt[", r"\begin{pmatrix} 1 &", "|", r"\left", "_^{", "\\"])
def test_tex_to_speech_never_raises(tex):
    assert isinstance(tex_to_speech(tex), str)


def test_math_symbols():
    assert math_symbols("x² ≤ α − β") == "x squared is less than or equal to alpha minus beta"
    assert math_symbols("a≤b, x₁") == "a is less than or equal to b, x 1"
    assert math_symbols("10⁻³ and Γ") == "10 to the minus 3 and capital gamma"
    plain = "Nothing (to) see here."
    assert math_symbols(plain) is plain


@pytest.mark.parametrize("word, spoken", [
    ("e.g.,", "for example,"), ("i.e.", "that is"), ("Fig.", "Figure"), ("figs.", "Figures"), ("Eq.", "Equation"),
    ("(cf.", "(compare"), ("pp.", "pages"), ("§3.2", "section 3.2"), ("§§", "sections"), ("ﬁnd", "find"),
    ("hy­phen", "hyphen"), ("note↩", "note"), ("https://www.example.com/a/b?q=1", "example.com link"),
    ("(www.example.com).", "(example.com link)."), ("[a](b)", "[a] (b)"), ("x²", "x squared"),
])
def test_speak_word(word, spoken):
    assert speak_word(word) == spoken


@pytest.mark.parametrize("word, nxt, ends", [
    ("e.g.", "The", False), ("i.e.", "A", False), ("Fig.", "2", False), ("Dr.", "Smith", False),
    ("al.", "2020", False), ("3.14", "is", False), ("J.", "R.", False), ("R.", "Tolkien", False),
    ('"Stop."', "He", True), ("home.", "Then", True), ("etc.", "and", False), ("etc.", "The", True),
    # "?" and "!" end even after an abbreviation, but not before a lowercase word.
    ("Wait?", "no", False), ("Wait?", "No", True), ("etc.?", "So", True),
    ("so…", "Then", True), ("so…", "then", False), ("follows:", "First", False), ("end.", None, True),
    ("end", None, False),
])
def test_ends_sentence(word, nxt, ends):
    assert ends_sentence(word, nxt) is ends


def test_sentence_ends():
    words = "See Fig. 2 by Dr. Smith et al. 2020. J. R. R. Tolkien wrote it. Done".split()
    assert sentence_ends(words) == [9, 15, 16]
    assert sentence_ends([]) == []


def test_sentence_ends_caps_long_sentences():
    words = ["alpha,"] * 40 + ["beta"] * 100
    ends = sentence_ends(words)
    assert ends[-1] == len(words)
    starts = [0] + ends[:-1]
    lengths = [len(" ".join(words[a:b])) for a, b in zip(starts, ends)]
    assert all(n <= MAX_CHARS for n in lengths)
    assert words[ends[0] - 1].endswith(",") and lengths[0] > 250


def test_speak_text():
    assert speak_text(r"So $x^2$ and $$\frac{a}{b}$$, or \(y\).") == "So x squared and a over b, or y."
    assert speak_text("It costs $5 and $10 (e.g. lunch).") == "It costs $5 and $10 (for example lunch)."
    # Escaped dollar signs inside math are currency, not the end of the math.
    assert speak_text(r"Pizza at $p_1 = \$1$ and income $Y = \$50$.") == \
        "Pizza at p 1 equals 1 dollars and income Y equals 50 dollars."


def test_align_tokens():
    text = "Hello, world. It's 3 o'clock."
    tokens = [("Hello", 0.0, 0.4), (",", 0.4, 0.5), ("world", 0.5, 0.9), ("zebra", 0.9, 1.0), (".", 1.0, 1.1),
              ("it's", 1.2, 1.4), ("3", None, 1.6), ("o'clock", 1.6, 2.0), ("  ", 2.0, 2.1)]
    assert align_tokens(text, tokens) == [
        (0.0, 0.4, 0, 5), (0.5, 0.9, 7, 12), (1.2, 1.4, 14, 18), (1.6, 2.0, 21, 28)]
    assert align_tokens("a b", [("far", 0.0, 1.0)]) == []


def test_bullets_and_boxes_are_not_read():
    assert speak_word("■A") == "A" and speak_word("■") == "" and speak_word("• item") == "item"


# ---------------------------------------------------------------------- narration (audio/narrate.py)

import asyncio  # noqa: E402

from margin.audio import narrate  # noqa: E402


def _words(s: narrate.Sentence, md: str) -> list[tuple[str, str]]:
    return [(s.text[a:b], md[x:y]) for a, b, x, y in s.words]


def test_a_block_is_said_by_the_rules_with_each_word_where_it_is():
    md = "So **the** value is $x^2$. See [the page](https://x.example/z) e.g. here."
    s1, s2 = narrate.rule_sentences({"i": 4, "type": "para", "md": md})
    assert (s1.text, s1.block, md[s1.start : s1.end]) == ("So the value is x squared.", 4, "So **the** value is $x^2$.")
    assert _words(s1, md) == [("So", "So"), ("the", "the"), ("value", "value"), ("is", "is"), ("x squared.", "$x^2$.")]
    assert s2.text == "See the page for example here." and ("for example", "e.g.") in _words(s2, md)
    assert s1.pause == narrate.PAUSE and s2.pause == narrate.LONG_PAUSE  # a longer pause after a block


def test_headings_and_list_items_end_with_a_full_stop():
    (h,) = narrate.rule_sentences({"i": 0, "type": "heading", "md": "Section 2: The **Value**"})
    assert h.text == "Section 2: The Value."
    items = narrate.rule_sentences({"i": 1, "type": "list", "md": "- apples and pears\n- bananas\n1. three"})
    assert [s.text for s in items] == ["apples and pears.", "bananas.", "three."]
    q = narrate.rule_sentences({"i": 2, "type": "quote", "md": "> A quoted line\n> goes on. More."})
    assert [s.text for s in q] == ["A quoted line goes on.", "More."]


def test_what_is_not_read():
    blocks = [
        {"i": 0, "type": "figure", "md": "A teapot"},
        {"i": 1, "type": "para", "md": "Filler.", "role": "cut"},
        {"i": 2, "type": "quote", "md": "> Footnote 1.", "role": "aside"},
        {"i": 3, "type": "para", "md": "```\ncode()\n```"},
        {"i": 4, "type": "para", "md": "Read this."},
    ]
    assert [b["i"] for b in narrate.spoken_blocks(blocks)] == [4]


def test_the_narrator_is_called_only_for_tables_and_dense_maths(env):
    s, db, script = env
    calls = []

    def handler(role, system, prompt, schema, docs):
        calls.append(role)
        assert role == "narrator" and "<block>" in prompt
        return {"spoken": "A table of two days. On Monday, the tea is cold. On Tuesday, it is warm."}

    from margin import llm as llm_mod

    fake = llm_mod.FakeLLM(handler)
    dense = "$$\\begin{aligned} a &= b + c \\\\ d &= e \\\\ f &= g \\end{aligned}$$"
    blocks = [
        {"i": 0, "type": "heading", "md": "Tea"},
        {"i": 1, "type": "para", "md": "Simple maths like $x = 1$ is read by the rules."},
        {"i": 2, "type": "table", "md": "| Day | Tea |\n| --- | --- |\n| Monday | Cold |\n| Tuesday | Warm |"},
        {"i": 3, "type": "math", "md": "$$\\frac{a}{b}$$"},
        {"i": 4, "type": "math", "md": dense},
    ]
    assert [narrate.needs_model(b) for b in blocks] == [False, False, True, False, True]
    sentences, n_model, complete = asyncio.run(narrate.build(blocks, fake))
    assert calls == ["narrator", "narrator"] and n_model == 2 and complete
    table = [x for x in sentences if x.block == 2]
    assert [x.text for x in table] == ["A table of two days.", "On Monday, the tea is cold.", "On Tuesday, it is warm."]
    assert all((x.start, x.end, x.words) == (0, len(blocks[2]["md"]), []) for x in table)  # highlighted as a whole
    assert next(x for x in sentences if x.block == 3).text == "a over b"  # a simple formula: by the rules
    assert [x.text for x in sentences if x.block == 1] == ["Simple maths like x equals 1 is read by the rules."]


def test_a_narration_is_kept_and_written_again_when_the_unit_changes(env, epub_path):
    import json

    from margin.ingest.structure import add_book
    from margin.pipeline import reader

    s, db, script = env
    book_id, _ = add_book(epub_path)
    ch = db.one("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord LIMIT 1", [book_id])["id"]
    db.run("UPDATE books SET mode = 'read' WHERE id = ?", [book_id])
    from margin.pipeline.build import Builder, JobCtx

    asyncio.run(Builder(JobCtx(db, None)).prepare_text([ch]))
    reader.ensure_units(db, ch)
    u = db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch])
    blocks = json.loads(u["blocks"])
    blocks.append({"i": len(blocks), "type": "table", "md": "| a | b |\n| --- | --- |\n| 1 | 2 |", "page": blocks[-1]["page"]})
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [json.dumps(blocks), u["id"]])
    script_calls = []
    from margin import llm as llm_mod

    def handler(role, system, prompt, schema, docs):
        script_calls.append(role)
        return {"spoken": "One table: a is 1 and b is 2."}

    llm_mod.set_llm(llm_mod.FakeLLM(handler))
    n1 = asyncio.run(narrate.narration(db, u["id"]))
    n2 = asyncio.run(narrate.narration(db, u["id"]))
    assert n1 == n2 and script_calls == ["narrator"]  # kept: the narrator is not asked twice
    assert n1["model_blocks"] == 1 and n1["sentences"][-1]["text"] == "One table: a is 1 and b is 2."
    blocks[0]["md"] = blocks[0]["md"] + " Changed."
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [json.dumps(blocks), u["id"]])
    n3 = asyncio.run(narrate.narration(db, u["id"]))
    assert n3["key"] != n1["key"] and db.val("SELECT COUNT(*) FROM narrations WHERE unit_id = ?", [u["id"]]) == 1
    # A narrator that cannot be reached: the rules stand in, and nothing is kept (asked again next time).
    blocks[0]["md"] += " Again."
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [json.dumps(blocks), u["id"]])

    def down(role, system, prompt, schema, docs):
        raise RuntimeError("no usage left")

    llm_mod.set_llm(llm_mod.FakeLLM(down))
    n4 = asyncio.run(narrate.narration(db, u["id"]))
    assert n4["sentences"][-1]["text"] == "a, b. 1, 2." and db.val("SELECT COUNT(*) FROM narrations WHERE key = ?", [n4["key"]]) == 0


def test_migration_keeps_todays_database(tmp_path):
    """A database made by the schema before Phase 9 (tests/fixtures/schema_before_phase9.sql)
    gains books.source_url and the narrations and audio_parts tables, and keeps its rows."""
    import sqlite3
    from pathlib import Path

    from margin.db import DB

    old = (Path(__file__).parent / "fixtures" / "schema_before_phase9.sql").read_text()
    path = tmp_path / "live.db"
    con = sqlite3.connect(path)
    con.executescript(old)
    now = "2026-12-03T00:00:00+00:00"
    con.execute("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at, mode) VALUES (7, 'Bayes rule', 'pdf', '/b.pdf', 'h7', 3, ?, 'read')", [now])
    con.execute("INSERT INTO chapters (id, book_id, ord, title, page_start, page_end) VALUES (1, 7, 0, 'Main', 1, 3)")
    con.execute("INSERT INTO reader_units (id, book_id, chapter_id, ord, title, blocks, n_words, status, created_at, opened_at) VALUES (3, 7, 1, 0, 'Main', '[]', 10, 'text', ?, ?)", [now, now])
    con.execute(
        "INSERT INTO book_imports (source_ref, book_id, title, source_url, last_page, matched, created_at, updated_at) VALUES ('study-reader:book:5', 7, 'Bayes rule', 'https://www.lesswrong.com/w/bayes-rule', 2, 'added', ?, ?)",
        [now, now],
    )
    con.commit()
    con.close()
    d = DB(path)
    b = d.one("SELECT * FROM books WHERE id = 7")
    assert (b["title"], b["format"], b["mode"], b["source_url"]) == ("Bayes rule", "pdf", "read", None)
    assert d.one("SELECT opened_at FROM reader_units WHERE id = 3")["opened_at"] == now
    assert d.val("SELECT source_url FROM book_imports") == "https://www.lesswrong.com/w/bayes-rule"
    assert d.val("SELECT COUNT(*) FROM narrations") == 0 and d.val("SELECT COUNT(*) FROM audio_parts") == 0
    d.run("INSERT INTO narrations (unit_id, key, sentences, created_at) VALUES (3, 'k', '[]', ?)", [now])
    d2 = DB(path)  # opened again: nothing changes
    assert d2.val("SELECT COUNT(*) FROM narrations") == 1 and d2.val("SELECT COUNT(*) FROM books") == 1
