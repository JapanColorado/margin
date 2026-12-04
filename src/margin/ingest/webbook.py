"""Web books: a page fetched into the library (`open_page`), fetched again in place (`refetch`),
and the web pages imported from Study Reader as PDF snapshots turned into web books
(`refresh_imported`). docs/margin-plan.md 5.7.

A web book is a book of format `web`: `books.source_url` is its address, `source_path` the folder
holding its images, and each part of the article (a post's text, its comments, a tab of a wiki
page) is one row of `pages`, Markdown as an EPUB's documents are (source `web`, or `web-comments`
for comments, which pipeline/reader.web_units makes a unit of their own and which are left out of
the chunks a concept map is made from). Its chapters, chunks and Reader units are written at once,
with no model, and it is Read only until the owner switches it to Study.

Fetch a fresh copy keeps the book's id and everything hung on it. Chapters are matched by title
(then by place when the count is unchanged) and units within them by title, so a matched one keeps
its id, reading marks and chats; a unit whose text changed loses its laid-out stops (Study mode
lays it out again). Every passage and note is then found again from its quote and the text around
it (anchors.place). One whose text is gone from the page is left unplaced: it keeps its quote, its
context and its page, the chat or note still shows it, and anchors.replace_unplaced tries again
whenever the book's units change. The reading position moves to where the text last opened is now.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path

from .. import anchors as anchors_mod
from ..config import Settings, get_settings
from ..db import DB, get_db
from ..util import jdump, jload, now_iso
from . import web
from .chunk import chunk_chapter

OLD_USED = "2000-01-01T00:00:00+00:00"  # a chat base marked as long unused (chat.chat_base writes a new one)


def url_hash(url: str) -> str:
    return hashlib.sha256(f"web:{url}".encode()).hexdigest()


def folder_for(s: Settings, digest: str) -> Path:
    return s.books_dir / "web" / digest[:16]


@dataclass
class NewChapter:
    title: str
    pages: list[tuple[str, str]]  # (markdown, source)


@dataclass
class Report:
    book_id: int
    title: str
    url: str
    chapters: int = 0
    units: int = 0
    images: int = 0
    placed: int = 0
    unplaced: list[dict] = field(default_factory=list)  # {table, id, quote}
    kept_units: int = 0
    changed_units: int = 0
    dropped_chapters: list[str] = field(default_factory=list)
    position: str | None = None
    converted: bool = False  # was a PDF snapshot

    def lines(self) -> list[str]:
        out = [
            f"book {self.book_id}: {self.title} ({self.url})",
            f"  {'turned from a PDF snapshot into a web book; ' if self.converted else ''}{self.chapters} chapter(s), {self.units} unit(s), {self.images} image(s)",
            f"  passages and notes found again: {self.placed}; not found: {len(self.unplaced)}",
        ]
        out += [f"    not found ({u['table']} {u['id']}): {u['quote'][:90]!r}" for u in self.unplaced]
        if self.kept_units or self.changed_units:
            out.append(f"  units kept: {self.kept_units}, of which changed: {self.changed_units}")
        out += [f"  chapter no longer on the page: {t}" for t in self.dropped_chapters]
        if self.position:
            out.append(f"  reading position: {self.position}")
        return out

    def view(self) -> dict:
        return {
            "book_id": self.book_id, "title": self.title, "url": self.url, "chapters": self.chapters, "units": self.units,
            "images": self.images, "placed": self.placed, "unplaced": self.unplaced, "kept_units": self.kept_units,
            "changed_units": self.changed_units, "dropped_chapters": self.dropped_chapters, "position": self.position, "converted": self.converted,
        }  # fmt: skip


def _chapters(article: web.Article, images: web.Images) -> list[NewChapter]:
    out = []
    for ch in article.chapters:
        pages = []
        for k, part in enumerate(ch.parts):
            title = part.title or (ch.title if k == 0 else "")
            md = web.part_markdown(web.Part(title, part.html, part.byline, part.comments), images)
            if md.strip():
                pages.append((md, "web-comments" if part.comments else "web"))
        if pages:
            out.append(NewChapter(ch.title, pages))
    if not out:
        raise web.WebError("No text was found on that page.")
    return out


def _write_chunks(con, book_id: int, chapter_id: int, first_page: int, pages: list[tuple[str, str]]) -> None:
    body = [(first_page + k, md) for k, (md, src) in enumerate(pages) if src != "web-comments"]
    chunks = chunk_chapter(body) if body else []
    con.executemany(
        "INSERT INTO chunks (book_id, chapter_id, ord, section, kind, page_start, page_end, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [(book_id, chapter_id, i, c.section, c.kind, c.page_start, c.page_end, c.text) for i, c in enumerate(chunks)],
    )


def _insert_units(con, book_id: int, chapter_id: int, drafts) -> int:
    for ord_, u in enumerate(drafts):
        con.execute(
            "INSERT INTO reader_units (book_id, chapter_id, ord, title, page_start, page_end, n_words, blocks, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'text', ?)",
            [book_id, chapter_id, ord_, u.title, u.blocks[0]["page"], u.blocks[-1]["page"], u.n_words, jdump(u.blocks), now_iso()],
        )
    return len(drafts)


def open_page(url: str, db: DB | None = None, settings: Settings | None = None) -> tuple[int, bool]:
    """Fetch a page into the library as a web book (Read only). Returns (book_id, already there:
    the same address was opened before, so that book is returned as it is)."""
    db = db or get_db()
    s = settings or get_settings()
    url = web.normalize_url(url)
    digest = url_hash(url)
    row = db.one("SELECT id FROM books WHERE sha256 = ? OR (format = 'web' AND source_url = ?)", [digest, url])
    if row is not None:
        return row["id"], True
    article = web.fetch_article(url)
    folder = folder_for(s, digest)
    images = web.Images(folder)
    chapters = _chapters(article, images)
    from ..pipeline.reader import web_units

    with db.tx() as con:
        n_pages = sum(len(c.pages) for c in chapters)
        book_id = con.execute(
            "INSERT INTO books (title, author, format, source_path, sha256, n_pages, created_at, mode, source_url) VALUES (?, ?, 'web', ?, ?, ?, ?, 'read', ?)",
            [article.title, article.author or None, str(folder), digest, n_pages, now_iso(), url],
        ).lastrowid
        page = 1
        for k, ch in enumerate(chapters):
            con.executemany(
                "INSERT INTO pages (book_id, page_no, raw_text, markdown, source, needs_model) VALUES (?, ?, ?, ?, ?, 0)",
                [(book_id, page + j, md, md, src) for j, (md, src) in enumerate(ch.pages)],
            )
            cid = con.execute(
                "INSERT INTO chapters (book_id, number, ord, title, page_start, page_end) VALUES (?, NULL, ?, ?, ?, ?)",
                [book_id, k, ch.title, page, page + len(ch.pages) - 1],
            ).lastrowid
            _write_chunks(con, book_id, cid, page, ch.pages)
            page += len(ch.pages)
    for c in db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]):
        with db.tx() as con:
            _insert_units(con, book_id, c["id"], web_units(db, c))
    db.kv_set(f"web_fetched:{book_id}", now_iso())
    return book_id, False


# ---------------------------------------------------------------------- a fresh copy


def _norm(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (title or "").lower()).strip()


def _match(old: list[str], new: list[str]) -> dict[int, int]:
    """new index -> old index: the same title first (in order), then the same place when the
    counts agree."""
    out: dict[int, int] = {}
    used: set[int] = set()
    for k, t in enumerate(new):
        j = next((j for j, o in enumerate(old) if j not in used and _norm(o) == _norm(t) and _norm(t)), None)
        if j is not None:
            out[k] = j
            used.add(j)
    if len(old) == len(new):
        for k in range(len(new)):
            if k not in out and k not in used:
                out[k] = k
                used.add(k)
    return out


def _probe(blocks: list[dict]) -> str:
    """Some text from the start of a unit, to find where it went."""
    text = " ".join(str(b.get("md") or "") for b in blocks if b.get("type") not in ("heading", "figure"))
    return text[:240]


def refetch(book_id: int, db: DB | None = None, settings: Settings | None = None, *, article: web.Article | None = None) -> Report:
    """Fetch a web book's page again and put it in place (module docstring). A book that is a PDF
    snapshot of a web page (imported from Study Reader) becomes a web book here."""
    db = db or get_db()
    s = settings or get_settings()
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book is None:
        raise web.WebError("No such book.")
    url = book["source_url"] or db.val("SELECT source_url FROM book_imports WHERE book_id = ? AND source_url IS NOT NULL ORDER BY id LIMIT 1", [book_id])
    if not url:
        raise web.WebError("This book has no web address to fetch.")
    url = web.normalize_url(url)
    article = article or web.fetch_article(url)
    digest = url_hash(url)
    folder = folder_for(s, digest)
    images = web.Images(folder)
    chapters = _chapters(article, images)
    converted = book["format"] != "web"
    # A converted book keeps its title, and so does one the owner renamed.
    rep = Report(book_id, book["title"] if converted or book["renamed"] else article.title, url, converted=converted)

    # What the reader had: their place, and where each read unit started.
    old_units = [
        dict(r) for r in db.all("SELECT u.*, c.ord AS c_ord FROM reader_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.book_id = ? ORDER BY c.ord, u.ord", [book_id])
    ]
    marks = [(u["id"], _probe(jload(u["blocks"], [])), u["read_at"], u["opened_at"], u["read_seconds"]) for u in old_units if u["read_at"] or u["opened_at"]]
    last_opened = max((u for u in old_units if u["opened_at"]), key=lambda u: u["opened_at"], default=None)
    last_page_text = None
    if last_opened is None:
        lp = db.val("SELECT last_page FROM book_imports WHERE book_id = ? AND last_page IS NOT NULL ORDER BY id LIMIT 1", [book_id])
        if lp is not None:
            last_page_text = db.val("SELECT COALESCE(markdown, raw_text) FROM pages WHERE book_id = ? AND page_no = ?", [book_id, lp])
    citations = db.all("SELECT nc.node_id, nc.quote, ch.chapter_id FROM node_citations nc JOIN chunks ch ON ch.id = nc.chunk_id WHERE ch.book_id = ?", [book_id])

    from ..pipeline.reader import UnitDraft, web_units

    old_chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    match = _match([c["title"] for c in old_chapters], [c.title for c in chapters])
    kept_ids = {old_chapters[j]["id"] for j in match.values()}
    with db.tx() as con:
        con.execute("DELETE FROM pages WHERE book_id = ?", [book_id])
        con.execute("DELETE FROM chunks WHERE book_id = ?", [book_id])  # node_citations go with them: put back below
        con.execute("UPDATE chapters SET ord = -1 - ord WHERE book_id = ?", [book_id])
        page = 1
        ids: list[int] = []
        for k, ch in enumerate(chapters):
            con.executemany(
                "INSERT INTO pages (book_id, page_no, raw_text, markdown, source, needs_model) VALUES (?, ?, ?, ?, ?, 0)",
                [(book_id, page + j, md, md, src) for j, (md, src) in enumerate(ch.pages)],
            )
            span = (page, page + len(ch.pages) - 1)
            if k in match:
                cid = old_chapters[match[k]]["id"]
                con.execute("UPDATE chapters SET ord = ?, title = ?, page_start = ?, page_end = ?, number = NULL WHERE id = ?", [k, ch.title, *span, cid])
            else:
                cid = con.execute("INSERT INTO chapters (book_id, number, ord, title, page_start, page_end) VALUES (?, NULL, ?, ?, ?, ?)", [book_id, k, ch.title, *span]).lastrowid
            ids.append(cid)
            _write_chunks(con, book_id, cid, page, ch.pages)
            page += len(ch.pages)
        # Chapters no longer on the page: their chats and chat bases move to the nearest chapter
        # that is (by place), then they go (with any concepts made from them).
        for j, c in enumerate(old_chapters):
            if c["id"] in kept_ids:
                continue
            to = ids[min(j, len(ids) - 1)]
            con.execute("UPDATE chats SET chapter_id = ? WHERE chapter_id = ?", [to, c["id"]])
            con.execute("UPDATE chat_base_texts SET chapter_id = ? WHERE chapter_id = ?", [to, c["id"]])
            con.execute("DELETE FROM chapters WHERE id = ?", [c["id"]])
            rep.dropped_chapters.append(c["title"])
        con.execute(
            "UPDATE books SET format = 'web', source_path = ?, source_url = ?, n_pages = ?, author = COALESCE(?, author), title = ? WHERE id = ?",
            [str(folder), url, page - 1, article.author or None, rep.title, book_id],
        )
        if converted and not con.execute("SELECT 1 FROM books WHERE sha256 = ? AND id != ?", [digest, book_id]).fetchone():
            con.execute("UPDATE books SET sha256 = ? WHERE id = ?", [digest, book_id])

    # Units, chapter by chapter: a unit of the same title keeps its id and marks.
    changed: list[int] = []
    for cid in ids:
        ch = db.one("SELECT * FROM chapters WHERE id = ?", [cid])
        drafts: list[UnitDraft] = web_units(db, ch)
        olds = db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [cid])
        pairs = _match([u["title"] for u in olds], [d.title for d in drafts]) if olds else {}
        with db.tx() as con:
            con.execute("UPDATE reader_units SET ord = -1 - ord WHERE chapter_id = ?", [cid])
            for k, d in enumerate(drafts):
                if k in pairs:
                    o = olds[pairs[k]]
                    blocks = jdump(d.blocks)
                    con.execute(
                        "UPDATE reader_units SET ord = ?, title = ?, page_start = ?, page_end = ?, n_words = ?, blocks = ? WHERE id = ?",
                        [k, d.title, d.blocks[0]["page"], d.blocks[-1]["page"], d.n_words, blocks, o["id"]],
                    )
                    rep.kept_units += 1
                    if blocks != o["blocks"]:
                        changed.append(o["id"])
                        con.execute("DELETE FROM reader_stops WHERE unit_id = ?", [o["id"]])
                        con.execute("DELETE FROM reader_anchors WHERE unit_id = ?", [o["id"]])
                        con.execute("UPDATE reader_units SET status = 'text' WHERE id = ?", [o["id"]])
                else:
                    con.execute(
                        "INSERT INTO reader_units (book_id, chapter_id, ord, title, page_start, page_end, n_words, blocks, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'text', ?)",
                        [book_id, cid, k, d.title, d.blocks[0]["page"], d.blocks[-1]["page"], d.n_words, jdump(d.blocks), now_iso()],
                    )
            gone = [o["id"] for j, o in enumerate(olds) if j not in pairs.values()]
            for uid in gone:
                con.execute("DELETE FROM reader_units WHERE id = ?", [uid])
        rep.units += len(drafts)
    rep.changed_units = len(changed)
    rep.chapters = len(ids)
    rep.images = len(images.files)

    text = anchors_mod.BookText(db, book_id)
    unit_ids = {u.id for u in text.units}
    # Concepts' citations, found again in the new chunks of their chapter.
    if citations:
        chunks = {}
        for r in db.all("SELECT id, chapter_id, text FROM chunks WHERE book_id = ?", [book_id]):
            chunks.setdefault(r["chapter_id"], []).append((r["id"], anchors_mod.reduced(r["text"])))
        with db.tx() as con:
            for c in citations:
                q = anchors_mod.reduced(c["quote"])
                hit = next((cid for cid, t in chunks.get(c["chapter_id"], []) if q and q in t), None)
                if hit is None:
                    hit = next((cid for rows in chunks.values() for cid, t in rows if q and q in t), None)
                if hit is not None:
                    con.execute("INSERT INTO node_citations (node_id, chunk_id, quote) VALUES (?, ?, ?)", [c["node_id"], hit, c["quote"]])

    # Passages and notes, found again from their quotes. A converted book's pages were a PDF's,
    # so the stored page says nothing about where the text is now: the whole book is searched.
    for table in anchors_mod.TABLES:
        rows = db.all(f"SELECT id, unit_id, quote, context_before, context_after, page FROM {table} WHERE book_id = ? AND quote != ''", [book_id])
        for r in rows:
            prefer = r["unit_id"] if r["unit_id"] in unit_ids else None
            a = anchors_mod.place(db, book_id, r["quote"], r["context_before"], r["context_after"], None if converted else r["page"], text=text, unit_id=prefer)
            if a is not None:
                a.page = r["page"]
                db.update(table, r["id"], **a.columns())
                rep.placed += 1
            else:
                db.run(f"UPDATE {table} SET unit_id = NULL, start_block = NULL, start_offset = NULL, end_block = NULL, end_offset = NULL WHERE id = ?", [r["id"]])
                rep.unplaced.append({"table": table, "id": r["id"], "quote": r["quote"]})

    # Reading marks of units that went: carried to the unit their text is in now.
    for uid, probe, read_at, opened_at, secs in marks:
        if uid in unit_ids:
            continue
        a = anchors_mod.place(db, book_id, probe, text=text) if probe else None
        if a is None:
            continue
        db.run(
            "UPDATE reader_units SET read_at = COALESCE(read_at, ?), opened_at = MAX(COALESCE(opened_at, ''), COALESCE(?, '')), read_seconds = read_seconds + ? WHERE id = ?",
            [read_at, opened_at, secs or 0, a.unit_id],
        )
        db.run("UPDATE reader_units SET opened_at = NULL WHERE id = ? AND opened_at = ''", [a.unit_id])
    if last_page_text:
        a = anchors_mod.place(db, book_id, last_page_text[:400], text=text)
        if a is not None:
            db.run("UPDATE reader_units SET opened_at = ? WHERE id = ? AND opened_at IS NULL", [now_iso(), a.unit_id])
    pos = db.one(
        "SELECT u.title, c.title AS chapter FROM reader_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.book_id = ? AND u.opened_at IS NOT NULL ORDER BY u.opened_at DESC LIMIT 1",
        [book_id],
    )
    if pos is not None:
        rep.position = f"{pos['chapter']}: {pos['title']}" if pos["title"] != pos["chapter"] else pos["title"]

    # Concepts of a Study book are placed in its units again; narrations of changed units go;
    # new chats write a new base (old chats keep theirs, byte for byte).
    from ..pipeline.reader import ensure_units

    for cid in ids:
        ensure_units(db, cid)
    if changed:
        marks_ = ",".join("?" for _ in changed)
        db.run(f"DELETE FROM narrations WHERE unit_id IN ({marks_})", changed)
    db.run("UPDATE chat_base_texts SET used_at = ? WHERE book_id = ?", [OLD_USED, book_id])
    # Images no page uses any more.
    if folder.is_dir():
        for f in folder.iterdir():
            if f.is_file() and f.name not in images.files:
                f.unlink(missing_ok=True)
    db.kv_set(f"web_fetched:{book_id}", now_iso())
    return rep


# ---------------------------------------------------------------------- the imported ones


def imported(db: DB) -> list:
    """Books imported from Study Reader as web pages (book_imports.source_url), each once."""
    return db.all(
        """SELECT bi.*, b.format AS format FROM book_imports bi LEFT JOIN books b ON b.id = bi.book_id
           WHERE bi.source_url IS NOT NULL AND bi.source_url != '' ORDER BY bi.id"""
    )


def refresh_imported(db: DB | None = None, settings: Settings | None = None, *, log=print) -> list[Report]:
    """Turn the web pages imported from Study Reader into web books, in place: a PDF snapshot in
    the library is fetched again as its web book (refetch: its chats, passages, notes, cards and
    reading position kept); one whose file was missing is fetched as a new web book, and its
    chats and notes (kept with no book) are attached to it. One that is a web book already is left
    as it is (Fetch a fresh copy updates it), so a second run fetches nothing."""
    db = db or get_db()
    s = settings or get_settings()
    out: list[Report] = []
    for bi in imported(db):
        url = bi["source_url"]
        try:
            if bi["book_id"] is not None and bi["format"] == "web":
                log(f"book {bi['book_id']}: {bi['title']}: a web book already, left as it is")
                continue
            if bi["book_id"] is not None:
                rep = refetch(bi["book_id"], db, s)
            else:
                book_id, _ = open_page(url, db, s)
                with db.tx() as con:
                    con.execute("UPDATE book_imports SET book_id = ?, matched = 'fetched', updated_at = ? WHERE id = ?", [book_id, now_iso(), bi["id"]])
                    con.execute("UPDATE chats SET book_id = ? WHERE book_id IS NULL AND source_book = ?", [book_id, bi["source_ref"]])
                    con.execute("UPDATE notes SET book_id = ? WHERE book_id IS NULL AND source_book = ?", [book_id, bi["source_ref"]])
                    con.execute(
                        "UPDATE passages SET book_id = ? WHERE book_id IS NULL AND message_id IN (SELECT m.id FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.source_book = ?)",
                        [book_id, bi["source_ref"]],
                    )
                book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
                rep = Report(book_id, book["title"], url, chapters=db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [book_id], 0))
                rep.units = db.val("SELECT COUNT(*) FROM reader_units WHERE book_id = ?", [book_id], 0)
                rep.placed = anchors_mod.replace_unplaced(db, book_id)
                for table in anchors_mod.TABLES:
                    for r in db.all(f"SELECT id, quote FROM {table} WHERE book_id = ? AND unit_id IS NULL AND quote != ''", [book_id]):
                        rep.unplaced.append({"table": table, "id": r["id"], "quote": r["quote"]})
        except (web.WebError, Exception) as e:  # noqa: BLE001 - one page failing does not stop the others
            log(f"{bi['source_ref']}: {bi['title']}: not fetched: {e}")
            continue
        for line in rep.lines():
            log(line)
        out.append(rep)
    return out
