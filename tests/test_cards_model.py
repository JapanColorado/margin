"""Cards: their types and fields, decks, groups and tags (ported from Study Reader's
test_questions.py and test_quiz.py)."""

from __future__ import annotations

import json
import time

import pytest

from margin.cards import grading, model, schedule, store

from .cards_util import NOW, QUIZ

FILL_IN = r"In {{c1::equilibrium::where}}, \(\rho = {{c2::0}}\) and {{c1::<b>surface</b>}}"


# -- the model ------------------------------------------------------------------------------
def test_fill_in_cards_and_sides():
    fields = {"text": FILL_IN, "extra": "Gauss"}
    assert model.card_ords("fill_in", fields) == [0, 1]
    one = model.card_data("fill_in", fields, 0)
    assert one["type"] == "fill_in" and one["html"] and one["explanation"] == "Gauss"
    assert one["question"] == r'In <span class="cloze">[where]</span>, \(\rho = 0\) and <span class="cloze">[…]</span>'
    two = model.card_data("fill_in", fields, 1)
    assert r"\htmlClass{cloze}{\text{[\dots]}}" in two["question"] and "<b>surface</b>" in two["question"]
    assert r"\htmlClass{cloze}{0}" in two["answer"]
    assert model.answer_text(one) == "equilibrium … surface"
    assert model.plain(FILL_IN) == r"In equilibrium, \(\rho = 0\) and surface"
    assert model.renumber_next(FILL_IN) == 3
    with pytest.raises(model.CardError):
        model.check("fill_in", {"text": "no deletions"})


def test_fill_in_math_holding_closing_braces():
    text = r"\(\omega_0\) = {{c1::\(\frac{1}{\sqrt{LC}}\)}}, called {{c2::resonance::what}}"
    assert model.card_ords("fill_in", {"text": text}) == [0, 1]
    assert model.fill_in_side(text, 1, True) == r'\(\omega_0\) = <span class="cloze">\(\frac{1}{\sqrt{LC}}\)</span>, called resonance'
    assert model.fill_in_side(text, 2, False).endswith(r'\(\frac{1}{\sqrt{LC}}\), called <span class="cloze">[what]</span>')


def test_unclosed_blank_before_much_math_is_fast():
    start = time.perf_counter()
    for math in (r"\(x\) ", r"\[x\] ", "$$x$$ ", "$x$ "):
        text = "{{c1::" + math * 2000
        assert model.card_ords("fill_in", {"text": text}) == []
        assert model.fill_in_side(text + "}}", 1, True).startswith('<span class="cloze">' + math)
        assert model.renumber_next(text) == 1
    assert time.perf_counter() - start < 1  # backtracking took seconds at 18 spans
    assert model.plain(r"{{c1::\(a}} b") == r"\(a b"  # math that doesn't close before the last }} is just characters


def test_math_spans_hold_escaped_dollars():
    text = r"Pizza ($q_1$) at $p_1 = \$1$, income $Y = \$50$; it costs \$5 or $5 and $6."
    assert [text[a:b] for a, b in model.math_spans(text)] == ["$q_1$", r"$p_1 = \$1$", r"$Y = \$50$"]


def test_rows_keep_formulas_for_the_page_to_draw():
    # Every delimiter comes back as \(…\); inside a formula nothing is a tag, an escape or a mark.
    text = r"**Find** $a<b$ and \(c > d\), then $$x^2 *y* z$$ or \[\frac{a}{b} \\ c\] for \$5 <i>now</i>"
    assert model.plain(text, math=True) == r"Find \(a<b\) and \(c > d\), then \(x^2 *y* z\) or \(\frac{a}{b} \\ c\) for $5 now"
    assert model.plain(r"**Find** \(x\) or $y$") == r"Find \(x\) or $y$"  # without math (stored sort text): as before
    assert model.plain("$x$ &amp; $a &lt; b$", math=True) == r"\(x\) & \(a < b\)"
    # A blank inside a formula is a formula of its own in the Answer column.
    data = model.card_data("fill_in", {"text": r"So \(\omega = {{c1::\sqrt{k}}}\), the {{c2::rate}}"}, 0)
    assert model.answer_text(data, math=True) == r"\(\sqrt{k}\)" and model.answer_text(data) == r"\sqrt{k}"
    # A long row is never cut inside a formula.
    long = "x" * 290 + r" $\frac{1}{2} + \frac{1}{3}$ end"
    assert model.sort_text("self_check", {"front": long}, math=True) == "x" * 290
    assert model.sort_text("self_check", {"front": "$" + "y" * 400 + "$"}, math=True) == r"\(" + "y" * 400 + r"\)"
    assert model.sort_text("self_check", {"front": long}) == model.plain(long)[:300]


def test_both_ways_image_labels_tags_and_media():
    assert model.card_ords("both_ways", {"front": "a", "back": "b"}) == [0, 1]
    back = model.card_data("both_ways", {"front": "a", "back": "b"}, 1)
    assert (back["question"], back["answer"]) == ("b", "a")
    shapes = model.parse_image_labels(
        "{{c1::image-occlusion:rect:left=.1:top=.2:width=.3:height=.1:oi=1}}<br>{{c2::image-occlusion:polygon:points=0.1,0.2 0.3,0.4 0.5,0.1}}"
    )
    assert shapes[0] == {"ord": 1, "shape": "rect", "left": 0.1, "top": 0.2, "width": 0.3, "height": 0.1, "oi": True}
    assert shapes[1]["points"] == [[0.1, 0.2], [0.3, 0.4], [0.5, 0.1]]
    assert model.card_ords("image_labels", {"image": "a.png", "shapes": shapes}) == [0, 1]
    assert model.split_tags("a, b  a  c::d") == ["a", "b", "c::d"] and model.join_tags(["a", "b"]) == " a b "
    # Media by bare name (as Study Reader and Anki store it) or by the URL that serves it; never another site's.
    fields = {"front": '<img src="x.png"> ![](/api/media/y.jpg)', "back": "![](http://e/z.png) ![](../up.png)"}
    assert model.media_files("self_check", fields) == ["x.png", "y.jpg"]
    assert model.media_url("y.jpg") == "/api/media/y.jpg" and model.media_name("/api/media/a/b.png") is None


def test_old_type_names_and_question_checks():
    assert [model.kind_name(k) for k in ("flashcard", "reversed", "cloze", "occlusion", "numeric", "written", "free")] == [
        "self_check", "both_ways", "fill_in", "image_labels", "calculation", "short_answer", "short_answer"
    ]  # fmt: skip
    q = model.validate_question({"type": "free", "question": "Why?", "answer": ["tea", "static"], "rubric": ["tea", "static"]})
    assert q["type"] == "short_answer" and q["rubric"] == "- tea\n- static"
    assert model.validate_question({"type": "tf", "question": "Q?", "answer": "false"})["answer"] is False
    calc = model.validate_question({"type": "numeric", "question": "Q?", "answer": "sqrt(2)/2", "tolerance": 0.01, "varies": False})
    assert calc["tolerance"] == 0.01 and calc["varies"] is False and model.expected_value(calc["answer"]) == pytest.approx(0.70710678)
    for bad in ({"type": "essay", "question": "x"}, {"type": "choice", "question": "x", "choices": ["a"], "answer": 0},
                {"type": "calculation", "question": "x", "answer": "seven"}, {"type": "truefalse", "question": "x", "answer": "maybe"}):  # fmt: skip
        with pytest.raises(model.CardError):
            model.validate_question(bad)
    with pytest.raises(model.CardError):
        model.clean_fields("self_check", {"front": " ", "back": "b"})
    assert model.clean_fields("choice", {"question": "Q", "choices": ["a", "b"], "answer": 1, "page": 3}) == {
        "type": "choice", "question": "Q", "explanation": "", "choices": ["a", "b"], "answer": 1
    }  # fmt: skip


def test_text_sort_search_and_section_tags():
    assert model.sort_text("choice", QUIZ[0]) == "How many legs?"
    assert "Seven" in model.search_text("choice", QUIZ[0]) and model.answer_text(QUIZ[0]) == "Seven"
    assert model.sort_text("image_labels", {"image": "/api/media/abc.png", "shapes": []}) == "(image) abc.png"
    assert model.section_tag("The Zorblatt Manual", "Chapter 1: Rinsing, mostly", "1.1 Cold tea") == "The_Zorblatt_Manual::Chapter_1:_Rinsing_mostly::1.1_Cold_tea"
    assert model.clean_tag("a b::c\0d") == "a_b::c_d" and model.section_tag("Book") is None


# -- grading --------------------------------------------------------------------------------
def test_local_grading_and_derived_ratings():
    choice, tf, calculation, short = QUIZ
    assert grading.grade_local(choice, {"choice": 1}) == "correct" and grading.grade_local(choice, {"choice": 0}) == "incorrect"
    assert grading.grade_local(tf, {"value": False}) == "correct" and grading.grade_local(tf, {"value": True}) == "incorrect"
    assert grading.grade_local(calculation, {"text": "41"}) == "correct"
    assert grading.grade_local(calculation, {"text": "82/2"}) == "correct"
    assert grading.grade_local(calculation, {"latex": "40.7"}) == "correct"  # within 1%
    assert grading.grade_local(calculation, {"text": "40"}) == "incorrect"
    assert grading.grade_local({**calculation, "tolerance": 1.5}, {"text": "40"}) == "correct"
    root = {"type": "calculation", "answer": "sqrt(2)/2"}
    assert grading.grade_local(root, {"text": "sqrt(2)/2"}) == "correct" and grading.grade_local(root, {"text": "0.7071"}) == "correct"
    for bad in ({"text": "1/("}, {"text": ""}):
        with pytest.raises(grading.AnswerError):
            grading.grade_local(calculation, bad)
    with pytest.raises(grading.AnswerError):
        grading.grade_local(choice, {"choice": 7})
    # wrong → Missed whatever the tap; right at 40 / 70 / 95% → Shaky / Got it / Easy
    assert [grading.rating_for("incorrect", c) for c in (1, 2, 3)] == [1, 1, 1]
    assert [grading.rating_for("correct", c) for c in (1, 2, 3)] == [2, 3, 4]
    assert grading.rating_for("partial", 3) == 2 and grading.rating_for("correct", None) == 3
    assert grading.rubric_points(short) == ["mentions tea"] and grading.rubric_points({**short, "rubric": "- tea\n- static"}) == ["tea", "static"]
    assert grading.rubric_points({**short, "rubric": ""}) == ["To calibrate."]
    assert grading.verdict_of({"passed": False, "score": 0.5}) == "partial" and grading.verdict_of({"passed": False, "score": 0}) == "incorrect"


# -- groups and decks ---------------------------------------------------------------------
def test_groups_decks_and_editing(env):
    _, db, _ = env
    deck = store.ensure_deck(db, " Physics :: Lesson 1 ")
    assert [d["name"] for d in store.decks(db)] == ["Physics", "Physics::Lesson 1"]
    group = store.add_group(db, "fill_in", {"text": FILL_IN, "extra": ""}, deck, tags=["exam", "ch1"])
    cards = store.group_cards(db, group)
    assert [c["ord"] for c in cards] == [0, 1] and all(c["deck_id"] == deck for c in cards)
    assert store.group(db, group)["tags"] == " exam ch1 " and "equilibrium" in store.group(db, group)["search_text"]

    # A new blank makes a card; one taken out loses its card.
    store.update_group(db, group, {"text": "{{c1::a}} {{c3::b}}", "extra": ""})
    assert [c["ord"] for c in store.group_cards(db, group)] == [0, 2]
    assert store.group_cards(db, group)[0]["id"] == cards[0]["id"]

    store.add_tags(db, [group], ["new"])
    store.remove_tags(db, [group], ["CH1"])
    assert store.group(db, group)["tags"].split() == ["exam", "new"]
    store.add_tags(db, [group], ["EXAM", "New", "late", "LATE"])  # tags are told apart without case
    assert store.group(db, group)["tags"].split() == ["exam", "new", "late"]
    store.remove_tags(db, [group], ["late"])
    store.rename_tag(db, "exam", "test::final")
    assert store.all_tags(db) == ["new", "test::final"]

    # Renaming a deck moves its subdecks; onto an existing name, it merges.
    other = store.ensure_deck(db, "Maths")
    store.rename_deck(db, store.deck_by_name(db, "Physics")["id"], "Science::Physics")
    assert store.deck(db, deck)["name"] == "Science::Physics::Lesson 1"
    store.rename_deck(db, other, "Science::Physics::Lesson 1")
    assert store.deck(db, other) is None and store.deck_by_name(db, "Science::Physics::Lesson 1")["id"] == deck
    with pytest.raises(ValueError):
        store.rename_deck(db, store.deck_by_name(db, "Science")["id"], "Science::Inner")
    assert store.delete_deck(db, store.deck_by_name(db, "Science")["id"]) == 2
    assert store.group(db, group) is None and [d["name"] for d in store.decks(db)] == []


def test_edits_never_lose_reviewed_cards_or_revive_deleted_ones(env):
    _, db, _ = env
    deck = store.ensure_deck(db, "D")
    group = store.add_group(db, "fill_in", {"text": "{{c1::a}} {{c2::b}} {{c3::c}}"}, deck, now=NOW)
    c1, c2, c3 = store.group_cards(db, group)
    schedule.review(db, c2["id"], 3, now=NOW)
    # Retyping c2 and c3 (an autosave mid-edit has neither): the reviewed card stays, the new one goes.
    store.update_group(db, group, {"text": "{{c1::a}} b c"})
    assert {c["id"] for c in store.group_cards(db, group)} == {c1["id"], c2["id"]}
    store.update_group(db, group, {"text": "{{c1::a}} {{c2::B}} {{c3::c}}"})
    cards = {c["ord"]: c for c in store.group_cards(db, group)}
    assert cards[1]["id"] == c2["id"] and "B" in cards[1]["data"] and len(store.reviews(db, c2["id"])) == 1 and 2 in cards

    # A deleted card isn't brought back by editing its group.
    store.delete_cards(db, [c1["id"]])
    store.update_group(db, group, {"text": "{{c1::a}} {{c2::B}} {{c3::c}} fixed typo"})
    assert 0 not in {c["ord"] for c in store.group_cards(db, group)}
    # A group whose last card is deleted goes with it.
    store.delete_cards(db, [c["id"] for c in store.group_cards(db, group)])
    assert store.group(db, group) is None


def test_editing_a_card_drops_its_new_version(env):
    _, db, _ = env
    deck = store.ensure_deck(db, "D")
    group = store.add_group(db, "calculation", QUIZ[2], deck)
    (card,) = store.group_cards(db, group)
    store.update_card(db, card["id"], variant=json.dumps({**QUIZ[2], "answer": "12"}))
    store.update_group(db, group, dict(QUIZ[2]))  # the same: kept
    assert store.card(db, card["id"])["variant"]
    store.update_group(db, group, {**QUIZ[2], "question": "Rinse time in seconds?"})
    assert store.card(db, card["id"])["variant"] == ""


def test_removing_a_tag_removes_its_children(env):
    _, db, _ = env
    group = store.add_group(db, "self_check", {"front": "f"}, store.ensure_deck(db, "D"), tags=["A", "A::B", "C"])
    store.rename_tag(db, "A", "")
    assert store.group(db, group)["tags"] == " C "


def test_scopes_cover_decks_books_tags_concepts_and_cards(env):
    from .cards_util import add_book, quiz_cards

    _, db, _ = env
    book = add_book(db)
    ids = quiz_cards(db, book, tags=["Zorblatt::Ch1::Rinsing"])
    other = store.add_group(db, "self_check", {"front": "x", "back": "y"}, store.ensure_deck(db, "Top::Sub"), tags=["misc"])
    (loose,) = store.group_cards(db, other)

    def ids_in(scope):
        return sorted(c["id"] for c in store.cards(db, scope=scope))

    top = store.deck_by_name(db, "Top")["id"]
    assert ids_in(store.Scope(decks=[top])) == [loose["id"]]  # subdecks included
    assert ids_in(store.Scope(books=[book])) == ids
    assert ids_in(store.Scope(tags=["Zorblatt::Ch1"])) == ids and ids_in(store.Scope(tags=["Zorblatt::Ch"])) == []
    assert ids_in(store.Scope(cards=[ids[0]], decks=[top])) == sorted([ids[0], loose["id"]])  # several at once: their union
    assert ids_in(store.EVERYTHING) == sorted([*ids, loose["id"]])


def test_calculation_cards_read_answers_with_the_calculators_language():
    """A calculation card's answer is read by the one answer grammar (margin.calc through
    util.parse_number): expressions count by their value, the forms that do the work are refused."""
    data = {"type": "calculation", "answer": "sqrt(2)/2"}
    for text in ("0.7071", "sqrt(2)/2", "1/sqrt(2)", "2^(-1/2)", "70.71%"):
        assert grading.grade_local(data, {"text": text}) == "correct", text
    assert grading.grade_local(data, {"text": "0.7"}) == "incorrect"
    for text in ("abc", "diff(x^2, x)", "solve(x^2 = 2, x)"):
        with pytest.raises(grading.AnswerError):
            grading.grade_local(data, {"text": text})
