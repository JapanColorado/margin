"""The Stage 2 learner model, scheduler, plan and Director, on a hand-built graph (no model calls)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fsrs import Card, Rating, Scheduler, State

from crucible import util
from crucible.learner import director, plan, scheduler
from crucible.learner import model as lm
from crucible.util import jdump, now_iso

T0 = datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc)


def day(n: float) -> datetime:
    return T0 + timedelta(days=n)


@pytest.fixture
def book(env):
    """Two chapters. Chapter 1: a -> b -> c (prerequisites), b contrasts with c. Chapter 2: d needs c.
    Every node has a scenario and five practice variants."""
    _s, d, _script = env
    bid = d.insert("books", title="T", format="pdf", source_path="/x", sha256="x", n_pages=2, created_at=now_iso())
    ch1 = d.insert("chapters", book_id=bid, number=1, ord=0, title="One", page_start=1, page_end=1)
    ch2 = d.insert("chapters", book_id=bid, number=2, ord=1, title="Two", page_start=2, page_end=2)
    ids = {}
    for i, (key, ch) in enumerate([("a", ch1), ("b", ch1), ("c", ch1), ("d", ch2)]):
        ids[key] = d.insert("nodes", book_id=bid, chapter_id=ch, key=key, name=key.upper(), kind="concept", description=f"about {key}", ord=i)
    for src, dst in [("a", "b"), ("b", "c"), ("c", "d")]:
        d.insert("edges", book_id=bid, src=ids[src], dst=ids[dst], type="prerequisite", confidence=0.9)
    d.insert("edges", book_id=bid, src=ids["b"], dst=ids["c"], type="contrasts_with", confidence=0.8)
    # The book's text: a section per concept, each long enough to be a sitting of its own.
    for page_no, keys in ((1, "abc"), (2, "d")):
        md = "\n\n".join(f"## Section {k.upper()}\n\nThe idea of {k}{k} is stated here. " + f"filler{k} " * 320 for k in keys)
        d.insert("pages", book_id=bid, page_no=page_no, raw_text=md, markdown=md, source="local", needs_model=0)
        for j, k in enumerate(keys):
            cid = d.insert("chunks", book_id=bid, chapter_id=ch1 if page_no == 1 else ch2, ord=j, section=f"Section {k.upper()}", page_start=page_no, page_end=page_no, text=f"The idea of {k}{k} is stated here.")
            d.insert("node_citations", node_id=ids[k], chunk_id=cid, quote=f"The idea of {k}{k} is stated here")
    items: dict[str, list[int]] = {}
    for key, nid in ids.items():
        ch = ch1 if key != "d" else ch2
        d.insert("items", book_id=bid, chapter_id=ch, node_id=nid, role="prediction", kind="numeric", payload=jdump({"title": f"S {key}", "answer": {"kind": "number"}}), exact=1.0, created_at=now_iso())
        d.insert("items", book_id=bid, chapter_id=ch, node_id=nid, role="explain", kind="free", payload=jdump({"question_md": f"Explain {key}", "points": ["p1", "p2"]}), created_at=now_iso())
        items[key] = [
            d.insert("items", book_id=bid, chapter_id=ch, node_id=nid, role="variant", kind="numeric", payload=jdump({"title": f"V{k} {key}", "answer": {"kind": "number"}}), exact=2.0, created_at=now_iso())
            for k in range(5)
        ]
    return {"db": d, "book_id": bid, "nodes": ids, "items": items, "chapters": (ch1, ch2)}


def answer(b, key: str, k: int, correct: bool, when: datetime, source: str = "practice", confidence: int = 2):
    d = b["db"]
    item = d.one("SELECT * FROM items WHERE id = ?", [b["items"][key][k]])
    sid = d.val("SELECT id FROM sessions LIMIT 1") or d.insert("sessions", kind="daily", book_id=b["book_id"], started_at=now_iso())
    d.insert("attempts", session_id=sid, item_id=item["id"], phase="answer", correct=int(correct), confidence=confidence, latency_ms=60000, ts=when.isoformat())
    return lm.record(d, b["nodes"][key], source=source, correct=correct, item=item, confidence=confidence, latency_ms=60000, when=when)


def study(b, key: str, when: datetime, n_correct: int = 3):
    """A first session on a node: a missed prediction, then practice."""
    d = b["db"]
    sc = d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction'", [b["nodes"][key]])
    lm.record(d, b["nodes"][key], source="predict", correct=None, verdict="miss", item=sc, confidence=2, when=when)
    sid = d.val("SELECT id FROM sessions LIMIT 1") or d.insert("sessions", kind="daily", book_id=b["book_id"], started_at=now_iso())
    d.insert("attempts", session_id=sid, item_id=sc["id"], phase="predict", correct=0, ts=when.isoformat())
    d.run("UPDATE nodes SET studied_at = ? WHERE id = ?", [when.isoformat(), b["nodes"][key]])
    out = None
    for k in range(n_correct):
        out = answer(b, key, k, True, when + timedelta(minutes=5 + k))
    return out


# ---------------------------------------------------------------- memory


def test_forgetting_curve_matches_the_reference_implementation():
    sched = Scheduler(learning_steps=(), relearning_steps=(), enable_fuzzing=False)
    for stability in (0.5, 2.3, 17.0, 120.0):
        for days in (0, 1, 3, 10, 45, 400):
            card = Card(card_id=1, state=State.Review, stability=stability, difficulty=5.0, due=T0, last_review=T0)
            ref = sched.get_card_retrievability(card, T0 + timedelta(days=days))
            assert lm.retrievability(stability, days) == pytest.approx(ref, abs=1e-9)
        # By definition, stability is the interval at which recall has fallen to 90%.
        assert lm.retrievability(stability, stability) == pytest.approx(0.9, abs=1e-9)
        assert lm.interval_days(stability, 0.9) == pytest.approx(stability, rel=1e-9)
    assert lm.interval_days(10, 0.8) > lm.interval_days(10, 0.9)


def test_rating_reflects_hesitation_and_fluency():
    assert lm.rating_for(False, 3, 1000, 60000) == Rating.Again
    assert lm.rating_for(True, 1, 30000, 60000) == Rating.Hard
    assert lm.rating_for(True, 2, 200000, 60000) == Rating.Hard  # far slower than usual
    assert lm.rating_for(True, 2, 50000, 60000) == Rating.Good
    assert lm.rating_for(True, 3, 50000, 60000) == Rating.Good  # certain, but not quick
    assert lm.rating_for(True, 3, 20000, 60000) == Rating.Easy
    assert lm.rating_for(True, 3, None, None) == Rating.Good


# ---------------------------------------------------------------- mastery


def test_practice_moves_mastery_and_the_rule_needs_spacing(book):
    d, a = book["db"], book["nodes"]["a"]
    assert lm.get_state(d, a).p == lm.PRIOR_DEFAULT
    out = study(book, "a", day(0))
    st = lm.get_state(d, a)
    assert st.p > 0.95 and st.learned
    assert not st.mastered, "three right answers in one sitting are not mastery"
    assert st.stability is not None and st.due_at is not None and st.reps == 3
    assert out["p_mastery"] == pytest.approx(st.p, abs=1e-3)

    # The same surface again a day later does not satisfy "distinct surfaces".
    item = d.one("SELECT * FROM items WHERE id = ?", [book["items"]["a"][0]])
    lm.record(d, a, source="review", correct=True, item=item, confidence=2, repeat=True, when=day(1.1))
    assert not lm.get_state(d, a).mastered
    # A new surface 30 hours after the first correct answers does.
    out = answer(book, "a", 3, True, day(1.3), source="review")
    assert out["newly_mastered"] and lm.get_state(d, a).mastered
    assert d.val("SELECT p_mastery FROM nodes WHERE id = ?", [a]) == pytest.approx(lm.get_state(d, a).p, abs=1e-3)


def test_wrong_answers_pull_mastery_down_and_lapse_the_memory(book):
    d, a = book["db"], book["nodes"]["a"]
    study(book, "a", day(0))
    s_before = lm.get_state(d, a).stability
    out = answer(book, "a", 3, False, day(4), source="review", confidence=3)
    st = lm.get_state(d, a)
    assert st.p < 0.9 and out["p_mastery"] < out["p_before"]
    assert st.stability < s_before and st.lapses == 1
    ev = d.one("SELECT * FROM learner_events WHERE node_id = ? ORDER BY id DESC LIMIT 1", [a])
    assert ev["error_type"] == "confident_miss"
    assert 0 < ev["recall_pred"] < 1 and 0 < ev["success_pred"] < 1 and ev["elapsed_days"] == pytest.approx(4, abs=0.1)


def test_a_missed_prediction_is_weak_evidence_and_teaches(book):
    d, a = book["db"], book["nodes"]["a"]
    sc = d.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction'", [a])
    lm.record(d, a, source="predict", correct=None, verdict="miss", item=sc, confidence=3, when=day(0))
    st = lm.get_state(d, a)
    assert st.p > lm.PRIOR_DEFAULT, "the instruction that follows outweighs the miss"
    assert st.stability is None, "a prediction is not a retrieval of something learned"
    assert st.calib_n == 0, "predictions are meant to be missed: they stay out of the calibration tally"
    lm.record(d, book["nodes"]["b"], source="predict", correct=None, verdict="hit", item=sc, confidence=2, when=day(0))
    assert lm.get_state(d, book["nodes"]["b"]).p > 0.6


def test_sealed_results_are_measurement_only(book):
    d, a = book["db"], book["nodes"]["a"]
    study(book, "a", day(0))
    before = lm.get_state(d, a)
    sealed = d.insert(
        "items", book_id=book["book_id"], chapter_id=book["chapters"][0], node_id=a, role="sealed_test", kind="numeric", source="far_transfer",
        sealed=1, payload="{}", exact=1.0, created_at=now_iso(),
    )
    row = d.one("SELECT * FROM items WHERE id = ?", [sealed])
    lm.record(d, a, source="sealed", correct=False, item=row, transfer=True, when=day(3))
    after = lm.get_state(d, a)
    assert (after.p, after.stability, after.due_at, after.reps) == (before.p, before.stability, before.due_at, before.reps)
    assert after.transfer_n == 1 and after.transfer_verified_at is None
    lm.record(d, a, source="sealed", correct=True, item=row, transfer=True, when=day(8))
    assert lm.get_state(d, a).transfer_verified_at is not None, "correct on a sealed far-transfer item a week after study"


def test_implicit_repetition_credits_prerequisites(book):
    d, n = book["db"], book["nodes"]
    study(book, "a", day(0))
    study(book, "b", day(0.01))
    a_before = lm.get_state(d, n["a"])
    answer(book, "b", 3, True, day(2), source="review")  # b rests on a
    a_after = lm.get_state(d, n["a"])
    assert a_after.stability > a_before.stability and a_after.last_review_at > a_before.last_review_at
    assert a_after.due_at > a_before.due_at
    ev = d.one("SELECT * FROM learner_events WHERE node_id = ? AND source = 'implicit'", [n["a"]])
    assert 0.3 < ev["credit"] < 0.6
    # A wrong answer on b credits nothing.
    n_ev = d.val("SELECT COUNT(*) FROM learner_events WHERE source = 'implicit'")
    answer(book, "b", 4, False, day(3), source="review")
    assert d.val("SELECT COUNT(*) FROM learner_events WHERE source = 'implicit'") == n_ev


def test_rebuild_replays_the_log_and_applies_a_corrected_grade(book):
    d, a = book["db"], book["nodes"]["a"]
    study(book, "a", day(0))
    answer(book, "a", 3, False, day(2), source="review")
    live = lm.get_state(d, a)
    again = lm.rebuild_node(d, a)
    assert again.p == pytest.approx(live.p, abs=1e-4)
    assert again.stability == pytest.approx(live.stability, rel=1e-6) and again.reps == live.reps and again.lapses == live.lapses
    # The wrong answer is regraded as right.
    ev = d.one("SELECT id FROM learner_events WHERE node_id = ? AND correct = 0 AND source = 'review'", [a])
    d.run("UPDATE learner_events SET correct = 1, error_type = NULL WHERE id = ?", [ev["id"]])
    fixed = lm.rebuild_node(d, a)
    assert fixed.p > live.p and fixed.stability > live.stability and fixed.lapses == 0 and fixed.spaced_ok


def test_diagnostic_estimates_seed_the_model(book):
    d, n = book["db"], book["nodes"]
    lm.apply_diagnostic(d, book["book_id"], {n["a"]: 0.97, n["b"]: 0.6, n["c"]: 0.05}, when=day(0))
    a, b = lm.get_state(d, n["a"]), lm.get_state(d, n["b"])
    assert a.p == pytest.approx(0.97) and a.stability == lm.CLEARED_STABILITY_DAYS and a.due_at > day(15)
    assert b.p == pytest.approx(0.6) and b.stability is None
    study(book, "c", day(1))
    lm.apply_diagnostic(d, book["book_id"], {n["c"]: 0.01}, when=day(2))
    assert lm.get_state(d, n["c"]).p > 0.9, "a diagnostic does not overwrite what study has shown"


# ---------------------------------------------------------------- scheduler


def kinds(cands, b) -> dict[str, tuple[str, bool]]:
    names = {v: k for k, v in b["nodes"].items()}
    return {names[c.node_id]: (c.kind, c.due) for c in cands}


def test_frontier_opens_as_prerequisites_are_learned(book):
    d, bid = book["db"], book["book_id"]
    assert kinds(scheduler.candidates(d, bid, day(0)), book) == {"a": ("learn", False)}
    study(book, "a", day(0))
    k = kinds(scheduler.candidates(d, bid, day(0.1)), book)
    assert k["b"] == ("learn", False) and k["a"] == ("review", False) and "c" not in k
    # A week on, the review of a is due and competes with learning b.
    cands = scheduler.candidates(d, bid, day(9))
    assert kinds(cands, book)["a"] == ("review", True)
    assert all(c.score > 0 for c in cands)


def test_reviews_gain_value_as_memory_fades_and_overconfidence_pulls_them_forward(book):
    d, bid, a = book["db"], book["book_id"], book["nodes"]["a"]
    study(book, "a", day(0))
    score = lambda t: next(c for c in scheduler.candidates(d, bid, t) if c.node_id == a).score  # noqa: E731
    assert score(day(0.5)) < score(day(3)) < score(day(10))
    base = score(day(10))
    d.run("UPDATE learner_state SET calib_n = 6, calib_conf = 5.4, calib_hit = 3 WHERE node_id = ?", [a])  # says 90%, gets 50%
    assert score(day(10)) > base * 1.4


def test_borderline_nodes_get_a_prove_it_instead_of_a_lesson(book):
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.7}, when=day(0))
    k = kinds(scheduler.candidates(d, bid, day(0)), book)
    assert k["a"] == ("prove", True)
    answer(book, "a", 0, True, day(0), source="review")
    answer(book, "a", 1, True, day(0), source="review")
    assert lm.get_state(d, n["a"]).learned
    assert kinds(scheduler.candidates(d, bid, day(0.01)), book)["b"][0] == "learn"


def test_a_concept_the_quiz_placed_just_below_known_gets_the_two_question_check(book):
    """Placed from 0.80 to 0.90 by the placement quiz alone: not learned yet (dependents stay
    shut), a prove-it pair instead of being skipped; the same p from study counts as learned."""
    from crucible.diagnostic.model import CLEARED

    d, bid, n = book["db"], book["book_id"], book["nodes"]
    assert lm.PLACED_LEARNED == CLEARED
    lm.apply_diagnostic(d, bid, {n["a"]: 0.85, n["b"]: 0.3}, when=day(0))
    a = lm.get_state(d, n["a"])
    assert a.placed and not a.learned and a.stability is None
    k = kinds(scheduler.candidates(d, bid, day(0)), book)
    assert k["a"] == ("prove", True) and "b" not in k, "b waits until a is confirmed"
    assert not lm.states_for_book(d, bid)[n["a"]].learned
    # The pair is answered: now it is study evidence, and the ordinary threshold applies.
    answer(book, "a", 0, True, day(0), source="review")
    answer(book, "a", 1, True, day(0), source="review")
    a = lm.get_state(d, n["a"])
    assert not a.placed and a.learned
    assert kinds(scheduler.candidates(d, bid, day(0.01)), book)["b"][0] == "learn"
    # Replaying the log gives the same state (and so the same decision).
    again = lm.rebuild_node(d, n["a"])
    assert not again.placed and again.learned and again.p == pytest.approx(a.p, abs=1e-4)
    assert d.val("SELECT mastery_source FROM nodes WHERE id = ?", [n["a"]]) == "study"


def test_placed_at_known_is_skipped_and_replays_the_same(book):
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.95, n["b"]: 0.85}, when=day(0))
    assert lm.get_state(d, n["a"]).learned and not lm.get_state(d, n["b"]).learned
    k = kinds(scheduler.candidates(d, bid, day(0)), book)
    assert k.get("a", ("review", False))[0] == "review" and k["b"] == ("prove", True)
    b = lm.rebuild_node(d, n["b"])
    assert b.placed and not b.learned and b.p == pytest.approx(0.85)
    assert lm.get_state(d, n["b"]).placed, "the rebuilt state still knows its mastery came from the quiz"
    # A sealed result is measurement only: it does not turn a placement into study evidence.
    sealed = d.insert("items", book_id=bid, chapter_id=book["chapters"][0], node_id=n["b"], role="sealed_test", kind="numeric", sealed=1, payload=jdump({"answer": {"kind": "number"}}), exact=1.0, created_at=now_iso())
    lm.record(d, n["b"], source="sealed", correct=True, item=d.one("SELECT * FROM items WHERE id = ?", [sealed]), when=day(1))
    assert lm.get_state(d, n["b"]).placed and not lm.get_state(d, n["b"]).learned
    # The same p reached by study counts as learned.
    study(book, "c", day(2), n_correct=1)
    d.run("UPDATE learner_state SET p_mastery = 0.85 WHERE node_id = ?", [n["c"]])
    assert lm.get_state(d, n["c"]).learned


def test_baseline_chapters_are_left_to_the_textbook(book):
    d, bid = book["db"], book["book_id"]
    d.update("chapters", book["chapters"][0], condition="baseline")
    assert scheduler.candidates(d, bid, day(0)) == [], "d waits for chapter one, which the app must not teach"
    d.update("chapters", book["chapters"][0], study_completed_at=now_iso())
    assert kinds(scheduler.candidates(d, bid, day(0)), book) == {"d": ("learn", False)}


def test_a_review_is_a_fresh_surface_until_stock_runs_out(book):
    d, bid, a = book["db"], book["book_id"], book["nodes"]["a"]
    study(book, "a", day(0))
    st = lm.get_state(d, a)
    pool = scheduler.unseen_items(d, bid)[a]
    item, repeat = scheduler.pick_item(d, a, st, day(5), pool, set())
    assert item["id"] in book["items"]["a"][3:] and not repeat
    for k in (3, 4):
        answer(book, "a", k, True, day(5 + k), source="review")
    assert a not in scheduler.unseen_items(d, bid)
    item, repeat = scheduler.pick_item(d, a, lm.get_state(d, a), day(20), None, set())
    assert repeat and item["id"] == book["items"]["a"][0], "falls back to the surface seen longest ago"
    assert a not in scheduler.stock_needs(d, bid, day(9.5))["review"], "not due for a while: nothing to write yet"
    assert a in scheduler.stock_needs(d, bid, day(200))["review"]


def test_interleaving_puts_confusable_nodes_side_by_side(book):
    g = scheduler.load_graph(book["db"], book["book_id"])
    n = book["nodes"]
    order = scheduler.interleave(g, [n["a"], n["a"], n["b"], n["c"], n["d"]])
    assert all(x != y for x, y in zip(order, order[1:]))
    i = order.index(n["b"])
    assert n["c"] in order[max(0, i - 1) : i + 2]


def test_ab_arms_stay_balanced(book):
    d = book["db"]
    extra = [d.insert("nodes", book_id=book["book_id"], chapter_id=book["chapters"][0], key=f"x{i}", name=f"X{i}", kind="concept", description="", ord=10 + i) for i in range(40)]
    arms = [scheduler.ab_arm(d, nid) for nid in extra]
    assert abs(arms.count("apprentice") - arms.count("self_explain")) <= 6
    assert scheduler.ab_arm(d, extra[0]) == arms[0], "assigned once"


# ---------------------------------------------------------------- plan + director


def test_plan_path_and_forecast(book):
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    assert plan.path_nodes(d, bid) is None
    f = plan.forecast(d, bid, day(0))
    assert f["n_path"] == 4 and f["n_remaining"] == 4 and f["sessions_left"] >= 1 and f["date"] > "2026-03-02"
    plan.set_plan(d, bid, goal_chapter_ids=[], goal_node_ids=[n["c"]], daily_minutes=30, days_per_week=5, exam_date="2026-03-04")
    assert plan.path_nodes(d, bid) == [n["a"], n["b"], n["c"]], "the goal and what it rests on, prerequisites first"
    f2 = plan.forecast(d, bid, day(0))
    assert f2["n_path"] == 3 and f2["on_track"] in (True, False)
    study(book, "a", day(0))
    assert plan.forecast(d, bid, day(0.1))["n_remaining"] == 2
    # Off-path nodes are worth less to the scheduler.
    for key in ("b", "c"):
        study(book, key, day(0.2))
    c = next(c for c in scheduler.candidates(d, bid, day(0.3), plan.path_set(d, bid)) if c.node_id == n["d"])
    c_free = next(c for c in scheduler.candidates(d, bid, day(0.3), None) if c.node_id == n["d"])
    assert c.score == pytest.approx(c_free.score * scheduler.OFF_PATH_WEIGHT)


def test_director_composes_a_session(book):
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    first = director.compose(d, bid, minutes=45, when=day(0))
    types = [b["type"] for b in first["blocks"]]
    assert types[0] == "forecast" and types[-1] == "close" and "read" in types and "concept" not in types and "recall" not in types
    read = next(b for b in first["blocks"] if b["type"] == "read")
    assert read["unit_title"] == "Section A" and read["node_ids"] == [n["a"]]
    practice = next(b for b in first["blocks"] if b["type"] == "practice")
    assert [it["reason"] for it in practice["items"]] == ["new"] * 3 and all(it["node_id"] == n["a"] for it in practice["items"])

    study(book, "a", day(0))
    study(book, "b", day(0.02))
    later = director.compose(d, bid, minutes=45, when=day(6))
    recall = next(b for b in later["blocks"] if b["type"] == "recall")
    assert {it["node_id"] for it in recall["items"]} == {n["a"], n["b"]} and not any(it["repeat"] for it in recall["items"])
    # New material is the next section of the book that holds something not yet learned.
    assert next(b for b in later["blocks"] if b["type"] == "read")["node_ids"] == [n["c"]]
    second = director.compose(d, bid, minutes=45, when=day(6), exclude_units={next(b for b in later["blocks"] if b["type"] == "read")["unit_id"]})
    assert not any(b["type"] == "read" for b in second["blocks"])  # d needs c, and nothing else is on the frontier
    ids = [it["item_id"] for b in later["blocks"] if "items" in b for it in b["items"]]
    assert len(ids) == len(set(ids)), "no item appears twice in a session"
    # The control arm of the in-app A/B has its prompt written (every node here has one), so a
    # studied node in that arm gets an "argue" block.
    assert any(b["type"] in ("self_explain", "apprentice") for b in later["blocks"]) or all(scheduler.ab_arm(d, n[k]) == "apprentice" for k in "ab")

    light = director.compose(d, bid, minutes=10, light=True, when=day(6))
    assert [b["type"] for b in light["blocks"]] == ["forecast", "recall", "close"]
    fc = director.due_forecast(d, bid, day(6), days=5)
    assert fc[0]["n_due"] == 2 and len(fc) == 5


def test_clock_shift_moves_now():
    before = util.now()
    util.shift_clock(timedelta(days=3))
    try:
        assert util.now() - before > timedelta(days=2.99)
    finally:
        util.shift_clock(None)
    assert abs((util.now() - before).total_seconds()) < 5


def test_merging_nodes_carries_the_learner_history_across(book):
    from crucible.pipeline import graphops

    d, n = book["db"], book["nodes"]
    study(book, "a", day(0))
    study(book, "b", day(0.1), n_correct=1)
    events_b = d.val("SELECT COUNT(*) FROM learner_events WHERE node_id = ?", [n["b"]])
    graphops.merge_nodes(d, n["b"], n["a"])
    assert d.val("SELECT COUNT(*) FROM learner_events WHERE node_id = ?", [n["b"]]) == 0
    assert d.val("SELECT COUNT(*) FROM learner_state WHERE node_id = ?", [n["b"]]) == 0
    merged = lm.get_state(d, n["a"])
    assert merged.reps == 4 and merged.learned and events_b > 0


# ---------------------------------------------------------------- fitting the memory model


def test_fitted_parameters_drive_every_memory_computation(book):
    d = book["db"]
    w = list(lm.DEFAULT_PARAMETERS)
    w[2], w[20] = 5.0, 0.5  # first "Good" stability, and a steeper forgetting curve
    lm.use_parameters(d, {"parameters": w, "fitted_at": now_iso(), "reviews": 600, "nodes": 4})
    assert lm.parameters() == tuple(w) and lm.fitted_parameters(d)["reviews"] == 600
    sched = Scheduler(parameters=w, learning_steps=(), relearning_steps=(), enable_fuzzing=False)
    card = Card(card_id=1, state=State.Review, stability=7.0, difficulty=5.0, due=T0, last_review=T0)
    assert lm.retrievability(7.0, 20) == pytest.approx(sched.get_card_retrievability(card, day(20)), abs=1e-9)
    assert lm.retrievability(7.0, 20) < lm.retrievability(7.0, 20, lm.DEFAULT_PARAMETERS)
    assert lm.retrievability(7.0, 7.0) == pytest.approx(0.9) and lm.interval_days(7.0, 0.9) == pytest.approx(7.0)
    assert lm.first_stability() == 5.0
    assert lm.review(None, None, None, Rating.Good, T0, 0.9)[0] == pytest.approx(5.0)
    lm.use_parameters(d, None)
    assert lm.parameters() == lm.DEFAULT_PARAMETERS and lm.fitted_parameters(d) is None
    # An unusable stored record is ignored rather than trusted.
    d.kv_set(lm.PARAMETERS_KEY, {"parameters": [1.0, 2.0]})
    lm._parameters_cache.clear()
    assert lm.parameters() == lm.DEFAULT_PARAMETERS


def test_the_fit_learns_from_exactly_the_reviews_that_move_memory(book):
    from crucible.learner import fit as fit_mod

    d, n = book["db"], book["nodes"]
    lm.apply_diagnostic(d, book["book_id"], {n["d"]: 0.97}, when=day(0))  # cleared: provisional memory
    study(book, "a", day(0))  # a prediction (no memory) and three practice answers the same day
    study(book, "b", day(0.01))
    answer(book, "b", 3, True, day(2), source="review")  # also credits a implicitly: not a review of a
    answer(book, "a", 3, False, day(3), source="review")
    item = d.one("SELECT * FROM items WHERE id = ?", [book["items"]["a"][0]])
    lm.record(d, n["a"], source="review", correct=True, item=item, repeat=True, when=day(4))  # a seen surface
    sealed = d.insert(
        "items", book_id=book["book_id"], chapter_id=book["chapters"][0], node_id=n["a"], role="sealed_test", kind="numeric", source="far_transfer",
        sealed=1, payload="{}", exact=1.0, created_at=now_iso(),
    )
    lm.record(d, n["a"], source="sealed", correct=True, item=d.one("SELECT * FROM items WHERE id = ?", [sealed]), transfer=True, when=day(9))
    answer(book, "d", 0, True, day(10), source="review")
    answer(book, "d", 1, True, day(14), source="review")

    hist = fit_mod.histories(d)
    assert set(hist) == {n["a"], n["b"]}, "the diagnostic-cleared node's memory did not start with a review"
    assert [r for _, r, _ in hist[n["a"]]] == [3, 3, 3, 1]
    assert [w for w, _, _ in hist[n["a"]]] == sorted(w for w, _, _ in hist[n["a"]])
    assert len(hist[n["b"]]) == 4
    assert fit_mod.count_reviews(hist) == 2, "same-day reviews teach the optimiser nothing"
    logs = fit_mod.review_logs(hist)
    assert len(logs) == 8 and {log.card_id for log in logs} == {n["a"], n["b"]}


def test_a_fit_needs_enough_history_then_replays_it_and_a_reset_undoes_it(book, monkeypatch):
    from crucible.learner import fit as fit_mod

    d, a = book["db"], book["nodes"]["a"]
    study(book, "a", day(0))
    answer(book, "a", 3, True, day(3), source="review")
    answer(book, "a", 4, True, day(9), source="review")
    before = lm.get_state(d, a)
    st = fit_mod.status(d)
    assert (st["reviews"], st["min_reviews"], st["fitted"], st["fitted_at"]) == (2, fit_mod.MIN_REVIEWS, False, None)
    with pytest.raises(fit_mod.FitError, match="2 reviews so far, and a fit needs 512") as e:
        fit_mod.fit(d, optimise=lambda logs: pytest.fail("the optimiser ran on too little history"))
    assert e.value.status == 409 and not fit_mod.status(d)["fitted"]

    monkeypatch.setattr(fit_mod, "MIN_REVIEWS", 2)
    seen: list = []

    def optimise(logs):
        seen.extend(logs)
        w = list(lm.DEFAULT_PARAMETERS)
        w[2], w[20] = w[2] * 3, 0.3
        return w

    out = fit_mod.fit(d, optimise=optimise)
    assert out["fitted"] and out["fitted_reviews"] == 2 and out["replayed"] == 1 and out["parameters"][20] == 0.3
    assert {log.card_id for log in seen} == {a} and len(seen) == 5
    after = lm.get_state(d, a)
    assert after.stability != pytest.approx(before.stability) and after.due_at != before.due_at
    again = lm.rebuild_node(d, a)
    assert again.stability == pytest.approx(after.stability, rel=1e-9) and again.due_at == after.due_at, "stored state is what a replay gives"
    # New reviews go through the fitted parameters too, and a replay agrees with them.
    answer(book, "a", 0, True, day(20), source="review")
    live = lm.get_state(d, a)
    assert lm.rebuild_node(d, a).stability == pytest.approx(live.stability, rel=1e-9)

    back = fit_mod.reset(d)
    assert not back["fitted"] and back["replayed"] == 1 and back["parameters"] == list(lm.DEFAULT_PARAMETERS)
    d.run("DELETE FROM learner_events WHERE node_id = ? AND ts >= ?", [a, day(20).isoformat(timespec="seconds")])
    lm.rebuild_node(d, a)
    restored = lm.get_state(d, a)
    assert restored.stability == pytest.approx(before.stability, rel=1e-6) and restored.due_at == before.due_at


def test_an_unusable_fit_is_refused_and_the_parameters_kept(book, monkeypatch):
    from crucible.learner import fit as fit_mod

    d = book["db"]
    study(book, "a", day(0))
    answer(book, "a", 3, True, day(3), source="review")
    monkeypatch.setattr(fit_mod, "MIN_REVIEWS", 1)
    with pytest.raises(fit_mod.FitError, match="unusable"):
        fit_mod.fit(d, optimise=lambda logs: [99.0] * 21)
    assert not fit_mod.status(d)["fitted"] and not fit_mod.status(d)["running"]


def test_a_real_fit_on_a_small_history(env):
    """The optimiser itself (PyTorch), on just over the minimum: a few seconds."""
    pytest.importorskip("torch")
    import random

    from crucible.learner import fit as fit_mod

    _s, d, _script = env
    bid = d.insert("books", title="T", format="pdf", source_path="/x", sha256="x", n_pages=1, created_at=now_iso())
    ch = d.insert("chapters", book_id=bid, number=1, ord=0, title="One", page_start=1, page_end=1)
    rng = random.Random(7)
    nodes = []
    with d.tx() as con:  # one transaction: 600 single inserts would take seconds
        for i in range(60):
            nid = con.execute("INSERT INTO nodes (book_id, chapter_id, key, name, description, ord) VALUES (?, ?, ?, ?, 'x', ?)", [bid, ch, f"n{i}", f"N{i}", i]).lastrowid
            nodes.append(nid)
            when, stability, gap = T0 + timedelta(hours=i), 2.0, 0.0
            for k in range(10):
                # A learner who forgets more slowly than the defaults expect.
                recalled = k == 0 or rng.random() < lm.retrievability(stability * 2.5, gap)
                rating = 1 if not recalled else rng.choice([2, 3, 3, 3, 4])
                con.execute(
                    "INSERT INTO learner_events (node_id, book_id, ts, source, correct, rating, kind, p_before) VALUES (?, ?, ?, 'review', ?, ?, 'numeric', 0.1)",
                    [nid, bid, when.isoformat(timespec="seconds"), 1.0 if recalled else 0.0, rating],
                )
                stability = stability * 2.2 if recalled else max(1.0, stability / 2)
                gap = max(1.0, stability * rng.uniform(0.7, 1.4))
                when += timedelta(days=gap)
    assert fit_mod.status(d)["reviews"] == 540
    out = fit_mod.fit(d)
    assert out["fitted"] and out["fitted_reviews"] == 540 and out["replayed"] == 60
    assert tuple(out["parameters"]) != lm.DEFAULT_PARAMETERS and lm.valid_parameters(out["parameters"])
    st = lm.get_state(d, nodes[0])
    assert lm.rebuild_node(d, nodes[0]).stability == pytest.approx(st.stability, rel=1e-9) and st.reps == 10


# ---------------------------------------------------------------- marking a placed concept as not known


def test_marking_a_placed_concept_unknown_gets_it_taught(book):
    """The placement quiz said "known"; the learner says otherwise. The estimate and the
    provisional memory go, the concept is taught like any frontier node, and what was built
    on it waits again. A replay of the log arrives at the same state."""
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.95, n["b"]: 0.7, n["c"]: 0.2}, when=day(0))
    assert lm.can_mark_unknown(d, book_id=bid) == {n["a"], n["b"]}, "c was placed as not known: it is taught anyway"
    assert kinds(scheduler.candidates(d, bid, day(30)), book)["a"] == ("review", True)
    # A missed review alone leaves it in the review rotation, never taught.
    answer(book, "a", 0, False, day(30), source="review")
    assert kinds(scheduler.candidates(d, bid, day(30.1)), book)["a"][0] == "review"
    assert n["a"] in lm.can_mark_unknown(d, node_id=n["a"])

    st = lm.mark_unknown(d, n["a"], when=day(30.2))
    assert st.p == lm.PRIOR_DEFAULT and st.stability is None and st.due_at is None and not st.placed and not st.learned
    k = kinds(scheduler.candidates(d, bid, day(30.3)), book)
    assert k == {"a": ("learn", False)}, "a is taught; b, which rests on it, waits"
    assert lm.can_mark_unknown(d, book_id=bid) == {n["b"]} and lm.marked_unknown(d, bid) == {n["a"]}
    again = lm.rebuild_node(d, n["a"])
    assert again.p == lm.PRIOR_DEFAULT and again.stability is None and not again.placed
    # A later placement quiz does not overrule the learner.
    lm.apply_diagnostic(d, bid, {n["a"]: 0.97}, when=day(31))
    assert lm.get_state(d, n["a"]).p == lm.PRIOR_DEFAULT
    # Once taught, it is an ordinary studied concept: reviews, and no second mark.
    study(book, "a", day(32))
    assert lm.marked_unknown(d, bid) == set() and n["a"] not in lm.can_mark_unknown(d, book_id=bid)
    assert kinds(scheduler.candidates(d, bid, day(40)), book)["a"] == ("review", True)


def test_a_marked_concept_stays_out_of_reviews_until_its_lesson(book):
    """A stray answer after the mark (a session composed earlier) gives the concept a memory
    again; it is still owed a lesson, not put back into reviews."""
    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.95}, when=day(0))
    lm.mark_unknown(d, n["a"], when=day(1))
    answer(book, "a", 0, False, day(1.1), source="review")
    st = lm.get_state(d, n["a"])
    assert st.stability is not None and not st.learned
    assert kinds(scheduler.candidates(d, bid, day(5)), book)["a"] == ("learn", False)
    d.insert("items", book_id=bid, chapter_id=book["chapters"][0], node_id=n["a"], role="micro", kind="choice", payload=jdump({"options_md": ["x", "y"]}), correct_index=0, status="verified", created_at=now_iso())
    assert scheduler.micro_queue(d, bid, day(5)) == []
    # Only a concept the quiz placed and nobody taught can be marked.
    study(book, "d", day(2))
    assert n["d"] not in lm.can_mark_unknown(d, book_id=bid)


def test_mark_unknown_over_http_drops_the_concept_from_todays_session(book):
    from fastapi.testclient import TestClient

    from crucible.api.app import create_app

    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.95, n["b"]: 0.95}, when=util.now() - timedelta(days=40))
    client = TestClient(create_app())
    s = client.post(f"/api/books/{bid}/daily-sessions", json={"minutes": 30}).json()
    recall = next(b for b in s["blocks"] if b["type"] == "recall")
    mine = [it for it in recall["items"] if it["node_id"] == n["a"]]
    assert mine and client.get(f"/api/items/{mine[0]['item_id']}").json()["can_mark_unknown"] is True
    assert client.get(f"/api/nodes/{n['a']}").json()["can_mark_unknown"] is True
    assert client.get(f"/api/nodes/{n['c']}").json()["can_mark_unknown"] is False
    assert client.post(f"/api/concepts/{n['c']}/mark-unknown").status_code == 409

    r = client.post(f"/api/concepts/{n['a']}/mark-unknown")
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["node"]["learner"]["p_mastery"] == pytest.approx(lm.PRIOR_DEFAULT) and out["node"]["learner"]["due_at"] is None
    left = [it for b in out["daily_session"]["blocks"] for it in b.get("items", []) if it["node_id"] == n["a"]]
    assert left and all(it["done"] and it["dropped"] for it in left)
    assert any(not it["done"] for b in out["daily_session"]["blocks"] for it in b.get("items", [])), "b's review is still there"
    ev = d.one("SELECT * FROM learner_events WHERE node_id = ? AND source = 'unknown'", [n["a"]])
    assert ev["session_id"] == s["session_id"] and ev["correct"] is None
    assert client.get(f"/api/items/{mine[0]['item_id']}").json()["can_mark_unknown"] is False
    assert client.post(f"/api/concepts/{n['a']}/mark-unknown").status_code == 409, "once is enough"
    # The next session teaches it.
    client.post(f"/api/daily-sessions/{s['id']}/end", json={})
    nxt = director.compose(d, bid, minutes=30)
    assert any(b["type"] == "read" and n["a"] in b["node_ids"] for b in nxt["blocks"])


def test_a_mark_can_be_taken_back_until_the_lesson(book):
    """Undo removes the mark and replays the rest: the quiz's estimate, its review schedule and
    the answers given before and after all count again. Once taught, there is nothing to undo."""
    from fastapi.testclient import TestClient

    from crucible.api.app import create_app

    d, bid, n = book["db"], book["book_id"], book["nodes"]
    lm.apply_diagnostic(d, bid, {n["a"]: 0.95, n["b"]: 0.95}, when=util.now() - timedelta(days=40))
    before = lm.get_state(d, n["a"])
    client = TestClient(create_app())
    s = client.post(f"/api/books/{bid}/daily-sessions", json={"minutes": 30}).json()
    mine = [it["item_id"] for b in s["blocks"] for it in b.get("items", []) if it["node_id"] == n["a"]]
    assert client.delete(f"/api/concepts/{n['a']}/mark-unknown").status_code == 409, "nothing to take back yet"
    client.post(f"/api/concepts/{n['a']}/mark-unknown")
    assert client.get(f"/api/nodes/{n['a']}").json()["marked_unknown"] is True

    out = client.delete(f"/api/concepts/{n['a']}/mark-unknown").json()
    after = lm.get_state(d, n["a"])
    assert after.p == pytest.approx(before.p) and after.stability == before.stability and after.due_at == before.due_at and after.placed and after.learned
    assert d.val("SELECT COUNT(*) FROM learner_events WHERE node_id = ? AND source = 'unknown'", [n["a"]]) == 0
    back = [it for b in out["daily_session"]["blocks"] for it in b.get("items", []) if it["node_id"] == n["a"]]
    assert [it["item_id"] for it in back] == mine and not any(it["done"] or "dropped" in it for it in back)
    assert not next(b for b in out["daily_session"]["blocks"] if b["type"] == "recall")["done"]
    detail = client.get(f"/api/nodes/{n['a']}").json()
    assert detail["marked_unknown"] is False and detail["can_mark_unknown"] is True, "it can be marked again"

    # Marked after answering: the answer stays in the log, and counts again once the mark is undone.
    item = client.get(f"/api/items/{mine[0]}").json()
    r = client.post(f"/api/items/{item['item_id']}/answer", json={"session_id": s["session_id"], "text": "7", "confidence": 2, "context": "review"})
    assert r.status_code == 200 and r.json()["correct"] is False
    missed = lm.get_state(d, n["a"])
    client.post(f"/api/concepts/{n['a']}/mark-unknown")
    out = client.delete(f"/api/concepts/{n['a']}/mark-unknown").json()
    again = lm.get_state(d, n["a"])
    assert again.p == pytest.approx(missed.p, abs=1e-4) and again.stability == pytest.approx(missed.stability) and again.lapses == missed.lapses
    it = next(it for b in out["daily_session"]["blocks"] for it in b.get("items", []) if it["item_id"] == mine[0])
    assert it["done"] and "dropped" not in it, "a question answered before the mark is not asked again"

    # After the lesson the mark is history.
    client.post(f"/api/concepts/{n['a']}/mark-unknown")
    study(book, "a", util.now())
    assert client.delete(f"/api/concepts/{n['a']}/mark-unknown").status_code == 409
