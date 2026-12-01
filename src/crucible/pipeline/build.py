"""Build orchestration: the steps that turn a book into verified study material.

Every step is idempotent (it checks what is already in the database) and every model call is
cached, so a job that is cancelled, rate-limited or crashes can simply be run again.

  chapter job (Stage 0):  pages -> chunks -> concepts -> per concept: Predict-then-Run
                          scenario + instruction + practice variants -> sealed test forms
                          -> placement items (not for baseline or experiment chapters)
  graph job (Stage 1):    pages -> chunks -> concepts for every chapter -> cross-chapter
                          reconciliation -> acyclic prerequisite graph
  diagnostic bank job:    placement items (+ sealed check items) for every node of the
                          chapters the placement quiz may cover (diagnostic/scope.py)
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
from . import graphops, prompts, reader, verify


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
            furniture = tr.Furniture(doc)
            for p in local_pages:
                self._save_page(book["id"], p, tr.clean_local_page(doc, p, running, body, furniture), "local")
            fallback = {p: tr.clean_local_page(doc, p, running, body, furniture) for p in model_pages}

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
        res = await self._verify_material(mat, system, chunk_text)
        repaired = False
        if not res["all_ok"]:
            report = "\n".join(res["report_lines"])
            fix_task = task + "\n\n---\n\n" + prompts.REPAIR_TASK.format(name=node["name"], original=json.dumps(mat, ensure_ascii=False), report=report)
            try:
                mat2 = await self.llm.structured("smith", system, fix_task, prompts.CONCEPT_SCHEMA, job_id=self.job_id)
                res2 = await self._verify_material(mat2, system, chunk_text)
                if res2["n_ok"] >= res["n_ok"]:
                    mat, res, repaired = mat2, res2, True
            except Exception as e:  # a failed repair must not lose the parts that passed
                self.ctx.log(f"{node['name']}: repair attempt failed ({type(e).__name__}: {e})")
        instruction = None
        pred_rep, pred_facts = res["prediction"]
        # No explanation is written for the scenario any more: the concept is taught by the
        # book's own text (pipeline/reader.py) and the simulation is offered after that reading.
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
        elif facts.get("sim_kind") == "scene":
            sc = facts.get("scene") or {}
            saw = (
                f"What the learner saw: a diagram ({sc.get('y_label')} against {sc.get('x_label')}) with the curves {', '.join(sc.get('curves') or [])}"
                + (f" and the marked points {', '.join(sc.get('points') or [])}" if sc.get("points") else "")
                + (f", shaded: {', '.join(sc.get('regions') or [])}" if sc.get("regions") else "")
                + ". It redraws as they move the sliders. Refer to these by the names shown.\n"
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

    async def _verify_material(self, mat: dict, system: str | None = None, chunk_text: dict[int, str] | None = None) -> dict:
        pred = {**mat["prediction"], "kind": "numeric", "figure_js": None}
        variants = [dict(v) for v in mat.get("variants", [])]
        solver_model = self.s.models["solver"]

        results = await asyncio.gather(verify.verify_local(pred, need_sim=True), *(verify.verify_local(v) for v in variants))
        pred_rep, pred_facts = results[0]
        var_res = list(results[1:])

        # One blind-solver call for everything that passed locally.
        batch, where, batch_facts = [], [], []
        if pred_rep.ok and "exact" in pred_facts:
            batch.append(pred)
            where.append(("pred", 0))
            batch_facts.append(pred_facts)
        for i, (rep, vf) in enumerate(var_res):
            if rep.ok:
                batch.append(variants[i])
                where.append(("var", i))
                batch_facts.append(vf)
        solved = await verify.blind_solve(self.llm, batch, job_id=self.job_id, facts=batch_facts)
        disputes = []
        for (kind, i), s in zip(where, solved):
            if kind == "pred":
                if not verify.judge_solver(pred, pred_facts.get("exact"), s, pred_rep, solver_model):
                    disputes.append((pred, pred_facts.get("exact"), s, pred_rep))
            else:
                rep, facts = var_res[i]
                if not verify.judge_solver(variants[i], facts.get("exact"), s, rep, solver_model, facts):
                    disputes.append((variants[i], facts.get("exact"), s, rep))
        # Author against solver: on drawn scenes and quantum items (or everywhere, by config) a
        # third model adjudicates instead of the item being dropped outright.
        for item, exact, s, rep in disputes:
            if self.s.adjudicate == "all" or (self.s.adjudicate == "rich" and verify.is_rich(item)):
                try:
                    await verify.adjudicate(self.llm, item, exact, s, rep, self.s.models["adjudicator"], job_id=self.job_id)
                except Exception as e:  # adjudication is a rescue attempt; its failure leaves the rejection standing
                    self.ctx.log(f"adjudication failed ({type(e).__name__}: {e})")

        # Every drawing that survived is held to the book's own diagram.
        await verify.check_diagrams(
            self.llm, system, [(pred, pred_rep, pred_facts)] + [(v, r, f) for v, (r, f) in zip(variants, var_res)], chunk_text, model=solver_model, job_id=self.job_id
        )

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
            "scene": facts.get("scene"),
            "diagram": p.get("diagram"),
        }
        ver = pred_rep.as_json()
        ver["repaired"] = repaired
        with self.db.tx() as con:
            _insert_item(con, node, "prediction", "numeric", "generated", 0, pred_rep.ok, payload, facts.get("exact"), None, ver)
            n_var = len(mat.get("variants", []))
            for k, (v, (rep, vf)) in enumerate(zip(mat.get("variants", []), res["variants"])):
                vv = rep.as_json()
                vv["repaired"] = repaired
                # The author orders them from easier to harder.
                diff = round(-0.5 + k / max(1, n_var - 1), 2) if n_var > 1 else 0.0
                _insert_item(con, node, "variant", v.get("kind", "numeric"), "generated", 0, rep.ok, _problem_payload(v, vf), vf.get("exact"), vf.get("correct_index"), vv, difficulty=diff)

    # ================================================================== sealed test (Stage 0)

    async def build_sealed(self, chapter_id: int, system: str, delays: list[int] | None = None) -> None:
        if self.db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0) > 0:
            return
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        nodes = self.active_nodes(chapter_id)
        by_key = {n["key"]: n for n in nodes}
        node_list = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in nodes)
        rnd = random.Random(f"sealed-{chapter_id}")
        solver_model = self.s.models["solver"]
        chunk_text = self.chapter_context(chapter_id)[3]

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
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text)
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
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text)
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
        delays = delays or self.s.sealed_delays_days or [7]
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

    # ================================================================== review stock (Stage 2)

    def _surfaces(self, node_id: int) -> str:
        """Every problem this node already has (sealed ones included: a review problem that
        resembled a held-out item would spoil it), as a do-not-reuse list for the author."""
        rows = self.db.all("SELECT payload FROM items WHERE node_id = ? AND kind != 'free' ORDER BY id", [node_id])
        lines = []
        for r in rows[-14:]:
            p = jload(r["payload"], {})
            text = " ".join(((p.get("setup_md") or "") + " " + (p.get("question_md") or "")).split())
            lines.append(f"    - {p.get('title') or 'untitled'}: {text[:110]}")
        return "\n".join(lines) or "    - (none yet)"

    async def build_review_stock(self, chapter_id: int, node_ids: list[int]) -> dict:
        """Fresh practice problems, a recall prompt, an oral prompt and two one-tap questions
        for each node. Nothing here may be a surface the learner has seen."""
        ch, _book, system, chunk_text = self.chapter_context(chapter_id)
        nodes = [n for n in self.active_nodes(chapter_id) if n["id"] in set(node_ids)]
        if not nodes or not chunk_text:
            return {"variants": 0, "free": 0, "micro": 0}
        by_key = {n["key"]: n for n in nodes}
        listing = "\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}\n  existing problems:\n{self._surfaces(n['id'])}" for n in nodes)
        task = prompts.REVIEW_STOCK_TASK.format(
            n_variants=max(1, self.s.review_stock), nodes=listing, free_rules=prompts.FREE_RULES, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS
        )
        out = await self.llm.structured("smith", system, task, prompts.REVIEW_STOCK_SCHEMA, job_id=self.job_id)
        solver_model = self.s.models["solver"]
        probs: list[tuple[Any, str, dict]] = []  # (node, role, problem)
        frees: list[tuple[Any, str, dict]] = []
        for entry in out.get("items", []):
            node = by_key.get(entry.get("node"))
            if node is None:
                continue
            probs += [(node, "variant", v) for v in entry.get("variants") or []]
            probs += [(node, "micro", m) for m in entry.get("micro") or []]
            frees += [(node, role, entry[role]) for role in ("recall", "oral") if entry.get(role)]
        as_problem = [verify.micro_as_problem(p) if role == "micro" else p for _, role, p in probs]
        checked, free_checked = await asyncio.gather(
            verify.verify_problems(self.llm, as_problem, solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text),
            verify.verify_free(self.llm, [f for _, _, f in frees], chunk_text, job_id=self.job_id),
        )
        n = {"variants": 0, "free": 0, "micro": 0}
        with self.db.tx() as con:
            for (node, role, raw), prob, (rep, facts) in zip(probs, as_problem, checked):
                if role == "micro":
                    verify.check_micro(raw, rep)
                    payload = {**_problem_payload(prob, facts), "why_md": raw.get("why_md")}
                    _insert_item(con, node, "micro", "choice", "generated", 0, rep.ok, payload, None, facts.get("correct_index"), rep.as_json(), difficulty=-0.5)
                    n["micro"] += int(rep.ok)
                else:
                    diff = DIFFICULTY_LOGIT.get(int(raw.get("difficulty") or 3), 0.0)
                    _insert_item(con, node, "variant", prob.get("kind", "numeric"), "generated", 0, rep.ok, _problem_payload(prob, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json(), difficulty=diff)
                    n["variants"] += int(rep.ok)
            for (node, role, f), (rep, facts) in zip(frees, free_checked):
                payload = _free_payload(f, facts.get("citations") or [], seconds=90 if role == "oral" else None)
                _insert_item(con, node, role, "free", "generated", 0, rep.ok, payload, None, None, rep.as_json(), difficulty=0.5 if role == "oral" else 0.0)
                n["free"] += int(rep.ok)
        self.ctx.log(f"{ch['title']}: review stock for {len(nodes)} concept(s): {n['variants']} problem(s), {n['free']} free-text prompt(s), {n['micro']} one-tap question(s) verified")
        return n

    def _prepare_cap(self, force: bool) -> None:
        """Background preparation has its own daily budget, so it cannot quietly use up a plan."""
        if force:
            return
        from ..api.learn import prepare_spend_today
        from ..llm import BudgetExceeded

        spent = prepare_spend_today(self.db)
        if spent >= self.s.prepare_max_usd_per_day:
            raise BudgetExceeded(
                f"today's budget for preparing material (prepare.max_usd_per_day = ${self.s.prepare_max_usd_per_day:.2f}, list-price equivalent) "
                f"is used up (${spent:.2f}). It continues tomorrow; `crucible prepare` or the Prepare button runs it now regardless."
            )

    async def run_prepare_job(self, book_id: int, force: bool = False) -> None:
        """Write what the next sessions will need: study material for the next concepts on the
        frontier, fresh review material for concepts coming due, apprentice episodes, missions."""
        from ..learner import stock

        need = stock.needs(self.db, book_id)
        self.ctx.log("needed: " + ", ".join(f"{k} {len(v)}" for k, v in need.items()))

        def by_chapter(node_ids: list[int]) -> dict[int, list[int]]:
            out: dict[int, list[int]] = {}
            for nid in node_ids:
                out.setdefault(self.db.val("SELECT chapter_id FROM nodes WHERE id = ?", [nid]), []).append(nid)
            return out

        chapters = sorted({c for ids in need.values() for c in by_chapter(ids)})
        await self.prepare_text(chapters)
        ctx = {c: self.chapter_context(c) for c in chapters}

        # The reading comes first: it is what the next session opens with.
        for cid in by_chapter(need.get("read", [])):
            self._prepare_cap(force)
            await reader.build_reader(self, cid)

        study = need.get("study", [])
        if study:
            self.ctx.stage("study material for the next concepts", len(study))
            for cid, ids in by_chapter(study).items():
                _ch, _b, system, chunk_text = ctx[cid]

                async def one(nid: int, system=system, chunk_text=chunk_text) -> None:
                    try:
                        self._prepare_cap(force)
                        await self.build_concept(nid, system, chunk_text)
                    finally:
                        self.ctx.tick(1)

                await one(ids[0])  # warms the chapter's prompt cache
                await asyncio.gather(*(one(i) for i in ids[1:]))

        review = need.get("review", [])
        if review:
            self.ctx.stage("fresh review material", len(review))
            for cid, ids in by_chapter(review).items():
                groups = [ids[i : i + 3] for i in range(0, len(ids), 3)]

                async def grp(g: list[int], cid=cid) -> None:
                    try:
                        self._prepare_cap(force)
                        await self.build_review_stock(cid, g)
                    finally:
                        self.ctx.tick(len(g))

                await grp(groups[0])
                await asyncio.gather(*(grp(g) for g in groups[1:]))

        for kind, fn in (("apprentice", getattr(self, "build_apprentice", None)), ("mission", getattr(self, "build_mission", None))):
            ids = need.get(kind, [])
            if not ids or fn is None:
                continue
            self.ctx.stage(f"{kind} material", len(ids))

            async def mat(nid: int, fn=fn) -> None:
                try:
                    self._prepare_cap(force)
                    cid = self.db.val("SELECT chapter_id FROM nodes WHERE id = ?", [nid])
                    await fn(nid, ctx[cid][2], ctx[cid][3])
                finally:
                    self.ctx.tick(1)

            await asyncio.gather(*(mat(i) for i in ids))

    # ================================================================== Stage 3 material (see material.py)

    async def build_apprentice(self, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
        from . import material

        return await material.build_apprentice(self, node_id, system, chunk_text)

    async def build_mission(self, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
        from . import material

        return await material.build_mission(self, node_id, system, chunk_text)

    async def run_capstone_job(self, chapter_ids: list[int]) -> None:
        from . import material

        self.ctx.stage("capstone", len(chapter_ids))
        await self.prepare_text(chapter_ids)
        for cid in chapter_ids:
            await material.build_capstone(self, cid)
            self.ctx.tick(1)

    async def run_cumulative_exam_job(self, book_id: int, n_items: int) -> None:
        from . import material

        await material.build_cumulative_exam(self, book_id, n_items)

    async def run_profile_job(self, import_id: int) -> None:
        from .. import profile

        await profile.run_extraction(self.db, self.llm, import_id, self.ctx, self.job_id)

    # ================================================================== jobs

    async def run_chapter_job(self, chapter_ids: list[int], baseline: bool, delays: list[int] | None = None) -> None:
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
                await self.build_sealed(cid, system, delays)
                if not baseline:
                    # The chapter laid out for reading in the app: the book's own text with stops.
                    await reader.build_reader(self, cid)
                self.db.update("chapters", cid, stage0_status="ready", condition="baseline" if baseline else "crucible")
        except BaseException:
            for cid in chapter_ids:
                if self.db.val("SELECT stage0_status FROM chapters WHERE id = ?", [cid]) == "building":
                    self.db.update("chapters", cid, stage0_status="error")
            raise
        if baseline:
            return
        # Placement questions come with each chapter, so the placement quiz (or a short top-up
        # of it) can cover the chapter as soon as it is ready. Never for a chapter of the
        # self-experiment: a pre-test would contaminate it. The chapters are already ready, so
        # a failure here (a usage limit, say) leaves them studyable and a rerun writes the rest.
        from ..diagnostic import scope

        if not chapter_ids:
            return
        book_id = self.db.val("SELECT book_id FROM chapters WHERE id = ?", [chapter_ids[0]])
        eligible = set(scope.eligible_chapter_ids(self.db, book_id))
        ready = [c for c in chapter_ids if self.db.val("SELECT stage0_status FROM chapters WHERE id = ?", [c]) == "ready"]
        left_out = [c for c in ready if c not in eligible]
        if left_out:
            self.ctx.log(f"no placement questions for {len(left_out)} chapter(s): part of the experiment or textbook only")
        targets = [c for c in ready if c in eligible]
        if targets:
            await self.build_placement_items(targets)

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
        """Placement items for every concept that lacks them, in the chapters the placement quiz
        may cover (never an experiment's units: see diagnostic/scope.py)."""
        from ..diagnostic import scope

        eligible = set(scope.eligible_chapter_ids(self.db, book_id))
        chapters = self.db.all("SELECT id FROM chapters WHERE book_id = ? AND graph_status = 'ready' ORDER BY ord", [book_id])
        skipped = [c["id"] for c in chapters if c["id"] not in eligible]
        if skipped:
            self.ctx.log(f"{len(skipped)} chapter(s) left out: part of the experiment, textbook only, or front or back matter")
        await self.build_placement_items([c["id"] for c in chapters if c["id"] in eligible])

    def placement_needs(self, node_id: int, per_node: int) -> int | None:
        """None when this concept needs no (more) placement items; otherwise how many earlier
        attempts were turned down. A concept needs items while it has no verified one, up to
        2 * per_node turned-down items: after that a rerun leaves it alone, so a concept the
        author cannot write a checkable question for does not cost model calls on every run."""
        if self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'verified'", [node_id], 0):
            return None
        rejected = self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'rejected'", [node_id], 0)
        return None if rejected >= 2 * per_node else rejected

    async def build_placement_items(self, chapter_ids: list[int]) -> dict[int, int]:
        """Placement items, plus a sealed check item each, for every active concept of these
        chapters that has no verified placement item yet. Callers pass only chapters the
        placement quiz may cover. Idempotent. Returns {chapter id: concepts with a verified item}."""
        solver_model = self.s.models["solver"]
        per_node = max(1, self.s.diag_items_per_node)
        work: list[tuple[Any, list[Any], int]] = []  # (chapter, concepts, earlier turned-down items)
        for cid in chapter_ids:
            ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [cid])
            need = [(n, r) for n in self.active_nodes(cid) if (r := self.placement_needs(n["id"], per_node)) is not None]
            for i in range(0, len(need), 5):
                group = need[i : i + 5]
                work.append((ch, [n for n, _ in group], max(r for _, r in group)))
        self.ctx.stage("writing placement questions", sum(len(g) for _, g, _ in work))
        systems: dict[int, str] = {}
        chunks: dict[int, dict[int, str]] = {}

        async def one(ch, group, retry: int) -> None:
            if ch["id"] not in systems:
                _, _, systems[ch["id"]], chunks[ch["id"]] = self.chapter_context(ch["id"])
            by_key = {n["key"]: n for n in group}
            listing = "\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}" for n in group)
            task = prompts.DIAGNOSTIC_ITEMS_TASK.format(per_node=per_node, nodes=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            # A retry after turned-down items must not be answered from the cache with the same items.
            salt = f"try{retry}" if retry else ""
            out = await self.llm.structured("smith", systems[ch["id"]], task, prompts.NODE_ITEMS_SCHEMA, job_id=self.job_id, salt=salt)
            got = [(by_key[it["node"]], it["problem"]) for it in out.get("items", []) if it.get("node") in by_key]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=systems[ch["id"]], chunks_by_id=chunks[ch["id"]])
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
                self.ctx.log(f"{ch['title']}: no checked placement question for {', '.join(missing)}")
            self.ctx.tick(len(group), ch["title"])

        # Warm each chapter's prompt cache with its first group, then fan out.
        first, rest, seen = [], [], set()
        for ch, g, r in work:
            (rest if ch["id"] in seen else first).append((ch, g, r))
            seen.add(ch["id"])
        await asyncio.gather(*(one(ch, g, r) for ch, g, r in first))
        await asyncio.gather(*(one(ch, g, r) for ch, g, r in rest))
        out = {}
        for cid in chapter_ids:
            ch = self.db.one("SELECT title FROM chapters WHERE id = ?", [cid])
            nodes = self.active_nodes(cid)
            out[cid] = sum(1 for n in nodes if self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'verified'", [n["id"]], 0))
            self.ctx.log(f"{ch['title']}: placement questions for {out[cid]} of {len(nodes)} concept(s)")
        return out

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
        # The wrong answers the author foresaw, each with why it is wrong: shown only to a
        # learner who gave exactly that answer.
        "mistakes": reader.clean_mistakes(p, facts),
        "exact_text": facts.get("exact_text"),
        "calculator": p.get("calculator"),
        # The figure as drawn by the verifier (data, served as is) and, for a graph question,
        # how it is answered, its key, and the figure shown once it has been answered.
        "figure_js": p.get("figure_js"),
        "figure": facts.get("figure"),
        "graph": facts.get("graph"),
        "graph_key": facts.get("graph_key"),
        "figure_after": facts.get("figure_after"),
        "diagram": p.get("diagram"),
    }


def _insert_item(con, node, role, kind, source, sealed, ok, payload, exact, correct_index, verification, chapter=None, difficulty=None) -> int:
    book_id = node["book_id"] if node is not None else chapter["book_id"]
    chapter_id = node["chapter_id"] if node is not None else chapter["id"]
    cur = con.execute(
        """INSERT INTO items (book_id, chapter_id, node_id, role, kind, source, sealed, status, payload, exact, correct_index, verification,
                              difficulty, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        [
            book_id, chapter_id, node["id"] if node is not None else None, role, kind, source, sealed,
            "verified" if ok else "rejected", jdump(payload), exact, correct_index if kind == "choice" else None,
            jdump(verification), difficulty, now_iso(),
        ],
    )
    return cur.lastrowid


# Declared difficulty (1 easiest .. 5 hardest) on the learner model's logit-like scale.
DIFFICULTY_LOGIT = {1: -1.0, 2: -0.5, 3: 0.0, 4: 0.5, 5: 1.0}


def _free_payload(f: dict, citations: list[dict], seconds: int | None = None) -> dict:
    return {
        "title": None, "setup_md": "", "question_md": f.get("prompt_md"), "points": [p.strip() for p in f.get("points") or [] if p and p.strip()],
        "model_answer_md": f.get("model_answer_md"), "citations": citations, "seconds": seconds,
    }


async def run_job(job_id: int, db: DB | None = None, llm: LLM | None = None, settings: Settings | None = None) -> None:
    db = db or get_db()
    job = db.one("SELECT * FROM jobs WHERE id = ?", [job_id])
    params = jload(job["params"], {})
    b = Builder(JobCtx(db, job_id), db, llm, settings)
    if job["kind"] == "chapter":
        await b.run_chapter_job(params.get("chapter_ids", []), bool(params.get("baseline")), params.get("sealed_delays") or None)
    elif job["kind"] == "graph":
        await b.run_graph_job(job["book_id"], params.get("chapter_ids") or None)
    elif job["kind"] == "diagnostic_bank":
        await b.run_diagnostic_bank_job(job["book_id"])
    elif job["kind"] == "structure":
        await b.run_structure_job(job["book_id"])
    elif job["kind"] == "prepare":
        await b.run_prepare_job(job["book_id"], bool(params.get("force")))
    elif job["kind"] == "profile":
        await b.run_profile_job(int(params["import_id"]))
    elif job["kind"] == "capstone":
        await b.run_capstone_job(params.get("chapter_ids", []))
    elif job["kind"] == "cumulative_exam":
        await b.run_cumulative_exam_job(job["book_id"], int(params.get("n_items") or 12))
    else:
        raise ValueError(f"unknown job kind {job['kind']!r}")
