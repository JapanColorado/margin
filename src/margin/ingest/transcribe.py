"""Pages -> Markdown + LaTeX.

Pages that carry maths, tables or no usable text layer are transcribed by a model that sees
the page itself (text + image), in small batches, once, and cached. Everything else is cleaned
up locally from the text layer.

The transcription copies a page as printed, its misprints included; what looks like a misprint is
reported apart (`Page.typos`) and becomes a note on the passage (notes.flag_typos), so the book's
text is never silently corrected.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

import pymupdf

from ..llm import LLM, Doc
from .pdf import subset_pdf

TRANSCRIBE_SYSTEM = """\
You transcribe textbook pages into clean Markdown with LaTeX. Your output replaces the page for \
every later reader, so it must be faithful and complete.

Rules
- Transcribe; never summarise, explain, correct, or add anything that is not on the page. Copy a \
mistake exactly as printed, even an obvious misprint: the reader must see what the book says.
- When something printed looks like a misprint (an equation that contradicts the text around it \
or its own derivation, a wrong symbol or sign, a garbled number), copy it as printed and also \
list it in that page's `typos`: `quote` is the passage as you transcribed it, a phrase or short \
sentence around the error, character for character; `note` is one sentence saying what looks \
wrong and what was probably meant, mathematics in `$...$`. Only clear errors in what is printed, \
never matters of style or notation. Most pages have none: give an empty list.
- All mathematics in LaTeX: `$...$` inline, `$$...$$` for displayed equations. Reproduce the \
book's own notation exactly (if the book writes Pr(A | B), write $\\Pr(A \\mid B)$; do not \
switch to P(A|B)).
- A dollar sign that means money is written `\\$`, so that it is not read as the start of \
mathematics.
- Headings: `#` for a chapter title, `##` for a numbered section, `###` for a subsection. Keep \
the book's section numbers in the heading text.
- Drop running headers, running footers and page numbers.
- Boxed or highlighted rules, definitions and theorems: a blockquote starting with the label in \
bold, e.g. `> **The General Multiplication Rule.** ...`.
- Tables as Markdown tables. Figures: `[Figure 7.3: <caption>]` followed, when the figure carries \
information the text relies on (a tree diagram, a probability table, a labelled graph), by a \
faithful plain-text description of exactly what it shows, including every number and label.
- Margin notes and footnotes: a blockquote starting `> Note:` placed after the paragraph they \
attach to.
- Exercises keep their numbering and lettering exactly.
- If a page starts or ends mid-sentence, leave the fragment as it is; pages are joined later.
- An empty or purely decorative page gets an empty string.
"""

TRANSCRIBE_SCHEMA = {
    "type": "object",
    "properties": {
        "pages": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "page": {"type": "integer", "description": "The page number I gave you for this page."},
                    "markdown": {"type": "string"},
                    "typos": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {"quote": {"type": "string"}, "note": {"type": "string"}},
                            "required": ["quote", "note"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["page", "markdown", "typos"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["pages"],
    "additionalProperties": False,
}

BATCH = 4


@dataclass
class Page:
    markdown: str
    typos: list[dict] = field(default_factory=list)  # {quote, note}: suspected misprints, copied as printed


def _page(item: dict) -> Page:
    typos = [t for t in item.get("typos") or [] if isinstance(t, dict) and str(t.get("quote") or "").strip() and str(t.get("note") or "").strip()]
    return Page(item["markdown"], typos)


async def transcribe_pages(llm: LLM, pdf_path: str | Path, pages: list[int], job_id: int | None = None) -> dict[int, Page]:
    """Transcribe up to BATCH consecutive pages in one call. Returns {page_no: Page}."""
    data = subset_pdf(pdf_path, pages)
    listing = ", ".join(str(p) for p in pages)
    prompt = (
        f"The attached PDF holds exactly {len(pages)} page(s) of a textbook, in order. "
        f"Refer to them by these page numbers, in the same order: {listing}. "
        "Transcribe each one."
    )
    out = await llm.structured("transcribe", TRANSCRIBE_SYSTEM, prompt, TRANSCRIBE_SCHEMA, job_id=job_id, docs=[Doc(data)])
    got = {int(p["page"]): _page(p) for p in out.get("pages", [])}
    if set(got) != set(pages):
        # The model occasionally renumbers; fall back to positional alignment when counts match.
        items = out.get("pages", [])
        if len(items) == len(pages):
            got = {p: _page(items[i]) for i, p in enumerate(pages)}
        else:
            missing = sorted(set(pages) - set(got))
            raise ValueError(f"transcription returned pages {sorted(got)}, missing {missing}")
    return got


# ---------------------------------------------------------------- local cleanup


def running_lines(doc: pymupdf.Document, sample_every: int = 1) -> set[str]:
    """Lines that recur at the top or bottom of many pages (running heads, footers)."""
    counts: Counter[str] = Counter()
    n = 0
    for i in range(0, doc.page_count, sample_every):
        lines = [ln.strip() for ln in doc[i].get_text("text").splitlines() if ln.strip()]
        if not lines:
            continue
        n += 1
        for ln in set(lines[:2] + lines[-2:]):
            key = _strip_digits(ln)
            if key:
                counts[key] += 1
    if n < 2:
        return set()
    if n < 8:  # too few pages to spot a pattern statistically: require the line on every page
        return {k for k, c in counts.items() if c == n}
    return {k for k, c in counts.items() if c >= max(4, 0.15 * n)}


def _strip_digits(s: str) -> str:
    return re.sub(r"\d+", "", s).strip().lower()


# `running_lines` counts over the whole book, so it only finds what is on most pages: the book's
# title. A chapter's or section's running head is on a handful of pages and a footer carries a
# changing page number, so those are found by position instead (the method is Study Reader's
# `speech_pages._furniture`): the outermost lines inside the top and bottom bands of a page are
# furniture when the same line, numbers aside, sits at the same height on a page nearby, or
# when its page number counts on from the neighbouring page's.
EDGE_BAND = 0.12  # of the page height, where running heads and footers live
EDGE_ROWS = 2  # outermost lines looked at, at each end
PAGE_NUMBER = re.compile(r"^\W*(page\s*)?(\d+|[ivxlcdm]+)(\s*(of|/)\s*\d+)?\W*$", re.I)
# A numbered label that opens a page ("Example 1.5", "Figure 2.12") looks like the one on the
# next page, numbers aside, but it is content.
LABEL = re.compile(r"^(example|figure|fig|table|exercise|problem|solution|theorem|lemma|definition|box|case|try it)\b", re.I)


def _edge_key(text: str) -> str:
    """A line with what changes from page to page (numbers, roman numerals, punctuation) evened out."""
    text = unicodedata.normalize("NFKC", text).lower()
    text = re.sub(r"\d+", "#", text)
    text = re.sub(r"\b[ivxlcdm]+\b", "#", text)
    return " ".join(re.sub(r"[^\w#]+", " ", text).split())


def _end_numbers(text: str) -> set[int]:
    """The whole numbers a line starts or ends with: where a footer prints the page number."""
    tokens = text.split()
    ends = tokens[:1] + tokens[-1:]
    if len(tokens) > 1 and tokens[1][:1] in ".)":  # "12 . What is ...": a numbered exercise
        ends = tokens[-1:]
    return {int(t) for t in ends if re.fullmatch(r"\d{1,4}", t)}


class Furniture:
    """Running heads, footers and page numbers of a PDF, found page by page."""

    def __init__(self, doc: pymupdf.Document):
        self.doc = doc
        self._rows: dict[int, list[tuple[float, str, str, set[tuple[int, int]]]]] = {}

    def rows(self, index: int) -> list[tuple[float, str, str, set[tuple[int, int]]]]:
        """(y centre, text, key, {(block, line)}) of the outermost rows of text at the top and
        bottom of the page with this 0-based index. A row is everything printed at one height:
        a footer's page number and its title are often separate pieces of text."""
        if index not in self._rows:
            page = self.doc[index]
            h = page.rect.height
            rows: list[list] = []  # [y, [(x, text, (block, line))]]
            for b, block in enumerate(page.get_text("dict").get("blocks", [])):
                if block.get("type") != 0:
                    continue
                for ln, line in enumerate(block.get("lines", [])):
                    text = "".join(s.get("text", "") for s in line.get("spans", [])).strip()
                    x0, y0, _x1, y1 = line.get("bbox", (0, 0, 0, 0))
                    y = (y0 + y1) / 2
                    if not text or EDGE_BAND * h < y < (1 - EDGE_BAND) * h:
                        continue
                    row = next((r for r in rows if abs(r[0] - y) <= 2), None)
                    if row is None:
                        rows.append([y, [(x0, text, (b, ln))]])
                    else:
                        row[1].append((x0, text, (b, ln)))
            rows.sort(key=lambda r: r[0])
            edge = [r for r in rows if r[0] <= EDGE_BAND * h][:EDGE_ROWS] + [r for r in rows if r[0] >= (1 - EDGE_BAND) * h][-EDGE_ROWS:]
            out = []
            for y, parts in edge:
                text = " ".join(t for _x, t, _at in sorted(parts, key=lambda part: part[0]))
                out.append((y, text, _edge_key(text), {at for _x, _t, at in parts}))
            self._rows[index] = out
        return self._rows[index]

    def lines(self, page_no: int) -> set[tuple[int, int]]:
        """The (block, line) positions, in the page's "dict" text, of its running heads, footers
        and page numbers. `page_no` is 1-based."""
        index = page_no - 1
        h = self.doc[index].rect.height
        out: set[tuple[int, int]] = set()
        for y, text, key, at in self.rows(index):
            if not key or len(key) > 80 or LABEL.match(text):
                continue
            bare = bool(PAGE_NUMBER.match(text))
            numbers = _end_numbers(re.sub(r"\W+", " ", text) if bare else text)
            for step in (-2, -1, 1, 2):
                q = index + step
                if not 0 <= q < self.doc.page_count:
                    continue
                for oy, otext, okey, _ in self.rows(q):
                    if abs(oy - y) >= 0.03 * h:
                        continue
                    onumbers = _end_numbers(re.sub(r"\W+", " ", otext) if PAGE_NUMBER.match(otext) else otext)
                    counts_on = any(n + step in onumbers for n in numbers)
                    if bare:
                        # A number alone is a page number when the page nearby carries the next
                        # one at the same height (an exercise number opening a page does not),
                        # or, written in roman numerals or as "page 3 of 9", another such line.
                        if counts_on or (not numbers and PAGE_NUMBER.match(otext)):
                            out |= at
                    elif okey == key or (abs(step) == 1 and counts_on):
                        # The same line again, or (on the facing page, where the title differs)
                        # one whose page number counts on from this one's.
                        out |= at
        return out


def clean_local_page(doc: pymupdf.Document, page_no: int, running: set[str], body_size: float | None = None, furniture: Furniture | None = None) -> str:
    """Markdown-ish text from the PDF text layer: running heads, footers and page numbers
    removed, hard line breaks re-flowed into paragraphs, larger-font lines marked as headings.
    Pass one `Furniture` for a whole book so that each page's edges are read once."""
    page = doc[page_no - 1]
    blocks_out: list[str] = []
    data = page.get_text("dict")
    edge = (furniture or Furniture(doc)).lines(page_no)
    for b, block in enumerate(data.get("blocks", [])):
        if block.get("type") != 0:
            continue
        lines: list[tuple[str, float]] = []
        for ln, line in enumerate(block.get("lines", [])):
            text = "".join(s.get("text", "") for s in line.get("spans", [])).strip()
            if not text or (b, ln) in edge:
                continue
            size = max((s.get("size", 0) for s in line.get("spans", [])), default=0.0)
            lines.append((text, size))
        if not lines:
            continue
        kept = []
        for text, size in lines:
            if re.fullmatch(r"\d{1,4}", text):
                continue  # bare page number
            if _strip_digits(text) in running:
                continue
            kept.append((text, size))
        if not kept:
            continue
        big = body_size is not None and all(sz >= 1.15 * body_size for _, sz in kept)
        joined = _reflow([t for t, _ in kept])
        if big and len(joined) < 120:
            level = "#" if max(sz for _, sz in kept) >= 1.6 * (body_size or 1) else "##"
            blocks_out.append(f"{level} {joined}")
        else:
            blocks_out.append(joined)
    return "\n\n".join(blocks_out)


def _reflow(lines: list[str]) -> str:
    out = ""
    for ln in lines:
        if not out:
            out = ln
        elif out.endswith("-") and ln[:1].islower():
            out = out[:-1] + ln  # de-hyphenate a word split across lines
        else:
            out += " " + ln
    return out


def body_font_size(doc: pymupdf.Document, pages: list[int]) -> float | None:
    sizes: Counter[float] = Counter()
    for p in pages[:12]:
        for block in doc[p - 1].get_text("dict").get("blocks", []):
            for line in block.get("lines", []):
                for s in line.get("spans", []):
                    sizes[round(s.get("size", 0), 1)] += len(s.get("text", ""))
    return sizes.most_common(1)[0][0] if sizes else None
