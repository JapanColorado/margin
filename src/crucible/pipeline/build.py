"""Build orchestration: the steps that turn a book into verified study material.

Every step is idempotent (it checks what is already in the database) and every model call is
cached, so a job that is cancelled, rate-limited or crashes can simply be run again.

  chapter job (Stage 0):  pages -> chunks -> concepts -> per concept: Predict-then-Run
                          scenario + instruction + practice variants -> sealed test forms
  graph job (Stage 1):    pages -> chunks -> concepts for every chapter -> cross-chapter
                          reconciliation -> acyclic prerequisite graph
  diagnostic bank job:    placement items (+ sealed check items) for every node
"""

from __future__ import annotations

import asyncio
import json
import math
import random
import re
from typing import Any

from ..config import Settings, get_settings
from ..db import DB, get_db
from ..grading import prediction_tolerance
from ..ingest import pdf as pdf_mod
from ..ingest import transcribe as tr
from ..ingest.chunk import chunk_chapter, render_for_prompt
from ..ingest.structure import detect_chapters_with_model
from ..llm import LLM, get_llm
from ..util import jdump, jload, markdown_problem, now_iso
from . import graphops, prompts, verify


class JobCtx:
    """Progress reporting for one job row."""

    def __init__(self, db: DB, job_id: int | None):
        self.db = db
        self.job_id = job_id

    def stage(self, name: str, total: int = 0) -> None:
        if self.job_id:
            self.db.run("UPDATE jobs SET stage = ?, done = 0, total = ?, detail = NULL, updated_at = ? WHERE id = ?", [name, total, now_iso(), self.job_id])
        self.log(f"stage: {name}" + (f" ({total})" if total else ""))

    def tick(self, n: int = 1, detail: str | None = None) -> None:
        if self.job_id:
            self.db.run("UPDATE jobs SET done = done + ?, detail = COALESCE(?, detail), updated_at = ? WHERE id = ?", [n, detail, now_iso(), self.job_id])

    def log(self, msg: str) -> None:
        if self.job_id:
            line = f"{now_iso()[11:19]} {msg}\n"
            self.db.run("UPDATE jobs SET log = substr(log || ?, -12000), updated_at = ? WHERE id = ?", [line, now_iso(), self.job_id])


class Builder:
    def __init__(self, ctx: JobCtx, db: DB | None = None, llm: LLM | None = None, settings: Settings | None = None):
        self.ctx = ctx
        self.db = db or get_db()
        self.llm = llm or get_llm()
        self.s = settings or get_settings()
        self.job_id = ctx.job_id

    # ================================================================== text

    async def prepare_text(self, chapter_ids: list[int]) -> None:
        """Make sure every page of these chapters has Markdown, and every chapter has chunks."""
        chapters = [self.db.one("SELECT * FROM chapters WHERE id = ?", [c]) for c in chapter_ids]
        if not chapters:
            return
        book = self.db.one("SELECT * FROM books WHERE id = ?", [chapters[0]["book_id"]])
        todo: list[int] = []
        for ch in chapters:
            rows = self.db.all(
                "SELECT page_no FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? AND markdown IS NULL ORDER BY page_no",
                [book["id"], ch["page_start"], ch["page_end"]],
            )
            todo += [r["page_no"] for r in rows]
        todo = sorted(set(todo))
        if todo and book["format"] == "pdf":
            await self._transcribe(book, todo)
        for ch in chapters:
            if self.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ?", [ch["id"]], 0) == 0:
                self._chunk(book, ch)

    async def _transcribe(self, book, pages: list[int]) -> None:
        needs = {r["page_no"]: r["needs_model"] for r in self.db.all("SELECT page_no, needs_model FROM pages WHERE book_id = ?", [book["id"]])}
        mode = self.s.transcribe
        model_pages = [p for p in pages if mode == "all" or (mode == "auto" and needs.get(p))]
        local_pages = [p for p in pages if p not in set(model_pages)]
        with pdf_mod.open_pdf(book["source_path"]) as doc:
            running = tr.running_lines(doc)
            body = tr.body_font_size(doc, pages)
            for p in local_pages:
                self._save_page(book["id"], p, tr.clean_local_page(doc, p, running, body), "local")
            fallback = {p: tr.clean_local_page(doc, p, running, body) for p in model_pages}

        # Batches of consecutive pages.
        batches: list[list[int]] = []
        for p in model_pages:
            if batches and len(batches[-1]) < tr.BATCH and batches[-1][-1] == p - 1:
                batches[-1].append(p)
            else:
                batches.append([p])
        self.ctx.stage("transcribing pages", len(model_pages))
        self.ctx.log(f"{len(model_pages)} page(s) go to the model, {len(local_pages)} are cleaned locally")

        async def do(batch: list[int]) -> None:
            try:
                got = await tr.transcribe_pages(self.llm, book["source_path"], batch, job_id=self.job_id)
            except ValueError as e:
                self.ctx.log(f"transcription of pages {batch} came back malformed ({e}); retrying one page at a time")
                got = {}
                for p in batch:
                    try:
                        got.update(await tr.transcribe_pages(self.llm, book["source_path"], [p], job_id=self.job_id))
                    except ValueError:
                        self.ctx.log(f"page {p}: falling back to local text extraction")
                        got[p] = None
            for p in batch:
                md = got.get(p)
                if md is None:
                    self._save_page(book["id"], p, fallback[p], "local")
                else:
                    self._save_page(book["id"], p, md, "model")
            self.ctx.tick(len(batch), f"page {batch[-1]}")

        await asyncio.gather(*(do(b) for b in batches))

    def _save_page(self, book_id: int, page_no: int, md: str, source: str) -> None:
        self.db.run("UPDATE pages SET markdown = ?, source = ? WHERE book_id = ? AND page_no = ?", [md, source, book_id, page_no])

    def _chunk(self, book, ch) -> None:
        rows = self.db.all(
            "SELECT page_no, markdown FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no",
            [book["id"], ch["page_start"], ch["page_end"]],
        )
        chunks = chunk_chapter([(r["page_no"], r["markdown"] or "") for r in rows])
        with self.db.tx() as con:
            con.executemany(
                "INSERT INTO chunks (book_id, chapter_id, ord, section, kind, page_start, page_end, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [(book["id"], ch["id"], i, c.section, c.kind, c.page_start, c.page_end, c.text) for i, c in enumerate(chunks)],
            )

    def chapter_context(self, chapter_id: int) -> tuple[Any, Any, str, dict[int, str]]:
        """(chapter row, book row, shared system prompt, {chunk_id: text})."""
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        book = self.db.one("SELECT * FROM books WHERE id = ?", [ch["book_id"]])
        chunks = [dict(r) for r in self.db.all("SELECT * FROM chunks WHERE chapter_id = ? ORDER BY ord", [chapter_id])]
        if book["format"] == "epub":
            for c in chunks:
                c["page_start"] = c["page_end"] = None  # spine positions are not page numbers
        system = prompts.chapter_system(book["title"], ch["title"], ch["page_start"], ch["page_end"], render_for_prompt(chunks))
        return ch, book, system, {c["id"]: c["text"] for c in chunks}

    # ================================================================== concepts (Cartographer)

    def active_nodes(self, chapter_id: int) -> list[Any]:
        return self.db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [chapter_id])

    async def extract_nodes(self, chapter_id: int) -> int:
        """Knowledge components and intra-chapter edges for one chapter. Idempotent."""
        if self.db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [chapter_id], 0) > 0:
            return len(self.active_nodes(chapter_id))
        ch, book, system, chunk_text = self.chapter_context(chapter_id)
        if not chunk_text:
            self.ctx.log(f"chapter {ch['title']!r} has no text; skipping")
            self.db.update("chapters", chapter_id, graph_status="error")
            return 0
        task = prompts.CARTOGRAPHER_TASK.format(target=self.s.target_concepts, edits=graphops.edits_for_prompt(self.db, book["id"]))
        out = await self.llm.structured("cartographer", system, task, prompts.CARTOGRAPHER_SCHEMA, job_id=self.job_id)

        kept: dict[str, dict] = {}
        dropped = 0
        for n in out.get("nodes", []):
            key = (n.get("key") or "").strip()
            cites = verify.check_citations(n.get("citations") or [], chunk_text)
            if not key or key in kept or not cites:
                dropped += 1
                continue
            kept[key] = {**n, "citations": cites}
        if dropped:
            self.ctx.log(f"{ch['title']}: dropped {dropped} component(s) with no verifiable citation or a duplicate key")

        edges, seen = [], set()
        for e in out.get("edges", []):
            k = (e["src"], e["dst"], e["type"])
            if e["src"] in kept and e["dst"] in kept and e["src"] != e["dst"] and k not in seen:
                seen.add(k)
                edges.append(e)

        with self.db.tx() as con:
            ids: dict[str, int] = {}
            for i, (key, n) in enumerate(kept.items()):
                cur = con.execute(
                    "INSERT INTO nodes (book_id, chapter_id, key, name, kind, description, ord) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [book["id"], chapter_id, key, n["name"].strip(), n["kind"], n["description"].strip(), i],
                )
                ids[key] = cur.lastrowid
                con.executemany(
                    "INSERT INTO node_citations (node_id, chunk_id, quote) VALUES (?, ?, ?)",
                    [(ids[key], c["chunk_id"], c["quote"]) for c in n["citations"]],
                )
            prereq = [
                {"src": ids[e["src"]], "dst": ids[e["dst"]], "confidence": float(e.get("confidence", 0.7)), "raw": e}
                for e in edges
                if e["type"] == "prerequisite"
            ]
            removed = {id(x["raw"]) for x in graphops.break_cycles(prereq)}
            for e in edges:
                if id(e) in removed:
                    continue
                con.execute(
                    "INSERT OR IGNORE INTO edges (book_id, src, dst, type, confidence, rationale) VALUES (?, ?, ?, ?, ?, ?)",
                    [book["id"], ids[e["src"]], ids[e["dst"]], e["type"], max(0.0, min(1.0, float(e.get("confidence", 0.7)))), e.get("rationale")],
                )
            con.execute("UPDATE chapters SET graph_status = 'ready' WHERE id = ?", [chapter_id])
        if removed:
            self.ctx.log(f"{ch['title']}: removed {len(removed)} prerequisite edge(s) that formed a cycle")
        return len(kept)

    # ================================================================== study material (Smith)

    async def build_concept(self, node_id: int, system: str, chunk_text: dict[int, str]) -> dict:
        """Predict-then-Run scenario + instruction + practice variants for one concept."""
        node = self.db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
        if self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role IN ('prediction', 'variant')", [node_id], 0) > 0:
            return {"skipped": True}
        others = [n["name"] for n in self.active_nodes(node["chapter_id"]) if n["id"] != node_id]
        task = prompts.CONCEPT_TASK.format(
            name=node["name"],
            kind=node["kind"],
            description=node["description"],
            others="; ".join(others) or "none",
            n_variants=self.s.variants_per_concept,
            code_rules=prompts.CODE_RULES,
            problem_fields=prompts.PROBLEM_FIELDS,
        )
        mat = await self.llm.structured("smith", system, task, prompts.CONCEPT_SCHEMA, job_id=self.job_id)
        res = await self._verify_material(mat)
        repaired = False
        if not res["all_ok"]:
            report = "\n".join(res["report_lines"])
            fix_task = task + "\n\n---\n\n" + prompts.REPAIR_TASK.format(name=node["name"], original=json.dumps(mat, ensure_ascii=False), report=report)
            try:
                mat2 = await self.llm.structured("smith", system, fix_task, prompts.CONCEPT_SCHEMA, job_id=self.job_id)
                res2 = await self._verify_material(mat2)
                if res2["n_ok"] >= res["n_ok"]:
                    mat, res, repaired = mat2, res2, True
            except Exception as e:  # a failed repair must not lose the parts that passed
                self.ctx.log(f"{node['name']}: repair attempt failed ({type(e).__name__}: {e})")
        instruction = None
        pred_rep, pred_facts = res["prediction"]
        if pred_rep.ok:
            # Only a verified scenario gets an explanation, written against its verified answer.
            instruction = await self._write_instruction(node, system, mat["prediction"], pred_facts, res["naive"], chunk_text, pred_rep)
        self._store_material(node, mat, res, repaired, instruction)
        return {"prediction_ok": pred_rep.ok, "variants_ok": sum(1 for r, _ in res["variants"] if r.ok), "repaired": repaired}

    async def _write_instruction(self, node, system: str, pred: dict, facts: dict, naive: dict | None, chunk_text: dict[int, str], rep: verify.Report) -> dict | None:
        """Compact instruction for a verified scenario. Adds its checks to `rep`."""
        exact = facts["exact"]
        shown = f"{facts['exact_text']} (= {exact:.6g})" if facts.get("exact_text") and facts["exact_text"] != f"{exact:.6g}" else f"{exact:.6g}"
        naive_txt = f"The tempting wrong answer is {naive['value']:.6g}: {naive['why_md']}\n" if naive else ""
        if facts.get("sim_kind") == "model":
            sp = next((x for x in pred.get("params") or [] if x["name"] == facts.get("sweep_param")), None)
            saw = (
                f"What the learner saw: a response curve of the answer as \"{sp['label']}\" runs from {verify.fmt_value(sp['min'])} "
                f"to {verify.fmt_value(sp['max'])}; over that range the answer goes from {facts['sim_range'][0]:.6g} to {facts['sim_range'][1]:.6g} "
                "(lowest to highest value). They can move the sliders afterwards.\n"
                if sp
                else ""
            )
        else:
            saw = "What the learner saw: a simulation of many random trials whose running average settled on the verified answer.\n"
        base = dict(
            name=node["name"], kind=node["kind"], description=node["description"],
            scenario=verify.solver_view({**pred, "kind": "numeric"}), exact=shown, naive=naive_txt, shown=saw,
        )
        feedback = ""
        out, cites, problem = None, [], "no attempt"
        for _attempt in range(2):
            out = await self.llm.structured("smith", system, prompts.INSTRUCTION_TASK.format(feedback=feedback, **base), prompts.INSTRUCTION_SCHEMA, job_id=self.job_id)
            cites = verify.check_citations(out.get("citations") or [], chunk_text)
            n_words = len((out.get("explanation_md") or "").split())
            text_problem = markdown_problem(out.get("explanation_md")) or markdown_problem(out.get("worked_example_md"))
            if text_problem:
                problem = f"the text {text_problem}"
            elif not cites:
                problem = "none of the quoted passages appears in the chunk it cites"
            elif not 20 <= n_words <= 420:
                problem = f"the explanation is {n_words} words (limit 300)"
            else:
                rep.add("citations", True, f"{len(cites)} of {len(out.get('citations') or [])} quoted passage(s) found in the cited chunk(s)")
                rep.add("explanation_length", True, f"{n_words} words (limit 300)")
                return {"explanation_md": out["explanation_md"], "worked_example_md": out.get("worked_example_md"), "citations": cites}
            feedback = (
                f"\nYour previous attempt was rejected: {problem}. Quote passages exactly as they appear in the chunk "
                "whose id you give, and keep the explanation within the limit.\n"
            )
        rep.add("instruction", False, f"no usable instruction after two attempts: {problem}")
        return None

    async def _verify_material(self, mat: dict) -> dict:
        pred = {**mat["prediction"], "kind": "numeric"}
        variants = [dict(v) for v in mat.get("variants", [])]
        solver_model = self.s.models["solver"]

        async def local(p: dict, need_sim: bool):
            if p.get("kind") == "choice":
                return verify.check_choice_static(p), {"correct_index": p.get("correct_index")}
            return await verify.verify_numeric_local(p, need_sim=need_sim)

        results = await asyncio.gather(local(pred, True), *(local(v, False) for v in variants))
        pred_rep, pred_facts = results[0]
        var_res = list(results[1:])

        # One blind-solver call for everything that passed locally.
        batch, where = [], []
        if pred_rep.ok and "exact" in pred_facts:
            batch.append(pred)
            where.append(("pred", 0))
        for i, (rep, _) in enumerate(var_res):
            if rep.ok:
                batch.append(variants[i])
                where.append(("var", i))
        solved = await verify.blind_solve(self.llm, batch, job_id=self.job_id)
        for (kind, i), s in zip(where, solved):
            if kind == "pred":
                verify.judge_solver(pred, pred_facts.get("exact"), s, pred_rep, solver_model)
            else:
                rep, facts = var_res[i]
                verify.judge_solver(variants[i], facts.get("exact"), s, rep, solver_model)

        naive = None
        if pred_rep.ok:
            naive = await verify.check_naive(pred, pred_facts["exact"], prediction_tolerance(pred.get("answer") or {}))

        lines = []
        if not pred_rep.ok:
            lines.append(f"- prediction scenario REJECTED: {pred_rep.failures()}")
        else:
            lines.append("- prediction scenario: passed")
        for i, (rep, _) in enumerate(var_res):
            lines.append(f"- variant {i + 1} ({variants[i].get('title', '')}): " + ("passed" if rep.ok else f"REJECTED: {rep.failures()}"))
        n_ok = int(pred_rep.ok) * 2 + sum(1 for r, _ in var_res if r.ok)
        return {
            "prediction": (pred_rep, pred_facts),
            "variants": var_res,
            "naive": naive,
            "all_ok": pred_rep.ok and all(r.ok for r, _ in var_res),
            "n_ok": n_ok,
            "report_lines": lines,
        }

    def _store_material(self, node, mat: dict, res: dict, repaired: bool, instruction: dict | None) -> None:
        pred_rep, facts = res["prediction"]
        p = mat["prediction"]
        payload = {
            "title": p.get("title"),
            "setup_md": p.get("setup_md"),
            "question_md": p.get("question_md"),
            "answer": p.get("answer"),
            "params": p.get("params") or [],
            "estimand": p.get("estimand") or "mean",
            "exact_py": p.get("exact_py"),
            "sim_js": p.get("sim_js"),
            "naive": res["naive"],
            "explanation_md": (instruction or {}).get("explanation_md"),
            "worked_example_md": (instruction or {}).get("worked_example_md"),
            "citations": (instruction or {}).get("citations") or [],
            "exact_text": facts.get("exact_text"),
            "outcome": facts.get("outcome", "numeric"),
            "sim_kind": facts.get("sim_kind", "trial"),
            "sweep_param": facts.get("sweep_param"),
            "sim_range": facts.get("sim_range"),
            "has_labels": facts.get("has_labels", False),
        }
        ver = pred_rep.as_json()
        ver["repaired"] = repaired
        with self.db.tx() as con:
            _insert_item(con, node, "prediction", "numeric", "generated", 0, pred_rep.ok, payload, facts.get("exact"), None, ver)
            for v, (rep, vf) in zip(mat.get("variants", []), res["variants"]):
                vv = rep.as_json()
                vv["repaired"] = repaired
                _insert_item(con, node, "variant", v.get("kind", "numeric"), "generated", 0, rep.ok, _problem_payload(v, vf), vf.get("exact"), vf.get("correct_index"), vv)

    # ================================================================== sealed test (Stage 0)

    async def build_sealed(self, chapter_id: int, system: str) -> None:
        if self.db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0) > 0:
            return
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        nodes = self.active_nodes(chapter_id)
        by_key = {n["key"]: n for n in nodes}
        node_list = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in nodes)
        rnd = random.Random(f"sealed-{chapter_id}")
        solver_model = self.s.models["solver"]

        # 1. Hold out a share of the textbook's own end-of-chapter problems.
        has_ex = self.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ? AND kind = 'exercises'", [chapter_id], 0) > 0
        exercises: list[dict] = []
        if has_ex:
            out = await self.llm.structured("smith", system, prompts.EXERCISES_TASK.format(nodes=node_list), prompts.EXERCISES_SCHEMA, job_id=self.job_id)
            exercises = out.get("exercises", [])
        self.db.kv_set(f"exercises:{chapter_id}", exercises)
        n_hold = math.ceil(self.s.sealed_fraction * len(exercises)) if exercises else 0
        numeric = [e for e in exercises if e.get("numeric")]
        rest = [e for e in exercises if not e.get("numeric")]
        rnd.shuffle(numeric)
        rnd.shuffle(rest)
        held = (numeric + rest)[:n_hold]
        self.db.kv_set(f"sealed_exercise_labels:{chapter_id}", [e["label"] for e in held])
        self.ctx.log(f"{ch['title']}: {len(exercises)} exercise part(s) found; holding out {len(held)}")

        async def convert(group: list[dict]) -> None:
            listing = "\n\n".join(f"Exercise {e['label']} (chunk {e['chunk']}):\n{e['statement']}" for e in group)
            task = prompts.EXERCISE_ITEMS_TASK.format(exercises=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            out = await self.llm.structured("smith", system, task, prompts.EXERCISE_ITEMS_SCHEMA, job_id=self.job_id)
            got = [(it, it["problem"]) for it in out.get("items", []) if it.get("convertible") and it.get("problem")]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id)
            concept_of = {_label(e["label"]): next((by_key[k] for k in e.get("concepts", []) if k in by_key), None) for e in group}
            with self.db.tx() as con:
                for (it, p), (rep, facts) in zip(got, checked):
                    node = concept_of.get(_label(it["label"]))
                    payload = _problem_payload(p, facts)
                    payload["exercise_label"] = _label(it["label"])
                    _insert_item(con, node, "sealed_test", p.get("kind", "numeric"), "textbook_exercise", 1, rep.ok, payload, facts.get("exact"), facts.get("correct_index"), rep.as_json(), chapter=ch)
            self.ctx.tick(len(group))

        # 2. One far-transfer item per concept.
        async def transfer(group: list[Any]) -> None:
            listing = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in group)
            task = prompts.TRANSFER_ITEMS_TASK.format(nodes=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            out = await self.llm.structured("smith", system, task, prompts.NODE_ITEMS_SCHEMA, job_id=self.job_id)
            got = [(by_key[it["node"]], it["problem"]) for it in out.get("items", []) if it.get("node") in by_key]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id)
            with self.db.tx() as con:
                for (node, p), (rep, facts) in zip(got, checked):
                    _insert_item(con, node, "sealed_test", p.get("kind", "numeric"), "far_transfer", 1, rep.ok, _problem_payload(p, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json())
            self.ctx.tick(len(group))

        ex_groups = [held[i : i + 4] for i in range(0, len(held), 4)]
        node_groups = [nodes[i : i + 5] for i in range(0, len(nodes), 5)]
        self.ctx.stage(f"sealed test: {ch['title']}", len(held) + len(nodes))
        await asyncio.gather(*(convert(g) for g in ex_groups), *(transfer(g) for g in node_groups))

        # 3. Split the verified sealed items into one disjoint form per delay.
        items = self.db.all(
            "SELECT id, source FROM items WHERE chapter_id = ? AND role = 'sealed_test' AND status = 'verified' ORDER BY id", [chapter_id]
        )
        delays = self.s.sealed_delays_days or [7]
        forms: list[list[int]] = [[] for _ in delays]
        k = 0
        for source in ("textbook_exercise", "far_transfer"):
            ids = [r["id"] for r in items if r["source"] == source]
            rnd.shuffle(ids)
            for i in ids:
                forms[k % len(delays)].append(i)
                k += 1
        with self.db.tx() as con:
            for d, ids in zip(delays, forms):
                label = f"+{d}d"
                con.execute(
                    "INSERT INTO sealed_tests (kind, book_id, chapter_id, label, delay_days, item_ids) VALUES ('chapter', ?, ?, ?, ?, ?)",
                    [ch["book_id"], chapter_id, label, d, jdump(ids)],
                )
                con.executemany("UPDATE items SET form = ? WHERE id = ?", [(label, i) for i in ids])
        self.ctx.log(f"{ch['title']}: sealed forms " + ", ".join(f"+{d}d: {len(f)} items" for d, f in zip(delays, forms)))

    # ================================================================== jobs

    async def run_chapter_job(self, chapter_ids: list[int], baseline: bool) -> None:
        for cid in chapter_ids:
            self.db.update("chapters", cid, stage0_status="building")
        try:
            await self.prepare_text(chapter_ids)
            for cid in chapter_ids:
                ch, _book, system, chunk_text = self.chapter_context(cid)
                self.ctx.stage(f"extracting concepts: {ch['title']}", 1)
                n = await self.extract_nodes(cid)
                self.ctx.tick(1, f"{n} concepts")
                if n == 0:
                    self.db.update("chapters", cid, stage0_status="error")
                    continue
                if not baseline:
                    nodes = self.active_nodes(cid)
                    self.ctx.stage(f"building study material: {ch['title']}", len(nodes))

                    async def one(node) -> None:
                        try:
                            r = await self.build_concept(node["id"], system, chunk_text)
                            if not r.get("skipped"):
                                self.ctx.log(
                                    f"{node['name']}: scenario {'ok' if r['prediction_ok'] else 'REJECTED'}, "
                                    f"{r['variants_ok']} variant(s) ok" + (" (after repair)" if r["repaired"] else "")
                                )
                        finally:
                            self.ctx.tick(1, node["name"])

                    # The first call warms the prompt cache for the rest.
                    if nodes:
                        await one(nodes[0])
                        await asyncio.gather(*(one(n) for n in nodes[1:]))
                await self.build_sealed(cid, system)
                self.db.update("chapters", cid, stage0_status="ready", condition="baseline" if baseline else "crucible")
        except BaseException:
            for cid in chapter_ids:
                if self.db.val("SELECT stage0_status FROM chapters WHERE id = ?", [cid]) == "building":
                    self.db.update("chapters", cid, stage0_status="error")
            raise

    def graph_chapters(self, book_id: int) -> list[Any]:
        """Chapters worth mapping: everything except front and back matter."""
        rows = self.db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
        return [r for r in rows if not pdf_mod.is_front_or_back_matter(r["title"])]

    async def run_graph_job(self, book_id: int, chapter_ids: list[int] | None) -> None:
        chapters = self.graph_chapters(book_id)
        if chapter_ids:
            wanted = set(chapter_ids)
            chapters = [c for c in self.db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]) if c["id"] in wanted]
        ids = [c["id"] for c in chapters]
        for cid in ids:
            if self.db.val("SELECT graph_status FROM chapters WHERE id = ?", [cid]) != "ready":
                self.db.update("chapters", cid, graph_status="building")
        try:
            await self.prepare_text(ids)
            self.ctx.stage("extracting knowledge components", len(ids))

            async def ext(cid: int) -> None:
                n = await self.extract_nodes(cid)
                self.ctx.tick(1, f"{n} components")

            await asyncio.gather(*(ext(c) for c in ids))
            await self.reconcile(book_id, ids)
        except BaseException:
            for cid in ids:
                if self.db.val("SELECT graph_status FROM chapters WHERE id = ?", [cid]) == "building":
                    self.db.update("chapters", cid, graph_status="error")
            raise

    async def reconcile(self, book_id: int, chapter_ids: list[int]) -> None:
        """Cross-chapter duplicates and edges, then make the prerequisite graph acyclic."""
        done: list[int] = self.db.kv_get(f"reconciled:{book_id}", [])
        all_chapters = self.db.all(
            "SELECT * FROM chapters WHERE book_id = ? AND graph_status = 'ready' ORDER BY ord", [book_id]
        )
        todo = [c for c in all_chapters if c["id"] in set(chapter_ids) and c["id"] not in done]
        self.ctx.stage("linking chapters", len(todo))

        def fmt(n) -> str:
            return f"{n['name']} ({n['kind']}): {n['description']}"

        async def ask(ch) -> tuple[Any, dict | None]:
            current = self.active_nodes(ch["id"])
            earlier = self.db.all(
                """SELECT n.*, c.number AS ch_no, c.ord AS ch_ord FROM nodes n JOIN chapters c ON c.id = n.chapter_id
                   WHERE n.book_id = ? AND n.status = 'active' AND c.ord < ? ORDER BY c.ord, n.ord""",
                [book_id, ch["ord"]],
            )
            if not current or not earlier:
                self.ctx.tick(1)
                return ch, None
            task = prompts.RECONCILE_TASK.format(
                number=ch["number"] if ch["number"] is not None else ch["ord"] + 1,
                title=ch["title"],
                current="\n".join(f"- {n['key']}: {fmt(n)}" for n in current),
                earlier="\n".join(f"- {n['id']} [ch {n['ch_no'] if n['ch_no'] is not None else n['ch_ord'] + 1}] {fmt(n)}" for n in earlier),
            )
            out = await self.llm.structured("cartographer", prompts.RECONCILE_SYSTEM, task, prompts.RECONCILE_SCHEMA, job_id=self.job_id)
            self.ctx.tick(1, ch["title"])
            return ch, out

        results = await asyncio.gather(*(ask(c) for c in todo))

        # Apply in book order so merges resolve consistently.
        n_dup = n_edge = 0
        for ch, out in sorted(results, key=lambda r: r[0]["ord"]):
            if out:
                keys = {n["key"]: n["id"] for n in self.db.all("SELECT key, id FROM nodes WHERE chapter_id = ?", [ch["id"]])}
                for d in out.get("duplicates", []):
                    nid = keys.get(d.get("node"))
                    target = graphops.resolve_merged(self.db, int(d.get("same_as", -1)))
                    if nid and target and graphops.resolve_merged(self.db, nid) == nid and target != nid:
                        graphops.merge_nodes(self.db, nid, target)
                        n_dup += 1
                for e in out.get("edges", []):
                    src = graphops.resolve_merged(self.db, int(e.get("src", -1)))
                    dst_raw = keys.get(e.get("dst"))
                    dst = graphops.resolve_merged(self.db, dst_raw) if dst_raw else None
                    if not src or not dst or src == dst or e.get("type") not in prompts.EDGE_TYPES:
                        continue
                    if self.db.val("SELECT book_id FROM nodes WHERE id = ?", [src]) != book_id:
                        continue
                    self.db.run(
                        "INSERT OR IGNORE INTO edges (book_id, src, dst, type, confidence, rationale) VALUES (?, ?, ?, ?, ?, ?)",
                        [book_id, src, dst, e["type"], max(0.0, min(1.0, float(e.get("confidence", 0.7)))), e.get("rationale")],
                    )
                    n_edge += 1
            done.append(ch["id"])
            self.db.kv_set(f"reconciled:{book_id}", done)

        rows = [dict(r) for r in self.db.all("SELECT id, src, dst, confidence FROM edges WHERE book_id = ? AND type = 'prerequisite' AND status = 'active'", [book_id])]
        removed = graphops.break_cycles(rows)
        for e in removed:
            self.db.run("UPDATE edges SET status = 'deleted' WHERE id = ?", [e["id"]])
        self.ctx.log(f"linked chapters: {n_dup} duplicate(s) merged, {n_edge} cross-chapter edge(s) added, {len(removed)} cycle edge(s) removed")

    async def run_diagnostic_bank_job(self, book_id: int) -> None:
        """Placement items for every node that lacks them."""
        solver_model = self.s.models["solver"]
        per_node = max(1, self.s.diag_items_per_node)
        chapters = self.db.all("SELECT * FROM chapters WHERE book_id = ? AND graph_status = 'ready' ORDER BY ord", [book_id])
        work: list[tuple[Any, list[Any]]] = []
        for ch in chapters:
            need = [
                n
                for n in self.active_nodes(ch["id"])
                if self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role IN ('diagnostic', 'sealed_check')", [n["id"]], 0) == 0
            ]
            for i in range(0, len(need), 5):
                work.append((ch, need[i : i + 5]))
        self.ctx.stage("writing placement items", sum(len(g) for _, g in work))
        systems: dict[int, str] = {}

        async def one(ch, group) -> None:
            if ch["id"] not in systems:
                systems[ch["id"]] = self.chapter_context(ch["id"])[2]
            by_key = {n["key"]: n for n in group}
            listing = "\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}" for n in group)
            task = prompts.DIAGNOSTIC_ITEMS_TASK.format(per_node=per_node, nodes=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            out = await self.llm.structured("smith", systems[ch["id"]], task, prompts.NODE_ITEMS_SCHEMA, job_id=self.job_id)
            got = [(by_key[it["node"]], it["problem"]) for it in out.get("items", []) if it.get("node") in by_key]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id)
            n_ok: dict[int, int] = {}
            with self.db.tx() as con:
                for (node, p), (rep, facts) in zip(got, checked):
                    # First verified item per node is the placement item; the next is its sealed check.
                    k = n_ok.get(node["id"], 0)
                    role, sealed = ("diagnostic", 0) if (k == 0 or not rep.ok) else ("sealed_check", 1)
                    if rep.ok:
                        n_ok[node["id"]] = k + 1
                    _insert_item(con, node, role, p.get("kind", "numeric"), "generated", sealed, rep.ok, _problem_payload(p, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json())
            missing = [n["name"] for n in group if n_ok.get(n["id"], 0) == 0]
            if missing:
                self.ctx.log(f"no verified placement item for: {', '.join(missing)}")
            self.ctx.tick(len(group), ch["title"])

        # Warm each chapter's prompt cache with its first group, then fan out.
        first, rest, seen = [], [], set()
        for ch, g in work:
            (rest if ch["id"] in seen else first).append((ch, g))
            seen.add(ch["id"])
        await asyncio.gather(*(one(ch, g) for ch, g in first))
        await asyncio.gather(*(one(ch, g) for ch, g in rest))

    async def run_structure_job(self, book_id: int) -> None:
        self.ctx.stage("finding chapters", 1)
        n = await detect_chapters_with_model(self.llm, book_id, self.db, job_id=self.job_id)
        self.ctx.tick(1, f"{n} chapters")


# ---------------------------------------------------------------------- helpers


def _label(raw: str) -> str:
    """'Exercise 5c (chunk 11)' -> '5c': models echo exercise labels with decoration."""
    out = re.sub(r"^\s*(exercise|problem|question)\s+", "", raw or "", flags=re.I)
    return re.sub(r"\s*\(chunk.*$", "", out).strip().rstrip(".:")


def _problem_payload(p: dict, facts: dict) -> dict:
    return {
        "title": p.get("title"),
        "setup_md": p.get("setup_md"),
        "question_md": p.get("question_md"),
        "answer": p.get("answer"),
        "params": [],
        "estimand": p.get("estimand") or "mean",
        "exact_py": p.get("exact_py"),
        "sim_js": p.get("sim_js"),
        "options_md": p.get("options_md"),
        "solution_md": p.get("solution_md"),
        "exact_text": facts.get("exact_text"),
    }


def _insert_item(con, node, role, kind, source, sealed, ok, payload, exact, correct_index, verification, chapter=None) -> int:
    book_id = node["book_id"] if node is not None else chapter["book_id"]
    chapter_id = node["chapter_id"] if node is not None else chapter["id"]
    cur = con.execute(
        """INSERT INTO items (book_id, chapter_id, node_id, role, kind, source, sealed, status, payload, exact, correct_index, verification, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        [
            book_id, chapter_id, node["id"] if node is not None else None, role, kind, source, sealed,
            "verified" if ok else "rejected", jdump(payload), exact, correct_index if kind == "choice" else None,
            jdump(verification), now_iso(),
        ],
    )
    return cur.lastrowid


async def run_job(job_id: int, db: DB | None = None, llm: LLM | None = None, settings: Settings | None = None) -> None:
    db = db or get_db()
    job = db.one("SELECT * FROM jobs WHERE id = ?", [job_id])
    params = jload(job["params"], {})
    b = Builder(JobCtx(db, job_id), db, llm, settings)
    if job["kind"] == "chapter":
        await b.run_chapter_job(params.get("chapter_ids", []), bool(params.get("baseline")))
    elif job["kind"] == "graph":
        await b.run_graph_job(job["book_id"], params.get("chapter_ids") or None)
    elif job["kind"] == "diagnostic_bank":
        await b.run_diagnostic_bank_job(job["book_id"])
    elif job["kind"] == "structure":
        await b.run_structure_job(job["book_id"])
    else:
        raise ValueError(f"unknown job kind {job['kind']!r}")
