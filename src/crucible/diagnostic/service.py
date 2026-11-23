"""The adaptive diagnostic as a service: start a run, pick the next question, record an
answer, finish (write mastery estimates to the graph and create the accuracy check).

The model for a run lives in memory; it is rebuilt from the stored answers if the server
restarts, so a run survives restarts.
"""

from __future__ import annotations

import random

import numpy as np

from ..api.common import grade_lenient, item_view
from ..config import get_settings
from ..db import DB
from ..util import jdump, jload, now, now_iso, parse_iso
from .model import Candidate, DiagnosticModel, likelihoods, state_of

# Stop asking when the best available question is expected to remove less than this many
# bits of uncertainty about the whole graph.
MIN_GAIN_BITS = 0.35
CHECK_SIZE = 15

_models: dict[int, DiagnosticModel] = {}


class DiagnosticError(RuntimeError):
    pass


# ---------------------------------------------------------------- model construction


def _graph(db: DB, book_id: int) -> tuple[list[int], list[tuple[int, int]], dict[int, int]]:
    nodes = db.all(
        """SELECT n.id, n.chapter_id FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' ORDER BY c.ord, n.ord""",
        [book_id],
    )
    ids = [n["id"] for n in nodes]
    keep = set(ids)
    edges = [
        (e["src"], e["dst"])
        for e in db.all("SELECT src, dst FROM edges WHERE book_id = ? AND type = 'prerequisite' AND status = 'active'", [book_id])
        if e["src"] in keep and e["dst"] in keep
    ]
    return ids, edges, {n["id"]: n["chapter_id"] for n in nodes}


def _item_meta(db: DB, item_id: int) -> tuple[str, int]:
    row = db.one("SELECT kind, payload FROM items WHERE id = ?", [item_id])
    n_opts = len(jload(row["payload"], {}).get("options_md") or []) or 4
    return row["kind"], n_opts


def _model(db: DB, run) -> DiagnosticModel:
    m = _models.get(run["id"])
    if m is None:
        ids, edges, groups = _graph(db, run["book_id"])
        m = DiagnosticModel(ids, edges, groups=groups, seed=run["seed"])
        # What the learner's profile suggests enters as weak evidence per node: at most the
        # log-odds of 0.6 in favour (chat history is not a test), a little more against.
        for r in db.all("SELECT p.node_id, p.prior FROM node_priors p JOIN nodes n ON n.id = p.node_id WHERE n.book_id = ?", [run["book_id"]]):
            prior = min(0.6, max(0.05, float(r["prior"])))
            m.observe(r["node_id"], prior, 1 - prior) if prior >= 0.5 else m.observe(r["node_id"], max(prior, 0.3), 1 - max(prior, 0.3))
        responses = db.all("SELECT * FROM diagnostic_responses WHERE run_id = ? ORDER BY id", [run["id"]])
        for r in responses:
            kind, n_opts = _item_meta(db, r["item_id"])
            m.observe(r["node_id"], *likelihoods(kind, bool(r["correct"]), r["confidence"], bool(r["dont_know"]), n_opts))
        if responses or m.llr.any():
            m.run(sweeps=60, keep=10)
        _models[run["id"]] = m
        if len(_models) > 8:  # keep the cache small
            _models.pop(next(iter(_models)))
    return m


# ---------------------------------------------------------------- run lifecycle


def start_run(db: DB, book_id: int, time_budget_min: float | None, max_items: int | None) -> int:
    s = get_settings()
    n_items = db.val("SELECT COUNT(*) FROM items WHERE book_id = ? AND role = 'diagnostic' AND status = 'verified'", [book_id], 0)
    if n_items == 0:
        raise DiagnosticError("This book has no placement items yet. Build the knowledge graph, then the diagnostic bank.")
    sid = db.insert("sessions", kind="diagnostic", book_id=book_id, started_at=now_iso())
    run_id = db.insert(
        "diagnostic_runs",
        book_id=book_id,
        session_id=sid,
        time_budget_seconds=60.0 * (time_budget_min or s.diag_time_budget_min),
        max_items=max_items or s.diag_max_items,
        seed=random.randrange(1, 2**31),
        started_at=now_iso(),
    )
    db.update("sessions", sid, ref_id=run_id)
    return run_id


def _elapsed(run) -> float:
    end = parse_iso(run["finished_at"]) if run["finished_at"] else now()
    return max(0.0, (end - parse_iso(run["started_at"])).total_seconds())


def _counts(marg: dict[int, float]) -> dict[str, int]:
    out = {"unknown": 0, "cleared": 0, "borderline": 0, "not_mastered": 0}
    for p in marg.values():
        out[state_of(p)] += 1
    return out


def _candidates(db: DB, run) -> list[tuple[Candidate, int]]:
    """(candidate, item_id) for every node that has an unused placement item."""
    asked = {r["node_id"] for r in db.all("SELECT node_id FROM diagnostic_responses WHERE run_id = ?", [run["id"]])}
    rows = db.all(
        """SELECT i.id, i.node_id, i.kind, i.payload FROM items i JOIN nodes n ON n.id = i.node_id
           WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active' ORDER BY i.id""",
        [run["book_id"]],
    )
    out, seen = [], set()
    for r in rows:
        if r["node_id"] in asked or r["node_id"] in seen:
            continue
        seen.add(r["node_id"])
        n_opts = len(jload(r["payload"], {}).get("options_md") or []) or 4
        out.append((Candidate(r["node_id"], r["kind"], n_opts), r["id"]))
    return out


def _best(db: DB, run, m: DiagnosticModel) -> tuple[int | None, float, int]:
    """(item id of the most informative question, its gain in bits, number of worthwhile questions left)."""
    cands = [(c, i) for c, i in _candidates(db, run) if c.node_id in m.index]
    if not cands:
        return None, 0.0, 0
    gains = m.expected_gain([c for c, _ in cands])
    k = int(np.argmax(gains))
    return cands[k][1], float(gains[k]), int((gains >= MIN_GAIN_BITS).sum())


def progress(db: DB, run_id: int) -> dict:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    n_answered = db.val("SELECT COUNT(*) FROM diagnostic_responses WHERE run_id = ?", [run_id], 0)
    if run["status"] == "finished":
        summary = jload(run["summary"], {})
        counts = summary.get("counts") or _counts({})
        remaining = 0
    else:
        m = _model(db, run)
        counts = _counts(m.marginal_map())
        _, _, worthwhile = _best(db, run, m)
        remaining = max(0, min(worthwhile, run["max_items"] - n_answered))
    return {
        "run_id": run_id,
        "status": run["status"],
        "n_answered": n_answered,
        "elapsed_seconds": round(_elapsed(run), 1),
        "time_budget_seconds": run["time_budget_seconds"],
        "max_items": run["max_items"],
        "counts": counts,
        "expected_remaining": remaining,
    }


def next_item(db: DB, run_id: int) -> dict:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run["status"] == "finished":
        return {"done": True, "item": None, "progress": progress(db, run_id)}
    # A question already handed out stays the current one until it is answered (page reloads).
    if run["current_item_id"]:
        row = db.one("SELECT * FROM items WHERE id = ?", [run["current_item_id"]])
        if row is not None and row["status"] == "verified":
            return {"done": False, "item": item_view(row), "progress": progress(db, run_id)}
    n_answered = db.val("SELECT COUNT(*) FROM diagnostic_responses WHERE run_id = ?", [run_id], 0)
    m = _model(db, run)
    item_id, gain, _ = _best(db, run, m)
    out_of_budget = n_answered >= run["max_items"] or _elapsed(run) >= run["time_budget_seconds"]
    if item_id is None or gain < MIN_GAIN_BITS or out_of_budget:
        return {"done": True, "item": None, "progress": progress(db, run_id)}
    db.update("diagnostic_runs", run_id, current_item_id=item_id)
    return {"done": False, "item": item_view(db.one("SELECT * FROM items WHERE id = ?", [item_id])), "progress": progress(db, run_id)}


def record_answer(db: DB, run_id: int, item_id: int, text: str | None, choice_index: int | None, dont_know: bool, confidence: int, latency_ms: int) -> None:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run["status"] == "finished":
        raise DiagnosticError("This diagnostic is already finished.")
    if run["current_item_id"] != item_id:
        raise DiagnosticError("That is not the current question.")
    row = db.one("SELECT * FROM items WHERE id = ?", [item_id])
    g = {"correct": False, "value": None, "choice_index": None} if dont_know else grade_lenient(row, text, choice_index)
    conf = confidence if confidence in (1, 2, 3) else 2
    db.insert(
        "diagnostic_responses",
        run_id=run_id, node_id=row["node_id"], item_id=item_id, correct=int(g["correct"]), dont_know=int(dont_know),
        confidence=conf, latency_ms=latency_ms, ts=now_iso(),
    )
    db.insert(
        "attempts",
        session_id=run["session_id"], item_id=item_id, phase="diagnostic", response=text, value=g["value"], choice_index=g["choice_index"],
        exact=row["exact"], correct=int(g["correct"]), confidence=conf, latency_ms=latency_ms, ts=now_iso(),
    )
    db.update("diagnostic_runs", run_id, current_item_id=None)
    m = _model(db, run)
    kind, n_opts = _item_meta(db, item_id)
    m.observe(row["node_id"], *likelihoods(kind, g["correct"], conf, dont_know, n_opts))
    m.run(sweeps=30, keep=10)


def finish_run(db: DB, run_id: int) -> int | None:
    """Write the estimates to the graph and create the 'diagnostic check' quiz: sealed items
    on a sample of cleared nodes, to measure whether clearing can be trusted."""
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run["status"] == "finished":
        return jload(run["summary"], {}).get("check_test_id")
    m = _model(db, run)
    marg = m.marginal_map()
    from ..learner import model as lm

    studied = {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM learner_events WHERE book_id = ? AND source NOT IN ('diagnostic', 'prior', 'sealed')", [run["book_id"]])}
    with db.tx() as con:
        con.executemany(
            "UPDATE nodes SET p_mastery = ?, mastery_source = 'diagnostic' WHERE id = ?",
            [(round(p, 4), nid) for nid, p in marg.items() if nid not in studied],
        )
    lm.apply_diagnostic(db, run["book_id"], marg)

    tested = {r["node_id"] for r in db.all("SELECT node_id FROM diagnostic_responses WHERE run_id = ?", [run_id])}
    cleared = [nid for nid, p in marg.items() if state_of(p) == "cleared"]
    # Prefer nodes cleared by inference rather than by a direct answer: those test the model.
    rnd = random.Random(run["seed"])
    inferred = [n for n in cleared if n not in tested]
    direct = [n for n in cleared if n in tested]
    rnd.shuffle(inferred)
    rnd.shuffle(direct)
    check_items: list[int] = []
    for nid in inferred + direct:
        it = db.one("SELECT id FROM items WHERE node_id = ? AND role = 'sealed_check' AND status = 'verified' ORDER BY id LIMIT 1", [nid])
        if it:
            check_items.append(it["id"])
        if len(check_items) >= CHECK_SIZE:
            break
    check_id = None
    if check_items:
        check_id = db.insert(
            "sealed_tests", kind="diagnostic_check", book_id=run["book_id"], label="diagnostic check", delay_days=0,
            item_ids=jdump(check_items), available_at=now_iso(),
        )
    summary = {
        "counts": _counts(marg),
        "n_answered": len(tested),
        "n_cleared_by_inference": len(inferred),
        "n_cleared_directly": len(direct),
        "check_test_id": check_id,
    }
    db.update("diagnostic_runs", run_id, status="finished", finished_at=now_iso(), summary=jdump(summary), current_item_id=None)
    if run["session_id"]:
        db.update("sessions", run["session_id"], ended_at=now_iso(), active_seconds=_elapsed(run))
    _models.pop(run_id, None)
    return check_id
