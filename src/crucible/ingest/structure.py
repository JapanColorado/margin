"""Adding a book: copy it into the library, read its structure, store pages and chapters.

Local only, except for PDFs without bookmarks, where a cheap model reads one-line page
digests to find the chapter starts (see `detect_chapters_with_model`).
"""

from __future__ import annotations

import difflib
import hashlib
import shutil
import statistics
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
        same = _same_book_fuller_copy(db, spans, {p: raw for p, raw, _ in pages}, n_pages)
        if same is not None:
            _relink(db, s, same, dest, digest, n_pages, spans, page_rows, notes)
            return same, False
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


def _words_alike(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, a.split(), b.split(), autojunk=False).ratio()


def _same_book_fuller_copy(db: DB, spans: list[ChapterSpan], text: dict[int, str], n_pages: int) -> int | None:
    """Is this PDF another copy of a book already in the library: the same pages in the same
    places, and at least as many of them (the whole book where the library has an excerpt, or a
    cleaner export of the same edition)? Returns that book's id.

    The file's checksum is different, so the evidence has to be the content, and it has to be
    strong, because everything built for the book cites page numbers: every chapter the library
    knows must start on the same page under the same title here, and a spread of the stored
    pages must read the same, page for page."""
    for book in db.all("SELECT id, n_pages FROM books WHERE format = 'pdf' ORDER BY id"):
        if n_pages < book["n_pages"]:
            continue
        chapters = db.all("SELECT title, page_start, page_end FROM chapters WHERE book_id = ? ORDER BY ord", [book["id"]])
        if not chapters or len(spans) < len(chapters):
            continue
        if any((c["title"], c["page_start"]) != (sp.title, sp.page_start) for c, sp in zip(chapters, spans)):
            continue
        # Only the last known chapter may have been cut short by the end of an excerpt.
        if any(c["page_end"] != sp.page_end for c, sp in zip(chapters[:-1], spans)):
            continue
        stored = {r["page_no"]: r["raw_text"] for r in db.all("SELECT page_no, raw_text FROM pages WHERE book_id = ?", [book["id"]])}
        wordy = sorted(p for p, t in stored.items() if len(t.split()) >= 40 and p in text)
        if len(wordy) < min(8, book["n_pages"]):
            continue
        step = max(1, len(wordy) // 80)
        scores = [_words_alike(stored[p], text[p]) for p in wordy[::step]]
        if statistics.median(scores) >= 0.9 and sum(x >= 0.75 for x in scores) >= 0.9 * len(scores):
            return book["id"]
    return None


def _relink(db: DB, s: Settings, book_id: int, dest: Path, digest: str, n_pages: int, spans: list[ChapterSpan], page_rows: list[tuple], notes: list[str]) -> None:
    """Point an existing book at another copy of its file (see `_same_book_fuller_copy`).
    Everything built for it is kept: stored pages and their transcriptions are left as they
    are, pages and chapters the old file did not have are added."""
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    chapters = db.all("SELECT id, title, number, page_end FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    notes = list(notes)
    grown = n_pages - book["n_pages"]
    notes.append(
        f"Re-linked to another copy of this book's file ({n_pages} pages, was {book['n_pages']}); everything built so far is kept."
        + (f" {len(spans) - len(chapters)} chapter(s) and {grown} pages are new." if grown else "")
    )
    with db.tx() as con:
        con.execute("UPDATE books SET source_path = ?, sha256 = ?, n_pages = ? WHERE id = ?", [str(dest), digest, n_pages, book_id])
        have = {r["page_no"] for r in con.execute("SELECT page_no FROM pages WHERE book_id = ?", [book_id]).fetchall()}
        con.executemany(
            "INSERT INTO pages (book_id, page_no, raw_text, markdown, source, needs_model) VALUES (?, ?, ?, ?, ?, ?)",
            [(book_id, *row) for row in page_rows if row[0] not in have],
        )
        for i, (c, sp) in enumerate(zip(chapters, spans)):
            if c["page_end"] != sp.page_end:
                con.execute("UPDATE chapters SET page_end = ? WHERE id = ?", [sp.page_end, c["id"]])
                if con.execute("SELECT 1 FROM chunks WHERE chapter_id = ? LIMIT 1", [c["id"]]).fetchone():
                    notes.append(f"\"{c['title']}\" was processed from the shorter file, which ended at page {c['page_end']}; the chapter runs to page {sp.page_end}.")
            if c["number"] is None and sp.number is not None:
                con.execute("UPDATE chapters SET number = ? WHERE id = ?", [sp.number, c["id"]])
        con.executemany(
            "INSERT INTO chapters (book_id, number, ord, title, page_start, page_end) VALUES (?, ?, ?, ?, ?, ?)",
            [(book_id, c.number, i, c.title, c.page_start, c.page_end) for i, c in enumerate(spans) if i >= len(chapters)],
        )
    db.kv_set(f"book_notes:{book_id}", notes)
    old = Path(book["source_path"])
    if old != dest and old.parent == s.books_dir and old.exists():
        old.unlink()  # the library's copy of the file this one replaces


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
