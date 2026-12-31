"""Migrating from Anki: Study Reader's anki_import.py, ported to
Margin's card tables and to files uploaded through the page rather than read from the machine.

The learner uploads a collection (collection.anki2 from an Anki profile folder: no images), a
collection package (.colpkg: File > Export > Anki Collection Package) or a deck package (.apkg).
Cloudflare refuses a request body over 100 MB, so the page sends the file in pieces of
CHUNK_BYTES: `create`, `write_chunk` for each piece (a piece can be sent again, and an upload
resumes from the bytes received), then `finish`, which reads it once: a package's collection
(zstd-compressed since Anki 2.1.50) is extracted next to the upload in $MARGIN_HOME/imports/anki,
and what it holds becomes the summary the learner picks decks from. `start` and a job (kind
'cards_import', `run_job`) bring the picked decks over; the files are then deleted. Anki is never
written to, and nothing of the file is kept but the report.

Anki's notes become card groups and its cards cards. Anki's stock note types map onto Margin's
types by their fields (NoteType.kind: Basic and its variants self-check or both ways, Cloze
fill-in, Image Occlusion image labels). Any other note type comes over as a Margin note type
(margin_note_type, notetypes.py): its fields (renamed where Margin can't take Anki's name,
safe_field_names, and the templates' references with them), its card templates and its style
sheet; its notes become groups of kind 'custom' and each Anki card the card of its template
(Anki's ord is the template index, as Margin's). A note type Margin can't take (too many fields or
templates, say) is flattened to self-check cards read through its first card template
(from_template, or the fallback). Field HTML becomes Markdown (to_markdown), and the images a note
or a note type shows are copied to the media store. Everything is keyed by Anki's ids
(`source_ref` 'anki:note:<id>', 'anki:card:<id>', 'anki:revlog:<id>', 'anki:notetype:<id>'), so
importing again (the same file, or more decks) adds only what is not here yet. A note type
brought over before is used as it is here (edits kept; notes matched to its fields by name). A
note brought over before as a self-check card, when its type is now kept, is moved to the note
type with its cards and their history, unless it was edited here (_move_to_note_type). Cards that
came from Anki through Study Reader's import are recognised by their creation time (Study Reader
kept Anki's card id / 1000) and text, and left as they are.

With the history option, Anki's reviews become card_reviews (source 'import'), its Forget and Set
due date entries card_reschedules, and each card's schedule is replayed from them, so
`rebuild_card` gives it back. Where Anki holds a learned card due on another day than the replay
gives (its intervals came from SM-2, or other parameters), one rescheduling to Anki's date is
logged at the import, so the card keeps Anki's due date and the replay still reproduces it. A learned
card without a log has Anki's schedule recorded as what its replays start from (schedule.set_start).
"""

from __future__ import annotations

import asyncio
import hashlib
import html
import json
import logging
import os
import re
import shutil
import sqlite3
import struct
import unicodedata
import urllib.parse
import zipfile
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import zstandard
from fsrs import Card, State

from ..config import get_settings, write_config
from ..db import DB
from . import model, notetypes, schedule, store
from .store import clock

log = logging.getLogger(__name__)

CHUNK_BYTES = 16 * 1024 * 1024  # one piece of an upload: well under Cloudflare's 100 MB request limit
MAX_BYTES = 4 * 1024**3  # the largest file an import takes
SPARE_BYTES = 200 * 1024 * 1024  # disk left free beyond twice the upload (the file and its collection)
STALE_SECONDS = 86400  # an upload not imported within a day is deleted
EXTENSIONS = (".anki2", ".anki21", ".colpkg", ".apkg")
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
ZIP_MAGIC = b"PK\x03\x04"
SQLITE_MAGIC = b"SQLite format 3\x00"
COLLECTION_MEMBERS = ("collection.anki21b", "collection.anki21", "collection.anki2")  # newest first
SAFE_MEDIA = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")  # what GET /api/media/{name} serves
LIST_CAP = 50  # names and messages kept in a report (the counts go on)
MAX_REVIEW_MS = 120_000
COPY_BYTES = 1024 * 1024
NO_IMAGES = "A collection file holds no images: to bring them, upload a .colpkg instead (in Anki: File > Export, Anki Collection Package)."


class AnkiError(ValueError):
    """A file or a request the import can't take; the message is shown. status: the HTTP status."""

    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


def iso(t: float | None) -> str | None:
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds") if t is not None else None


def _json(value, default):
    try:
        return json.loads(value) if value else default
    except (ValueError, TypeError):
        return default


# ---------------------------------------------------------------- protobuf


def _varint(b: bytes, i: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        byte = b[i]
        i += 1
        result |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return result, i


def pb_fields(b: bytes) -> list[tuple[int, int, object]]:
    """A protobuf message's (field number, wire type, value): ints for varints, bytes for
    length-delimited fields and fixed64, floats for fixed32."""
    out, i = [], 0
    b = bytes(b or b"")
    try:
        while i < len(b):
            key, i = _varint(b, i)
            number, wire = key >> 3, key & 7
            if wire == 0:
                value, i = _varint(b, i)
            elif wire == 1:
                value, i = b[i : i + 8], i + 8
            elif wire == 2:
                n, i = _varint(b, i)
                value, i = b[i : i + n], i + n
            elif wire == 5:
                value, i = struct.unpack("<f", b[i : i + 4])[0], i + 4
            else:
                raise AnkiError(f"unreadable protobuf (wire type {wire})")
            out.append((number, wire, value))
    except (IndexError, struct.error) as e:
        raise AnkiError("unreadable protobuf") from e
    return out


def _pb_get(b: bytes, number: int, default=None):
    for n, _, v in pb_fields(b):
        if n == number:
            return v
    return default


def _pb_floats(value) -> list[float]:
    if isinstance(value, (bytes, bytearray)) and len(value) % 4 == 0:
        return [round(x, 6) for x in struct.unpack(f"<{len(value) // 4}f", value)]
    return []


# ---------------------------------------------------------------- note types


@dataclass
class NoteType:
    id: int
    name: str
    fields: list[str]
    qfmts: list[str]
    is_cloze: bool = False
    stock_kind: int = 0
    afmts: list[str] = field(default_factory=list)  # the answer side of each template, as qfmts
    tnames: list[str] = field(default_factory=list)  # each template's name, as qfmts
    css: str = ""  # the note type's style sheet

    @property
    def lower(self) -> list[str]:
        return [f.lower() for f in self.fields]

    @property
    def kind(self) -> str:
        names = set(self.lower)
        if {"occlusion", "image"} <= names or self.stock_kind == 6 or any("image-occlusion" in q for q in self.qfmts):
            return "image_labels"
        if self.is_cloze or any("{{cloze:" in q for q in self.qfmts) or "cloze" in self.name.lower():
            return "fill_in"
        if "front" in names and "back" in names and len(self.qfmts) == 2 and "{{front}}" in self.qfmts[0].lower() and "{{back}}" in self.qfmts[1].lower():
            return "both_ways"
        return "self_check"

    @property
    def generic(self) -> bool:
        """Not one of Anki's stock types: brought over as a Margin note type (margin_note_type);
        where that can't be, read through its first card template (from_template), or failing that
        by the fallback (first field front, the rest back)."""
        return self.kind == "self_check" and "front" not in self.lower


def _join(*parts: str) -> str:
    return "\n\n".join(p for p in (p.strip() for p in parts) if p)


_IMG_SRC = re.compile(r'<img[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s>]+))', re.I)


def _media_names(values: list[str]) -> list[str]:
    names = []
    for v in values:
        for m in _IMG_SRC.finditer(v):
            names.append(html.unescape(next(g for g in m.groups() if g is not None)).strip())
    return [n for n in dict.fromkeys(names) if n and "://" not in n and not n.startswith("data:")]


def note_fields(nt: NoteType, values: list[str]) -> tuple[str, dict]:
    """(kind, fields) for an Anki note's field values (raw HTML), images still named as in Anki."""
    raw = {name.lower(): (values[i] if i < len(values) else "") for i, name in enumerate(nt.fields)}

    def md(key: str) -> str:
        return to_markdown(raw.get(key, ""))

    kind = nt.kind
    source = md("source")
    source = f"Source: {source}" if source else ""
    if kind == "image_labels":
        images = _media_names([raw.get("image", "")])
        return kind, {
            "image": images[0] if images else "", "shapes": model.parse_image_labels(raw.get("occlusion", "")),
            "header": md("header"), "extra": _join(md("comments"), md("back extra"), source),
        }  # fmt: skip
    if kind == "fill_in":
        text = raw["text"] if "text" in raw else (values[0] if values else "")
        text = re.sub(r"\[\[\w+::(.*?)\]\]", r"\1", text, flags=re.DOTALL)  # Cloze Overlapping's [[r::row]] groups
        return kind, {"text": to_markdown(text), "extra": _join(md("back extra"), md("extra"), source)}
    if not nt.generic:
        front = md("front")
        if "replace" in raw and "answer" in raw:
            return kind, {"front": front, "back": _join(md("answer"), md("back extra")), "extra": source}
        back = md("back") if "back" in raw else md("answer")
        used = {"front", "back", "answer", "back extra", "extra", "source", "comments"}
        if not back:
            back = _join(*(to_markdown(v) for k, v in raw.items() if k not in used))
        return kind, {"front": front, "back": back, "extra": _join(md("back extra"), md("extra"), md("comments"), source)}
    sides = from_template(nt, values)
    if sides is not None:
        return "self_check", {"front": sides[0], "back": sides[1], "extra": ""}
    return "self_check", fallback_fields(values)


def fallback_fields(values: list[str]) -> dict:
    """A note of a type with no readable template: its first filled field on the front, the rest
    on the back (Study Reader's only rule for such types)."""
    filled = [t for t in (to_markdown(v) for v in values) if t]
    return {"front": filled[0] if filled else "", "back": _join(*filled[1:]), "extra": ""}


_SECTION = re.compile(r"\{\{([#^])\s*([^}]+?)\s*\}\}(.*?)\{\{/\s*\2\s*\}\}", re.DOTALL)
_REPLACEMENT = re.compile(r"\{\{(?![#^/!])\s*([^}]+?)\s*\}\}")
_ANSWER_RULE = re.compile(r"<hr\b[^>]*\bid\s*=\s*[\"']?answer\b[^>]*>", re.I)
_FRONT_SIDE = "\ue020"


def _blank(value: str) -> bool:
    return not re.sub(r"<[^>]*>|&nbsp;|\s", "", value)


def render_side(template: str, raw: dict[str, str], front: str = "") -> str:
    """One side of an Anki card template filled in with a note's fields (raw HTML), enough of Anki's
    template language to read what the card showed: sections ({{#F}} shown when F is filled,
    {{^F}} when it is blank), fields with their filters (type answers and speech give nothing),
    and {{FrontSide}}; Tags, Deck and the other special fields, which are no field of the note, give
    nothing."""

    def value(name: str) -> str:
        name = name.strip()
        return raw[name] if name in raw else next((v for k, v in raw.items() if k.lower() == name.lower()), "")

    s = re.sub(r"<!--.*?-->", "", template, flags=re.DOTALL)
    while (inner := _SECTION.sub(lambda m: m[3] if _blank(value(m[2].split(":")[-1])) == (m[1] == "^") else "", s)) != s:
        s = inner

    def replace(m: re.Match) -> str:
        *filters, name = m[1].split(":")
        if name.strip() == "FrontSide" and not filters:
            return front
        if any(f.strip() == "type" or f.strip().startswith("tts") for f in filters):
            return ""
        return value(name)

    return _REPLACEMENT.sub(replace, s)


def from_template(nt: NoteType, values: list[str]) -> tuple[str, str] | None:
    """(front, back) as Markdown, read from the note type's first card template: what the question
    side shows, and what the answer side adds below the line (<hr id=answer>) or after
    {{FrontSide}}. With no answer template, or one adding nothing, the back is the fields the
    question side doesn't show. None if the question side shows nothing."""
    if not nt.qfmts:
        return None
    raw = {name: (values[i] if i < len(values) else "") for i, name in enumerate(nt.fields)}
    question = render_side(nt.qfmts[0], raw)
    front = to_markdown(question)
    if not front:
        return None
    answer = render_side(nt.afmts[0], raw, _FRONT_SIDE) if nt.afmts else ""
    if (rule := _ANSWER_RULE.search(answer)) is not None:
        answer = answer[rule.end() :]
    elif _FRONT_SIDE in answer:
        answer = answer.rsplit(_FRONT_SIDE, 1)[1]
    back = to_markdown(answer.replace(_FRONT_SIDE, ""))
    if not back:
        shown = {m[1].split(":")[-1].strip().lower() for m in _REPLACEMENT.finditer(nt.qfmts[0])}
        back = _join(*(to_markdown(raw[name]) for name in nt.fields if name.lower() not in shown))
    return front, back


# ---------------------------------------------------------------- HTML to Markdown (Study Reader's, unchanged)

_MATH_RAW = re.compile(r"\\\((.*?)\\\)|\\\[(.*?)\\\]", re.DOTALL)
_PH = re.compile("\ue000(\\d+)\ue001")
SOFT, HARD, STRUCT, PRE = "\ue030", "\ue031", "\ue020", "\ue021"  # block breaks and protected lines
_EM = re.compile("\ue010(\\d+)\ue011|\ue012(\\d+)\ue013")
_KEEP_TAGS = {"u": "u", "sub": "sub", "sup": "sup", "s": "s", "strike": "s", "del": "s", "mark": "mark", "small": "small", "kbd": "kbd", "ins": "u"}
_DROP_TAGS = {"script", "style", "head", "title", "meta", "link", "iframe", "object", "embed", "noscript"}
_STYLES = ("color", "background-color", "font-weight", "font-style", "text-decoration")


def to_markdown(source: str) -> str:
    """An Anki field (HTML with \\(MathJax\\)) as Markdown with inline HTML, the format card text
    is stored in: emphasis as ** and *, line breaks as newlines, Markdown characters in the text
    escaped, and only harmless formatting kept as HTML. Cloze markers pass through."""
    if not source or not source.strip():
        return ""
    from lxml import html as lhtml

    maths: list[str] = []

    def protect(m: re.Match) -> str:
        display = m.group(2) is not None
        body = m.group(2) if display else m.group(1)
        body = re.sub(r"<br\s*/?>", " " if not display else "\n", body, flags=re.I)
        body = html.unescape(re.sub(r"<[^>]*>", "", body)).replace("\xa0", " ")
        maths.append(f"\\[{body}\\]" if display else f"\\({body}\\)")
        return f"\ue000{len(maths) - 1}\ue001"

    text = _MATH_RAW.sub(protect, source)
    try:
        root = lhtml.fragment_fromstring(text, create_parent="div")
    except Exception:
        root = None
    if root is None:
        out = _escape_text(html.unescape(re.sub(r"<[^>]*>", " ", text)))
    else:
        _merge_runs(root)
        conv = _Converter()
        out = conv.children(root)
        out = conv.resolve_emphasis(out)
    out = _blocks(out)
    out = _escape_line_starts(out)
    out = _PH.sub(lambda m: maths[int(m.group(1))], out)
    out = re.sub(r"[ \t]+\n", "\n", out)
    return re.sub(r"\n{3,}", "\n\n", out).strip()


_MERGEABLE = {"b", "strong", "i", "em", "u"}


def _merge_runs(root) -> None:
    """<b>Kirchhoff</b><b>'s</b> -> <b>Kirchhoff's</b>, so emphasis isn't split in two."""
    for el in list(root.iter()):
        prev = None
        for child in list(el):
            tag = child.tag.lower() if isinstance(child.tag, str) else ""
            if prev is not None and tag in _MERGEABLE and tag == prev.tag.lower() and not (prev.tail or "") and not child.attrib and not prev.attrib:
                if len(prev):
                    last = prev[-1]
                    last.tail = (last.tail or "") + (child.text or "")
                else:
                    prev.text = (prev.text or "") + (child.text or "")
                for grandchild in list(child):
                    prev.append(grandchild)
                prev.tail = child.tail
                el.remove(child)
            else:
                prev = child if tag else None


def _escape_text(s: str) -> str:
    s = re.sub(r"[ \t\r\n]+", " ", s.replace("\xa0", " "))
    s = re.sub(r"\\(?=[!-/:-@\[-`{-~])", r"\\\\", s)
    s = re.sub(r"([*`$])", r"\\\1", s)
    s = re.sub(r"~(?=~)|(?<=~)~", r"\\~", s)
    s = re.sub(r"(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])", r"\\_", s)
    s = re.sub(r"&(?=#?\w+;)", "&amp;", s)
    s = re.sub(r"<(?=[A-Za-z/!?])", "&lt;", s)
    return s


def _is_punct(ch: str) -> bool:
    if ch in "\ue000\ue001":
        return True
    return unicodedata.category(ch)[0] in "PS"


class _Converter:
    def __init__(self):
        self.em: list[str] = []  # emphasis pairs by id: "**" or "*"
        self.list_depth = 0

    def children(self, el) -> str:
        parts = [_escape_text(el.text or "")]
        for child in el:
            parts.append(self.node(child))
            parts.append(_escape_text(child.tail or ""))
        return "".join(parts)

    def node(self, el) -> str:
        tag = el.tag if isinstance(el.tag, str) else ""
        if not tag:  # comment or processing instruction
            return ""
        tag = tag.lower()
        if tag in _DROP_TAGS:
            return ""
        if tag == "br":
            return "\n"
        if tag in ("b", "strong"):
            return self.emphasis(el, "**", "b")
        if tag in ("i", "em"):
            return self.emphasis(el, "*", "i")
        if tag in _KEEP_TAGS:
            inner = self.children(el)
            return f"<{_KEEP_TAGS[tag]}>{inner}</{_KEEP_TAGS[tag]}>" if inner.strip() else inner
        if tag == "code":
            code = _PH.sub("\ue000\\1\ue001", el.text_content())
            fence = "``" if "`" in code else "`"
            pad = " " if fence == "``" else ""
            return f"{fence}{pad}{code}{pad}{fence}" if code else ""
        if tag == "pre":
            lines = el.text_content().strip("\n").split("\n")
            body = "\n".join(PRE + line for line in lines)
            return f"{HARD}{PRE}```\n{body}\n{PRE}```{HARD}"
        if tag in ("div", "section", "article", "center", "header", "footer"):
            return f"{SOFT}{self.children(el)}{SOFT}"
        if tag in ("p", "blockquote"):
            return f"{HARD}{self.children(el)}{HARD}"
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            inner = re.sub(r"\s*\n\s*", " ", self.children(el)).strip()
            return f"{HARD}{STRUCT}{'#' * int(tag[1])} {inner}{HARD}" if inner else ""
        if tag in ("ul", "ol"):
            self.list_depth += 1
            items, n = [], 0
            for child in el:
                if isinstance(child.tag, str) and child.tag.lower() == "li":
                    n += 1
                    marker = f"{n}." if tag == "ol" else "-"
                    inner = re.sub(r"\s*\n\s*", " ", self.children(child)).strip()
                    items.append(f"{SOFT}{STRUCT}{'   ' * (self.list_depth - 1)}{marker} {inner}")
                else:
                    items.append(self.node(child))
            self.list_depth -= 1
            return f"{HARD}{''.join(items)}{HARD}"
        if tag == "li":
            return f"{SOFT}{STRUCT}- {self.children(el).strip()}{SOFT}"
        if tag == "hr":
            return f"{HARD}{STRUCT}***{HARD}"
        if tag == "a":
            inner = self.children(el).strip()
            href = (el.get("href") or "").strip()
            if not href or href.lower().startswith(("javascript:", "vbscript:")) or not inner:
                return inner
            if re.search(r"[\s()<>]", href):
                href = f"<{href.replace('<', '%3C').replace('>', '%3E')}>"
            return f"[{inner}]({href})"
        if tag == "img":
            return self.image(el)
        if tag in ("span", "font"):
            style = self.style(el)
            inner = self.children(el)
            return f'<span style="{style}">{inner}</span>' if style and inner.strip() else inner
        if tag == "table":
            return f"{HARD}{STRUCT}{_table_html(el)}{HARD}"
        return self.children(el)

    def emphasis(self, el, mark: str, tag: str) -> str:
        inner = self.children(el)
        core = inner.strip(" \n" + SOFT + HARD)
        if not core:
            return inner
        lead = inner[: len(inner) - len(inner.lstrip(" \n" + SOFT + HARD))]
        trail = inner[len(inner.rstrip(" \n" + SOFT + HARD)) :]
        self.em.append(mark if "\n\n" not in core and HARD not in core else tag)
        i = len(self.em) - 1
        return f"{lead}\ue010{i}\ue011{core}\ue012{i}\ue013{trail}"

    def image(self, el) -> str:
        src = (el.get("src") or "").strip()
        style = (el.get("style") or "").replace(" ", "").lower()
        if not src or "display:none" in style:
            return ""
        alt = el.get("alt") or ""
        width, height = el.get("width"), el.get("height")
        if width or height or style or not re.fullmatch(r"[A-Za-z0-9._~/:%-]+", src):
            attrs = [f'src="{html.escape(src)}"']
            if alt:
                attrs.append(f'alt="{html.escape(alt)}"')
            for k, v in (("width", width), ("height", height)):
                if v and re.fullmatch(r"\d+%?|\d+px", v.strip()):
                    attrs.append(f'{k}="{v.strip()}"')
            return f"<img {' '.join(attrs)}>"
        return f"![{_escape_text(alt)}]({src})"

    def style(self, el) -> str:
        kept = []
        for decl in (el.get("style") or "").split(";"):
            name, _, value = decl.partition(":")
            name, value = name.strip().lower(), value.strip()
            if name in _STYLES and value and re.fullmatch(r"[#\w\s.,%()-]+", value):
                kept.append(f"{name}: {value}")
        color = el.get("color")
        if el.tag == "font" and color and re.fullmatch(r"#?\w+", color) and not any(k.startswith("color") for k in kept):
            kept.append(f"color: {color}")
        return "; ".join(kept)

    def resolve_emphasis(self, s: str) -> str:
        """** and * where CommonMark will read them as emphasis, else <b>/<i>."""
        positions: dict[int, dict] = {}
        for m in _EM.finditer(s):
            i = int(m.group(1) or m.group(2))
            positions.setdefault(i, {})["open" if m.group(1) else "close"] = (m.start(), m.end())

        def neighbor(pos: int, step: int) -> str | None:
            j = pos
            while 0 <= j < len(s):
                ch = s[j]
                if ch == "\ue010" or ch == "\ue012":  # skip a whole marker forward
                    j = s.index("\ue011" if ch == "\ue010" else "\ue013", j) + 1 if step > 0 else j - 1
                    continue
                if ch in "\ue011\ue013" and step < 0:
                    j = s.rindex("\ue010" if ch == "\ue011" else "\ue012", 0, j) - 1
                    continue
                if ch in "\ue020\ue021":
                    j += step
                    continue
                return " " if ch in (SOFT, HARD, "\n") else ch
            return None

        def flanking_ok(i: int) -> bool:
            (os_, oe), (cs, ce) = positions[i]["open"], positions[i]["close"]
            before, after_open = neighbor(os_ - 1, -1), neighbor(oe, 1)
            before_close, after = neighbor(cs - 1, -1), neighbor(ce, 1)

            def ws(c):
                return c is None or c.isspace()

            opener = not ws(after_open) and (not _is_punct(after_open) or ws(before) or _is_punct(before))
            closer = not ws(before_close) and (not _is_punct(before_close) or ws(after) or _is_punct(after))
            return opener and closer

        choice = {}
        for i, mark in enumerate(self.em):
            if mark in ("**", "*") and i in positions and len(positions[i]) == 2 and flanking_ok(i):
                choice[i] = (mark, mark)
            else:
                tag = {"**": "b", "*": "i"}.get(mark, mark)
                choice[i] = (f"<{tag}>", f"</{tag}>")
        return _EM.sub(lambda m: choice[int(m.group(1) or m.group(2))][0 if m.group(1) else 1], s)


def _table_html(el) -> str:
    import copy

    from lxml import html as lhtml

    t = copy.deepcopy(el)
    for bad in t.xpath(".//script|.//style"):
        bad.getparent().remove(bad)
    for node in t.iter():
        if not isinstance(node.tag, str):
            continue
        for attr in list(node.attrib):
            if attr not in ("colspan", "rowspan", "align"):
                del node.attrib[attr]
    t.tail = None
    out = lhtml.tostring(t, encoding="unicode", method="html")
    return re.sub(r"\s*\n\s*", " ", out)


def _blocks(s: str) -> str:
    """Turn the block-break markers (and the newlines around them) into one or two newlines."""

    def run(m: re.Match) -> str:
        chunk = m.group(0)
        if HARD in chunk or chunk.count("\n") >= 2:
            return "\n\n"
        return "\n"

    return re.sub(f"[ \t]*(?:[\n{SOFT}{HARD}][ \t]*)+", run, s)


_LINE_START = re.compile(r"^([#>+=-]|\d+(?=[.)](\s|$)))")


def _escape_line_starts(s: str) -> str:
    out = []
    for line in s.split("\n"):
        if line.startswith((STRUCT, PRE)):
            out.append(line[1:])
            continue
        line = line.lstrip(" \t")
        m = _LINE_START.match(line)
        if m:
            if m.group(1)[0].isdigit():
                n = len(m.group(1))
                line = line[:n] + "\\" + line[n:]
            else:
                line = "\\" + line
        out.append(line)
    return "\n".join(out).replace(STRUCT, "").replace(PRE, "")


# ---------------------------------------------------------------- the collection


@dataclass
class AnkiDeck:
    id: int
    name: str  # levels joined by '::'
    cards: int = 0  # directly in this deck (cards in filtered decks count in their home deck)
    suspended: int = 0
    note_types: list[str] = field(default_factory=list)
    config_id: int = 1


def _unicase(a: str, b: str) -> int:
    a, b = a.casefold(), b.casefold()
    return (a > b) - (a < b)


HOME = "CASE WHEN c.odid THEN c.odid ELSE c.did END"


class Collection:
    """An Anki collection extracted from an upload, read only: schema 18 (Anki 2.1.28 and later:
    note types, decks and presets in their own tables, as protobuf) or the legacy schema 11 (as
    JSON in the col table)."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        try:
            self.conn = sqlite3.connect(self.path)
            self.conn.row_factory = sqlite3.Row
            self.conn.create_collation("unicase", _unicase)
            tables = {r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if not {"col", "notes", "cards", "revlog"} <= tables:
                raise AnkiError("This file is not an Anki collection.")
            self.schema = 18 if {"notetypes", "fields", "templates", "decks", "deck_config"} <= tables else 11
            col = self.conn.execute("SELECT * FROM col").fetchone()
            if col is None:
                raise AnkiError("This Anki collection is empty.")
            self.crt = int(col["crt"])
            self.legacy = {k: _json(col[k], {}) for k in ("models", "decks", "dconf", "conf")} if self.schema == 11 else {}
        except sqlite3.DatabaseError as e:
            self.close()
            raise AnkiError("This file is not an Anki collection.") from e
        except AnkiError:
            self.close()
            raise

    def __enter__(self) -> Collection:
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        conn = getattr(self, "conn", None)
        if conn is not None:
            conn.close()
            self.conn = None

    def config(self, key: str, default=None):
        if self.schema == 11:
            return self.legacy["conf"].get(key, default)
        row = self.conn.execute("SELECT val FROM config WHERE key = ?", (key,)).fetchone()
        return default if row is None else _json(row[0], default)

    def fsrs_enabled(self) -> bool:
        return bool(self.config("fsrs", False))

    def count(self, sql: str) -> int:
        return int(self.conn.execute(sql).fetchone()[0] or 0)

    def cards(self) -> list[sqlite3.Row]:
        """Every card with its home deck (`home`: its own deck, or the deck a filtered deck took it
        from), by note."""
        return self.conn.execute(f"SELECT c.*, {HOME} AS home FROM cards c ORDER BY c.nid, c.ord").fetchall()

    def note(self, nid: int) -> sqlite3.Row | None:
        return self.conn.execute("SELECT * FROM notes WHERE id = ?", (nid,)).fetchone()

    def decks(self) -> list[AnkiDeck]:
        """The collection's normal (not filtered) decks, by name."""
        counts = {r[0]: (r[1], r[2]) for r in self.conn.execute(f"SELECT {HOME} AS home, COUNT(*), SUM(c.queue = -1) FROM cards c GROUP BY home")}
        types = self.note_types()
        names: dict[int, set] = defaultdict(set)
        for did, mid in self.conn.execute(f"SELECT DISTINCT {HOME}, n.mid FROM cards c JOIN notes n ON n.id = c.nid"):
            if mid in types:
                names[did].add(types[mid].name)
        found: list[tuple[int, str, int]] = []
        if self.schema == 18:
            for row in self.conn.execute("SELECT id, name, kind FROM decks"):
                normal = _pb_get(row["kind"], 1)
                if normal is None:  # a filtered deck
                    continue
                found.append((row["id"], row["name"], _pb_get(normal, 1, 1) or 1))
        else:
            for did, d in self.legacy["decks"].items():
                if not isinstance(d, dict) or d.get("dyn"):
                    continue
                found.append((int(did), str(d.get("name") or ""), int(d.get("conf") or 1)))
        out = []
        for did, name, config_id in found:
            cards, suspended = counts.get(did, (0, 0))
            out.append(AnkiDeck(id=did, name=name.replace("\x1f", "::"), cards=cards, suspended=suspended or 0, note_types=sorted(names.get(did, ())), config_id=config_id))
        return sorted(out, key=lambda d: d.name.casefold())

    def presets(self) -> dict[int, dict]:
        """Deck option presets: {id: {name, parameters (FSRS weights, newest version set), desired_retention}}.
        A legacy collection has no FSRS presets."""
        if self.schema == 11:
            return {}
        out = {}
        for row in self.conn.execute("SELECT id, name, config FROM deck_config"):
            fields = {n: v for n, _, v in pb_fields(row["config"])}
            weights = next((w for n in (6, 5, 3) if (w := _pb_floats(fields.get(n)))), [])
            retention = fields.get(37)
            out[row["id"]] = {"name": row["name"], "parameters": weights, "desired_retention": round(retention, 4) if isinstance(retention, float) else None}
        return out

    def note_types(self) -> dict[int, NoteType]:
        if hasattr(self, "_types"):
            return self._types
        out = {}
        if self.schema == 18:
            for row in self.conn.execute("SELECT id, name, config FROM notetypes"):
                names = [r[0] for r in self.conn.execute("SELECT name FROM fields WHERE ntid = ? ORDER BY ord", (row["id"],))]
                qfmts, afmts, tnames = [], [], []
                for tname, cfg in self.conn.execute("SELECT name, config FROM templates WHERE ntid = ? ORDER BY ord", (row["id"],)):
                    tnames.append(str(tname or ""))
                    for side, number in ((qfmts, 1), (afmts, 2)):  # CardTemplate.Config: q_format 1, a_format 2
                        f = _pb_get(cfg, number, b"")
                        side.append(f.decode("utf-8", "replace") if isinstance(f, bytes) else "")
                cfg = row["config"] or b""  # Notetype.Config: kind 1, css 3, original_stock_kind 9
                css = _pb_get(cfg, 3, b"")
                out[row["id"]] = NoteType(
                    row["id"], row["name"], names, qfmts, is_cloze=_pb_get(cfg, 1, 0) == 1, stock_kind=_pb_get(cfg, 9, 0) or 0, afmts=afmts,
                    tnames=tnames, css=css.decode("utf-8", "replace") if isinstance(css, bytes) else "",
                )  # fmt: skip
        else:
            for mid, m in self.legacy["models"].items():
                if not isinstance(m, dict):
                    continue
                names = [f.get("name", "") for f in sorted(m.get("flds") or [], key=lambda f: f.get("ord", 0))]
                tmpls = sorted(m.get("tmpls") or [], key=lambda t: t.get("ord", 0))
                qfmts, afmts = [str(t.get("qfmt") or "") for t in tmpls], [str(t.get("afmt") or "") for t in tmpls]
                out[int(mid)] = NoteType(
                    int(mid), str(m.get("name") or ""), names, qfmts, is_cloze=m.get("type") == 1, stock_kind=int(m.get("originalStockKind") or 0), afmts=afmts,
                    tnames=[str(t.get("name") or "") for t in tmpls], css=str(m.get("css") or ""),
                )  # fmt: skip
        self._types = out
        return out


# ---------------------------------------------------------------- the report


@dataclass
class Report:
    """What an import brought over, counted in Anki's terms (its notes, cards and reviews), and
    what it left out."""

    notes: int = 0  # notes made into card groups
    cards: int = 0
    reviews: int = 0
    decks: int = 0  # decks made here
    media_copied: int = 0
    media_present: int = 0  # images that were here already
    missing_media: list[str] = field(default_factory=list)  # names of images the file didn't hold (at most LIST_CAP)
    missing_media_count: int = 0
    note_types: dict[str, int] = field(default_factory=dict)  # note types not Anki's stock ones, kept as Margin note types: notes brought or moved to them
    converted: int = 0  # notes brought over before as self-check cards, now moved to their note type (cards and history kept)
    fallback_types: dict[str, int] = field(default_factory=dict)  # note types not Anki's stock ones that came over as self-check cards all the same: notes
    already: int = 0  # cards brought over by an earlier import
    from_study_reader: int = 0  # cards that came from Anki through Study Reader's import
    kept_anki_due: int = 0  # learned cards given Anki's due date rather than the replay's
    schedule_only: int = 0  # cards Anki held learned without a review history: Anki's schedule taken as it was
    skipped: int = 0  # cards that couldn't come over
    errors: list[str] = field(default_factory=list)  # why (at most LIST_CAP)
    error_count: int = 0
    sounds: int = 0  # [sound:...] references, left as text
    parameters: list[float] | None = None  # Anki's FSRS weights, if taken
    retention: float | None = None  # Anki's desired retention, if taken
    hints: list[str] = field(default_factory=list)

    def error(self, message: str, cards: int = 1) -> None:
        self.skipped += cards
        self.error_count += 1
        if len(self.errors) < LIST_CAP:
            self.errors.append(message)


# ---------------------------------------------------------------- images


class Media:
    """The images a package holds, copied into the media store the first time a note shows one
    (named as in Anki when that is a name the store serves and no other file has it, else by
    their content)."""

    def __init__(self, zip_path: Path | None, entries: dict[str, str], report: Report):
        self.zip = zipfile.ZipFile(zip_path) if zip_path is not None and zip_path.is_file() else None
        self.entries = entries
        self.report = report
        self.names: dict[str, str | None] = {}
        self.missing: set[str] = set()
        self.dir = get_settings().home / "media"
        self.dir.mkdir(parents=True, exist_ok=True)

    def __enter__(self) -> Media:
        return self

    def __exit__(self, *exc) -> None:
        if self.zip is not None:
            self.zip.close()

    def _missing(self, name: str) -> None:
        if name not in self.missing:
            self.missing.add(name)
            self.report.missing_media_count += 1
            if len(self.report.missing_media) < LIST_CAP:
                self.report.missing_media.append(name)

    def target(self, name: str) -> str | None:
        """The media store's name for an image a note names, copying it there the first time;
        None if the file doesn't hold it."""
        if name in self.names:
            return self.names[name]
        base = next((c for c in dict.fromkeys((name, urllib.parse.unquote(name), html.unescape(name))) if c in self.entries), None)
        data = None
        if base is not None and self.zip is not None and "/" not in base and "\\" not in base and not base.startswith("."):
            try:
                data = self.zip.read(self.entries[base])
                if data.startswith(ZSTD_MAGIC):
                    data = zstandard.ZstdDecompressor().decompressobj().decompress(data)
            except (KeyError, zipfile.BadZipFile, zstandard.ZstdError, OSError):
                data = None
        if data is None:
            self._missing(name)
            self.names[name] = None
            return None
        target = base
        dest = self.dir / target
        if not SAFE_MEDIA.match(target) or (dest.exists() and dest.read_bytes() != data):
            suffix = Path(base).suffix.lower()
            target = hashlib.sha256(data).hexdigest()[:24] + (suffix if re.fullmatch(r"\.[a-z0-9]{1,10}", suffix) else "")
            dest = self.dir / target
        if dest.exists():
            self.report.media_present += 1
        else:
            tmp = dest.with_name(dest.name + ".part")
            tmp.write_bytes(data)
            os.replace(tmp, dest)
            self.report.media_copied += 1
        self.names[name] = target
        return target


def rewrite_media(kind: str, fields: dict, media: Media) -> dict:
    """Fields with every image they name copied to the media store and referred to by its URL."""

    def url(ref: str) -> str | None:
        bare = model.media_name(html.unescape(ref))
        if bare is None or ref.startswith(model.MEDIA_URL):
            return None
        new = media.target(bare)
        return model.media_url(new) if new else None

    def text(s: str) -> str:
        s = re.sub(r'(<img\b[^>]*?\bsrc=)(["\'])([^"\']+)\2', lambda m: m.group(1) + m.group(2) + (url(m.group(3)) or m.group(3)) + m.group(2), s, flags=re.I)
        return re.sub(r"(!\[[^\]]*\]\(<?)([^)>\s]+)(>?\))", lambda m: m.group(1) + (url(m.group(2)) or m.group(2)) + m.group(3), s)

    out = {}
    for k, v in fields.items():
        if k == "image" and kind == "image_labels" and isinstance(v, str):
            out[k] = (url(v) or v) if v else v
        elif isinstance(v, str):
            out[k] = text(v)
        else:
            out[k] = v
    return out


# ---------------------------------------------------------------- note types brought over

NOTETYPE_REF = "anki:notetype:"
_FIELD_BAD = re.compile(r'[{}:#^/"]+')  # what Margin's field names can't hold (notetypes.clean)
_TAG = re.compile(r"\{\{([#^/]?)([^{}]*?)\}\}")
_FONTS = (".woff", ".woff2", ".ttf", ".otf", ".eot")  # the page drops @font-face: not copied


def safe_field_names(names: list[str]) -> list[str]:
    """Anki's field names as a Margin note type takes them: the characters its templates can't
    name a field with ({ } : # ^ / and quotes) become spaces, a name the templates use for
    something else (notetypes.RESERVED: Tags, Deck, ...) gets ' field' after it, and a name
    used twice a number."""
    out: list[str] = []
    seen: set[str] = set()
    for i, name in enumerate(names):
        base = " ".join(_FIELD_BAD.sub(" ", str(name or "")).split()) or f"Field {i + 1}"
        if base.lower() in notetypes.RESERVED:
            base += " field"
        new, n = base, 1
        while new.lower() in seen:
            n += 1
            new = f"{base} {n}"
        seen.add(new.lower())
        out.append(new)
    return out


def rename_fields(template: str, renames: dict[str, str]) -> str:
    """A template with its field references ({{F}}, {{filter:F}}, {{#F}}, {{^F}}, {{/F}}) renamed
    (renames: Anki's name in lower case -> Margin's). A reference is matched whole first, then by
    what follows each ':' (filters), left to right, so a name holding ':' is still found."""

    def tag(m: re.Match) -> str:
        sigil, body = m[1], m[2].strip()
        if body.lower() in renames:
            return "{{" + sigil + renames[body.lower()] + "}}"
        for i, ch in enumerate(body):
            if ch == ":" and (name := body[i + 1 :].strip().lower()) in renames:
                return "{{" + sigil + body[: i + 1] + renames[name] + "}}"
        return m[0]

    return _TAG.sub(tag, template or "")


def _own_media(text: str, media: Media, *, css: bool = False) -> str:
    """A template's (or, with css, a style sheet's) own images copied to the media store and named
    by their URL: <img src=...> in a template, url(...) in a style sheet. A name made from a field
    ({{...}}) is left as it is, and so are fonts (the page drops @font-face)."""

    def url(ref: str) -> str | None:
        bare = model.media_name(html.unescape(ref))
        if bare is None or "{{" in ref or ref.startswith(model.MEDIA_URL) or Path(bare).suffix.lower() in _FONTS:
            return None
        new = media.target(bare)
        return model.media_url(new) if new else None

    if css:
        return re.sub(r"(url\(\s*)(['\"]?)([^'\")\s]+)\2(\s*\))", lambda m: m[1] + m[2] + (url(m[3]) or m[3]) + m[2] + m[4], text or "", flags=re.I)
    return re.sub(r'(<img\b[^>]*?\bsrc=)(["\'])([^"\']+)\2', lambda m: m[1] + m[2] + (url(m[3]) or m[3]) + m[2], text or "", flags=re.I)


_CARD_RULE = re.compile(r"(^|[}\s,])\.card\s*\{([^}]*)\}", re.S)
_DEFAULT_COLOUR = re.compile(
    r"(?<![-\w])(color\s*:\s*(black|#000|#000000)|background-color\s*:\s*(white|#fff|#ffffff))\s*(!important\s*)?;?", re.I
)


def without_default_colours(css: str) -> str:
    """A note type's CSS without the black-on-white Anki writes into every new type's `.card` rule:
    Margin's face has its own colours, light and dark, and those would leave a white box in the
    dark scheme. Other colours are the learner's choice and stay."""
    return _CARD_RULE.sub(lambda m: m[1] + ".card {" + _DEFAULT_COLOUR.sub("", m[2]) + "}", css or "")


def margin_note_type(db: DB, nt: NoteType, media: Media, report: Report | None = None) -> notetypes.NoteType | None:
    """The Margin note type an Anki note type not of Anki's stock kinds (NoteType.generic) comes
    over as: its fields (safe_field_names), its templates with their references renamed to match,
    its style sheet (notetypes.clean drops @import and outside url()s), its own images copied.
    Made the first time (source_ref 'anki:notetype:<Anki id>'); after that the one here is used as
    it is, whatever was changed in it since, and notes are matched to its fields by name. None for
    a stock type, or one Margin can't take (more fields or templates than it allows, a template
    too long or with an empty front): its notes are then flattened to self-check cards."""
    if not nt.generic:
        return None
    ref = f"{NOTETYPE_REF}{nt.id}"
    row = db.one("SELECT * FROM note_types WHERE source_ref = ?", [ref])
    if row is not None:
        return notetypes.NoteType.from_row(row)
    names = safe_field_names(nt.fields)
    renames = {a.lower(): b for a, b in zip(nt.fields, names) if a.lower() not in notetypes.RESERVED}
    templates = [
        {
            "name": nt.tnames[i] if i < len(nt.tnames) else "",
            "front": _own_media(rename_fields(q, renames), media),
            "back": _own_media(rename_fields(nt.afmts[i] if i < len(nt.afmts) else "", renames), media),
        }
        for i, q in enumerate(nt.qfmts)
    ]
    try:
        try:
            made = notetypes.clean(nt.name, names, templates, _own_media(without_default_colours(nt.css), media, css=True))
        except notetypes.NoteTypeError:
            made = notetypes.clean(nt.name, names, templates, "")
            if report is not None:
                report.hints.append(f"The note type {nt.name} came without its style, which is longer than Margin takes.")
    except notetypes.NoteTypeError as e:
        log.info("Anki note type %s (%s) is flattened: %s", nt.id, nt.name, e)
        return None
    made.id = store.add_note_type(db, made, source_ref=ref)
    made.source_ref = ref
    return made


def custom_fields(target: notetypes.NoteType, nt: NoteType, values: list[str]) -> dict:
    """An Anki note's field values (raw HTML) as the fields of its Margin note type, in Markdown,
    matched by name (safe_field_names); a field of the note type no Anki field matches is empty.
    Images are still named as in Anki."""
    texts = {name.lower(): to_markdown(values[i]) if i < len(values) else "" for i, name in enumerate(safe_field_names(nt.fields))}
    return {f: texts.get(f.lower(), "") for f in target.fields}


# ---------------------------------------------------------------- what is here already


class Known:
    """Cards already here from Anki: by Anki id (an earlier import), or Study Reader's (created at
    Anki's card id / 1000, with the same type and text)."""

    def __init__(self, db: DB):
        self.cards = {int(r["source_ref"][10:]): r["id"] for r in db.all("SELECT id, source_ref FROM cards WHERE source_ref LIKE 'anki:card:%'") if r["source_ref"][10:].isdigit()}
        self.groups = {int(r["source_ref"][10:]): r["id"] for r in db.all("SELECT id, source_ref FROM card_groups WHERE source_ref LIKE 'anki:note:%'") if r["source_ref"][10:].isdigit()}
        self.by_ms: dict[int, list] = defaultdict(list)
        for r in db.all(
            "SELECT c.created_at, g.kind, g.sort_text FROM cards c JOIN card_groups g ON g.id = c.group_id WHERE c.source_ref IS NULL OR c.source_ref NOT LIKE 'anki:%'"
        ):
            self.by_ms[round(r["created_at"] * 1000)].append((r["created_at"], r["kind"], r["sort_text"]))

    def imported(self, cid: int) -> bool:
        return cid in self.cards

    def candidate(self, cid: int) -> bool:
        return any(k in self.by_ms for k in (cid - 1, cid, cid + 1))

    def from_study_reader(self, cid: int, kind: str, sorts: set[str]) -> bool:
        return any(
            abs(created - cid / 1000) < 0.001 and model.kind_name(k) == kind and s in sorts
            for key in (cid - 1, cid, cid + 1) for created, k, s in self.by_ms.get(key, ())
        )  # fmt: skip


def _converted(col: Collection, types: dict[int, NoteType], cache: dict, nid: int) -> tuple[str, dict, set[str]] | None:
    """A note as (kind, fields, the sort texts Study Reader may have given it), images still named
    as in Anki; None if it can't be read. Study Reader read every note of a type not Anki's own by
    the fallback, so its sort text is a second candidate there."""
    if nid not in cache:
        note = col.note(nid)
        nt = types.get(note["mid"]) if note is not None else None
        try:
            if nt is None:
                cache[nid] = None
            else:
                values = note["flds"].split("\x1f")
                kind, fields = note_fields(nt, values)
                sorts = {model.sort_text(kind, fields)}
                if nt.generic:
                    sorts.add(model.sort_text("self_check", fallback_fields(values)))
                cache[nid] = (kind, fields, sorts)
        except (ValueError, KeyError, TypeError):
            cache[nid] = None
    return cache[nid]


# ---------------------------------------------------------------- reading a package


def summarize(db: DB, col: Collection, fmt: str, media: int) -> dict:
    """What a collection holds, for the learner to pick decks from: each deck with how many of its
    cards are here already (by either rule)."""
    known = Known(db)
    types = col.note_types()
    cache: dict = {}
    already: Counter = Counter()
    for c in col.cards():
        cid = c["id"]
        if known.imported(cid):
            already[c["home"]] += 1
        elif known.candidate(cid) and (conv := _converted(col, types, cache, c["nid"])) is not None:
            if known.from_study_reader(cid, conv[0], conv[2]):
                already[c["home"]] += 1
    return {
        "format": fmt, "schema": col.schema, "notes": col.count("SELECT COUNT(*) FROM notes"), "cards": col.count("SELECT COUNT(*) FROM cards"),
        "reviews": col.count("SELECT COUNT(*) FROM revlog WHERE ease BETWEEN 1 AND 4"), "media": media, "fsrs": col.fsrs_enabled(),
        "decks": [{"id": d.id, "name": d.name, "cards": d.cards, "suspended": d.suspended, "already": already[d.id], "note_types": d.note_types} for d in col.decks()],
    }  # fmt: skip


def media_entries(raw: bytes) -> dict[str, str]:
    """A package's `media` member as {file name: member name}: JSON {"0": "name"} in legacy
    packages, zstd-compressed protobuf MediaEntries (entry n is member "n") in current ones."""
    if not raw:
        return {}
    if raw.startswith(ZSTD_MAGIC):
        raw = zstandard.ZstdDecompressor().decompressobj().decompress(raw)
    else:
        try:
            data = json.loads(raw.decode("utf-8"))
            return {str(name): str(member) for member, name in data.items() if name} if isinstance(data, dict) else {}
        except (ValueError, UnicodeDecodeError):
            pass
    out: dict[str, str] = {}
    entries = [v for n, w, v in pb_fields(raw) if n == 1 and w == 2]
    for i, entry in enumerate(entries):
        fields = {n: v for n, _, v in pb_fields(entry)}
        name = fields.get(1, b"")
        name = name.decode("utf-8", "replace") if isinstance(name, bytes) else ""
        if name:
            out[name] = str(fields.get(255, i))
    return out


def _copy_capped(src, dst, limit: int) -> None:
    written = 0
    while chunk := src.read(COPY_BYTES):
        written += len(chunk)
        if written > limit:
            raise AnkiError("The collection in this package is too large to import.", 413)
        dst.write(chunk)


def extract(upload: Path, filename: str, collection_to: Path) -> tuple[str, dict[str, str]]:
    """Put the upload's collection at `collection_to` (streamed: a package's member is
    decompressed piece by piece, never held whole); returns (format, media entries)."""
    with open(upload, "rb") as f:
        head = f.read(16)
    if head.startswith(SQLITE_MAGIC):
        os.replace(upload, collection_to)
        return "collection", {}
    if not head.startswith(ZIP_MAGIC):
        raise AnkiError("This is not an Anki file: choose collection.anki2, a .colpkg or an .apkg.")
    fmt = "apkg" if filename.lower().endswith(".apkg") else "colpkg"
    try:
        with zipfile.ZipFile(upload) as z:
            names = set(z.namelist())
            member = next((m for m in COLLECTION_MEMBERS if m in names), None)
            if member is None:
                raise AnkiError("This package holds no Anki collection.")
            with z.open(member) as src, open(collection_to, "wb") as dst:
                if member.endswith("b"):
                    with zstandard.ZstdDecompressor().stream_reader(src) as reader:
                        _copy_capped(reader, dst, MAX_BYTES)
                else:
                    _copy_capped(src, dst, MAX_BYTES)
            entries = media_entries(z.read("media")) if "media" in names else {}
    except (zipfile.BadZipFile, zstandard.ZstdError, EOFError) as e:
        raise AnkiError("This package can't be read: it may be damaged, or not from Anki.") from e
    return fmt, entries


# ---------------------------------------------------------------- migrating


def _anki_due(c, crt: int) -> float:
    """When Anki has a card due: a learned card's day (at its middle, so a clock change can't move
    it to the day before), a learning card's moment."""
    due_value = c["odue"] if c["odid"] and c["odue"] else c["due"]
    if c["type"] == 2 or (c["type"] in (1, 3) and due_value < 1_000_000_000):
        return crt + due_value * 86400 + 12 * 3600
    return float(due_value)


def _stored_schedule(c, crt: int, card_id: int, created: float) -> dict | None:
    """The schedule Anki holds for a card it has learned or is learning but has no review log for
    (Anki's FSRS memory state if it kept one, else its interval as the stability)."""
    if c["type"] not in (1, 2, 3):
        return None
    due = _anki_due(c, crt)
    data = _json(c["data"], {})
    s = data.get("s") or max(c["ivl"], 1)
    d = data.get("d") or 5.0
    last = data.get("lrt") or max(min(due - max(c["ivl"], 1) * 86400, clock()), created)
    state = State(c["type"])
    step = 0 if state in (State.Learning, State.Relearning) else None
    fsrs_card = Card(card_id=card_id, state=state, step=step, stability=float(s), difficulty=float(d), due=schedule.dt(due), last_review=schedule.dt(float(last)))
    return {**schedule.schedule_columns(fsrs_card), "reps": max(c["reps"], 1), "lapses": c["lapses"]}


def _history(db: DB, con, card_id: int, c, logs: list, crt: int, now: float, report: Report) -> dict | None:
    """Write a card's Anki history (reviews, and Forget / Set due date entries) and return the
    schedule its replay gives (None: new)."""
    rows, events = [], []
    new = True
    last = 0.0
    for r in logs:
        t = r["id"] / 1000
        if r["type"] in (4, 5) and r["ease"] == 0:  # by hand: Forget (no interval) or Set due date
            if r["ivl"] == 0:
                kind, due, new = "forget", None, True
            elif r["ivl"] > 0:
                kind, due = "due", t + r["ivl"] * 86400
            else:
                continue
            eid = con.execute("INSERT INTO card_reschedules (card_id, kind, due, at) VALUES (?, ?, ?, ?)", (card_id, kind, due, t)).lastrowid
            events.append({"id": eid, "kind": kind, "due": due, "at": t})
            continue
        cur = con.execute(
            "INSERT OR IGNORE INTO card_reviews (card_id, rating, source, response, verdict, reviewed_at, duration, was_new, source_ref) VALUES (?, ?, 'import', '', NULL, ?, ?, ?, ?)",
            (card_id, r["ease"], t, max(0, min(int(r["time"] or 0), MAX_REVIEW_MS)), int(new), f"anki:revlog:{r['id']}"),
        )
        if cur.rowcount:
            rows.append({"id": cur.lastrowid, "reviewed_at": t, "rating": r["ease"], "was_new": int(new)})
            new = False
            last = max(last, t)
    report.reviews += len(rows)
    cols = schedule.replay_log(db, card_id, rows, events)
    if cols is None:
        return None
    if c["type"] == 2 and cols["stage"] == State.Review.value:
        anki_due = _anki_due(c, crt)
        if schedule.day_of(cols["due"]) != schedule.day_of(anki_due):
            at = max(now, last + 1)
            eid = con.execute("INSERT INTO card_reschedules (card_id, kind, due, at) VALUES (?, 'due', ?, ?)", (card_id, anki_due, at)).lastrowid
            events.append({"id": eid, "kind": "due", "due": anki_due, "at": at})
            cols = schedule.replay_log(db, card_id, rows, events)
            report.kept_anki_due += 1
    return cols


def _move_to_note_type(
    db: DB, col: Collection, types: dict, cache: dict, nid: int, nt: NoteType, group, target: notetypes.NoteType, media: Media, now: float,
) -> bool:  # fmt: skip
    """Move a note brought over before as a self-check card (its type flattened) to its note type,
    keeping its cards and their history: each card keeps its ord, which is Anki's template index.
    Only a group still showing what the import made of the note (by its template, or by the
    fallback), so an edit made here is never overwritten, and only if each of its cards has its
    template in the note type. True if moved."""
    conv = _converted(col, types, cache, nid)
    if conv is None:
        return False
    note = col.note(nid)
    values = note["flds"].split("\x1f")
    readings = [conv[1], fallback_fields(values)] if conv[0] == "self_check" else [fallback_fields(values)]
    if json.loads(group["fields"]) not in [rewrite_media("self_check", f, media) for f in readings]:
        return False
    fields = rewrite_media("custom", custom_fields(target, nt, values), media)
    ords = set(model.card_ords("custom", fields, target))
    cards = db.all("SELECT id, ord FROM cards WHERE group_id = ?", [group["id"]])
    if not ords or any(c["ord"] not in ords for c in cards):
        return False
    with db.tx() as con:
        con.execute(
            "UPDATE card_groups SET kind = 'custom', fields = ?, sort_text = ?, search_text = ?, note_type_id = ?, updated_at = ? WHERE id = ?",
            (model.dumps(fields), model.sort_text("custom", fields), model.search_text("custom", fields), target.id, now, group["id"]),
        )
        for c in cards:
            data = model.dumps(model.card_data("custom", fields, c["ord"], target))
            con.execute("UPDATE cards SET variant = CASE WHEN data = ? THEN variant ELSE '' END, data = ?, updated_at = ? WHERE id = ?", (data, data, now, c["id"]))
    return True


def migrate(
    db: DB, col: Collection, media: Media, deck_ids, *, history: bool = True, fsrs: bool = False, parent: str = "",
    report: Report | None = None, progress: Callable[[int, int], None] | None = None, now: float | None = None,
) -> Report:  # fmt: skip
    """Bring the cards of these Anki decks (each deck's own cards, not its subdecks') over. Cards
    here already (Known) are left as they are, so it can be run again, e.g. for more decks."""
    now = clock() if now is None else now
    report = report or Report()
    deck_ids = {int(d) for d in deck_ids}
    if not deck_ids:
        return report
    decks = {d.id: d for d in col.decks()}
    types = col.note_types()
    known = Known(db)
    by_note: dict[int, list] = defaultdict(list)
    for c in col.cards():
        if c["home"] in deck_ids:
            by_note[c["nid"]].append(c)
    wanted = {c["id"] for cs in by_note.values() for c in cs}
    revlog: dict[int, list] = defaultdict(list)
    if history:
        for r in col.conn.execute("SELECT * FROM revlog ORDER BY id"):
            if r["cid"] in wanted and ((1 <= r["ease"] <= 4 and r["type"] in (0, 1, 2, 3)) or (r["type"] in (4, 5) and r["ease"] == 0)):
                revlog[r["cid"]].append(r)
    decks_before = db.val("SELECT COUNT(*) FROM decks", [], 0)
    parent = store.deck_name(parent)
    deck_cache: dict[int, int] = {}
    configs: Counter = Counter()
    fallback: Counter = Counter()
    kept_types: Counter = Counter()
    cache: dict = {}
    margin_types: dict[int, notetypes.NoteType | None] = {}

    def target_of(nt: NoteType) -> notetypes.NoteType | None:
        if nt.id not in margin_types:
            margin_types[nt.id] = margin_note_type(db, nt, media, report)
        return margin_types[nt.id]

    note_ids = list(by_note)
    for done, nid in enumerate(note_ids):
        if progress and done and done % 50 == 0:
            progress(done, len(note_ids))
        todo = []
        for c in by_note[nid]:
            if known.imported(c["id"]):
                report.already += 1
            else:
                todo.append(c)
        if not todo and nid not in known.groups:
            continue
        note = col.note(nid)
        nt = types.get(note["mid"]) if note is not None else None
        if note is None or nt is None:
            if todo:
                report.error(f"Anki note {nid}: its note type is missing", len(todo))
            continue
        group = store.group(db, known.groups[nid]) if nid in known.groups else None
        if group is not None and group["kind"] == "self_check" and nt.generic and (target := target_of(nt)) is not None:
            if _move_to_note_type(db, col, types, cache, nid, nt, group, target, media, now):
                report.converted += 1
                kept_types[target.name] += 1
                group = store.group(db, group["id"])
        if not todo:
            continue
        conv = _converted(col, types, cache, nid)
        if conv is None:
            report.error(f"Anki note {nid} ({nt.name}): it couldn't be read", len(todo))
            continue
        kind, fields, sorts = conv
        rest = []
        for c in todo:
            if known.candidate(c["id"]) and known.from_study_reader(c["id"], kind, sorts):
                report.from_study_reader += 1
            else:
                rest.append(c)
        if not (todo := rest):
            continue
        target = None
        if group is not None:
            kind, fields = model.kind_name(group["kind"]), json.loads(group["fields"])
            target = store.group_note_type(db, group)
        else:
            if nt.generic and (target := target_of(nt)) is not None:
                own = rewrite_media("custom", custom_fields(target, nt, note["flds"].split("\x1f")), media)
                if model.card_ords("custom", own, target):
                    kind, fields = "custom", own
                else:  # no card of the note type shows anything of this note: flattened instead
                    target = None
            if target is None:
                fields = rewrite_media(kind, fields, media)
            try:
                model.check(kind, fields, target)
            except model.CardError as e:
                report.error(f"Anki note {nid} ({nt.name}): {e}", len(todo))
                continue
        ords = set(model.card_ords(kind, fields, target))
        with db.tx() as con:
            if group is None:
                tags = [t for t in (model.clean_tag(t) for t in note["tags"].split()) if t]
                group_id = store._insert_group(con, kind, fields, model.join_tags(tags), now, source_ref=f"anki:note:{nid}", created_at=nid / 1000, nt=target)
                con.execute("UPDATE card_groups SET updated_at = ? WHERE id = ?", (float(note["mod"]), group_id))
                known.groups[nid] = group_id
            else:
                group_id = group["id"]
            taken = {r[0] for r in con.execute("SELECT ord FROM cards WHERE group_id = ?", (group_id,))}
            for c in todo:
                if c["ord"] not in ords:
                    report.error(f"Anki card {c['id']} (note {nid}, {nt.name}): its card {c['ord'] + 1} has no counterpart here")
                    continue
                if c["ord"] in taken:
                    report.already += 1
                    continue
                if c["home"] not in deck_cache:
                    name = decks[c["home"]].name if c["home"] in decks else store.DEFAULT_DECK
                    deck_cache[c["home"]] = store._ensure_deck(con, f"{parent}::{name}" if parent else name)
                created = c["id"] / 1000
                card_id = store._insert_card(
                    con, group_id, c["ord"], deck_cache[c["home"]], kind, fields, now, created_at=created, nt=target,
                    source_ref=f"anki:card:{c['id']}", suspended=int(c["queue"] == -1), flag=c["flags"] & 7,
                )  # fmt: skip
                taken.add(c["ord"])
                cols = _history(db, con, card_id, c, revlog.get(c["id"], []), col.crt, now, report) if history else None
                if cols is None and history:
                    cols = _stored_schedule(c, col.crt, card_id, created)
                    if cols is not None:  # nothing in the log gives it: recorded, so that a replay keeps it
                        schedule.set_start(con, card_id, cols)
                        report.schedule_only += 1
                cols = {**(cols or {}), "updated_at": float(c["mod"])}
                con.execute(f"UPDATE cards SET {', '.join(f'{k} = ?' for k in cols)} WHERE id = ?", [*cols.values(), card_id])
                known.cards[c["id"]] = card_id
                configs[decks[c["home"]].config_id if c["home"] in decks else 1] += 1
                report.cards += 1
        if group is None:
            report.notes += 1
            report.sounds += sum(v.count("[sound:") for v in note["flds"].split("\x1f"))
            if target is not None:
                kept_types[target.name] += 1
            elif nt.generic:
                fallback[nt.name] += 1
    if progress:
        progress(len(note_ids), len(note_ids))
    report.fallback_types = dict(fallback)
    report.note_types = dict(kept_types)
    report.decks = db.val("SELECT COUNT(*) FROM decks", [], 0) - decks_before
    if fsrs and configs:
        _take_parameters(db, col, configs, report)
    return report


def _take_parameters(db: DB, col: Collection, configs: Counter, report: Report) -> None:
    """Use the FSRS weights and desired retention of the preset most of the cards came under."""
    presets = col.presets()
    for config_id, _ in configs.most_common():
        preset = presets.get(config_id)
        if not preset:
            continue
        if preset["parameters"]:
            try:
                schedule.set_parameters(db, preset["parameters"])
                report.parameters = list(schedule.fsrs6_parameters(preset["parameters"]))
            except ValueError as e:
                report.error_count += 1
                report.errors.append(f"Anki's FSRS parameters ({preset['name']}) couldn't be used: {e}")
        retention = preset["desired_retention"]
        if retention and 0.7 <= retention <= 0.99:
            try:
                write_config({"cards.desired_retention": round(float(retention), 2)})
                report.retention = round(float(retention), 2)
            except ValueError as e:
                report.error_count += 1
                report.errors.append(f"Anki's desired retention ({retention}) couldn't be used: {e}")
        return


# ---------------------------------------------------------------- uploads and imports


def upload_dir() -> Path:
    p = get_settings().home / "imports" / "anki"
    p.mkdir(parents=True, exist_ok=True)
    return p


def _upload_path(import_id: int) -> Path:
    return upload_dir() / f"{import_id}.upload"


def _collection_path(import_id: int) -> Path:
    return upload_dir() / f"{import_id}.collection"


def _media_path(import_id: int) -> Path:
    return upload_dir() / f"{import_id}.media.json"


def _remove_files(import_id: int) -> None:
    for p in (_upload_path(import_id), _collection_path(import_id), _media_path(import_id)):
        p.unlink(missing_ok=True)


def _row(db: DB, import_id: int):
    row = db.one("SELECT * FROM card_imports WHERE id = ?", [import_id])
    if row is None:
        raise LookupError("import not found")
    return row


def _set(db: DB, import_id: int, **cols) -> None:
    db.update("card_imports", import_id, **cols, updated_at=clock())


def _clean_stale(db: DB) -> None:
    """Delete the files of uploads left for a day without being imported."""
    cutoff = clock() - STALE_SECONDS
    for row in db.all("SELECT id, status FROM card_imports WHERE status IN ('uploading', 'ready', 'error') AND updated_at < ?", [cutoff]):
        _remove_files(row["id"])
        if row["status"] != "error":
            _set(db, row["id"], status="error", error="This upload was not imported within a day; upload it again.")


def create(db: DB, filename: str, size: int) -> int:
    """A new upload of `size` bytes; returns its id. Raises AnkiError."""
    name = Path(str(filename or "").replace("\\", "/")).name.strip()[:200]
    if Path(name).suffix.lower() not in EXTENSIONS:
        raise AnkiError("Choose an Anki file: collection.anki2, a .colpkg or an .apkg.")
    if size <= 0:
        raise AnkiError("That file is empty.")
    if size > MAX_BYTES:
        raise AnkiError(f"That file is larger than {MAX_BYTES // 1024**3} GB, the most an import takes.", 413)
    _clean_stale(db)
    if shutil.disk_usage(upload_dir()).free < 2 * size + SPARE_BYTES:
        raise AnkiError("The server hasn't the disk space for this file: it needs twice the file's size free.", 507)
    now = clock()
    import_id = db.insert("card_imports", filename=name, size=int(size), received=0, status="uploading", created_at=now, updated_at=now)
    _upload_path(import_id).write_bytes(b"")
    return import_id


def write_chunk(db: DB, import_id: int, offset: int, data: bytes) -> int:
    """Write a piece of an upload at `offset` (the bytes received so far, or less to send a piece
    again); returns the bytes received. Raises AnkiError."""
    row = _row(db, import_id)
    if row["status"] != "uploading":
        raise AnkiError("This upload is complete.", 409)
    if offset < 0 or offset > row["received"]:
        raise AnkiError(f"Send the file from byte {row['received']}.", 409)
    if len(data) > CHUNK_BYTES:
        raise AnkiError(f"Send the file in pieces of at most {CHUNK_BYTES // 1024**2} MB.", 413)
    if offset + len(data) > row["size"]:
        raise AnkiError("That is more than the file's size.", 413)
    path = _upload_path(import_id)
    with open(path, "r+b" if path.exists() else "wb") as f:
        f.truncate(offset)
        f.seek(offset)
        f.write(data)
    received = offset + len(data)
    _set(db, import_id, received=received)
    return received


def finish(db: DB, import_id: int) -> dict:
    """Read a complete upload: extract its collection and say what it holds (the summary). Blocking:
    run it in a thread. Raises AnkiError (and the upload is then an error, its files deleted)."""
    row = _row(db, import_id)
    if row["status"] != "uploading":
        raise AnkiError("This upload has been read already.", 409)
    if row["received"] != row["size"]:
        raise AnkiError(f"Only {row['received']} of {row['size']} bytes have arrived.", 409)
    try:
        fmt, entries = extract(_upload_path(import_id), row["filename"], _collection_path(import_id))
        _media_path(import_id).write_text(json.dumps(entries), encoding="utf-8")
        with Collection(_collection_path(import_id)) as col:
            summary = summarize(db, col, fmt, len(entries))
    except AnkiError as e:
        _remove_files(import_id)
        _set(db, import_id, status="error", error=str(e))
        raise
    except (OSError, sqlite3.DatabaseError, zstandard.ZstdError, ValueError, KeyError) as e:
        log.warning("Anki upload %s can't be read: %s", import_id, e)
        _remove_files(import_id)
        message = "This file can't be read as an Anki collection or package."
        _set(db, import_id, status="error", error=message)
        raise AnkiError(message) from e
    _set(db, import_id, status="ready", summary=json.dumps(summary, ensure_ascii=False), error="")
    return summary


def start(db: DB, import_id: int, decks, history: bool = True, fsrs: bool = False, parent: str = "") -> None:
    """Say what to bring over (Anki deck ids and the options) and mark it importing; the caller
    then starts the job. Raises AnkiError."""
    row = _row(db, import_id)
    if row["status"] not in ("ready", "error") or not _collection_path(import_id).is_file():
        raise AnkiError("This file is not ready to import; upload it again.", 409)
    summary = _json(row["summary"], {})
    valid = {d["id"] for d in summary.get("decks", [])}
    picked = [d for d in dict.fromkeys(int(x) for x in decks) if d in valid]
    if not picked:
        raise AnkiError("Pick at least one deck to bring over.")
    options = {"decks": picked, "history": bool(history), "fsrs": bool(fsrs), "parent": store.deck_name(parent)}
    _set(db, import_id, status="importing", options=json.dumps(options, ensure_ascii=False), report="{}", error="")


def _import(db: DB, import_id: int, ctx=None) -> Report:
    row = _row(db, import_id)
    options = _json(row["options"], {})
    summary = _json(row["summary"], {})
    entries = _json(_media_path(import_id).read_text(encoding="utf-8"), {}) if _media_path(import_id).is_file() else {}
    if not _collection_path(import_id).is_file():
        raise AnkiError("The uploaded file is gone; upload it again.")
    report = Report()
    if ctx:
        ctx.stage("bringing cards over from Anki")
    seen = [0]

    def progress(done: int, total: int) -> None:
        if ctx:
            if seen[0] == 0:
                ctx.stage("bringing cards over from Anki", total)
            ctx.tick(done - seen[0], f"{done} of {total} notes")
            seen[0] = done

    zip_path = _upload_path(import_id) if summary.get("format") != "collection" else None
    with Collection(_collection_path(import_id)) as col, Media(zip_path, entries, report) as media:
        migrate(db, col, media, options.get("decks", []), history=options.get("history", True), fsrs=options.get("fsrs", False), parent=options.get("parent", ""), report=report, progress=progress)
    if summary.get("format") == "collection" and report.missing_media_count:
        report.hints.append(NO_IMAGES)
    return report


async def run_job(db: DB, import_id: int, ctx=None) -> None:
    """The job (kind 'cards_import'): bring the chosen decks over in a thread, then keep the report
    and delete the files. Run again (after a restart), it adds only what is not here yet."""
    row = db.one("SELECT * FROM card_imports WHERE id = ?", [import_id])
    if row is None or row["status"] != "importing":
        return
    try:
        report = await asyncio.to_thread(_import, db, import_id, ctx)
    except AnkiError as e:
        _remove_files(import_id)
        _set(db, import_id, status="error", error=str(e))
        return
    except Exception as e:
        _set(db, import_id, status="error", error=f"The import stopped: {e}")
        raise
    _set(db, import_id, status="done", report=json.dumps(asdict(report), ensure_ascii=False), error="")
    _remove_files(import_id)


def view(db: DB, row) -> dict:
    """An import as the page shows it. An import whose job stopped (an error, or cancelled) shows
    as an error."""
    from ..jobs import job_view

    job = db.one("SELECT * FROM jobs WHERE id = ?", [row["job_id"]]) if row["job_id"] else None
    status, error = row["status"], row["error"]
    if status == "importing" and job is not None and job["status"] in ("error", "cancelled"):
        status = "error"
        error = "The import was stopped." if job["status"] == "cancelled" else "The import stopped: " + ((job["error"] or "").splitlines() or ["an error"])[0]
    return {
        "id": row["id"], "filename": row["filename"], "size": row["size"], "received": row["received"], "status": status,
        "summary": _json(row["summary"], {}) or None, "options": _json(row["options"], {}) or None, "report": _json(row["report"], {}) or None,
        "error": error or None, "job": job_view(db, job) if job is not None else None,
        "created_at": iso(row["created_at"]), "updated_at": iso(row["updated_at"]),
    }  # fmt: skip


def delete(db: DB, import_id: int) -> None:
    """Forget an upload (and delete its files); not while it is being imported."""
    row = _row(db, import_id)
    if row["status"] == "importing" and row["job_id"]:
        job = db.one("SELECT status FROM jobs WHERE id = ?", [row["job_id"]])
        if job is not None and job["status"] in ("queued", "running", "paused"):
            raise AnkiError("The import is still running.", 409)
    _remove_files(import_id)
    db.run("DELETE FROM card_imports WHERE id = ?", [import_id])
