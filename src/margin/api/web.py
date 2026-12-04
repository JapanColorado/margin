"""Web books (ingest/webbook.py): Open web page… on the Library, and Fetch a fresh copy on a web
book's page. The server fetches from the address the owner types, through ingest/fetch.py's guard."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from ..ingest import web, webbook
from .common import book_view, db, need

router = APIRouter(prefix="/api")


class OpenBody(BaseModel):
    url: str


@router.post("/books/web")
async def open_web_page(body: OpenBody) -> dict:
    """Fetch a page into the library as a web book (Read only). The same address again returns
    the book already made from it (`existed`)."""
    d = db()
    try:
        book_id, existed = await run_in_threadpool(webbook.open_page, body.url, d)
    except web.WebError as e:
        raise HTTPException(400, str(e)) from None
    return {"book": book_view(d, d.one("SELECT * FROM books WHERE id = ?", [book_id])), "existed": existed}


@router.post("/books/{book_id}/refetch")
async def refetch(book_id: int) -> dict:
    """Fetch a web book's page again, in place: what came, and what could not be found again."""
    d = db()
    b = need(d.one("SELECT * FROM books WHERE id = ?", [book_id]), "book")
    if b["format"] != "web" and not d.val("SELECT 1 FROM book_imports WHERE book_id = ? AND source_url IS NOT NULL", [book_id]):
        raise HTTPException(400, "This book was not made from a web page.")
    try:
        rep = await run_in_threadpool(webbook.refetch, book_id, d)
    except web.WebError as e:
        raise HTTPException(400, str(e)) from None
    return {"report": rep.view(), "book": book_view(d, d.one("SELECT * FROM books WHERE id = ?", [book_id]))}
