"""Generation and verification of Stage 3 material: Flawed Apprentice episodes and transfer
missions. Called from the prepare job (Builder.run_prepare_job) with a chapter's cached context.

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
    """What learners of this node get wrong: the scenario's tempting wrong answer, what the node
    is confused with, and this learner's own wrong predictions with their own explanations."""
    lines: list[str] = []
    sc = db.one("SELECT payload FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [node["id"]])
    if sc:
        naive = jload(sc["payload"], {}).get("naive")
        if naive and naive.get("why_md"):
            lines.append(f"- The tempting wrong line of reasoning on this component: {naive['why_md']}")
    for r in related_nodes(db, node):
        lines.append(f"- It is commonly confused or contrasted with \"{r['name']}\": {r['description']}")
    # The learner's own wrong predictions on this component's simulation.
    own = db.all(
        """SELECT a.value, a.exact FROM attempts a JOIN items i ON i.id = a.item_id
           WHERE i.node_id = ? AND a.phase = 'predict' AND a.verdict = 'miss' AND a.value IS NOT NULL ORDER BY a.id DESC LIMIT 3""",
        [node["id"]],
    )
    for a in own:
        lines.append(f"- This learner's own mistake on this component's simulation: they predicted {a['value']:.4g}, the truth was {a['exact']:.4g}.")
    profile = db.all("SELECT text FROM profile_claims WHERE kind = 'confusion' ORDER BY id DESC LIMIT 4")
    for c in profile:
        lines.append(f"- From their history, a recurring confusion (use only if it bears on this component): {c['text']}")
    return "\n".join(lines) or "- (none recorded: use the misconception most typical for this component)"


def interest_lines(db) -> str:
    from ..profile import interests

    got = interests(db)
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


async def build_explain(b, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
    """The control arm's material: one prompt to explain the concept in the learner's own words,
    with a rubric grounded in the book and checked like any free-text prompt."""
    from .build import _free_payload, _insert_item

    db = b.db
    node = db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
    n_prev = db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'explain'", [node_id], 0)
    task = prompts.EXPLAIN_TASK.format(name=node["name"], kind=node["kind"], description=node["description"], free_rules=prompts.FREE_RULES)
    out = await b.llm.structured("smith", system, task, prompts.FREE_SCHEMA, job_id=b.job_id, salt=f"try{n_prev}")
    (rep, facts), = await verify.verify_free(b.llm, [out], chunk_text, job_id=b.job_id)
    with db.tx() as con:
        _insert_item(con, node, "explain", "free", "generated", 0, rep.ok, _free_payload(out, facts.get("citations") or [], seconds=300), None, None, rep.as_json(), difficulty=0.0)
    b.ctx.log(f"{node['name']}: explain-it-yourself prompt " + ("verified" if rep.ok else f"REJECTED: {rep.failures()}"))
    return rep.ok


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

    numeric = [{"kind": "numeric", "title": out.get("theme"), "setup_md": c.get("text_md"), "question_md": c.get("question_md"), "answer": c.get("answer"), "exact_py": c.get("exact_py"), "sim_js": None, "estimand": "mean", "options_md": None, "correct_index": None, "solution_md": c.get("solution_md")} for c in cases]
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


# ------------------------------------------------------------------ capstones (Stage 4)


async def build_capstone(b, chapter_id: int) -> bool:
    """One capstone for a chapter. A simulation capstone is checked the way scenarios are (its
    reference model against exact code, and its starter must NOT already solve the task); a
    written one the way free-text prompts are (its rubric must tell right from wrong)."""
    from ..sandbox.jsrunner import run_model

    db = b.db
    ch, _book, system, chunk_text = b.chapter_context(chapter_id)
    nodes = b.active_nodes(chapter_id)
    if not nodes or not chunk_text:
        return False
    n_prev = db.val("SELECT COUNT(*) FROM capstones WHERE chapter_id = ?", [chapter_id], 0)
    task = prompts.CAPSTONE_TASK.format(
        nodes="\n".join(f"- {n['name']} ({n['kind']}): {n['description']}" for n in nodes), free_rules=prompts.FREE_RULES, code_rules=prompts.CODE_RULES
    )
    out = await b.llm.structured("smith", system, task, prompts.CAPSTONE_SCHEMA, job_id=b.job_id, salt=f"try{n_prev}")
    rep = verify.Report()
    kind = out.get("kind")
    payload: dict = {"title": out.get("title"), "brief_md": out.get("brief_md")}
    problem = markdown_problem(out.get("brief_md"))
    if problem or not (out.get("brief_md") or "").strip():
        rep.add("text", False, f"the brief {problem or 'is empty'}")
    elif kind == "sim":
        params = out.get("params") or []
        if verify.check_params(params, rep) and rep.add("params", 1 <= len(params) <= 3, f"{len(params)} parameter(s)"):
            sets = verify.param_sets(params, f"capstone-{chapter_id}-{n_prev}")
            ex = await run_exact(out.get("exact_py") or "", sets)
            ref = await run_model(out.get("reference_js") or "", sets)
            start = await run_model(out.get("starter_js") or "", sets)
            bad = next((r.error for r in ex if not r.ok), None) or next((r.error for r in ref if not r.ok), None)
            if bad:
                rep.add("reference", False, f"the reference does not run: {bad}")
            else:
                gaps = [abs(r.value - e.value) > max(verify.MODEL_ABS_TOL, verify.MODEL_REL_TOL * abs(e.value)) for r, e in zip(ref, ex)]
                rep.add("reference", not any(gaps), f"the reference model agrees with the exact code at {len(sets)} setting(s)" if not any(gaps) else "the reference model and the exact code disagree")
                if any(not r.ok for r in start):
                    rep.add("starter", False, f"the starter does not run: {next(r.error for r in start if not r.ok)}")
                else:
                    differs = sum(abs(r.value - e.value) > max(1e-9, 1e-3 * abs(e.value)) for r, e in zip(start, ex))
                    rep.add("starter", differs >= max(1, len(sets) // 2), f"the starter gives a different answer from the task's at {differs} of {len(sets)} setting(s)" + ("" if differs else ": there is nothing left to do"))
        payload.update({"params": params, "starter_js": out.get("starter_js"), "reference_js": out.get("reference_js"), "exact_py": out.get("exact_py"), "hint_md": out.get("hint_md") or ""})
    elif kind in ("memo", "derivation"):
        f = {"prompt_md": out.get("brief_md"), "points": out.get("points"), "model_answer_md": out.get("model_answer_md"), "wrong_answer_md": out.get("wrong_answer_md"), "citations": out.get("citations")}
        ((frep, facts),) = await verify.verify_free(b.llm, [f], chunk_text, max_points=6, job_id=b.job_id)
        rep.checks += frep.checks
        payload.update({"points": [p.strip() for p in out.get("points") or [] if p and p.strip()], "model_answer_md": out.get("model_answer_md"), "citations": facts.get("citations") or []})
    else:
        rep.add("kind", False, f"unknown capstone kind {kind!r}")
    db.insert(
        "capstones", book_id=ch["book_id"], chapter_id=chapter_id, kind=kind or "memo", status="verified" if rep.ok else "rejected",
        payload=jdump(payload), verification=jdump(rep.as_json()), created_at=now_iso(),
    )
    b.ctx.log(f"{ch['title']}: capstone ({kind}) " + ("verified" if rep.ok else f"REJECTED: {rep.failures()}"))
    return rep.ok


# ------------------------------------------------------------------ the cumulative far-transfer exam (Stage 4)


async def build_cumulative_exam(b, book_id: int, n_items: int = 12) -> int | None:
    """New sealed far-transfer items across everything studied so far, as one exam."""
    from ..learner import model as lm
    from ..learner import scheduler as sch
    from .build import _insert_item, _problem_payload

    db, s = b.db, b.s
    g = sch.load_graph(db, book_id)
    states = lm.states_for_book(db, book_id)
    studied = [nid for nid in g.order if nid not in g.excluded and g.nodes[nid]["studied_at"] is not None and states[nid].learned]
    if len(studied) < 4:
        raise ValueError("A cumulative exam needs at least four studied concepts.")
    n_exams = db.val("SELECT COUNT(*) FROM sealed_tests WHERE book_id = ? AND kind = 'cumulative'", [book_id], 0)
    rnd = random.Random(f"cumulative-{book_id}-{n_exams}")
    by_ch: dict[int, list[int]] = {}
    for nid in studied:
        by_ch.setdefault(g.nodes[nid]["chapter_id"], []).append(nid)
    for ids in by_ch.values():
        rnd.shuffle(ids)
    picked: list[int] = []
    while len(picked) < min(n_items, len(studied)):  # round-robin over chapters
        for ids in by_ch.values():
            if ids and len(picked) < n_items:
                picked.append(ids.pop())
    b.ctx.stage("cumulative exam", len(picked))
    await b.prepare_text(sorted({g.nodes[n]["chapter_id"] for n in picked}))
    item_ids: list[int] = []

    async def chapter_items(cid: int, ids: list[int]) -> None:
        _ch, _bk, system, chunk_text = b.chapter_context(cid)
        nodes = [db.one("SELECT * FROM nodes WHERE id = ?", [i]) for i in ids]
        by_key = {n["key"]: n for n in nodes}
        listing = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}\n  existing problems:\n{b._surfaces(n['id'])}" for n in nodes)
        task = prompts.CUMULATIVE_ITEMS_TASK.format(nodes=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
        out = await b.llm.structured("smith", system, task, prompts.NODE_ITEMS_SCHEMA, job_id=b.job_id, salt=f"exam{n_exams}")
        got = [(by_key[it["node"]], it["problem"]) for it in out.get("items", []) if it.get("node") in by_key]
        checked = await verify.verify_problems(b.llm, [p for _, p in got], solver_model=s.models["solver"], job_id=b.job_id, system=system, chunks_by_id=chunk_text)
        with db.tx() as con:
            for (node, p), (rep, facts) in zip(got, checked):
                iid = _insert_item(con, node, "sealed_test", p.get("kind", "numeric"), "far_transfer", 1, rep.ok, _problem_payload(p, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json(), difficulty=1.0)
                con.execute("UPDATE items SET form = 'cumulative' WHERE id = ?", [iid])
                if rep.ok:
                    item_ids.append(iid)
        b.ctx.tick(len(ids))

    groups: dict[int, list[int]] = {}
    for nid in picked:
        groups.setdefault(g.nodes[nid]["chapter_id"], []).append(nid)
    import asyncio

    await asyncio.gather(*(chapter_items(cid, ids[i : i + 5]) for cid, ids in groups.items() for i in range(0, len(ids), 5)))
    if not item_ids:
        b.ctx.log("cumulative exam: no item survived verification")
        return None
    rnd.shuffle(item_ids)
    test_id = db.insert(
        "sealed_tests", kind="cumulative", book_id=book_id, label=f"cumulative exam {n_exams + 1}", delay_days=0, item_ids=jdump(item_ids), available_at=now_iso(),
    )
    b.ctx.log(f"cumulative exam: {len(item_ids)} of {len(picked)} item(s) verified, across {len(groups)} chapter(s)")
    return test_id
