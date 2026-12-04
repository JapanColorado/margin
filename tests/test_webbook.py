"""Fetch a fresh copy (ingest/webbook.refetch) and turning the web pages imported from Study Reader
as PDF snapshots into web books (`margin web refresh --imported`), against recorded answers."""

from __future__ import annotations

import pymupdf
import pytest

from margin import anchors
from margin.ingest import webbook
from margin.ingest.structure import add_book
from margin.pipeline import reader
from margin.pipeline.build import Builder, JobCtx
from margin.util import jload, now_iso

from .cards_util import quiz_cards
from .webfake import FakeWeb, comment, post

S1 = "Zorblatts are small creatures that live in teapots and sing at dawn."
S2 = "They prefer cold tea to warm tea, and they hum when the kettle boils."
GONE = "Every zorblatt keeps a tiny diary written in invisible ink."
S3 = "A healthy zorblatt rinses its teapot every morning before singing."


def body(with_gone: bool = True, extra: str = "") -> str:
    para1 = " ".join([S1, S2] * 12)
    gone = f"<p>{GONE} It is never read by anyone.</p>" if with_gone else ""
    return f"<h1>Habits</h1><p>{para1}</p>{gone}<h1>Care</h1><p>{' '.join([S3] * 40)}</p>{extra}"


@pytest.fixture
def fweb(monkeypatch):
    return FakeWeb(monkeypatch)


def serve_post(fweb, html: str, comments=None) -> None:
    fweb.gql["post(input"] = {"post": {"result": post("p1", "On Zorblatts", html)}}
    fweb.gql["postCommentsTop"] = {"comments": {"results": comments if comments is not None else [comment("c1", None, 4)]}}


def chat_with_passage(db, book_id: int, quote: str, title: str = "A chat", source_book: str | None = None) -> tuple[int, int]:
    t = now_iso()
    chat = db.insert("chats", book_id=book_id, title=title, created_at=t, updated_at=t, source_book=source_book)
    msg = db.insert("messages", chat_id=chat, role="user", text="What does this mean?", created_at=t)
    a = anchors.place(db, book_id, quote) if book_id else None
    cols = a.columns() if a else anchors.unplaced(quote).columns()
    pid = db.insert("passages", message_id=msg, book_id=book_id, kind="text", created_at=t, **cols)
    return chat, pid


def note_on(db, book_id: int | None, quote: str, source_book: str | None = None) -> int:
    t = now_iso()
    a = anchors.place(db, book_id, quote) if book_id else None
    cols = a.columns() if a else anchors.unplaced(quote).columns()
    return db.insert("notes", book_id=book_id, body="My note", source_book=source_book, created_at=t, updated_at=t, **cols)


def test_fetch_a_fresh_copy_keeps_the_book_and_finds_anchors_again(env, fweb):
    s, db, script = env
    serve_post(fweb, body())
    book_id, _ = webbook.open_page("https://www.lesswrong.com/posts/p1/on-zorblatts")
    units = {u["title"]: u for u in db.all("SELECT * FROM reader_units WHERE book_id = ?", [book_id])}
    assert set(units) == {"On Zorblatts", "Care", "Comments"}
    chat, kept = chat_with_passage(db, book_id, S3)
    _, lost = chat_with_passage(db, book_id, GONE)
    note = note_on(db, book_id, S2)
    assert db.val("SELECT unit_id FROM passages WHERE id = ?", [kept]) == units["Care"]["id"]
    care = units["Care"]["id"]
    db.run("UPDATE reader_units SET read_at = ?, opened_at = ?, read_seconds = 90 WHERE id = ?", [now_iso(), now_iso(), care])
    db.insert("chat_base_texts", key="k1", book_id=book_id, chapter_id=units["Care"]["chapter_id"], text="old base", created_at=now_iso(), latest_at=now_iso(), used_at=now_iso())

    # The page changed: a paragraph went, a section came, the comments grew.
    serve_post(fweb, body(with_gone=False, extra="<h1>Feeding</h1><p>" + "Zorblatts eat crumbs of shortbread. " * 60 + "</p>"), [comment("c1", None, 4), comment("c2", None, 9)])
    rep = webbook.refetch(book_id)
    after = {u["title"]: u for u in db.all("SELECT * FROM reader_units WHERE book_id = ?", [book_id])}
    assert set(after) == {"On Zorblatts", "Care", "Feeding", "Comments"}
    assert after["Care"]["id"] == care and after["Care"]["read_at"] is not None and after["Care"]["read_seconds"] == 90  # kept, with its marks
    assert after["Comments"]["id"] == units["Comments"]["id"] and "Comment text c2" in after["Comments"]["blocks"]
    # Passages and notes found again; the one whose text is gone is unplaced but keeps its quote.
    p = db.one("SELECT * FROM passages WHERE id = ?", [kept])
    assert p["unit_id"] == care and p["quote"] == S3
    n = db.one("SELECT * FROM notes WHERE id = ?", [note])
    assert n["unit_id"] == after["On Zorblatts"]["id"]
    blocks = {b["i"]: b for b in jload(after["On Zorblatts"]["blocks"], [])}
    assert S2 in blocks[n["start_block"]]["md"][n["start_offset"] : n["end_offset"] + 1] or blocks[n["start_block"]]["md"][n["start_offset"] : n["end_offset"]] == S2
    gone = db.one("SELECT * FROM passages WHERE id = ?", [lost])
    assert gone["unit_id"] is None and gone["start_block"] is None and gone["quote"] == GONE
    assert rep.placed == 2 and [u["id"] for u in rep.unplaced] == [lost]
    assert rep.chapters == 1 and rep.units == 4 and not rep.converted
    # The book is the same book; a new chat will write a new base, the old chat keeps its own.
    assert db.val("SELECT COUNT(*) FROM books") == 1 and db.val("SELECT id FROM chats WHERE id = ?", [chat]) == chat
    assert db.val("SELECT used_at FROM chat_base_texts WHERE key = 'k1'") == webbook.OLD_USED
    assert script.calls == []


def snapshot_pdf(path, title: str, sections: list[tuple[str, list[str]]]):
    """A web page printed to a PDF, as Study Reader saved them: a bookmark per section."""
    doc = pymupdf.open()
    toc = []
    for heading, paras in sections:
        page = doc.new_page()
        toc.append([1, heading, doc.page_count])
        y = 72.0
        for k, text in enumerate([heading, *paras]):
            size = 16 if k == 0 else 10
            used = page.insert_textbox(pymupdf.Rect(72, y, 520, y + 300), text, fontsize=size, fontname="helv")
            y += (300 - used) + 10
    doc.set_toc(toc)
    doc.set_metadata({"title": title})
    doc.save(str(path))
    doc.close()
    return path


async def imported_pdf(db, tmp_path, name: str, title: str, sections, url: str, ref: str, last_page: int | None = None) -> int:
    """A snapshot added to the library as the import from Study Reader did, read in the Reader."""
    book_id, _ = add_book(snapshot_pdf(tmp_path / f"{name}.pdf", title, sections))
    db.run("UPDATE books SET mode = 'read', title = ? WHERE id = ?", [title, book_id])
    t = now_iso()
    db.insert("book_imports", source_ref=ref, book_id=book_id, title=title, sha256="x", source_url=url, last_page=last_page, matched="added", created_at=t, updated_at=t)
    chapters = [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]
    await Builder(JobCtx(db, None)).prepare_text(chapters)
    for c in chapters:
        reader.ensure_units(db, c)
    return book_id


async def test_refresh_imported_web_books_in_place_and_again(env, fweb, tmp_path):
    s, db, script = env
    # A wiki page, a post and a sequence, as live: PDF snapshots in the library; and a page whose
    # snapshot was missing (not in the library), with a chat and a note kept with no book.
    wiki_text = "Bayes' rule tells how much to update a belief when new evidence arrives, in proportion to how likely the evidence was."
    wiki = await imported_pdf(db, tmp_path, "wiki", "Bayes' rule", [("Main", [wiki_text + " " + S1])], "https://www.lesswrong.com/w/bayes-rule", "study-reader:book:1", last_page=1)
    post_id = await imported_pdf(
        db,
        tmp_path,
        "post",
        "On Zorblatts",
        [("Habits", [" ".join([S1, S2] * 6), GONE]), ("Care", [" ".join([S3] * 10)])],
        "https://www.lesswrong.com/posts/p1/on-zorblatts",
        "study-reader:book:2",
        last_page=2,
    )
    seq = await imported_pdf(
        db, tmp_path, "seq", "A Sequence", [("Post One", ["The first post says hello to the zorblatts of the world."])], "https://www.lesswrong.com/s/seq1", "study-reader:book:3"
    )
    t = now_iso()
    db.insert(
        "book_imports",
        source_ref="study-reader:book:4",
        book_id=None,
        title="Lost page",
        sha256="y",
        source_url="https://www.lesswrong.com/w/lost",
        matched="missing",
        created_at=t,
        updated_at=t,
    )
    lost_chat, lost_passage = chat_with_passage(db, None, "The lost page explains everything about teapots.", "Lost chat", source_book="study-reader:book:4")
    lost_note = note_on(db, None, "The lost page explains everything about teapots.", source_book="study-reader:book:4")

    post_chat, on_s3 = chat_with_passage(db, post_id, S3)
    _, on_gone = chat_with_passage(db, post_id, GONE)
    note = note_on(db, wiki, wiki_text)
    assert db.val("SELECT unit_id FROM passages WHERE id = ?", [on_s3]) is not None
    cards = quiz_cards(db, post_id)
    opened = db.one("SELECT id FROM reader_units WHERE book_id = ? ORDER BY id DESC LIMIT 1", [post_id])["id"]
    db.run("UPDATE reader_units SET opened_at = ? WHERE id = ?", [now_iso(), opened])

    fweb.gql["tagBySlug"] = {"tags": {"results": [{"name": "Bayes' rule", "subtitle": None, "description": {"html": f"<p>{wiki_text} {S1}</p>"}, "lenses": []}]}}
    serve_post(fweb, body(with_gone=False))
    fweb.gql["sequence(input"] = {
        "sequence": {
            "result": {
                "title": "A Sequence",
                "user": {"displayName": "EY"},
                "contents": None,
                "chapters": [{"title": None, "contents": None, "posts": [post("p9", "Post One", "<p>The first post says hello to the zorblatts of the world.</p>")]}],
            }
        }
    }

    out: list[str] = []
    reps = webbook.refresh_imported(log=out.append)
    assert [r.book_id for r in reps][:3] == [wiki, post_id, seq]
    # In place: the same ids, now web books, Read only still.
    for b in (wiki, post_id, seq):
        row = db.one("SELECT * FROM books WHERE id = ?", [b])
        assert row["format"] == "web" and row["mode"] == "read" and row["source_url"].startswith("https://www.lesswrong.com/")
    assert db.val("SELECT title FROM books WHERE id = ?", [post_id]) == "On Zorblatts"
    assert db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [post_id]) == 1
    # Their chats and notes are kept and found again in the new text; what is gone is reported.
    assert db.val("SELECT book_id FROM chats WHERE id = ?", [post_chat]) == post_id
    p = db.one("SELECT * FROM passages WHERE id = ?", [on_s3])
    assert p["unit_id"] is not None and db.val("SELECT book_id FROM reader_units WHERE id = ?", [p["unit_id"]]) == post_id
    assert db.val("SELECT unit_id FROM passages WHERE id = ?", [on_gone]) is None
    assert db.val("SELECT unit_id FROM notes WHERE id = ?", [note]) is not None
    post_rep = next(r for r in reps if r.book_id == post_id)
    assert post_rep.converted and [u["id"] for u in post_rep.unplaced] == [on_gone]
    assert any("not found (passages" in line and "invisible ink" in line for line in out)
    # The reading position followed the text.
    assert post_rep.position is not None
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE book_id = ? AND opened_at IS NOT NULL", [post_id]) >= 1
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE book_id = ? AND opened_at IS NOT NULL", [wiki]) == 1  # from the page last open there
    # The missing page came as a new web book, its chat and note attached to it.
    fourth = db.one("SELECT * FROM book_imports WHERE source_ref = 'study-reader:book:4'")
    assert fourth["matched"] == "fetched" and fourth["book_id"] is not None
    assert db.val("SELECT book_id FROM chats WHERE id = ?", [lost_chat]) == fourth["book_id"]
    assert db.val("SELECT book_id FROM notes WHERE id = ?", [lost_note]) == fourth["book_id"]
    assert db.val("SELECT book_id FROM passages WHERE id = ?", [lost_passage]) == fourth["book_id"]
    assert db.val(f"SELECT COUNT(*) FROM cards WHERE book_id = ? AND id IN ({','.join('?' * len(cards))})", [post_id, *cards]) == len(cards)
    assert script.calls == []

    # Again: nothing is fetched, nothing changes.
    asked = len(fweb.queries)
    before = db.all("SELECT id, format, source_url, n_pages FROM books ORDER BY id")
    again = webbook.refresh_imported(log=out.append)
    assert again == [] and len(fweb.queries) == asked
    assert db.all("SELECT id, format, source_url, n_pages FROM books ORDER BY id") == before


def test_refetch_is_refused_for_a_book_with_no_address(env, pdf_path):
    s, db, _ = env
    book_id, _ = add_book(pdf_path)
    with pytest.raises(webbook.web.WebError, match="no web address"):
        webbook.refetch(book_id)


def test_a_renamed_web_book_keeps_its_title_when_fetched_again(env, fweb):
    s, db, script = env
    serve_post(fweb, body())
    book_id, _ = webbook.open_page("https://www.lesswrong.com/posts/p1/on-zorblatts")
    assert db.val("SELECT title FROM books WHERE id = ?", [book_id]) == "On Zorblatts"
    fweb.gql["post(input"] = {"post": {"result": post("p1", "On Zorblatts (revised)", body())}}
    webbook.refetch(book_id)
    assert db.val("SELECT title FROM books WHERE id = ?", [book_id]) == "On Zorblatts (revised)"  # not renamed: the page's title
    db.run("UPDATE books SET title = 'Zorblatts, my notes', renamed = 1 WHERE id = ?", [book_id])
    fweb.gql["post(input"] = {"post": {"result": post("p1", "On Zorblatts (third)", body())}}
    rep = webbook.refetch(book_id)
    assert db.val("SELECT title FROM books WHERE id = ?", [book_id]) == "Zorblatts, my notes" and rep.title == "Zorblatts, my notes"
