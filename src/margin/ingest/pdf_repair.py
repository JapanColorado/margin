"""Repair for PDFs whose pages were magnified and clipped.

Some e-book exports "zoom" every page to hide the margins: each page's content stream starts
with a clip rectangle and a scale-up matrix, e.g.

    q 39 39 573 753 re W* n 1.0518 0 0 1.0518 0 2.23 cm q 39 39 573 753 re W* n 1.0625 0 0 1.0625 0 29.56 cm ...

The enlarged content no longer fits the page, so the right edge and the bottom of every page
are cut off, in the picture and in the text layer alike ("the price elasticity of dem").
The hidden content is still in the file. This module removes those leading clips and grows
the page boxes to the size of the enlarged page, on the library copy only.
"""

from __future__ import annotations

import re
from pathlib import Path

import pymupdf

_NUM = rb"-?(?:\d+\.?\d*|\.\d+)"
_TOKEN = re.compile(rb"\s*(" + _NUM + rb"|[A-Za-z*']+)")


Matrix = tuple[float, float, float, float]  # (scale x, scale y, translate x, translate y)


def _leading_ops(stream: bytes, m: Matrix) -> tuple[list[tuple[int, int]], Matrix, bool]:
    """Read the operators at the start of a content stream, as long as they are only `q`, clip
    rectangles (`x y w h re W n`) and scale/translate matrices (`cm`). Returns (byte spans of the
    clip sequences, the matrix composed onto `m`, whether the WHOLE stream was such operators)."""
    pos = 0
    operands: list[tuple[float, int]] = []  # (value, start offset)
    clips: list[tuple[int, int]] = []
    a, d, e, f = m
    pending_rect: int | None = None  # start offset of an "x y w h re" awaiting "W n"
    saw_w = False
    while True:
        tok_m = _TOKEN.match(stream, pos)
        if not tok_m:
            # Only whitespace left means the stream was nothing but prefix operators.
            return clips, (a, d, e, f), not stream[pos:].strip() and not operands and pending_rect is None
        tok = tok_m.group(1)
        start, nxt = tok_m.start(1), tok_m.end()
        if re.fullmatch(_NUM, tok):
            operands.append((float(tok), start))
            pos = nxt
            continue
        op = tok.decode("latin-1")
        if op == "q" and not operands:
            pass
        elif op == "re" and len(operands) == 4:
            pending_rect, saw_w = operands[0][1], False
        elif op in ("W", "W*") and pending_rect is not None and not operands:
            saw_w = True
        elif op == "n" and pending_rect is not None and saw_w and not operands:
            clips.append((pending_rect, nxt))
            pending_rect = None
        elif op == "cm" and len(operands) == 6:
            ma, mb, mc, md, me, mf = (v for v, _ in operands)
            if abs(mb) > 1e-9 or abs(mc) > 1e-9:
                return clips, (a, d, e, f), False  # rotation or skew: not the pattern this repairs
            # The new matrix applies first (innermost): p -> outer(inner(p)).
            e, f = a * me + e, d * mf + f
            a, d = a * ma, d * md
        else:
            return clips, (a, d, e, f), False
        operands = []
        pos = nxt


def _page_plan(doc: pymupdf.Document, page: pymupdf.Page) -> list[tuple[int, bytes]] | None:
    """If this page is magnified-and-clipped, return [(xref, content stream with its leading
    clips blanked)]. The wrapper operators can be spread over several content streams, one
    zoom layer per stream."""
    m: Matrix = (1.0, 1.0, 0.0, 0.0)
    edits: list[tuple[int, bytes]] = []
    for xref in page.get_contents():
        stream = doc.xref_stream(xref) or b""
        clips, m, whole = _leading_ops(stream, m)
        if clips:
            fixed = bytearray(stream)
            for s, t in clips:
                fixed[s:t] = b" " * (t - s)
            edits.append((xref, bytes(fixed)))
        if not whole:
            break
    a, d, _e, _f = m
    if not edits or a < 1.02 or d < 1.02 or a > 2.0 or d > 2.0:
        return None
    return edits


def _media_box(doc: pymupdf.Document, page: pymupdf.Page) -> tuple[float, float, float, float] | None:
    _kind, raw = doc.xref_get_key(page.xref, "MediaBox")
    try:
        x0, y0, x1, y1 = (float(v) for v in raw.strip("[] ").split())
    except ValueError:
        return None
    return x0, y0, x1, y1


def needs_unclip(path: str | Path, sample: int = 12) -> bool:
    """True if most sampled pages carry the magnify-and-clip pattern."""
    with pymupdf.open(str(path)) as doc:
        if doc.page_count == 0:
            return False
        step = max(1, doc.page_count // sample)
        pages = list(range(0, doc.page_count, step))[:sample]
        hits = sum(1 for i in pages if _page_plan(doc, doc[i]) is not None)
        return hits >= max(2, 0.6 * len(pages))


ROOM = 400.0  # how far beyond the old page box to look for the enlarged content
PAD = 9.0


def unclip(path: str | Path) -> int:
    """Remove the leading clips and re-frame the pages around their real content, in place.
    Returns the number of pages changed (0 if the file does not have the pattern)."""
    path = Path(path)
    if not needs_unclip(path):
        return 0
    doc = pymupdf.open(str(path))
    done: set[int] = set()
    repaired: list[tuple[int, tuple[float, float, float, float]]] = []  # (page index, generous temporary box)
    for page in doc:
        plan = _page_plan(doc, page)
        box = _media_box(doc, page)
        if plan is None or box is None:
            continue
        for xref, fixed in plan:
            if xref not in done:  # a content stream can be shared between pages
                doc.update_stream(xref, fixed)
                done.add(xref)
        for key in ("CropBox", "TrimBox", "BleedBox", "ArtBox"):
            doc.xref_set_key(page.xref, key, "null")
        wide = (box[0] - ROOM, box[1] - ROOM, box[2] + ROOM, box[3] + ROOM)
        doc.xref_set_key(page.xref, "MediaBox", "[%g %g %g %g]" % wide)
        repaired.append((page.number, wide))

    # Where does the content really sit now? Measure text and images on a sample of pages and
    # frame every repaired page with the same box, so pages stay the same size.
    step = max(1, len(repaired) // 40)
    ext = [float("inf"), float("inf"), float("-inf"), float("-inf")]  # PDF coordinates
    for idx, wide in repaired[::step]:
        for b in doc[idx].get_text("blocks"):
            x0, y_top, x1, y_bot = b[0] + wide[0], wide[3] - b[1], b[2] + wide[0], wide[3] - b[3]
            ext = [min(ext[0], x0), min(ext[1], y_bot), max(ext[2], x1), max(ext[3], y_top)]
    if ext[0] == float("inf"):
        doc.close()
        return 0  # nothing measurable: leave the file as it was
    final = "[%g %g %g %g]" % (ext[0] - PAD, ext[1] - PAD, ext[2] + PAD, ext[3] + PAD)
    for idx, _wide in repaired:
        doc.xref_set_key(doc[idx].xref, "MediaBox", final)
    tmp = path.with_suffix(".repaired.pdf")
    doc.save(str(tmp), garbage=1, deflate=True)
    doc.close()
    tmp.replace(path)
    return len(repaired)
