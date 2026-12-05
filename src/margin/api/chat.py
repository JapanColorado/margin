"""Chats, the Reader's highlights and notes (docs/api.md, "Chats" and "Notes"; chat.py, notes.py).

A message's reply streams back over server-sent events, from the request that sent it, and can be
followed again (`GET /api/chats/{id}/stream`) by a page that left or reloaded: the reply runs on the
server whatever the connection does. Events: `user` (the message as stored), `delta` (text), then
one of `done`, `stopped` or `error` (the message as stored; an error carries its `reason` and, for
the monthly limit or the API's rate limit, `resets_at`), maybe `title` (the chat's new title), and
`end`. A comment line keeps a quiet connection open.
"""

from __future__ import annotations

import json
import re
import urllib.parse
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import PlainTextResponse, StreamingResponse
from pydantic import BaseModel

from .. import anchors, notes
from ..chat import (
    DEFAULT_MESSAGE, NEW_TITLE, Conflict, Forbidden, chapter_of_page, check_question, hidden_now, messages, month_usage, provisional_title, public, service,
)  # fmt: skip
from ..db import get_db as db
from ..util import jdump, jload, now_iso
from .common import need

router = APIRouter(prefix="/api")

MODEL_ID = re.compile(r"[a-z0-9][a-z0-9.\-]{2,80}")


# ---------------------------------------------------------------------- views


def chat_view(d, r) -> dict:
    book = d.one("SELECT title FROM books WHERE id = ?", [r["book_id"]]) if r["book_id"] is not None else None
    chapter = d.one("SELECT title FROM chapters WHERE id = ?", [r["chapter_id"]]) if r["chapter_id"] is not None else None
    return {
        "id": r["id"], "book_id": r["book_id"], "book_title": book["title"] if book else None, "chapter_id": r["chapter_id"],
        "chapter_title": chapter["title"] if chapter else None, "card_id": r["card_id"], "item_id": r["item_id"], "title": r["title"],
        "model": r["model"] or "", "throwaway": bool(r["throwaway"]), "imported": r["source_ref"] is not None,
        "n_messages": d.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [r["id"]], 0),
        "context": "none" if r["book_id"] is None else ("chapter" if r["chapter_id"] is not None else "book"),
        "streaming": service().running(r["id"]) is not None, "created_at": r["created_at"], "updated_at": r["updated_at"],
    }  # fmt: skip


def chat_detail(d, chat_id: int) -> dict:
    r = need(d.one("SELECT * FROM chats WHERE id = ?", [chat_id]), "chat")
    reply = service().running(chat_id)
    return {
        **chat_view(d, r),
        "messages": [public(m) for m in messages(d, chat_id)],
        "reply": {"text": reply.text} if reply else None,
    }


def sse(chat_id: int) -> StreamingResponse:
    async def events():
        async for ev in service().follow(chat_id):
            yield ": keep-alive\n\n" if ev is None else f"event: {ev['type']}\ndata: {json.dumps(ev)}\n\n"

    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


# ---------------------------------------------------------------------- chats


@router.get("/chats/usage")
def chat_usage() -> dict:
    """Whether chats can be sent (an API key), and this month's chat spend against its limit."""
    return month_usage(db())


@router.get("/chats")
def list_chats(book_id: int | None = None, card_id: int | None = None, item_id: int | None = None) -> dict:
    """Chats kept (not throwaway), newest first: a book's, those about a card or a problem, or all."""
    d = db()
    where, args = ["throwaway = 0"], []
    for col, v in (("book_id", book_id), ("card_id", card_id), ("item_id", item_id)):
        if v is not None:
            where.append(f"{col} = ?")
            args.append(v)
    rows = d.all(f"SELECT * FROM chats WHERE {' AND '.join(where)} ORDER BY updated_at DESC, id DESC", args)
    return {"chats": [chat_view(d, r) for r in rows]}


class ChatCreate(BaseModel):
    book_id: int | None = None
    unit_id: int | None = None  # started in the Reader: its book and chapter
    chapter_id: int | None = None
    card_id: int | None = None  # started beside a card in Practice
    item_id: int | None = None  # started beside a problem in Practice
    title: str | None = None
    model: str = ""
    throwaway: bool = False


@router.post("/chats")
def create_chat(body: ChatCreate) -> dict:
    d = db()
    book_id, chapter_id = body.book_id, body.chapter_id
    if body.unit_id is not None:
        u = need(d.one("SELECT book_id, chapter_id FROM reader_units WHERE id = ?", [body.unit_id]), "unit")
        book_id, chapter_id = u["book_id"], u["chapter_id"]
    try:
        if body.card_id is not None:
            card = check_question(d, card_id=body.card_id)
            book_id = card["book_id"] if book_id is None else book_id
            chapter_id = chapter_id or chapter_of_page(d, card["book_id"], card["page"])
        if body.item_id is not None:
            item = check_question(d, item_id=body.item_id)
            book_id, chapter_id = item["book_id"], item["chapter_id"]
    except Forbidden as e:
        raise HTTPException(403, str(e)) from None
    except LookupError as e:
        raise HTTPException(404, f"{e} not found") from None
    if book_id is not None:
        need(d.one("SELECT id FROM books WHERE id = ?", [book_id]), "book")
    if chapter_id is not None and d.val("SELECT book_id FROM chapters WHERE id = ?", [chapter_id]) != book_id:
        chapter_id = None
    if body.model and not MODEL_ID.fullmatch(body.model):
        raise HTTPException(422, "Not a model id.")
    title = " ".join((body.title or "").split())[:200] or NEW_TITLE
    now = now_iso()
    cid = d.insert(
        "chats", book_id=book_id, chapter_id=chapter_id, card_id=body.card_id, item_id=body.item_id, title=title, model=body.model,
        throwaway=int(body.throwaway), created_at=now, updated_at=now,
    )  # fmt: skip
    return chat_detail(d, cid)


@router.get("/chats/{chat_id}")
def get_chat(chat_id: int) -> dict:
    return chat_detail(db(), chat_id)


class ChatPatch(BaseModel):
    title: str | None = None
    throwaway: bool | None = None  # false: "Save chat", the throwaway chat is kept
    model: str | None = None  # "": the default (models.chat)


@router.patch("/chats/{chat_id}")
async def patch_chat(chat_id: int, body: ChatPatch) -> dict:
    d = db()
    r = need(d.one("SELECT * FROM chats WHERE id = ?", [chat_id]), "chat")
    cols: dict = {}
    if body.title is not None:
        title = " ".join(body.title.split())[:200]
        if not title:
            raise HTTPException(422, "A chat needs a title.")
        cols["title"] = title
        service().untitled.pop(chat_id, None)
    if body.model is not None:
        if body.model and not MODEL_ID.fullmatch(body.model):
            raise HTTPException(422, "Not a model id.")
        cols["model"] = body.model
    saved = body.throwaway is False and bool(r["throwaway"])
    if body.throwaway is not None:
        cols["throwaway"] = int(body.throwaway)
    if cols:
        d.update("chats", chat_id, **cols)
    if saved:  # a throwaway chat kept: it is named now, as a chat is after its first reply
        last = d.one("SELECT text FROM messages WHERE chat_id = ? AND role = 'assistant' AND text != '' ORDER BY id DESC LIMIT 1", [chat_id])
        if last is not None:
            await service().name(d, chat_id, last["text"])
    return chat_detail(d, chat_id)


@router.delete("/chats/{chat_id}")
async def delete_chat(chat_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM chats WHERE id = ?", [chat_id]), "chat")
    await service().delete(d, chat_id)
    return {"deleted": True}


# ---------------------------------------------------------------------- messages


class PassageIn(BaseModel):
    kind: Literal["text", "figure"] = "text"
    unit_id: int
    quote: str = ""  # text: what was selected
    context_before: str = ""
    context_after: str = ""
    page: int | None = None  # 1-based, for display
    block: int | None = None  # figure: its block


class QuestionIn(BaseModel):
    """The practice question on display, sent with a message while its chip is on."""

    card_id: int | None = None
    item_id: int | None = None
    answered: bool = False  # the page has recorded an answer to it in this showing
    version: str | None = None  # a card: the version practice showed (its `version`), so a new one written since is not described


class SendBody(BaseModel):
    text: str = ""
    passages: list[PassageIn] = []
    question: QuestionIn | None = None
    unit_id: int | None = None  # the section the Reader has open: a chat continued from one its base lacks gets it with the message


class EditBody(SendBody):
    remove_passages: list[int] = []  # passages of the message to drop


def _question(d, q: QuestionIn | None) -> dict | None:
    if q is None or (q.card_id is None and q.item_id is None):
        return None
    try:
        check_question(d, card_id=q.card_id, item_id=q.item_id if q.card_id is None else None)
    except Forbidden as e:
        raise HTTPException(403, str(e)) from None
    except LookupError as e:
        raise HTTPException(404, f"{e} not found") from None
    if q.card_id is not None:
        return {"card_id": q.card_id, "answered": q.answered} | ({"version": q.version} if q.version else {})
    return {"item_id": q.item_id, "answered": q.answered}


def _context(d, question: dict | None, unit_id: int | None) -> str:
    """What a user message keeps beside its text: the practice question, the section it came from."""
    ctx: dict = {"question": question} if question else {}
    if unit_id is not None and d.one("SELECT 1 FROM reader_units WHERE id = ?", [unit_id]) is not None:
        ctx["at"] = unit_id
    return jdump(ctx)


def _check_passages(d, passages: list[PassageIn]) -> None:
    for p in passages:
        u = need(d.one("SELECT id, blocks FROM reader_units WHERE id = ?", [p.unit_id]), "unit")
        if p.kind == "figure":
            b = next((x for x in jload(u["blocks"], []) if x.get("i") == p.block), None)
            if b is None or b.get("type") != "figure":
                raise HTTPException(404, "figure not found")
            if p.block in hidden_now(d, p.unit_id):
                raise HTTPException(403, "That figure is in a passage still held back: answer the question before it first.")
        elif len(anchors.reduced(p.quote)) < anchors.MIN_QUOTE:
            raise HTTPException(422, "Select a longer passage.")


def _add_passages(d, message_id: int, passages: list[PassageIn]) -> None:
    now = now_iso()
    for p in passages:
        u = d.one("SELECT book_id, blocks FROM reader_units WHERE id = ?", [p.unit_id])
        if p.kind == "figure":
            b = next(x for x in jload(u["blocks"], []) if x.get("i") == p.block)
            d.insert(
                "passages", message_id=message_id, book_id=u["book_id"], kind="figure", unit_id=p.unit_id, start_block=p.block, end_block=p.block,
                quote=b.get("label") or "Figure", page=b.get("page"), created_at=now,
            )  # fmt: skip
            continue
        a = anchors.place(d, u["book_id"], p.quote, p.context_before, p.context_after, p.page, unit_id=p.unit_id)
        a = a or anchors.unplaced(p.quote, p.context_before, p.context_after, p.page)
        d.insert("passages", message_id=message_id, book_id=u["book_id"], kind="text", **a.columns(), created_at=now)


def _start(d, chat_id: int, user_id: int) -> StreamingResponse:
    try:
        reply = service().start(chat_id, user_id)
    except Conflict:
        raise HTTPException(409, "Claude is still replying in this chat.") from None
    reply.emit({"type": "user", "message": public(next(m for m in messages(d, chat_id) if m["id"] == user_id))})
    return sse(chat_id)


def _idle(d, chat_id: int):
    r = need(d.one("SELECT * FROM chats WHERE id = ?", [chat_id]), "chat")
    if service().running(chat_id):
        raise HTTPException(409, "Claude is still replying in this chat.")
    return r


@router.post("/chats/{chat_id}/messages")
async def send(chat_id: int, body: SendBody) -> StreamingResponse:
    """Send a message; the reply streams back (server-sent events)."""
    d = db()
    chat = _idle(d, chat_id)
    text = body.text.strip()
    if not text and not body.passages:
        raise HTTPException(422, "Write a message, or choose a passage to ask about.")
    text = text or DEFAULT_MESSAGE
    question = _question(d, body.question)
    _check_passages(d, body.passages)
    first = d.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [chat_id], 0) == 0
    mid = d.insert("messages", chat_id=chat_id, role="user", text=text, context=_context(d, question, body.unit_id), created_at=now_iso())
    _add_passages(d, mid, body.passages)
    cols: dict = {"updated_at": now_iso()}
    if first and chat["title"] == NEW_TITLE:  # named after the first message, then by the titler after the first reply
        shown = [{"kind": p.kind, "quote": p.quote, "page": p.page} for p in body.passages]
        if body.passages and body.passages[0].kind == "figure":
            shown[0]["quote"] = d.val("SELECT quote FROM passages WHERE message_id = ? ORDER BY id LIMIT 1", [mid]) or "Figure"
        cols["title"] = provisional_title(text, shown)
        service().untitled[chat_id] = cols["title"]
    d.update("chats", chat_id, **cols)
    return _start(d, chat_id, mid)


@router.get("/chats/{chat_id}/stream")
async def follow(chat_id: int) -> StreamingResponse:
    """The reply on its way, from its beginning (only `end` when there is none)."""
    need(db().one("SELECT id FROM chats WHERE id = ?", [chat_id]), "chat")
    return sse(chat_id)


@router.post("/chats/{chat_id}/stop")
async def stop(chat_id: int) -> dict:
    """Stop the reply on its way: what arrived is kept, marked stopped."""
    need(db().one("SELECT id FROM chats WHERE id = ?", [chat_id]), "chat")
    stopped = service().stop(chat_id)
    if stopped:
        await service().wait(chat_id)
    return {"stopped": stopped}


@router.post("/chats/{chat_id}/messages/{message_id}/regenerate")
async def regenerate(chat_id: int, message_id: int) -> StreamingResponse:
    """Ask again for a reply (or after an error): it and everything after it are replaced."""
    d = db()
    _idle(d, chat_id)
    m = need(d.one("SELECT * FROM messages WHERE id = ? AND chat_id = ?", [message_id, chat_id]), "message")
    if m["role"] == "user":
        raise HTTPException(422, "Regenerate a reply, not a message of yours (edit that instead).")
    asked = d.one("SELECT id FROM messages WHERE chat_id = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT 1", [chat_id, message_id])
    if asked is None:
        raise HTTPException(422, "There is no message before this reply.")
    d.run("DELETE FROM messages WHERE chat_id = ? AND id > ?", [chat_id, asked["id"]])
    d.update("chats", chat_id, updated_at=now_iso())
    return _start(d, chat_id, asked["id"])


@router.post("/chats/{chat_id}/messages/{message_id}/edit")
async def edit(chat_id: int, message_id: int, body: EditBody) -> StreamingResponse:
    """Change one of your messages and ask again: the replies after it are replaced."""
    d = db()
    _idle(d, chat_id)
    m = need(d.one("SELECT * FROM messages WHERE id = ? AND chat_id = ?", [message_id, chat_id]), "message")
    if m["role"] != "user":
        raise HTTPException(422, "Only your own messages can be edited.")
    before = jload(m["context"], {}) or {}
    question = _question(d, body.question) if body.question is not None else before.get("question")
    _check_passages(d, body.passages)
    for pid in body.remove_passages:
        d.run("DELETE FROM passages WHERE id = ? AND message_id = ?", [pid, message_id])
    left = d.val("SELECT COUNT(*) FROM passages WHERE message_id = ?", [message_id], 0) + len(body.passages)
    text = body.text.strip() or (DEFAULT_MESSAGE if left else "")
    if not text:
        raise HTTPException(422, "Write a message, or keep a passage to ask about.")
    d.run("DELETE FROM messages WHERE chat_id = ? AND id > ?", [chat_id, message_id])
    d.run("UPDATE messages SET text = ?, context = ? WHERE id = ?", [text, _context(d, question, body.unit_id if body.unit_id is not None else before.get("at")), message_id])
    _add_passages(d, message_id, body.passages)
    d.update("chats", chat_id, updated_at=now_iso())
    return _start(d, chat_id, message_id)


# ---------------------------------------------------------------------- the Reader's highlights


@router.get("/reader/units/{unit_id}/marks")
def unit_marks(unit_id: int) -> dict:
    """What to highlight in a unit: the passages chats asked about (violet), and notes (blue)."""
    d = db()
    need(d.one("SELECT id FROM reader_units WHERE id = ?", [unit_id]), "unit")
    passages = [
        {
            "id": r["id"], "chat_id": r["chat_id"], "chat_title": r["title"], "quote": r["quote"], "start_block": r["start_block"],
            "start_offset": r["start_offset"], "end_block": r["end_block"], "end_offset": r["end_offset"],
        }  # fmt: skip
        for r in d.all(
            "SELECT p.*, m.chat_id, c.title FROM passages p JOIN messages m ON m.id = p.message_id JOIN chats c ON c.id = m.chat_id "
            "WHERE p.unit_id = ? AND p.kind = 'text' ORDER BY p.start_block, p.start_offset, p.id",
            [unit_id],
        )
    ]
    rows = d.all("SELECT * FROM notes WHERE unit_id = ? ORDER BY start_block, start_offset, id", [unit_id])
    found = [notes.get(d, r["id"]) for r in notes.visible(d, rows)]
    return {"unit_id": unit_id, "passages": passages, "notes": [n for n in found if n]}


# ---------------------------------------------------------------------- notes


@router.get("/books/{book_id}/notes")
def book_notes(book_id: int) -> dict:
    d = db()
    b = need(d.one("SELECT id, title FROM books WHERE id = ?", [book_id]), "book")
    placed, unplaced = notes.book_notes(d, book_id)
    return {"book_id": book_id, "title": b["title"], "notes": placed, "unplaced": unplaced}


@router.get("/books/{book_id}/notes/export")
def export_notes(book_id: int) -> PlainTextResponse:
    """The book's notes as a Markdown file."""
    d = db()
    b = need(d.one("SELECT id, title FROM books WHERE id = ?", [book_id]), "book")
    placed, unplaced = notes.book_notes(d, book_id)
    name = notes.export_name(b["title"])
    return PlainTextResponse(
        notes.to_markdown(b["title"], placed, unplaced),
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(name)}"},
    )


class NoteCreate(BaseModel):
    unit_id: int
    quote: str
    context_before: str = ""
    context_after: str = ""
    page: int | None = None
    body: str = ""


class NotePatch(BaseModel):
    body: str


@router.post("/notes")
def create_note(body: NoteCreate) -> dict:
    d = db()
    u = need(d.one("SELECT book_id FROM reader_units WHERE id = ?", [body.unit_id]), "unit")
    if len(anchors.reduced(body.quote)) < anchors.MIN_QUOTE:
        raise HTTPException(422, "Select a longer passage.")
    nid = notes.create(d, u["book_id"], body.unit_id, body.quote, body.context_before, body.context_after, body.page, body.body)
    return notes.get(d, nid)


@router.patch("/notes/{note_id}")
def patch_note(note_id: int, body: NotePatch) -> dict:
    d = db()
    need(d.one("SELECT id FROM notes WHERE id = ?", [note_id]), "note")
    d.update("notes", note_id, body=body.body, updated_at=now_iso())
    return notes.get(d, note_id)


@router.delete("/notes/{note_id}")
def delete_note(note_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM notes WHERE id = ?", [note_id]), "note")
    d.run("DELETE FROM notes WHERE id = ?", [note_id])
    return {"deleted": True}
