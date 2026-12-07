"""Build orchestration: the steps that turn a book into verified study material.

Every step is idempotent (it checks what is already in the database) and every model call is
cached, so a job that is cancelled, rate-limited or crashes can simply be run again.

  prepare job:            generation just ahead of reading (learner/ahead.py): for the next
                          units after the one being read, their chapter's text and concepts,
                          their layout and stops, their concepts' practice pools (and pools for
                          concepts already read without one); once per chapter, when a unit of
                          it is first opened, its sealed test forms, its exercises turned into
                          practice and its placement items; review stock for concepts coming
                          due. A plain chapter (a Read-only book's, an experiment's reading-only
                          one): text only.
  chapter job (Stage 0):  a whole chapter at once: pages -> chunks -> concepts -> per concept:
                          practice variants and its tempting wrong answer -> sealed test forms
                          -> the exercises not held out as practice -> the chapter laid out for
                          reading (pipeline/reader.py) -> placement items (never for a chapter
                          of an experiment)
  experiment job:         what a registered self-experiment's chapters need (experiment.py),
                          the same for both arms: text, concepts, units, and sealed forms at
                          +1, +7 and +28 days with enough questions in each
  more job:               More practice: one extra pool top-up for a section's or a concept's
                          concepts, asked for by the learner
  graph job (Stage 1):    pages -> chunks -> concepts for every chapter -> cross-chapter
                          reconciliation -> acyclic prerequisite graph. Every job that finds a
                          chapter's concepts (prepare, chapter, experiment, mark_read) links it
                          too (link_chapters, linking_plan); `link_only`: only the links missing
  diagnostic bank job:    placement items (+ sealed check items) for every node of the
                          chapters the placement quiz may cover (diagnostic/scope.py)
  apprentice / mission:   one Flawed Apprentice episode or transfer mission for a concept,
                          written the first time the learner opens it (pipeline/material.py)
  mark_read job:          chapters marked read before they had sections (learner/marking.py):
                          their text (in a Study book their concepts where none were found),
                          sections cut without a model, marked read; then the prepare job
"""

from __future__ import annotations

import asyncio
import json
import math
import random
import re
from datetime import timedelta
from typing import Any

from ..config import Settings, get_settings
from ..db import DB, get_db
from .. import notes
from ..ingest import pdf as pdf_mod
from ..ingest import transcribe as tr
from ..ingest.chunk import chunk_chapter, render_for_prompt
from ..ingest.structure import detect_chapters_with_model
from ..llm import LLM, get_llm
from ..util import jdump, jload, now_iso, parse_iso
from . import bookfig, graphops, prompts, reader, verify

SEALED_TRANSFER_ROUNDS = 4  # rounds of far-transfer items a chapter with several unseen-test forms may get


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

    def figures(self, chapter_id: int) -> bookfig.BookFigures:
        """The book's figures a question of this chapter may name (pipeline/bookfig.py)."""
        return bookfig.BookFigures(self.db, self.db.val("SELECT book_id FROM chapters WHERE id = ?", [chapter_id]), chapter_id)

    # ================================================================== text

    async def prepare_text(self, chapter_ids: list[int], transcribe: str | None = None) -> None:
        """Make sure every page of these chapters has Markdown, and every chapter has chunks.
        `transcribe` overrides `limits.transcribe` (auto | all | none)."""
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
            await self._transcribe(book, todo, transcribe)
        for ch in chapters:
            if self.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ?", [ch["id"]], 0) == 0:
                self._chunk(book, ch)

    async def _transcribe(self, book, pages: list[int], mode: str | None = None) -> None:
        needs = {r["page_no"]: r["needs_model"] for r in self.db.all("SELECT page_no, needs_model FROM pages WHERE book_id = ?", [book["id"]])}
        mode = mode or self.s.transcribe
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
                page = got.get(p)
                if page is None:
                    self._save_page(book["id"], p, fallback[p], "local")
                else:
                    self._save_page(book["id"], p, page.markdown, "model")
                    notes.flag_typos(self.db, book["id"], p, page.typos)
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
        """Practice variants for one concept, with the tempting wrong answer a learner who has not
        taken the concept in would give on one of them (the Flawed Apprentice's seed)."""
        node = self.db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
        # Built once: a concept whose problems were all rejected is not tried again (the repair
        # round already had its say). A concept built with a prediction scenario and no variants
        # has no problems that are served, so it is built.
        if self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant'", [node_id], 0) > 0:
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
        figs = self.figures(node["chapter_id"])
        res = await self._verify_material(mat, system, chunk_text, figs)
        repaired = False
        if not res["all_ok"]:
            report = "\n".join(res["report_lines"])
            fix_task = task + "\n\n---\n\n" + prompts.REPAIR_TASK.format(name=node["name"], original=json.dumps(mat, ensure_ascii=False), report=report)
            try:
                mat2 = await self.llm.structured("smith", system, fix_task, prompts.CONCEPT_SCHEMA, job_id=self.job_id)
                res2 = await self._verify_material(mat2, system, chunk_text, figs)
                if res2["n_ok"] >= res["n_ok"]:
                    mat, res, repaired = mat2, res2, True
            except Exception as e:  # a failed repair must not lose the parts that passed
                self.ctx.log(f"{node['name']}: repair attempt failed ({type(e).__name__}: {e})")
        self._store_material(node, mat, res, repaired)
        return {"variants_ok": sum(1 for r, _ in res["variants"] if r.ok), "misconception": res["misconception"] is not None, "repaired": repaired}

    async def _verify_material(self, mat: dict, system: str | None = None, chunk_text: dict[int, str] | None = None, figs: bookfig.BookFigures | None = None) -> dict:
        variants = [dict(v) for v in mat.get("variants") or []]
        solver_model = self.s.models["solver"]
        var_res = list(await asyncio.gather(*(verify.verify_local(v, figs) for v in variants)))

        # One blind-solver call for everything that passed locally.
        where = [i for i, (rep, _) in enumerate(var_res) if rep.ok]
        solved = await verify.blind_solve(self.llm, [variants[i] for i in where], job_id=self.job_id, facts=[var_res[i][1] for i in where])
        for i, s in zip(where, solved):
            rep, facts = var_res[i]
            verify.judge_solver(variants[i], facts.get("exact"), s, rep, solver_model, facts)

        # Every drawing that survived is held to the book's own diagram.
        await verify.check_diagrams(self.llm, system, [(v, r, f) for v, (r, f) in zip(variants, var_res)], chunk_text, model=solver_model, job_id=self.job_id)

        # The tempting wrong answer: kept only on a verified numeric variant, and only if the
        # number it gives there really is wrong.
        m = mat.get("misconception")
        mis = None
        k = m.get("variant") if isinstance(m, dict) else None
        if isinstance(k, int) and 0 <= k < len(variants) and var_res[k][0].ok and variants[k].get("kind", "numeric") == "numeric":
            mis = await verify.check_misconception(m, var_res[k][1].get("exact"), bool((variants[k].get("answer") or {}).get("integer")))
            if mis is not None:
                mis["variant"] = k

        lines = []
        for i, (rep, _) in enumerate(var_res):
            lines.append(f"- variant {i + 1} ({variants[i].get('title', '')}): " + ("passed" if rep.ok else f"REJECTED: {rep.failures()}"))
        if m and mis is None:
            lines.append("- misconception: REJECTED (it must name a passing numeric variant, and its wrong() must run and give a wrong answer there)")
        return {
            "variants": var_res,
            "misconception": mis,
            "all_ok": bool(variants) and all(r.ok for r, _ in var_res) and (not m or mis is not None),
            "n_ok": sum(1 for r, _ in var_res if r.ok) + int(mis is not None),
            "report_lines": lines,
        }

    def _store_material(self, node, mat: dict, res: dict, repaired: bool) -> None:
        mis = res["misconception"]
        variants = mat.get("variants") or []
        with self.db.tx() as con:
            n_var = len(variants)
            for k, (v, (rep, vf)) in enumerate(zip(variants, res["variants"])):
                vv = rep.as_json()
                vv["repaired"] = repaired
                # The author orders them from easier to harder.
                diff = round(-0.5 + k / max(1, n_var - 1), 2) if n_var > 1 else 0.0
                payload = _problem_payload(v, vf)
                if mis is not None and mis["variant"] == k and not any(x.get("value") == mis["value"] for x in payload["mistakes"]):
                    # A learner who gives the tempting wrong answer is told why it is wrong.
                    payload["mistakes"].append({"value": mis["value"], "why_md": mis["why_md"]})
                item_id = _insert_item(con, node, "variant", v.get("kind", "numeric"), "generated", 0, rep.ok, payload, vf.get("exact"), vf.get("correct_index"), vv, difficulty=diff)
                if mis is not None and mis["variant"] == k:
                    con.execute("UPDATE nodes SET misconception = ? WHERE id = ?", [jdump({"why_md": mis["why_md"], "value": mis["value"], "item_id": item_id}), node["id"]])

    # ================================================================== sealed test (Stage 0)

    async def build_sealed(self, chapter_id: int, system: str, delays: list[int] | None = None, experiment_id: int | None = None) -> None:
        """The chapter's unseen tests: one disjoint form per delay (`stage0.sealed_delays_days`
        unless given), from a share of its end-of-chapter exercises held out and far-transfer
        items written for its concepts. With several forms (an experiment's three), more
        far-transfer items are written, in rounds, until each form can have
        experiment.FORM_TARGET questions: a chapter without exercises, or with few concepts,
        would otherwise give forms too short to count. Idempotent: a chapter with forms is left
        alone."""
        from ..experiment import FORM_TARGET

        if self.db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0) > 0:
            return
        delays = delays or self.s.sealed_delays_days or [7]
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        nodes = self.active_nodes(chapter_id)
        by_key = {n["key"]: n for n in nodes}
        node_list = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in nodes)
        rnd = random.Random(f"sealed-{chapter_id}")
        solver_model = self.s.models["solver"]
        chunk_text = self.chapter_context(chapter_id)[3]
        figs = self.figures(chapter_id)

        # 1. Hold out a share of the textbook's own end-of-chapter problems.
        has_ex = self.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ? AND kind = 'exercises'", [chapter_id], 0) > 0
        exercises: list[dict] = []
        if has_ex:
            out = await self.llm.structured("smith", system, prompts.EXERCISES_TASK.format(nodes=node_list), prompts.EXERCISES_SCHEMA, job_id=self.job_id)
            exercises = out.get("exercises", [])
        self.db.kv_set(f"exercises:{chapter_id}", exercises)
        n_hold = math.ceil(self.s.sealed_fraction * len(exercises)) if exercises else 0
        # Whole exercises are held out, all their parts together: the rest become practice
        # (build_exercise_practice), and practising 4a would give away 4b's shared setup.
        groups: dict[str, list[dict]] = {}
        for e in exercises:
            groups.setdefault(_exercise_base(e.get("label") or ""), []).append(e)
        numeric = [g for g in groups.values() if any(e.get("numeric") for e in g)]
        rest = [g for g in groups.values() if not any(e.get("numeric") for e in g)]
        rnd.shuffle(numeric)
        rnd.shuffle(rest)
        held = []
        for g in numeric + rest:
            if len(held) >= n_hold:
                break
            held += g
        self.db.kv_set(f"sealed_exercise_labels:{chapter_id}", [e["label"] for e in held])
        self.ctx.log(f"{ch['title']}: {len(exercises)} exercise part(s) found; holding out {len(held)}")

        async def convert(group: list[dict]) -> None:
            listing = "\n\n".join(f"Exercise {e['label']} (chunk {e['chunk']}):\n{e['statement']}" for e in group)
            task = prompts.EXERCISE_ITEMS_TASK.format(exercises=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            out = await self.llm.structured("smith", system, task, prompts.EXERCISE_ITEMS_SCHEMA, job_id=self.job_id)
            got = [(it, it["problem"]) for it in out.get("items", []) if it.get("convertible") and it.get("problem")]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text, figs=figs)
            concept_of = {_label(e["label"]): next((by_key[k] for k in e.get("concepts", []) if k in by_key), None) for e in group}
            with self.db.tx() as con:
                for (it, p), (rep, facts) in zip(got, checked):
                    node = concept_of.get(_label(it["label"]))
                    payload = _problem_payload(p, facts)
                    payload["exercise_label"] = _label(it["label"])
                    _insert_item(con, node, "sealed_test", p.get("kind", "numeric"), "textbook_exercise", 1, rep.ok, payload, facts.get("exact"), facts.get("correct_index"), rep.as_json(), chapter=ch)
            self.ctx.tick(len(group))

        # 2. One far-transfer item per concept (and, in later rounds, one more each, set apart
        # from those it has).
        def sealed_of(node_id: int) -> list[Any]:
            return self.db.all("SELECT payload FROM items WHERE node_id = ? AND role = 'sealed_test' ORDER BY id", [node_id])

        async def transfer(group: list[Any], round_no: int = 1) -> None:
            listing = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in group)
            task = prompts.TRANSFER_ITEMS_TASK.format(nodes=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            if round_no > 1:
                have = []
                for n in group:
                    for r in sealed_of(n["id"]):
                        p = jload(r["payload"], {})
                        have.append(f"- ({n['key']}) " + " ".join(((p.get("setup_md") or "") + " " + (p.get("question_md") or "")).split())[:160])
                task += prompts.TRANSFER_MORE.format(round=round_no, existing="\n".join(have) or "- (none kept)")
            out = await self.llm.structured("smith", system, task, prompts.NODE_ITEMS_SCHEMA, job_id=self.job_id)
            got = [(by_key[it["node"]], it["problem"]) for it in out.get("items", []) if it.get("node") in by_key]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text, figs=figs)
            with self.db.tx() as con:
                for (node, p), (rep, facts) in zip(got, checked):
                    _insert_item(con, node, "sealed_test", p.get("kind", "numeric"), "far_transfer", 1, rep.ok, _problem_payload(p, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json())
            self.ctx.tick(len(group))

        ex_groups = [held[i : i + 4] for i in range(0, len(held), 4)]
        node_groups = [nodes[i : i + 5] for i in range(0, len(nodes), 5)]
        self.ctx.stage(f"sealed test: {ch['title']}", len(held) + len(nodes))
        await asyncio.gather(*(convert(g) for g in ex_groups), *(transfer(g) for g in node_groups))

        def n_verified() -> int:
            return self.db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = 'sealed_test' AND status = 'verified'", [chapter_id], 0)

        want = len(delays) * FORM_TARGET if len(delays) > 1 else 0
        for round_no in range(2, SEALED_TRANSFER_ROUNDS + 1):
            short = want - n_verified()
            if short <= 0 or not nodes:
                break
            counts = {n["id"]: len(sealed_of(n["id"])) for n in nodes}
            pick = sorted(nodes, key=lambda n: (counts[n["id"]], n["ord"], n["id"]))[: min(len(nodes), short)]
            self.ctx.stage(f"more unseen-test questions: {ch['title']}", len(pick))
            await asyncio.gather(*(transfer(pick[i : i + 5], round_no) for i in range(0, len(pick), 5)))

        # 3. Split the verified sealed items into one disjoint form per delay.
        items = self.db.all(
            "SELECT id, source FROM items WHERE chapter_id = ? AND role = 'sealed_test' AND status = 'verified' ORDER BY id", [chapter_id]
        )
        forms: list[list[int]] = [[] for _ in delays]
        k = 0
        for source in ("textbook_exercise", "far_transfer"):
            ids = [r["id"] for r in items if r["source"] == source]
            rnd.shuffle(ids)
            for i in ids:
                forms[k % len(delays)].append(i)
                k += 1
        with self.db.tx() as con:
            # Checked again inside the transaction: if the same job was started twice (resumed
            # while it was still running), the run that finishes second must not add a second
            # set of forms.
            if con.execute("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id]).fetchone()[0] > 0:
                return
            # A chapter whose reading was marked complete before its forms were written (a chapter
            # marked read: learner/marking.py) has its tests open their delay after that.
            completed = con.execute("SELECT study_completed_at FROM chapters WHERE id = ?", [chapter_id]).fetchone()[0]
            for d, ids in zip(delays, forms):
                label = f"+{d}d"
                opens = (parse_iso(completed) + timedelta(days=d)).isoformat(timespec="seconds") if completed else None
                con.execute(
                    "INSERT INTO sealed_tests (kind, book_id, chapter_id, label, delay_days, item_ids, experiment_id, available_at) VALUES ('chapter', ?, ?, ?, ?, ?, ?, ?)",
                    [ch["book_id"], chapter_id, label, d, jdump(ids), experiment_id, opens],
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

    async def build_review_stock(self, chapter_id: int, node_ids: list[int], salt: str = "") -> dict:
        """Fresh practice problems and a recall prompt for each node. Nothing here may be a
        surface the learner has seen. `salt` makes a top-up asked for again (More practice) a new
        call rather than the cached reply."""
        ch, _book, system, chunk_text = self.chapter_context(chapter_id)
        nodes = [n for n in self.active_nodes(chapter_id) if n["id"] in set(node_ids)]
        if not nodes or not chunk_text:
            return {"variants": 0, "free": 0}
        by_key = {n["key"]: n for n in nodes}
        figs = self.figures(chapter_id)
        listing = "\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}\n  existing problems:\n{self._surfaces(n['id'])}" for n in nodes)
        task = prompts.REVIEW_STOCK_TASK.format(
            n_variants=max(1, self.s.review_stock), nodes=listing, free_rules=prompts.FREE_RULES, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS
        )
        out = await self.llm.structured("smith", system, task, prompts.REVIEW_STOCK_SCHEMA, job_id=self.job_id, salt=salt)
        solver_model = self.s.models["solver"]
        probs: list[tuple[Any, str, dict]] = []  # (node, role, problem)
        frees: list[tuple[Any, str, dict]] = []
        for entry in out.get("items", []):
            node = by_key.get(entry.get("node"))
            if node is None:
                continue
            probs += [(node, v) for v in entry.get("variants") or []]
            if entry.get("recall"):
                frees.append((node, entry["recall"]))
        checked, free_checked = await asyncio.gather(
            verify.verify_problems(self.llm, [p for _, p in probs], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text, figs=figs),
            verify.verify_free(self.llm, [f for _, f in frees], chunk_text, job_id=self.job_id),
        )
        n = {"variants": 0, "free": 0}
        with self.db.tx() as con:
            for (node, prob), (rep, facts) in zip(probs, checked):
                diff = DIFFICULTY_LOGIT.get(int(prob.get("difficulty") or 3), 0.0)
                _insert_item(con, node, "variant", prob.get("kind", "numeric"), "generated", 0, rep.ok, _problem_payload(prob, facts), facts.get("exact"), facts.get("correct_index"), rep.as_json(), difficulty=diff)
                n["variants"] += int(rep.ok)
            for (node, f), (rep, facts) in zip(frees, free_checked):
                _insert_item(con, node, "recall", "free", "generated", 0, rep.ok, _free_payload(f, facts.get("citations") or []), None, None, rep.as_json(), difficulty=0.0)
                n["free"] += int(rep.ok)
        self.ctx.log(f"{ch['title']}: review stock for {len(nodes)} concept(s): {n['variants']} problem(s), {n['free']} recall prompt(s) verified")
        return n

    # ================================================================== exercises as practice

    def _concept_of_key(self, chapter_id: int, keys: list[str]) -> Any | None:
        """The chapter's active concept for the first of these keys that names one (a concept
        merged into another since stands for the one it was merged into)."""
        for k in keys or []:
            row = self.db.one("SELECT id FROM nodes WHERE chapter_id = ? AND key = ?", [chapter_id, k])
            if row is None:
                continue
            nid = graphops.resolve_merged(self.db, row["id"])
            node = self.db.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [nid]) if nid else None
            if node is not None:
                return node
        return None

    def held_exercises(self, chapter_id: int) -> tuple[set[str], set[str]]:
        """(labels, exercise numbers) of the end-of-chapter exercises held out for the chapter's
        unseen tests: the labels recorded when the test was built, and those on its items."""
        labels = {_label(x) for x in self.db.kv_get(f"sealed_exercise_labels:{chapter_id}", []) or []}
        for r in self.db.all("SELECT payload FROM items WHERE chapter_id = ? AND source = 'textbook_exercise' AND sealed = 1", [chapter_id]):
            lab = jload(r["payload"], {}).get("exercise_label")
            if lab:
                labels.add(_label(lab))
        return labels, {_exercise_base(x) for x in labels}

    async def build_exercise_practice(self, chapter_id: int, system: str, chunk_text: dict[int, str]) -> int:
        """Once per chapter, after its unseen test was built: the end-of-chapter exercises not held
        out for it become practice problems (role `variant`, source `textbook_exercise`), each in
        the pool of a concept it exercises, verified like any other. An exercise any part of which
        is held out stays out whole, so a test item's setup is never practised. Returns how many
        were kept."""
        key = f"exercise_practice:{chapter_id}"
        if self.db.kv_get(key) is not None:
            return 0
        if not self.db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0):
            return 0  # which exercises the test holds out is decided when it is built
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        exercises = self.db.kv_get(f"exercises:{chapter_id}")
        if exercises is None:
            # A test built before the exercise list was kept: list them again (a cached call when nothing changed).
            exercises = []
            if self.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ? AND kind = 'exercises'", [chapter_id], 0):
                node_list = "\n".join(f"- {n['key']}: {n['name']}. {n['description']}" for n in self.active_nodes(chapter_id))
                out = await self.llm.structured("smith", system, prompts.EXERCISES_TASK.format(nodes=node_list), prompts.EXERCISES_SCHEMA, job_id=self.job_id)
                exercises = out.get("exercises", [])
        held, held_bases = self.held_exercises(chapter_id)
        todo = []
        for e in exercises:
            lab = _label(e.get("label") or "")
            if not lab or lab in held or _exercise_base(lab) in held_bases or not e.get("statement"):
                continue
            node = self._concept_of_key(chapter_id, e.get("concepts") or [])
            if node is None:
                continue  # practice lives in a concept's pool: one it cannot be placed in is left out
            todo.append((e, node))
        self.ctx.log(f"{ch['title']}: {len(exercises)} exercise part(s); {len(held)} held out for the unseen tests; {len(todo)} to become practice")
        kept: list[str] = []
        solver_model = self.s.models["solver"]
        figs = self.figures(chapter_id)

        async def convert(group: list[tuple[dict, Any]]) -> None:
            listing = "\n\n".join(f"Exercise {_label(e['label'])} (chunk {e.get('chunk')}):\n{e['statement']}" for e, _ in group)
            task = prompts.EXERCISE_PRACTICE_TASK.format(exercises=listing, code_rules=prompts.CODE_RULES, problem_fields=prompts.PROBLEM_FIELDS)
            out = await self.llm.structured("smith", system, task, prompts.EXERCISE_ITEMS_SCHEMA, job_id=self.job_id)
            node_of = {_label(e["label"]): node for e, node in group}
            got = [(it, it["problem"]) for it in out.get("items", []) if it.get("convertible") and it.get("problem") and _label(it.get("label") or "") in node_of]
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=system, chunks_by_id=chunk_text, figs=figs)
            with self.db.tx() as con:
                for (it, p), (rep, facts) in zip(got, checked):
                    lab = _label(it["label"])
                    payload = _problem_payload(p, facts)
                    payload["exercise_label"] = lab
                    _insert_item(con, node_of[lab], "variant", p.get("kind", "numeric"), "textbook_exercise", 0, rep.ok, payload, facts.get("exact"), facts.get("correct_index"), rep.as_json(), difficulty=0.0)
                    if rep.ok:
                        kept.append(lab)
            self.ctx.tick(len(group))

        groups = [todo[i : i + 4] for i in range(0, len(todo), 4)]
        if groups:
            self.ctx.stage(f"exercises as practice: {ch['title']}", len(todo))
            await convert(groups[0])
            await asyncio.gather(*(convert(g) for g in groups[1:]))
        self.db.kv_set(key, kept)
        self.ctx.log(f"{ch['title']}: {len(kept)} exercise(s) kept as practice")
        return len(kept)

    async def build_chapter_once(self, chapter_id: int) -> None:
        """What a chapter gets once, when a unit of it is first opened or read (marked read, too):
        its unseen-test forms, its exercises not held out turned into practice, and (where the
        placement quiz may cover it and something in it is still to be learned) its placement
        items. Each part is idempotent."""
        from ..learner import ahead

        if not self.active_nodes(chapter_id):
            return
        _ch, _book, system, chunk_text = self.chapter_context(chapter_id)
        await self.build_sealed(chapter_id, system)
        await self.build_exercise_practice(chapter_id, system, chunk_text)
        if ahead.placement_wanted(self.db, chapter_id):  # not for a chapter read whole (or marked read)
            await self.build_placement_items([chapter_id])

    # ================================================================== just ahead of the reading (learner/ahead.py)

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
                f"is used up (${spent:.2f}). It continues tomorrow; `margin prepare` or the Prepare button runs it now regardless."
            )

    async def prepare_plain(self, chapter_id: int) -> bool:
        """A chapter made readable without stops and without authoring (a Read-only book): its page
        text (only pages whose text layer cannot be trusted go to the model, whatever
        `limits.transcribe` says beyond "auto"), then its units. True when it has units."""
        mode = "auto" if self.s.transcribe == "all" else self.s.transcribe
        await self.prepare_text([chapter_id], transcribe=mode)
        return reader.ensure_units(self.db, chapter_id)

    async def prepare_chapter_text(self, chapter_id: int) -> bool:
        """A Study chapter ready for its units to be laid out: page text, concepts (where they have
        not been extracted), units. True when it has units."""
        await self.prepare_text([chapter_id])
        ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
        if not self.db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ?", [chapter_id], 0) and ch["graph_status"] not in ("ready", "error"):
            self.ctx.stage(f"extracting concepts: {ch['title']}", 1)
            n = await self.extract_nodes(chapter_id)
            self.ctx.tick(1, f"{n} concepts")
        return await reader.prepare_units(self, chapter_id)

    def _note_targets(self, unit_ids: list[int]) -> None:
        """The units this job is writing, for the Reader's "being written" note."""
        if self.job_id:
            set_job_params(self.db, self.job_id, unit_ids=unit_ids)

    def _by_chapter(self, node_ids: list[int]) -> dict[int, list[int]]:
        out: dict[int, list[int]] = {}
        for nid in node_ids:
            out.setdefault(self.db.val("SELECT chapter_id FROM nodes WHERE id = ?", [nid]), []).append(nid)
        return out

    async def build_pools(self, node_ids: list[int], force: bool, salt: str = "") -> None:
        """Practice pools for these concepts: a concept never built gets its practice variants and
        tempting wrong answer, then (with the others) a round of review stock, all verified."""
        for cid, ids in self._by_chapter(node_ids).items():
            await self.prepare_text([cid])
            _ch, _b, system, chunk_text = self.chapter_context(cid)
            fresh = [n for n in ids if not self.db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant'", [n], 0)]

            async def one(nid: int, system=system, chunk_text=chunk_text) -> None:
                try:
                    self._prepare_cap(force)
                    await self.build_concept(nid, system, chunk_text)
                finally:
                    self.ctx.tick(1)

            if fresh:
                self.ctx.stage("practice for the next concepts", len(fresh))
                await one(fresh[0])  # warms the chapter's prompt cache
                await asyncio.gather(*(one(i) for i in fresh[1:]))
            groups = [ids[i : i + 3] for i in range(0, len(ids), 3)]
            self.ctx.stage("review problems for the next concepts", len(ids))

            async def grp(g: list[int], cid=cid) -> None:
                try:
                    self._prepare_cap(force)
                    await self.build_review_stock(cid, g, salt=salt)
                finally:
                    self.ctx.tick(len(g))

            await grp(groups[0])
            await asyncio.gather(*(grp(g) for g in groups[1:]))

    async def run_prepare_job(self, book_id: int, force: bool = False, start: int | None = None, chapter_ids: list[int] | None = None) -> None:
        """Write what the reading needs next (learner/ahead.py): the next units' chapter text and
        concepts, their layout and stops, their concepts' practice pools; each chapter's once-only
        material when a unit of it has been opened; fresh review material for concepts coming due;
        practice pools for concepts already read without one; formula cards for concepts read
        (pipeline/formulas.py). A plain chapter (all of a Read-only book's, an experiment's
        reading-only ones) gets its text and units and nothing else.
        `start`: a unit to prepare with the one after it (Prepare now on Today's next section);
        `chapter_ids`: chapters whose text is wanted now (their contents were opened). Apprentice
        episodes and missions are written when they are first opened (run_material_job)."""
        from .. import experiment as ex
        from ..learner import ahead, stock

        read_only = ahead.read_only(self.db, book_id)
        in_experiment = set(ex.arms(self.db, book_id))
        need = stock.needs(self.db, book_id, start=start)
        text = list(dict.fromkeys([*(chapter_ids or []), *need["text"]]))
        self.ctx.log("needed: " + ", ".join(f"{k} {len(v)}" for k, v in {**need, "text": text}.items()))

        # 1. Chapters the next units fall in: their text (and, for Study, concepts) first. A
        # running experiment's chapters were cut the same way for both arms when it was
        # registered; were one not, it is cut as a Study chapter is, whatever the book's mode.
        for cid in text:
            if read_only and cid not in in_experiment:
                await self.prepare_plain(cid)
            else:
                self._prepare_cap(force)
                await self.prepare_chapter_text(cid)
        # Chapters whose concepts were found (now or by an earlier job) linked to those before
        # them, before their sections are laid out (a merge moves a concept's practice).
        await self.link_chapters(book_id, force)
        if text:
            need = stock.needs(self.db, book_id, start=start)  # their units are known now
        if not any(need[k] for k in ("units", "pools", "chapter", "review", "formulas")):
            return
        self._note_targets(need["units"])

        # 2. The next units' layout and stops: what the Reader opens next.
        by_ch: dict[int, list[int]] = {}
        for uid in need["units"]:
            by_ch.setdefault(self.db.val("SELECT chapter_id FROM reader_units WHERE id = ?", [uid]), []).append(uid)
        for cid, uids in by_ch.items():
            self._prepare_cap(force)
            await reader.layout_units(self, cid, uids)
            if self.db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND status = 'ready'", [cid], 0):
                self.db.run("UPDATE chapters SET stage0_status = 'ready' WHERE id = ? AND stage0_status IN ('none', 'error')", [cid])

        # 3. Their concepts' practice pools (anchors may have come with step 1), then those of
        # concepts already read without one.
        pools = ahead.pools_needed(self.db, book_id, ahead.study_units(self.db, book_id, ahead.targets(self.db, book_id, start).units))
        if pools:
            await self.build_pools(pools, force)

        # 4. Once per chapter, when a unit of it has been opened.
        for cid in need["chapter"]:
            self._prepare_cap(force)
            await self.build_chapter_once(cid)

        # 5. Fresh review material for concepts already met that come due with too little left.
        review = need.get("review", [])
        if review:
            self.ctx.stage("fresh review material", len(review))
            for cid, ids in self._by_chapter(review).items():
                groups = [ids[i : i + 3] for i in range(0, len(ids), 3)]

                async def rgrp(g: list[int], cid=cid) -> None:
                    try:
                        self._prepare_cap(force)
                        await self.build_review_stock(cid, g)
                    finally:
                        self.ctx.tick(len(g))

                await rgrp(groups[0])
                await asyncio.gather(*(rgrp(g) for g in groups[1:]))

        # 6. Formula cards for concepts read (pipeline/formulas.py), one request per chapter.
        if need.get("formulas"):
            from . import formulas

            self.ctx.stage("formula cards", len(need["formulas"]))
            for cid, ids in self._by_chapter(need["formulas"]).items():
                self._prepare_cap(force)
                await formulas.build(self, cid, ids)
                self.ctx.tick(len(ids))

    async def run_mark_read_job(self, book_id: int, chapter_ids: list[int]) -> None:
        """Chapters marked read before they were cut into sections (learner/marking.py): each one's
        page text, in a Study book its concepts where they have not been found (the cartographer,
        one call), then its sections, cut without a model, and the chapter marked read whole. No
        section is laid out with stops (they will not be read here), and pages are not transcribed
        again for reading. A Read-only book's pages are only cleaned locally: nothing of it goes to
        a model. The prepare job, started when this one is done (jobs.py), writes the practice."""
        from ..learner import ahead, marking

        study = not ahead.read_only(self.db, book_id)
        self.ctx.stage("marking read", len(chapter_ids))
        marked = 0
        for cid in chapter_ids:
            ch = self.db.one("SELECT * FROM chapters WHERE id = ? AND book_id = ?", [cid, book_id])
            if ch is None:
                continue
            if not self.db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ?", [cid], 0):
                if study:
                    await self.prepare_text([cid])
                    if ahead.nodes_to_extract(self.db, cid):
                        n = await self.extract_nodes(cid)
                        self.ctx.log(f"{ch['title']}: {n} concepts found")
                else:
                    await self.prepare_text([cid], transcribe="none")
                if not reader.ensure_units(self.db, cid):
                    self.ctx.log(f"{ch['title']}: no text to cut into sections; not marked")
                    self.ctx.tick(1, ch["title"])
                    continue
            n = marking.mark_whole(self.db, book_id, [cid])
            marked += n
            self.ctx.log(f"{ch['title']}: {n} section(s) marked read")
            self.ctx.tick(1, ch["title"])
        self.ctx.log(f"{marked} section(s) marked read in all")
        if study:
            await self.link_chapters(book_id)

    async def run_more_job(self, node_ids: list[int]) -> None:
        """More practice, asked for at a section's end or on a concept: one extra pool top-up for
        these concepts (practice variants for one never built, else a round of review stock),
        verified, outside the daily budget (the learner asked for it)."""
        active = [n for n in node_ids if self.db.val("SELECT 1 FROM nodes WHERE id = ? AND status = 'active'", [n])]
        if active:
            await self.build_pools(active, force=True, salt=f"more-{self.job_id or 0}")

    # ================================================================== Stage 3 material (see material.py)

    async def build_apprentice(self, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
        from . import material

        return await material.build_apprentice(self, node_id, system, chunk_text)

    async def build_mission(self, node_id: int, system: str, chunk_text: dict[int, str]) -> bool:
        from . import material

        return await material.build_mission(self, node_id, system, chunk_text)

    async def run_material_job(self, kind: str, node_id: int) -> None:
        """One apprentice episode or one mission for a concept, written when the learner first
        opens it (POST /api/concepts/{id}/apprentice or /mission). Idempotent: a verified one that
        has not been used yet is left alone."""
        table = "apprentice_episodes" if kind == "apprentice" else "missions"
        if self.db.val(f"SELECT COUNT(*) FROM {table} WHERE node_id = ? AND status = 'verified' AND used_at IS NULL", [node_id], 0):
            return
        cid = self.db.val("SELECT chapter_id FROM nodes WHERE id = ?", [node_id])
        await self.prepare_text([cid])
        _ch, _b, system, chunk_text = self.chapter_context(cid)
        self.ctx.stage(f"{'apprentice episode' if kind == 'apprentice' else 'transfer mission'}", 1)
        fn = self.build_apprentice if kind == "apprentice" else self.build_mission
        # The author tries again once if the first attempt is rejected by the verifier.
        for _ in range(2):
            if await fn(node_id, system, chunk_text):
                break
        self.ctx.tick(1)

    # ================================================================== jobs

    async def run_chapter_job(self, chapter_ids: list[int]) -> None:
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
                # Linked to the chapters before it before its material is written: a concept
                # found to be an earlier one is merged into it, and is not written twice.
                await self.link_chapters(ch["book_id"])
                nodes = self.active_nodes(cid)
                self.ctx.stage(f"building study material: {ch['title']}", len(nodes))

                async def one(node) -> None:
                    try:
                        r = await self.build_concept(node["id"], system, chunk_text)
                        if not r.get("skipped"):
                            self.ctx.log(
                                f"{node['name']}: {r['variants_ok']} variant(s) ok, tempting wrong answer {'kept' if r['misconception'] else 'none'}"
                                + (" (after repair)" if r["repaired"] else "")
                            )
                    finally:
                        self.ctx.tick(1, node["name"])

                # The first call warms the prompt cache for the rest.
                if nodes:
                    await one(nodes[0])
                    await asyncio.gather(*(one(n) for n in nodes[1:]))
                await self.build_sealed(cid, system)
                await self.build_exercise_practice(cid, system, chunk_text)
                # The chapter laid out for reading in the app: the book's own text with stops.
                await reader.build_reader(self, cid)
                self.db.update("chapters", cid, stage0_status="ready")
        except BaseException:
            for cid in chapter_ids:
                if self.db.val("SELECT stage0_status FROM chapters WHERE id = ?", [cid]) == "building":
                    self.db.update("chapters", cid, stage0_status="error")
            raise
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
            self.ctx.log(f"no placement questions for {len(left_out)} chapter(s): part of an experiment")
        targets = [c for c in ready if c in eligible]
        if targets:
            await self.build_placement_items(targets)

    async def run_experiment_job(self, experiment_id: int) -> None:
        """What a registered self-experiment's chapters need (experiment.py), the same for both
        arms so the comparison is fair: their pages' text (transcribed as a Study chapter's is),
        concepts, units, and unseen tests at experiment.DELAYS, each form with enough questions
        to count. Nothing else: a Margin chapter's stops and practice come with generation just
        ahead, as any chapter's do, and a reading-only chapter gets none. Idempotent. Stops at an
        experiment withdrawn meanwhile, and tidies what it wrote after that (experiment.withdraw
        is idempotent)."""
        from .. import experiment as ex

        def live() -> bool:
            return self.db.val("SELECT status FROM experiments WHERE id = ?", [experiment_id]) == "registered"

        ids = [r["chapter_id"] for r in self.db.all("SELECT chapter_id FROM experiment_units WHERE experiment_id = ? ORDER BY pair_no, id", [experiment_id])]
        if not live() or not ids:
            self.ctx.log("the experiment is not running: nothing to prepare")
            return
        for cid in ids:
            self.db.run("UPDATE chapters SET stage0_status = 'building' WHERE id = ? AND stage0_status IN ('none', 'error')", [cid])
        try:
            await self.prepare_text(ids)
            for cid in ids:
                if not live():
                    break
                ch = self.db.one("SELECT * FROM chapters WHERE id = ?", [cid])
                self.ctx.stage(f"extracting concepts: {ch['title']}", 1)
                n = await self.extract_nodes(cid)
                self.ctx.tick(1, f"{n} concepts")
                if n == 0:
                    self.db.update("chapters", cid, stage0_status="error")
                    continue
                await reader.prepare_units(self, cid)
                _ch, _b, system, _chunks = self.chapter_context(cid)
                await self.build_sealed(cid, system, ex.DELAYS, experiment_id=experiment_id)
                self.db.run("UPDATE chapters SET stage0_status = 'ready' WHERE id = ? AND stage0_status IN ('none', 'building', 'error')", [cid])
            # Its chapters, and those after them, are linked when it ends (linking_plan); the
            # chapters before them may be linked now.
            if live():
                await self.link_chapters(self.db.val("SELECT book_id FROM experiments WHERE id = ?", [experiment_id]))
        except BaseException:
            if live():  # a failure: the chapters say so (an experiment withdrawn meanwhile cancels this job)
                self.db.run(f"UPDATE chapters SET stage0_status = 'error' WHERE id IN ({','.join('?' * len(ids))}) AND stage0_status = 'building'", ids)
            raise
        finally:
            # A chapter not reached (the experiment was withdrawn) is as it was before.
            self.db.run(f"UPDATE chapters SET stage0_status = 'none' WHERE id IN ({','.join('?' * len(ids))}) AND stage0_status = 'building'", ids)
            if self.db.val("SELECT status FROM experiments WHERE id = ?", [experiment_id]) == "withdrawn":
                ex.withdraw(self.db, experiment_id)  # tidies tests written after it was withdrawn

    def graph_chapters(self, book_id: int) -> list[Any]:
        """Chapters worth mapping: everything except front and back matter."""
        return graph_chapters(self.db, book_id)

    async def run_graph_job(self, book_id: int, chapter_ids: list[int] | None, link_only: bool = False, during_experiment: bool = False) -> None:
        """Map chapters (the whole book by default): their text, their concepts, then the links
        between chapters (link_chapters). `link_only`: no text and no concepts, only the links
        still missing (`margin build links`)."""
        if link_only:
            await self.link_chapters(book_id, during_experiment=during_experiment)
            return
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
            await self.link_chapters(book_id)
        except BaseException:
            for cid in ids:
                if self.db.val("SELECT graph_status FROM chapters WHERE id = ?", [cid]) == "building":
                    self.db.update("chapters", cid, graph_status="error")
            raise

    async def link_chapters(self, book_id: int, force: bool = True, during_experiment: bool = False) -> int:
        """Cross-chapter duplicates and edges for every mapped chapter that can be linked now
        (linking_plan), then the prerequisite graph made acyclic. Called by every job that maps
        concepts, so a chapter is linked to the chapters before it whichever job mapped it and in
        whatever order. One cartographer call per chapter, asked once (kv `reconciled:{book}`).
        `force` False: the prepare job's daily budget applies. Returns the chapters linked."""
        plan = linking_plan(self.db, book_id, during_experiment)
        todo = plan["ready"]
        if plan["waiting"] and todo:
            self.ctx.log("waiting to be linked: " + "; ".join(f"{c['title']} ({why})" for c, why in plan["waiting"]))
        if not todo:
            return 0
        if any(n for _c, n in todo):
            self._prepare_cap(force)
        self.ctx.stage("linking chapters", len(todo))

        def fmt(n) -> str:
            return f"{n['name']} ({n['kind']}): {n['description']}"

        async def ask(ch) -> tuple[Any, dict | None]:
            current = self.active_nodes(ch["id"])
            earlier = earlier_nodes(self.db, book_id, ch["ord"])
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

        results = await asyncio.gather(*(ask(c) for c, _n in todo))

        # Applied in book order, so merges resolve the same way whatever order the chapters were
        # mapped in (an earlier chapter is always linked before, or with, a later one).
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
            done = self.db.kv_get(f"reconciled:{book_id}", [])
            if ch["id"] not in done:
                self.db.kv_set(f"reconciled:{book_id}", [*done, ch["id"]])

        rows = [dict(r) for r in self.db.all("SELECT id, src, dst, confidence FROM edges WHERE book_id = ? AND type = 'prerequisite' AND status = 'active'", [book_id])]
        removed = graphops.break_cycles(rows)
        for e in removed:
            self.db.run("UPDATE edges SET status = 'deleted' WHERE id = ?", [e["id"]])
        self.ctx.log(f"linked {len(todo)} chapter(s): {n_dup} duplicate(s) merged, {n_edge} cross-chapter edge(s) added, {len(removed)} cycle edge(s) removed")
        return len(todo)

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
        return placement_need(self.db, node_id, per_node)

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
            checked = await verify.verify_problems(self.llm, [p for _, p in got], solver_model=solver_model, job_id=self.job_id, system=systems[ch["id"]], chunks_by_id=chunks[ch["id"]], figs=self.figures(ch["id"]))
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


def graph_chapters(db: DB, book_id: int) -> list[Any]:
    """Chapters worth mapping: everything except front and back matter."""
    rows = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    return [r for r in rows if not pdf_mod.is_front_or_back_matter(r["title"])]


def earlier_nodes(db: DB, book_id: int, ord_: int) -> list[Any]:
    """The concepts a chapter at position `ord_` is linked against: those of every chapter before
    it as they were found, merged ones included (each points to the one it was folded into), so
    what a chapter is asked depends only on what was found, not on which chapters were linked
    before it."""
    return db.all(
        """SELECT n.*, c.number AS ch_no, c.ord AS ch_ord FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status IN ('active', 'merged') AND c.ord < ? ORDER BY c.ord, n.ord, n.id""",
        [book_id, ord_],
    )


def _chapter_name(c: Any) -> str:
    return f"chapter {c['number']}" if c["number"] is not None else f"“{c['title']}”"


def linking_plan(db: DB, book_id: int, during_experiment: bool = False) -> dict[str, list]:
    """Which mapped chapters can be linked to the chapters before them now, and which wait.

    {"ready": [(chapter row, model calls 0 or 1)], "waiting": [(chapter row, reason)]}, in book
    order. A mapped chapter not linked yet (kv `reconciled:{book}`) is ready once every chapter
    before it worth mapping (graph_chapters) has been mapped, so it is asked about all of them at
    once and the links come out the same whatever order the chapters were mapped in. Waiting:
    one with an earlier chapter still unmapped, and, while a self-experiment runs on the book,
    its chapters and every one after the first of them: new links there would change what the
    running experiment teaches (the order of the reading, prerequisite credit, merged concepts),
    so they are made when it ends (`during_experiment`: the owner's choice to link them now,
    `margin build links --during-experiment`). A Read-only book is not linked (its concepts are
    not taught)."""
    out: dict[str, list] = {"ready": [], "waiting": []}
    book = db.one("SELECT mode FROM books WHERE id = ?", [book_id])
    if book is None or book["mode"] == "read":
        return out
    done = set(db.kv_get(f"reconciled:{book_id}", []))
    rows = db.all(
        """SELECT c.*, (SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = c.id) AS n_found,
                  (SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = c.id AND n.status = 'active') AS n_active,
                  (SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = c.id AND n.status IN ('active', 'merged')) AS n_listed
           FROM chapters c WHERE c.book_id = ? ORDER BY c.ord""",
        [book_id],
    )
    worth = {c["id"] for c in graph_chapters(db, book_id)}
    exp_ords = [
        r["ord"]
        for r in db.all(
            """SELECT c.ord FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id JOIN chapters c ON c.id = u.chapter_id
               WHERE e.book_id = ? AND e.status = 'registered'""",
            [book_id],
        )
    ]
    first_exp = min(exp_ords) if exp_ords and not during_experiment else None
    gap = None  # the first chapter worth mapping that is not mapped yet
    seen_nodes = False
    for c in rows:
        mapped = c["n_found"] > 0 or c["graph_status"] in ("ready", "error")
        if mapped and c["id"] not in done and c["graph_status"] != "building":
            if gap is not None:
                out["waiting"].append((c, f"{_chapter_name(gap)} is not mapped yet"))
            elif first_exp is not None and c["ord"] >= first_exp:
                out["waiting"].append((c, "a self-experiment is running"))
            else:
                out["ready"].append((c, 1 if c["n_active"] and seen_nodes else 0))
        if gap is None and not mapped and c["id"] in worth:
            gap = c
        seen_nodes = seen_nodes or c["n_listed"] > 0
    return out


def set_job_params(db: DB, job_id: int, **values: Any) -> None:
    """Change some of a job's params (the rest kept as they are)."""
    with db.tx() as con:
        row = con.execute("SELECT params FROM jobs WHERE id = ?", [job_id]).fetchone()
        params = {**jload(row["params"] if row else None, {}), **values}
        con.execute("UPDATE jobs SET params = ? WHERE id = ?", [jdump(params), job_id])


def placement_need(db: DB, node_id: int, per_node: int) -> int | None:
    """None when this concept needs no (more) placement items; otherwise how many earlier
    attempts were turned down. A concept needs items while it has no verified one, up to
    2 * per_node turned-down items: after that a rerun leaves it alone, so a concept the
    author cannot write a checkable question for does not cost model calls on every run."""
    if db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'verified'", [node_id], 0):
        return None
    rejected = db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'diagnostic' AND status = 'rejected'", [node_id], 0)
    return None if rejected >= 2 * per_node else rejected


def _exercise_base(label: str) -> str:
    """'4b' -> '4', '3.12(a)' -> '3.12': the exercise a part belongs to (the label itself when it
    has no leading number)."""
    lab = _label(label)
    m = re.match(r"^(\d+(?:\.\d+)*)", lab)
    return m.group(1) if m else lab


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
        "exact_py": p.get("exact_py"),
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
        # The book's own figures the question names, shown above it (pipeline/bookfig.py).
        "book_figures": facts.get("book_figures") or None,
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
        await b.run_chapter_job(params.get("chapter_ids", []))
    elif job["kind"] == "experiment":
        await b.run_experiment_job(int(params["experiment_id"]))
    elif job["kind"] == "graph":
        await b.run_graph_job(job["book_id"], params.get("chapter_ids") or None, bool(params.get("link_only")), bool(params.get("during_experiment")))
    elif job["kind"] == "diagnostic_bank":
        await b.run_diagnostic_bank_job(job["book_id"])
    elif job["kind"] == "structure":
        await b.run_structure_job(job["book_id"])
    elif job["kind"] == "prepare":
        # Reading may move on while the job runs (another unit opened, Prepare now pressed on a
        # section: both update the job's params), so it looks again when it is done, and stops
        # once nothing is left or what is left did not change in a round (a layout that keeps
        # failing comes back from the cache).
        from ..learner import ahead

        seen = None
        for _ in range(4):
            p = jload(db.val("SELECT params FROM jobs WHERE id = ?", [job_id]), {})
            await b.run_prepare_job(job["book_id"], bool(p.get("force")), p.get("start"), p.get("chapter_ids") or None)
            left = ahead.needs(db, job["book_id"], p.get("start"))
            if not any(left.values()) or jdump(left) == seen:
                break
            seen = jdump(left)
    elif job["kind"] == "more":
        await b.run_more_job([int(n) for n in params.get("node_ids") or []])
    elif job["kind"] == "mark_read":  # chapters marked read before they had sections (learner/marking.py)
        await b.run_mark_read_job(job["book_id"], [int(c) for c in params.get("chapter_ids") or []])
    elif job["kind"] in ("apprentice", "mission"):
        await b.run_material_job(job["kind"], int(params["node_id"]))
    elif job["kind"] == "cards_draft":  # Make a deck / Improve with Claude (cards/maker.py)
        from ..cards import maker

        await maker.run_job(db, b.llm, int(params["draft_id"]), job_id, b.ctx)
    elif job["kind"] == "cards_import":  # Migrate from Anki (cards/anki.py)
        from ..cards import anki

        await anki.run_job(db, int(params["import_id"]), b.ctx)
    elif job["kind"] == "render":  # Render on Colab: narrate, then queue for the watcher (audio/render.py)
        from ..audio import render

        await render.run_render_job(db, job["book_id"], b.ctx, b.llm, b.s)
    else:
        raise ValueError(f"unknown job kind {job['kind']!r}")
