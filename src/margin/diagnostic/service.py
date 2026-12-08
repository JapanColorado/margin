"""The adaptive diagnostic as a service: start a run, pick the next question, record an
answer, finish (write mastery estimates to the graph and create the accuracy check).

A run either covers the whole book or, as a top-up, only some chapters (`chapter_ids`): the
chapters prepared after the quiz was taken. Either way the model spans the whole graph, so
prerequisites inform the estimates; a top-up also replays what earlier finished runs learned,
and it asks, and writes estimates, only within its chapters, so it never overwrites the
placement of other chapters with weaker inference. Chapters of the self-experiment are never
asked about or written to (see scope.py).

The model for a run lives in memory; it is rebuilt from the stored answers if the server
restarts, so a run survives restarts.
"""

from __future__ import annotations

import random

import numpy as np

from ..api.common import grade_lenient, item_view
from ..config import get_settings
from ..db import DB
from ..grading import graph_n_options
from ..util import jdump, jload, now, now_iso, parse_iso
from . import scope
from .model import Candidate, DiagnosticModel, likelihoods, state_of

# Stop asking when the best available question is expected to remove less than this many
# bits of uncertainty about the run's concepts.
MIN_GAIN_BITS = 0.35
CHECK_SIZE = 15

_models: dict[int, DiagnosticModel] = {}


class DiagnosticError(RuntimeError):
    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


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
    return _kind_opts(row)


def _kind_opts(row) -> tuple[str, int]:
    """(kind, number of options) as the placement model reads an item: a graph item is a choice
    among the marks of its figure."""
    p = jload(row["payload"], {})
    if row["kind"] == "graph":
        return "choice", graph_n_options(p)
    return row["kind"], len(p.get("options_md") or []) or 4


def run_chapters(db: DB, run) -> list[int]:
    """The chapters this run asks about and places: a top-up's own chapters, or every chapter
    the placement quiz may cover."""
    scoped = jload(run["chapter_ids"], None)
    allowed = set(scope.eligible_chapter_ids(db, run["book_id"]))
    if scoped:
        return [c for c in scoped if c in allowed]
    return [c for c in scope.eligible_chapter_ids(db, run["book_id"])]


def _scope_nodes(db: DB, run) -> set[int]:
    """The concepts the run places. A top-up or a check after Mark read leaves out those its
    chapters' answers have shown already (practised, answered in the Reader, marked not known):
    the quiz would not change them (`finish_run`), so it asks nothing about them."""
    chs = run_chapters(db, run)
    if not chs:
        return set()
    marks = ",".join("?" for _ in chs)
    shown = (
        f"AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = nodes.id AND e.source NOT IN {scope.EVIDENCE_SQL})" if jload(run["chapter_ids"], None) else ""
    )
    return {r["id"] for r in db.all(f"SELECT id FROM nodes WHERE status = 'active' AND chapter_id IN ({marks}) {shown}", chs)}


def _observe_response(db: DB, m: DiagnosticModel, r) -> None:
    kind, n_opts = _item_meta(db, r["item_id"])
    m.observe(r["node_id"], *likelihoods(kind, bool(r["correct"]), r["confidence"], bool(r["dont_know"]), n_opts))


def _model(db: DB, run) -> DiagnosticModel:
    m = _models.get(run["id"])
    if m is None:
        ids, edges, groups = _graph(db, run["book_id"])
        m = DiagnosticModel(ids, edges, groups=groups, seed=run["seed"])
        evidence = False
        if jload(run["chapter_ids"], None):
            # A top-up starts from what earlier finished runs found: the latest answer per concept.
            earlier: dict[int, object] = {}
            for r in db.all(
                """SELECT r.* FROM diagnostic_responses r JOIN diagnostic_runs d ON d.id = r.run_id
                   WHERE d.book_id = ? AND d.status = 'finished' AND d.id < ? ORDER BY r.id""",
                [run["book_id"], run["id"]],
            ):
                earlier[r["node_id"]] = r
            for r in earlier.values():
                _observe_response(db, m, r)
            evidence = bool(earlier)
        responses = db.all("SELECT * FROM diagnostic_responses WHERE run_id = ? ORDER BY id", [run["id"]])
        for r in responses:
            _observe_response(db, m, r)
        if responses or evidence or m.llr.any():
            m.run(sweeps=60, keep=10)
        m.focus = np.array(sorted(m.index[n] for n in _scope_nodes(db, run) if n in m.index), dtype=int)
        _models[run["id"]] = m
        if len(_models) > 8:  # keep the cache small
            _models.pop(next(iter(_models)))
    return m


# ---------------------------------------------------------------- run lifecycle


def _items_in(db: DB, book_id: int, chapter_ids: list[int]) -> int:
    if not chapter_ids:
        return 0
    marks = ",".join("?" for _ in chapter_ids)
    return db.val(
        f"""SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id
            WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active' AND n.chapter_id IN ({marks})""",
        [book_id, *chapter_ids],
        0,
    )


def _chapter_name(ch) -> str:
    return f"Chapter {ch['number']}" if ch["number"] is not None else f"“{ch['title']}”"


def start_run(db: DB, book_id: int, time_budget_min: float | None, max_items: int | None, chapter_ids: list[int] | None = None) -> int:
    s = get_settings()
    scoped: list[int] | None = None
    if chapter_ids:
        excluded = scope.excluded_chapters(db, book_id)
        scoped = []
        for cid in dict.fromkeys(int(c) for c in chapter_ids):
            ch = db.one("SELECT * FROM chapters WHERE id = ?", [cid])
            if ch is None or ch["book_id"] != book_id:
                raise DiagnosticError(f"Chapter {cid} is not in this book.", 400)
            why = excluded.get(cid)
            if why == "experiment":
                raise DiagnosticError(f"{_chapter_name(ch)} is part of your experiment, so it is not in the placement quiz while the experiment runs.")
            if why == "matter":
                raise DiagnosticError(f"{_chapter_name(ch)} is not a chapter to study, so it has no placement questions.")
            scoped.append(cid)
        if _items_in(db, book_id, scoped) == 0:
            raise DiagnosticError("These chapters have no placement questions yet. They are written when a chapter is prepared.")
        # A top-up or a check after Mark read is short: a few questions a chapter.
        max_items = max_items or min(s.diag_max_items, scope.CHECK_ITEMS_PER_CHAPTER * len(scoped))
    elif _items_in(db, book_id, scope.eligible_chapter_ids(db, book_id)) == 0:
        raise DiagnosticError("This book has no placement questions yet. They are written when a chapter is prepared.")
    # One quiz at a time per book: starting again sets aside the one in progress.
    for old in db.all("SELECT * FROM diagnostic_runs WHERE book_id = ? AND status = 'running'", [book_id]):
        abandon_run(db, old["id"])
    sid = db.insert("sessions", kind="diagnostic", book_id=book_id, started_at=now_iso())
    run_id = db.insert(
        "diagnostic_runs",
        book_id=book_id,
        session_id=sid,
        time_budget_seconds=60.0 * (time_budget_min or s.diag_time_budget_min),
        max_items=max_items or s.diag_max_items,
        seed=random.randrange(1, 2**31),
        started_at=now_iso(),
        chapter_ids=jdump(sorted(scoped, key=lambda c: db.val("SELECT ord FROM chapters WHERE id = ?", [c], 0))) if scoped else None,
    )
    db.update("sessions", sid, ref_id=run_id)
    return run_id


def abandon_run(db: DB, run_id: int) -> None:
    """Set a running quiz aside without writing any estimate; its session is closed."""
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run is None or run["status"] != "running":
        return
    end = now_iso()
    db.update("diagnostic_runs", run_id, status="abandoned", finished_at=end, current_item_id=None)
    if run["session_id"]:
        db.update("sessions", run["session_id"], ended_at=end, active_seconds=_elapsed(run))
    _models.pop(run_id, None)


def _elapsed(run) -> float:
    end = parse_iso(run["finished_at"]) if run["finished_at"] else now()
    return max(0.0, (end - parse_iso(run["started_at"])).total_seconds())


def _counts(marg: dict[int, float]) -> dict[str, int]:
    out = {"unknown": 0, "cleared": 0, "borderline": 0, "not_mastered": 0}
    for p in marg.values():
        out[state_of(p)] += 1
    return out


def _candidates(db: DB, run) -> list[tuple[Candidate, int]]:
    """(candidate, item_id) for every concept in the run's chapters that has an unused placement item."""
    chs = run_chapters(db, run)
    if not chs:
        return []
    asked = {r["node_id"] for r in db.all("SELECT node_id FROM diagnostic_responses WHERE run_id = ?", [run["id"]])}
    placing = _scope_nodes(db, run)
    marks = ",".join("?" for _ in chs)
    rows = db.all(
        f"""SELECT i.id, i.node_id, i.kind, i.payload FROM items i JOIN nodes n ON n.id = i.node_id
            WHERE i.book_id = ? AND i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active' AND n.chapter_id IN ({marks})
            ORDER BY i.id""",
        [run["book_id"], *chs],
    )
    out, seen = [], set()
    for r in rows:
        if r["node_id"] in asked or r["node_id"] in seen or r["node_id"] not in placing:
            continue
        seen.add(r["node_id"])
        out.append((Candidate(r["node_id"], *_kind_opts(r)), r["id"]))
    return out


def _best(db: DB, run, m: DiagnosticModel) -> tuple[int | None, float, int]:
    """(item id of the most informative question, its gain in bits, number of worthwhile questions left)."""
    cands = [(c, i) for c, i in _candidates(db, run) if c.node_id in m.index]
    if not cands:
        return None, 0.0, 0
    gains = m.expected_gain([c for c, _ in cands])
    k = int(np.argmax(gains))
    return cands[k][1], float(gains[k]), int((gains >= MIN_GAIN_BITS).sum())


def _in_scope(db: DB, run, marg: dict[int, float]) -> dict[int, float]:
    keep = _scope_nodes(db, run)
    return {n: p for n, p in marg.items() if n in keep}


def progress(db: DB, run_id: int) -> dict:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    n_answered = db.val("SELECT COUNT(*) FROM diagnostic_responses WHERE run_id = ?", [run_id], 0)
    summary = jload(run["summary"], {}) if run["status"] == "finished" else {}
    if run["status"] == "finished":
        counts = summary.get("counts") or _counts({})
        remaining = 0
    elif run["status"] == "running":
        m = _model(db, run)
        counts = _counts(_in_scope(db, run, m.marginal_map()))
        _, _, worthwhile = _best(db, run, m)
        remaining = max(0, min(worthwhile, run["max_items"] - n_answered))
    else:  # abandoned: set aside when another quiz was started; it placed nothing
        counts = _counts({})
        remaining = 0
    return {
        "run_id": run_id,
        "status": run["status"],
        "n_answered": n_answered,
        "elapsed_seconds": round(_elapsed(run), 1),
        "time_budget_seconds": run["time_budget_seconds"],
        "max_items": run["max_items"],
        "counts": counts,
        "expected_remaining": remaining,
        "chapter_ids": jload(run["chapter_ids"], None),
        "covered_chapter_ids": summary.get("covered_chapter_ids") if run["status"] == "finished" else None,
        "n_not_taught": summary.get("n_not_taught") if run["status"] == "finished" else None,
    }


def latest_run_id(db: DB, book_id: int) -> int | None:
    """The quiz to show on the book's quiz page: the newest one that was not set aside."""
    return db.val("SELECT id FROM diagnostic_runs WHERE book_id = ? AND status != 'abandoned' ORDER BY id DESC LIMIT 1", [book_id])


def _require_running(run) -> None:
    if run["status"] == "abandoned":
        raise DiagnosticError("This placement quiz was set aside when a new one was started.")
    if run["status"] == "finished":
        raise DiagnosticError("This placement quiz is already finished.")


def next_item(db: DB, run_id: int) -> dict:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run["status"] == "finished":
        return {"done": True, "item": None, "progress": progress(db, run_id)}
    _require_running(run)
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


def record_answer(
    db: DB, run_id: int, item_id: int, text: str | None, choice_index: int | None, dont_know: bool, confidence: int, latency_ms: int, graph: dict | None = None
) -> None:
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    _require_running(run)
    if run["current_item_id"] != item_id:
        raise DiagnosticError("That is not the current question.")
    row = db.one("SELECT * FROM items WHERE id = ?", [item_id])
    g = {"correct": False, "value": None, "choice_index": None} if dont_know else grade_lenient(row, text, choice_index, graph)
    conf = confidence if confidence in (1, 2, 3) else 2
    db.insert(
        "diagnostic_responses",
        run_id=run_id, node_id=row["node_id"], item_id=item_id, correct=int(g["correct"]), dont_know=int(dont_know),
        confidence=conf, latency_ms=latency_ms, ts=now_iso(),
    )
    db.insert(
        "attempts",
        session_id=run["session_id"], item_id=item_id, phase="diagnostic", response=jdump(graph) if row["kind"] == "graph" and graph else text, value=g["value"], choice_index=g["choice_index"],
        exact=row["exact"], correct=int(g["correct"]), confidence=conf, latency_ms=latency_ms, ts=now_iso(),
    )
    db.update("diagnostic_runs", run_id, current_item_id=None)
    m = _model(db, run)
    kind, n_opts = _item_meta(db, item_id)
    m.observe(row["node_id"], *likelihoods(kind, g["correct"], conf, dont_know, n_opts))
    m.run(sweeps=30, keep=10)


def finish_run(db: DB, run_id: int) -> int | None:
    """Write the estimates to the graph and create the 'diagnostic check' quiz: sealed items
    on a sample of cleared nodes, to measure whether clearing can be trusted. Only the run's
    own concepts are written (a top-up's chapters, or every chapter the quiz may cover)."""
    run = db.one("SELECT * FROM diagnostic_runs WHERE id = ?", [run_id])
    if run["status"] == "finished":
        return jload(run["summary"], {}).get("check_test_id")
    _require_running(run)
    m = _model(db, run)
    marg = _in_scope(db, run, m.marginal_map())
    from ..learner import model as lm

    studied = {r["node_id"] for r in db.all(f"SELECT DISTINCT node_id FROM learner_events WHERE book_id = ? AND source NOT IN {scope.NOT_STUDY_SQL}", [run["book_id"]])}
    # A concept the learner marked as not known keeps that mark: their word outranks the quiz.
    studied |= {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM learner_events WHERE book_id = ? AND source = 'unknown'", [run["book_id"]])}
    placed = {nid: p for nid, p in marg.items() if nid not in studied}
    with db.tx() as con:
        con.executemany("UPDATE nodes SET p_mastery = ?, mastery_source = 'diagnostic' WHERE id = ?", [(round(p, 4), nid) for nid, p in placed.items()])
    lm.apply_diagnostic(db, run["book_id"], placed)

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
    with_items = scope.chapters_with_items(db, run["book_id"])
    summary = {
        "counts": _counts(marg),
        "n_answered": len(tested),
        "n_cleared_by_inference": len(inferred),
        "n_cleared_directly": len(direct),
        "check_test_id": check_id,
        # Concepts the Reader will not teach: placed at the quiz's "known" or above
        # (learner.model.PLACED_LEARNED). One placed from 0.5 up to that gets a two-question
        # check first; below 0.5 it is taught.
        "n_not_taught": sum(1 for p in placed.values() if lm.clip(p) >= lm.PLACED_LEARNED),
        "chapter_ids": jload(run["chapter_ids"], None),
        "covered_chapter_ids": [c for c in run_chapters(db, run) if c in with_items],
    }
    db.update("diagnostic_runs", run_id, status="finished", finished_at=now_iso(), summary=jdump(summary), current_item_id=None)
    if run["session_id"]:
        db.update("sessions", run["session_id"], ended_at=now_iso(), active_seconds=_elapsed(run))
    _models.pop(run_id, None)
    return check_id
