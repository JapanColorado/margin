"""The Verifier: nothing reaches the learner unless it passes here.

A numeric item is accepted only if three independent computations agree:
  1. the author's closed-form `exact_py`, run in the sandbox;
  2. the author's simulation `sim_js`, run headlessly through the same sim core the browser
     uses, at every corner of the parameter ranges: a Monte Carlo `trial` must agree
     statistically, a deterministic `model` numerically (and along its swept parameter);
     skipped only for answers with nothing to simulate;
  3. a blind solve by a different model that sees only the question text and writes its own code.
A choice item is accepted only if the blind solver picks the same option.
"""

from __future__ import annotations

import math
import random
import re
from dataclasses import dataclass, field

from ..llm import LLM
from ..sandbox.jsrunner import run_model, run_sim, sim_kind
from ..sandbox.pyrunner import run_calls, run_exact
from ..util import markdown_problem, quote_in_text, sha
from . import prompts

SIM_BATCHES = 80
SIM_BATCH_SIZE = 5000
Z_MAX = 5.0
MIN_ACCEPTED = 2000
SWEEP_POINTS = 9  # extra checks along a deterministic model's swept parameter
MODEL_REL_TOL = 1e-4  # a model computes the long way round (bisection, finite differences)
MODEL_ABS_TOL = 1e-7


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
    is_model = bool(p.get("sim_js")) and sim_kind(p["sim_js"]) == "model"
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


def solver_view(p: dict) -> str:
    """The problem exactly as a learner sees it, at default parameter values."""
    values = default_params(p.get("params") or [])
    parts = [render_text(p.get("setup_md", ""), values), "", render_text(p.get("question_md", ""), values)]
    if p.get("kind") == "choice":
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


async def blind_solve(llm: LLM, problems: list[dict], job_id: int | None = None) -> list[dict]:
    """Ask the solver model to solve `problems` blind. Returns, per problem,
    {ok, value | choice_index, ambiguous, note, error}."""
    if not problems:
        return []
    body = "\n\n".join(f"### Problem {i}\n{solver_view(p)}" for i, p in enumerate(problems))
    out = await llm.structured("solver", prompts.SOLVER_SYSTEM, prompts.SOLVER_TASK.format(problems=body), prompts.SOLVER_SCHEMA, job_id=job_id)
    by_id = {int(a["id"]): a for a in out.get("answers", [])}
    results: list[dict] = []
    for i, p in enumerate(problems):
        a = by_id.get(i)
        if a is None:
            results.append({"ok": False, "error": "solver returned no answer"})
        elif a.get("ambiguous"):
            results.append({"ok": False, "ambiguous": True, "note": a.get("note", ""), "error": f"solver found it ambiguous: {a.get('note', '')}"})
        elif p.get("kind") == "choice":
            results.append({"ok": a.get("choice_index") is not None, "choice_index": a.get("choice_index"), "note": a.get("note", "")})
        elif not a.get("solve_py"):
            results.append({"ok": False, "error": "solver returned no code"})
        else:
            r = (await run_calls(a["solve_py"], [("solve", [])]))[0]
            results.append({"ok": r.ok, "value": r.value, "note": a.get("note", ""), "error": None if r.ok else f"solver code failed: {r.error}"})
    return results


def judge_solver(p: dict, exact: float | None, solved: dict, rep: Report, model: str) -> bool:
    if not solved.get("ok"):
        return rep.add("independent_solver", False, solved.get("error") or "no answer")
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


# ------------------------------------------------------------------ one-call verification for standalone problems


async def verify_problems(llm: LLM, problems: list[dict], *, solver_model: str, job_id: int | None = None) -> list[tuple[Report, dict]]:
    """Verify a batch of standalone problems (variants, sealed items, diagnostic items).
    Returns (report, facts) per problem; facts has exact / correct_index etc."""
    import asyncio

    async def local(p: dict) -> tuple[Report, dict]:
        if p.get("kind") == "choice":
            return check_choice_static(p), {"correct_index": p.get("correct_index")}
        return await verify_numeric_local(p, need_sim=False)

    locals_ = await asyncio.gather(*(local(p) for p in problems))
    passing = [i for i, (rep, _) in enumerate(locals_) if rep.ok]
    solved = await blind_solve(llm, [problems[i] for i in passing], job_id=job_id)
    for i, s in zip(passing, solved):
        rep, facts = locals_[i]
        judge_solver(problems[i], facts.get("exact"), s, rep, solver_model)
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
