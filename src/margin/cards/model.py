"""What cards are made of: each card has a type, and its fields (stored together as a card_groups
row, which a few types share among several cards) give what it shows in practice (`card_data`).
Ported from Study Reader's question_model.py, with the question checks of its quiz.py; nothing
here touches the database.

Types and their fields (text fields are Markdown that may hold inline HTML, with $math$ or
\\(math\\)):
- self_check: front, back, extra (shown under the answer)
- both_ways: like self_check, plus a second card asking the back for the front
- fill_in: text with {{c1::answer}} or {{c1::answer::hint}} blanks (Anki's cloze syntax), one
  card per number; extra
- image_labels: an image with shapes masked over it, one card per shape number; header (shown
  above it), extra
- choice, truefalse, calculation, short_answer: a question the learner answers (question,
  answer, explanation, ...; `validate_question`), with its "type" the card's type
- custom: a note type of the learner's own (notetypes.py): one value per field of the note type
  (`card_groups.note_type_id`), one card per template whose front is not empty. The functions
  that need its templates take it as `nt`.
The cards of one group share their fields and tags: editing a fill-in-the-blank changes its other
blanks' cards, and a both-ways self-check's two sides change together.

Images are files in $MARGIN_HOME/media, referred to in fields by the URL that serves them,
`/api/media/<name>` (MEDIA_URL); a bare file name (as Study Reader and Anki store them) means the
same file.
"""

from __future__ import annotations

import html
import json
import re

from ..util import NumberParseError, parse_number
from . import notetypes
from .notetypes import NoteType

# Every card type, in the order they are listed.
TYPES = ("self_check", "both_ways", "fill_in", "image_labels", "choice", "truefalse", "calculation", "short_answer", "custom")
TYPE_LABELS = {
    "self_check": "Self-check", "both_ways": "Self-check (both ways)", "fill_in": "Fill-in-the-blank",
    "image_labels": "Image labels", "choice": "Multiple choice", "truefalse": "True/false",
    "calculation": "Calculation", "short_answer": "Short answer", "custom": "Note type",
}
# The names types had before (Study Reader's older versions, Anki-style kinds before that, and
# "free" for short answers): old name -> type.
KIND_ALIASES = {
    "flashcard": "self_check", "reversed": "both_ways", "cloze": "fill_in", "occlusion": "image_labels",
    "numeric": "calculation", "written": "short_answer", "free": "short_answer",
    "basic": "self_check", "reverse": "both_ways",
}
# Types whose fields are a question the learner answers (validate_question).
QUESTION_TYPES = ("choice", "truefalse", "calculation", "short_answer")
# Types graded without a model: on the spot, by code.
AUTO_GRADED = ("choice", "truefalse", "calculation")
TEXT_FIELDS = {
    "self_check": ("front", "back", "extra"),
    "both_ways": ("front", "back", "extra"),
    "fill_in": ("text", "extra"),
    "image_labels": ("header", "extra"),
}
# Card data types the learner rates on their own after revealing the answer (nothing is graded).
SELF_RATED = ("self_check", "fill_in", "image_labels", "custom")
# Ratings 1-4: FSRS's Again / Hard / Good / Easy.
RATINGS = {1: "Missed", 2: "Shaky", 3: "Got it", 4: "Easy"}
VERDICTS = ("correct", "partial", "incorrect")
# Calculation answers within this fraction of the expected value count, unless the card gives a tolerance.
RELATIVE_TOLERANCE = 0.01

MEDIA_URL = "/api/media/"


def kind_name(name: str) -> str:
    """A type as stored now, for a name it may have had before (KIND_ALIASES)."""
    return KIND_ALIASES.get(name, name)


# {{c1::answer}} or {{c1::answer::hint}}; like Anki, the blank ends at the first }} that isn't
# inside math the answer holds ({{c1::\(\sqrt{LC}}\)}}). Each math span is taken whole or not at
# all (an atomic group): letting the regex also try it a character at a time made an unclosed
# blank before many math spans backtrack exponentially. Find blanks with fill_ins(), which
# searches no further than the last }}, so math that doesn't close before it is read a
# character at a time.
FILL_IN = re.compile(r"\{\{c(\d+)::((?:(?>\\\(.*?\\\)|\\\[.*?\\\]|\$\$.*?\$\$|.))*?)(?:::((?:(?!\}\}).)*?))?\}\}", re.DOTALL)
# Math as the page finds it: $$..$$, \[..\], \(..\), $..$ (not \$, which may sit inside: $p = \$1$).
MATH = re.compile(r"\$\$(.+?)\$\$|\\\[(.+?)\\\]|\\\((.+?)\\\)|(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<![\s\\])\$(?!\d)", re.DOTALL)
TAG = re.compile(r"<[^>]*>")


class CardError(ValueError):
    """Fields that can't make any card (e.g. a fill-in-the-blank without blanks); the message is shown."""


# -- the cards fields make ----------------------------------------------------------------
def _need(nt: NoteType | None) -> NoteType:
    if nt is None:
        raise CardError("This card's note type is missing.")
    return nt


def card_ords(kind: str, fields: dict, nt: NoteType | None = None) -> list[int]:
    """Which cards the fields make: 0 for the first, 1 for a both-ways self-check's reverse side,
    n-1 for blank (or shape) n, a note type's template index."""
    if kind == "custom":
        return notetypes.card_ords(_need(nt), fields)
    if kind == "both_ways":
        return [0, 1] if _filled(fields.get("back")) else [0]
    if kind == "fill_in":
        return sorted({int(m.group(1)) - 1 for m in fill_ins(fields.get("text", "")) if int(m.group(1)) > 0})
    if kind == "image_labels":
        return sorted({int(s["ord"]) - 1 for s in fields.get("shapes", []) if int(s.get("ord", 0)) > 0})
    return [0]


def check(kind: str, fields: dict, nt: NoteType | None = None) -> None:
    """Raise CardError if the card can't be saved as it is."""
    if kind not in TYPES:
        raise CardError(f"There is no card type {kind!r}.")
    if kind == "custom" and not card_ords(kind, fields, nt):
        raise CardError("These fields make no card: every card's front is empty.")
    if kind in ("self_check", "both_ways") and not _filled(fields.get("front")):
        raise CardError("The front is empty.")
    if kind == "fill_in" and not card_ords(kind, fields):
        raise CardError("A fill-in-the-blank needs a blank: {{c1::text}}.")
    if kind == "image_labels" and (not fields.get("image") or not card_ords(kind, fields)):
        raise CardError("Image labels need an image and at least one shape.")
    if kind in QUESTION_TYPES:
        if fields.get("type") != kind:
            raise CardError(f"A {TYPE_LABELS[kind].lower()} card can't hold a {fields.get('type')!r} question.")
        validate_question(fields)


def clean_fields(kind: str, fields: dict, nt: NoteType | None = None) -> dict:
    """The fields as they are stored: a question's checked and tidied (validate_question), the
    others' text fields as strings. Raises CardError."""
    if kind not in TYPES:
        raise CardError(f"There is no card type {kind!r}.")
    if kind == "custom":
        out = notetypes.clean_fields(_need(nt), fields)
    elif kind in QUESTION_TYPES:
        out = validate_question({**fields, "type": kind})
    else:
        out = dict(fields)
        for k in TEXT_FIELDS.get(kind, ()):
            out[k] = str(out.get(k) or "")
        if kind == "image_labels":
            out["image"] = str(out.get("image") or "")
            out["shapes"] = list(out.get("shapes") or [])
    check(kind, out, nt)
    return out


def card_data(kind: str, fields: dict, ord: int, nt: NoteType | None = None) -> dict:
    """What a card shows in practice. html: its text may hold HTML."""
    if kind == "custom":
        return notetypes.card_data(_need(nt), fields, ord)
    if kind in QUESTION_TYPES:
        return {**fields, "type": kind}
    if kind in ("self_check", "both_ways"):
        front, back = fields.get("front", ""), fields.get("back", "")
        if ord == 1:
            front, back = back, front
        return {"type": "self_check", "question": front, "answer": back, "explanation": fields.get("extra", ""), "html": True}
    if kind == "fill_in":
        text = fields.get("text", "")
        return {"type": "fill_in", "question": fill_in_side(text, ord + 1, False), "answer": fill_in_side(text, ord + 1, True),
                "explanation": fields.get("extra", ""), "html": True}
    if kind == "image_labels":
        return {"type": "image_labels", "question": fields.get("header", ""), "image": fields.get("image", ""),
                "shapes": fields.get("shapes", []), "active": ord + 1, "explanation": fields.get("extra", ""), "html": True}
    raise CardError(f"There is no card type {kind!r}.")


def fill_in_side(text: str, number: int, revealed: bool) -> str:
    """The text of blank `number`'s card: its blanks hidden ([...] or [hint]) or revealed, and
    marked; the other blanks just show their text. Inside math they are marked with
    \\htmlClass{cloze}{...} (the class pages style blanks with)."""
    spans = math_spans(text)

    def replace(m: re.Match) -> str:
        content, hint = m.group(2), m.group(3)
        if int(m.group(1)) != number:
            return content
        in_math = any(a < m.start() < b for a, b in spans)
        if in_math:
            shown = content if revealed else r"\text{[%s]}" % (_tex_text(hint) if hint else r"\dots")
            return r"\htmlClass{cloze}{%s}" % shown
        shown = content if revealed else f"[{hint or '…'}]"
        return f'<span class="cloze">{shown}</span>'

    return _sub_fill_ins(text, replace)


def math_spans(text: str) -> list[tuple[int, int]]:
    return [m.span() for m in MATH.finditer(text)]


def fill_ins(text: str):
    """The blanks in text, in order, as FILL_IN matches: group 1 the number, 2 the answer, 3 the
    hint or None."""
    # Every blank ends at a }}. Stopping at the last one also keeps a hint that can't close
    # from scanning on to the end at every :: after it.
    return FILL_IN.finditer(text, 0, text.rfind("}}") + 2)


def _sub_fill_ins(text: str, replace) -> str:
    out, pos = [], 0
    for m in fill_ins(text):
        out += [text[pos : m.start()], replace(m)]
        pos = m.end()
    return "".join(out) + text[pos:]


def _tex_text(s: str) -> str:
    return re.sub(r"([#$%&_{}\\])", r"\\\1", s)


def renumber_next(text: str) -> int:
    """The number a new blank would get (one past the highest)."""
    return max((int(m.group(1)) for m in fill_ins(text)), default=0) + 1


# -- image labels -------------------------------------------------------------------------
IMAGE_LABELS = re.compile(r"\{\{c(\d+)::image-occlusion:(\w+):(.*?)\}\}", re.DOTALL)


def parse_image_labels(text: str) -> list[dict]:
    """Shapes from Anki's image occlusion field: {ord, shape, left, top, width, height, points, oi}.
    Positions are fractions of the image size."""
    shapes = []
    for m in IMAGE_LABELS.finditer(html.unescape(text)):
        shape: dict = {"ord": int(m.group(1)), "shape": m.group(2)}
        for prop in m.group(3).split(":"):
            key, _, value = prop.partition("=")
            if key in ("left", "top", "width", "height", "rx", "ry", "angle"):
                try:
                    shape[key] = float(value)
                except ValueError:
                    pass
            elif key == "points":
                pts = []
                for pair in value.split():
                    x, _, y = pair.partition(",")
                    try:
                        pts.append([float(x), float(y)])
                    except ValueError:
                        pass
                shape["points"] = pts
            elif key == "oi":
                shape["oi"] = value == "1"
            elif key == "text":
                shape["text"] = value
        shapes.append(shape)
    return shapes


# -- questions (the answered types) -----------------------------------------------------------
# A question's "type" as it may be written -> its type. Study Reader's quizzes used these names.
QUESTION_NAMES = {
    "choice": "choice", "multiple_choice": "choice", "mc": "choice",
    "truefalse": "truefalse", "true_false": "truefalse", "tf": "truefalse", "boolean": "truefalse",
    "calculation": "calculation", "calc": "calculation", "numeric": "calculation", "number": "calculation", "math": "calculation",
    "short_answer": "short_answer", "written": "short_answer", "free": "short_answer", "free_response": "short_answer", "open": "short_answer",
}


def expected_value(answer) -> float:
    """A calculation's answer as a number: a number, or an expression util.parse_number reads
    ("3/8", "sqrt(2)/2"). ValueError if it can't be read."""
    if isinstance(answer, bool):
        raise ValueError("a calculation's answer must be a number")
    if isinstance(answer, (int, float)):
        return float(answer)
    text = str(answer if answer is not None else "").strip()
    try:
        return parse_number(text)
    except NumberParseError:
        raise ValueError(f"can't read the calculation's answer {text!r}") from None


def _text(value) -> str:
    """A string field that may come as a list of points."""
    if isinstance(value, list):
        return "\n".join(f"- {v}" for v in value)
    return str(value or "")


def validate_question(raw: dict) -> dict:
    """One answered question as a card holds it, checked and tidied. Raises CardError."""
    try:
        return _validate_question(raw)
    except CardError:
        raise
    except (ValueError, TypeError, KeyError, AttributeError, ArithmeticError) as e:
        raise CardError(str(e) or type(e).__name__) from None


def _validate_question(q: dict) -> dict:
    if not isinstance(q, dict):
        raise CardError("a question isn't an object")
    kind = QUESTION_NAMES.get(str(q.get("type", "")).lower().replace("-", "_").replace(" ", "_"))
    if kind is None:
        raise CardError(f"unknown question type {q.get('type')!r}")
    if not str(q.get("question", "")).strip():
        raise CardError("The question is empty.")
    out: dict = {"type": kind, "question": str(q["question"]), "explanation": str(q.get("explanation") or "")}
    answer = q.get("answer")
    if kind == "choice":
        choices = [str(c) for c in q.get("choices") or []]
        if len(choices) < 2 or isinstance(answer, bool) or not isinstance(answer, int) or not 0 <= answer < len(choices):
            raise CardError("A multiple-choice question needs choices and the index of the right one.")
        out.update(choices=choices, answer=answer)
    elif kind == "truefalse":
        if isinstance(answer, str) and answer.lower() in ("true", "false"):
            answer = answer.lower() == "true"
        if not isinstance(answer, bool):
            raise CardError("A true/false question needs a true or false answer.")
        out["answer"] = answer
    elif kind == "calculation":
        expected_value(answer)  # raises if unreadable
        out.update(answer=answer if isinstance(answer, (int, float)) else str(answer).strip(), unit=str(q.get("unit") or ""))
        tol = q.get("tolerance")
        if isinstance(tol, (int, float)) and not isinstance(tol, bool) and tol >= 0:
            out["tolerance"] = float(tol)
    else:
        out.update(answer=_text(answer), rubric=_text(q.get("rubric")))
    if kind in ("calculation", "short_answer", "choice") and isinstance(q.get("varies"), bool):
        out["varies"] = q["varies"]  # whether practice may pose it anew: new numbers or choices (variants.py)
    if isinstance(q.get("html"), bool) and q["html"]:
        out["html"] = True
    return out


# -- text ----------------------------------------------------------------------------------
def plain(text: str, *, math: bool = False) -> str:
    """Readable plain text of a field: blanks filled in, tags, entities and Markdown marks gone
    (math stays as written), one line. With math (the browser's rows, which draw formulas), each
    formula is set aside first, so nothing in it is taken for a tag, an escape or a Markdown mark,
    and comes back as \\(…\\) on one line whatever its delimiters were."""
    text = _sub_fill_ins(notetypes.strip_marks(text or ""), lambda m: m.group(2))
    kept: list[str] = []
    if math:

        def keep(m: re.Match) -> str:
            body = " ".join(html.unescape(next(g for g in m.groups() if g is not None)).split())
            if not body:
                return " "
            kept.append(body)
            return f"\ue000{len(kept) - 1}\ue001"

        text = MATH.sub(keep, text)
    text = re.sub(r"<br\s*/?>|</(div|p|li|tr|h\d)>", " ", text, flags=re.I)
    text = html.unescape(TAG.sub("", text))
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)  # images
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)  # links: their text
    text = re.sub(r"(?<![\\\w])(\*\*|__|\*|~~)(?=\S)(.+?)(?<=\S)\1(?!\w)", r"\2", text)  # emphasis
    text = re.sub(r"(?<!\\)`([^`]*)`", r"\1", text)
    text = re.sub(r"^\s{0,3}(#{1,6}\s+|>\s?|[-+*]\s+(?=\S))", "", text, flags=re.M)
    text = re.sub(r"\\([*_`$#\\~\[\]-])", r"\1", text)
    text = " ".join(text.split())
    return re.sub("\ue000(\\d+)\ue001", lambda m: "\\(" + kept[int(m.group(1))] + "\\)", text) if kept else text


def text_fields(kind: str, fields: dict) -> list[str]:
    """The card's text, field by field, most important first."""
    if kind in QUESTION_TYPES:
        out = [str(fields.get("question", ""))]
        out += [str(c) for c in fields.get("choices", [])]
        answer = fields.get("answer")
        if isinstance(answer, str) or (isinstance(answer, (int, float)) and not isinstance(answer, bool) and fields.get("type") == "calculation"):
            out.append(str(answer))
        elif isinstance(answer, bool):
            out.append("true" if answer else "false")
        out += [str(fields.get(k) or "") for k in ("explanation", "rubric", "unit")]
        return out
    if kind == "custom":
        return [str(v) for v in fields.values()]
    return [str(fields.get(k, "")) for k in TEXT_FIELDS.get(kind, ())]


def sort_text(kind: str, fields: dict, *, math: bool = False) -> str:
    """What the browser sorts by (stored in card_groups) for a card: its first field as plain
    text. With math, what its row shows: the same, formulas as plain(math=True) gives them."""
    texts = [plain(t, math=math) for t in text_fields(kind, fields)]
    if kind == "image_labels":  # the header, else whatever text it has, else the image
        text = next((t for t in texts if t), f"(image) {media_name(fields.get('image', ''))}")
    else:
        text = texts[0] if texts else ""
    return _cut(text, 300) if math else text[:300]


def _cut(text: str, n: int) -> str:
    """text's first n characters, never ending inside a formula (\\(…\\)): one the cut would split
    is left out, or kept whole when the text starts with it."""
    if len(text) <= n:
        return text
    start = text.rfind("\\(", 0, n)
    end = text.find("\\)", start) + 2 if start != -1 else -1
    if start == -1 or end <= n:
        return text[:n]
    return text[:start].rstrip() if start > 0 else text[:end]


def answer_text(data: dict, *, math: bool = False) -> str:
    """A card's answer as plain text, for the browser's Answer column (math: as plain's)."""
    kind = data.get("type")
    if kind == "choice":
        try:
            return plain(data["choices"][data["answer"]], math=math)
        except (IndexError, KeyError, TypeError):
            return ""
    if kind == "truefalse":
        return "True" if data.get("answer") else "False"
    if kind == "fill_in":
        # A blank inside a formula holds TeX: with math, it is a formula of its own.
        found = [rf"\({t}\)" if math and tex and t else t for t, tex in _revealed_blanks(data.get("answer", ""))]
        return plain(" … ".join(found), math=math)
    if kind == "image_labels":
        return f"shape {data.get('active')}"
    if kind == "custom":  # what the back adds: after its answer line, or after the front it repeats
        back, front = str(data.get("answer", "")), str(data.get("question", ""))
        rule = re.search(r"<hr\b[^>]*\bid\s*=\s*[\"']?answer\b[^>]*>", back, re.I)
        back = back[rule.end() :] if rule else back[len(front) :] if front and back.startswith(front) else back
        return plain(back, math=math)
    return plain(str(data.get("answer", "")), math=math)


def _revealed_blanks(side: str) -> list[tuple[str, bool]]:
    """The blanks a fill-in answer side marks (fill_in_side), in order: (text, inside a formula).
    A formula's blank, \\htmlClass{cloze}{…}, ends at its matching brace."""
    out = []
    for m in re.finditer(r'<span class="cloze">(.*?)</span>|\\htmlClass\{cloze\}\{', side, re.S):
        if m.group(1) is not None:
            out.append((m.group(1), False))
            continue
        depth, i = 1, m.end()
        while i < len(side) and depth:
            depth += {"{": 1, "}": -1}.get(side[i], 0) if side[i - 1] != "\\" else 0
            i += 1
        out.append((side[m.end() : i - 1] if not depth else side[m.end() :], True))
    return out


def search_text(kind: str, fields: dict) -> str:
    return " \n".join(p for p in (plain(t) for t in text_fields(kind, fields)) if p)


def media_name(ref: str) -> str | None:
    """The media file a reference in a field names (`/api/media/<name>` or a bare name), or None
    for anything else (another site's image, a data: URL)."""
    ref = (ref or "").strip()
    if ref.startswith(MEDIA_URL):
        ref = ref[len(MEDIA_URL) :]
    if not ref or "://" in ref or ref.startswith(("data:", "/")) or "/" in ref or ref.startswith("."):
        return None
    return ref


def media_url(name: str) -> str:
    return MEDIA_URL + name


def media_files(kind: str, fields: dict) -> list[str]:
    """Media files (by name) a card's text refers to."""
    joined = " ".join(text_fields(kind, fields))
    refs = re.findall(r'<img[^>]+src="([^"]+)"', joined, re.I)
    refs += re.findall(r"!\[[^\]]*\]\(<?([^)>\s]+)>?\)", joined)
    if kind == "image_labels" and fields.get("image"):
        refs.append(fields["image"])
    return [n for n in dict.fromkeys(media_name(r) for r in refs) if n]


def _filled(value) -> bool:
    return bool(plain(str(value or "")) or re.search(r"<img|!\[", str(value or "")))


# -- tags ----------------------------------------------------------------------------------
def split_tags(text: str) -> list[str]:
    """Tags as typed (space or comma separated), without duplicates; Anki-style, no spaces inside."""
    return list(dict.fromkeys(t for t in re.split(r"[\s,]+", text or "") if t))


def tag_part(title: str) -> str:
    """Text as one part of a tag: no spaces, commas, control characters (some PDFs pad their
    contents' titles with NULs) or '::' (which would split it)."""
    part = re.sub(r"[\s,\x00-\x1f\x7f]+", "_", str(title).strip()).replace("::", ":")
    return re.sub(r"_+", "_", part).strip("_:")[:80]


def clean_tag(tag: str) -> str:
    """A tag as written made storable: each Parent::child part a tag_part."""
    return "::".join(p for p in (tag_part(x) for x in str(tag).split("::")) if p)


def join_tags(tags) -> str:
    """Stored as ' a b c ' so a tag can be found with LIKE '% tag %'."""
    tags = list(dict.fromkeys(tags))
    return f" {' '.join(tags)} " if tags else ""


def section_tag(book_title: str, *titles: str) -> str | None:
    """A section's tag, Book::Chapter::Section, from the book's title and the titles of the
    contents entries holding it, outermost first."""
    parts = [p for p in (tag_part(t) for t in titles) if p]
    return "::".join([tag_part(book_title) or "Book", *parts]) if parts else None


def dumps(fields: dict) -> str:
    return json.dumps(fields, ensure_ascii=False)
