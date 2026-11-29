"""Command line: add books, run builds in the foreground, serve the web UI.

    crucible doctor                      check the installation and auth mode
    crucible add book.pdf                register a PDF or EPUB and list its chapters
    crucible books                       list books and chapters
    crucible build chapter 1 6           Stage 0: study material + sealed test for chapter 6 of book 1
    crucible build chapter 1 7 --baseline   sealed test only (the textbook-only arm)
    crucible build graph 1               Stage 1: knowledge graph for the whole book
    crucible build diagnostic 1          Stage 1: placement items for every node
    crucible prepare 1                   write the material the next sessions need
    crucible today 1                     what is due and what comes next
    crucible resume 3                    continue a paused / failed job
    crucible usage                       model usage by role
    crucible serve                       web UI + API on http://127.0.0.1:8000
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import typer

app = typer.Typer(add_completion=False, no_args_is_help=True, help="Crucible: turn a textbook into verified practice.")
build_app = typer.Typer(no_args_is_help=True, help="Run a build in the foreground.")
app.add_typer(build_app, name="build")


def _setup() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", datefmt="%H:%M:%S")


def _chapter_id(db, book_id: int, ref: str) -> int:
    """`ref` is a printed chapter number, or `#<position>` (1-based) for unnumbered chapters."""
    if ref.startswith("#"):
        row = db.one("SELECT id FROM chapters WHERE book_id = ? AND ord = ?", [book_id, int(ref[1:]) - 1])
    else:
        row = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = ?", [book_id, int(ref)])
    if row is None:
        raise typer.BadParameter(f"book {book_id} has no chapter {ref}; see `crucible books`")
    return row["id"]


def _run_job(job_id: int) -> None:
    from .db import get_db
    from .jobs import JobRunner

    db = get_db()

    async def go() -> str:
        runner = JobRunner(db)
        task = asyncio.create_task(runner.run_to_completion(job_id))
        shown = 0
        while not task.done():
            await asyncio.sleep(2)
            row = db.one("SELECT log, stage, done, total FROM jobs WHERE id = ?", [job_id])
            lines = (row["log"] or "").splitlines()
            # The stored log is a rolling tail; print whatever is new.
            for ln in lines[min(shown, len(lines)) :]:
                typer.echo(ln)
            shown = len(lines)
        return await task

    status = asyncio.run(go())
    row = db.one("SELECT * FROM jobs WHERE id = ?", [job_id])
    cost = db.val("SELECT COALESCE(SUM(cost_usd), 0) FROM llm_calls WHERE job_id = ?", [job_id], 0.0)
    typer.echo(f"job {job_id}: {status} (list-price-equivalent cost ${cost:.2f})")
    if row["error"]:
        typer.echo(row["error"])
    if status != "done":
        raise typer.Exit(1)


@app.command()
def doctor() -> None:
    """Check the installation: auth mode, sandbox, Node, the Claude CLI."""
    from .api.system import health_checks
    from .config import get_settings

    s = get_settings()
    typer.echo(f"data directory: {s.home}")
    typer.echo(f"auth mode:      {s.auth_mode}  (change in {s.config_path} or with CRUCIBLE_AUTH_MODE)")
    bad = 0
    for c in health_checks():
        typer.echo(f"[{'ok' if c['ok'] else '!!'}] {c['name']}: {c['detail']}")
        bad += 0 if c["ok"] else 1
    if bad:
        raise typer.Exit(1)


@app.command()
def add(
    path: Path,
    detect: bool = typer.Option(False, "--detect", help="Ignore the PDF's bookmarks and have a model find the chapters (use when the listed chapters look wrong)."),
) -> None:
    """Register a PDF or EPUB and list its chapters."""
    _setup()
    from .db import get_db
    from .ingest.structure import add_book
    from .jobs import create_job

    db = get_db()
    book_id, needs_structure = add_book(path)
    if detect and not needs_structure:
        if db.val("SELECT COUNT(*) FROM chunks WHERE book_id = ?", [book_id], 0):
            typer.echo("This book has already been processed; its chapters can no longer be re-detected.")
            raise typer.Exit(1)
        needs_structure = True
    for note in db.kv_get(f"book_notes:{book_id}", []):
        typer.echo(f"note: {note}")
    if needs_structure:
        typer.echo("Asking a model to locate the chapters ...")
        _run_job(create_job(db, "structure", book_id))
    _print_book(db, book_id)


def _print_book(db, book_id: int) -> None:
    b = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    typer.echo(f"book {b['id']}: {b['title']}" + (f" by {b['author']}" if b["author"] else "") + f" ({b['format']}, {b['n_pages']} pages)")
    for c in db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]):
        ref = str(c["number"]) if c["number"] is not None else f"#{c['ord'] + 1}"
        n = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [c["id"]], 0)
        flags = []
        if c["stage0_status"] != "none":
            flags.append(f"stage0={c['stage0_status']}" + (f"/{c['condition']}" if c["condition"] else ""))
        if n:
            flags.append(f"{n} concepts")
        typer.echo(f"  {ref:>4}  p.{c['page_start']}-{c['page_end']:<4} {c['title']}" + (f"   [{', '.join(flags)}]" if flags else ""))


@app.command()
def books() -> None:
    """List books and their chapters."""
    from .db import get_db

    db = get_db()
    rows = db.all("SELECT id FROM books ORDER BY id")
    if not rows:
        typer.echo("No books yet. Add one with: crucible add path/to/book.pdf")
    for r in rows:
        _print_book(db, r["id"])


@build_app.command("chapter")
def build_chapter(
    book_id: int,
    chapters: list[str] = typer.Argument(..., help="Chapter numbers, or #N for the Nth entry of an unnumbered chapter."),
    baseline: bool = typer.Option(False, help="Build only the sealed test: the textbook-only arm of the self-experiment."),
) -> None:
    """Stage 0: concepts, Predict-then-Run scenarios, practice variants and a sealed test."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    db = get_db()
    ids = [_chapter_id(db, book_id, c) for c in chapters]
    _run_job(create_job(db, "chapter", book_id, chapter_ids=ids, baseline=baseline))


@build_app.command("graph")
def build_graph(book_id: int, chapters: list[str] = typer.Argument(None, help="Limit to these chapters (default: the whole book).")) -> None:
    """Stage 1: knowledge components and the prerequisite graph."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    db = get_db()
    ids = [_chapter_id(db, book_id, c) for c in chapters or []]
    _run_job(create_job(db, "graph", book_id, chapter_ids=ids))


@build_app.command("diagnostic")
def build_diagnostic(book_id: int) -> None:
    """Stage 1: placement items (and sealed check items) for every node of the graph."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    _run_job(create_job(get_db(), "diagnostic_bank", book_id))


@app.command()
def prepare(book_id: int) -> None:
    """Write the material the next sessions need (study material, fresh review problems,
    apprentice episodes, missions). Ignores the daily budget for background preparation."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    _run_job(create_job(get_db(), "prepare", book_id, force=True))


@app.command()
def today(book_id: int) -> None:
    """What is due and what comes next for a book."""
    from .db import get_db
    from .learner import plan as plan_mod
    from .learner import scheduler

    db = get_db()
    g = scheduler.load_graph(db, book_id)
    cands = scheduler.candidates(db, book_id, g=g)
    f = plan_mod.forecast(db, book_id)
    typer.echo(f"learned {f['n_learned']} of {f['n_path']} on the path, {f['n_mastered']} mastered; forecast: {f['date'] or 'done'} ({f['sessions_left']} session(s) left)")
    for c in cands[:12]:
        flag = "" if c.ready else "  [needs material: run `crucible prepare`]"
        recall = f" recall {c.recall:.0%}" if c.recall is not None else ""
        typer.echo(f"  {c.kind:<6} {g.nodes[c.node_id]['name'][:60]:<60} {c.reason}{recall}{flag}")


@app.command()
def resume(job_id: int) -> None:
    """Continue a paused, failed or cancelled job. Finished work is kept."""
    _setup()
    _run_job(job_id)


@app.command()
def usage() -> None:
    """Model usage so far (cost is the list-price equivalent, whatever the auth mode)."""
    from .db import get_db

    db = get_db()
    rows = db.all(
        """SELECT role, model, COUNT(*) n, SUM(cost_usd) cost, SUM(input_tokens + cache_read_tokens + cache_write_tokens) inp,
                  SUM(output_tokens) out FROM llm_calls GROUP BY role, model ORDER BY cost DESC"""
    )
    total = 0.0
    for r in rows:
        total += r["cost"] or 0
        typer.echo(f"{r['role']:<13} {r['model']:<20} {r['n']:>5} calls  ${r['cost']:>8.2f}  in {r['inp']:>10,}  out {r['out']:>9,}")
    typer.echo(f"total ${total:.2f}")


@app.command()
def serve(host: str = "127.0.0.1", port: int = 8000, reload: bool = False) -> None:
    """Run the API and the web UI."""
    import uvicorn

    _setup()
    from .config import get_settings

    if host not in ("127.0.0.1", "localhost", "::1") and not get_settings().server_token:
        typer.echo(
            "warning: serving beyond this machine without an access token. Anyone who can reach this port can read your books and "
            "spend your Claude usage. Set [server] token in config.toml (or CRUCIBLE_TOKEN), or keep the default host and use `tailscale serve`."
        )
    uvicorn.run("crucible.api.app:app", host=host, port=port, reload=reload, log_level="info")
