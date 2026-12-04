"""Read-aloud (audio/): a unit's narration and audio for the Reader, the audio files, and Render on
Colab per book with its progress and Stop rendering."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from ..audio import colab, narrate, render
from ..config import get_settings
from ..jobs import create_job
from .common import db, need

router = APIRouter(prefix="/api")


@router.get("/reader/units/{unit_id}/narration")
async def unit_narration(unit_id: int) -> dict:
    """What the unit says aloud, sentence by sentence (written now if it has none for its current
    text: the narrator is called for tables and dense formulas only), and its audio if rendered.
    A sentence of a passage still held back comes as `held`, with no text."""
    from ..chat import hidden_now

    d = db()
    need(d.one("SELECT id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    n = await narrate.narration(d, unit_id)
    return render.unit_view(d, unit_id, n, set(hidden_now(d, unit_id)))


@router.get("/audio/files/{book_id}/{name}")
def audio_file(book_id: int, name: str) -> FileResponse:
    p = render.file_path(get_settings(), book_id, name)
    if p is None:
        raise HTTPException(404, "no such audio")
    return FileResponse(p, media_type="audio/ogg", headers={"Cache-Control": "max-age=31536000, immutable"})


@router.get("/audio/colab")
def colab_status() -> dict:
    """Whether audio can be rendered on Colab now: the colab command, its sign-in (with the steps
    to sign in), free disk, and what the watcher is doing."""
    return render.colab_view()


@router.get("/books/{book_id}/render")
def render_status(book_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    return render.status(d, book_id)


@router.post("/books/{book_id}/render")
async def render_book(book_id: int, request: Request) -> dict:
    """Render on Colab: narrate the book's sections, then render those with no audio at the owner's
    voice. Refused (409, the reason in words) when the colab command is missing, Colab is not
    signed in, or the server's disk is nearly full (GET /api/audio/colab says which)."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    why = render.can_render()
    if why is not None:
        raise HTTPException(409, why[1])
    st = render.status(d, book_id)
    if st["state"] in ("narrating", "queued", "starting", "installing", "rendering"):
        return st
    job_id = create_job(d, "render", book_id)
    request.app.state.runner.start(job_id)
    return render.status(d, book_id)


@router.post("/audio/render/stop")
def stop_rendering() -> dict:
    """Stop rendering: the queue is dropped and the Colab GPU released (audio already here stays)."""
    s = get_settings()
    d = db()
    for j in d.all("SELECT id FROM jobs WHERE kind = 'render' AND status IN ('queued', 'running', 'paused')"):
        d.run("UPDATE jobs SET status = 'cancelled' WHERE id = ?", [j["id"]])
    base = colab.colab_dir(s.home)
    colab.request_stop(base)
    colab.start_watcher(s.home)
    return render.colab_view(s)
