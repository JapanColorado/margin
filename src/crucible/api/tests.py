"""Sealed tests, the experiment report, and the item audit."""

from __future__ import annotations

import random

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..learner import model as lm
from ..util import jdump, jload, now_iso, wilson
from .common import answer_spec, citation_views, db, grade_lenient, graph_reveal, item_view, need, node_citations, option_order, sealed_test_view, sim_meta

router = APIRouter(prefix="/api")

AUDIT_TARGET = 50

# ---------------------------------------------------------------- sealed tests


@router.get("/sealed-tests")
def list_tests() -> list[dict]:
    d = db()
    return [sealed_test_view(d, t) for t in d.all("SELECT * FROM sealed_tests ORDER BY (taken_at IS NOT NULL), COALESCE(available_at, '9999'), id")]


class StartBody(BaseModel):
    force: bool = False


@router.post("/sealed-tests/{test_id}/start")
def start_test(test_id: int, body: StartBody | None = None) -> dict:
    d = db()
    t = need(d.one("SELECT * FROM sealed_tests WHERE id = ?", [test_id]), "sealed test")
    view = sealed_test_view(d, t)
    if view["status"] == "taken":
        raise HTTPException(409, "This test has already been taken; sealed items are used once.")
    if view["status"] == "locked" and not (body and body.force):
        raise HTTPException(403, "This test is not available yet.")
    ids = jload(t["item_ids"], [])
    rows = {r["id"]: r for r in d.all(f"SELECT * FROM items WHERE id IN ({','.join('?' * len(ids))})", ids)} if ids else {}
    order = [i for i in ids if i in rows]
    random.Random(f"test-{test_id}").shuffle(order)
    sid = d.insert("sessions", kind="sealed_test", book_id=t["book_id"], chapter_id=t["chapter_id"], ref_id=test_id, started_at=now_iso())
    return {"session_id": sid, "items": [item_view(rows[i]) for i in order]}


class TestAnswer(BaseModel):
    item_id: int
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int = 2
    latency_ms: int = 0


class SubmitBody(BaseModel):
    session_id: int
    seconds: float = 0
    answers: list[TestAnswer]


@router.post("/sealed-tests/{test_id}/submit")
def submit_test(test_id: int, body: SubmitBody) -> dict:
    d = db()
    t = need(d.one("SELECT * FROM sealed_tests WHERE id = ?", [test_id]), "sealed test")
    if t["taken_at"]:
        raise HTTPException(409, "This test has already been submitted.")
    need(d.one("SELECT id FROM sessions WHERE id = ? AND kind = 'sealed_test' AND ref_id = ?", [body.session_id, test_id]), "test session")
    ids = jload(t["item_ids"], [])
    given = {a.item_id: a for a in body.answers}
    per_item = []
    n_correct = 0
    for item_id in ids:
        row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
        if row is None:
            continue
        a = given.get(item_id)
        # A blank or unreadable answer is simply wrong: one bad box must not void the test.
        g = grade_lenient(row, a.text if a else None, a.choice_index if a else None, a.graph if a else None)
        given_text = jdump(a.graph) if a and a.graph and row["kind"] == "graph" else (a.text if a else None)
        n_correct += int(g["correct"])
        per_item.append({"item_id": item_id, "correct": g["correct"]})
        conf = a.confidence if a and a.confidence in (1, 2, 3) else None
        aid = d.insert(
            "attempts",
            session_id=body.session_id, item_id=item_id, phase="sealed", response=given_text, value=g["value"],
            choice_index=g["choice_index"], exact=row["exact"], correct=int(g["correct"]),
            confidence=conf, latency_ms=a.latency_ms if a else None, ts=now_iso(),
        )
        # Measurement only: logged, and it can mark a node "transfer verified", but it never
        # moves mastery or the review schedule.
        lm.record(
            d, row["node_id"], source="sealed", correct=bool(g["correct"]), item=row, attempt_id=aid, session_id=body.session_id,
            confidence=conf, latency_ms=a.latency_ms if a else None, transfer=row["source"] == "far_transfer",
        )
    n = len(per_item)
    score = n_correct / n if n else 0.0
    d.update("sealed_tests", test_id, session_id=body.session_id, score=score, n_correct=n_correct, seconds=max(0.0, body.seconds), taken_at=now_iso())
    d.update("sessions", body.session_id, ended_at=now_iso(), active_seconds=max(0.0, body.seconds))
    return {"score": score, "n_correct": n_correct, "n_items": n, "per_item": per_item}


# ---------------------------------------------------------------- experiment report


@router.get("/experiments")
def experiments() -> dict:
    d = db()
    units = []
    for c in d.all("SELECT c.*, b.title AS book_title FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.condition IS NOT NULL AND c.stage0_status = 'ready' ORDER BY c.book_id, c.ord"):
        n_concepts = d.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [c["id"]], 0)
        secs = c["study_seconds"] or 0.0
        tests = d.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [c["id"]])
        taken = [t for t in tests if t["taken_at"]]
        latest = taken[-1]["score"] if taken else None  # the longest delay taken so far
        wtr = d.val("SELECT AVG(want_to_return) FROM sessions WHERE chapter_id = ? AND kind = 'study' AND want_to_return IS NOT NULL", [c["id"]])
        units.append(
            {
                "chapter_id": c["id"],
                "title": c["title"],
                "book_title": c["book_title"],
                "condition": c["condition"],
                "study_seconds": round(secs, 1),
                "n_concepts": n_concepts,
                "minutes_per_concept": round(secs / 60 / n_concepts, 2) if secs > 0 and n_concepts else None,
                "tests": [{"label": t["label"], "score": t["score"], "taken_at": t["taken_at"]} for t in tests],
                "efficiency": round(latest / (secs / 3600), 4) if latest is not None and secs > 0 else None,
                "want_to_return_avg": round(wtr, 2) if wtr is not None else None,
            }
        )

    def mean_eff(cond: str) -> tuple[float | None, int]:
        vals = [u["efficiency"] for u in units if u["condition"] == cond and u["efficiency"] is not None]
        return (sum(vals) / len(vals) if vals else None), len(vals)

    ce, cn = mean_eff("crucible")
    be, bn = mean_eff("baseline")
    speedup = round(ce / be, 2) if ce and be else None
    if speedup is None:
        note = "Efficiency = sealed-test score per hour of study. A speed-up appears once at least one Crucible chapter and one baseline chapter each have logged study time and a taken sealed test."
    else:
        note = (
            f"Based on {cn} Crucible and {bn} baseline chapter(s). Efficiency = sealed score per study hour, using each chapter's "
            "longest-delay test taken so far. "
            + ("With a single pair this is a pilot reading, not an estimate: chapter difficulty alone can swing it." if min(cn, bn) < 3 else "Still few units: read the ratio with a wide margin.")
        )
    return {"units": units, "summary": {"crucible_efficiency": ce, "baseline_efficiency": be, "speedup": speedup, "note": note}}


# ---------------------------------------------------------------- audit


def _audit_scope(book_id: int | None) -> tuple[str, list]:
    return ("AND i.book_id = ?", [book_id]) if book_id else ("", [])


def _top_up_sample(d, book_id: int | None) -> None:
    """Keep a fixed random sample of unsealed, verified items flagged for audit.
    Sealed items are never audited before their test: the auditor is the learner."""
    where, args = _audit_scope(book_id)
    have = d.val(f"SELECT COUNT(*) FROM items i WHERE i.audit_sample = 1 AND i.sealed = 0 {where}", args, 0)
    if have >= AUDIT_TARGET:
        return
    cands = [r["id"] for r in d.all(f"SELECT i.id FROM items i WHERE i.audit_sample = 0 AND i.sealed = 0 AND i.status = 'verified' {where} ORDER BY i.id", args)]
    random.Random(f"audit-{book_id}-{have}").shuffle(cands)
    for i in cands[: AUDIT_TARGET - have]:
        d.run("UPDATE items SET audit_sample = 1 WHERE id = ?", [i])


def _audit_stats(d, book_id: int | None) -> dict:
    where, args = _audit_scope(book_id)
    rows = d.all(f"SELECT a.verdict, a.category FROM item_audits a JOIN items i ON i.id = a.item_id WHERE 1 = 1 {where}", args)
    correct = sum(1 for r in rows if r["verdict"] == "correct")
    wrong = sum(1 for r in rows if r["verdict"] == "wrong")
    unclear = sum(1 for r in rows if r["verdict"] == "unclear")
    judged = correct + wrong
    lo, hi = wilson(wrong, judged)
    cats: dict[str, int] = {}
    for r in rows:
        if r["verdict"] != "correct" and r["category"]:
            cats[r["category"]] = cats.get(r["category"], 0) + 1
    return {
        "target": AUDIT_TARGET,
        "audited": len(rows),
        "correct": correct,
        "wrong": wrong,
        "unclear": unclear,
        "error_rate": wrong / judged if judged else None,
        "ci_low": lo,
        "ci_high": hi,
        "by_category": cats,
    }


def _audit_item(d, row) -> dict:
    p = jload(row["payload"], {})
    node = d.one("SELECT name FROM nodes WHERE id = ?", [row["node_id"]]) if row["node_id"] else None
    ch = d.one("SELECT title FROM chapters WHERE id = ?", [row["chapter_id"]])
    epub = d.val("SELECT format FROM books WHERE id = ?", [row["book_id"]]) == "epub"
    opts, display_correct = None, None
    if row["kind"] == "choice":
        raw = p.get("options_md") or []
        order = option_order(row["id"], len(raw))
        opts = [raw[i] for i in order]
        display_correct = order.index(row["correct_index"]) if row["correct_index"] in order else None
    cites = citation_views(d, p.get("citations") or [], epub) if p.get("citations") else node_citations(d, row["node_id"])
    return {
        "item_id": row["id"],
        "book_id": row["book_id"],
        "role": row["role"],
        "kind": row["kind"],
        "concept": node["name"] if node else None,
        "chapter_title": ch["title"] if ch else "",
        "title": p.get("title"),
        "setup_md": p.get("setup_md") or "",
        "question_md": p.get("question_md") or "",
        "answer": answer_spec(p.get("answer")) if row["kind"] == "numeric" else None,
        "options_md": opts,
        "exact": row["exact"],
        "correct_index": display_correct,
        "figure": p.get("figure"),
        "graph": p.get("graph") if row["kind"] == "graph" else None,
        "graph_key": graph_reveal(p) if row["kind"] == "graph" else None,
        "figure_js": p.get("figure_js"),
        "params": p.get("params") or [],
        "exact_py": p.get("exact_py"),
        "sim_js": p.get("sim_js"),
        "sim": sim_meta(p),
        "explanation_md": p.get("explanation_md"),
        "worked_example_md": p.get("worked_example_md"),
        "solution_md": p.get("solution_md"),
        "citations": cites,
        "verification": {"checks": jload(row["verification"], {}).get("checks", [])},
    }


@router.get("/audit/next")
def audit_next(book_id: int | None = None) -> dict:
    d = db()
    _top_up_sample(d, book_id)
    where, args = _audit_scope(book_id)
    row = d.one(
        f"""SELECT i.* FROM items i WHERE i.audit_sample = 1 AND i.sealed = 0 AND i.status = 'verified' {where}
            AND NOT EXISTS (SELECT 1 FROM item_audits a WHERE a.item_id = i.id) ORDER BY i.id LIMIT 1""",
        args,
    )
    return {"item": _audit_item(d, row) if row else None, "stats": _audit_stats(d, book_id)}


@router.get("/audit/stats")
def audit_stats(book_id: int | None = None) -> dict:
    return _audit_stats(db(), book_id)


class AuditBody(BaseModel):
    verdict: str
    category: str | None = None
    note: str | None = None


@router.post("/audit/{item_id}")
def audit_item(item_id: int, body: AuditBody, book_id: int | None = None) -> dict:
    d = db()
    row = need(d.one("SELECT * FROM items WHERE id = ?", [item_id]), "item")
    if row["sealed"]:
        raise HTTPException(404, "item not found")
    if body.verdict not in ("correct", "wrong", "unclear"):
        raise HTTPException(400, "verdict must be correct, wrong or unclear")
    d.run(
        """INSERT INTO item_audits (item_id, verdict, category, note, ts) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET verdict = excluded.verdict, category = excluded.category, note = excluded.note, ts = excluded.ts""",
        [item_id, body.verdict, body.category, body.note, now_iso()],
    )
    if body.verdict == "wrong":
        d.update("items", item_id, status="retired")
    return _audit_stats(d, book_id if book_id is not None else row["book_id"])


# ---------------------------------------------------------------- the self-experiment proper


class ExperimentBody(BaseModel):
    name: str = "Self-experiment"
    pairs: list[list[int]]


def _exp(d, experiment_id: int):
    return need(d.one("SELECT * FROM experiments WHERE id = ?", [experiment_id]), "experiment")


@router.get("/books/{book_id}/experiment")
def book_experiment(book_id: int) -> dict | None:
    """The book's current experiment (the newest), or null."""
    from .. import experiment as ex

    d = db()
    row = d.one("SELECT * FROM experiments WHERE book_id = ? ORDER BY id DESC LIMIT 1", [book_id])
    return ex.view(d, row) if row else None


@router.post("/books/{book_id}/experiment")
def create_experiment(book_id: int, body: ExperimentBody) -> dict:
    from .. import experiment as ex

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    if d.one("SELECT 1 FROM experiments WHERE book_id = ? AND status = 'draft'", [book_id]):
        raise HTTPException(409, "This book already has a draft experiment.")
    try:
        eid = ex.create(d, book_id, body.name, body.pairs)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    return ex.view(d, _exp(d, eid))


class ExperimentPatch(BaseModel):
    name: str | None = None
    prereg_md: str | None = None
    pairs: list[list[int]] | None = None


@router.put("/experiments/{experiment_id}")
def edit_experiment(experiment_id: int, body: ExperimentPatch) -> dict:
    from .. import experiment as ex

    d = db()
    exp = _exp(d, experiment_id)
    if exp["status"] != "draft":
        raise HTTPException(409, "A registered experiment is frozen.")
    if body.pairs is not None:
        try:
            ex.validate_pairs(d, exp["book_id"], body.pairs, experiment_id)
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        ex.set_units(d, experiment_id, body.pairs)
        if body.prereg_md is None:  # keep the text in step with the units unless it is being edited by hand
            d.update("experiments", experiment_id, prereg_md=ex.prereg_template(d, exp["book_id"], body.name or exp["name"], body.pairs))
    if body.name is not None:
        d.update("experiments", experiment_id, name=body.name.strip()[:120] or exp["name"])
    if body.prereg_md is not None:
        d.update("experiments", experiment_id, prereg_md=body.prereg_md[:40000])
    return ex.view(d, _exp(d, experiment_id))


@router.delete("/experiments/{experiment_id}")
def delete_experiment(experiment_id: int) -> dict:
    d = db()
    exp = _exp(d, experiment_id)
    if exp["status"] != "draft":
        raise HTTPException(409, "A registered experiment cannot be deleted: its record is the point.")
    d.run("DELETE FROM experiments WHERE id = ?", [experiment_id])
    return {"ok": True}


@router.post("/experiments/{experiment_id}/register")
async def register_experiment(experiment_id: int, request: Request) -> dict:
    """Freeze the pre-registration, randomise each pair, and build every unit with sealed
    forms at +1, +7 and +28 days."""
    from .. import experiment as ex
    from ..jobs import create_job

    d = db()
    exp = _exp(d, experiment_id)
    try:
        assigned = ex.register(d, experiment_id)
    except ValueError as e:
        raise HTTPException(409, str(e)) from None
    jobs = []
    for cond, ids in assigned.items():
        if ids:
            jid = create_job(d, "chapter", exp["book_id"], chapter_ids=ids, baseline=cond == "baseline", sealed_delays=ex.DELAYS)
            request.app.state.runner.start(jid)
            jobs.append(jid)
    return {**ex.view(d, _exp(d, experiment_id)), "job_ids": jobs}


@router.get("/experiments/{experiment_id}")
def get_experiment(experiment_id: int) -> dict:
    from .. import experiment as ex

    d = db()
    return ex.view(d, _exp(d, experiment_id))
