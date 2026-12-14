"""Command line: add books, run builds in the foreground, serve the web UI.

    margin doctor                      check the installation and auth mode
    margin add book.pdf                register a PDF or EPUB and list its chapters
    margin books                       list books and chapters
    margin build graph 1               Stage 1: knowledge graph for the whole book
    margin build links 1 --dry-run     link mapped chapters to the chapters before them (what it would do first)
    margin build diagnostic 1          Stage 1: placement items for every node
    margin prepare 1                   write what the next sections need (their questions and practice)
    margin recheck-figures 2 --dry-run  questions naming a figure of book 2: link it, or retire them; --dry-run first
    margin today 1                     what is due and what comes next
    margin fit                         fit the memory model to your reviews (--reset: back to the defaults)
    margin resume 3                    continue a paused / failed job
    margin usage                       model usage by role
    margin starter list                openly licensed textbooks whose builds ship with the repository
    margin starter import <slug>       put one in the library (fetches the book's file from its publisher)
    margin study-reader-pack out.tar.gz   on the laptop: Study Reader's data, copied safely into one file
    margin import-study-reader out.tar.gz bring that into Margin (again and again: only what changed); --dry-run first
    margin serve                       web UI + API on http://127.0.0.1:8000
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import typer

app = typer.Typer(add_completion=False, no_args_is_help=True, help="Margin: turn a textbook into verified practice.")
build_app = typer.Typer(no_args_is_help=True, help="Run a build in the foreground.")
app.add_typer(build_app, name="build")
starter_app = typer.Typer(no_args_is_help=True, help="Starter textbooks: openly licensed books whose builds ship with the repository.")
app.add_typer(starter_app, name="starter")
web_app = typer.Typer(no_args_is_help=True, help="Web books: pages fetched from their address (LessWrong and friends through their API, others through readability).")
app.add_typer(web_app, name="web")
colab_app = typer.Typer(no_args_is_help=True, help="Rendering read-aloud audio on a Colab GPU (audio/colab.py).")
app.add_typer(colab_app, name="colab")


def _setup() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", datefmt="%H:%M:%S")


def _chapter_id(db, book_id: int, ref: str) -> int:
    """`ref` is a printed chapter number, or `#<position>` (1-based) for unnumbered chapters."""
    if ref.startswith("#"):
        row = db.one("SELECT id FROM chapters WHERE book_id = ? AND ord = ?", [book_id, int(ref[1:]) - 1])
    else:
        row = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = ?", [book_id, int(ref)])
    if row is None:
        raise typer.BadParameter(f"book {book_id} has no chapter {ref}; see `margin books`")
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
    typer.echo(f"auth mode:      {s.auth_mode}  (change it on the Settings page, in {s.config_path}, or with MARGIN_AUTH_MODE)")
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
            flags.append(f"stage0={c['stage0_status']}")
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
        typer.echo("No books yet. Add one with `margin add path/to/book.pdf`, or import a starter: `margin starter list`.")
    for r in rows:
        _print_book(db, r["id"])


@build_app.command("graph")
def build_graph(book_id: int, chapters: list[str] = typer.Argument(None, help="Limit to these chapters (default: the whole book).")) -> None:
    """Stage 1: knowledge components and the prerequisite graph."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    db = get_db()
    ids = [_chapter_id(db, book_id, c) for c in chapters or []]
    _run_job(create_job(db, "graph", book_id, chapter_ids=ids))


@build_app.command("links")
def build_links(
    book_id: int,
    dry_run: bool = typer.Option(False, "--dry-run", help="List the chapters it would link and the model calls, and change nothing."),
) -> None:
    """Link every mapped chapter not linked yet to the chapters before it, in book order: one
    cartographer call per chapter. Safe to run again: a linked chapter is not asked twice."""
    _setup()
    from .db import get_db
    from .jobs import create_job
    from .pipeline.build import linking_plan

    db = get_db()
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book is None:
        raise typer.BadParameter(f"there is no book {book_id}; see `margin books`")
    if book["mode"] == "read":
        typer.echo(f"book {book_id} is Read only: it has no concept map to link.")
        return
    plan = linking_plan(db, book_id)

    def name(c) -> str:
        return f"{c['number']}. {c['title']}" if c["number"] is not None else c["title"]

    calls = sum(n for _c, n in plan["ready"])
    if plan["ready"]:
        typer.echo(f"{'Would link' if dry_run else 'Linking'} {len(plan['ready'])} chapter(s) of book {book_id}, {calls} model call(s) (cartographer):")
        for c, n in plan["ready"]:
            typer.echo(f"  {name(c)}" + ("" if n else "   (no call: nothing to link it to)"))
    else:
        typer.echo(f"Nothing to link in book {book_id}.")
    for c, why in plan["waiting"]:
        typer.echo(f"  waiting: {name(c)}: {why}")
    if plan["waiting"] and any("not mapped" in why for _c, why in plan["waiting"]):
        typer.echo("Map the missing chapters first (`margin build graph`), then run this again.")
    if dry_run or not plan["ready"]:
        return
    _run_job(create_job(db, "graph", book_id, link_only=True))


@build_app.command("diagnostic")
def build_diagnostic(book_id: int) -> None:
    """Stage 1: placement items (and sealed check items) for every node of the graph."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    _run_job(create_job(get_db(), "diagnostic_bank", book_id))


@starter_app.command("list")
def starter_list() -> None:
    """The starter textbooks, their licences, and what is already built for each."""
    from . import starter

    rows = starter.list_starters()
    if not rows:
        typer.echo(f"No starters found in {starter.starters_dir()}.")
    for r in rows:
        b = r["built"]
        ready = ", ".join(str(c["number"]) if c["number"] is not None else c["title"] for c in b["ready_chapters"]) or "none"
        where = f"book {r['book_id']}" + (" (file missing)" if r["file_missing"] else "") if r["book_id"] else "not imported"
        typer.echo(f"{r['slug']:<10} {r['title']} by {r['author']}  [{where}]")
        typer.echo(f"{'':<10} {r['subject']}; {r['license']['name']}; {r['n_pages']} pages, {r['download_mb']:.0f} MB to fetch")
        typer.echo(f"{'':<10} built: {b['n_chapters_mapped']} chapter(s) mapped, {b['n_concepts']} concepts, {b['n_items']} verified items; ready to study: chapter(s) {ready}")


@starter_app.command("import")
def starter_import(
    slugs: list[str] = typer.Argument(None, help="Starters to import (see `margin starter list`)."),
    all_: bool = typer.Option(False, "--all", help="Import every starter."),
    no_download: bool = typer.Option(False, "--no-download", help="Import what was built without fetching the book's file."),
) -> None:
    """Put starter textbooks in the library. Nothing is sent to a model."""
    from . import starter
    from .db import get_db

    db = get_db()
    wanted = [e["slug"] for e in starter.load_catalog()] if all_ else list(slugs or [])
    if not wanted:
        raise typer.BadParameter("name a starter, or pass --all; see `margin starter list`")
    for slug in wanted:
        try:
            out = starter.import_starter(slug, db, download=not no_download)
        except starter.StarterError as e:
            typer.echo(str(e))
            raise typer.Exit(1) from None
        typer.echo(("imported" if out["created"] else "already in the library") + f": {slug} (file {out['file']})")
        if out["note"]:
            typer.echo(f"note: {out['note']}")
        _print_book(db, out["book_id"])


@starter_app.command("export")
def starter_export(book_id: int, slug: str) -> None:
    """For maintainers: write a built book into starters/ as a bundle, and update the
    catalogue's measured fields. Learner history and personalised material are left out."""
    from . import starter

    try:
        entry = starter.write_starter(book_id, slug)
    except starter.StarterError as e:
        typer.echo(str(e))
        raise typer.Exit(1) from None
    b = entry["built"]
    size = (starter.starters_dir() / entry["bundle"]).stat().st_size
    typer.echo(f"wrote {starter.starters_dir() / entry['bundle']} ({size / 1e6:.2f} MB): {b['n_chapters_mapped']} chapter(s) mapped, {b['n_concepts']} concepts, {b['n_items']} items")
    missing = [k for k in ("subject", "blurb", "attribution") if not entry.get(k)] + ([] if entry["license"].get("name") else ["license"]) + ([] if entry["source"].get("url") else ["source.url"])
    if missing:
        typer.echo(f"fill in by hand in catalog.json: {', '.join(missing)}")


@app.command()
def prepare(book_id: int) -> None:
    """Write what the next sections need, just ahead of the reading (their questions, their
    concepts' practice problems, each chapter's unseen test and exercises once a unit of it has
    been opened), and fresh review problems for concepts coming due. A Read-only book: the next
    chapters' text only. Ignores the daily budget for background preparation."""
    _setup()
    from .db import get_db
    from .jobs import create_job

    _run_job(create_job(get_db(), "prepare", book_id, force=True))


@app.command("recheck-figures")
def recheck_figures(
    book_id: int,
    dry_run: bool = typer.Option(False, "--dry-run", help="Say what would change, and change nothing."),
) -> None:
    """Hold a book's questions written before the figure rule to it: a question that names a
    figure of the book gets the link that shows the figure above it; one that names a figure the
    book has no picture of, or points at one without its number, is retired (as a deleted
    concept's questions are; a Reader stop with it). Unseen-test questions, faded problems' steps
    and Reader stops already answered are only reported. Safe to run again."""
    from .db import get_db
    from .pipeline import bookfig

    d = get_db()
    if d.one("SELECT id FROM books WHERE id = ?", [book_id]) is None:
        raise typer.BadParameter(f"no book {book_id}; see `margin books`")
    actions = bookfig.recheck(d, book_id, apply=not dry_run)
    verb = {"link": "would link" if dry_run else "linked", "retire": "would retire" if dry_run else "retired", "report": "kept, cannot be shown"}
    for a in actions:
        what = ", ".join(f["label"] for f in a.get("links") or []) or a.get("reason") or "its links dropped (the figure is in the section just read)"
        typer.echo(f"item {a['item_id']} ({a['role']}{', sealed' if a['sealed'] else ''}): {verb[a['action']]}: {what}")
    counts = {k: sum(1 for a in actions if a["action"] == k) for k in ("link", "retire", "report")}
    typer.echo(f"{'dry run: ' if dry_run else ''}{counts['link']} linked, {counts['retire']} retired, {counts['report']} reported")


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
    typer.echo(f"learned {f['n_learned']} of {f['n_path']} on the path, {f['n_mastered']} mastered; forecast: {f['date'] or 'done'} ({f['sessions_left']} study day(s) left)")
    from .learner import ahead, reading

    u, _ch = ahead.next_place(db, book_id)
    if u is not None:
        est = reading.unit_summary(db, u)["est_minutes"]
        typer.echo(f"  read   {u['title'][:60]:<60} about {est:.0f} min" + ("" if u["status"] == "ready" else "  [plain text: `margin prepare` writes its questions]"))
    for c in cands[:12]:
        flag = "" if c.ready else "  [needs material: run `margin prepare`]"
        recall = f" recall {c.recall:.0%}" if c.recall is not None else ""
        typer.echo(f"  {c.kind:<6} {g.nodes[c.node_id]['name'][:60]:<60} {c.reason}{recall}{flag}")


@app.command()
def fit(
    reset: bool = typer.Option(False, "--reset", help="Go back to py-fsrs's default parameters."),
    status: bool = typer.Option(False, "--status", help="Only show which parameters are in use and how much history there is."),
) -> None:
    """Fit the memory model (FSRS) to your own reviews, then replay your history through it."""
    from .db import get_db
    from .learner import fit as fit_mod

    db = get_db()
    st = fit_mod.status(db)
    where = f"fitted {(st['fitted_at'] or '')[:10]} to {st['fitted_reviews']} reviews" if st["fitted"] else "default parameters"
    typer.echo(f"memory model: {where}; {st['reviews']} reviews to learn from now (a fit needs {st['min_reviews']})")
    if status:
        return
    try:
        if reset:
            out = fit_mod.reset(db)
            typer.echo(f"back to the default parameters; replayed {out['replayed']} concept(s)")
        else:
            if st["reviews"] >= st["min_reviews"]:
                typer.echo("fitting (this can take a few minutes)...")
            out = fit_mod.fit(db)
            typer.echo(f"fitted to {out['fitted_reviews']} reviews across {out['nodes']} concept(s); replayed {out['replayed']} concept(s)")
    except fit_mod.FitError as e:
        typer.echo(str(e), err=True)
        raise typer.Exit(1) from e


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


# ---------------------------------------------------------------- Study Reader


@app.command("study-reader-pack")
def study_reader_pack(
    out: Path = typer.Argument(..., help="Where to write the pack: a .tar.gz file, or else a new folder."),
    data: Path = typer.Option(None, "--data", help="Study Reader's data folder (default: ~/.local/share/study-reader, or $STUDY_READER_DATA)."),
) -> None:
    """On the laptop: pack Study Reader's data into one file for `margin import-study-reader`.

    Its database is copied by SQLite's online backup (safe while it runs), with its images, saved
    web pages and every book file it points at. Nothing of Study Reader's is changed."""
    from .imports import study_reader_pack as pk

    try:
        m = pk.pack(data or pk.default_data_dir(), out, log=typer.echo)
    except pk.PackError as e:
        typer.echo(str(e), err=True)
        raise typer.Exit(1) from None
    c = m["counts"]
    typer.echo(
        f"packed {out}: {c.get('questions', 0)} cards, {c.get('attempts', 0)} attempts, {c.get('decks', 0)} decks, {c.get('chats', 0)} chats, "
        f"{c.get('notes', 0)} notes; {len(m['books']) - len(m['missing_books'])} of {len(m['books'])} book files"
        + (f" (missing: {', '.join(f'book {i}' for i in m['missing_books'])})" if m["missing_books"] else "")
        + (f"; time zone {m['timezone']}" if m["timezone"] else "; time zone unknown")
    )


@app.command("import-study-reader")
def import_study_reader(
    pack: Path = typer.Argument(..., help="A pack from `margin study-reader-pack`: the .tar.gz or its folder."),
    dry_run: bool = typer.Option(False, "--dry-run", help="Do everything on a copy of the database and throw it away: see what would happen."),
    book: list[str] = typer.Option(None, "--book", help="Match a Study Reader book to a Margin book by hand: SR_ID=MARGIN_ID (repeatable)."),
    keep_settings: bool = typer.Option(False, "--keep-settings", help="Leave Margin's card and reward settings as they are."),
    report: Path = typer.Option(None, "--report", help="Also write the full reconciliation as JSON here (ids and counts, no card text)."),
) -> None:
    """Bring Study Reader's cards, reviews, settings, rewards, books, chats and notes into Margin.

    Safe to run again: it adds what is new and updates what changed. No model is called and no
    job started. Restart a running server afterwards so it reads the new settings."""
    import json

    from .imports import study_reader as sr

    book_map = {}
    for pair in book or []:
        try:
            a, b = pair.split("=", 1)
            book_map[int(a)] = int(b)
        except ValueError:
            raise typer.BadParameter(f"--book {pair}: expected SR_ID=MARGIN_ID") from None
    try:
        out = sr.run_import(pack, dry_run=dry_run, book_map=book_map, keep_settings=keep_settings)
    except sr.StudyReaderImportError as e:
        typer.echo(str(e), err=True)
        raise typer.Exit(1) from None
    typer.echo(out.text())
    if report:
        report.write_text(json.dumps(out.as_json(), indent=2, ensure_ascii=False))
        typer.echo(f"full report: {report}")
    if not out.ok:
        raise typer.Exit(2)


@web_app.command("open")
def web_open(url: str = typer.Argument(..., help="The page's address.")) -> None:
    """Fetch a page into the library as a web book (Read only)."""
    from .db import get_db
    from .ingest import web, webbook

    try:
        book_id, existed = webbook.open_page(url)
    except web.WebError as e:
        typer.echo(str(e), err=True)
        raise typer.Exit(1) from None
    b = get_db().one("SELECT title FROM books WHERE id = ?", [book_id])
    typer.echo(f"book {book_id}: {b['title']}" + (" (already in the library)" if existed else ""))


@web_app.command("refresh")
def web_refresh(
    imported: bool = typer.Option(False, "--imported", help="The web pages imported from Study Reader (book_imports with an address)."),
    book: list[int] = typer.Option(None, "--book", help="A web book to fetch again (repeatable)."),
) -> None:
    """Fetch web books again in place (Fetch a fresh copy), reporting per book what came and what
    was not found again. --imported turns the PDF snapshots imported from Study Reader into web
    books, keeping their chats, passages, notes, cards and reading position; a page already a web
    book is left alone, so running it again changes nothing. No model is called."""
    from .ingest import web, webbook

    if not imported and not book:
        raise typer.BadParameter("say which: --imported, or --book ID")
    if imported:
        reps = webbook.refresh_imported(log=typer.echo)
        typer.echo(f"{len(reps)} book(s) fetched")
    for book_id in book or []:
        try:
            for line in webbook.refetch(book_id).lines():
                typer.echo(line)
        except web.WebError as e:
            typer.echo(f"book {book_id}: {e}", err=True)


@colab_app.command("sign-in")
def colab_sign_in() -> None:
    """Sign the colab command in to Google, once (run in a terminal: on the server, `docker exec
    -it margin-web margin colab sign-in`). It prints an address to open in a browser; paste back the
    code Google shows. The sign-in is kept in $MARGIN_HOME/colab/, never in git or the image."""
    import subprocess

    from .audio import colab
    from .config import get_settings

    base = colab.colab_dir(get_settings().home)
    base.mkdir(parents=True, exist_ok=True)
    exe = colab.colab_exe()
    if exe is None:
        typer.echo(colab.NO_CLI, err=True)
        raise typer.Exit(1)
    subprocess.run([exe, "--config", str(base / "sessions.json"), "sessions"], env=colab.cli_env(base), cwd=str(base), check=False)
    if colab.signed_in(base):
        colab.keyring_file(base).chmod(0o600)
        (base / "failed").unlink(missing_ok=True)
        typer.echo("Margin is signed in to Colab. Render on Colab works now.")
    else:
        typer.echo("Not signed in yet: run this again and paste the code Google shows.", err=True)
        raise typer.Exit(1)


@colab_app.command("status")
def colab_status() -> None:
    """Whether rendering can run, and what the watcher is doing."""
    from .audio import render

    v = render.colab_view()
    typer.echo(f"colab command: {'installed' if v['cli'] else 'missing'}; signed in: {'yes' if v['signed_in'] else 'no'}; free disk: {v['free_gb']} GB")
    typer.echo(f"watcher: {'running' if v['running'] else 'idle'}; {v['phase'] or 'nothing yet'}: {v['message'] or ''}")
    if v["failed"]:
        typer.echo(f"last failure: {v['failed']}")


@colab_app.command("stop")
def colab_stop() -> None:
    """Stop rendering and release the Colab GPU (runs the watcher here until it has)."""
    from .audio import colab
    from .config import get_settings

    base, audio = colab.colab_dir(get_settings().home), colab.audio_dir(get_settings().home)
    colab.request_stop(base)
    colab.run_watcher(base, audio)
    typer.echo(colab.read_state(base).get("message") or "stopped")


@app.command()
def serve(host: str = "127.0.0.1", port: int = 8000, reload: bool = False) -> None:
    """Run the API and the web UI."""
    import uvicorn

    _setup()
    from . import access
    from .config import get_settings

    if host not in ("127.0.0.1", "localhost", "::1") and not get_settings().server_token and not access.configured():
        typer.echo(
            "warning: serving beyond this machine without an access token. Anyone who can reach this port can read your books and "
            "spend your Claude usage. Set [server] token in config.toml (or MARGIN_TOKEN), put it behind Cloudflare Access (MARGIN_ACCESS_TEAM / _AUD), "
            "or keep the default host and use `tailscale serve`."
        )
    uvicorn.run("margin.api.app:app", host=host, port=port, reload=reload, log_level="info")
