"""Sealed tests, and the self-experiment (experiment.py)."""

from __future__ import annotations

import random

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..learner import model as lm
from ..util import jdump, jload, now_iso
from .common import db, grade_lenient, item_view, need, sealed_test_view

router = APIRouter(prefix="/api")

AUDIT_TARGET = 50

# ---------------------------------------------------------------- sealed tests


@router.get("/sealed-tests")
def list_tests() -> list[dict]:
    d = db()
    # A cumulative exam (a kind of test no longer offered) is left out, taken or not.
    return [sealed_test_view(d, t) for t in d.all("SELECT * FROM sealed_tests WHERE kind != 'cumulative' ORDER BY (taken_at IS NOT NULL), COALESCE(available_at, '9999'), id")]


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


# ---------------------------------------------------------------- the self-experiment (experiment.py)


class ExperimentBody(BaseModel):
    name: str = "Self-experiment"
    pairs: list[list[int]]


def _exp(d, experiment_id: int):
    return need(d.one("SELECT * FROM experiments WHERE id = ?", [experiment_id]), "experiment")


@router.get("/experiments")
def list_experiments() -> list[dict]:
    """Every experiment, of every book, newest first: one line each (experiment.brief)."""
    from .. import experiment as ex

    d = db()
    return [ex.brief(d, e) for e in d.all("SELECT * FROM experiments ORDER BY id DESC")]


@router.get("/books/{book_id}/experiment")
def book_experiment(book_id: int) -> dict:
    """The book's experiment page: {book_id, book_title, mode, current: its draft or running
    experiment or null, past: those withdrawn, chapters: [{id, number, title, problem}] (problem:
    why a chapter cannot join one, or null)}."""
    from .. import experiment as ex

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return ex.book_view(d, book_id)


@router.post("/books/{book_id}/experiment")
def create_experiment(book_id: int, body: ExperimentBody) -> dict:
    from .. import experiment as ex

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    try:
        eid = ex.create(d, book_id, body.name, body.pairs)
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from None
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
        raise HTTPException(409, "A registered experiment cannot be deleted: its record is the point. Withdraw it instead.")
    d.run("DELETE FROM experiments WHERE id = ?", [experiment_id])
    return {"ok": True}


@router.post("/experiments/{experiment_id}/register")
async def register_experiment(experiment_id: int, request: Request) -> dict:
    """Freeze the pre-registration, randomise each pair, and start the job that prepares what
    the chapters need, the same for both arms: text, concepts, sections, and unseen tests at
    +1, +7 and +28 days (pipeline/build.py::run_experiment_job)."""
    from .. import experiment as ex
    from ..jobs import create_job

    d = db()
    exp = _exp(d, experiment_id)
    try:
        ex.register(d, experiment_id)
    except ValueError as e:
        raise HTTPException(409, str(e)) from None
    jid = create_job(d, "experiment", exp["book_id"], experiment_id=experiment_id)
    request.app.state.runner.start(jid)
    return {**ex.view(d, _exp(d, experiment_id)), "job_ids": [jid]}


@router.post("/experiments/{experiment_id}/withdraw")
def withdraw_experiment(experiment_id: int, request: Request) -> dict:
    """Withdraw a registered experiment (experiment.withdraw): it stays as the record, its tests
    not taken are deleted but for each chapter's ordinary one, and its chapters are ordinary
    again. Idempotent. A job still preparing it stops."""
    from .. import experiment as ex

    d = db()
    exp = _exp(d, experiment_id)
    if exp["status"] == "draft":
        raise HTTPException(409, "A draft is not withdrawn: delete it instead.")
    for j in d.all("SELECT id FROM jobs WHERE kind = 'experiment' AND status IN ('queued', 'running', 'paused') AND json_extract(params, '$.experiment_id') = ?", [experiment_id]):
        request.app.state.runner.cancel(j["id"])
    ex.withdraw(d, experiment_id)
    return ex.view(d, _exp(d, experiment_id))


@router.get("/experiments/{experiment_id}")
def get_experiment(experiment_id: int) -> dict:
    from .. import experiment as ex

    d = db()
    return ex.view(d, _exp(d, experiment_id))
