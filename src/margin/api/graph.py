"""Stage 1: the knowledge graph (view, edit, review) and the adaptive diagnostic."""

from __future__ import annotations

import random

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..diagnostic import service as diag
from ..pipeline import graphops
from ..pipeline.prompts import EDGE_TYPES, NODE_KINDS
from ..util import now_iso, wilson
from .common import db, edge_view, need, node_detail, node_view

router = APIRouter(prefix="/api")

REVIEW_TARGET = 50

# ---------------------------------------------------------------- view


@router.get("/books/{book_id}/graph")
def graph(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    nodes = d.all(
        """SELECT n.* FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' ORDER BY c.ord, n.ord""",
        [book_id],
    )
    ids = {n["id"] for n in nodes}
    edges = [e for e in d.all("SELECT * FROM edges WHERE book_id = ? AND status = 'active' ORDER BY id", [book_id]) if e["src"] in ids and e["dst"] in ids]
    by_type = {t: 0 for t in EDGE_TYPES}
    for e in edges:
        by_type[e["type"]] = by_type.get(e["type"], 0) + 1
    from ..learner import ahead
    from ..learner import model as lm

    states = lm.states_for_book(d, book_id)
    return {
        "nodes": [node_view(d, n, states.get(n["id"])) for n in nodes],
        "edges": [edge_view(e) for e in edges],
        "stats": {"n_nodes": len(nodes), "n_edges": len(edges), "by_type": by_type},
        # The chapters in reading order and what each comes after: the arrows the book view draws.
        "chapters": [{"id": c, "after": after, "linked": linked} for c, (after, linked) in ahead.chapter_links(d, book_id).items()],
    }


@router.get("/nodes/{node_id}")
def get_node(node_id: int) -> dict:
    return node_detail(db(), node_id)


# ---------------------------------------------------------------- edit (every edit is logged)


def _names(d, src: int, dst: int) -> dict:
    return {
        "src_name": d.val("SELECT name FROM nodes WHERE id = ?", [src], "?"),
        "dst_name": d.val("SELECT name FROM nodes WHERE id = ?", [dst], "?"),
    }


class NodePatch(BaseModel):
    name: str | None = None
    description: str | None = None
    kind: str | None = None


@router.patch("/nodes/{node_id}")
def patch_node(node_id: int, body: NodePatch) -> dict:
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "node")
    cols = {k: v.strip() for k, v in body.model_dump().items() if v is not None and v.strip()}
    if "kind" in cols and cols["kind"] not in NODE_KINDS:
        raise HTTPException(400, f"kind must be one of {NODE_KINDS}")
    if cols:
        d.update("nodes", node_id, **cols)
        graphops.log_edit(d, n["book_id"], "node_edited", old_name=n["name"], name=cols.get("name", n["name"]), description=cols.get("description", n["description"]))
    return node_view(d, d.one("SELECT * FROM nodes WHERE id = ?", [node_id]))


@router.delete("/nodes/{node_id}")
def delete_node(node_id: int) -> dict:
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "node")
    d.update("nodes", node_id, status="deleted")
    d.run("UPDATE edges SET status = 'deleted' WHERE src = ? OR dst = ?", [node_id, node_id])
    d.run("UPDATE items SET status = 'retired' WHERE node_id = ? AND status = 'verified'", [node_id])
    graphops.log_edit(d, n["book_id"], "node_deleted", name=n["name"])
    return {"ok": True}


class MergeBody(BaseModel):
    into_id: int


@router.post("/nodes/{node_id}/merge")
def merge_node(node_id: int, body: MergeBody) -> dict:
    d = db()
    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "node")
    into = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [body.into_id]), "target node")
    if into["book_id"] != n["book_id"] or into["id"] == n["id"]:
        raise HTTPException(400, "choose a different node of the same book to merge into")
    graphops.merge_nodes(d, node_id, into["id"])
    # A merge can close a prerequisite cycle; break it rather than leave an invalid graph.
    rows = [dict(r) for r in d.all("SELECT id, src, dst, confidence FROM edges WHERE book_id = ? AND type = 'prerequisite' AND status = 'active'", [n["book_id"]])]
    for e in graphops.break_cycles(rows):
        d.update("edges", e["id"], status="deleted")
    graphops.log_edit(d, n["book_id"], "node_merged", name=n["name"], into_name=into["name"])
    return node_view(d, d.one("SELECT * FROM nodes WHERE id = ?", [into["id"]]))


class EdgeBody(BaseModel):
    src: int
    dst: int
    type: str


@router.post("/books/{book_id}/edges")
def add_edge(book_id: int, body: EdgeBody) -> dict:
    d = db()
    if body.type not in EDGE_TYPES:
        raise HTTPException(400, f"type must be one of {EDGE_TYPES}")
    for nid in (body.src, body.dst):
        n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [nid]), "node")
        if n["book_id"] != book_id:
            raise HTTPException(400, "both nodes must belong to this book")
    if body.src == body.dst:
        raise HTTPException(400, "an edge needs two different nodes")
    if body.type == "prerequisite" and graphops.would_create_cycle(graphops.prerequisite_pairs(d, book_id), body.src, body.dst):
        raise HTTPException(409, "That prerequisite would create a cycle.")
    existing = d.one("SELECT * FROM edges WHERE src = ? AND dst = ? AND type = ?", [body.src, body.dst, body.type])
    if existing:
        d.update("edges", existing["id"], status="active", origin="user", confidence=1.0)
        eid = existing["id"]
    else:
        eid = d.insert("edges", book_id=book_id, src=body.src, dst=body.dst, type=body.type, confidence=1.0, origin="user", rationale="added by the learner")
    graphops.log_edit(d, book_id, "edge_added", type=body.type, **_names(d, body.src, body.dst))
    return edge_view(d.one("SELECT * FROM edges WHERE id = ?", [eid]))


class EdgePatch(BaseModel):
    type: str | None = None
    reverse: bool | None = None


def _reverse_edge(d, e) -> bool:
    """Flip an edge in place. Returns False (and deletes it) if the flip is impossible."""
    others = [(a, b) for a, b in graphops.prerequisite_pairs(d, e["book_id"]) if (a, b) != (e["src"], e["dst"])]
    clash = d.one("SELECT id FROM edges WHERE src = ? AND dst = ? AND type = ? AND status = 'active'", [e["dst"], e["src"], e["type"]])
    if clash or (e["type"] == "prerequisite" and graphops.would_create_cycle(others, e["dst"], e["src"])):
        d.update("edges", e["id"], status="deleted")
        return False
    d.run("DELETE FROM edges WHERE src = ? AND dst = ? AND type = ? AND status = 'deleted'", [e["dst"], e["src"], e["type"]])
    d.run("UPDATE edges SET src = ?, dst = ?, origin = 'user' WHERE id = ?", [e["dst"], e["src"], e["id"]])
    return True


@router.patch("/edges/{edge_id}")
def patch_edge(edge_id: int, body: EdgePatch) -> dict:
    d = db()
    e = need(d.one("SELECT * FROM edges WHERE id = ? AND status = 'active'", [edge_id]), "edge")
    if body.type and body.type != e["type"]:
        if body.type not in EDGE_TYPES:
            raise HTTPException(400, f"type must be one of {EDGE_TYPES}")
        others = [(a, b) for a, b in graphops.prerequisite_pairs(d, e["book_id"]) if (a, b) != (e["src"], e["dst"])]
        if body.type == "prerequisite" and graphops.would_create_cycle(others, e["src"], e["dst"]):
            raise HTTPException(409, "As a prerequisite, this edge would create a cycle.")
        if d.one("SELECT id FROM edges WHERE src = ? AND dst = ? AND type = ? AND id != ?", [e["src"], e["dst"], body.type, edge_id]):
            raise HTTPException(409, "An edge of that type already links these nodes.")
        d.update("edges", edge_id, type=body.type, origin="user")
        graphops.log_edit(d, e["book_id"], "edge_retyped", old=e["type"], type=body.type, **_names(d, e["src"], e["dst"]))
        e = d.one("SELECT * FROM edges WHERE id = ?", [edge_id])
    if body.reverse:
        if not _reverse_edge(d, e):
            raise HTTPException(409, "Reversing this edge would create a cycle or duplicate another edge; it was removed instead.")
        graphops.log_edit(d, e["book_id"], "edge_reversed", type=e["type"], **_names(d, e["src"], e["dst"]))
    return edge_view(d.one("SELECT * FROM edges WHERE id = ?", [edge_id]))


@router.delete("/edges/{edge_id}")
def delete_edge(edge_id: int) -> dict:
    d = db()
    e = need(d.one("SELECT * FROM edges WHERE id = ? AND status = 'active'", [edge_id]), "edge")
    d.update("edges", edge_id, status="deleted")
    graphops.log_edit(d, e["book_id"], "edge_deleted", type=e["type"], **_names(d, e["src"], e["dst"]))
    return {"ok": True}


# ---------------------------------------------------------------- review (Stage 1 measure: graph precision)


def _top_up_review(d, book_id: int) -> None:
    have = d.val("SELECT COUNT(*) FROM edges WHERE book_id = ? AND review_sample = 1", [book_id], 0)
    if have >= REVIEW_TARGET:
        return
    cands = [r["id"] for r in d.all("SELECT id FROM edges WHERE book_id = ? AND review_sample = 0 AND status = 'active' AND origin = 'model' ORDER BY id", [book_id])]
    random.Random(f"review-{book_id}-{have}").shuffle(cands)
    for i in cands[: REVIEW_TARGET - have]:
        d.run("UPDATE edges SET review_sample = 1 WHERE id = ?", [i])


def _review_stats(d, book_id: int) -> dict:
    # One verdict per edge: the latest.
    rows = d.all(
        """SELECT r.verdict FROM edge_reviews r JOIN edges e ON e.id = r.edge_id
           WHERE e.book_id = ? AND r.id = (SELECT MAX(id) FROM edge_reviews WHERE edge_id = r.edge_id)""",
        [book_id],
    )
    by: dict[str, int] = {}
    for r in rows:
        by[r["verdict"]] = by.get(r["verdict"], 0) + 1
    n = len(rows)
    correct = by.get("correct", 0)
    lo, hi = wilson(correct, n)
    return {"target": REVIEW_TARGET, "reviewed": n, "correct": correct, "precision": correct / n if n else None, "ci_low": lo, "ci_high": hi, "by_verdict": by}


@router.get("/books/{book_id}/graph/review/next")
def review_next(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    _top_up_review(d, book_id)
    e = d.one(
        """SELECT e.* FROM edges e WHERE e.book_id = ? AND e.review_sample = 1 AND e.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM edge_reviews r WHERE r.edge_id = e.id) ORDER BY e.id LIMIT 1""",
        [book_id],
    )
    stats = _review_stats(d, book_id)
    if e is None:
        return {"edge": None, "src": None, "dst": None, "stats": stats}
    return {"edge": edge_view(e), "src": node_detail(d, e["src"]), "dst": node_detail(d, e["dst"]), "stats": stats}


class ReviewBody(BaseModel):
    verdict: str
    note: str | None = None


@router.post("/edges/{edge_id}/review")
def review_edge(edge_id: int, body: ReviewBody) -> dict:
    d = db()
    e = need(d.one("SELECT * FROM edges WHERE id = ?", [edge_id]), "edge")
    if body.verdict not in ("correct", "wrong", "wrong_direction", "wrong_type"):
        raise HTTPException(400, "verdict must be correct, wrong, wrong_direction or wrong_type")
    d.insert("edge_reviews", edge_id=edge_id, verdict=body.verdict, note=body.note, ts=now_iso())
    if e["status"] == "active":
        names = _names(d, e["src"], e["dst"])
        if body.verdict == "wrong":
            d.update("edges", edge_id, status="deleted")
            graphops.log_edit(d, e["book_id"], "edge_deleted", type=e["type"], **names)
        elif body.verdict == "wrong_direction":
            _reverse_edge(d, e)
            graphops.log_edit(d, e["book_id"], "edge_reversed", type=e["type"], **names)
    return _review_stats(d, e["book_id"])


@router.get("/books/{book_id}/graph/review/stats")
def review_stats(book_id: int) -> dict:
    return _review_stats(db(), book_id)


# ---------------------------------------------------------------- adaptive diagnostic


class DiagStart(BaseModel):
    time_budget_min: float | None = None
    max_items: int | None = None
    chapter_ids: list[int] | None = None  # a top-up over these chapters only


@router.post("/books/{book_id}/diagnostic")
def diagnostic_start(book_id: int, body: DiagStart | None = None) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    body = body or DiagStart()
    try:
        run_id = diag.start_run(d, book_id, body.time_budget_min, body.max_items, body.chapter_ids or None)
    except diag.DiagnosticError as e:
        raise HTTPException(e.status, str(e)) from None
    return diag.progress(d, run_id)


@router.get("/books/{book_id}/diagnostic/latest")
def diagnostic_latest(book_id: int) -> dict | None:
    d = db()
    run_id = diag.latest_run_id(d, book_id)
    return diag.progress(d, run_id) if run_id else None


@router.get("/diagnostic/{run_id}/next")
def diagnostic_next(run_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM diagnostic_runs WHERE id = ?", [run_id]), "diagnostic run")
    try:
        return diag.next_item(d, run_id)
    except diag.DiagnosticError as e:
        raise HTTPException(e.status, str(e)) from None


class DiagAnswer(BaseModel):
    item_id: int
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    dont_know: bool = False
    confidence: int = 2
    latency_ms: int = 0


@router.post("/diagnostic/{run_id}/answer")
def diagnostic_answer(run_id: int, body: DiagAnswer) -> dict:
    d = db()
    need(d.one("SELECT id FROM diagnostic_runs WHERE id = ?", [run_id]), "diagnostic run")
    try:
        diag.record_answer(d, run_id, body.item_id, body.text, body.choice_index, body.dont_know, body.confidence, body.latency_ms, body.graph)
    except diag.DiagnosticError as e:
        raise HTTPException(e.status, str(e)) from None
    return {"progress": diag.progress(d, run_id)}


@router.post("/diagnostic/{run_id}/finish")
def diagnostic_finish(run_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM diagnostic_runs WHERE id = ?", [run_id]), "diagnostic run")
    try:
        check_id = diag.finish_run(d, run_id)
    except diag.DiagnosticError as e:
        raise HTTPException(e.status, str(e)) from None
    return {"progress": diag.progress(d, run_id), "check_test_id": check_id}
