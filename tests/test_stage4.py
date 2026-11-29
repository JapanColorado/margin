"""Stage 4 units: drawn scenes (an economics diagram and a QuTiP-checked quantum evolution),
adjudication of author-vs-solver disputes. No model calls."""

from __future__ import annotations

import pytest

from crucible import llm as llm_mod
from crucible.pipeline import verify
from crucible.sandbox.jsrunner import run_scene, sim_kind
from crucible.sandbox.pyrunner import run_exact

# ---------------------------------------------------------------- an economics scene: a per-unit tax

TAX_PARAMS = [{"name": "tax", "label": "Tax per unit", "min": 0, "max": 30, "step": 1, "default": 10, "integer": False}]
TAX_EXACT = """
from fractions import Fraction
A, B, C, D = 100, 2, 10, 3
def _eq(t):
    q = Fraction(A - C - t, B + D)
    return q, A - B * q
def exact(params):
    return _eq(Fraction(str(params['tax'])))[1]
def exact_points(params):
    t = Fraction(str(params['tax']))
    return {"E0": _eq(0), "E1": _eq(t)}
"""
TAX_SCENE = """
function scene(params) {
  const a = 100, b = 2, c = 10, d = 3, t = params.tax;
  const demand = q => a - b * q, supply = q => c + d * q, taxed = q => c + t + d * q;
  function cross(f, g) { let lo = 0, hi = 50; for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (f(m) > g(m)) lo = m; else hi = m; } return (lo + hi) / 2; }
  const q0 = cross(demand, supply), q1 = cross(demand, taxed);
  const line = f => [[0, f(0)], [40, f(40)]];
  return {
    answer: demand(q1),
    x: {label: "Quantity", min: 0, max: 40}, y: {label: "Price", min: 0, max: 140},
    curves: [{id: "D", label: "Demand", points: line(demand)}, {id: "S", label: "Supply", points: line(supply), style: "dashed"}, {id: "St", label: "Supply with tax", points: line(taxed)}],
    points: [{id: "E0", label: "Before the tax", x: q0, y: demand(q0), on: ["D", "S"]}, {id: "E1", label: "After the tax", x: q1, y: demand(q1), on: ["D", "St"]}],
    regions: [{id: "T", label: "Tax revenue", polygon: [[0, demand(q1) - t], [q1, demand(q1) - t], [q1, demand(q1)], [0, demand(q1)]]}],
    answer_from: {point: "E1", coord: "y"}
  };
}
"""


def tax_scene(**over) -> dict:
    return {
        "kind": "numeric", "title": "A Tax on Sellers", "setup_md": "Demand is $P = 100 - 2Q$, supply is $P = 10 + 3Q$. A tax of {{tax}} per unit is levied on sellers.",
        "question_md": "What price do buyers pay after the tax?", "answer": {"kind": "number", "unit": "dollars", "integer": False},
        "params": TAX_PARAMS, "estimand": "mean", "exact_py": TAX_EXACT, "sim_js": TAX_SCENE, "sweep_param": None, **over,
    }


async def test_scene_is_verified_against_exact_code_and_its_own_geometry():
    assert sim_kind(TAX_SCENE) == "scene" and sim_kind("function model(p) {}") == "model" and sim_kind("function trial(p, r) {}") == "trial"
    rep, facts = await verify.verify_numeric_local(tax_scene(), need_sim=True)
    assert rep.ok, rep.failures()
    by = {c["name"]: c for c in rep.checks}
    assert "read off the drawing" in by["simulation"]["detail"] and "y-coordinate of E1" in by["simulation"]["detail"]
    assert "2 marked point(s) match" in by["points"]["detail"]
    assert facts["sim_kind"] == "scene" and facts["exact"] == pytest.approx(68.0) and facts["sim_range"] == [pytest.approx(64.0), pytest.approx(76.0)]
    assert facts["scene"]["curves"] == ["Demand", "Supply", "Supply with tax"] and facts["scene"]["regions"] == ["Tax revenue"]
    got = (await run_scene(TAX_SCENE, [{"tax": 10}]))[0].scene
    assert got["derived"]["from_picture"] == pytest.approx(68.0) and all(o["distance"] < 1e-9 for o in got["derived"]["on"])
    assert got["curves"][1]["style"] == "dashed" and got["x"] == {"label": "Quantity", "min": 0, "max": 40}


@pytest.mark.parametrize(
    "mutate, check, needle",
    [
        # the marked equilibrium is drawn where the curves do not cross
        (lambda js: js.replace('x: q1, y: demand(q1), on: ["D", "St"]', 'x: q1 + 3, y: demand(q1), on: ["D", "St"]'), "simulation", "is not on the curve"),
        # the number is not the thing the drawing says it is
        (lambda js: js.replace('answer_from: {point: "E1", coord: "y"}', 'answer_from: {point: "E0", coord: "y"}'), "simulation", "the drawing shows"),
        (lambda js: js.replace('answer_from: {point: "E1", coord: "y"}', "answer_from: null"), "simulation", "answer_from"),
        # a picture that ignores its slider
        (lambda js: js.replace("taxed = q => c + t + d * q", "taxed = q => c + 10 + d * q").replace("demand(q1) - t", "demand(q1) - 10"), "simulation", ""),
        (lambda js: js.replace("answer: demand(q1)", "answer: NaN"), "simulation", "not a finite number"),
    ],
)
async def test_bad_scenes_are_rejected(mutate, check, needle):
    rep, _ = await verify.verify_numeric_local(tax_scene(sim_js=mutate(TAX_SCENE)), need_sim=True)
    assert not rep.ok
    failed = [c for c in rep.checks if not c["ok"]]
    assert failed[0]["name"] == check and needle in failed[0]["detail"], failed


async def test_scene_points_need_independent_closed_forms():
    no_points = TAX_EXACT.split("def exact_points")[0]
    rep, _ = await verify.verify_numeric_local(tax_scene(exact_py=no_points), need_sim=True)
    assert not rep.ok and "needs exact_points" in rep.failures()
    wrong = TAX_EXACT.replace('"E0": _eq(0)', '"E0": (0, 0)')
    rep, _ = await verify.verify_numeric_local(tax_scene(exact_py=wrong), need_sim=True)
    assert not rep.ok and "the closed form says (0, 0)" in rep.failures()


# ---------------------------------------------------------------- a quantum scene, checked with QuTiP

RABI_EXACT = """
import numpy as np
import qutip as qt
def _p(omega, t):
    H = 0.5 * omega * qt.sigmax()
    psi = (-1j * H * t).expm() * qt.basis(2, 0)
    return float(abs(psi.overlap(qt.basis(2, 1))) ** 2)
def exact(params):
    return _p(params['omega'], 1.0)
def exact_points(params):
    return {"now": (1.0, _p(params['omega'], 1.0))}
"""
RABI_SCENE = """
function scene(params) {
  // Integrate i d(psi)/dt = (omega/2) sigma_x psi step by step (RK4) from |0>; psi = (a, b), complex.
  const w = params.omega, T = 2, n = 4000, dt = T / n;
  let a = [1, 0], b = [0, 0];
  const f = (a, b) => [[0.5 * w * b[1], -0.5 * w * b[0]], [0.5 * w * a[1], -0.5 * w * a[0]]];
  const add = (u, v, s) => [u[0] + s * v[0], u[1] + s * v[1]];
  const pts = [[0, 0]];
  let at1 = 0;
  for (let i = 1; i <= n; i++) {
    const k1 = f(a, b), k2 = f(add(a, k1[0], dt / 2), add(b, k1[1], dt / 2)), k3 = f(add(a, k2[0], dt / 2), add(b, k2[1], dt / 2)), k4 = f(add(a, k3[0], dt), add(b, k3[1], dt));
    a = [a[0] + dt / 6 * (k1[0][0] + 2 * k2[0][0] + 2 * k3[0][0] + k4[0][0]), a[1] + dt / 6 * (k1[0][1] + 2 * k2[0][1] + 2 * k3[0][1] + k4[0][1])];
    b = [b[0] + dt / 6 * (k1[1][0] + 2 * k2[1][0] + 2 * k3[1][0] + k4[1][0]), b[1] + dt / 6 * (k1[1][1] + 2 * k2[1][1] + 2 * k3[1][1] + k4[1][1])];
    const p = b[0] * b[0] + b[1] * b[1];
    if (i % 20 === 0) pts.push([i * dt, p]);
    if (i === n / 2) at1 = p;
  }
  return {answer: at1, x: {label: "Time", min: 0, max: 2}, y: {label: "P(excited)", min: 0, max: 1},
          curves: [{id: "P", label: "Probability of the excited state", points: pts}],
          points: [{id: "now", label: "t = 1", x: 1, y: at1, on: ["P"]}], answer_from: {curve: "P", at_x: 1}};
}
"""


async def test_quantum_scene_checked_with_qutip():
    ok = (await run_exact(RABI_EXACT, [{"omega": 3.0}]))[0]
    assert ok.ok, ok.error
    import math

    assert ok.value == pytest.approx(math.sin(1.5) ** 2, abs=1e-9), "QuTiP runs inside the sandbox"
    p = {
        "kind": "numeric", "title": "A Driven Two-Level Atom", "setup_md": "A two-level atom starts in its ground state and is driven on resonance with Rabi frequency {{omega}}.",
        "question_md": "What is the probability of finding it excited at time 1?", "answer": {"kind": "probability", "unit": None, "integer": False},
        "params": [{"name": "omega", "label": "Rabi frequency", "min": 0.5, "max": 6, "step": 0.5, "default": 3, "integer": False}],
        "estimand": "mean", "exact_py": RABI_EXACT, "sim_js": RABI_SCENE, "sweep_param": None,
    }
    rep, facts = await verify.verify_numeric_local(p, need_sim=True)
    assert rep.ok, rep.failures()
    assert facts["sim_kind"] == "scene" and "curve P at x = 1" in next(c["detail"] for c in rep.checks if c["name"] == "simulation")
    assert verify.is_rich(p) and verify.is_rich({"exact_py": "import qutip"}) and not verify.is_rich({"exact_py": "def exact(p): return 1", "sim_js": "function model(p){}"})
    # A sign error in the Hamiltonian's phase does not change this probability; a factor of two in the frequency does.
    rep, _ = await verify.verify_numeric_local({**p, "sim_js": RABI_SCENE.replace("0.5 * w", "1.0 * w")}, need_sim=True)
    assert not rep.ok and "scene and exact disagree" in rep.failures()


# ---------------------------------------------------------------- adjudication


def _dispute():
    p = {"kind": "numeric", "setup_md": "A spin is prepared along z and measured along x.", "question_md": "What is the probability of +x?", "answer": {"kind": "probability", "unit": None, "integer": False},
         "exact_py": "def exact(params):\n    return 0.5\n", "sim_js": None}
    rep = verify.Report()
    rep.add("exact", True, "0.5")
    solved = {"ok": True, "value": 0.25, "code": "def solve():\n    return 0.25\n", "note": "squared twice"}
    verify.judge_solver(p, 0.5, solved, rep, "solver-model")
    assert not rep.ok
    return p, rep, solved


@pytest.mark.parametrize(
    "verdict, own, restored",
    [
        ("first", "def solve():\n    return 0.5\n", True),  # sides with the author and reproduces the number
        ("first", "def solve():\n    return 0.3\n", False),  # says so, but its own code disagrees
        ("second", "def solve():\n    return 0.25\n", False),
        ("ambiguous", "def solve():\n    return 0.5\n", False),  # the wording admits two readings: reject whoever is right
    ],
)
async def test_adjudication_restores_only_on_a_ruling_plus_an_independent_number(verdict, own, restored):
    p, rep, solved = _dispute()
    seen = []

    def judge(role, system, prompt, schema, docs):
        seen.append((role, prompt))
        return {"solve_py": own, "verdict": verdict, "reason": "normalisation"}

    assert await verify.adjudicate(llm_mod.FakeLLM(judge), p, 0.5, solved, rep, "fable") is restored
    assert rep.ok is restored and rep.checks[-1]["name"] == "adjudication"
    role, prompt = seen[0]
    assert role == "adjudicator" and "return 0.25" in prompt and "return 0.5" in prompt and "probability of +x" in prompt
    if restored:
        assert "overruled by adjudication" in rep.checks[1]["detail"]
