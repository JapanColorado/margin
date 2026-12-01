"""The Verifier: nothing reaches the learner unless it passes here.

A numeric item is accepted only if three independent computations agree:
  1. the author's closed-form `exact_py`, run in the sandbox;
  2. the author's simulation `sim_js`, run headlessly through the same sim core the browser
     uses, at every corner of the parameter ranges: a Monte Carlo `trial` must agree
     statistically, a deterministic `model` numerically (and along its swept parameter);
     skipped only for answers with nothing to simulate;
  3. a blind solve by a different model that sees only the question text and writes its own code.
A choice item is accepted only if the blind solver picks the same option.
A graph item (answered on its figure) is accepted only if its key is consistent with the
geometry of the figure (pipeline/figure.py) and the blind solver, given the figure in words,
marks the same thing.
Every drawing (a scene, a response curve, a figure) must also be the textbook's own diagram:
`check_diagrams` has a model compare each with the chapter.
"""

from __future__ import annotations

import math
import random
import re
from dataclasses import dataclass, field

from ..grading import graph_correct
from ..llm import LLM
from ..sandbox.jsrunner import run_model, run_scene, run_sim, sim_kind
from ..sandbox.pyrunner import run_calls, run_exact, run_points
from ..util import markdown_problem, quote_in_text, sha
from . import figure as figures
from . import prompts

SIM_BATCHES = 80
SIM_BATCH_SIZE = 5000
Z_MAX = 5.0
MIN_ACCEPTED = 2000
SWEEP_POINTS = 9  # extra checks along a deterministic model's swept parameter
MODEL_REL_TOL = 1e-4  # a model computes the long way round (bisection, finite differences)
MODEL_ABS_TOL = 1e-7
PICTURE_REL_TOL = 0.01  # an area or a value read off a polyline is only as fine as the polyline
ON_CURVE_TOL = 0.01  # a marked point may be this far from its curve, as a share of the plot
POINT_REL_TOL = 1e-3  # marked points against their closed-form coordinates, as a share of the axis


@dataclass
class Report:
    checks: list[dict] = field(default_factory=list)

    def add(self, name: str, ok: bool, detail: str) -> bool:
        self.checks.append({"name": name, "ok": ok, "detail": detail})
        return ok

    @property
    def ok(self) -> bool:
        return all(c["ok"] for c in self.checks)

    def failures(self) -> str:
        return "; ".join(f"{c['name']}: {c['detail']}" for c in self.checks if not c["ok"])

    def as_json(self) -> dict:
        return {"checks": self.checks}


# ------------------------------------------------------------------ parameters


def default_params(params: list[dict]) -> dict:
    return {p["name"]: _snap(p, p["default"]) for p in params or []}


def _snap(p: dict, v: float) -> float | int:
    v = min(max(v, p["min"]), p["max"])
    step = p.get("step") or 1
    v = p["min"] + round((v - p["min"]) / step) * step
    v = min(max(v, p["min"]), p["max"])
    return int(round(v)) if p.get("integer") else round(v, 10)


def param_sets(params: list[dict], seed: str) -> list[dict]:
    """Defaults, both corners, and two random interior settings."""
    if not params:
        return [{}]
    sets = [default_params(params)]
    sets.append({p["name"]: _snap(p, p["min"]) for p in params})
    sets.append({p["name"]: _snap(p, p["max"]) for p in params})
    rnd = random.Random(seed)
    for _ in range(2):
        sets.append({p["name"]: _snap(p, rnd.uniform(p["min"], p["max"])) for p in params})
    out, seen = [], set()
    for s in sets:
        k = tuple(sorted(s.items()))
        if k not in seen:
            seen.add(k)
            out.append(s)
    return out


def check_params(params: list[dict], rep: Report) -> bool:
    names = set()
    for p in params or []:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", p["name"]) or p["name"] in names:
            return rep.add("params", False, f"bad or duplicate parameter name {p['name']!r}")
        names.add(p["name"])
        if not (p["min"] < p["max"] and p["step"] > 0 and p["min"] <= p["default"] <= p["max"]):
            return rep.add("params", False, f"parameter {p['name']} has an invalid range/default/step")
    if len(params or []) > 3:
        return rep.add("params", False, "more than 3 parameters")
    return True


_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")


def fmt_value(v: float | int) -> str:
    if isinstance(v, int) or float(v).is_integer():
        return str(int(v))
    return f"{v:.4f}".rstrip("0").rstrip(".")


def render_text(text: str, values: dict) -> str:
    return _PLACEHOLDER.sub(lambda m: fmt_value(values[m.group(1)]) if m.group(1) in values else m.group(0), text or "")


def check_placeholders(p: dict, rep: Report) -> bool:
    names = {x["name"] for x in p.get("params") or []}
    used = set(_PLACEHOLDER.findall((p.get("setup_md") or "") + (p.get("question_md") or "")))
    if used - names:
        return rep.add("placeholders", False, f"text refers to unknown parameters {sorted(used - names)}")
    return True


# ------------------------------------------------------------------ numeric items: local checks


def answers_match(a: float, b: float, integer: bool = False) -> bool:
    if integer:
        return abs(a - b) < 1e-9
    return abs(a - b) <= max(1e-6, 2e-3 * abs(b))


async def verify_numeric_local(p: dict, *, need_sim: bool) -> tuple[Report, dict]:
    """exact_py and sim_js checks. Returns the report and facts worth storing
    (exact value at defaults, its exact text form, outcome type, observed range)."""
    rep = Report()
    facts: dict = {}
    params = p.get("params") or []
    ans = p.get("answer") or {}
    if not p.get("exact_py"):
        rep.add("exact", False, "no exact_py")
        return rep, facts
    if not check_markdown(p, rep):
        return rep, facts
    if not check_params(params, rep) or not check_placeholders(p, rep):
        return rep, facts
    sets = param_sets(params, sha(p.get("setup_md"), p.get("question_md")))
    kind_ = sim_kind(p["sim_js"]) if p.get("sim_js") else None
    is_model = kind_ == "model"
    is_scene = kind_ == "scene"
    n_corner = len(sets)
    sweep_name = None
    if is_model and params:
        # A deterministic model is shown as a response curve over one parameter: check it along
        # that whole range, not only at the corners.
        names = [x["name"] for x in params]
        sweep_name = p.get("sweep_param") if p.get("sweep_param") in names else names[0]
        sp = next(x for x in params if x["name"] == sweep_name)
        base = default_params(params)
        seen = {tuple(sorted(x.items())) for x in sets}
        for k in range(SWEEP_POINTS):
            point = {**base, sweep_name: _snap(sp, sp["min"] + (sp["max"] - sp["min"]) * k / (SWEEP_POINTS - 1))}
            key = tuple(sorted(point.items()))
            if key not in seen:
                seen.add(key)
                sets.append(point)

    ex = await run_exact(p["exact_py"], sets)
    bad = [(s, r) for s, r in zip(sets, ex) if not r.ok]
    if bad:
        s, r = bad[0]
        rep.add("exact", False, f"exact(params) failed at {s}: {r.error}")
        return rep, facts
    values = [r.value for r in ex]
    if ans.get("kind") == "probability" and any(v < -1e-12 or v > 1 + 1e-12 for v in values):
        rep.add("exact", False, f"answer is declared a probability but exact() returned {values}")
        return rep, facts
    if ans.get("integer") and abs(values[0] - round(values[0])) > 1e-9:
        rep.add("exact", False, f"answer is declared a whole number but exact() returned {values[0]}")
        return rep, facts
    facts["exact"] = values[0]
    facts["exact_text"] = ex[0].text
    shown = ex[0].text or f"{values[0]:.6g}"
    rep.add("exact", True, f"exact() = {shown} at the default values; valid at {len(sets)} parameter setting(s)")

    if is_scene:
        await _verify_scene(p, sets, values, rep, facts, need_sim)
        return rep, facts

    if is_model:
        if need_sim and not params:
            rep.add("simulation", False, "a model scenario needs at least one parameter to draw its response curve against")
            return rep, facts
        ms = await run_model(p["sim_js"], sets)
        worst = 0.0
        for s, e, r in zip(sets, values, ms):
            if not r.ok:
                rep.add("simulation", False, f"model() failed at {s}: {r.error}")
                return rep, facts
            gap = abs(r.value - e)
            if gap > max(MODEL_ABS_TOL, MODEL_REL_TOL * abs(e)):
                rep.add("simulation", False, f"model and exact disagree at {s}: model {r.value:.8g}, exact {e:.8g}")
                return rep, facts
            worst = max(worst, gap / max(abs(e), 1e-12))
        facts["sim_kind"] = "model"
        facts["outcome"] = "deterministic"
        facts["sweep_param"] = sweep_name
        facts["sim_range"] = [min(values), max(values)]
        along = f" and {len(sets) - n_corner} more point(s) along `{sweep_name}`" if len(sets) > n_corner else ""
        rep.add(
            "simulation",
            True,
            f"deterministic model agrees with exact at {n_corner} setting(s){along}; largest relative gap {worst:.1e} (default: {ms[0].value:.6g} vs {values[0]:.6g})",
        )
        return rep, facts

    if p.get("sim_js"):
        sims = await run_sim(p["sim_js"], sets, estimand=p.get("estimand") or "mean", batches=SIM_BATCHES, batch_size=SIM_BATCH_SIZE, keep_samples=12)
        worst = 0.0
        for s, e, r in zip(sets, values, sims):
            if not r.ok:
                rep.add("simulation", False, f"trial() failed at {s}: {r.error}")
                return rep, facts
            if r.estimate is None or r.accepted < MIN_ACCEPTED:
                rep.add("simulation", False, f"only {r.accepted} of {r.n} trials were accepted at {s}; too few to estimate")
                return rep, facts
            diff = abs(r.estimate - e)
            se = r.se or 0.0
            z = diff / se if se > 0 else (0.0 if diff <= 1e-9 else math.inf)
            worst = max(worst, z)
            if diff > Z_MAX * se + 1e-9:
                rep.add(
                    "simulation",
                    False,
                    f"simulation and exact disagree at {s}: simulated {r.estimate:.5g} ± {se:.2g} (n={r.accepted}), exact {e:.6g}",
                )
                return rep, facts
        first = sims[0]
        vals = [x.get("value") for x in first.samples if x.get("value") is not None]
        facts["sim_kind"] = "trial"
        facts["outcome"] = "bernoulli" if first.min in (0, 1) and first.max in (0, 1) and all(v in (0, 1) for v in vals) else "numeric"
        facts["sim_range"] = [first.min, first.max]
        facts["has_labels"] = any(x.get("label") for x in first.samples)
        rep.add(
            "simulation",
            True,
            f"{first.n:,} trials at each of {len(sets)} setting(s); "
            f"largest gap from exact = {worst:.1f} standard errors (default: {first.estimate:.5g} vs {values[0]:.6g})",
        )
    elif need_sim:
        rep.add("simulation", False, "a prediction scenario needs a simulation")
    else:
        rep.add("simulation", True, "no simulation: the answer is not a long-run average (checked by exact code and the independent solver)")
    return rep, facts


async def _verify_scene(p: dict, sets: list[dict], values: list[float], rep: Report, facts: dict, need_sim: bool) -> None:
    """A scene is a drawing with a number attached. Four things must hold at every parameter
    setting: the number agrees with the exact code; the number can be read off the drawing
    (`answer_from`); every marked point lies on the curves it claims to lie on; and every
    marked point is where an independent closed form (`exact_points`) says it should be.
    And the drawing has to respond to the sliders, or there is nothing to explore."""
    params = p.get("params") or []
    if need_sim and not params:
        rep.add("simulation", False, "a scene scenario needs at least one parameter: the picture has to move")
        return
    scs = await run_scene(p["sim_js"], sets)
    worst_pic = worst_on = 0.0
    for s, e, r in zip(sets, values, scs):
        if not r.ok:
            rep.add("simulation", False, f"scene() failed at {s}: {r.error}")
            return
        sc = r.scene
        if abs(sc["answer"] - e) > max(MODEL_ABS_TOL, MODEL_REL_TOL * abs(e)):
            rep.add("simulation", False, f"scene and exact disagree at {s}: scene.answer {sc['answer']:.8g}, exact {e:.8g}")
            return
        if sc["answer_from"] is None or sc["derived"]["from_picture"] is None:
            rep.add("simulation", False, "the scene does not say where its answer is on the drawing (answer_from)")
            return
        loose = "point" not in sc["answer_from"]
        gap = abs(sc["derived"]["from_picture"] - sc["answer"])
        tol = max(1e-9, (PICTURE_REL_TOL if loose else 1e-6) * abs(sc["answer"]))
        if gap > tol:
            rep.add("simulation", False, f"at {s} the drawing shows {sc['derived']['from_picture']:.6g} where the answer is {sc['answer']:.6g} ({sc['answer_from']})")
            return
        worst_pic = max(worst_pic, gap / max(abs(sc["answer"]), 1e-12))
        for o in sc["derived"]["on"]:
            if o["distance"] > ON_CURVE_TOL:
                rep.add("simulation", False, f"at {s} the point {o['point']} is not on the curve {o['curve']} (off by {o['distance']:.1%} of the plot)")
                return
            worst_on = max(worst_on, o["distance"])
    first = scs[0].scene
    if first["points"]:
        pts = await run_points(p["exact_py"], sets)
        for s, r, sc in zip(sets, pts, scs):
            if not r.ok:
                rep.add("points", False, f"exact_points(params) failed at {s}: {r.error}" + (" (a scene with marked points needs exact_points in exact_py)" if "does not define" in (r.error or "") else ""))
                return
            sx = sc.scene["x"]["max"] - sc.scene["x"]["min"]
            sy = sc.scene["y"]["max"] - sc.scene["y"]["min"]
            for q in sc.scene["points"]:
                ref = (r.data or {}).get(q["id"])
                if ref is None:
                    rep.add("points", False, f"exact_points() gives no coordinates for the marked point {q['id']}")
                    return
                if abs(ref[0] - q["x"]) > max(1e-9, POINT_REL_TOL * sx) or abs(ref[1] - q["y"]) > max(1e-9, POINT_REL_TOL * sy):
                    rep.add("points", False, f"at {s} the scene puts {q['id']} at ({q['x']:.6g}, {q['y']:.6g}); the closed form says ({ref[0]:.6g}, {ref[1]:.6g})")
                    return
        rep.add("points", True, f"{len(first['points'])} marked point(s) match their closed-form coordinates at {len(sets)} setting(s)")

    def shape(sc: dict) -> str:
        return repr([(c["id"], [(round(x, 9), round(y, 9)) for x, y in c["points"]]) for c in sc["curves"]]) + repr([(q["id"], round(q["x"], 9), round(q["y"], 9)) for q in sc["points"]])

    if params and len({shape(r.scene) for r in scs}) < 2:
        rep.add("simulation", False, "moving the sliders does not change the drawing")
        return
    facts["sim_kind"] = "scene"
    facts["outcome"] = "deterministic"
    facts["sim_range"] = [min(values), max(values)]
    facts["scene"] = {
        "x_label": first["x"]["label"], "y_label": first["y"]["label"], "curves": [c["label"] for c in first["curves"]],
        "points": [q["label"] for q in first["points"]], "regions": [r["label"] for r in first["regions"]], "answer_from": first["answer_from"],
    }
    rep.add(
        "simulation",
        True,
        f"scene agrees with exact at {len(sets)} setting(s); the answer can be read off the drawing ({_from_text(first)}); "
        f"marked points lie on their curves (largest gap {worst_on:.2%} of the plot)",
    )


def _from_text(sc: dict) -> str:
    af = sc["answer_from"]
    if "point" in af:
        return f"the {af['coord']}-coordinate of {af['point']}"
    if "region" in af:
        return f"the area of {af['region']}"
    return f"curve {af['curve']} at x = {af['at_x']:.6g}"


async def check_naive(p: dict, exact: float, tol: dict) -> dict | None:
    """Keep the 'tempting wrong answer' only if its code runs and it really is wrong."""
    naive = p.get("naive")
    if not naive or not naive.get("naive_py"):
        return None
    res = await run_exact(naive["naive_py"], [default_params(p.get("params") or [])], fn="naive")
    if not res[0].ok:
        return None
    v = res[0].value
    if abs(v - exact) <= 1.5 * max(tol["abs"], tol["rel"] * abs(exact)):
        return None
    return {"naive_py": naive["naive_py"], "why_md": naive.get("why_md") or "", "value": v}


def check_choice_static(p: dict) -> Report:
    rep = Report()
    opts = p.get("options_md") or []
    ci = p.get("correct_index")
    if len(opts) < 3 or len(set(o.strip().lower() for o in opts)) != len(opts):
        rep.add("options", False, "needs at least 3 distinct options")
    elif ci is None or not 0 <= ci < len(opts):
        rep.add("options", False, "correct_index is out of range")
    else:
        rep.add("options", True, f"{len(opts)} options")
        check_markdown(p, rep)
    return rep


# ------------------------------------------------------------------ text sanity

MD_FIELDS = ("setup_md", "question_md", "solution_md", "explanation_md", "worked_example_md")


def check_markdown(p: dict, rep: Report) -> bool:
    """Every learner-facing text field must be renderable (no escape debris, balanced maths)."""
    texts = [(k, p.get(k)) for k in MD_FIELDS] + [(f"options_md[{i}]", o) for i, o in enumerate(p.get("options_md") or [])]
    if p.get("naive"):
        texts.append(("naive.why_md", p["naive"].get("why_md")))
    for name, text in texts:
        problem = markdown_problem(text)
        if problem:
            return rep.add("text", False, f"{name} {problem}")
    return True


# ------------------------------------------------------------------ citations


def check_citations(citations: list[dict], chunks_by_id: dict[int, str], rep: Report | None = None) -> list[dict]:
    """Keep citations whose quote is really in the cited chunk. Returns [{chunk_id, quote}]."""
    good = []
    for c in citations or []:
        text = chunks_by_id.get(int(c.get("chunk", -1)))
        if text is not None and quote_in_text(c.get("quote", ""), text):
            good.append({"chunk_id": int(c["chunk"]), "quote": c["quote"].strip()})
    if rep is not None:
        total = len(citations or [])
        rep.add("citations", bool(good), f"{len(good)} of {total} quoted passage(s) found in the cited chunk(s)")
    return good


# ------------------------------------------------------------------ blind solver


def solver_view(p: dict, facts: dict | None = None) -> str:
    """The problem exactly as a learner sees it, at default parameter values. `facts` (from the
    local checks) supplies the figure, which is given in words."""
    values = default_params(p.get("params") or [])
    parts = [render_text(p.get("setup_md", ""), values), "", render_text(p.get("question_md", ""), values)]
    fig = (facts or {}).get("figure")
    if fig:
        parts += ["", "Figure shown with the problem:", figures.describe(fig)]
    if p.get("kind") == "graph":
        parts += ["", figures.answer_format((facts or {})["graph"])]
    elif p.get("kind") == "choice":
        parts.append("")
        parts += [f"({i}) {o}" for i, o in enumerate(p.get("options_md") or [])]
    else:
        ans = p.get("answer") or {}
        kind = "a probability between 0 and 1" if ans.get("kind") == "probability" else "a number"
        if ans.get("integer"):
            kind = "a whole number"
        unit = f" in {ans['unit']}" if ans.get("unit") else ""
        parts += ["", f"(Answer format: {kind}{unit}.)"]
    return "\n".join(parts).strip()


async def blind_solve(llm: LLM, problems: list[dict], job_id: int | None = None, facts: list[dict] | None = None) -> list[dict]:
    """Ask the solver model to solve `problems` blind. Returns, per problem,
    {ok, value | choice_index | graph, ambiguous, note, error}. `facts` (parallel to
    `problems`) carries each problem's figure."""
    if not problems:
        return []
    facts = facts or [{} for _ in problems]
    body = "\n\n".join(f"### Problem {i}\n{solver_view(p, f)}" for i, (p, f) in enumerate(zip(problems, facts)))
    out = await llm.structured("solver", prompts.SOLVER_SYSTEM, prompts.SOLVER_TASK.format(problems=body), prompts.SOLVER_SCHEMA, job_id=job_id)
    by_id = {int(a["id"]): a for a in out.get("answers", [])}
    results: list[dict] = []
    for i, p in enumerate(problems):
        a = by_id.get(i)
        if a is None:
            results.append({"ok": False, "error": "solver returned no answer"})
        elif a.get("ambiguous"):
            results.append({"ok": False, "ambiguous": True, "note": a.get("note", ""), "error": f"solver found it ambiguous: {a.get('note', '')}"})
        elif p.get("kind") == "graph":
            mode = facts[i]["graph"]["mode"]
            marks = [m for m in a.get("marks") or [] if isinstance(m, str)]
            xy = a.get("xy") or []
            if mode == "shift":
                ans = {"curve": marks[0] if marks else None, "direction": a.get("direction")}
            elif mode == "place":
                ans = {"x": xy[0], "y": xy[1]} if len(xy) == 2 else {}
            else:
                ans = {"marks": marks}
            results.append({"ok": True, "graph": ans, "note": a.get("note", "")})
        elif p.get("kind") == "choice":
            results.append({"ok": a.get("choice_index") is not None, "choice_index": a.get("choice_index"), "note": a.get("note", "")})
        elif not a.get("solve_py"):
            results.append({"ok": False, "error": "solver returned no code"})
        else:
            r = (await run_calls(a["solve_py"], [("solve", [])]))[0]
            results.append({"ok": r.ok, "value": r.value, "note": a.get("note", ""), "code": a["solve_py"], "error": None if r.ok else f"solver code failed: {r.error}"})
    return results


def judge_solver(p: dict, exact: float | None, solved: dict, rep: Report, model: str, facts: dict | None = None) -> bool:
    if not solved.get("ok"):
        return rep.add("independent_solver", False, solved.get("error") or "no answer")
    if p.get("kind") == "graph":
        f = facts or {}
        same = graph_correct(f["graph"]["mode"], f["figure"], f["graph_key"], solved["graph"])
        said = _graph_text(solved["graph"])
        return rep.add(
            "independent_solver",
            same,
            f"{model}, reading the question and the figure, marked {said}" + ("" if same else f"; the author's key is {_graph_text(f['graph_key'])} ({solved.get('note', '')})"),
        )
    if p.get("kind") == "choice":
        same = solved["choice_index"] == p.get("correct_index")
        return rep.add(
            "independent_solver",
            same,
            f"{model} chose option {solved['choice_index']}" + ("" if same else f", the author marked {p.get('correct_index')} ({solved.get('note', '')})"),
        )
    same = answers_match(solved["value"], exact, bool((p.get("answer") or {}).get("integer")))
    return rep.add(
        "independent_solver",
        same,
        f"{model}, reading only the question, got {solved['value']:.6g}" + ("" if same else f"; the author's exact answer is {exact:.6g} ({solved.get('note', '')})"),
    )


def _graph_text(a: dict) -> str:
    if a.get("marks") is not None:
        return ", ".join(a["marks"]) or "nothing"
    if "curve" in a:
        return f"{a.get('curve')} moving {a.get('direction')}"
    if "x" in a:
        return f"({a['x']:.5g}, {a['y']:.5g})"
    return "nothing"


async def verify_local(p: dict, *, need_sim: bool = False) -> tuple[Report, dict]:
    """Every check that needs no model, for a problem of any kind: the answer's computations
    (numeric), the options (choice), and the figure with its key (graph, or any problem that
    carries a figure)."""
    kind = p.get("kind")
    if kind == "choice":
        rep, facts = check_choice_static(p), {"correct_index": p.get("correct_index")}
    elif kind == "graph":
        rep, facts = Report(), {}
        check_markdown(p, rep)
    else:
        rep, facts = await verify_numeric_local(p, need_sim=need_sim)
    if rep.ok:
        await figures.verify_figure(p, rep, facts)
    return rep, facts


# ------------------------------------------------------------------ drawings against the book


def drawing_of(p: dict, facts: dict) -> str | None:
    """What an item draws for the learner, in words, or None if it draws nothing: its figure,
    or (a scenario, which has sliders) its scene or the response curve of its model. The
    simulation of a standalone problem is a check only and is never shown."""
    parts = []
    if facts.get("figure"):
        parts.append("A figure shown with the question, before the learner answers:\n" + figures.describe(facts["figure"]))
    kind = sim_kind(p["sim_js"]) if p.get("sim_js") else None
    params = p.get("params") or []
    if kind == "scene" and params and facts.get("scene"):
        sc = facts["scene"]
        parts.append(
            f"A scene the learner explores (a scenario's scene; its answer is hidden until they predict): \"{sc['y_label']}\" (vertical) against "
            f"\"{sc['x_label']}\" (horizontal); curves: {', '.join(sc['curves']) or 'none'}; marked points: {', '.join(sc['points']) or 'none'}; "
            f"shaded regions: {', '.join(sc['regions']) or 'none'}."
            + (f" Sliders: {', '.join(x['label'] for x in params)}." if params else "")
        )
    elif kind == "model" and params:
        sp = next((x for x in params if x["name"] == facts.get("sweep_param")), params[0])
        parts.append(f"A response curve: the answer to the question (vertical) plotted against \"{sp['label']}\" (horizontal).")
    return "\n".join(parts) or None


async def check_diagrams(llm: LLM, system: str | None, items: list[tuple[dict, Report, dict]], chunks_by_id: dict[int, str] | None, *, model: str, job_id: int | None = None) -> None:
    """Hold every drawing among `items` ((problem, report, facts), reports still passing) to the
    book. First mechanically: the author must say where the drawing comes from, and a passage
    claimed must really be in the chapter. Then one call to a model that has the chapter: is this
    the chapter's diagram (or, for a drawing claimed as the author's own, does the chapter really
    have none), and does a figure give its answer away? Adds a `diagram` check to each report."""
    asked: list[tuple[dict, Report, str, str]] = []
    for p, rep, facts in items:
        if not rep.ok:
            continue
        shown = drawing_of(p, facts)
        if shown is None:
            continue
        d = p.get("diagram") or {}
        if d.get("source") == "book":
            good = check_citations([{"chunk": d.get("chunk"), "quote": d.get("quote") or ""}], chunks_by_id or {}) if d.get("chunk") is not None else []
            if chunks_by_id is not None and not good:
                rep.add("diagram", False, "`diagram` cites a passage that is not in that chunk word for word: quote the figure caption, figure description or equation exactly")
                continue
            source = f"the book, chunk {d.get('chunk')}: \"{(d.get('quote') or '').strip()}\""
        elif d.get("source") == "own":
            source = "own (the author says the chapter has no diagram or equation for this)"
        else:
            rep.add("diagram", False, "the item draws something but `diagram` does not say where the drawing comes from")
            continue
        asked.append((p, rep, shown, source))
    if not asked or system is None:
        return
    body = "\n\n".join(
        f"### Drawing {i}\nQuestion: {' '.join((render_text(p.get('setup_md', ''), default_params(p.get('params') or [])) + ' ' + render_text(p.get('question_md', ''), default_params(p.get('params') or []))).split())}\n"
        f"{shown}\nSaid to come from: {source}"
        for i, (p, _, shown, source) in enumerate(asked)
    )
    out = await llm.structured("solver", system, prompts.DIAGRAM_TASK.format(drawings=body), prompts.DIAGRAM_SCHEMA_OUT, job_id=job_id)
    by_id = {int(v["id"]): v for v in out.get("verdicts", [])}
    for i, (p, rep, _, source) in enumerate(asked):
        v = by_id.get(i)
        if v is None:
            rep.add("diagram", False, "the drawing was not checked against the book (no verdict returned)")
        elif not v.get("faithful"):
            rep.add("diagram", False, f"{model} does not find this drawing in the chapter: {v.get('reason', '')}")
        elif v.get("reveals_answer") and p.get("figure_js"):
            rep.add("diagram", False, f"the figure gives the answer away: {v.get('reason', '')}")
        else:
            rep.add("diagram", True, f"{model} recognises the drawing as the chapter's ({source.split(':')[0]}): {v.get('reason', '')}")


# ------------------------------------------------------------------ one-call verification for standalone problems


async def verify_problems(
    llm: LLM, problems: list[dict], *, solver_model: str, job_id: int | None = None, system: str | None = None, chunks_by_id: dict[int, str] | None = None
) -> list[tuple[Report, dict]]:
    """Verify a batch of standalone problems (variants, sealed items, diagnostic items).
    Returns (report, facts) per problem; facts has exact / correct_index / figure etc.
    `system` is the chapter prompt and `chunks_by_id` its chunks: with them, drawings are
    checked against the book."""
    import asyncio

    locals_ = await asyncio.gather(*(verify_local(p) for p in problems))
    passing = [i for i, (rep, _) in enumerate(locals_) if rep.ok]
    solved = await blind_solve(llm, [problems[i] for i in passing], job_id=job_id, facts=[locals_[i][1] for i in passing])
    for i, s in zip(passing, solved):
        rep, facts = locals_[i]
        judge_solver(problems[i], facts.get("exact"), s, rep, solver_model, facts)
    await check_diagrams(llm, system, [(p, rep, facts) for p, (rep, facts) in zip(problems, locals_)], chunks_by_id, model=solver_model, job_id=job_id)
    return list(locals_)


# ------------------------------------------------------------------ free-text prompts (recall, oral)

FREE_MODEL_MIN = 0.8  # the rubric must recognise the author's own model answer


async def verify_free(llm: LLM, prompts_: list[dict], chunks_by_id: dict[int, str], *, max_points: int = 5, job_id: int | None = None) -> list[tuple[Report, dict]]:
    """Check free-text prompts. There is no number to recompute, so the checks are on the
    rubric: its points must be grounded in the book, it must accept the author's model answer,
    and it must reject the answer of someone holding the misconception. A rubric that cannot
    tell those two apart would grade anything. Returns (report, {citations}) per prompt."""
    import asyncio

    from .. import grader

    async def one(f: dict) -> tuple[Report, dict]:
        rep = Report()
        facts: dict = {}
        points = [p.strip() for p in f.get("points") or [] if p and p.strip()]
        if not (f.get("prompt_md") or "").strip():
            rep.add("prompt", False, "no prompt")
            return rep, facts
        for name in ("prompt_md", "model_answer_md"):
            problem = markdown_problem(f.get(name))
            if problem:
                rep.add("text", False, f"{name} {problem}")
                return rep, facts
        if not rep.add("rubric", 2 <= len(points) <= max_points, f"{len(points)} key point(s) (2 to {max_points} allowed)"):
            return rep, facts
        facts["citations"] = check_citations(f.get("citations") or [], chunks_by_id, rep)
        if not rep.ok:
            return rep, facts
        good, bad = await asyncio.gather(
            grader.grade_free(llm, question_md=f["prompt_md"], points=points, answer=f.get("model_answer_md") or "", job_id=job_id),
            grader.grade_free(llm, question_md=f["prompt_md"], points=points, answer=f.get("wrong_answer_md") or "", job_id=job_id),
        )
        rep.add("rubric_accepts_model_answer", good["score"] >= FREE_MODEL_MIN, f"the grader scored the model answer {good['score']:.2f}" + ("" if good["score"] >= FREE_MODEL_MIN else f": {good['feedback_md']}"))
        rep.add("rubric_rejects_misconception", not bad["passed"], f"the grader scored the misconception answer {bad['score']:.2f}")
        return rep, facts

    return list(await asyncio.gather(*(one(f) for f in prompts_)))


def micro_as_problem(m: dict) -> dict:
    """A one-tap question in the shape of a choice problem, so the usual checks apply."""
    return {
        "kind": "choice", "title": None, "setup_md": "", "question_md": m.get("question_md") or "", "answer": None, "exact_py": None, "sim_js": None,
        "estimand": "mean", "options_md": m.get("options_md") or [], "correct_index": m.get("correct_index"), "solution_md": m.get("why_md") or "",
    }


def check_micro(m: dict, rep: Report) -> bool:
    words = len((m.get("question_md") or "").split())
    opts = m.get("options_md") or []
    if words > 45:
        return rep.add("brevity", False, f"the question is {words} words (limit 30)")
    if any(len(o.split()) > 18 for o in opts):
        return rep.add("brevity", False, "an option is longer than 12 words")
    return True


# ------------------------------------------------------------------ adjudication (scene / quantum items)


def is_rich(p: dict) -> bool:
    """Items where a sign or normalisation dispute is likeliest and a lost scenario costs most:
    drawn scenes, and anything computed with QuTiP."""
    return (bool(p.get("sim_js")) and sim_kind(p["sim_js"]) == "scene") or "qutip" in (p.get("exact_py") or "")


async def adjudicate(llm: LLM, p: dict, exact: float, solved: dict, rep: Report, model: str, job_id: int | None = None) -> bool:
    """The author and the independent solver disagree. A third, stronger model reads the
    question as the learner would, sees both computations, and writes its own. The author's
    answer is restored only if the adjudicator sides with the author AND its own code reproduces
    the author's number: two of three independent computations, plus a ruling that the wording
    admits one reading. Returns True if the item is restored."""
    if not solved.get("ok") or solved.get("value") is None or p.get("kind") == "choice":
        return False
    task = prompts.ADJUDICATOR_TASK.format(
        problem=solver_view(p), first_code=p.get("exact_py") or "", first_value=f"{exact:.10g}",
        second_code=solved.get("code") or "", second_value=f"{solved['value']:.10g}", second_note=solved.get("note") or "",
    )
    out = await llm.structured("adjudicator", prompts.ADJUDICATOR_SYSTEM, task, prompts.ADJUDICATOR_SCHEMA, job_id=job_id)
    verdict = out.get("verdict")
    own = (await run_calls(out.get("solve_py") or "", [("solve", [])]))[0] if out.get("solve_py") else None
    agrees = own is not None and own.ok and answers_match(own.value, exact, bool((p.get("answer") or {}).get("integer")))
    restored = verdict == "first" and agrees
    detail = f"{model} ruled for the {'author' if verdict == 'first' else 'independent solver' if verdict == 'second' else verdict}"
    detail += f" and its own computation gave {own.value:.6g}" if own is not None and own.ok else " but its own code did not run"
    detail += f": {out.get('reason', '')}"
    if restored:
        for c in rep.checks:
            if c["name"] == "independent_solver" and not c["ok"]:
                c["ok"] = True
                c["detail"] += " [overruled by adjudication]"
    rep.add("adjudication", restored, detail)
    return restored
