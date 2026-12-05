"""Books, builds, jobs, source pages."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel

from ..ingest import pdf as pdf_mod
from ..ingest.structure import BookError, add_book
from ..jobs import create_job, job_view
from .common import book_view, chapter_summary, db, need
from .system import health_checks, usage_report

router = APIRouter(prefix="/api")


def runner(request: Request):
    """The job runner. Handlers that start or cancel jobs are `async def` on purpose: jobs are
    asyncio tasks, so they must be created on the event loop, not in a worker thread."""
    return request.app.state.runner


@router.get("/health")
def health() -> dict:
    from .. import __version__
    from ..config import get_settings

    s = get_settings()
    checks = health_checks()
    return {"ok": all(c["ok"] for c in checks), "version": __version__, "auth_mode": s.auth_mode, "data_dir": str(s.home), "checks": checks}


@router.get("/usage")
def usage() -> dict:
    return usage_report()


@router.get("/books")
def list_books() -> list[dict]:
    d = db()
    return [book_view(d, b) for b in d.all("SELECT * FROM books ORDER BY id")]


@router.post("/books")
async def upload_book(request: Request, file: UploadFile = File(...)) -> dict:
    d = db()
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in (".pdf", ".epub"):
        raise HTTPException(400, "Upload a PDF or an EPUB.")
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        while chunk := await file.read(1 << 20):
            tmp.write(chunk)
        tmp_path = tmp.name
    try:
        book_id, needs_structure = add_book(tmp_path)
    except BookError as e:
        raise HTTPException(400, str(e)) from None
    except Exception as e:  # a corrupt or encrypted file
        raise HTTPException(400, f"Could not read that file: {e}") from None
    finally:
        os.unlink(tmp_path)
    # Uploaded files arrive under a temporary name; prefer the real one for the title.
    b = d.one("SELECT * FROM books WHERE id = ?", [book_id])
    if b["title"].startswith("tmp") and file.filename:
        d.update("books", book_id, title=Path(file.filename).stem.replace("_", " "))
    job_id = None
    if needs_structure:
        job_id = create_job(d, "structure", book_id)
        runner(request).start(job_id)
    return {"book": book_view(d, d.one("SELECT * FROM books WHERE id = ?", [book_id])), "job_id": job_id}


@router.get("/books/{book_id}")
def get_book(book_id: int) -> dict:
    d = db()
    return book_view(d, need(d.one("SELECT * FROM books WHERE id = ?", [book_id]), "book"))


@router.delete("/books/{book_id}")
async def delete_book(book_id: int, request: Request) -> dict:
    d = db()
    b = need(d.one("SELECT * FROM books WHERE id = ?", [book_id]), "book")
    for j in d.all("SELECT id FROM jobs WHERE book_id = ? AND status IN ('queued', 'running', 'paused')", [book_id]):
        runner(request).cancel(j["id"])
    d.run("DELETE FROM books WHERE id = ?", [book_id])
    d.run("DELETE FROM jobs WHERE book_id = ?", [book_id])
    d.run("DELETE FROM kv WHERE key = ?", [f"reconciled:{book_id}"])
    for r in d.all("SELECT key, value FROM kv WHERE key LIKE 'starter:%'"):
        if r["value"] == str(book_id):
            d.run("DELETE FROM kv WHERE key = ?", [r["key"]])
    try:
        os.unlink(b["source_path"])
    except OSError:
        pass
    _drop_audio(book_id)
    return {"ok": True}


def _drop_audio(book_id: int) -> None:
    """A deleted book's read-aloud audio, and its place in the Colab queue (the watcher drops a
    run whose request is gone, and releases the VM when nothing else is queued)."""
    import shutil

    from ..audio import colab
    from ..config import get_settings

    home = get_settings().home
    shutil.rmtree(colab.audio_dir(home) / str(book_id), ignore_errors=True)
    for name in (f"{book_id}.json", f"{book_id}.done"):
        (colab.colab_dir(home) / "requests" / name).unlink(missing_ok=True)


class ResetBody(BaseModel):
    chapter_ids: list[int] | None = None  # None: the whole book
    dry_run: bool = False


@router.post("/books/{book_id}/reset")
def reset_book(book_id: int, body: ResetBody | None = None) -> dict:
    """Forget the learner's progress on the book, or on the chapters given: mastery and memory,
    answers, sessions, reading position, placement and unseen-test results, head starts. The
    material, the concept map and the plan are kept. `dry_run` counts without changing anything."""
    from ..learner.reset import ResetError, reset_progress

    body = body or ResetBody()
    try:
        return reset_progress(db(), book_id, body.chapter_ids, body.dry_run)
    except ResetError as e:
        raise HTTPException(e.status, str(e)) from None


class MarkReadBody(BaseModel):
    chapter_ids: list[int] | None = None  # whole chapters; None (and no through_unit_id): the whole book
    through_unit_id: int | None = None  # "Read up to here": this section and every one before it in the book
    dry_run: bool = False


@router.post("/books/{book_id}/mark-read")
async def mark_read(book_id: int, request: Request, body: MarkReadBody | None = None) -> dict:
    """Mark sections read without reading them here: the whole book, whole chapters, or a section
    and every section before it (learner/marking.py). In a Study book their concepts count as
    studied (a whole chapter's every concept, and its reading is marked complete). Chapters not yet
    cut into sections go to a job of kind `mark_read` (`job_id`); otherwise the prepare job starts,
    as when a section is finished in the Reader (`prepare_job_id`). `dry_run` only reports."""
    from ..learner.marking import MarkError
    from ..learner.marking import mark_read as mark

    body = body or MarkReadBody()
    d = db()
    try:
        rep = mark(d, book_id, body.chapter_ids, body.through_unit_id, body.dry_run)
    except MarkError as e:
        raise HTTPException(e.status, str(e)) from None
    if body.dry_run:
        return rep
    if rep["to_prepare"]:
        # Their practice is written by the prepare job this one starts when it is done (jobs.py).
        rep["job_id"] = create_job(d, "mark_read", book_id, chapter_ids=[c["id"] for c in rep["to_prepare"]])
        runner(request).start(rep["job_id"])
    elif rep["sections"] or rep["concepts"]:
        from .learn import maybe_prepare

        try:
            rep["prepare_job_id"] = maybe_prepare(request, d, book_id)
        except Exception:  # noqa: BLE001 - never fail the marks over background work
            rep["prepare_job_id"] = None
    return rep


class MarkUnreadBody(BaseModel):
    chapter_ids: list[int] | None = None  # whole chapters; None (and no unit_ids): the whole book
    unit_ids: list[int] | None = None  # these sections
    dry_run: bool = False


@router.post("/books/{book_id}/mark-unread")
def mark_unread(book_id: int, body: MarkUnreadBody | None = None) -> dict:
    """Undo Mark read as far as is safe (learner/marking.py): the sections' read marks go; their
    concepts leave Practice unless they have practice history; a whole chapter's reading is no
    longer complete unless its unseen test was taken. Practice questions written stay.
    `dry_run` counts what it would do, exactly."""
    from ..learner.marking import MarkError
    from ..learner.marking import mark_unread as unmark

    body = body or MarkUnreadBody()
    try:
        return unmark(db(), book_id, body.chapter_ids, body.unit_ids, body.dry_run)
    except MarkError as e:
        raise HTTPException(e.status, str(e)) from None


class ModeBody(BaseModel):
    mode: str  # study | read


class TitleBody(BaseModel):
    title: str


TITLE_MAX = 300


@router.put("/books/{book_id}/title")
def rename_book(book_id: int, body: TitleBody) -> dict:
    """Rename a book. The title is the owner's from then on: Fetch a fresh copy of a web book
    keeps it."""
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    title = " ".join(body.title.split())
    if not title:
        raise HTTPException(422, "A book needs a title.")
    if len(title) > TITLE_MAX:
        raise HTTPException(422, f"Keep the title under {TITLE_MAX} characters.")
    d.update("books", book_id, title=title, renamed=1)
    return book_view(d, d.one("SELECT * FROM books WHERE id = ?", [book_id]))


@router.put("/books/{book_id}/mode")
async def set_mode(book_id: int, body: ModeBody, request: Request) -> dict:
    """Study (concept map, stops between paragraphs, generated practice) or Read only (the Reader,
    chats, notes and cards; units shown without stops; no layout or authoring calls). Switching
    to Study starts generation from the unit being read. Nothing built is deleted either way."""
    from ..learner import ahead

    d = db()
    b = need(d.one("SELECT * FROM books WHERE id = ?", [book_id]), "book")
    if body.mode not in ahead.MODES:
        raise HTTPException(422, "mode must be study or read")
    job_id = None
    if body.mode != b["mode"]:
        d.update("books", book_id, mode=body.mode)
        if body.mode == "read":
            # Writing ahead stops: a prepare job of the book is cancelled (what it wrote is kept).
            for j in d.all("SELECT id FROM jobs WHERE book_id = ? AND kind IN ('prepare', 'more') AND status IN ('queued', 'running', 'paused')", [book_id]):
                runner(request).cancel(j["id"])
        else:
            from .learn import maybe_prepare

            pos = ahead.position(d, book_id)
            job_id = maybe_prepare(request, d, book_id, force=True, start=pos["id"] if pos else None)
    return {"book": book_view(d, d.one("SELECT * FROM books WHERE id = ?", [book_id])), "job_id": job_id}


class BuildBody(BaseModel):
    kind: str
    chapter_ids: list[int] | None = None


@router.post("/books/{book_id}/build")
async def build(book_id: int, body: BuildBody, request: Request) -> dict:
    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    if body.kind not in ("chapter", "graph", "diagnostic_bank", "structure"):
        raise HTTPException(400, "kind must be chapter, graph, diagnostic_bank or structure")
    if body.kind == "structure":
        # Finding the chapters of a book whose file has no bookmarks (one model call).
        if d.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [book_id], 0):
            raise HTTPException(409, "This book's chapters are already known.")
        running = d.one("SELECT id FROM jobs WHERE book_id = ? AND kind = 'structure' AND status IN ('queued', 'running', 'paused')", [book_id])
        if running:
            return {"job_id": running["id"]}
        job_id = create_job(d, "structure", book_id)
        runner(request).start(job_id)
        return {"job_id": job_id}
    ids = body.chapter_ids or []
    for cid in ids:
        if d.val("SELECT book_id FROM chapters WHERE id = ?", [cid]) != book_id:
            raise HTTPException(400, f"chapter {cid} is not in this book")
    if body.kind == "chapter":
        if not ids:
            raise HTTPException(400, "chapter_ids is required for a chapter build")
        # A chapter of a drafted experiment must stay untouched until it is registered, and one
        # an experiment gives to reading only is never given questions while it runs.
        from .. import experiment as ex
        from ..diagnostic.scope import active_chapter_jobs

        drafted = {r["chapter_id"] for r in d.all("SELECT u.chapter_id FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id WHERE e.book_id = ? AND e.status = 'draft'", [book_id])}
        arms = ex.arms(d, book_id)
        for cid in ids:
            if cid in drafted:
                raise HTTPException(409, "This chapter is in your drafted experiment: it is prepared when the experiment is registered.")
            if arms.get(cid) == "baseline":
                raise HTTPException(409, "This chapter is read without questions for your experiment, so it is not prepared with them while the experiment runs.")
        active = active_chapter_jobs(d, book_id)
        in_job = {c: jid for jid, chs in active for c in chs}
        fresh = [c for c in dict.fromkeys(ids) if c not in in_job]
        if not fresh:
            job_id = in_job[ids[0]]
            r = runner(request)
            if d.val("SELECT status FROM jobs WHERE id = ?", [job_id]) == "queued" and not r.is_tracked(job_id):
                r.start(job_id)  # left queued by a process that is gone
            return {"job_id": job_id}
        job_id = create_job(d, "chapter", book_id, chapter_ids=fresh)
    elif body.kind == "graph":
        job_id = create_job(d, "graph", book_id, chapter_ids=ids)
    else:
        from ..diagnostic.scope import eligible_chapter_ids

        eligible = eligible_chapter_ids(d, book_id)
        marks = ",".join("?" for _ in eligible) or "NULL"
        if d.val(f"SELECT COUNT(*) FROM nodes WHERE status = 'active' AND chapter_id IN ({marks})", eligible, 0) == 0:
            if d.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND status = 'active'", [book_id], 0):
                raise HTTPException(409, "Every chapter with concepts is part of your experiment, so none of them gets placement questions.")
            raise HTTPException(409, "This book has no concepts to write placement questions for yet. Map its concepts or prepare a chapter first.")
        job_id = create_job(d, "diagnostic_bank", book_id)
    runner(request).start(job_id)
    return {"job_id": job_id}


class ChapterPatch(BaseModel):
    title: str | None = None
    page_start: int | None = None
    page_end: int | None = None
    number: int | None = None


@router.patch("/chapters/{chapter_id}")
def patch_chapter(chapter_id: int, body: ChapterPatch) -> dict:
    d = db()
    c = need(d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]), "chapter")
    cols = {k: v for k, v in body.model_dump().items() if v is not None}
    if "page_start" in cols or "page_end" in cols:
        n_pages = d.val("SELECT n_pages FROM books WHERE id = ?", [c["book_id"]])
        ps, pe = cols.get("page_start", c["page_start"]), cols.get("page_end", c["page_end"])
        if not 1 <= ps <= pe <= n_pages:
            raise HTTPException(400, f"pages must satisfy 1 <= start <= end <= {n_pages}")
        if d.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ?", [chapter_id], 0):
            raise HTTPException(409, "This chapter has already been processed; its page range can no longer change.")
    d.update("chapters", chapter_id, **cols)
    return chapter_summary(d, d.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]))


@router.get("/jobs")
def list_jobs() -> list[dict]:
    d = db()
    return [job_view(d, r) for r in d.all("SELECT * FROM jobs ORDER BY id DESC LIMIT 100")]


@router.get("/jobs/{job_id}")
def get_job(job_id: int) -> dict:
    d = db()
    return job_view(d, need(d.one("SELECT * FROM jobs WHERE id = ?", [job_id]), "job"))


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: int, request: Request) -> dict:
    d = db()
    need(d.one("SELECT id FROM jobs WHERE id = ?", [job_id]), "job")
    runner(request).cancel(job_id)
    return job_view(d, d.one("SELECT * FROM jobs WHERE id = ?", [job_id]))


@router.post("/jobs/{job_id}/resume")
async def resume_job(job_id: int, request: Request) -> dict:
    d = db()
    j = need(d.one("SELECT * FROM jobs WHERE id = ?", [job_id]), "job")
    r = runner(request)
    if j["status"] in ("paused", "error", "cancelled") or (j["status"] == "queued" and not r.is_tracked(job_id)):
        r.start(job_id)
    return job_view(d, d.one("SELECT * FROM jobs WHERE id = ?", [job_id]))


@router.get("/books/{book_id}/pages/{page_no}/image")
def page_image(book_id: int, page_no: int) -> Response:
    d = db()
    b = need(d.one("SELECT * FROM books WHERE id = ?", [book_id]), "book")
    if b["format"] != "pdf":
        raise HTTPException(404, "page images exist only for PDFs")
    if not Path(b["source_path"]).exists():
        raise HTTPException(404, "this book's file is not in the library (re-import the starter, or `margin add` the file)")
    try:
        png = pdf_mod.render_page_png(b["source_path"], page_no)
    except IndexError:
        raise HTTPException(404, "no such page") from None
    return Response(png, media_type="image/png", headers={"Cache-Control": "max-age=86400"})


@router.get("/books/{book_id}/pages/{page_no}/place")
def page_place(book_id: int, page_no: int) -> dict:
    """Where a page (1-based) is in the Reader: the first block on it (a card's source page, shown
    as an excerpt like a citation). Nulls while the page is in no unit."""
    from ..anchors import page_place as place

    d = db()
    need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    at = place(d, book_id, page_no)
    return {"unit_id": at[0] if at else None, "block": at[1] if at else None}


@router.get("/chunks/{chunk_id}")
def get_chunk(chunk_id: int) -> dict:
    d = db()
    c = need(d.one("SELECT c.*, b.format FROM chunks c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [chunk_id]), "chunk")
    epub = c["format"] == "epub"
    return {"id": c["id"], "text_md": c["text"], "page_start": None if epub else c["page_start"], "page_end": None if epub else c["page_end"], "section": c["section"]}
