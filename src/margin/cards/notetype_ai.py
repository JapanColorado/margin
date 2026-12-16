"""Note types with Claude: designing one, restyling one, and moving cards into one.

- Design (`design`): from the learner's words, Claude writes a note type: fields, card templates
  and a style sheet (`DESIGN_SCHEMA`). Given `current` (the note type as the editor holds it,
  unsaved changes included), it is a restyle: Claude changes what the request asks and says, for
  each field and template, which of `current`'s it was (`from_name`, `from_index`), so saving it
  over the note type keeps notes' text and cards' history; a reference to nothing in `current` is
  dropped (`_draft`). Up to SAMPLES notes (the note type's own, or the groups of the cards it is
  being designed for) go in the prompt so the layout fits what the fields will hold. The reply is
  checked with notetypes.clean and `check_design` (templates name only its fields and hold no
  script or style element); one that fails is asked for once more with the reason appended,
  then refused (DesignError). Nothing is saved: the page shows the draft.
- Fill (`fill`): for up to FILL_BATCH card groups, Claude splits each one's text among the note
  type's fields, all in one request. Claude moves card text, never writes it (docs/overview.md,
  section 6), and the code holds it to that: `added_words` compares the words of the proposal's
  plain text with the card's own (Unicode NFKC, case folded, punctuation and markup ignored, a
  formula's letters, digits and commands counted as words), and `added_links` its images and link
  targets. A proposal with a word, image or link the card did not have, one that makes no card
  (every front blank), or none at all is refused for that card: `fields` None and a short
  `problem`. A group already of the note type, or an image-label card (its masks would be lost),
  is reported without asking Claude. Converting (api/note_types.py, store.move_to_note_type)
  takes the learner's reviewed fields and does no word check.

Both go through llm.py under the `maker` role (the one that writes cards for Make a deck and
Improve with Claude). Calls are cached by their full input like every other, so the same request
gives the same reply; the second attempt after a design that could not be used is sent uncached,
so asking again after a failure gets a fresh try.
"""

from __future__ import annotations

import json
import re
import unicodedata

from ..db import DB
from ..llm import LLM
from ..pipeline.prompts import NSTR, STR, _arr, _obj
from . import model, notetypes, store
from .notetypes import NoteType, NoteTypeError

ROLE = "maker"
SAMPLES = 3  # notes shown to Claude when designing
SAMPLE_CHARS = 600  # of each field value shown
FILL_BATCH = 20  # card groups per fill request (NOTE_FILL_BATCH in web/src/api/types.ts)
SHOWN_ADDED = 5  # added words a refusal lists
# HTML the page keeps in a template (web/src/components/Markdown.tsx, RICH_TAGS and RICH_ATTRS).
RICH_TAGS = (
    "a b i u s em strong small big mark sub sup code kbd samp var pre span div p br hr wbr ul ol li dl dt dd blockquote "
    "h1 h2 h3 h4 h5 h6 img table thead tbody tfoot tr td th caption colgroup col font center ruby rt rp details summary "
    "figure figcaption abbr cite q del ins"
)
RICH_ATTRS = "class, style, title, align, valign, colspan, rowspan, width, height, color, size, face, start, type, alt, open, dir, lang"
FORBIDDEN = re.compile(r"<\s*(script|style|link|iframe|object|embed|form|input|button|textarea|select|svg|math)\b|<[^>]*\son[a-z]+\s*=", re.I)


class DesignError(ValueError):
    """Claude's design could not be used, even after being asked again; the message is shown."""


# ---------------------------------------------------------------- what Claude is told

SYSTEM = """\
You help the learner with note types in Margin, a flashcard app in the style of Anki. A note type \
is a kind of card: named fields that hold each note's text, card templates that place the fields \
on the cards' fronts and backs, and a style sheet. Each message says what to do.
"""

NOTE_TYPE_FORMAT = f"""How a note type works:
- "fields": the parts each note holds, in order; the first is what the card list sorts by. Names
  are short and plain ("Front", "Event", "Date"), at most 30 fields, none named FrontSide, Tags,
  Deck, Subdeck, Type, Card, CardFlag or CardId, and none holding {{ }} : # ^ / or quotes.
- "templates": one per card each note makes (at most 10; most note types need one or two). Each
  has a "name" ("Recognition", "Recall"), a "front" and a "back": HTML with Anki's placeholders:
    {{{{Field}}}}                 the field's value
    {{{{#Field}}}}...{{{{/Field}}}}   shown only when the field is filled
    {{{{^Field}}}}...{{{{/Field}}}}   shown only when the field is empty
    {{{{text:Field}}}}            the value without its formatting
    {{{{FrontSide}}}}             (on a back) the front as shown
  Every placeholder names one of the fields. A template whose front shows nothing for a note makes
  no card for that note, so a front made only of optional fields inside {{{{#...}}}} makes a card
  only for the notes that fill them. {{{{type:...}}}}, {{{{tts:...}}}}, {{{{Tags}}}} and {{{{Deck}}}} show nothing
  here: don't use them. Comments (<!-- -->) are dropped.
- The learner sees the front, then the back in its place. The back usually starts with
  {{{{FrontSide}}}}<hr id=answer> followed by what the answer adds.
- A field's value is card text: Markdown with $LaTeX$ math and inline HTML, laid out as blocks.
  Give each placeholder a block element of its own, e.g. <div class="date">{{{{Date}}}}</div>, never
  in the middle of a sentence or inside an attribute.
- HTML the app keeps: {RICH_TAGS}; attributes {RICH_ATTRS} (href on a, src on img). Anything else
  is removed (its text kept). No <script>, <style>, <link>, event handlers, forms or iframes: all
  styling goes in "css".
- "css": a style sheet that applies only inside the card's face. `.card` is the face itself: set
  its font, size and alignment there. The face also has the class `.night_mode` in the dark
  scheme. The app shows the face on a light background (#fffdf9, dark text) and on a dark one
  (#2b2520, light text), so the style must read well on both: let text inherit its colour (or use
  currentColor), tint fills and borders with transparency (rgba(), color-mix() with currentColor),
  and give `.night_mode` its own colours wherever you set a fixed one; never set a fixed background
  on `.card` without a `.night_mode` override. No @import, @font-face or url() to other sites
  (they are removed); use fonts every device has (system-ui, sans-serif, serif, Georgia,
  monospace). Keep it short: a few dozen rules at most.
- You write the layout and the style, never card content: no example facts, names, dates or
  numbers in templates or style. Short labels a layout needs ("Date", "Example", "→") are fine."""

NEW_TASK = """Design a note type for what the learner asks in <request>. "from_name" and "from_index" are null
throughout."""

RESTYLE_TASK = """<current> is the learner's note type as it stands. Change it as the learner asks in <request>
and leave the rest as it is: keep its fields, templates and style except where the request is about
them. Its notes keep their text, and its cards their history, only through "from_name" and
"from_index": for each field you give, "from_name" is the name in <current> of the field it is
(renamed or not), or null for a new field; for each template, "from_index" is the "index" in
<current> of the template it is, or null for a new one. A field or template of <current> you leave
out is deleted with its text or its cards, so leave one out only when the learner asks for that."""

SAMPLES_NOTE = """<sample_notes> holds a few of the notes it is for, to show what the fields will hold. Fit the
layout to them, but put none of their content into the templates or the style."""

DESIGN_REPLY = """Reply with "name" (a short name for the note type), "fields", "templates", "css" and
"summary": one plain sentence to the learner on what you made or changed."""

FILL_TASK = """Move each card in <cards> into the note type in <note_type>: split the card's text among the note
type's fields. You only move text: every word in a field must be one of that card's own words.
Formatting may change (Markdown, HTML, math delimiters, line breaks, capitals, punctuation, the
order of parts), but never add, translate, explain, complete or correct anything, and put in no
label or heading the card does not have: the templates hold those. A field the card has nothing
for stays "". Keep all of the card's text: what fits no field goes into the field closest to it.
A fill-in card's blanks are written {{c1::hidden text}} or {{c1::hidden text::hint}}: give the
hidden text without the braces. A card that can't be split this way (it doesn't fit the note type)
gets "fields": [] and "problem": a few words why; otherwise "problem" is null.

Reply with "notes": one per card, each {"id": <the card's id>, "fields": [{"name": <field>, "value": <text>}, ...], "problem": ...}."""

FIELD_SCHEMA = _obj({"name": STR, "from_name": NSTR})
TEMPLATE_SCHEMA = _obj({"name": STR, "front": STR, "back": STR, "from_index": {"type": ["integer", "null"]}})
DESIGN_SCHEMA = _obj({"name": STR, "fields": _arr(FIELD_SCHEMA), "templates": _arr(TEMPLATE_SCHEMA), "css": STR, "summary": STR})
FILL_SCHEMA = _obj({"notes": _arr(_obj({"id": {"type": "integer"}, "fields": _arr(_obj({"name": STR, "value": STR})), "problem": NSTR}))})


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, indent=1)


def _short(text: str) -> str:
    text = str(text or "")
    return text if len(text) <= SAMPLE_CHARS else text[:SAMPLE_CHARS] + " …"


# ---------------------------------------------------------------- a card's text, as Claude sees it


def note_text(db: DB, g) -> dict:
    """A card group's text, part by part (name -> value, the empty ones left out): a note type's
    fields, or the parts of a built-in type (a choice card's choices as a list, its answer as the
    right choice's text)."""
    kind, fields = g["kind"], json.loads(g["fields"])
    if kind == "custom":
        out = {k: str(v) for k, v in fields.items()}
    elif kind in model.QUESTION_TYPES:
        out = {"question": fields.get("question", ""), "choices": [str(c) for c in fields.get("choices") or []]}
        answer = fields.get("answer")
        if kind == "choice":
            try:
                out["answer"] = str(fields["choices"][answer])
            except (IndexError, KeyError, TypeError):
                pass
        elif kind == "truefalse":
            out["answer"] = "True" if answer else "False"
        elif answer is not None:
            out["answer"] = str(answer)
        out.update({k: str(fields.get(k) or "") for k in ("unit", "explanation", "rubric")})
    else:
        out = {k: str(fields.get(k) or "") for k in model.TEXT_FIELDS.get(kind, ())}
    return {k: v for k, v in out.items() if v not in ("", [], None)}


def _values(text: dict) -> list[str]:
    return [x for v in text.values() for x in (v if isinstance(v, list) else [v])]


def before(text: dict) -> str:
    """A card's text as one line, its parts joined by " · " (a choice card's choices by " / ")."""
    parts = [" / ".join(model.plain(c, math=True) for c in v) if isinstance(v, list) else model.plain(v, math=True) for v in text.values()]
    return " · ".join(p for p in parts if p)


# ---------------------------------------------------------------- moving words, never writing them

_WORD = re.compile(r"\\[a-z]+|[^\W_]+(?:'[^\W_]+)*")  # Coulomb's is one word
_LINK = re.compile(r"""\b(?:src|href)\s*=\s*["']?([^"'\s>]+)|\]\(\s*<?([^)>\s]+)""", re.I)


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold().replace("\u2019", "'")


def words(text: str) -> list[str]:
    """The words of a field's plain text, normalised: NFKC, case folded, Markdown, HTML and
    punctuation gone; a formula counts by its letters, digits and commands (\\frac)."""
    return _WORD.findall(_norm(model.plain(text or "", math=True)))


def _source_words(texts: list[str]) -> set[str]:
    """The card's words, and the parts of each with an apostrophe (Coulomb's gives coulomb too)."""
    out: set[str] = set()
    for t in texts:
        out.update(words(t))
        # The raw text too, so a fill-in's hint or a word inside a tag still counts as the card's.
        out.update(_WORD.findall(_norm(t)))
    return out | {p for w in out if "'" in w for p in w.split("'")}


def added_words(source: list[str], proposal: list[str]) -> list[str]:
    """The proposal's words the source does not have, in order, each once."""
    have = _source_words(source)
    return list(dict.fromkeys(w for t in proposal for w in words(t) if w not in have))


def added_links(source: list[str], proposal: list[str]) -> list[str]:
    """Images and link targets in the proposal that the source does not have."""
    raw = "\n".join(source)
    found = [a or b for t in proposal for a, b in _LINK.findall(t)]
    return list(dict.fromkeys(ref for ref in found if ref not in raw and (model.media_name(ref) or "\0") not in raw))


def check_fill(nt: NoteType, source: list[str], proposal: dict) -> tuple[dict | None, str | None]:
    """(fields, None) for a proposal that only moves the card's text and makes a card, else (None,
    the problem)."""
    fields = notetypes.clean_fields(nt, {k: str(v).strip() for k, v in proposal.items()})
    values = list(fields.values())
    added = added_words(source, values)
    if added:
        more = f" and {len(added) - SHOWN_ADDED} more" if len(added) > SHOWN_ADDED else ""
        return None, f"Claude added words the card did not have: {', '.join(added[:SHOWN_ADDED])}{more}."
    if added_links(source, values):
        return None, "Claude added an image or link the card did not have."
    if not notetypes.card_ords(nt, fields):
        return None, "These fields make no card: every card's front is empty."
    return fields, None


# ---------------------------------------------------------------- design


def _current_view(current: dict) -> dict:
    """The editor's note type as Claude sees it: field names, templates with their index, style."""
    return {
        "name": current.get("name", ""),
        "fields": [str(f.get("name", "")) for f in current.get("fields") or []],
        "templates": [{"index": i, "name": t.get("name", ""), "front": t.get("front", ""), "back": t.get("back", "")} for i, t in enumerate(current.get("templates") or [])],
        "css": current.get("css", ""),
    }  # fmt: skip


def samples(db: DB, note_type_id: int | None = None, card_ids: list[int] | None = None, current: dict | None = None) -> list[dict]:
    """Up to SAMPLES notes for the design prompt: the note type's own (their field names as in
    `current` when it renames them), else the groups of the cards given."""
    out = []
    if note_type_id is not None:
        renamed = {f.get("from_name"): f.get("name") for f in (current or {}).get("fields") or [] if f.get("from_name")}
        for g in db.all("SELECT * FROM card_groups WHERE note_type_id = ? ORDER BY id LIMIT ?", [note_type_id, SAMPLES]):
            out.append({"fields": {renamed.get(k, k): _short(v) for k, v in note_text(db, g).items()}})
    for card_id in card_ids or []:
        if len(out) >= SAMPLES:
            break
        row = store.card(db, card_id)
        g = store.group(db, row["group_id"]) if row is not None else None
        if g is None or any(s.get("group_id") == g["id"] for s in out):
            continue
        text = {k: [_short(c) for c in v] if isinstance(v, list) else _short(v) for k, v in note_text(db, g).items()}
        out.append({"group_id": g["id"], "type": model.TYPE_LABELS.get(g["kind"], g["kind"]), "fields": text})
    return [{k: v for k, v in s.items() if k != "group_id"} for s in out]


def design_prompt(request: str, current: dict | None, sample_notes: list[dict]) -> str:
    parts = [NOTE_TYPE_FORMAT, RESTYLE_TASK if current is not None else NEW_TASK]
    if current is not None:
        parts.append(f"<current>\n{_dumps(_current_view(current))}\n</current>")
    if sample_notes:
        parts += [SAMPLES_NOTE, f"<sample_notes>\n{_dumps(sample_notes)}\n</sample_notes>"]
    parts += [DESIGN_REPLY, f"<request>\n{request.strip()}\n</request>"]
    return "\n\n".join(parts)


def check_design(nt: NoteType) -> None:
    """What notetypes.clean leaves to the page but a design must get right. Raises NoteTypeError."""
    names = {f.lower() for f in nt.fields}
    for i, t in enumerate(nt.templates):
        for side in ("front", "back"):
            if FORBIDDEN.search(t[side]):
                raise NoteTypeError(f"Card {i + 1}'s {side} holds a script, style or form element, or an event handler: put all styling in css.")
            unknown = sorted(f for f in notetypes.fields_used(t[side]) if f not in names and f not in notetypes.RESERVED)
            if unknown:
                raise NoteTypeError(f"Card {i + 1}'s {side} names {', '.join(unknown)}, which is not one of the fields.")


def _draft(reply: dict, current: dict | None) -> dict:
    """A reply checked and tidied into a NoteTypeDraft. Raises NoteTypeError (or KeyError,
    TypeError, ValueError for a reply not in shape)."""
    fields, templates = list(reply["fields"]), list(reply["templates"])
    nt = notetypes.clean(reply["name"], [f["name"] for f in fields], [dict(t) for t in templates], reply.get("css", ""))
    check_design(nt)
    old_fields = {str(f.get("name", "")) for f in (current or {}).get("fields") or []}
    n_templates = len((current or {}).get("templates") or [])
    used_fields: set[str] = set()
    used_templates: set[int] = set()
    out_fields, out_templates = [], []
    for name, f in zip(nt.fields, fields):
        src = f.get("from_name")
        src = src if isinstance(src, str) and src in old_fields and src not in used_fields else None
        if src is not None:
            used_fields.add(src)
        out_fields.append({"name": name, "from_name": src})
    for t, raw in zip(nt.templates, templates):
        src = raw.get("from_index")
        src = src if isinstance(src, int) and not isinstance(src, bool) and 0 <= src < n_templates and src not in used_templates else None
        if src is not None:
            used_templates.add(src)
        out_templates.append({**t, "from_index": src})
    return {"name": nt.name, "fields": out_fields, "templates": out_templates, "css": nt.css}


async def design(llm: LLM, db: DB, request: str, current: dict | None = None, note_type_id: int | None = None, card_ids: list[int] | None = None) -> dict:
    """{"note_type": a NoteTypeDraft, "summary"}: Claude's design for the request (a restyle of
    `current` when given). Raises DesignError when the reply can't be used twice running."""
    prompt = design_prompt(request, current, samples(db, note_type_id, card_ids, current))
    reply = await llm.structured(ROLE, SYSTEM, prompt, DESIGN_SCHEMA)
    for attempt in range(2):
        try:
            return {"note_type": _draft(reply, current), "summary": " ".join(str(reply.get("summary") or "").split())}
        except (NoteTypeError, KeyError, TypeError, ValueError, AttributeError) as e:
            problem = str(e) if isinstance(e, NoteTypeError) else "the reply was not in the form asked for"
            if attempt:
                raise DesignError(f"Claude's note type could not be used ({problem}). Try again, or put it another way.") from None
            again = f"{prompt}\n\nYour last reply could not be used: {problem} Reply again, with that fixed."
            reply = await llm.structured(ROLE, SYSTEM, again, DESIGN_SCHEMA, use_cache=False)
    raise AssertionError("unreachable")


# ---------------------------------------------------------------- fill


def fill_prompt(nt: NoteType, cards: list[dict]) -> str:
    target = {"name": nt.name, "fields": nt.fields, "templates": [{"name": t["name"], "front": t["front"], "back": t["back"]} for t in nt.templates]}
    return "\n\n".join([FILL_TASK, f"<note_type>\n{_dumps(target)}\n</note_type>", f"<cards>\n{_dumps(cards)}\n</cards>"])


def fill_groups(db: DB, card_ids: list[int]) -> list[tuple]:
    """The groups of these cards in the order first named, each (group row, its card ids);
    unknown ids are left out."""
    seen: dict[int, tuple] = {}
    for card_id in card_ids:
        row = store.card(db, card_id)
        if row is None or row["group_id"] in seen:
            continue
        seen[row["group_id"]] = (store.group(db, row["group_id"]), [c["id"] for c in store.group_cards(db, row["group_id"])])
    return list(seen.values())


async def fill(llm: LLM, db: DB, nt: NoteType, groups: list[tuple]) -> list[dict]:
    """A NoteFill for each (group, card ids): Claude's split of its text into nt's fields, refused
    for a group whose proposal adds words or makes no card. One request for all of them."""
    out, ask = [], []
    for g, ids in groups:
        text = note_text(db, g)
        entry = {"group_id": g["id"], "card_ids": ids, "type": g["kind"], "before": before(text), "fields": None, "problem": None}
        if g["kind"] == "custom" and g["note_type_id"] == nt.id:
            entry["problem"] = "Already of this note type."
        elif g["kind"] == "image_labels":
            entry["problem"] = "Image-label cards can't be moved into a note type: their masks would be lost."
        elif not text:
            entry["problem"] = "This card has no text to move."
        else:
            ask.append((len(ask) + 1, entry, text))
        out.append(entry)
    if not ask:
        return out
    cards = [{"id": n, "type": model.TYPE_LABELS.get(e["type"], e["type"]), **text} for n, e, text in ask]
    reply = await llm.structured(ROLE, SYSTEM, fill_prompt(nt, cards), FILL_SCHEMA)
    proposals = {}
    for p in (reply.get("notes") if isinstance(reply, dict) else None) or []:
        if isinstance(p, dict) and isinstance(p.get("id"), int) and p["id"] not in proposals:
            proposals[p["id"]] = p
    for n, entry, text in ask:
        p = proposals.get(n)
        values = {}
        for f in (p or {}).get("fields") or []:
            if isinstance(f, dict) and isinstance(f.get("name"), str):
                values.setdefault(f["name"], str(f.get("value") or ""))
        if p is None:
            entry["problem"] = "Claude gave nothing for this card."
        elif not values and p.get("problem"):
            entry["problem"] = " ".join(str(p["problem"]).split())[:200]
        else:
            entry["fields"], entry["problem"] = check_fill(nt, _values(text), values)
    return out
