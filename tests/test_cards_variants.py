"""New versions of cards, written by the scripted varier and checked by the Verifier (ported from
Study Reader's test_variants.py; verification is new in Margin, decision 4)."""

from __future__ import annotations

import json

import pytest

from margin.cards import grading, store, variants

from .cards_util import QUIZ

CALCULATION = {"type": "calculation", "question": "Rinse time?", "answer": "41", "unit": "s", "explanation": "", "page": 2}
CHOICE = {"type": "choice", "question": "How many legs?", "choices": ["Six", "Seven", "Eight"], "answer": 1, "explanation": "Seven.", "html": True}


def _card(db, fields, kind=None) -> int:
    kind = kind or fields["type"]
    group = store.add_group(db, kind, model_fields(fields), store.ensure_deck(db, "Zorblatts"))
    return store.group_cards(db, group)[0]["id"]


def model_fields(fields):
    from margin.cards import model

    return model.validate_question(fields)


def test_parse_new_versions():
    out = {"skip": False, "question": "Rinse time for 3 units?", "answer": "3/2*6", "unit": "s", "tolerance": None, "explanation": "Six a unit.", "exact_py": "def exact(p): return 9"}
    q, code = variants.parse(out, CALCULATION)
    assert q == {"type": "calculation", "question": "Rinse time for 3 units?", "explanation": "Six a unit.", "answer": "3/2*6", "unit": "s"} and "exact" in code
    assert variants.parse({**out, "skip": True}, CALCULATION) == (variants.SKIP, None)
    # Told to rephrase rather than skip, and multiple choice always gets new choices: no skip is kept.
    for bad, original in (
        ({**out, "skip": True}, {**CALCULATION, "varies": True}),
        ({**out, "answer": "lots"}, CALCULATION),
        ({**out, "exact_py": ""}, CALCULATION),
        ({**out, "question": "Rinse time?"}, CALCULATION),  # not a new version
        ({"choices": ["a", "b"], "answer": 0, "explanation": ""}, CHOICE),  # fewer choices
        ({"choices": ["a", "b", "c"], "answer": 3, "explanation": ""}, CHOICE),
    ):
        with pytest.raises(variants.Rejected):
            variants.parse(bad, original)
    q, code = variants.parse({"choices": ["Five", r"A brew of $\frac{1}{2}$", "Seven"], "answer": 2, "explanation": ""}, CHOICE)
    assert q["question"] == CHOICE["question"] and q["explanation"] == "Seven." and q["html"] and code is None
    assert grading.grade_local(q, {"choice": 2}) == "correct"


def test_requests_name_the_card_and_the_last_version():
    text, schema = variants._request({**CALCULATION, "varies": True}, {**CALCULATION, "answer": "9"}, "Zorblatts")
    assert '("Zorblatts")' in text and "<last_version>" in text and '"answer": "9"' in text and "exact_py" in schema["properties"]
    assert '"page"' not in text and "varies" not in text.split("</last_version>")[0] and "`skip`: false" in text
    text, schema = variants._request(CHOICE, None, "")
    assert "new set of choices" in text and "<last_version>" not in text and "3 choices" in text and "choices" in schema["properties"]


def test_which_cards_are_varied(env):
    _, db, _ = env
    ids = [_card(db, q) for q in QUIZ]
    rows = [store.card(db, i) for i in ids]
    # A choice card needs three choices for the Verifier; short answers and true/false are never varied.
    assert [variants.wants_variant(r) for r in rows] == [True, False, True, False]
    two = store.card(db, _card(db, {**CHOICE, "choices": ["a", "b"], "answer": 0}))
    marked = store.card(db, _card(db, {**CALCULATION, "varies": False}))
    assert not variants.wants_variant(two) and not variants.wants_variant(marked)


async def test_a_calculation_gets_new_numbers_once_verified(env):
    _, db, script = env
    card_id = _card(db, CALCULATION)
    v = await variants.make(db, card_id)
    assert v["answer"] == "18" and v["question"].startswith("A zorblatt is rinsed")
    row = store.card(db, card_id)
    assert variants.is_varied(row) and variants.shown(row)["answer"] == "18" and json.loads(row["data"])["answer"] == "41"
    assert ("varier", "vary") in script.calls and ("solver", "solve") in script.calls
    assert variants.version(variants.shown(row)) != variants.version(json.loads(row["data"]))
    # The next asks with the version shown last.
    await variants.make(db, card_id)
    from margin import llm as llm_mod

    assert "<last_version>" in [p for r, p in llm_mod.get_llm().calls if r == "varier"][-1]


async def test_a_version_that_fails_verification_is_thrown_away(env, caplog):
    _, db, _ = env
    caplog.set_level("INFO", logger="margin.cards.variants")
    for question, failed in (("Boil time?", "stated_answer"), ("Soak time?", "independent_solver")):  # its own code disagrees with its answer; the solver disagrees
        card_id = _card(db, {**CALCULATION, "question": question})
        store.update_card(db, card_id, variant=json.dumps({**CALCULATION, "answer": "7"}))  # an older version
        assert await variants.make(db, card_id) is None
        row = store.card(db, card_id)
        assert row["variant"] == "" and variants.shown(row)["question"] == question  # the original
        assert f"rejected ({failed}" in caplog.records[-1].getMessage()
    # The model failing is the same.
    card_id = _card(db, {**CALCULATION, "question": "Unknown to the script?"})
    assert await variants.make(db, card_id) is None and store.card(db, card_id)["variant"] == ""


async def test_multiple_choice_gets_new_choices_the_solver_agrees_with(env):
    _, db, script = env
    good = _card(db, CHOICE)
    v = await variants.make(db, good)
    assert v["choices"] == ["Seven", "Nine", "Five"] and v["answer"] == 0 and v["question"] == CHOICE["question"] and v["html"]
    bad = _card(db, {**CHOICE, "question": "Which colour is a zorblatt?", "choices": ["Blue", "Green", "Red"], "answer": 0})
    assert await variants.make(db, bad) is None and store.card(db, bad)["variant"] == ""
    assert script.calls.count(("solver", "solve")) == 2


async def test_cards_without_numbers_are_skipped_for_good_unless_marked(env):
    _, db, script = env
    card_id = _card(db, {**CALCULATION, "question": "How many legs does the standard zorblatt have?", "answer": "7"})
    assert await variants.make(db, card_id) == variants.SKIP
    row = store.card(db, card_id)
    assert not variants.is_varied(row) and not variants.wants_variant(row) and variants.shown(row)["answer"] == "7"
    n = len(script.calls)
    assert await variants.make(db, card_id) is None and len(script.calls) == n  # never asked again
    always = _card(db, {**CALCULATION, "question": "How many legs does the standard one have?", "answer": "7", "varies": True})
    assert await variants.make(db, always) is None and variants.wants_variant(store.card(db, always))


async def test_new_versions_can_be_turned_off(env):
    settings, db, script = env
    card_id = _card(db, CALCULATION)
    await variants.make(db, card_id)
    settings.cards_variants = False
    row = store.card(db, card_id)
    assert variants.shown(row)["answer"] == "41"  # shown as written, the version kept
    n = len(script.calls)
    assert await variants.make(db, card_id) is None and len(script.calls) == n
    settings.cards_variants = True
    assert variants.shown(store.card(db, card_id))["answer"] == "18"


async def test_an_edit_while_a_version_is_made_wins(env, monkeypatch):
    _, db, _ = env
    card_id = _card(db, CALCULATION)
    real = variants.check

    async def edited_meanwhile(llm, q, code):
        store.update_group(db, store.card(db, card_id)["group_id"], model_fields({**CALCULATION, "question": "Rinse time, edited?"}))
        return await real(llm, q, code)

    monkeypatch.setattr(variants, "check", edited_meanwhile)
    assert await variants.make(db, card_id) is None and store.card(db, card_id)["variant"] == ""
