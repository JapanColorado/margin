"""Note types: the learner's own kinds of card (docs/api.md, "Note types"; cards/notetypes.py).

Listing, creating, editing and deleting them. An edit that would empty a field some notes have
text in, or delete cards (a removed template's), is refused with 409 until it is sent again with
confirm; `/check` says first what it would lose. Cards of a note type are made and edited through /api/cards
(type "custom" with note_type_id).

With Claude (cards/notetype_ai.py), while the learner waits: `/design` drafts a note type or
restyles one (nothing saved), `/{id}/fill` proposes each card's fields when moving cards into a note
type (Claude moves the card's words, never writes new ones: a proposal that adds any is refused for
that card), and `/{id}/convert` moves them with the fields the learner kept.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import llm as llm_mod
from ..cards import model, notetype_ai, notetypes, store
from ..llm import get_llm
from ..llm import waiting as llm_waiting
from .common import db, need

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")


class TemplateIn(BaseModel):
    name: str = ""
    front: str = ""
    back: str = ""
    from_index: int | None = None  # an edit: the template's index before it (None: a new template)


class FieldIn(BaseModel):
    name: str
    from_name: str | None = None  # an edit: the field's name before it (None: a new field)


class NoteTypeIn(BaseModel):
    name: str
    fields: list[FieldIn]
    templates: list[TemplateIn]
    css: str = ""
    confirm: bool = False  # an edit: go ahead though it empties fields or deletes cards


def _clean(body: NoteTypeIn) -> notetypes.NoteType:
    try:
        return notetypes.clean(body.name, [f.name for f in body.fields], [t.model_dump() for t in body.templates], body.css)
    except notetypes.NoteTypeError as e:
        raise HTTPException(422, str(e)) from None


def _view(d, note_type_id: int) -> dict:
    return next(nt for nt in store.note_types(d) if nt["id"] == note_type_id)


@router.get("/note-types")
def list_note_types() -> dict:
    return {"note_types": store.note_types(db())}


@router.post("/note-types")
def create_note_type(body: NoteTypeIn) -> dict:
    d = db()
    return _view(d, store.add_note_type(d, _clean(body)))


@router.get("/note-types/{note_type_id}")
def get_note_type(note_type_id: int) -> dict:
    d = db()
    need(notetypes.get(d, note_type_id), "note type")
    return _view(d, note_type_id)


def _edit(d, note_type_id: int, body: NoteTypeIn):
    """(old, new, field_from, template_from, change) for an edit."""
    old = need(notetypes.get(d, note_type_id), "note type")
    new = _clean(body)
    field_from = [f.from_name if f.from_name in old.fields else None for f in body.fields]
    template_from = [t.from_index if t.from_index is not None and 0 <= t.from_index < len(old.templates) else None for t in body.templates]
    named = [f for f in field_from if f]
    moved = [t for t in template_from if t is not None]
    if len(set(named)) != len(named) or len(set(moved)) != len(moved):
        raise HTTPException(422, "Two fields (or templates) come from the same one.")
    return old, new, field_from, template_from, store.note_type_change(d, old, new, field_from, template_from)


@router.post("/note-types/{note_type_id}/check")
def check_note_type_edit(note_type_id: int, body: NoteTypeIn) -> dict:
    """What saving this edit would lose; nothing is saved."""
    change = _edit(db(), note_type_id, body)[4]
    return {**change.view(), "loses": change.loses}


@router.patch("/note-types/{note_type_id}")
def edit_note_type(note_type_id: int, body: NoteTypeIn) -> dict:
    """Save an edit. Each field and template says where it was before (from_name, from_index), so
    notes keep their text under a renamed field and cards keep their history under a moved
    template. 409 when it would lose text or cards (/check) and confirm is not set."""
    d = db()
    old, new, field_from, template_from, change = _edit(d, note_type_id, body)
    if change.loses and not body.confirm:
        raise HTTPException(409, "This edit removes text or cards. Check it, then send it again with confirm.")
    try:
        store.update_note_type(d, old, new, field_from, template_from)
    except model.CardError as e:
        raise HTTPException(422, str(e)) from None
    return _view(d, note_type_id)


@router.delete("/note-types/{note_type_id}")
def delete_note_type(note_type_id: int) -> dict:
    d = db()
    need(notetypes.get(d, note_type_id), "note type")
    if not store.delete_note_type(d, note_type_id):
        raise HTTPException(409, "Cards still use this note type. Delete them or change their note type first.")
    return {"deleted": 1}


# ---------------------------------------------------------------- with Claude (cards/notetype_ai.py)


class DesignBody(BaseModel):
    request: str
    current: NoteTypeIn | None = None  # a restyle: the editor's note type as it stands
    note_type_id: int | None = None  # its saved note type: a few of its notes go to Claude as samples
    card_ids: list[int] = []  # designing for these cards: a few of them go as samples


class FillBody(BaseModel):
    card_ids: list[int]


class NoteFields(BaseModel):
    group_id: int
    fields: dict[str, str]


class ConvertBody(BaseModel):
    notes: list[NoteFields]


def _claude_failed(e: llm_mod.LLMError) -> HTTPException:
    if isinstance(e, llm_mod.RateLimited):
        when = f" until {e.resets_at:%H:%M} UTC" if e.resets_at else ""
        return HTTPException(429, f"Claude's usage limit is reached{when}. Try again then.")
    log.warning("note types: Claude failed (%s)", e)
    return HTTPException(502, "Claude could not be reached. Try again.")


@router.post("/note-types/design")
async def design_note_type(body: DesignBody) -> dict:
    """Claude's note type for the learner's request, a restyle of `current` when given; not saved.
    from_name / from_index in the reply refer to `current`'s fields and templates."""
    if not body.request.strip():
        raise HTTPException(422, "Say what the note type should be like.")
    d = db()
    if body.note_type_id is not None:
        need(notetypes.get(d, body.note_type_id), "note type")
    current = body.current.model_dump() if body.current is not None else None
    try:
        with llm_waiting():  # the learner waits: the interactive lane
            return await notetype_ai.design(get_llm(), d, body.request, current, body.note_type_id, body.card_ids)
    except notetype_ai.DesignError as e:
        raise HTTPException(502, str(e)) from None
    except llm_mod.LLMError as e:
        raise _claude_failed(e) from None


@router.post("/note-types/{note_type_id}/fill")
async def fill_note_type(note_type_id: int, body: FillBody) -> dict:
    """Claude's split of each given card's text into the note type's fields, one entry per card
    group (cards of one group count once), at most NOTE_FILL_BATCH groups. A proposal with words
    the card did not have, or that makes no card, comes back refused (fields null, problem set)."""
    d = db()
    nt = need(notetypes.get(d, note_type_id), "note type")
    groups = notetype_ai.fill_groups(d, body.card_ids)
    if len(groups) > notetype_ai.FILL_BATCH:
        raise HTTPException(422, f"At most {notetype_ai.FILL_BATCH} notes at a time.")
    try:
        with llm_waiting():  # the learner waits: the interactive lane
            return {"notes": await notetype_ai.fill(get_llm(), d, nt, groups)}
    except llm_mod.LLMError as e:
        raise _claude_failed(e) from None


@router.post("/note-types/{note_type_id}/convert")
def convert_to_note_type(note_type_id: int, body: ConvertBody) -> dict:
    """Move card groups into the note type with the fields given (the learner's, after reviewing
    Claude's fill). Cards keep their ids, schedules and history where the note type has their
    template. All or nothing: 422 naming the first note whose fields make no card."""
    d = db()
    nt = need(notetypes.get(d, note_type_id), "note type")
    for n in body.notes:
        need(store.group(d, n.group_id), "card group")
    try:
        moved = store.move_to_note_type(d, nt, [(n.group_id, notetypes.clean_fields(nt, n.fields)) for n in body.notes])
    except model.CardError as e:
        raise HTTPException(422, str(e)) from None
    return {"converted": moved}
