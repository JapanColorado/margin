"""Note types: the learner's own kinds of card, as in Anki (docs/overview.md, "Note type").

A note type has named fields (the first is what the browser sorts by), card templates (each a
front and a back in Anki's template language) and a style sheet. A card group of kind "custom"
(`card_groups.note_type_id`) holds one value per field; each template whose front renders
non-empty makes a card, its `ord` the template's index. A card's data (what Practice shows) is the
two sides rendered (`card_data`): `question` the front, `answer` the back, which usually repeats
the front through {{FrontSide}}. Practice reveals the back in the front's place, as Anki does.

Field values are card text (Markdown with inline HTML, as every card's). Rendering wraps each
value in FIELD_OPEN … FIELD_CLOSE so the page can render it as Markdown inside the template's HTML
(web/src/components/NoteFace.tsx); `strip_marks` drops the marks for plain text. Templates run no
code: the page keeps their HTML to the card-text allowlist and confines the style sheet to the
card's face (`.card` is the face, `.night_mode` is set in the dark scheme). `clean` refuses
@import and any url() but a media file's, so a style sheet never reaches outside the app.

Nothing here touches the database except the functions after "storage".
"""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass, field

MAX_FIELDS = 30
MAX_TEMPLATES = 10
MAX_TEMPLATE_CHARS = 20_000
MAX_CSS_CHARS = 50_000
FIELD_OPEN, FIELD_CLOSE = "", ""
# Names a field can't take: the template language's own.
RESERVED = {"frontside", "tags", "deck", "subdeck", "type", "card", "cardflag", "cardid"}


class NoteTypeError(ValueError):
    """A note type that can't be saved as it is; the message is shown."""


@dataclass
class NoteType:
    id: int | None
    name: str
    fields: list[str]
    templates: list[dict] = field(default_factory=list)  # {name, front, back}
    css: str = ""
    source_ref: str | None = None

    @classmethod
    def from_row(cls, row) -> NoteType:
        return cls(row["id"], row["name"], json.loads(row["fields"]), json.loads(row["templates"]), row["css"], row["source_ref"])

    def view(self) -> dict:
        return {"id": self.id, "name": self.name, "fields": list(self.fields), "templates": [dict(t) for t in self.templates], "css": self.css}


# ---------------------------------------------------------------- checking


_URL = re.compile(r"url\(\s*(['\"]?)(.*?)\1\s*\)", re.I | re.S)


def clean_css(css: str) -> str:
    """The style sheet as stored: no @import, and url() only to a media file (/api/media/<name>
    or a bare name); any other url() is dropped."""
    css = str(css or "")
    if len(css) > MAX_CSS_CHARS:
        raise NoteTypeError(f"The style is too long (at most {MAX_CSS_CHARS:,} characters).")
    css = re.sub(r"@import[^;]*;?", "", css, flags=re.I)

    def url(m: re.Match) -> str:
        ref = m.group(2).strip()
        name = ref[len("/api/media/") :] if ref.startswith("/api/media/") else ref
        if name and "/" not in name and ":" not in name and not name.startswith(".") and "\\" not in name:
            return f'url("/api/media/{name}")'
        return "none"

    return _URL.sub(url, css)


def clean(name: str, fields: list, templates: list, css: str = "") -> NoteType:
    """A note type checked and tidied (no id yet). Raises NoteTypeError."""
    name = " ".join(str(name or "").split())
    if not name:
        raise NoteTypeError("A note type needs a name.")
    names = [" ".join(str(f or "").split()) for f in fields or []]
    if not names:
        raise NoteTypeError("A note type needs at least one field.")
    if len(names) > MAX_FIELDS:
        raise NoteTypeError(f"At most {MAX_FIELDS} fields.")
    seen = set()
    for f in names:
        if not f:
            raise NoteTypeError("A field needs a name.")
        if re.search(r"[{}:#^/\"]", f):
            raise NoteTypeError(f"A field's name can't hold {{ }} : # ^ / or quotes: {f!r}.")
        if f.lower() in RESERVED:
            raise NoteTypeError(f"{f!r} is a name the templates use for something else.")
        if f.lower() in seen:
            raise NoteTypeError(f"Two fields are called {f!r}.")
        seen.add(f.lower())
    out = []
    for i, t in enumerate(templates or []):
        t = t if isinstance(t, dict) else {}
        front, back = str(t.get("front") or ""), str(t.get("back") or "")
        if len(front) + len(back) > MAX_TEMPLATE_CHARS:
            raise NoteTypeError(f"Card {i + 1}'s template is too long.")
        if not front.strip():
            raise NoteTypeError(f"Card {i + 1}'s front is empty.")
        out.append({"name": " ".join(str(t.get("name") or "").split()) or f"Card {i + 1}", "front": front, "back": back})
    if not out:
        raise NoteTypeError("A note type needs at least one card template.")
    if len(out) > MAX_TEMPLATES:
        raise NoteTypeError(f"At most {MAX_TEMPLATES} card templates.")
    return NoteType(None, name, names, out, clean_css(css))


def clean_fields(nt: NoteType, fields: dict) -> dict:
    """A group's fields as stored: one string per field, in the note type's order; others dropped."""
    fields = fields or {}
    lower = {str(k).lower(): v for k, v in fields.items()}
    values = {f: fields[f] if f in fields else lower.get(f.lower()) for f in nt.fields}
    return {f: "" if v is None else str(v) for f, v in values.items()}


# ---------------------------------------------------------------- rendering

_SECTION = re.compile(r"\{\{([#^])\s*([^}]+?)\s*\}\}(.*?)\{\{/\s*\2\s*\}\}", re.DOTALL)
_REPLACEMENT = re.compile(r"\{\{(?![#^/!])\s*([^}]+?)\s*\}\}")
_MARKS = re.compile(f"[{FIELD_OPEN}{FIELD_CLOSE}]")


def blank(value: str) -> bool:
    """Whether a field (or a rendered side) shows nothing: no text and no image."""
    value = strip_marks(value or "")
    if re.search(r"<img\b|!\[", value, re.I):
        return False
    return not re.sub(r"<[^>]*>|&nbsp;|\s", "", value)


def strip_marks(text: str) -> str:
    return _MARKS.sub("", text or "")


def render(template: str, values: dict[str, str], front: str = "", *, marks: bool = True) -> str:
    """One side of a template filled in: sections ({{#F}}…{{/F}} shown when F is filled, {{^F}}…
    when it is blank), fields ({{F}}, with Anki's filters: text: gives the field's plain text,
    hint: and the rest the field itself; type: and tts: give nothing), {{FrontSide}} the rendered
    front, and the special fields (Tags, Deck, …) nothing. With marks, each field value is wrapped
    in FIELD_OPEN … FIELD_CLOSE for the page to render as card text."""

    def value(name: str) -> str:
        name = name.strip()
        return values[name] if name in values else next((v for k, v in values.items() if k.lower() == name.lower()), "")

    s = re.sub(r"<!--.*?-->", "", template or "", flags=re.DOTALL)
    while (inner := _SECTION.sub(lambda m: m[3] if blank(value(m[2].split(":")[-1])) == (m[1] == "^") else "", s)) != s:
        s = inner

    def replace(m: re.Match) -> str:
        *filters, name = m[1].split(":")
        filters = [f.strip() for f in filters]
        if name.strip() == "FrontSide" and not filters:
            return front
        if any(f == "type" or f.startswith("tts") for f in filters):
            return ""
        v = value(name)
        if "text" in filters:  # plain text: tags and Markdown's emphasis marks gone
            v = re.sub(r"<[^>]*>", "", v)
            v = re.sub(r"(?<![\\\w])(\*\*|__|\*|_|~~|`)(?=\S)(.+?)(?<=\S)\1(?!\w)", r"\2", v)
        if not v:
            return ""
        return f"{FIELD_OPEN}{v}{FIELD_CLOSE}" if marks else v

    return _REPLACEMENT.sub(replace, s).strip()


def card_ords(nt: NoteType, fields: dict) -> list[int]:
    """The templates whose front shows something with these fields (Anki's rule)."""
    return [i for i, t in enumerate(nt.templates) if not blank(render(t["front"], fields))]


def card_data(nt: NoteType, fields: dict, ord: int) -> dict:
    """What a card of this type shows: the template's two sides rendered."""
    t = nt.templates[ord] if 0 <= ord < len(nt.templates) else {"name": "", "front": "", "back": ""}
    front = render(t["front"], fields)
    back = render(t["back"], fields, front) if t["back"].strip() else front
    return {"type": "custom", "question": front, "answer": back, "template": t["name"], "html": True}


def fields_used(template: str) -> set[str]:
    """The fields a template names (lower case)."""
    names = {m[1].split(":")[-1].strip().lower() for m in _REPLACEMENT.finditer(template or "")}
    names |= {m[2].split(":")[-1].strip().lower() for m in _SECTION.finditer(template or "")}
    return names - {"frontside"}


# ---------------------------------------------------------------- storage


def get(con, note_type_id: int | None) -> NoteType | None:
    """A note type by id (con: a DB or a connection)."""
    if note_type_id is None:
        return None
    q = "SELECT * FROM note_types WHERE id = ?"
    row = con.one(q, [note_type_id]) if hasattr(con, "one") else con.execute(q, (note_type_id,)).fetchone()
    return NoteType.from_row(row) if row is not None else None


def insert(con: sqlite3.Connection, nt: NoteType, now: float, source_ref: str | None = None) -> int:
    return con.execute(
        "INSERT INTO note_types (name, fields, templates, css, source_ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        (nt.name, json.dumps(nt.fields, ensure_ascii=False), json.dumps(nt.templates, ensure_ascii=False), nt.css, source_ref, now, now),
    ).lastrowid
