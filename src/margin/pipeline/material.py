"""Generation and verification of Flawed Apprentice episodes and transfer missions. Each is
written the first time the learner opens one from a concept (Builder.run_material_job, a job of
kind "apprentice" or "mission"), with the chapter's cached context.

Both follow the rule the rest of the pipeline follows: what the author model writes reaches the
learner only if something independent agrees with it.

  apprentice episode   the problem passes the usual exact-code + blind-solver checks; the
                       apprentice's final number is recomputed from its own (flawed) reasoning
                       and must differ from the truth exactly when a bug was planted; and a
                       reviewer model that sees only the problem and the steps must find the
                       first faulty step where the author says it is (or find none, if clean).
  mission              for each situation, a blind solver must pick the same tool AND reach the
                       same number; the pair must really be the kind of contrast it claims; the
                       "when does this not apply" rubric must tell a right answer from a wrong one.
"""

from __future__ import annotations

import random
from typing import Any

from ..grading import prediction_tolerance
from ..sandbox.pyrunner import run_exact
from ..util import jdump, jload, markdown_problem, now_iso
from . import prompts, verify

MAX_TOOLS = 4


# ------------------------------------------------------------------ shared lookups


def related_nodes(db, node, limit: int = 3) -> list[Any]:
    """Nodes this one is contrasted or confused with; padded with chapter neighbours."""
    rows = db.all(
        """SELECT n.* FROM edges e JOIN nodes n ON n.id = CASE WHEN e.src = ? THEN e.dst ELSE e.src END
           WHERE (e.src = ? OR e.dst = ?) AND e.type IN ('confused_with', 'contrasts_with') AND e.status = 'active' AND n.status = 'active'
           ORDER BY (e.type = 'confused_with') DESC, e.confidence DESC""",
        [node["id"], node["id"], node["id"]],
    )
    out, seen = [], {node["id"]}
    for r in rows:
        if r["id"] not in seen:
            seen.add(r["id"])
            out.append(r)
    if len(out) < 2:
        sibs = db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' AND id != ? ORDER BY ABS(ord - ?), ord", [node["chapter_id"], node["id"], node["ord"]])
        for r in sibs:
            if r["id"] not in seen and len(out) < 2:
                seen.add(r["id"])
                out.append(r)
    return out[:limit]


def misconception_seeds(db, node) -> str:
    """What learners of this node get wrong: the concept's tempting wrong answer (written with its
    practice problems), what the node is confused with, and this learner's own wrong answers on it."""
    lines: list[str] = []
    mis = jload(db.val("SELECT misconception FROM nodes WHERE id = ?", [node["id"]]), None)
    why = (mis or {}).get("why_md")
    if not why:
        # Material built before the concept's own field existed kept it on its prediction scenario.
        sc = db.one("SELECT payload FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [node["id"]])
        why = ((jload(sc["payload"], {}) if sc else {}).get("naive") or {}).get("why_md")
    if why:
        lines.append(f"- The tempting wrong line of reasoning on this component: {why}")
    for r in related_nodes(db, node):
        lines.append(f"- It is commonly confused or contrasted with \"{r['name']}\": {r['description']}")
    # The learner's own wrong answers on this component's practice problems.
    own = db.all(
        """SELECT a.value, a.exact FROM attempts a JOIN items i ON i.id = a.item_id
           WHERE i.node_id = ? AND i.role = 'variant' AND i.kind = 'numeric' AND a.correct = 0 AND a.value IS NOT NULL AND a.exact IS NOT NULL
           ORDER BY a.id DESC LIMIT 3""",
        [node["id"]],
    )
    for a in own:
        lines.append(f"- This learner's own mistake on a problem on this component: they answered {a['value']:.4g}, the truth was {a['exact']:.4g}.")
    return "\n".join(lines) or "- (none recorded: use the misconception most typical for this component)"


def interest_lines(db) -> str:
    """The learner's interests, as they wrote them on the Settings page or in the setup guide."""
    from ..api.learn import user_settings

    text = (user_settings(db).get("interests") or "").strip()
    got = [x.strip(" -*\t") for x in text.splitlines() if x.strip(" -*\t")]
    if not got:
        return "- (nothing known: use everyday settings such as shopping, sport, commuting, a small business, a household budget)"
    return "\n".join(f"- {x}" for x in got[:14])


# ------------------------------------------------------------------ Flawed Apprentice


def steps_text(steps: list[str]) -> str:
    return "\n".join(f"{i}. {s.strip()}" for i, s in enumerate(steps, 1))


async def build_apprentice(b, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
    from .build import _insert_item, _problem_payload

    db, s = b.db, b.s
    node = db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
    n_prev = db.val("SELECT COUNT(*) FROM apprentice_episodes WHERE node_id = ?", [node_id], 0)
    n_book = db.val("SELECT COUNT(*) FROM apprentice_episodes WHERE book_id = ?", [node["book_id"]], 0)
    rnd = random.Random(f"apprentice-{node_id}-{n_prev}-{n_book}")
    clean = rnd.random() < s.apprentice_clean_share
    n_bugs = 0 if clean else (2 if rnd.random() < 0.2 else 1)
    mode = prompts.APPRENTICE_MODE_CLEAN if clean else prompts.APPRENTICE_MODE_BUGGY.format(n=n_bugs)
    task = prompts.APPRENTICE_TASK.format(
        name=node["name"], kind=node["kind"], description=node["description"], mode=mode, seeds=misconception_seeds(db, node),
        code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS,
    )
    out = await b.llm.structured("smith", system, task, prompts.APPRENTICE_SCHEMA, job_id=b.job_id, salt=f"try{n_prev}")
    problem = {**out["problem"], "kind": "numeric"}
    (rep, facts), = await verify.verify_problems(b.llm, [problem], solver_model=s.models["solver"], job_id=b.job_id)
    steps = [x for x in out.get("steps") or [] if x and x.strip()]
    bugs = out.get("bugs") or []
    claimed = None

    if rep.ok:
        bad_text = next((markdown_problem(x) for x in steps if markdown_problem(x)), None)
        if bad_text:
            rep.add("text", False, f"a step {bad_text}")
        rep.add("steps", 3 <= len(steps) <= 7, f"{len(steps)} step(s) (3 to 6 expected)")
        ok_bugs = (len(bugs) == 0) if clean else (1 <= len(bugs) <= 3 and all(1 <= x["step"] <= len(steps) for x in bugs))
        rep.add("bugs", ok_bugs, "a clean solution, no planted error" if clean and ok_bugs else f"{len(bugs)} planted error(s), each at a step that exists" if ok_bugs else f"expected {'no' if clean else n_bugs} planted error(s) at valid steps, got {[x.get('step') for x in bugs]}")
    if rep.ok:
        res = (await run_exact(out.get("claimed_py") or "", [{}], fn="claimed"))[0]
        if not res.ok:
            rep.add("claimed_answer", False, f"claimed() failed: {res.error}")
        else:
            claimed = res.value
            tol = prediction_tolerance(problem.get("answer") or {})
            gap = abs(claimed - facts["exact"])
            differs = gap > 1.5 * max(tol["abs"], tol["rel"] * abs(facts["exact"]), 1e-9)
            if clean:
                rep.add("claimed_answer", not differs, f"the clean solution ends at {claimed:.6g}; the true answer is {facts['exact']:.6g}")
            else:
                rep.add("claimed_answer", differs, f"the flawed solution ends at {claimed:.6g}; the true answer is {facts['exact']:.6g}" + ("" if differs else " (the planted error does not change the answer)"))
    if rep.ok:
        rv = await b.llm.structured(
            "solver", prompts.REVIEWER_SYSTEM, prompts.REVIEWER_TASK.format(problem=verify.solver_view(problem), steps=steps_text(steps)), prompts.REVIEWER_SCHEMA, job_id=b.job_id
        )
        if clean:
            rep.add("independent_review", bool(rv.get("correct")), f"{s.models['solver']}, shown only the steps, " + ("found no error" if rv.get("correct") else f"objected to step {rv.get('first_wrong_step')}: {rv.get('reason', '')}"))
        else:
            first = min(x["step"] for x in bugs)
            got = rv.get("first_wrong_step")
            found = (not rv.get("correct")) and got is not None and first <= got <= first + 1
            rep.add("independent_review", found, f"{s.models['solver']}, shown only the steps, " + (f"found the error at step {got}" if found else f"said {'the solution is correct' if rv.get('correct') else f'the first error is at step {got}'}; the author planted it at step {first}"))

    payload = {
        "persona": out.get("persona") or "",
        "steps": steps,
        "claimed": claimed,
        "bugs": [{**x, "id": i} for i, x in enumerate(bugs)],
        "correct_solution_md": out.get("correct_solution_md") or "",
    }
    with db.tx() as con:
        item_id = _insert_item(con, node, "apprentice", "numeric", "generated", 0, rep.ok, _problem_payload(problem, facts), facts.get("exact"), None, rep.as_json(), difficulty=0.5)
        con.execute(
            """INSERT INTO apprentice_episodes (book_id, chapter_id, node_id, item_id, status, clean, payload, verification, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [node["book_id"], node["chapter_id"], node_id, item_id, "verified" if rep.ok else "rejected", int(clean), jdump(payload), jdump(rep.as_json()), now_iso()],
        )
    b.ctx.log(f"{node['name']}: apprentice episode ({'clean' if clean else f'{len(bugs)} planted error(s)'}) " + ("verified" if rep.ok else f"REJECTED: {rep.failures()}"))
    return rep.ok


# ------------------------------------------------------------------ transfer missions

TOOL_QUESTION = "Which of these ideas is the right tool for this situation?"
NONE_OPTION = "None of these"


async def build_mission(b, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
    from .build import _free_payload, _insert_item, _problem_payload

    db, s = b.db, b.s
    node = db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
    tools = [node] + related_nodes(db, node, MAX_TOOLS - 1)
    by_key = {t["key"] if t["chapter_id"] == node["chapter_id"] else f"n{t['id']}": t for t in tools}
    n_prev = db.val("SELECT COUNT(*) FROM missions WHERE book_id = ?", [node["book_id"]], 0)
    pair_type = "same_surface" if n_prev % 2 == 0 else "same_structure"
    task = prompts.MISSION_TASK.format(
        name=node["name"], kind=node["kind"], description=node["description"],
        tools="\n".join(f"- {k}: {t['name']}. {t['description']}" for k, t in by_key.items()),
        interests=interest_lines(db), pair_type=prompts.MISSION_PAIR[pair_type], free_rules=prompts.FREE_RULES, code_rules=prompts.CODE_RULES,
    )
    out = await b.llm.structured("smith", system, task, prompts.MISSION_SCHEMA, job_id=b.job_id, salt=f"try{db.val('SELECT COUNT(*) FROM missions WHERE node_id = ?', [node_id], 0)}")
    cases = out.get("cases") or []
    rep = verify.Report()
    keys = list(by_key)
    own_key = keys[0]
    tool_names = [by_key[k]["name"] for k in keys] + [NONE_OPTION]

    def tool_index(c: dict) -> int | None:
        t = (c.get("tool") or "").strip()
        return len(keys) if t.lower() == "none" else (keys.index(t) if t in keys else None)

    idx = [tool_index(c) for c in cases]
    if not rep.add("pair", len(cases) == 2 and all(i is not None for i in idx), "two situations, each with a tool from the list" if len(cases) == 2 and all(i is not None for i in idx) else f"expected two situations with listed tools, got tools {[c.get('tool') for c in cases]}"):
        pass
    elif pair_type == "same_surface":
        rep.add("contrast", idx[0] == 0 and idx[1] != 0, "the component applies in the first situation and not in the second" if idx[0] == 0 and idx[1] != 0 else "a same-surface pair needs the component to apply in the first situation only")
    else:
        rep.add("contrast", idx[0] == 0 and idx[1] == 0, "both situations need the component" if idx == [0, 0] else "a same-structure pair needs the component in both situations")
    if rep.ok:
        named = [t["name"] for t in tools if len(t["name"]) >= 8 and any(t["name"].lower() in (c.get("text_md") or "").lower() for c in cases)]
        rep.add("disguise", not named, "no situation names a tool" if not named else f"a situation names the tool it is supposed to hide: {named}")

    numeric = [{"kind": "numeric", "title": out.get("theme"), "setup_md": c.get("text_md"), "question_md": c.get("question_md"), "answer": c.get("answer"), "exact_py": c.get("exact_py"), "options_md": None, "correct_index": None, "solution_md": c.get("solution_md")} for c in cases]
    checked: list[tuple[verify.Report, dict]] = []
    free_rep, free_facts = verify.Report(), {}
    if rep.ok:
        choice = [{"kind": "choice", "title": None, "setup_md": c.get("text_md"), "question_md": TOOL_QUESTION, "options_md": [f"{by_key[k]['name']}: {by_key[k]['description']}" for k in keys] + [NONE_OPTION], "correct_index": i, "solution_md": ""} for c, i in zip(cases, idx)]
        import asyncio

        checked, tool_checked, ((free_rep, free_facts),) = await asyncio.gather(
            verify.verify_problems(b.llm, numeric, solver_model=s.models["solver"], job_id=b.job_id),
            verify.verify_problems(b.llm, choice, solver_model=s.models["solver"], job_id=b.job_id),
            verify.verify_free(b.llm, [out.get("boundary") or {}], chunk_text, max_points=4, job_id=b.job_id),
        )
        for k, ((r_num, _), (r_tool, _)) in enumerate(zip(checked, tool_checked), 1):
            rep.add(f"situation_{k}_answer", r_num.ok, "exact code and the independent solver agree" if r_num.ok else r_num.failures())
            rep.add(f"situation_{k}_tool", r_tool.ok, "the independent solver picked the same tool" if r_tool.ok else r_tool.failures())
        rep.add("boundary_rubric", free_rep.ok, "the rubric accepts the model answer and rejects the misconception" if free_rep.ok else free_rep.failures())

    with db.tx() as con:
        item_ids = []
        for c, i, p, chk in zip(cases, idx, numeric, checked or [(verify.Report(), {})] * len(cases)):
            facts = chk[1]
            payload = {**_problem_payload(p, facts), "tools": tool_names, "tool_node_ids": [by_key[k]["id"] for k in keys] + [None], "correct_tool": i}
            item_ids.append(_insert_item(con, node, "mission", "numeric", "generated", 0, rep.ok, payload, facts.get("exact"), None, chk[0].as_json(), difficulty=0.8))
        mp = {"case_item_ids": item_ids, "boundary": _free_payload(out.get("boundary") or {}, free_facts.get("citations") or []), "tools": tool_names}
        con.execute(
            """INSERT INTO missions (book_id, chapter_id, node_id, pair_type, theme, status, payload, verification, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [node["book_id"], node["chapter_id"], node_id, pair_type, (out.get("theme") or "")[:80], "verified" if rep.ok else "rejected", jdump(mp), jdump(rep.as_json()), now_iso()],
        )
    b.ctx.log(f"{node['name']}: transfer mission ({pair_type.replace('_', ' ')}) " + ("verified" if rep.ok else f"REJECTED: {rep.failures()}"))
    return rep.ok
