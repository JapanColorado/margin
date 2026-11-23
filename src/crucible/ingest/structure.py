"""Adding a book: copy it into the library, read its structure, store pages and chapters.

Local only, except for PDFs without bookmarks, where a cheap model reads one-line page
digests to find the chapter starts (see `detect_chapters_with_model`).
"""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path

from ..config import Settings, get_settings
from ..db import DB, get_db
from ..llm import LLM
from ..pipeline import prompts
from ..util import now_iso
from . import epub as epub_mod
from . import pdf as pdf_mod
from . import pdf_repair
from .pdf import ChapterSpan


class BookError(ValueError):
    pass


def add_book(path: str | Path, db: DB | None = None, settings: Settings | None = None) -> tuple[int, bool]:
    """Register a PDF or EPUB. Returns (book_id, needs_structure_job).

    `needs_structure_job` is True when the file gave no chapter structure and a model has to
    find it."""
    db = db or get_db()
    s = settings or get_settings()
    src = Path(path)
    if not src.exists():
        raise BookError(f"no such file: {src}")
    fmt = src.suffix.lower().lstrip(".")
    if fmt not in ("pdf", "epub"):
        raise BookError("only PDF and EPUB files are supported")
    digest = hashlib.sha256(src.read_bytes()).hexdigest()
    existing = db.one("SELECT id, source_path FROM books WHERE sha256 = ?", [digest])
    if existing:
        if not Path(existing["source_path"]).exists():
            # The database came from another machine (or the library copy was deleted): put the
            # file back and point the book at it. Everything built for it is kept.
            s.books_dir.mkdir(parents=True, exist_ok=True)
            dest = s.books_dir / f"{digest[:16]}.{fmt}"
            shutil.copyfile(src, dest)
            if fmt == "pdf":
                pdf_repair.unclip(dest)
            db.update("books", existing["id"], source_path=str(dest))
        return existing["id"], db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [existing["id"]], 0) == 0

    s.books_dir.mkdir(parents=True, exist_ok=True)
    dest = s.books_dir / f"{digest[:16]}.{fmt}"
    if not dest.exists():
        shutil.copyfile(src, dest)

    notes: list[str] = []
    if fmt == "pdf":
        n_fixed = pdf_repair.unclip(dest)
        if n_fixed:
            notes.append(
                f"This PDF's pages were magnified and clipped (the right edge and bottom of each page were cut off); "
                f"restored the hidden content on {n_fixed} pages of the library copy."
            )
        info = pdf_mod.pdf_info(dest)
        with pdf_mod.open_pdf(dest) as doc:
            spans = pdf_mod.chapters_from_toc(info.toc, info.n_pages, doc)
            _fill_missing_numbers(spans)
            pages = [(p, pdf_mod.page_text(doc, p), int(pdf_mod.page_needs_model(doc, p))) for p in range(1, doc.page_count + 1)]
        title, author, n_pages = info.title, info.author, info.n_pages
        page_rows = [(p, raw, None, None, needs) for p, raw, needs in pages]
    else:
        info = epub_mod.read_epub(dest)
        spans = info.chapters
        title, author, n_pages = info.title, info.author, len(info.docs)
        page_rows = [(i + 1, d.markdown, d.markdown, "local", 0) for i, d in enumerate(info.docs)]
        if n_pages == 0:
            raise BookError("this EPUB has no readable content documents")

    with db.tx() as con:
        cur = con.execute(
            "INSERT INTO books (title, author, format, source_path, sha256, n_pages, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [title, author, fmt, str(dest), digest, n_pages, now_iso()],
        )
        book_id = cur.lastrowid
        con.executemany(
            "INSERT INTO pages (book_id, page_no, raw_text, markdown, source, needs_model) VALUES (?, ?, ?, ?, ?, ?)",
            [(book_id, *row) for row in page_rows],
        )
        _insert_chapters(con, book_id, spans)
    if notes:
        db.kv_set(f"book_notes:{book_id}", notes)
    return book_id, len(spans) == 0


def _insert_chapters(con, book_id: int, spans: list[ChapterSpan]) -> None:
    con.executemany(
        "INSERT INTO chapters (book_id, number, ord, title, page_start, page_end) VALUES (?, ?, ?, ?, ?, ?)",
        [(book_id, c.number, i, c.title, c.page_start, c.page_end) for i, c in enumerate(spans)],
    )


def _fill_missing_numbers(spans: list[ChapterSpan]) -> None:
    """A chapter whose number could not be read but whose neighbours are n-1 and n+1 is n."""
    for i, c in enumerate(spans):
        if c.number is None and 0 < i < len(spans) - 1:
            a, b = spans[i - 1].number, spans[i + 1].number
            if a is not None and b is not None and b - a == 2:
                c.number = a + 1


async def detect_chapters_with_model(llm: LLM, book_id: int, db: DB | None = None, job_id: int | None = None) -> int:
    """For a PDF with no bookmarks: find chapter starts from page digests. Returns the count."""
    db = db or get_db()
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book["format"] != "pdf":
        return 0
    with pdf_mod.open_pdf(book["source_path"]) as doc:
        digests = "\n".join(f"{p}: {pdf_mod.page_digest(doc, p)}" for p in range(1, doc.page_count + 1))
        n_pages = doc.page_count
    out = await llm.structured(
        "structure", prompts.STRUCTURE_SYSTEM, prompts.STRUCTURE_TASK.format(digests=digests), prompts.STRUCTURE_SCHEMA, job_id=job_id
    )
    starts = sorted(
        {int(c["start_page"]): c for c in out.get("chapters", []) if 1 <= int(c["start_page"]) <= n_pages}.items()
    )
    spans = []
    for i, (page, c) in enumerate(starts):
        end = starts[i + 1][0] - 1 if i + 1 < len(starts) else n_pages
        spans.append(ChapterSpan(c.get("number"), c["title"].strip(), page, max(page, end)))
    if not spans:  # last resort: the whole book as one unit
        spans = [ChapterSpan(None, book["title"], 1, n_pages)]
    with db.tx() as con:
        con.execute("DELETE FROM chapters WHERE book_id = ?", [book_id])
        _insert_chapters(con, book_id, spans)
    return len(spans)
