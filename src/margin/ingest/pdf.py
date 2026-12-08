"""Local PDF handling with PyMuPDF: structure, raw text, page images, page subsets.

Nothing here calls a model. `page_needs_model` decides which pages are worth sending to one.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import pymupdf

# Fonts that signal typeset mathematics (TeX families, MathType, Cambria Math, STIX ...).
_MATH_FONT = re.compile(r"(CMMI|CMSY|CMEX|MSAM|MSBM|EUFM|EUSM|RSFS|Math|MTSY|MTEX|Symbol|STIX|Euclid|LMMath|rsfs|eufm|wasy|stmary)", re.I)
# Unicode maths that plain text extraction tends to scramble.
_MATH_CHARS = set("∑∏∫√∞≤≥≠≈±×÷∈∉⊂⊆∪∩∀∃∂∇∝→⇒⇔αβγδεζηθλμνξπρστφχψωΓΔΘΛΞΠΣΦΨΩ∣|^_=")


@dataclass
class TocEntry:
    level: int
    title: str
    page: int  # 1-based


@dataclass
class ChapterSpan:
    number: int | None
    title: str
    page_start: int
    page_end: int


@dataclass
class PdfInfo:
    title: str
    author: str | None
    n_pages: int
    toc: list[TocEntry]


def _tidy(title: str | None) -> str:
    """Bookmark titles often carry control characters and runs of padding."""
    t = re.sub(r"[\x00-\x1f\u00ad\u200b-\u200f\u2028-\u202f\ufeff]", " ", title or "")
    return re.sub(r"\s+", " ", t).strip()


def open_pdf(path: str | Path) -> pymupdf.Document:
    return pymupdf.open(str(path))


def pdf_info(path: str | Path) -> PdfInfo:
    with open_pdf(path) as doc:
        meta = doc.metadata or {}
        toc = [TocEntry(lv, _tidy(t), max(1, min(p, doc.page_count))) for lv, t, p in doc.get_toc() if p > 0]
        title = (meta.get("title") or "").strip() or Path(path).stem.replace("_", " ")
        return PdfInfo(title=title, author=(meta.get("author") or "").strip() or None, n_pages=doc.page_count, toc=toc)


def page_text(doc: pymupdf.Document, page_no: int) -> str:
    return doc[page_no - 1].get_text("text")


def page_needs_model(doc: pymupdf.Document, page_no: int) -> bool:
    """Should this page be transcribed by a model rather than trusted as plain text?

    Yes when it carries typeset maths, a table, or so little text for its area that it is
    probably a scan or a figure-heavy page.
    """
    page = doc[page_no - 1]
    text = page.get_text("text")
    stripped = text.strip()
    if len(stripped) < 200:
        # Near-empty text layer: a scan, a figure page, or a blank. Images decide.
        return bool(page.get_images(full=False)) or bool(page.get_drawings())
    for f in page.get_fonts(full=False):
        if _MATH_FONT.search(f[3] or ""):
            return True
    n_math = sum(1 for c in stripped if c in _MATH_CHARS)
    if n_math >= 6:
        return True
    try:
        if page.find_tables().tables:
            return True
    except Exception:
        pass
    return False


def subset_pdf(path: str | Path, pages: list[int]) -> bytes:
    """A new PDF containing only the given 1-based pages, in order."""
    with open_pdf(path) as src:
        out = pymupdf.open()
        for p in pages:
            out.insert_pdf(src, from_page=p - 1, to_page=p - 1)
        data = out.tobytes(garbage=3, deflate=True)
        out.close()
        return data


def render_page_png(path: str | Path, page_no: int, zoom: float = 1.6) -> bytes:
    with open_pdf(path) as doc:
        if not 1 <= page_no <= doc.page_count:
            raise IndexError(page_no)
        pix = doc[page_no - 1].get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
        return pix.tobytes("png")


# ---------------------------------------------------------------- chapter detection

_PART = re.compile(r"^\s*(part|section|unit|book)\b", re.I)
_NUM_TITLE = re.compile(r"^\s*(?:chapter\s+)?(\d{1,3})[\s.:\-–—]+\S", re.I)
_FRONT_BACK = re.compile(
    r"^\s*(the\s+)?(inside\s+)?(front\s+|back\s+)?(cover|half[\s-]*title|title|copyright|(brief\s+|table\s+of\s+|detailed\s+)?contents|preface|foreword|"
    r"acknowledge?ments?|dedication|about\s+the\s+authors?|about\s+this\s+(book|text(book)?|edition)|how\s+to\s+use\s+this\s+(book|text(book)?)|to\s+the\s+(student|instructor|reader)s?|index|bibliography|references|glossary|definitions|credits|colophon|"
    r"notation|list\s+of\s+(figures|tables)|(end\s*)?notes|last\s+book|(extended|image|figure)\s+descriptions?|"
    r"answers?\b.*|solutions?\b.*|sources?\s+for\b.*)(\s+page)?\s*$",
    re.I,
)


def is_front_or_back_matter(title: str) -> bool:
    return bool(_FRONT_BACK.match(title or ""))


def drop_dangling(toc: list[TocEntry]) -> list[TocEntry]:
    """Bookmarks must move forward through the book. An excerpt keeps the bookmarks of the
    chapters that were cut, all pointing at page 1; an entry that jumps back to the very start
    after later entries have moved on is such a leftover and is dropped."""
    out: list[TocEntry] = []
    high = 0
    for e in toc:
        if e.page < high and e.page <= 2:
            continue
        high = max(high, e.page)
        out.append(e)
    return out


def _chapter_level(toc: list[TocEntry], n_pages: int) -> int:
    """The bookmark depth at which chapters live: the shallowest level that has enough
    entries and is not just a list of parts."""
    levels = sorted({e.level for e in toc})
    for lv in levels:
        entries = [e for e in toc if e.level == lv]
        if len(entries) < 5:
            continue
        part_like = sum(1 for e in entries if _PART.match(e.title)) / len(entries)
        if part_like > 0.5:
            continue
        if n_pages / len(entries) > 120:  # absurdly long "chapters": probably parts
            continue
        return lv
    return levels[0] if levels else 1


def chapters_from_toc(toc: list[TocEntry], n_pages: int, doc: pymupdf.Document | None = None) -> list[ChapterSpan]:
    """Turn PDF bookmarks into chapter spans. Units are the bookmark entries at the chapter
    level, plus shallower entries that have no children (a Preface beside Part I/II/III)."""
    toc = drop_dangling(toc)
    if not toc:
        return []
    lv = _chapter_level(toc, n_pages)
    units: list[TocEntry] = []
    for i, e in enumerate(toc):
        if e.level > lv:
            continue
        if e.level < lv:
            nxt = toc[i + 1] if i + 1 < len(toc) else None
            if nxt is not None and nxt.level > e.level:
                continue  # a container (Part I ...) whose children are the chapters
        units.append(e)
    spans: list[ChapterSpan] = []
    for i, e in enumerate(units):
        end = n_pages
        if i + 1 < len(units):
            end = max(e.page, units[i + 1].page - 1)
        spans.append(ChapterSpan(number=_chapter_number(e, doc), title=_clean_title(e.title), page_start=e.page, page_end=end))
    return spans


def _clean_title(t: str) -> str:
    m = re.match(r"^\s*(?:chapter\s+)?\d{1,3}[\s.:\-–—]+(.*\S)\s*$", t, re.I)
    return (m.group(1) if m else t).strip()


def _chapter_number(e: TocEntry, doc: pymupdf.Document | None) -> int | None:
    m = _NUM_TITLE.match(e.title)
    if m:
        return int(m.group(1))
    if doc is None:
        return None
    # LaTeX bookmarks usually omit the number; the chapter's opening page prints it.
    head = [ln.strip() for ln in page_text(doc, e.page).splitlines() if ln.strip()][:8]
    title_key = re.sub(r"\W+", "", e.title).lower()[:12]
    for i, ln in enumerate(head):
        m = re.match(r"^(?:chapter\s+)?(\d{1,3})\.?$", ln, re.I)
        if m:
            following = re.sub(r"\W+", "", " ".join(head[i + 1 : i + 3])).lower()
            if not title_key or title_key in following:
                return int(m.group(1))
        m = re.match(r"^(?:chapter\s+)?(\d{1,3})[\s.:\-–—]+(.+)$", ln, re.I)
        if m and title_key and title_key in re.sub(r"\W+", "", m.group(2)).lower():
            return int(m.group(1))
    return None


def page_digest(doc: pymupdf.Document, page_no: int, max_chars: int = 160) -> str:
    """A one-line summary of a page (its largest text + first words) for model-based
    chapter detection in PDFs that have no bookmarks."""
    page = doc[page_no - 1]
    best = ""
    best_size = 0.0
    try:
        for block in page.get_text("dict").get("blocks", []):
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    txt = (span.get("text") or "").strip()
                    if len(txt) >= 3 and span.get("size", 0) > best_size:
                        best_size, best = span["size"], txt
    except Exception:
        pass
    first = " ".join(page.get_text("text").split())[:max_chars]
    return f"[{best_size:.0f}pt] {best[:80]} || {first}"
