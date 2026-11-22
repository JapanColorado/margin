"""Unit tests for the pieces that must be right on their own."""

from __future__ import annotations

import random

import numpy as np
import pytest

from crucible.diagnostic.model import SLIP, Candidate, DiagnosticModel, likelihoods, state_of
from crucible.grading import is_correct, prediction_verdict
from crucible.ingest.chunk import chunk_chapter
from crucible.ingest.pdf import TocEntry, chapters_from_toc, is_front_or_back_matter
from crucible.pipeline import graphops, verify
from crucible.sandbox.jsrunner import run_sim
from crucible.sandbox.pyrunner import run_exact
from crucible.util import NumberParseError, parse_number, quote_in_text, wilson

# ---------------------------------------------------------------- numbers and grading


@pytest.mark.parametrize(
    "text,value",
    [("0.3", 0.3), (".3", 0.3), ("3/10", 0.3), ("30%", 0.3), ("1 - (5/6)^4", 1 - (5 / 6) ** 4), ("$1,250", 1250.0), ("2*sqrt(9)", 6.0), ("−0.5", -0.5), (" 1/11 ", 1 / 11)],
)
def test_parse_number(text, value):
    assert parse_number(text) == pytest.approx(value)


@pytest.mark.parametrize("text", ["", "abc", "1/0", "__import__('os')", "9**9**9", "x+1", "1;2"])
def test_parse_number_rejects(text):
    with pytest.raises(NumberParseError):
        parse_number(text)


def test_grading_accepts_rounding_but_not_sloppiness():
    assert is_correct(0.42, 5 / 12)  # 0.4167 rounded to 2 s.f.
    assert is_correct(0.417, 5 / 12)
    assert is_correct(0.012, 0.0123)
    assert not is_correct(0.0, 0.0046)  # a small probability is not "about zero"
    assert not is_correct(0.5, 5 / 12)
    assert is_correct(36, 36, integer=True)
    assert not is_correct(36.4, 36, integer=True)


def test_prediction_verdicts():
    prob = {"kind": "probability"}
    assert prediction_verdict(0.10, 1 / 11, prob) == "hit"
    assert prediction_verdict(1 / 6, 1 / 11, prob) == "miss"
    assert prediction_verdict(0.15, 1 / 11, prob) == "near"
    assert prediction_verdict(36, 36, {"kind": "number", "integer": True}) == "hit"
    assert prediction_verdict(35, 36, {"kind": "number", "integer": True}) == "near"


def test_wilson_interval():
    lo, hi = wilson(1, 50)
    assert 0 < lo < 0.02 < hi < 0.11
    assert wilson(0, 0) == (None, None)


def test_quote_matching_survives_markup_and_ligatures():
    text = "The **General Multiplication Rule.** $Pr(A \\& B) = Pr(A \\mid B)Pr(B)$. The intuitive idea is, ﬁrst ask yourself how likely A is."
    assert quote_in_text("first ask yourself how likely A is", text)
    assert quote_in_text("The General Multiplication Rule", text)
    assert not quote_in_text("Bayes' theorem relates the posterior to the prior", text)


# ---------------------------------------------------------------- chunking and structure


def test_chunking_tracks_pages_sections_and_exercises():
    pages = [
        (10, "# 3 Dice\n\nOpening paragraph that ends mid"),
        (11, "sentence across the page break.\n\n## 3.1 Rules\n\nA rule.\n\n## Exercises\n\n1. First question?\n\n2. Second question?"),
        (12, "## 3.2 After\n\nBack to prose."),
    ]
    chunks = chunk_chapter(pages)
    assert "mid sentence across the page break." in chunks[0].text
    assert (chunks[0].page_start, chunks[0].page_end) == (10, 11)
    kinds = {c.section: c.kind for c in chunks}
    assert kinds["Exercises"] == "exercises" and kinds["3.2 After"] == "prose" and kinds["3.1 Rules"] == "prose"


def test_chapter_level_skips_parts_and_keeps_childless_front_matter():
    toc = [TocEntry(1, "Preface", 5), TocEntry(1, "Part I", 9)]
    toc += [TocEntry(2, f"Chapter {i}", 10 + 10 * i) for i in range(1, 7)]
    toc += [TocEntry(3, "A section", 21), TocEntry(1, "Part II", 80), TocEntry(2, "Later", 81)]
    spans = chapters_from_toc(toc, 100)
    titles = [s.title for s in spans]
    assert titles[0] == "Preface" and "Part I" not in titles and "A section" not in titles
    assert spans[1].page_start == 20 and spans[1].page_end == 29
    assert spans[-1].page_end == 100
    assert is_front_or_back_matter("Preface") and is_front_or_back_matter("Solutions to Selected Exercises")
    assert not is_front_or_back_matter("Conditional Probability")


# ---------------------------------------------------------------- graph operations


def test_cycle_detection_and_breaking():
    edges = [{"src": 1, "dst": 2, "confidence": 0.9}, {"src": 2, "dst": 3, "confidence": 0.8}, {"src": 3, "dst": 1, "confidence": 0.2}]
    assert graphops.find_cycle([(e["src"], e["dst"]) for e in edges]) is not None
    removed = graphops.break_cycles(edges)
    assert [(e["src"], e["dst"]) for e in removed] == [(3, 1)]  # the least confident edge goes
    assert graphops.would_create_cycle([(1, 2), (2, 3)], 3, 1)
    assert not graphops.would_create_cycle([(1, 2), (2, 3)], 1, 3)


# ---------------------------------------------------------------- sandboxes


async def test_python_sandbox_runs_good_code_and_blocks_bad():
    good = await run_exact("from fractions import Fraction\ndef exact(p):\n    return Fraction(p['a'], 10)\n", [{"a": 3}])
    assert good[0].ok and good[0].value == pytest.approx(0.3) and good[0].text == "3/10"
    for code in (
        "import os\ndef exact(p): return 1",
        "import subprocess\ndef exact(p): return 1",
        "def exact(p): return open('/etc/passwd').read()",
        "def exact(p): return ().__class__.__bases__[0]",
        "def exact(p): return __import__('os').getpid()",
        "def exact(p): return float('nan')",
    ):
        res = await run_exact(code, [{}])
        assert not res[0].ok, code
    slow = await run_exact("def exact(p):\n    while True: pass\n", [{}], timeout=3)
    assert not slow[0].ok and "timed out" in slow[0].error


async def test_js_sandbox_runs_sims_and_blocks_escape():
    sim = "function trial(p, rng) { const a = rng.int(1, 6), b = rng.int(1, 6); if (a + b < 8) return null; return a === 6 || b === 6; }"
    res = (await run_sim(sim, [{}], batches=20, batch_size=5000))[0]
    assert res.ok and abs(res.estimate - 0.6) < 5 * res.se + 1e-9 and 0 < res.accepted < res.n
    for code in (
        "function trial(p, rng) { return require('fs').readFileSync('/etc/passwd').length }",
        "function trial(p, rng) { return process.pid }",
        "function trial(p, rng) { return this.constructor.constructor('return process')().pid }",
        "function trial(p, rng) { return 'not a number' }",
        "const nope = 1;",
    ):
        bad = (await run_sim(code, [{}], batches=2, batch_size=10))[0]
        assert not bad.ok, code


# ---------------------------------------------------------------- the verifier


def _item(exact_py, sim_js, params=None, kind="probability"):
    return {
        "kind": "numeric", "setup_md": "A bag has {{red}} red and 2 blue marbles." if params else "A fair die is rolled.",
        "question_md": "What is the probability?", "answer": {"kind": kind, "unit": None, "integer": False},
        "params": params or [], "estimand": "mean", "exact_py": exact_py, "sim_js": sim_js,
    }


async def test_verifier_accepts_agreement_and_rejects_disagreement():
    good = _item("from fractions import Fraction\ndef exact(p):\n    return Fraction(1, 3)\n", "function trial(p, rng) { return rng.int(1, 6) > 4; }")
    rep, facts = await verify.verify_numeric_local(good, need_sim=True)
    assert rep.ok and facts["exact"] == pytest.approx(1 / 3) and facts["outcome"] == "bernoulli"

    wrong = _item("def exact(p):\n    return 0.5\n", "function trial(p, rng) { return rng.int(1, 6) > 4; }")
    rep, _ = await verify.verify_numeric_local(wrong, need_sim=True)
    assert not rep.ok and "disagree" in rep.failures()

    not_a_probability = _item("def exact(p):\n    return 1.5\n", "function trial(p, rng) { return 1.5; }")
    rep, _ = await verify.verify_numeric_local(not_a_probability, need_sim=True)
    assert not rep.ok

    no_sim = _item("def exact(p):\n    return 0.5\n", None)
    assert not (await verify.verify_numeric_local(no_sim, need_sim=True))[0].ok
    assert (await verify.verify_numeric_local(no_sim, need_sim=False))[0].ok


async def test_verifier_checks_every_corner_of_the_parameter_range():
    params = [{"name": "red", "label": "Red", "min": 1, "max": 5, "step": 1, "default": 3, "integer": True}]
    # Right at the default (3 red: 3/5) but wrong elsewhere: must be rejected.
    fragile = _item(
        "def exact(p):\n    return 0.6\n",
        "function trial(p, rng) { return rng.int(1, p.red + 2) <= p.red; }",
        params,
    )
    rep, _ = await verify.verify_numeric_local(fragile, need_sim=True)
    assert not rep.ok
    sound = _item(
        "from fractions import Fraction\ndef exact(p):\n    return Fraction(p['red'], p['red'] + 2)\n",
        "function trial(p, rng) { return rng.int(1, p.red + 2) <= p.red; }",
        params,
    )
    rep, _ = await verify.verify_numeric_local(sound, need_sim=True)
    assert rep.ok
    bad_placeholder = {**sound, "setup_md": "A bag has {{green}} marbles."}
    assert not (await verify.verify_numeric_local(bad_placeholder, need_sim=True))[0].ok


def test_param_sets_and_rendering():
    params = [{"name": "n", "label": "n", "min": 4, "max": 12, "step": 1, "default": 6, "integer": True}]
    sets = verify.param_sets(params, "seed")
    assert sets[0] == {"n": 6} and {"n": 4} in sets and {"n": 12} in sets
    assert verify.render_text("Each die has {{n}} sides and {{ n }} faces.", {"n": 6}) == "Each die has 6 sides and 6 faces."
    assert verify.fmt_value(0.25) == "0.25" and verify.fmt_value(3.0) == "3"


def test_citation_check_keeps_only_real_quotes():
    chunks = {7: "Probabilities change depending on the conditions."}
    rep = verify.Report()
    good = verify.check_citations([{"chunk": 7, "quote": "change depending on the conditions"}, {"chunk": 7, "quote": "never said this"}, {"chunk": 8, "quote": "x"}], chunks, rep)
    assert good == [{"chunk_id": 7, "quote": "change depending on the conditions"}] and rep.ok
    rep2 = verify.Report()
    assert verify.check_citations([{"chunk": 7, "quote": "invented text entirely"}], chunks, rep2) == [] and not rep2.ok


# ---------------------------------------------------------------- the learner model


def _book_graph(n_chapters=10, per=10, seed=1):
    rnd = random.Random(seed)
    ids, edges = [], []
    for c in range(n_chapters):
        base = len(ids)
        for k in range(per):
            v = base + k
            ids.append(v)
            if k:
                for u in rnd.sample(range(base, v), k=min(k, rnd.choice([1, 1, 2]))):
                    edges.append((u, v))
            if c and rnd.random() < 0.35:
                edges.append((rnd.randrange(0, base), v))
    return ids, edges, {v: v // per for v in ids}


def test_diagnostic_propagates_evidence_along_prerequisites():
    ids, edges, groups = list(range(6)), [(0, 1), (1, 2), (2, 3), (3, 4), (4, 5)], {i: 0 for i in range(6)}
    m = DiagnosticModel(ids, edges, groups=groups, seed=1)
    prior = m.marginals().copy()
    m.observe(5, *likelihoods("numeric", True, 3))  # correct on the most advanced node
    m.run()
    post = m.marginals()
    assert all(post[i] > prior[i] + 0.25 for i in range(6)) and post[5] > 0.85  # prerequisites lifted

    m2 = DiagnosticModel(ids, edges, groups=groups, seed=1)
    m2.observe(0, *likelihoods("numeric", False, 2))  # wrong on the most basic node
    m2.run()
    assert m2.marginals()[5] < 0.1 and m2.marginals()[0] < prior[0]  # everything built on it falls


def test_diagnostic_clears_only_what_is_known():
    ids, edges, groups = _book_graph()
    known = {v for v in ids if v < 40}  # the learner knows the first four chapters
    m = DiagnosticModel(ids, edges, groups=groups, seed=3)
    rnd = random.Random(5)
    asked: set[int] = set()
    for _ in range(30):
        cands = [Candidate(v) for v in ids if v not in asked]
        gains = m.expected_gain(cands)
        v = cands[int(np.argmax(gains))].node_id
        asked.add(v)
        correct = rnd.random() < (1 - SLIP if v in known else 0.04)
        m.observe(v, *likelihoods("numeric", correct, 2))
        m.run()
    p = m.marginal_map()
    cleared = [v for v in ids if state_of(p[v]) == "cleared"]
    wrongly_cleared = [v for v in cleared if v not in known]
    assert len(cleared) >= 15, "should clear a good share of what is known"
    assert len(wrongly_cleared) <= 0.1 * len(cleared), "clearing must be trustworthy"
    not_mastered = [v for v in ids if state_of(p[v]) == "not_mastered"]
    assert sum(v not in known for v in not_mastered) >= 0.9 * len(not_mastered)


# ---------------------------------------------------------------- double-escaped model output


def test_double_escaped_text_is_repaired_and_healthy_text_is_left_alone():
    from crucible.util import fix_strings, fix_text, looks_double_escaped, markdown_problem

    broken = "Settled near $1/11$.\\n\\nPairs: $(6,1),\\\\dots,(6,6)$ and\\n$$\\\\Pr(A \\\\mid B) = \\\\frac{1}{11} \\\\neq \\\\frac16$$\\nThe rule."
    assert looks_double_escaped(broken) and markdown_problem(broken)
    fixed = fix_text(broken)
    assert "\n\nPairs: $(6,1),\\dots,(6,6)$" in fixed and "\\Pr(A \\mid B) = \\frac{1}{11} \\neq \\frac16" in fixed
    assert markdown_problem(fixed) is None

    healthy = [
        "Two paragraphs.\n\nWith $\\Pr(A \\mid B) \\neq \\frac{1}{6}$, $a \\times b$, $\\nu$, $x \\notin S$, $\\neg A$.",
        "$$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$",
        "It costs \\$5, and $x \\ne y$.",
        "No backslashes at all.",
    ]
    for text in healthy:
        assert fix_text(text) == text and markdown_problem(text) is None, text
    assert markdown_problem("An unbalanced $$x = 1 display")

    code = "from fractions import Fraction\\ndef exact(params):\\n    return Fraction(1, 11)\\n"
    assert fix_text(code, code=True).splitlines()[1] == "def exact(params):"
    keeps = "def f():\n    return 'a\\nb'"
    assert fix_text(keeps, code=True) == keeps

    obj = {"explanation_md": broken, "exact_py": code, "variants": [{"solution_md": healthy[0]}], "n": 3}
    out = fix_strings(obj)
    assert out["explanation_md"] == fixed and out["exact_py"].count("\n") == 3 and out["variants"][0]["solution_md"] == healthy[0] and out["n"] == 3


async def test_verifier_rejects_text_with_escape_debris():
    item = _item("from fractions import Fraction\ndef exact(p):\n    return Fraction(1, 3)\n", "function trial(p, rng) { return rng.int(1, 6) > 4; }")
    item["solution_md"] = "Count them.\\n\\nThen divide: $$\\\\frac{2}{6}$$"
    rep, _ = await verify.verify_numeric_local(item, need_sim=True)
    assert not rep.ok and "text" in rep.failures()
