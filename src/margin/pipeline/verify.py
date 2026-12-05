"""The Verifier: nothing reaches the learner unless it passes here.

A numeric item is accepted only if two independent computations agree:
  1. the author's closed-form `exact_py`, run in the sandbox;
  2. a blind solve by a different model that sees only the question text and writes its own code.
A choice item is accepted only if the blind solver picks the same option.
A graph item (answered on its figure) is accepted only if its key is consistent with the
geometry of the figure (pipeline/figure.py) and the blind solver, given the figure in words,
marks the same thing.
Every figure must also be the textbook's own diagram: `check_diagrams` has a model compare each
with the chapter.
A question that names a figure of the book is kept only if the learner will see that figure
(`check_book_figures`, pipeline/bookfig.py): it is linked and shown above the question, and the
blind solver sees its picture too.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from ..grading import graph_correct
from ..llm import LLM, Doc
from ..sandbox.pyrunner import run_calls, run_exact
from ..util import markdown_problem, quote_in_text
from . import bookfig, prompts
from . import figure as figures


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


# ------------------------------------------------------------------ numeric items: local checks


def answers_match(a: float, b: float, integer: bool = False) -> bool:
    if integer:
        return abs(a - b) < 1e-9
    return abs(a - b) <= max(1e-6, 2e-3 * abs(b))


async def verify_numeric_local(p: dict) -> tuple[Report, dict]:
    """The exact_py check. Returns the report and facts worth storing (the exact value and its
    exact text form)."""
    rep = Report()
    facts: dict = {}
    ans = p.get("answer") or {}
    if not p.get("exact_py"):
        rep.add("exact", False, "no exact_py")
        return rep, facts
    if not check_markdown(p, rep):
        return rep, facts
    (res,) = await run_exact(p["exact_py"], [{}])
    if not res.ok:
        rep.add("exact", False, f"exact() failed: {res.error}")
        return rep, facts
    value = res.value
    if ans.get("kind") == "probability" and (value < -1e-12 or value > 1 + 1e-12):
        rep.add("exact", False, f"answer is declared a probability but exact() returned {value}")
        return rep, facts
    if ans.get("integer") and abs(value - round(value)) > 1e-9:
        rep.add("exact", False, f"answer is declared a whole number but exact() returned {value}")
        return rep, facts
    facts["exact"] = value
    facts["exact_text"] = res.text
    rep.add("exact", True, f"exact() = {res.text or f'{value:.6g}'}")
    return rep, facts


async def check_misconception(m: dict | None, exact: float | None, integer: bool = False) -> dict | None:
    """Keep a concept's tempting wrong answer only if its code runs and the number it gives on its
    problem really is wrong. Returns {why_md, value} or None."""
    if not m or not m.get("wrong_py") or not (m.get("why_md") or "").strip() or exact is None or markdown_problem(m.get("why_md")):
        return None
    (res,) = await run_exact(m["wrong_py"], [{}], fn="wrong")
    if not res.ok or res.value is None or answers_match(res.value, exact, integer):
        return None
    return {"why_md": m["why_md"].strip(), "value": res.value}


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

MD_FIELDS = ("setup_md", "question_md", "solution_md")


def check_markdown(p: dict, rep: Report) -> bool:
    """Every learner-facing text field must be renderable (no escape debris, balanced maths)."""
    texts = [(k, p.get(k)) for k in MD_FIELDS] + [(f"options_md[{i}]", o) for i, o in enumerate(p.get("options_md") or [])]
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


def solver_view(p: dict, facts: dict | None = None, images: list[str] | None = None) -> str:
    """The problem exactly as a learner sees it. `facts` (from the local checks) supplies the
    figure, which is given in words; `images` names the attached pictures of the book's figures
    the learner sees with it."""
    parts = [p.get("setup_md") or "", "", p.get("question_md") or ""]
    if images:
        parts += ["", "The book's figure(s) the learner sees with the problem: " + "; ".join(images) + "."]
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
    docs: list[Doc] = []
    views = []
    for i, (p, f) in enumerate(zip(problems, facts)):
        names = []
        for label, data, kind in f.get("book_figure_images") or []:
            docs.append(Doc(data, kind))
            names.append(f"{label} (image {len(docs)})")
        views.append(f"### Problem {i}\n{solver_view(p, f, names)}")
    body = "\n\n".join(views)
    out = await llm.structured("solver", prompts.SOLVER_SYSTEM, prompts.SOLVER_TASK.format(problems=body), prompts.SOLVER_SCHEMA, job_id=job_id, docs=docs or None)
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
        if a is not None and a.get("figure_gives_answer") and facts[i].get("book_figure_images"):
            results[-1]["figure_gives_answer"] = True
    return results


def judge_solver(p: dict, exact: float | None, solved: dict, rep: Report, model: str, facts: dict | None = None) -> bool:
    if solved.get("figure_gives_answer"):
        rep.add("book_figure", False, f"{model} finds the answer shown in the book's figure that comes with the question: ask something the figure does not show")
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


def check_book_figures(p: dict, rep: Report, facts: dict, figs: bookfig.BookFigures, at: tuple[int, int] | None = None) -> bool:
    """A question that names a figure of the book (or points at one) must leave the learner
    seeing it: the figure is linked (`facts["book_figures"]`, stored in the payload) and its
    picture goes to the blind solver (`facts["book_figure_images"]`); one that cannot be shown
    rejects the question. `at`: a Reader stop's (unit id, block it comes after), where a figure
    just read past needs no link. Adds no check to a question that names none."""
    links, shown, problem = figs.check(p, own_figure=bool(facts.get("figure")), at=at)
    if problem:
        return rep.add("book_figure", False, problem)
    if not links and not shown:
        return True
    facts["book_figures"] = links
    facts["book_figure_images"] = [img for img in (figs.image(f) for f in shown) if img]
    said = ", ".join(f["label"] for f in links)
    return rep.add("book_figure", True, (f"{said} shown with the question" if said else "the figure is in the section just read"))


async def verify_local(p: dict, figs: bookfig.BookFigures | None = None, at: tuple[int, int] | None = None) -> tuple[Report, dict]:
    """Every check that needs no model, for a problem of any kind: the answer's computations
    (numeric), the options (choice), the figure with its key (graph, or any problem that
    carries a figure), and with `figs` (the book's figures) the book's figures it names (`at`:
    a Reader stop's place)."""
    kind = p.get("kind")
    if kind == "choice":
        rep, facts = check_choice_static(p), {"correct_index": p.get("correct_index")}
    elif kind == "graph":
        rep, facts = Report(), {}
        check_markdown(p, rep)
    else:
        rep, facts = await verify_numeric_local(p)
    if rep.ok:
        await figures.verify_figure(p, rep, facts)
    if rep.ok and figs is not None:
        check_book_figures(p, rep, facts, figs, at)
    return rep, facts


# ------------------------------------------------------------------ drawings against the book


def drawing_of(p: dict, facts: dict) -> str | None:
    """What an item draws for the learner, in words (its figure), or None if it draws nothing."""
    if facts.get("figure"):
        return "A figure shown with the question, before the learner answers:\n" + figures.describe(facts["figure"])
    return None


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
        f"### Drawing {i}\nQuestion: {' '.join(((p.get('setup_md') or '') + ' ' + (p.get('question_md') or '')).split())}\n"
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
    llm: LLM,
    problems: list[dict],
    *,
    solver_model: str,
    job_id: int | None = None,
    system: str | None = None,
    chunks_by_id: dict[int, str] | None = None,
    figs: bookfig.BookFigures | None = None,
) -> list[tuple[Report, dict]]:
    """Verify a batch of standalone problems (variants, sealed items, diagnostic items).
    Returns (report, facts) per problem; facts has exact / correct_index / figure etc.
    `system` is the chapter prompt and `chunks_by_id` its chunks: with them, drawings are
    checked against the book. `figs`: the book's figures, which a question may name."""
    import asyncio

    locals_ = await asyncio.gather(*(verify_local(p, figs) for p in problems))
    passing = [i for i, (rep, _) in enumerate(locals_) if rep.ok]
    solved = await blind_solve(llm, [problems[i] for i in passing], job_id=job_id, facts=[locals_[i][1] for i in passing])
    for i, s in zip(passing, solved):
        rep, facts = locals_[i]
        judge_solver(problems[i], facts.get("exact"), s, rep, solver_model, facts)
    await check_diagrams(llm, system, [(p, rep, facts) for p, (rep, facts) in zip(problems, locals_)], chunks_by_id, model=solver_model, job_id=job_id)
    return list(locals_)


# ------------------------------------------------------------------ free-text prompts (recall, a mission's boundary question)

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
