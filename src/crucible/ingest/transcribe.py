"""Pages -> Markdown + LaTeX.

Pages that carry maths, tables or no usable text layer are transcribed by a model that sees
the page itself (text + image), in small batches, once, and cached. Everything else is cleaned
up locally from the text layer.
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

import pymupdf

from ..llm import LLM, Doc
from .pdf import subset_pdf

TRANSCRIBE_SYSTEM = """\
You transcribe textbook pages into clean Markdown with LaTeX. Your output replaces the page for \
every later reader, so it must be faithful and complete.

Rules
- Transcribe; never summarise, explain, correct, or add anything that is not on the page.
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
                },
                "required": ["page", "markdown"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["pages"],
    "additionalProperties": False,
}

BATCH = 4


async def transcribe_pages(llm: LLM, pdf_path: str | Path, pages: list[int], job_id: int | None = None) -> dict[int, str]:
    """Transcribe up to BATCH consecutive pages in one call. Returns {page_no: markdown}."""
    data = subset_pdf(pdf_path, pages)
    listing = ", ".join(str(p) for p in pages)
    prompt = (
        f"The attached PDF holds exactly {len(pages)} page(s) of a textbook, in order. "
        f"Refer to them by these page numbers, in the same order: {listing}. "
        "Transcribe each one."
    )
    out = await llm.structured("transcribe", TRANSCRIBE_SYSTEM, prompt, TRANSCRIBE_SCHEMA, job_id=job_id, docs=[Doc(data)])
    got = {int(p["page"]): p["markdown"] for p in out.get("pages", [])}
    if set(got) != set(pages):
        # The model occasionally renumbers; fall back to positional alignment when counts match.
        items = out.get("pages", [])
        if len(items) == len(pages):
            got = {p: items[i]["markdown"] for i, p in enumerate(pages)}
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


def clean_local_page(doc: pymupdf.Document, page_no: int, running: set[str], body_size: float | None = None) -> str:
    """Markdown-ish text from the PDF text layer: running heads and page numbers removed,
    hard line breaks re-flowed into paragraphs, larger-font lines marked as headings."""
    page = doc[page_no - 1]
    blocks_out: list[str] = []
    data = page.get_text("dict")
    for block in data.get("blocks", []):
        if block.get("type") != 0:
            continue
        lines: list[tuple[str, float]] = []
        for line in block.get("lines", []):
            text = "".join(s.get("text", "") for s in line.get("spans", [])).strip()
            if not text:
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
