"""Figures and graph questions: the figure is drawn by the verifier and served as data, the key
is tied to the figure's geometry and to an independent solver, the drawing is held to the book,
and the key never leaves the server before the answer is in."""

from __future__ import annotations

import json

import pytest

from crucible.grading import graph_correct, graph_n_options
from crucible.pipeline import figure as figures
from crucible.pipeline import verify
from crucible.util import jload

# Demand P = 100 - 2Q, supply P = 10 + 3Q, a tax of 15 on sellers: 18 at 64 before, 15 at 70 after.
MARKET = """
const demand = q => 100 - 2 * q, supply = q => 10 + 3 * q, taxed = q => 25 + 3 * q;
const line = f => SimCore.plot(f, 0, 30, 2);
const axes = {x: {label: "Quantity", min: 0, max: 30}, y: {label: "Price", min: 0, max: 110}};
"""
TAX_FIGURE = MARKET + """
function figure(params) {
  return {...axes,
    curves: [{id: "D", label: "Demand", points: line(demand)}, {id: "S", label: "Supply", points: line(supply), style: "dashed"}, {id: "St", label: "Supply with tax", points: line(taxed)}],
    regions: [
      {id: "A", label: "A", polygon: [[0, 100], [15, 70], [0, 70]]},
      {id: "B", label: "B", polygon: [[0, 55], [15, 55], [15, 70], [0, 70]]},
      {id: "C", label: "C", polygon: [[0, 10], [15, 55], [0, 55]]},
      {id: "W", label: "D", polygon: SimCore.between(demand, supply, 15, 18)},
    ]};
}
"""
POINT_FIGURE = MARKET + """
function figure(params) {
  return {...axes,
    curves: [{id: "D", label: "Demand", points: line(demand)}, {id: "S", label: "Supply", points: line(supply)}, {id: "St", label: "Supply with tax", points: line(taxed)}],
    points: [{id: "E0", label: "A", x: 18, y: 64, on: ["D", "S"]}, {id: "E1", label: "B", x: 15, y: 70, on: ["D", "St"]}, {id: "F", label: "C", x: 15, y: 55, on: ["S"]}]};
}
"""
CURVE_FIGURE = MARKET + """
function figure(params) {
  return {...axes, curves: [{id: "c1", label: "1", points: line(demand)}, {id: "c2", label: "2", points: line(taxed)}, {id: "c3", label: "3", points: line(supply)}]};
}
"""
SHIFT_FIGURE = MARKET + """
function figure(params) {
  const d = params.shifted ? (q => 120 - 2 * q) : demand;
  return {...axes, y: {label: "Price", min: 0, max: 130}, curves: [{id: "D", label: "Demand", points: line(d)}, {id: "S", label: "Supply", points: line(supply)}]};
}
"""
PLACE_FIGURE = MARKET + """
function figure(params) {
  return {...axes,
    curves: [{id: "D", label: "Demand", points: line(demand)}, {id: "S", label: "Supply", points: line(supply), style: "dashed"}, {id: "St", label: "Supply with tax", points: line(taxed)}],
    points: [{id: "E0", label: "Before", x: 18, y: 64, on: ["D", "S"]}, {id: "E1", label: "After", x: 15, y: 70, on: ["D", "St"]}]};
}
"""
PLACE_EXACT = "def exact_points(params):\n    return {'E0': (18, 64), 'E1': (15, 70)}\n"
SETUP = "Demand is $P = 100 - 2Q$ and supply is $P = 10 + 3Q$. A tax of 15 per unit is levied on sellers."
BOOK = {"source": "own", "chunk": None, "quote": None}


def problem(question: str, figure_js: str, graph: dict | None, **over) -> dict:
    return {
        "kind": "graph", "title": "A Tax on Sellers", "setup_md": SETUP, "question_md": question, "answer": None, "exact_py": None, "sim_js": None,
        "estimand": "mean", "options_md": None, "correct_index": None, "solution_md": "Region A lies under demand and above the price buyers pay.",
        "calculator": "none", "figure_js": figure_js, "graph": graph, "diagram": BOOK, **over,
    }


REGIONS = problem("Which area is the consumer surplus once the tax is in place?", TAX_FIGURE, {"mode": "regions", "marks": ["A"]})
POINT = problem("Which point shows what buyers pay and how much is traded after the tax?", POINT_FIGURE, {"mode": "point", "marks": ["E1"]})
CURVE = problem("Which line is the supply curve once the tax is levied?", CURVE_FIGURE, {"mode": "curve", "marks": ["c2"]})
SHIFT = problem("Buyers' incomes rise and the good is normal. Which curve moves, and which way?", SHIFT_FIGURE, {"mode": "shift", "curve": "D", "direction": "right"}, setup_md="Demand is $P = 100 - 2Q$ and supply is $P = 10 + 3Q$.")
PLACE = problem("Mark the new equilibrium after the tax.", PLACE_FIGURE, {"mode": "place", "target": "E1"}, exact_py=PLACE_EXACT)


async def test_each_way_of_answering_on_a_figure_verifies_and_keeps_its_key_out_of_the_figure():
    rep, f = await verify.verify_local(REGIONS)
    assert rep.ok, rep.failures()
    assert f["graph"] == {"mode": "regions", "directions": None} and f["graph_key"] == {"marks": ["A"]} and f["figure_after"] is None
    fig = f["figure"]
    assert [r["id"] for r in fig["regions"]] == ["A", "B", "C", "W"] and "derived" not in fig and "on" not in json.dumps(fig["points"])
    assert len(next(r for r in fig["regions"] if r["id"] == "W")["polygon"]) == 122  # SimCore.between: there and back

    rep, f = await verify.verify_local(POINT)
    assert rep.ok and f["graph_key"] == {"marks": ["E1"]}, rep.failures()
    rep, f = await verify.verify_local(CURVE)
    assert rep.ok and f["graph_key"] == {"marks": ["c2"]}, rep.failures()

    rep, f = await verify.verify_local(SHIFT)
    assert rep.ok, rep.failures()
    assert f["graph"]["directions"] == ["left", "right"] and f["graph_key"] == {"curve": "D", "direction": "right"}
    assert next(c for c in f["figure"]["curves"] if c["id"] == "D")["points"][0] == [0, 100]  # served: before the change
    after = {c["id"]: c for c in f["figure_after"]["curves"]}
    assert after["D"]["points"][0] == [0, 120] and after["D__before"]["style"] == "dashed" and after["D__before"]["points"][0] == [0, 100]

    rep, f = await verify.verify_local(PLACE)
    assert rep.ok, rep.failures()
    assert f["graph_key"] == {"x": 15, "y": 70}
    assert [q["id"] for q in f["figure"]["points"]] == ["E0"]  # the point to be placed is not in what the learner gets
    assert [q["id"] for q in f["figure_after"]["points"]] == ["E0", "E1"]


@pytest.mark.parametrize(
    "p, needle",
    [
        ({**REGIONS, "figure_js": None}, "needs figure_js"),
        ({**REGIONS, "graph": {"mode": "regions", "marks": ["Z"]}}, "must name regions"),
        ({**REGIONS, "graph": {"mode": "regions", "marks": ["A", "B", "C", "W"]}}, "nothing to choose between"),
        ({**REGIONS, "graph": {"mode": "lasso"}}, "graph.mode"),
        ({**POINT, "graph": {"mode": "point", "marks": ["E0", "E1"]}}, "exactly one"),
        ({**POINT, "figure_js": POINT_FIGURE.replace("x: 15, y: 55", "x: 15, y: 40")}, "not on the curve"),
        ({**SHIFT, "graph": {"mode": "shift", "curve": "D", "direction": "left"}}, "it moves right"),
        ({**SHIFT, "graph": {"mode": "shift", "curve": "S", "direction": "right"}}, "['D'] moved"),
        ({**SHIFT, "figure_js": SHIFT_FIGURE.replace("120 - 2 * q", "130 - 4 * q")}, "both ways"),  # a rotation through the old curve
        ({**SHIFT, "figure_js": SHIFT_FIGURE.replace("120 - 2 * q", "100.2 - 2 * q")}, "too little to see"),
        ({**PLACE, "exact_py": None}, "exact_points"),
        ({**PLACE, "exact_py": PLACE_EXACT.replace("(15, 70)", "(15, 60)")}, "closed form says"),
        ({**PLACE, "graph": {"mode": "place", "target": "nope"}}, "graph.target"),
        ({**REGIONS, "figure_js": "function figure(p) { return {curves: []}; }"}, "1 to 8 curves"),
    ],
)
async def test_a_key_that_the_figure_contradicts_is_rejected(p, needle):
    rep, _ = await verify.verify_local(p)
    assert not rep.ok and needle in rep.failures(), rep.failures()


async def test_any_problem_may_carry_a_figure():
    numeric = {
        "kind": "numeric", "title": "Tax Revenue", "setup_md": SETUP, "question_md": "How much revenue does the tax raise?", "answer": {"kind": "number", "unit": "dollars", "integer": False},
        "exact_py": "def exact(params):\n    return 15 * 15\n", "sim_js": None, "estimand": "mean", "figure_js": TAX_FIGURE,
    }
    rep, f = await verify.verify_local(numeric)
    assert rep.ok and f["exact"] == 225 and len(f["figure"]["regions"]) == 4 and "graph" not in f, rep.failures()
    rep, _ = await verify.verify_local({**numeric, "figure_js": "function figure(p) { throw new Error('boom'); }"})
    assert not rep.ok and "boom" in rep.failures()
    # The solver is shown the figure in words, as the learner is shown it drawn.
    view = verify.solver_view(numeric, f)
    assert "Figure shown with the problem" in view and '- St "Supply with tax": (0, 25), (15, 70), (30, 115)' in view
    assert '- A "A": (0, 100), (15, 70), (0, 70)' in view


def test_grading_a_graph_answer():
    fig = {"x": {"min": 0, "max": 30}, "y": {"min": 0, "max": 110}}
    assert graph_correct("regions", fig, {"marks": ["A", "B"]}, {"marks": ["B", "A"]})
    assert not graph_correct("regions", fig, {"marks": ["A", "B"]}, {"marks": ["A"]})
    assert not graph_correct("regions", fig, {"marks": ["A"]}, {"marks": []})
    assert not graph_correct("point", fig, {"marks": ["E1"]}, {"marks": ["E1", "E0"]})
    assert graph_correct("shift", fig, {"curve": "D", "direction": "right"}, {"curve": "D", "direction": "right"})
    assert not graph_correct("shift", fig, {"curve": "D", "direction": "right"}, {"curve": "D", "direction": "left"})
    assert not graph_correct("shift", fig, {"curve": "D", "direction": "right"}, {"curve": "D"})
    key = {"x": 15, "y": 70}
    assert graph_correct("place", fig, key, {"x": 16.5, "y": 72})  # 5% across, 1.8% up
    assert not graph_correct("place", fig, key, {"x": 18, "y": 64})  # the old equilibrium is a miss
    assert not graph_correct("place", fig, key, {"x": 15}) and not graph_correct("place", fig, key, None)
    assert graph_n_options({"figure": {"regions": [1, 2, 3, 4]}, "graph": {"mode": "regions"}}) == 15
    assert graph_n_options({"figure": {"curves": [1, 2]}, "graph": {"mode": "shift"}}) == 4


async def test_solver_and_book_check_decide_what_ships(env):
    _s, _db, script = env
    disputed = problem("Which area is the deadweight loss of the tax?", TAX_FIGURE, {"mode": "regions", "marks": ["W"]})
    unlike = {**CURVE, "setup_md": SETUP + " UNLIKE-THE-BOOK"}
    giveaway = {**POINT, "setup_md": SETUP + " GIVEAWAY"}
    unsourced = {**REGIONS, "diagram": None}
    misquoted = {**REGIONS, "diagram": {"source": "book", "chunk": 1, "quote": "words that are nowhere in the chapter"}}
    quoted = {**REGIONS, "diagram": {"source": "book", "chunk": 1, "quote": "the demand curve slopes down"}}
    chunks = {1: "Figure 4.2: the demand curve slopes down and the supply curve slopes up."}
    probs = [REGIONS, POINT, CURVE, SHIFT, PLACE, disputed, unlike, giveaway, unsourced, misquoted, quoted]
    out = await verify.verify_problems(_FakeLLM(script), probs, solver_model="solver-model", system="# chapter", chunks_by_id=chunks)
    ok = [rep.ok for rep, _ in out]
    assert ok == [True, True, True, True, True, False, False, False, False, False, True], [rep.failures() for rep, _ in out]
    fails = [rep.failures() for rep, _ in out]
    assert "marked B; the author's key is W" in fails[5]
    assert "does not find this drawing in the chapter" in fails[6] and "gives the answer away" in fails[7]
    assert "does not say where the drawing comes from" in fails[8] and "not in that chunk word for word" in fails[9]
    by = {c["name"]: c["detail"] for c in out[4][0].checks}
    assert "marked (15.2, 69.5)" in by["independent_solver"] and "recognises the drawing" in by["diagram"]
    assert ("solver", "diagrams") in script.calls
    # Without a chapter to compare with, the claim is still required but no model is asked.
    script.calls.clear()
    (rep, _), = await verify.verify_problems(_FakeLLM(script), [REGIONS], solver_model="solver-model")
    assert rep.ok and ("solver", "diagrams") not in script.calls


class _FakeLLM:
    def __init__(self, script):
        self.script = script

    async def structured(self, role, system, prompt, schema, *, job_id=None, docs=None, use_cache=True, salt=""):
        return self.script(role, system, prompt, schema, docs)


async def _add(db, node, role: str, p: dict, sealed: int = 0) -> int:
    from crucible.pipeline.build import _insert_item, _problem_payload

    rep, facts = await verify.verify_local(p)
    assert rep.ok, rep.failures()
    with db.tx() as con:
        return _insert_item(con, node, role, p["kind"], "generated", sealed, True, _problem_payload(p, facts), facts.get("exact"), None, rep.as_json())


def _no_key(view: dict, *secrets: str) -> None:
    text = json.dumps(view)
    assert "graph_key" not in text and "figure_after" not in text and "figure_js" not in text
    for s in secrets:
        assert s not in text


async def test_graph_items_through_the_api(graph_book):
    client, db, book_id, _ch1, ch2, _script = graph_book
    node = db.one("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY id", [ch2])
    regions, shift, place = [await _add(db, node, "variant", p) for p in (REGIONS, SHIFT, PLACE)]
    sid = db.insert("sessions", kind="study", book_id=book_id, started_at="2026-01-01T00:00:00+00:00")

    view = client.get(f"/api/items/{regions}").json()
    assert view["kind"] == "graph" and view["graph"] == {"mode": "regions", "directions": None} and len(view["figure"]["regions"]) == 4
    assert view["answer"] is None and view["options_md"] is None
    _no_key(view)
    assert regions in [v["item_id"] for v in client.get(f"/api/concepts/{node['id']}/variants").json()]

    # Nothing marked is not an answer.
    assert client.post(f"/api/items/{regions}/answer", json={"session_id": sid, "graph": {"marks": []}, "confidence": 2, "latency_ms": 10}).status_code == 422
    assert client.post(f"/api/items/{regions}/answer", json={"session_id": sid, "confidence": 2, "latency_ms": 10}).status_code == 422
    wrong = client.post(f"/api/items/{regions}/answer", json={"session_id": sid, "graph": {"marks": ["A", "B"]}, "confidence": 2, "latency_ms": 10}).json()
    assert wrong["correct"] is False and wrong["graph"] == {"correct": {"marks": ["A"]}, "figure_after": None} and "Region A" in wrong["solution_md"]
    right = client.post(f"/api/items/{regions}/answer", json={"session_id": sid, "graph": {"marks": ["A"]}, "confidence": 3, "latency_ms": 10}).json()
    assert right["correct"] is True and right["learner"]["node_id"] == node["id"]
    att = db.one("SELECT * FROM attempts WHERE id = ?", [right["attempt_id"]])
    assert jload(att["response"], None) == {"marks": ["A"]} and att["correct"] == 1
    ev = db.one("SELECT kind, n_opts FROM learner_events WHERE attempt_id = ?", [right["attempt_id"]])
    assert ev["kind"] == "graph" and ev["n_opts"] == 15

    view = client.get(f"/api/items/{shift}").json()
    assert view["graph"]["directions"] == ["left", "right"]
    _no_key(view, "D__before")
    res = client.post(f"/api/items/{shift}/answer", json={"session_id": sid, "graph": {"curve": "D", "direction": "right"}, "confidence": 2, "latency_ms": 10}).json()
    assert res["correct"] is True and res["graph"]["correct"] == {"curve": "D", "direction": "right"}
    assert any(c["id"] == "D__before" for c in res["graph"]["figure_after"]["curves"])

    view = client.get(f"/api/items/{place}").json()
    _no_key(view, '"E1"')
    near = client.post(f"/api/items/{place}/answer", json={"session_id": sid, "graph": {"x": 15.6, "y": 68}, "confidence": 2, "latency_ms": 10}).json()
    far = client.post(f"/api/items/{place}/answer", json={"session_id": sid, "graph": {"x": 18, "y": 64}, "confidence": 2, "latency_ms": 10}).json()
    assert near["correct"] is True and far["correct"] is False and far["graph"]["correct"] == {"x": 15, "y": 70}
    assert [q["id"] for q in far["graph"]["figure_after"]["points"]] == ["E0", "E1"]

    # Offline: the key travels only inside the sealed part; the answer replays through the same grader.
    from crucible.api import stage4

    row = db.one("SELECT * FROM items WHERE id = ?", [shift])
    sealed = stage4._item_answer(db, row)
    assert sealed["kind"] == "graph" and sealed["graph"]["correct"] == {"curve": "D", "direction": "right"} and sealed["graph"]["figure_after"]

    # An unseen test: graded, never revealed.
    held = await _add(db, node, "sealed_test", POINT, sealed=1)
    assert client.get(f"/api/items/{held}").status_code == 404
    t = next(x for x in client.get("/api/sealed-tests").json() if x["chapter_id"] == ch2)
    ids = jload(db.one("SELECT item_ids FROM sealed_tests WHERE id = ?", [t["id"]])["item_ids"], [])
    db.update("sealed_tests", t["id"], item_ids=json.dumps(ids + [held]))
    started = client.post(f"/api/sealed-tests/{t['id']}/start", json={"force": True}).json()
    served = next(v for v in started["items"] if v["item_id"] == held)
    assert served["kind"] == "graph" and served["graph"]["mode"] == "point"
    _no_key(served)
    res = client.post(f"/api/sealed-tests/{t['id']}/submit", json={"session_id": started["session_id"], "seconds": 5, "answers": [{"item_id": held, "graph": {"marks": ["E1"]}, "confidence": 2, "latency_ms": 5}]}).json()
    assert {"item_id": held, "correct": True} in res["per_item"] and "graph" not in json.dumps(res)
    audit = stage_audit(db, held)
    assert audit["graph_key"]["correct"] == {"marks": ["E1"]} and audit["figure"]["points"]

    # The placement quiz reads a graph item as a choice among its marks, and a blank as wrong.
    from crucible.api.common import grade_lenient
    from crucible.diagnostic import service

    assert service._kind_opts(db.one("SELECT * FROM items WHERE id = ?", [held])) == ("choice", 3)
    row = db.one("SELECT * FROM items WHERE id = ?", [held])
    assert grade_lenient(row, None, None, None)["correct"] is False and grade_lenient(row, None, None, {"marks": ["E1"]})["correct"] is True


def stage_audit(db, item_id: int) -> dict:
    from crucible.api.tests import _audit_item

    return _audit_item(db, db.one("SELECT * FROM items WHERE id = ?", [item_id]))


def test_describing_a_figure_reads_like_the_picture():
    fig = {
        "x": {"label": "Quantity", "min": 0, "max": 30}, "y": {"label": "Price", "min": 0, "max": 110},
        "curves": [{"id": "D", "label": "Demand", "points": [[q, 100 - 2 * q] for q in range(31)], "style": "dashed", "group": None}],
        "points": [{"id": "E", "label": "A", "x": 18, "y": 64}],
        "regions": [{"id": "T", "label": "B", "polygon": [[0, 100], [5, 90], [10, 80], [15, 70], [0, 70]]}],
    }
    text = figures.describe(fig)
    assert 'x axis: "Quantity", from 0 to 30' in text and '- D "Demand" (dashed): (0, 100), (4, 92)' in text
    assert '- E "A": (18, 64)' in text and '- T "B": (0, 100), (15, 70), (0, 70)' in text  # collinear points along an edge are dropped


async def test_a_concept_build_checks_its_graph_variants(env):
    from crucible.pipeline.build import Builder, JobCtx

    from .conftest import PREDICTION

    _s, db, script = env
    mat = {"prediction": PREDICTION, "variants": [REGIONS, {**CURVE, "setup_md": SETUP + " UNLIKE-THE-BOOK"}]}
    res = await Builder(JobCtx(db, None))._verify_material(mat, "# chapter", {})
    pred_rep, _ = res["prediction"]
    assert pred_rep.ok, pred_rep.failures()  # a chance simulation draws nothing: no claim about a diagram is asked of it
    (ok_rep, ok_facts), (bad_rep, _) = res["variants"]
    assert ok_rep.ok and ok_facts["graph_key"] == {"marks": ["A"]}, ok_rep.failures()
    assert not bad_rep.ok and "does not find this drawing in the chapter" in bad_rep.failures()
    assert not res["all_ok"] and any("variant 2" in ln and "REJECTED" in ln for ln in res["report_lines"])
    assert script.calls.count(("solver", "diagrams")) == 1  # one call for the whole concept
