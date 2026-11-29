"""Starter textbooks and the first-run setup guide."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import starter
from ..util import now_iso
from .common import book_view, db, need

router = APIRouter(prefix="/api")

STEPS = ("setup", "book", "you", "plan", "start")


@router.get("/starters")
def list_starters() -> list[dict]:
    return starter.list_starters(db())


@router.post("/starters/{slug}/import")
def import_starter(slug: str) -> dict:
    """Synchronous (a plain `def`, so it runs in a worker thread): inserting the bundle takes
    a moment, fetching the book's file up to a minute or so."""
    d = db()
    try:
        out = starter.import_starter(slug, d)
    except starter.StarterError as e:
        raise HTTPException(404 if "no starter called" in str(e) else 400, str(e)) from None
    book = need(d.one("SELECT * FROM books WHERE id = ?", [out["book_id"]]), "book")
    return {"book": book_view(d, book), "file": out["file"], "note": out["note"]}


def onboarding_view() -> dict:
    d = db()
    st = d.kv_get("onboarding", {})
    n_books = d.val("SELECT COUNT(*) FROM books", default=0)
    book_id = st.get("book_id")
    if book_id is not None and d.one("SELECT id FROM books WHERE id = ?", [book_id]) is None:
        book_id = None
    started, completed = st.get("started_at"), st.get("completed_at")
    return {
        # A first visit to an empty library, or a guide that was begun and not finished. A
        # library that already has books and never saw the guide is left alone.
        "show": completed is None and (n_books == 0 or started is not None),
        "started_at": started,
        "completed_at": completed,
        "step": st.get("step"),
        "book_id": book_id,
        "n_books": n_books,
    }


@router.get("/onboarding")
def get_onboarding() -> dict:
    return onboarding_view()


class OnboardingBody(BaseModel):
    step: str | None = None
    book_id: int | None = None
    completed: bool | None = None
    restart: bool | None = None


@router.put("/onboarding")
def put_onboarding(body: OnboardingBody) -> dict:
    d = db()
    st = d.kv_get("onboarding", {})
    sent = body.model_fields_set
    if body.restart:
        st = {"started_at": now_iso(), "completed_at": None, "step": "setup", "book_id": st.get("book_id")}
    if body.step is not None:
        if body.step not in STEPS:
            raise HTTPException(400, f"step must be one of {', '.join(STEPS)}")
        st["step"] = body.step
        st.setdefault("started_at", now_iso())
    if "book_id" in sent:
        if body.book_id is not None:
            need(d.one("SELECT id FROM books WHERE id = ?", [body.book_id]), "book")
        st["book_id"] = body.book_id
        st.setdefault("started_at", now_iso())
    if body.completed:
        st["completed_at"] = now_iso()
    elif body.completed is False:
        st["completed_at"] = None
    d.kv_set("onboarding", st)
    return onboarding_view()
