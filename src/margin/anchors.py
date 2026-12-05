"""Anchors: where a passage a chat quoted, or a note, sits in a book's text (docs/margin-plan.md 5.1).

An anchor is tied to the text, never to a rectangle of a page. While it can be placed it names the
Reader unit and the blocks (their `i`) the quote starts and ends in, with character offsets into
those blocks' Markdown; it always keeps the quote itself, some text before and after it, and the
page (1-based) to show. Transcription can move or reword the text, so a stored anchor is found again
from its quote and context (`place`); one that cannot be stays attached to its page, "unplaced"
(`unit_id` NULL), and `replace_unplaced` tries again when the book gains units or is re-transcribed.

Matching is forgiving of what differs between a PDF's text layer (where Study Reader's quotes came
from) and the Reader's Markdown: both sides are reduced to lower-case letters and digits, after
Unicode compatibility folding (ligatures such as "ﬁ", superscripts, mathematical italic letters),
with Greek letters spelled out ("ε" and `\\varepsilon` both read "epsilon"), LaTeX commands, `$`,
braces, Markdown marks, link targets and HTML tags dropped, and so every space, line break,
hyphen (a word broken across lines included) and quotation mark. A quote found exactly (in that
reduced form) wins; otherwise a close match (most of it, in order) is accepted. Of several places,
the one whose surroundings best match the stored context, nearest the stored page, is taken.

The two tables holding anchors, `passages` and `notes`, share the columns ANCHOR_COLUMNS.
"""

from __future__ import annotations

import difflib
import re
import unicodedata
from array import array
from dataclasses import asdict, dataclass

from .db import DB
from .util import jload

CONTEXT_CHARS = 120  # of text kept before and after a quote
MIN_QUOTE = 3  # reduced characters below which a quote is too short to place
FUZZY_MIN = 24  # reduced characters below which only an exact match is accepted
FUZZY_RATIO = 0.85  # how much of a quote a close match must share, in order
NEAR_PAGES = 1  # units within this many pages of the stored page are searched first
FAR_MIN = 40  # reduced characters below which a quote with a page is only placed near that page
LONG_QUOTE = 300  # reduced characters from which a quote may run on past the end of its unit
ENDS = 120  # reduced characters of a long quote's beginning and end, found on their own
ANCHOR_COLUMNS = ("unit_id", "start_block", "start_offset", "end_block", "end_offset", "quote", "context_before", "context_after", "page")
TABLES = ("passages", "notes")

GREEK = {
    "α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon", "ϵ": "epsilon", "ζ": "zeta", "η": "eta",
    "θ": "theta", "ϑ": "theta", "ι": "iota", "κ": "kappa", "λ": "lambda", "μ": "mu", "µ": "mu", "ν": "nu", "ξ": "xi",
    "ο": "omicron", "π": "pi", "ϖ": "pi", "ρ": "rho", "ϱ": "rho", "σ": "sigma", "ς": "sigma", "τ": "tau", "υ": "upsilon",
    "φ": "phi", "ϕ": "phi", "χ": "chi", "ψ": "psi", "ω": "omega",
}  # fmt: skip
# LaTeX commands that print as words or letters in a PDF's text; every other command is dropped.
LATEX_WORDS = {name: name for name in set(GREEK.values())} | {
    "varepsilon": "epsilon", "vartheta": "theta", "varpi": "pi", "varrho": "rho", "varsigma": "sigma", "varphi": "phi",
    **{f: f for f in ("ln", "log", "exp", "sin", "cos", "tan", "max", "min", "lim", "sup", "inf", "det", "arg")},
}  # fmt: skip
# What is read token by token: a LaTeX command, a Markdown link's target or an image's source,
# an HTML tag, or one character.
_TOKEN = re.compile(r"\\([A-Za-z]+)|\]\([^)\s]*\)|</?[A-Za-z][A-Za-z0-9]*(?:\s[^<>\n]{0,200})?/?>|.", re.S)


@dataclass
class Anchor:
    unit_id: int | None = None
    start_block: int | None = None
    start_offset: int | None = None
    end_block: int | None = None
    end_offset: int | None = None
    quote: str = ""
    context_before: str = ""
    context_after: str = ""
    page: int | None = None

    @property
    def placed(self) -> bool:
        return self.unit_id is not None

    def columns(self) -> dict:
        return asdict(self)


def unplaced(quote: str, context_before: str = "", context_after: str = "", page: int | None = None) -> Anchor:
    return Anchor(quote=quote or "", context_before=context_before or "", context_after=context_after or "", page=page)


# ---------------------------------------------------------------- reducing text


def _fold(ch: str) -> str:
    """One character as the letters and digits it reads as (accents dropped)."""
    out = []
    for c in unicodedata.normalize("NFKD", ch).lower():
        c = GREEK.get(c, c)
        out.append("".join(x for x in c if x.isalnum()))
    return "".join(out)


def reduce(text: str) -> tuple[str, array, array]:
    """The text reduced for matching (module docstring), with, for each of its characters, where
    the token it came from starts and ends in `text`."""
    chars: list[str] = []
    starts, ends = array("i"), array("i")
    for m in _TOKEN.finditer(text or ""):
        tok = m.group(0)
        if m.group(1) is not None:  # \Delta reads as \delta
            out = LATEX_WORDS.get(m.group(1)) or LATEX_WORDS.get(m.group(1).lower(), "")
        elif len(tok) > 1:  # a link target or a tag
            out = ""
        else:
            out = _fold(tok)
        for c in out:
            chars.append(c)
            starts.append(m.start())
            ends.append(m.end())
    return "".join(chars), starts, ends


def reduced(text: str) -> str:
    return reduce(text)[0]


# ---------------------------------------------------------------- a book's text


@dataclass
class _Unit:
    id: int
    page_start: int | None
    page_end: int | None
    text: str  # reduced
    blocks: array  # per reduced character: the block's i
    starts: array  # where its token starts in that block's Markdown
    ends: array


class BookText:
    """A book's Reader units, reduced for matching, read once and kept for a run of placements."""

    def __init__(self, db: DB, book_id: int, chapter_id: int | None = None):
        """chapter_id: that chapter's units alone (a citation, whose chunk names its chapter)."""
        self.book_id = book_id
        self.units: list[_Unit] = []
        rows = db.all(
            "SELECT u.id, u.page_start, u.page_end, u.blocks FROM reader_units u JOIN chapters c ON c.id = u.chapter_id "
            "WHERE u.book_id = ? AND (? IS NULL OR u.chapter_id = ?) ORDER BY c.ord, u.ord",
            [book_id, chapter_id, chapter_id],
        )
        for r in rows:
            parts: list[str] = []
            blocks, starts, ends = array("i"), array("i"), array("i")
            for b in jload(r["blocks"], []):
                text, s, e = reduce(str(b.get("md") or ""))
                parts.append(text)
                blocks.extend([int(b.get("i", 0))] * len(text))
                starts.extend(s)
                ends.extend(e)
            self.units.append(_Unit(r["id"], r["page_start"], r["page_end"], "".join(parts), blocks, starts, ends))

    def __bool__(self) -> bool:
        return bool(self.units)

    def near(self, page: int | None) -> list[_Unit]:
        if page is None:
            return []
        return [
            u for u in self.units
            if u.page_start is not None and u.page_start - NEAR_PAGES <= page <= (u.page_end if u.page_end is not None else u.page_start) + NEAR_PAGES
        ]  # fmt: skip


def _suffix_match(a: str, b: str) -> int:
    """How many characters a and b share at their ends."""
    n = 0
    while n < len(a) and n < len(b) and a[-1 - n] == b[-1 - n]:
        n += 1
    return n


def _prefix_match(a: str, b: str) -> int:
    n = 0
    while n < len(a) and n < len(b) and a[n] == b[n]:
        n += 1
    return n


def _exact(u: _Unit, q: str) -> list[tuple[int, int, float]]:
    out, i = [], u.text.find(q)
    while i >= 0:
        out.append((i, i + len(q), 1.0))
        i = u.text.find(q, i + 1)
    return out


def _close(u: _Unit, q: str) -> list[tuple[int, int, float]]:
    """Spans of the unit that match most of q in order. Probes (short pieces of q) found in the
    text vote for where q would start; around the starts most voted for, the span aligned with q
    is kept if it shares FUZZY_RATIO of it."""
    n = len(q)
    probe = max(8, min(24, n // 4))
    slack = max(10, n // 6)
    offsets = sorted({0, n - probe, *range(0, n - probe, max(1, (n - probe) // 6))})
    votes: dict[int, int] = {}
    for k in offsets:
        frag, i, hits = q[k : k + probe], -1, 0
        while hits < 50:
            i = u.text.find(frag, i + 1)
            if i < 0:
                break
            votes[max(0, i - k)] = votes.get(max(0, i - k), 0) + 1
            hits += 1
    clusters: list[list[int]] = []  # [start, votes]
    for s in sorted(votes):
        if clusters and s - clusters[-1][0] <= slack // 2:
            clusters[-1][1] += votes[s]
        else:
            clusters.append([s, votes[s]])
    need = 2 if len(offsets) > 2 else 1
    out = []
    for s, v in sorted((c for c in clusters if c[1] >= need), key=lambda c: -c[1])[:10]:
        lo = max(0, s - slack)
        window = u.text[lo : s + n + slack]
        blocks = [m for m in difflib.SequenceMatcher(None, q, window, autojunk=False).get_matching_blocks() if m.size >= 3]
        if not blocks:
            continue
        matched = sum(m.size for m in blocks)
        a, b = lo + blocks[0].b, lo + blocks[-1].b + blocks[-1].size
        ratio = 2 * matched / (n + (b - a))
        if matched >= FUZZY_RATIO * n and ratio >= FUZZY_RATIO:
            out.append((a, b, ratio))
    return out


def _find(units: list[_Unit], q: str) -> list[tuple[_Unit, int, int, float]]:
    found = [(u, a, b, r) for u in units for a, b, r in _exact(u, q)]
    if not found and len(q) >= FUZZY_MIN:
        found = [(u, a, b, r) for u in units for a, b, r in _close(u, q)]
    return found


def _run_on(text: BookText, q: str, page: int | None) -> list[tuple[_Unit, int, int, float]]:
    """A long quote that runs across units (a selection of several pages): its beginning found in
    a unit and its end later in the same unit or in one of the next three. It is anchored in the
    unit where it starts, from its beginning to its end there (or the unit's end)."""
    head, tail = q[:ENDS], q[-ENDS:]
    order = {u.id: i for i, u in enumerate(text.units)}
    heads = _find(text.near(page), head) if page is not None else []
    heads = heads or _find(text.units, head)
    out = []
    for u, a, b, r in heads:
        k = order[u.id]
        for v in text.units[k : k + 4]:
            ends = [(x, y) for x, y, _ in (_exact(v, tail) or _close(v, tail)) if v is not u or x > a]
            if ends:
                end = min(ends)[1] if v is u else len(u.text)
                out.append((u, a, end, r * 0.99))  # a shade below a whole match
                break
    return out


def place(
    db: DB, book_id: int, quote: str, context_before: str = "", context_after: str = "", page: int | None = None, *, text: BookText | None = None, unit_id: int | None = None
) -> Anchor | None:
    """The anchor of a quote in the book's Reader units, or None if it can't be placed (the book
    has no units, the quote is too short, or it isn't found). page: 1-based, where the quote was
    taken from; units near it are searched first. unit_id: the unit it was selected in (a passage
    chosen in the Reader), searched before any other. text: the book's units already read
    (BookText), when placing many quotes."""
    text = text if text is not None else BookText(db, book_id)
    q = reduced(quote)
    if not text or len(q) < MIN_QUOTE:
        return None
    found = _find([u for u in text.units if u.id == unit_id], q) if unit_id is not None else []
    if not found and page is not None:
        found = _find(text.near(page), q)
    if not found and (page is None or len(q) >= FAR_MIN):  # a short quote elsewhere in the book is likely another place saying the same
        found = _find(text.units, q)
    if not found and len(q) >= LONG_QUOTE:
        found = _run_on(text, q, page)
    if not found:
        return None
    before, after = reduced(context_before)[-60:], reduced(context_after)[:60]

    def score(hit) -> tuple:
        u, a, b, ratio = hit
        ctx = _suffix_match(u.text[max(0, a - 60) : a], before) + _prefix_match(u.text[b : b + 60], after)
        distance = 0 if page is None or u.page_start is None else max(u.page_start - page, page - (u.page_end or u.page_start), 0)
        return (round(ratio, 2), ctx, -distance)

    u, a, b, _ = max(found, key=score)
    return Anchor(
        unit_id=u.id, start_block=u.blocks[a], start_offset=u.starts[a], end_block=u.blocks[b - 1], end_offset=u.ends[b - 1],
        quote=quote, context_before=context_before or "", context_after=context_after or "", page=page,
    )  # fmt: skip


def replace_unplaced(db: DB, book_id: int) -> int:
    """Try again to place the book's unplaced passages and notes (after it gained Reader units, or
    was transcribed again). Returns how many were placed."""
    text = BookText(db, book_id)
    if not text:
        return 0
    placed = 0
    for table in TABLES:
        for r in db.all(f"SELECT id, quote, context_before, context_after, page FROM {table} WHERE book_id = ? AND unit_id IS NULL AND quote != ''", [book_id]):
            a = place(db, book_id, r["quote"], r["context_before"], r["context_after"], r["page"], text=text)
            if a is not None:
                db.update(table, r["id"], **a.columns())
                placed += 1
    return placed


# ---------------------------------------------------------------- citations


_CITE_PLACES: dict[tuple, tuple[int, int] | None] = {}  # (database, chunk, quote, its chapter's units' fingerprint) -> place
_CITE_PLACES_MAX = 20000


def place_citation(db: DB, chunk_id: int, quote: str) -> tuple[int, int] | None:
    """Where a concept's citation (a quote from a chunk) is in the Reader: (unit id, block i), or
    None while its chapter has no units or nothing of it is found. The quote is placed in its
    chunk's chapter (`place`, near the chunk's first page); a quote not found falls back to the
    first block on that page.

    Citations go with every answer, so a place is kept in this process, keyed by the chapter's
    units (their ids and the length of their blocks): units written again are placed again."""
    ch = db.one("SELECT book_id, chapter_id, page_start, page_end FROM chunks WHERE id = ?", [chunk_id])
    if ch is None:
        return None
    fingerprint = db.val("SELECT group_concat(id || ':' || length(blocks), ',') FROM (SELECT id, blocks FROM reader_units WHERE chapter_id = ? ORDER BY ord)", [ch["chapter_id"]])
    if not fingerprint:
        return None
    key = (db.path, chunk_id, quote, fingerprint)
    if key in _CITE_PLACES:
        return _CITE_PLACES[key]
    text = BookText(db, ch["book_id"], ch["chapter_id"])
    a = place(db, ch["book_id"], quote, page=ch["page_start"], text=text)
    out: tuple[int, int] | None = (a.unit_id, a.start_block) if a is not None and a.unit_id is not None else None
    if out is None and ch["page_start"] is not None:
        out = _first_on_page(db, ch["chapter_id"], ch["page_start"], ch["page_end"])
    if len(_CITE_PLACES) >= _CITE_PLACES_MAX:
        _CITE_PLACES.clear()
    _CITE_PLACES[key] = out
    return out


def _first_on_page(db: DB, chapter_id: int, first: int, last: int | None = None) -> tuple[int, int] | None:
    """The first block of a chapter's units on pages first..last (1-based)."""
    rows = db.all("SELECT id, blocks FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])
    return _first_block_in(rows, first, last)


def _first_block_in(rows, first: int, last: int | None) -> tuple[int, int] | None:
    """(unit id, block i) of the first block on pages first..last of units `rows` (id, blocks), in their order."""
    last = first if last is None else last
    for r in rows:
        for b in jload(r["blocks"], []):
            p = b.get("page")
            if p is not None and first <= p <= last:
                return r["id"], int(b.get("i", 0))
    return None


def page_place(db: DB, book_id: int, page: int) -> tuple[int, int] | None:
    """The Reader's place for a page of a book (1-based): the first block on it, or None."""
    rows = db.all(
        "SELECT u.id, u.blocks FROM reader_units u JOIN chapters c ON c.id = u.chapter_id "
        "WHERE u.book_id = ? AND u.page_start <= ? AND COALESCE(u.page_end, u.page_start) >= ? ORDER BY c.ord, u.ord",
        [book_id, page, page],
    )
    return _first_block_in(rows, page, page)


# ---------------------------------------------------------------- context from a page


def context_on_page(page_text: str, quote: str, chars: int = CONTEXT_CHARS) -> tuple[str, str]:
    """The text just before and after a quote on a page's text (spaces tidied), or ("", "") if the
    quote isn't found there."""
    text, starts, ends = reduce(page_text)
    q = reduced(quote)
    if len(q) < MIN_QUOTE:
        return "", ""
    i = text.find(q)
    if i < 0:
        return "", ""
    lo, hi = starts[i], ends[i + len(q) - 1]

    def tidy(s: str) -> str:
        return re.sub(r"\s+", " ", s).strip()

    return tidy(page_text[max(0, lo - chars * 2) : lo])[-chars:], tidy(page_text[hi : hi + chars * 2])[:chars]


def context_from_pdf(path: str, page_no: int | None, quote: str) -> tuple[str, str]:
    """context_on_page for a quote taken from page `page_no` (1-based) of a PDF, which may run on to
    the next page; ("", "") if the file can't be read."""
    if page_no is None:
        return "", ""
    try:
        import pymupdf

        with pymupdf.open(path) as doc:
            if not 1 <= page_no <= doc.page_count:
                return "", ""
            text = "\n".join(doc[p - 1].get_text() for p in range(page_no, min(page_no + 1, doc.page_count) + 1))
    except Exception:  # an unreadable or encrypted file: no context, the quote still stands
        return "", ""
    return context_on_page(text, quote)
