"""The Reader: the book's own text in sittings, with stops to answer (pipeline/reader.py).

The rule that nothing is given away before an attempt holds here too: the blocks a `predict`
stop keeps back, and the working of a faded problem's step, are left out of a unit's view
until that question has been answered (or passed with "I have no idea", which is an answer).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel

from ..db import get_db as db
from ..grading import is_correct
from ..learner import model as lm
from ..learner import reading
from ..pipeline import reader
from ..util import jdump, jload, now_iso
from .common import grade, graph_reveal, item_view, need, option_order

router = APIRouter(prefix="/api")


# ---------------------------------------------------------------------- views


def _last_attempt(d, item_id: int):
    return d.one("SELECT * FROM attempts WHERE item_id = ? AND phase = 'answer' ORDER BY id DESC LIMIT 1", [item_id])


def note_for(row, att) -> str | None:
    """Why this particular answer is wrong, when it is one the author foresaw. A learner who
    answered something else (or passed) is told nothing about what they 'must have thought'."""
    p = jload(row["payload"], {})
    if att["correct"]:
        return None
    for m in p.get("mistakes") or []:
        if row["kind"] == "choice" and att["choice_index"] is not None and m.get("option") == att["choice_index"]:
            return m["why_md"]
        if row["kind"] == "numeric" and att["value"] is not None and m.get("value") is not None:
            if is_correct(att["value"], m["value"], bool((p.get("answer") or {}).get("integer"))):
                return m["why_md"]
    return None


def result_view(row, att) -> dict:
    """What is shown once a reader question has been answered."""
    p = jload(row["payload"], {})
    order = option_order(row["id"], len(p.get("options_md") or [])) if row["kind"] == "choice" else []
    out = {
        "attempt_id": att["id"],
        "correct": bool(att["correct"]),
        "unknown": bool(jload(att["grade"], {}).get("unknown")) if att["grade"] else False,
        "value": att["value"],
        "choice_index": order.index(att["choice_index"]) if att["choice_index"] in order else None,
        "exact": row["exact"] if row["kind"] == "numeric" else None,
        "correct_index": order.index(row["correct_index"]) if row["correct_index"] in order else None,
        "solution_md": p.get("solution_md") or "",
        "note_md": note_for(row, att),
    }
    if row["kind"] == "graph":
        out["graph"] = graph_reveal(p)
    return out


def _question(d, item_id: int) -> tuple[dict, dict | None]:
    row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
    att = _last_attempt(d, item_id)
    return item_view(row), (result_view(row, att) if att else None)


def unit_view(d, unit_id: int) -> dict:
    u = need(d.one("SELECT u.*, c.title AS chapter_title FROM reader_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.id = ?", [unit_id]), "unit")
    blocks = jload(u["blocks"], [])
    hidden: dict[int, int] = {}
    stops: list[dict] = []
    for s in d.all("SELECT * FROM reader_stops WHERE unit_id = ? ORDER BY after_block, ord", [unit_id]):
        if s["kind"] == "ladder":
            p = jload(s["payload"], {})
            rungs = []
            for rung in p.get("rungs") or []:
                steps, open_ = [], True
                for name, st in zip(p.get("step_names") or [], rung["steps"]):
                    if st["item_id"] is None:
                        steps.append({"name": name, "state": "shown", "work_md": st["work_md"], "item": None, "result": None})
                        continue
                    item, result = _question(d, st["item_id"])
                    if result is not None:
                        steps.append({"name": name, "state": "done", "work_md": st["work_md"], "item": item, "result": result})
                    elif open_:
                        steps.append({"name": name, "state": "ask", "work_md": None, "item": item, "result": None})
                        open_ = False
                    else:  # its question would show the working of the step before it
                        steps.append({"name": name, "state": "locked", "work_md": None, "item": None, "result": None})
                rungs.append({"title": rung["title"], "setup_md": rung["setup_md"], "steps": steps})
            stops.append({"id": s["id"], "kind": "ladder", "after_block": s["after_block"], "reveal_to": None, "node_id": s["node_id"], "from_block": p.get("from_block"), "rungs": rungs})
            continue
        item, result = _question(d, s["item_id"])
        if s["reveal_to"] is not None and result is None:
            for i in range(s["after_block"] + 1, s["reveal_to"] + 1):
                hidden[i] = s["id"]
        stops.append({"id": s["id"], "kind": s["kind"], "after_block": s["after_block"], "reveal_to": s["reveal_to"], "node_id": s["node_id"], "item": item, "result": result})
    # A concept's verified simulation is offered once its passage has been read: at the end of
    # the subsection that introduces it, never inside something a stop is holding back.
    concepts = []
    for a in d.all("SELECT a.node_id, a.after_block, n.name FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block, n.ord", [unit_id]):
        concepts.append({"node_id": a["node_id"], "name": a["name"], "after_block": a["after_block"]})
        sc = d.one("SELECT id FROM items WHERE node_id = ? AND role = 'prediction' AND status = 'verified' ORDER BY id LIMIT 1", [a["node_id"]])
        if sc is None:
            continue
        at = a["after_block"]
        while at + 1 < len(blocks) and blocks[at + 1]["type"] != "heading":
            at += 1
        done = d.val("SELECT COUNT(*) FROM attempts WHERE item_id = ? AND phase = 'predict'", [sc["id"]], 0) > 0
        stops.append({"id": None, "kind": "try", "after_block": at, "reveal_to": None, "node_id": a["node_id"], "node_name": a["name"], "item_id": sc["id"], "done": done})
    stops.sort(key=lambda s: (s["after_block"], s["kind"] == "try"))
    out_blocks = []
    for b in blocks:
        if b["i"] in hidden:
            out_blocks.append({"i": b["i"], "type": "hidden", "stop_id": hidden[b["i"]]})
            continue
        out_blocks.append(
            {
                "i": b["i"], "type": b["type"], "md": b["md"], "page": b.get("page"), "level": b.get("level"), "role": b.get("role") or "body",
                "label": b.get("label"), "image": bool(b.get("figure")),
            }
        )
    book = d.one("SELECT format FROM books WHERE id = ?", [u["book_id"]])
    prev = d.one("SELECT id FROM reader_units WHERE chapter_id = ? AND ord < ? ORDER BY ord DESC LIMIT 1", [u["chapter_id"], u["ord"]])
    nxt = d.one("SELECT id FROM reader_units WHERE chapter_id = ? AND ord > ? ORDER BY ord LIMIT 1", [u["chapter_id"], u["ord"]])
    return {
        **reading.unit_summary(d, u),
        "book_id": u["book_id"],
        "chapter_title": u["chapter_title"],
        "paged": book["format"] == "pdf",
        "blocks": out_blocks,
        "stops": stops,
        "concepts": concepts,
        "prev_unit_id": prev["id"] if prev else None,
        "next_unit_id": nxt["id"] if nxt else None,
    }


# ---------------------------------------------------------------------- routes


@router.get("/chapters/{chapter_id}/reader")
def chapter_reader(chapter_id: int) -> dict:
    """A chapter's contents for reading: its units in order, which have been read, and which
    the daily sessions pass over because every concept in them is already known."""
    d = db()
    ch = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    reader.ensure_units(d, chapter_id)
    states = lm.states_for_book(d, ch["book_id"])
    units = []
    for u in d.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id]):
        nodes = [r["node_id"] for r in d.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block", [u["id"]])]
        known = bool(nodes) and all(n in states and states[n].learned for n in nodes)
        units.append({**reading.unit_summary(d, u), "node_ids": nodes, "passed_over": known and u["read_at"] is None})
    return {"chapter_id": chapter_id, "book_id": ch["book_id"], "title": ch["title"], "units": units}


@router.get("/reader/units/{unit_id}")
def get_unit(unit_id: int) -> dict:
    return unit_view(db(), unit_id)


@router.get("/reader/units/{unit_id}/figures/{block}")
def unit_figure(unit_id: int, block: int) -> Response:
    """The book's own drawing for a figure block, cut from its page."""
    d = db()
    u = need(d.one("SELECT u.blocks, b.source_path, b.format FROM reader_units u JOIN books b ON b.id = u.book_id WHERE u.id = ?", [unit_id]), "unit")
    b = next((x for x in jload(u["blocks"], []) if x["i"] == block and x.get("figure")), None)
    if b is None or u["format"] != "pdf":
        raise HTTPException(404, "no figure there")
    if not Path(u["source_path"]).exists():
        raise HTTPException(404, "this book's file is not in the library (re-import the starter, or `crucible add` the file)")
    try:
        png = reader.render_clip_png(u["source_path"], b["figure"]["page"], b["figure"]["clip"])
    except IndexError:
        raise HTTPException(404, "no such page") from None
    return Response(png, media_type="image/png", headers={"Cache-Control": "max-age=86400"})


class ReaderAnswer(BaseModel):
    session_id: int | None = None
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int = 2
    latency_ms: int = 0
    unknown: bool = False  # "I have no idea": counts as an answer, wrong, and says nothing about a mistake


def commit_reader_answer(d, row, body: ReaderAnswer, *, when=None) -> dict:
    """Grade and record one answer to a reader question. Shared with the offline sync."""
    from .study import ambient_session

    ts = when.isoformat(timespec="seconds") if when else now_iso()
    session_id = body.session_id if body.session_id is not None else ambient_session(d, row["book_id"])
    repeat = _last_attempt(d, row["id"]) is not None
    if body.unknown:
        g: dict[str, Any] = {"correct": False, "value": None, "choice_index": None}
        conf: int | None = 1
    else:
        if row["kind"] == "choice" and body.choice_index is None:
            raise HTTPException(422, "Choose an option.")
        g = grade(row, body.text, body.choice_index, body.graph)
        conf = body.confidence if body.confidence in (1, 2, 3) else 2
    aid = d.insert(
        "attempts",
        session_id=session_id, item_id=row["id"], phase="answer", response=jdump(body.graph) if row["kind"] == "graph" and not body.unknown else body.text, value=g["value"],
        choice_index=g["choice_index"], exact=row["exact"], correct=int(g["correct"]), confidence=conf, latency_ms=body.latency_ms, context="read",
        grade=jdump({"unknown": True}) if body.unknown else None, ts=ts,
    )
    learner = lm.record(
        d, row["node_id"], source="read", correct=bool(g["correct"]), item=row, attempt_id=aid, session_id=session_id,
        confidence=None if body.unknown else conf, latency_ms=body.latency_ms, repeat=repeat, when=when,
    )
    return {"result": result_view(row, d.one("SELECT * FROM attempts WHERE id = ?", [aid])), "learner": learner}


def unit_of_item(d, item_id: int) -> int | None:
    row = d.one("SELECT unit_id FROM reader_stops WHERE item_id = ?", [item_id])
    if row:
        return row["unit_id"]
    for s in d.all("SELECT unit_id, payload FROM reader_stops WHERE kind = 'ladder' AND unit_id IN (SELECT id FROM reader_units WHERE chapter_id = (SELECT chapter_id FROM items WHERE id = ?))", [item_id]):
        if any(st.get("item_id") == item_id for rung in jload(s["payload"], {}).get("rungs") or [] for st in rung["steps"]):
            return s["unit_id"]
    return None


@router.post("/reader/items/{item_id}/answer")
def answer(item_id: int, body: ReaderAnswer) -> dict:
    """Answer a stop's question or a faded problem's step. Returns the result and the unit as
    it now reads (with what the answer unlocked)."""
    d = db()
    row = need(d.one("SELECT * FROM items WHERE id = ? AND role = 'reader' AND status = 'verified'", [item_id]), "item")
    if body.session_id is not None:
        need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    out = commit_reader_answer(d, row, body)
    uid = unit_of_item(d, item_id)
    out["unit"] = unit_view(d, uid) if uid is not None else None
    return out


def offline_unit(d, unit_id: int) -> tuple[dict, dict, list]:
    """A unit for an offline session: (its view as it stands, what the phone needs to grade
    and reveal without the server, the scenario rows of its simulations). The second part is
    encoded by the caller like every other answer that travels with an offline session."""
    view = unit_view(d, unit_id)
    u = d.one("SELECT blocks FROM reader_units WHERE id = ?", [unit_id])
    blocks = {b["i"]: b for b in jload(u["blocks"], [])}
    held = {str(b["i"]): {"i": b["i"], "type": blocks[b["i"]]["type"], "md": blocks[b["i"]]["md"], "page": blocks[b["i"]].get("page"), "level": blocks[b["i"]].get("level"), "role": "body", "label": blocks[b["i"]].get("label"), "image": bool(blocks[b["i"]].get("figure"))} for b in view["blocks"] if b["type"] == "hidden"}
    answers: dict[str, dict] = {}
    ladders: dict[str, list] = {}

    def key_of(item_id: int) -> None:
        row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
        p = jload(row["payload"], {})
        order = option_order(row["id"], len(p.get("options_md") or [])) if row["kind"] == "choice" else []
        answers[str(item_id)] = {
            "kind": row["kind"], "exact": row["exact"], "integer": bool((p.get("answer") or {}).get("integer")),
            "correct_index": order.index(row["correct_index"]) if row["correct_index"] in order else None,
            "solution_md": p.get("solution_md") or "",
            "mistakes": [{"option": order.index(m["option"]) if m.get("option") in order else None, "value": m.get("value"), "why_md": m["why_md"]} for m in p.get("mistakes") or []],
            "graph": graph_reveal(p) if row["kind"] == "graph" else None,
        }

    sims = []
    for s in d.all("SELECT * FROM reader_stops WHERE unit_id = ?", [unit_id]):
        if s["kind"] != "ladder":
            key_of(s["item_id"])
            continue
        rungs = []
        for rung in jload(s["payload"], {}).get("rungs") or []:
            steps = []
            for st in rung["steps"]:
                if st["item_id"] is not None:
                    key_of(st["item_id"])
                steps.append({"work_md": st["work_md"], "item": item_view(d.one("SELECT * FROM items WHERE id = ?", [st["item_id"]])) if st["item_id"] is not None else None})
            rungs.append(steps)
        ladders[str(s["id"])] = rungs
    for s in view["stops"]:
        if s["kind"] == "try":
            sims.append(d.one("SELECT * FROM items WHERE id = ?", [s["item_id"]]))
    return view, {"blocks": held, "answers": answers, "ladders": ladders}, sims


class ReadDone(BaseModel):
    seconds: float = 0


@router.post("/reader/units/{unit_id}/done")
def unit_done(unit_id: int, body: ReadDone) -> dict:
    """The unit has been read (outside a daily session; inside one, finishing its block does this)."""
    d = db()
    need(d.one("SELECT id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    reading.mark_read(d, unit_id, body.seconds)
    return unit_view(d, unit_id)


__all__ = ["router", "unit_view", "commit_reader_answer"]
