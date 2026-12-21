"""The Reader: the book's own text in sittings, with stops to answer (pipeline/reader.py).

The rule that nothing is given away before an attempt holds here too: the blocks a `predict`
stop keeps back, and the working of a faded problem's step (in units laid out before December
2026), are left out of a unit's view until that question has been answered (or passed with "I
have no idea", which is an answer).
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from ..db import get_db as db
from ..grading import is_correct
from ..learner import model as lm
from ..learner import reading
from ..pipeline import reader
from ..util import jdump, jload, now_iso
from .common import chapter_refs, grade, graph_reveal, item_view, need, option_order

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.reader")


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


def _writing(d, u) -> bool:
    """A prepare job is writing this unit's questions now."""
    if u["status"] != "text":
        return False
    return bool(
        d.val(
            """SELECT 1 FROM jobs WHERE book_id = ? AND kind = 'prepare' AND status IN ('queued', 'running', 'paused')
               AND EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(params, '$.unit_ids'), '[]')) WHERE value = ?) LIMIT 1""",
            [u["book_id"], u["id"]],
        )
    )


def _block_view(b: dict, plain: bool) -> dict:
    role = b.get("role") or "body"
    if plain and role == "cut":
        role = "body"
    return {
        "i": b["i"], "type": b["type"], "md": b["md"], "page": b.get("page"), "level": b.get("level"), "role": role,
        "label": b.get("label"), "image": bool(b.get("figure")),
    }  # fmt: skip


def figure_refs(d, u, blocks: list[dict], hidden: set[int]) -> list[dict]:
    """The book's figure for each figure number the unit's text names ("as Figure 11.5 shows",
    "Figures 4.6 and 4.7"), so the page can show it when the reference is tapped: [{key,
    unit_id, block}], `block` the figure block as stored in its unit. Searched in the whole book:
    this unit first, then its chapter, then one with a picture, then the nearest chapter. Left
    out when that figure is held back by a question not yet answered (in this unit, or any
    other), and when the book has no figure of that number."""
    from ..chat import hidden_now
    from ..pipeline import bookfig

    keys: list[str] = []
    for b in blocks:
        if b["i"] not in hidden and b["type"] != "figure":
            keys += bookfig.named(b.get("md") or "")
    keys = list(dict.fromkeys(keys))
    if not keys:
        return []
    here = d.val("SELECT ord FROM chapters WHERE id = ?", [u["chapter_id"]], 0)
    cands: dict[str, list[tuple[tuple, int, dict]]] = {}
    for r in d.all(
        """SELECT u.id, u.chapter_id, u.ord, c.ord AS chapter_ord, j.value AS block FROM reader_units u JOIN chapters c ON c.id = u.chapter_id, json_each(u.blocks) j
           WHERE u.book_id = ? AND u.blocks LIKE '%"figure"%' AND json_extract(j.value, '$.type') = 'figure'""",
        [u["book_id"]],
    ):
        b = jload(r["block"], {})
        key = bookfig.label_key(b.get("label"))
        if key in keys:
            rank = (r["id"] != u["id"], r["chapter_id"] != u["chapter_id"], not b.get("figure"), abs(r["chapter_ord"] - here), r["chapter_ord"], r["ord"], b.get("i", 0))
            cands.setdefault(key, []).append((rank, r["id"], b))
    held: dict[int, set[int]] = {u["id"]: hidden}
    out = []
    for key in keys:
        if key not in cands:
            continue
        _rank, uid, b = min(cands[key], key=lambda c: c[0])
        if uid not in held:
            held[uid] = hidden_now(d, uid)
        if b.get("i") not in held[uid]:
            out.append({"key": key, "unit_id": uid, "block": b})
    return out


def unit_view(d, unit_id: int, reveal: frozenset[int] | set[int] = frozenset()) -> dict:
    """A unit as the learner may see it now. `reveal`: predict stops whose held blocks are shown as
    if answered (their results still absent): the offline batch seals each stop's view that way
    (api/offline_read.py); never used for a page."""
    from ..learner import ahead
    from .learn import more_job

    u = need(d.one("SELECT u.*, c.title AS chapter_title, b.title AS book_title FROM reader_units u JOIN chapters c ON c.id = u.chapter_id JOIN books b ON b.id = u.book_id WHERE u.id = ?", [unit_id]), "unit")
    # A Read-only book's units are its text alone: no stops (and nothing folded by an editor),
    # whatever was laid out while it was a Study book.
    plain = ahead.plain_chapter(d, u["chapter_id"])
    blocks = jload(u["blocks"], [])
    hidden: dict[int, int] = {}
    stops: list[dict] = []
    for s in [] if plain else d.all("SELECT * FROM reader_stops WHERE unit_id = ? ORDER BY after_block, ord", [unit_id]):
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
        if s["reveal_to"] is not None and result is None and s["id"] not in reveal:
            for i in range(s["after_block"] + 1, s["reveal_to"] + 1):
                hidden[i] = s["id"]
        stops.append({"id": s["id"], "kind": s["kind"], "after_block": s["after_block"], "reveal_to": s["reveal_to"], "node_id": s["node_id"], "item": item, "result": result})
    concepts = [] if plain else [
        {"node_id": a["node_id"], "name": a["name"], "after_block": a["after_block"]}
        for a in d.all("SELECT a.node_id, a.after_block, n.name FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block, n.ord", [unit_id])
    ]  # fmt: skip
    stops.sort(key=lambda s: s["after_block"])
    out_blocks = []
    for b in blocks:
        if b["i"] in hidden:
            out_blocks.append({"i": b["i"], "type": "hidden", "stop_id": hidden[b["i"]]})
            continue
        out_blocks.append(_block_view(b, plain))
    ahead = [{**f, "block": _block_view(f["block"], plain)} for f in reader.figures_ahead(d, u, blocks, set(hidden))]
    refs = [{**f, "block": _block_view(f["block"], plain)} for f in figure_refs(d, u, blocks, set(hidden))]
    book = d.one("SELECT format FROM books WHERE id = ?", [u["book_id"]])
    prev = d.one("SELECT id FROM reader_units WHERE chapter_id = ? AND ord < ? ORDER BY ord DESC LIMIT 1", [u["chapter_id"], u["ord"]])
    nxt = d.one("SELECT id FROM reader_units WHERE chapter_id = ? AND ord > ? ORDER BY ord LIMIT 1", [u["chapter_id"], u["ord"]])
    summary = reading.unit_summary(d, u)
    if plain:
        summary["n_stops"] = 0
        summary["est_minutes"] = reader.unit_minutes(u["n_words"], 0)
    return {
        **summary,
        "book_id": u["book_id"],
        "chapter_title": u["chapter_title"],
        "book_title": u["book_title"],
        "paged": book["format"] == "pdf",
        "plain": plain,
        "writing": not plain and _writing(d, u),
        "more_job_id": None if plain else more_job(d, unit_id=unit_id),
        "blocks": out_blocks,
        "figures_ahead": ahead,
        "figure_refs": refs,
        "stops": stops,
        "concepts": concepts,
        "prev_unit_id": prev["id"] if prev else None,
        "next_unit_id": nxt["id"] if nxt else None,
        "next_chapter": None if nxt or u["read_at"] is None else next_chapter(d, u),
    }


def next_chapter(d, u) -> dict | None:
    """Where reading goes on after a chapter's last section, once it is read: the chapter Continue
    reading opens (learner/ahead.py::next_place, by the concept map, so not always the next in
    the book), with its section to open (None: its text is not cut into sections yet). None when
    that is still this chapter (a section of it passed by) or everything is read."""
    from ..learner import ahead

    nu, ch = ahead.next_place(d, u["book_id"])
    if ch is None or ch == u["chapter_id"]:
        return None
    return {"chapter_id": ch, "title": d.val("SELECT title FROM chapters WHERE id = ?", [ch]), "unit_id": nu["id"] if nu is not None else None}


# ---------------------------------------------------------------------- routes


@router.get("/chapters/{chapter_id}/reader")
async def chapter_reader(chapter_id: int, request: Request) -> dict:
    """A chapter's contents for reading: its units in order, which have been read, and which
    "Continue reading" passes over because every concept in them is already known. A chapter
    whose text has not been prepared yet starts a job for it (`job_id`): open it again when the
    job is done."""
    from ..learner import ahead

    d = db()
    ch = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    job_id = None
    if not await run_in_threadpool(reader.ensure_units, d, chapter_id):
        from .learn import maybe_prepare

        try:
            job_id = maybe_prepare(request, d, ch["book_id"], force=True, chapter_ids=[chapter_id])
        except Exception as e:  # never fail the contents over background work
            log.warning("could not start the prepare job: %s", e)
    plain = ahead.plain_chapter(d, chapter_id)
    states = lm.states_for_book(d, ch["book_id"])
    # A web book's "pages" are its parts (ingest/webbook.py), not pages anyone could look up.
    web_book = d.val("SELECT format FROM books WHERE id = ?", [ch["book_id"]]) == "web"
    units = []
    for u in d.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id]):
        nodes = [r["node_id"] for r in d.all("SELECT a.node_id FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block", [u["id"]])]
        known = bool(nodes) and all(n in states and states[n].learned for n in nodes)
        summary = reading.unit_summary(d, u)
        if plain:
            summary = {**summary, "n_stops": 0, "est_minutes": reader.unit_minutes(u["n_words"], 0)}
            nodes, known = [], False
        if web_book:
            summary = {**summary, "page_start": None, "page_end": None}
        units.append({**summary, "node_ids": nodes, "passed_over": known and u["read_at"] is None})
    after = chapter_refs(d, ahead.standing(d, ch["book_id"]).after(chapter_id))
    return {"chapter_id": chapter_id, "book_id": ch["book_id"], "title": ch["title"], "plain": plain, "job_id": job_id, "after": after, "units": units}


@router.get("/reader/units/{unit_id}")
async def get_unit(unit_id: int, request: Request) -> dict:
    """One unit to read. Opening it makes it the book's reading position: the next sections'
    questions and practice are written in the background if they are missing (learner/ahead.py)."""
    from ..learner import ahead

    d = db()
    u = need(d.one("SELECT id, book_id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    ahead.open_unit(d, unit_id)
    try:
        from .learn import maybe_prepare

        maybe_prepare(request, d, u["book_id"], ahead_only=True)
    except Exception as e:  # never fail the reading over background work
        log.warning("could not start the prepare job: %s", e)
    return await run_in_threadpool(unit_view, d, unit_id)


@router.get("/reader/units/{unit_id}/excerpt")
async def get_excerpt(unit_id: int) -> dict:
    """A unit's text as the Reader shows it, to read beside a citation: the book's blocks alone (no
    stops), each block a stop keeps back still `hidden` (with its page). Opening it changes nothing:
    the reading position stays and no job starts. A Study section not reached yet (still plain text,
    neither opened nor read: what its stops will keep back is not known) is refused (403), as a chat
    is refused it (chat.reached)."""
    from ..chat import reached
    from ..learner import ahead

    d = db()
    u = need(d.one("SELECT id, chapter_id, blocks, status, read_at, opened_at FROM reader_units WHERE id = ?", [unit_id]), "unit")
    if not reached(u, ahead.plain_chapter(d, u["chapter_id"])):
        raise HTTPException(403, "This section has not been reached yet: open it in the Reader.")
    v = await run_in_threadpool(unit_view, d, unit_id)
    pages = {b["i"]: b.get("page") for b in jload(u["blocks"], [])}
    blocks = [{**b, "page": pages.get(b["i"])} if b["type"] == "hidden" else b for b in v["blocks"]]
    keep = ("id", "book_id", "chapter_id", "title", "chapter_title", "page_start", "page_end", "paged", "plain")
    return {**{k: v[k] for k in keep}, "blocks": blocks}


@router.get("/reader/units/{unit_id}/figures/{block}")
def unit_figure(unit_id: int, block: int, request: Request) -> Response:
    """The book's own drawing for a figure block, cut from its page. Its address stays the same
    when the figure is placed again (`reader.mark_described_in_units`), so the browser is told to
    ask every time, with an ETag of the place cut: a crop unchanged costs a 304 and no rendering."""
    d = db()
    u = need(d.one("SELECT u.blocks, b.source_path, b.format FROM reader_units u JOIN books b ON b.id = u.book_id WHERE u.id = ?", [unit_id]), "unit")
    b = next((x for x in jload(u["blocks"], []) if x["i"] == block and x.get("figure")), None)
    if b is not None and u["format"] == "web" and b["figure"].get("file"):
        return web_image(u["source_path"], b["figure"]["file"])
    if b is None or u["format"] != "pdf":
        raise HTTPException(404, "no figure there")
    if not Path(u["source_path"]).exists():
        raise HTTPException(404, "this book's file is not in the library (re-import the starter, or `margin add` the file)")
    import hashlib

    tag = '"' + hashlib.sha256(jdump([u["source_path"], b["figure"]["page"], b["figure"]["clip"]]).encode()).hexdigest()[:20] + '"'
    headers = {"Cache-Control": "no-cache", "ETag": tag}
    if tag in request.headers.get("if-none-match", ""):
        return Response(status_code=304, headers=headers)
    try:
        png = reader.render_clip_png(u["source_path"], b["figure"]["page"], b["figure"]["clip"])
    except IndexError:
        raise HTTPException(404, "no such page") from None
    return Response(png, media_type="image/png", headers=headers)


WEB_IMAGE_TYPES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml", "avif": "image/avif"}


def web_image(folder: str, name: str) -> Response:
    """A web book's image, from its folder. Served with a policy that runs nothing in it (an SVG
    opened on its own could otherwise run a script on this origin)."""
    from fastapi.responses import FileResponse

    ext = name.rsplit(".", 1)[-1]
    path = Path(folder) / name
    if ext not in WEB_IMAGE_TYPES or "/" in name or not path.is_file():
        raise HTTPException(404, "no such image")
    return FileResponse(
        path, media_type=WEB_IMAGE_TYPES[ext], headers={"Cache-Control": "max-age=86400", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"}
    )


class ReaderAnswer(BaseModel):
    session_id: int | None = None
    text: str | None = None
    choice_index: int | None = None
    graph: dict | None = None
    confidence: int = 2
    latency_ms: int = 0
    unknown: bool = False  # "I have no idea": counts as an answer, wrong, and says nothing about a mistake


def commit_reader_answer(d, row, body: ReaderAnswer, *, when=None, client_id: str | None = None) -> dict:
    """Grade and record one answer to a reader question. Shared with the offline sync
    (api/offline_read.py), which replays answers given on the device at their own times (`when`;
    a question is a repeat only if it was answered before then) under the device's id for them
    (`client_id`)."""
    from .study import _at, ambient_session

    ts = when.isoformat(timespec="seconds") if when else now_iso()
    session_id = body.session_id if body.session_id is not None else ambient_session(d, row["book_id"])
    earlier = [r["ts"] for r in d.all("SELECT ts FROM attempts WHERE item_id = ? AND phase = 'answer'", [row["id"]])]
    repeat = bool(earlier) if when is None else any(_at(t) < when for t in earlier)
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
        grade=jdump({"unknown": True}) if body.unknown else None, ts=ts, **({"client_id": client_id} if client_id else {}),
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


class ReadDone(BaseModel):
    seconds: float = 0


@router.post("/reader/units/{unit_id}/done")
async def unit_done(unit_id: int, body: ReadDone, request: Request) -> dict:
    """The unit has been read: its concepts count as studied, so Practice has problems on them,
    and the material the next sections need is written in the background if any is missing."""
    d = db()
    u = need(d.one("SELECT id, book_id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    reading.mark_read(d, unit_id, body.seconds)
    try:
        from .learn import maybe_prepare

        maybe_prepare(request, d, u["book_id"])
    except Exception as e:  # never fail the end of a reading over background work
        log.warning("could not start the prepare job: %s", e)
    return unit_view(d, unit_id)


__all__ = ["router", "unit_view", "commit_reader_answer"]
