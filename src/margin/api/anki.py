"""Migrating from Anki (docs/api.md, "Questions: reports, Make a deck, Anki"; cards/anki.py).

A file is uploaded in pieces of `chunk_bytes` (Cloudflare refuses a request body over 100 MB):
POST /api/anki/imports announces it, PUT .../chunk sends each piece at its offset (a piece can be
sent again, and an interrupted upload resumes from `received`), POST .../finish reads it and says
what it holds, POST .../start brings the chosen decks over in a job (kind 'cards_import').
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from ..cards import anki
from ..jobs import create_job
from .common import db

router = APIRouter(prefix="/api")


def _call(fn, *args, **kw):
    try:
        return fn(*args, **kw)
    except anki.AnkiError as e:
        raise HTTPException(e.status, str(e)) from None
    except LookupError:
        raise HTTPException(404, "There is no such import.") from None


def _view(d, import_id: int) -> dict:
    return anki.view(d, _call(anki._row, d, import_id))


@router.get("/anki/imports")
def list_imports() -> list[dict]:
    """The latest uploads, newest first."""
    d = db()
    return [anki.view(d, r) for r in d.all("SELECT * FROM card_imports ORDER BY id DESC LIMIT 20")]


class ImportIn(BaseModel):
    filename: str
    size: int


@router.post("/anki/imports")
def create_import(body: ImportIn) -> dict:
    """Announce an upload: its name and size in bytes. The answer says how big a piece may be."""
    d = db()
    import_id = _call(anki.create, d, body.filename, body.size)
    return {**_view(d, import_id), "chunk_bytes": anki.CHUNK_BYTES, "max_bytes": anki.MAX_BYTES}


@router.put("/anki/imports/{import_id}/chunk")
async def put_chunk(import_id: int, request: Request, offset: int = Query(..., ge=0)) -> dict:
    """One piece of the file (the raw request body), written at `offset`."""
    if int(request.headers.get("content-length") or 0) > anki.CHUNK_BYTES:
        raise HTTPException(413, f"Send the file in pieces of at most {anki.CHUNK_BYTES // 1024**2} MB.")
    data = await request.body()
    d = db()
    received = await run_in_threadpool(_call, anki.write_chunk, d, import_id, offset, data)
    return {"received": received}


@router.post("/anki/imports/{import_id}/finish")
async def finish_import(import_id: int) -> dict:
    """Read the uploaded file: its decks, notes, cards, reviews and images (the summary)."""
    d = db()
    await run_in_threadpool(_call, anki.finish, d, import_id)
    return _view(d, import_id)


class StartIn(BaseModel):
    decks: list[int]  # Anki deck ids, from the summary
    history: bool = True  # keep each card's schedule and review history
    fsrs: bool = False  # use Anki's FSRS parameters and desired retention
    parent: str = ""  # put the decks under this deck


@router.post("/anki/imports/{import_id}/start")
async def start_import(import_id: int, body: StartIn, request: Request) -> dict:
    """Bring the chosen decks over, in a job; GET the import to follow it and read its report."""
    d = db()
    _call(anki.start, d, import_id, body.decks, history=body.history, fsrs=body.fsrs, parent=body.parent)
    job_id = create_job(d, "cards_import", 0, import_id=import_id)
    d.update("card_imports", import_id, job_id=job_id)
    request.app.state.runner.start(job_id)
    return _view(d, import_id)


@router.get("/anki/imports/{import_id}")
def get_import(import_id: int) -> dict:
    return _view(db(), import_id)


@router.delete("/anki/imports/{import_id}")
def delete_import(import_id: int) -> dict:
    """Forget an upload and delete its files (its cards stay)."""
    _call(anki.delete, db(), import_id)
    return {"deleted": True}
