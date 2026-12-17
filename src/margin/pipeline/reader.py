"""The Reader: a chapter as the book wrote it, cut into sittings, with stops to answer.

A chapter's page Markdown becomes numbered **blocks** (one paragraph, heading, equation, table
or figure of the book each), grouped into **units** of one sitting. The text shown to the
learner is those blocks and nothing else: the model that lays a unit out only *labels* blocks
(filler to fold away, asides) and places **stops** between them. It never emits a sentence of
the reading, so the text is the author's by construction.

A stop is a verified problem (role `reader`) placed after a block:

  recall   on what the blocks just read established
  predict  before the book states a result it has set up; the blocks that state it stay hidden
           until the learner has answered
  example  after a worked example of the book, read in full: one new problem of the same
           structure, answered whole; its solution is the full working, step by step

Units laid out before December 2026 may hold a `ladder` stop (a faded sequence: problems in
which more and more of the working was left to the learner, each asked step a problem of its
own). None is written any more; those in units already read are still shown (api/reader.py).
One in a unit not read yet, none of whose steps has been answered, is replaced by one whole
problem when the prepare job reaches the unit (`swap_ladders`), the unit's other stops kept.

Each concept of the chapter is anchored to the block that introduces it (from its citations).

Steps are idempotent: units exist or not, and a unit is laid out (`status = 'ready'`) or not.
"""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import notes as note_mod
from ..ingest import pdf as pdf_mod
from ..ingest import transcribe as tr
from ..ingest.chunk import _EXERCISE_HEAD, _HEADING, _blocks
from ..util import jdump, jload, markdown_problem, now_iso
from . import prompts, verify

TARGET_WORDS = 1800  # a sitting of reading: about ten minutes before its stops
MAX_WORDS = 2600
MIN_WORDS = 300
MAX_CUT_SHARE = 0.4  # more than this marked as filler means the editor misread its job
MAX_REVEAL = 14  # blocks a stop may keep hidden
MAX_EXAMPLES = 2  # worked examples per unit followed by a problem
READING_WPM = 180.0
STOP_MINUTES = 1.0

_FIGURE = re.compile(r"^\[(Figure|Fig\.)\s*([0-9A-Z]+(?:[.\-][0-9]+)*)\s*[:.]?\s*", re.I)
_NOTE = re.compile(r"^>\s*(\*\*)?(Note|Footnote)\b", re.I)


# ---------------------------------------------------------------------- text -> blocks -> units


def block_type(md: str) -> str:
    s = md.lstrip()
    if _HEADING.match(s.splitlines()[0]):
        return "heading"
    if _FIGURE.match(s):
        return "figure"
    if s.startswith("$$"):
        return "math"
    if s.startswith("|"):
        return "table"
    if s.startswith(">"):
        return "quote"
    if re.match(r"^([-*+]|\d+[.)])\s", s):
        return "list"
    return "para"


def split_blocks(pages: list[tuple[int, str]], exercises: bool = True) -> list[dict]:
    """[(page_no, markdown)] of one chapter -> blocks {type, md, page, level?}, without the
    end-of-chapter exercises (they belong to the unseen tests; `exercises` False keeps them: a web
    page's "Exercises" are part of what is read)."""
    out: list[dict] = []
    exercise_level = 0
    for ps, _pe, text in _blocks(pages):
        lines = text.splitlines()
        m = _HEADING.match(lines[0])
        parts = [(lines[0], True)] + ([("\n".join(lines[1:]), False)] if "\n".join(lines[1:]).strip() else []) if m else [(text, False)]
        for md, is_head in parts:
            if is_head:
                level = len(m.group(1))
                bare = re.sub(r"^[\d.\s]+", "", m.group(2).strip())
                if exercises and _EXERCISE_HEAD.match(bare):
                    exercise_level = level
                elif exercise_level and level < min(exercise_level, 2):
                    exercise_level = 0  # exercise sets have numbered sub-headings of their own: only a new chapter-level heading ends them
                if not exercise_level:
                    out.append({"type": "heading", "md": m.group(2).strip(), "page": ps, "level": level})
            elif not exercise_level:
                b = {"type": block_type(md), "md": md.strip("\n"), "page": ps}
                if b["type"] == "quote" and _NOTE.match(md.lstrip()):
                    b["role"] = "aside"
                out.append(b)
    return out


def words(b: dict) -> int:
    return 0 if b.get("role") == "described" else len(b["md"].split())


@dataclass
class UnitDraft:
    title: str
    blocks: list[dict] = field(default_factory=list)

    @property
    def n_words(self) -> int:
        return sum(words(b) for b in self.blocks)


def make_units(blocks: list[dict], chapter_title: str) -> list[UnitDraft]:
    """Group blocks into sittings: a numbered section each, split at its subsections when it
    is long and joined to its neighbour when it is a few lines."""
    # 1. Sections: a new one at every heading of level 1 or 2.
    sections: list[list[dict]] = []
    for b in blocks:
        if not sections or (b["type"] == "heading" and b["level"] <= 2):
            sections.append([])
        sections[-1].append(b)

    def title_of(bs: list[dict], parent: str | None = None) -> str:
        head = next((b for b in bs[:1] if b["type"] == "heading"), None)
        if head is None:
            return parent or chapter_title
        return f"{parent}: {head['md']}" if parent and head["level"] > 2 else head["md"]

    # 2. Long sections are split at subsection headings, and a subsection that is itself too
    #    long between paragraphs.
    def pack(segments: list[list[dict]], limit: float) -> list[list[dict]]:
        parts: list[list[dict]] = []
        cur: list[dict] = []
        size = 0
        for seg in segments:
            w = sum(words(b) for b in seg)
            if cur and size >= MIN_WORDS and size + w > limit:
                parts.append(cur)
                cur, size = [], 0
            cur = cur + seg
            size += w
        if cur:
            parts.append(cur)
        return parts

    units: list[UnitDraft] = []
    for sec in sections:
        if sum(words(b) for b in sec) <= MAX_WORDS:
            units.append(UnitDraft(title_of(sec), sec))
            continue
        parent = title_of(sec)
        subs: list[list[dict]] = []
        for b in sec:
            if not subs or b["type"] == "heading":
                subs.append([])
            subs[-1].append(b)
        seen: dict[str, int] = {}
        for part in pack(subs, TARGET_WORDS * 1.2):
            pieces = [part] if sum(words(b) for b in part) <= MAX_WORDS else pack([[b] for b in part], TARGET_WORDS)
            for piece in pieces:
                title = title_of(piece, parent)
                seen[title] = seen.get(title, 0) + 1
                units.append(UnitDraft(title if seen[title] == 1 else f"{title} (part {seen[title]})", piece))

    # 3. A unit of a few lines joins the next one (the last joins the one before).
    merged: list[UnitDraft] = []
    carry: UnitDraft | None = None
    for u in units:
        if carry is not None:
            u = UnitDraft(carry.title if carry.blocks[0]["type"] == "heading" else u.title, carry.blocks + u.blocks)
            carry = None
        if u.n_words < MIN_WORDS:
            carry = u
        else:
            merged.append(u)
    if carry is not None:
        if merged:
            merged[-1].blocks += carry.blocks
        else:
            merged.append(carry)
    titles: dict[str, int] = {}
    for u in merged:
        titles[u.title] = titles.get(u.title, 0) + 1
        if titles[u.title] > 1:
            u.title = f"{u.title} (part {titles[u.title]})"
        for i, b in enumerate(u.blocks):
            b["i"] = i
    return [u for u in merged if u.blocks]


# ---------------------------------------------------------------------- figures


def locate_figure(page, label: str) -> list[float] | None:
    """Where on a PDF page the figure with this label ("Figure 3.4") is drawn: the caption
    together with the nearest drawing or image. Returns [x0, y0, x1, y1] in page points.
    The text may begin a paragraph with the label too ("Figure 3.4 shows ..."): a block whose
    label is followed by a capital (a title) is taken for the caption before one followed by a
    word in lower case, and each is tried until one has a drawing beside it."""
    import pymupdf

    pat = re.compile(r"^\s*" + re.escape(label).replace(r"\ ", r"\s+") + r"(?![\d.])", re.I)
    caps = [(b[4] or "", pymupdf.Rect(b[:4])) for b in page.get_text("blocks") if pat.match(b[4] or "")]
    if not caps:
        return None
    caps.sort(key=lambda c: pat.sub("", c[0], count=1).lstrip(" :.\u2002\u2003\t")[:1].islower())
    area = page.rect.width * page.rect.height
    rects = []
    try:
        rects += [pymupdf.Rect(r) for r in page.cluster_drawings()]
    except Exception:  # an odd drawing must not cost the figure its caption
        pass
    for img in page.get_images(full=True):
        try:
            rects.append(pymupdf.Rect(page.get_image_bbox(img)))
        except Exception:
            continue
    for _text, cap in caps:
        best, best_gap = None, 80.0
        for r in rects:
            if r.width < 40 or r.height < 40 or r.width * r.height > 0.9 * area:
                continue
            gap = r.y0 - cap.y1 if r.y0 >= cap.y0 - 4 else cap.y0 - r.y1
            if r.contains(cap):
                gap = 0.0
            if -4 <= gap < best_gap:
                best, best_gap = r, gap
        if best is not None:
            clip = (best | cap) + (-6, -6, 6, 6)
            clip &= page.rect
            return [round(v, 1) for v in clip]
    return None


def _shingles(text: str) -> set[str]:
    """Runs of three words, mathematics and markup aside: enough to tell whose words a passage is."""
    text = re.sub(r"\$\$.*?\$\$|\$[^$]*\$", " ", (text or "").replace("-\n", ""), flags=re.S)
    ws = re.findall(r"[a-z]{2,}", text.lower())
    return {" ".join(ws[i : i + 3]) for i in range(len(ws) - 2)}


def _share(part: set[str], whole: set[str]) -> float:
    return len(part & whole) / len(part) if part else 0.0


def attach_figures(source_path: str, blocks: list[dict]) -> None:
    """Give every figure block of a PDF its place on the page, so the app can show the book's
    own drawing. A figure that cannot be found keeps its description as text."""
    figs = [b for b in blocks if b["type"] == "figure"]
    if not figs or not Path(source_path).exists():
        return
    with pdf_mod.open_pdf(source_path) as doc:
        for b in figs:
            _attach(doc, b)
        mark_described(doc, blocks)


def _attach(doc, b: dict) -> bool:
    """Find a figure block's drawing on its page or a page beside it. True when found."""
    m = _FIGURE.match(b["md"].lstrip())
    if not m:
        return False
    label = f"Figure {m.group(2)}"
    b["label"] = label
    for pno in (b["page"], b["page"] + 1, b["page"] - 1):
        if 1 <= pno <= doc.page_count:
            clip = locate_figure(doc[pno - 1], label)
            if clip:
                b["figure"] = {"page": pno, "clip": clip}
                return True
    return False


def mark_described(doc, blocks: list[dict]) -> int:
    """The transcription follows a figure with a description of it in words. Next to the drawing
    itself that is redundant, and it is the transcriber's prose, not the book's. So when the
    drawing was found, the paragraphs after it that are not on the page (the description), or
    that lie inside the drawing's own box (the caption text, already in the picture), get the
    role `described`: kept in place, so block numbers never move, and not shown. "On the page"
    is the drawing's page and the paragraph's own, each with the pages either side: the book's
    next paragraph may be printed a page or two after the figure."""
    import pymupdf

    texts: dict[int, set[str]] = {}

    def near(*pages: int) -> set[str]:
        out: set[str] = set()
        for q in {q for p in pages for q in (p - 1, p, p + 1) if 1 <= q <= doc.page_count}:
            if q not in texts:
                texts[q] = _shingles(doc[q - 1].get_text("text"))
            out |= texts[q]
        return out

    want: set[int] = set()
    for at, b in enumerate(blocks):
        if b["type"] != "figure" or "figure" not in b:
            continue
        pno = b["figure"]["page"]
        in_box = _shingles(doc[pno - 1].get_text("text", clip=pymupdf.Rect(b["figure"]["clip"])))
        for k in range(at + 1, min(at + 5, len(blocks))):
            nxt = blocks[k]
            sh = _shingles(nxt["md"])
            if nxt["type"] not in ("para", "list") or len(sh) < 4 or not (_share(sh, near(pno, nxt.get("page") or pno)) < 0.5 or _share(sh, in_box) > 0.6):
                break
            want.add(k)
    # Set where wanted, and given back where an earlier, narrower test took the book's own
    # paragraph (printed a page after the figure) for a description.
    n = 0
    for k, b in enumerate(blocks):
        if k in want and b.get("role") != "described":
            b["role"] = "described"
            n += 1
        elif k not in want and b.get("role") == "described":
            del b["role"]
            n += 1
    return n


def mark_described_in_units(db, chapter_id: int) -> None:
    """Units written before figure descriptions were hidden, or before a caption could be told
    from a paragraph that begins with the figure's label: locate every figure again (one placed
    by the older rule may hold the paragraph and the drawing beside it instead of its own: the
    next figure's caption box carried over from the page before), and mark the descriptions,
    once, in place (block numbers never move). A figure not found now keeps the place it had."""
    key = f"reader:described:{chapter_id}"
    if db.kv_get(key) == 3:
        return
    book = db.one("SELECT b.* FROM books b JOIN chapters c ON c.book_id = b.id WHERE c.id = ?", [chapter_id])
    if book["format"] != "pdf" or not Path(book["source_path"]).exists():
        return
    with pdf_mod.open_pdf(book["source_path"]) as doc:
        for u in db.all("SELECT id, blocks FROM reader_units WHERE chapter_id = ?", [chapter_id]):
            blocks = jload(u["blocks"], [])
            moved = 0
            for b in blocks:
                if b["type"] == "figure" and b.get("page"):
                    was = b.get("figure")
                    moved += _attach(doc, b) and b["figure"] != was
            if mark_described(doc, blocks) or moved:
                db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [jdump(blocks), u["id"]])
    db.kv_set(key, 3)


def figures_ahead(db, unit, blocks: list[dict], hidden: set[int]) -> list[dict]:
    """A figure the text names ("as Figure 11.5 shows") whose drawing the book printed further
    on, past the end of this unit (figures float to the top of the next page, often past a
    section's end): shown after the first block that names it as well as in its own place.
    [{after_block, unit_id, block}], `block` the figure block as stored in its own unit. Only a
    figure of the same chapter not yet shown in this unit or one before it, and never one a
    predict stop of its own unit holds back (whether answered or not)."""
    from . import bookfig

    first: dict[str, int] = {}
    for b in blocks:
        if b["i"] in hidden or b["type"] in ("figure", "heading") or (b.get("role") or "body") != "body":
            continue
        for k in bookfig.named(b.get("md") or ""):
            first.setdefault(k, b["i"])
    own = {bookfig.label_key(b.get("label")) for b in blocks if b["type"] == "figure"}
    first = {k: i for k, i in first.items() if k not in own}
    if not first:
        return []
    out: list[dict] = []
    for r in db.all("SELECT id, ord, blocks FROM reader_units WHERE chapter_id = ? AND id != ? ORDER BY ord", [unit["chapter_id"], unit["id"]]):
        figs = [b for b in jload(r["blocks"], []) if b["type"] == "figure" and bookfig.label_key(b.get("label")) in first]
        if not figs:
            continue
        if r["ord"] < unit["ord"]:  # shown already, in a section before this one
            for b in figs:
                first.pop(bookfig.label_key(b.get("label")), None)
            continue
        held = {
            i
            for s in db.all("SELECT after_block, reveal_to FROM reader_stops WHERE unit_id = ? AND reveal_to IS NOT NULL", [r["id"]])
            for i in range(s["after_block"] + 1, s["reveal_to"] + 1)
        }
        for b in figs:
            k = bookfig.label_key(b.get("label"))
            if k in first:
                at = first.pop(k)
                if b["i"] not in held:
                    out.append({"after_block": at, "unit_id": r["id"], "block": b})
        if not first:
            break
    return sorted(out, key=lambda f: f["after_block"])


def render_clip_png(path: str | Path, page_no: int, clip: list[float], zoom: float = 2.2) -> bytes:
    import pymupdf

    with pdf_mod.open_pdf(path) as doc:
        if not 1 <= page_no <= doc.page_count:
            raise IndexError(page_no)
        pix = doc[page_no - 1].get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=pymupdf.Rect(clip), alpha=False)
        return pix.tobytes("png")


# ---------------------------------------------------------------------- concepts -> blocks


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def anchor_nodes(db, chapter_id: int, units: list[tuple[int, list[dict]]]) -> dict[int, tuple[int, int]]:
    """{node_id: (unit_id, block index)}: the block after which a concept has been introduced,
    found from its citations (the quote in the text, else the cited page)."""
    out: dict[int, tuple[int, int]] = {}
    if not units:
        return out
    normed = [(uid, [_norm(b["md"]) for b in bs], bs) for uid, bs in units]
    nodes = db.all("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [chapter_id])
    last = (units[0][0], 0)
    for n in nodes:
        cites = db.all(
            "SELECT nc.quote, c.page_start, c.page_end FROM node_citations nc JOIN chunks c ON c.id = nc.chunk_id WHERE nc.node_id = ? ORDER BY c.ord", [n["id"]]
        )
        hits: list[tuple[int, int, int]] = []  # (unit position, unit id, block)
        for c in cites:
            q = _norm(c["quote"])
            found = None
            for pos, (uid, texts, _bs) in enumerate(normed):
                for i, t in enumerate(texts):
                    if q and (q in t or (len(q) > 50 and q[:50] in t)):
                        found = (pos, uid, i)
                        break
                if found:
                    break
            if found is None:
                for pos, (uid, _t, bs) in enumerate(normed):
                    on_page = [b["i"] for b in bs if c["page_start"] is not None and c["page_start"] <= b["page"] <= (c["page_end"] or c["page_start"])]
                    if on_page:
                        found = (pos, uid, on_page[-1])
                        break
            if found:
                hits.append(found)
        if hits:
            pos, uid, _ = min(hits)
            last = (uid, max(i for p, _u, i in hits if p == pos))
        # A concept whose citation cannot be placed sits with the concept before it.
        out[n["id"]] = last
    return out


# ---------------------------------------------------------------------- building units


def chapter_pages(db, ch) -> list[tuple[int, str]]:
    rows = db.all("SELECT page_no, markdown FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no", [ch["book_id"], ch["page_start"], ch["page_end"]])
    return [(r["page_no"], r["markdown"] or "") for r in rows]


def write_units(db, chapter_id: int) -> int:
    """(Re)write a chapter's units from its page Markdown. No model call. Units the learner has
    read or opened, or that are already laid out, are never rewritten: returns 0 then."""
    ch = db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
    book = db.one("SELECT * FROM books WHERE id = ?", [ch["book_id"]])
    if not fresh_chapter(db, chapter_id):
        return 0
    if book["format"] == "web":
        units = web_units(db, ch)
    else:
        blocks = split_blocks(chapter_pages(db, ch))
        if book["format"] == "pdf":
            attach_figures(book["source_path"], blocks)
        units = make_units(blocks, ch["title"])
    with db.tx() as con:
        con.execute("DELETE FROM reader_units WHERE chapter_id = ?", [chapter_id])
        ids = []
        for ord_, u in enumerate(units):
            cur = con.execute(
                "INSERT INTO reader_units (book_id, chapter_id, ord, title, page_start, page_end, n_words, blocks, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'text', ?)",
                [book["id"], chapter_id, ord_, u.title, u.blocks[0]["page"], u.blocks[-1]["page"], u.n_words, jdump(u.blocks), now_iso()],
            )
            ids.append(cur.lastrowid)
    anchors = anchor_nodes(db, chapter_id, list(zip(ids, [u.blocks for u in units])))
    with db.tx() as con:
        for nid, (uid, i) in anchors.items():
            con.execute("INSERT OR REPLACE INTO reader_anchors (node_id, unit_id, after_block) VALUES (?, ?, ?)", [nid, uid, i])
    if db.val("SELECT 1 FROM passages WHERE book_id = ? AND unit_id IS NULL UNION ALL SELECT 1 FROM notes WHERE book_id = ? AND unit_id IS NULL LIMIT 1", [book["id"]] * 2):
        from .. import anchors as passage_anchors

        passage_anchors.replace_unplaced(db, book["id"])  # passages and notes waiting for the book's text (or left by the units just replaced)
    return len(units)


def web_blocks(pages: list[tuple[int, str]]) -> list[dict]:
    """A web book's blocks: as any book's, with each image (ingest/web.to_markdown) a figure whose
    picture is a file in the book's folder."""
    from ..ingest.web import image_block

    out = split_blocks(pages, exercises=False)
    for b in out:
        img = image_block(b["md"]) if b["type"] == "para" else None
        if img:
            b.update(type="figure", md=img[0], figure={"file": img[1]})
    return out


def web_units(db, ch) -> list[UnitDraft]:
    """A web book's chapter (a post, a tab of a wiki page) in units: its text cut at its headings
    as any book's is, then its comments as a last unit of their own (ingest/web.py)."""
    rows = db.all(
        "SELECT page_no, markdown, source FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no", [ch["book_id"], ch["page_start"], ch["page_end"]]
    )
    body = [(r["page_no"], r["markdown"] or "") for r in rows if r["source"] != "web-comments"]
    units = make_units(web_blocks(body), ch["title"]) if body else []
    for r in rows:
        if r["source"] == "web-comments":
            blocks = web_blocks([(r["page_no"], r["markdown"] or "")])
            for i, b in enumerate(blocks):
                b["i"] = i
            if blocks:
                units.append(UnitDraft("Comments", blocks))
    return units


def fresh_chapter(db, chapter_id: int) -> bool:
    """None of the chapter's units has been laid out, read or opened: they may still be rewritten."""
    return not db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND (status = 'ready' OR read_at IS NOT NULL OR opened_at IS NOT NULL)", [chapter_id], 0)


def ensure_units(db, chapter_id: int) -> bool:
    """Units for a chapter whose pages have Markdown, written on the spot if there are none
    (and anchors for concepts added since). True when the chapter can be read."""
    if db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ?", [chapter_id], 0) == 0:
        if db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ?", [chapter_id], 0) == 0:
            return False
        return write_units(db, chapter_id) > 0
    mark_described_in_units(db, chapter_id)
    missing = db.val(
        "SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = ? AND n.status = 'active' AND NOT EXISTS (SELECT 1 FROM reader_anchors a WHERE a.node_id = n.id)", [chapter_id], 0
    )
    if missing:
        rows = db.all("SELECT id, blocks FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])
        anchors = anchor_nodes(db, chapter_id, [(r["id"], jload(r["blocks"], [])) for r in rows])
        with db.tx() as con:
            for nid, (uid, i) in anchors.items():
                con.execute("INSERT OR IGNORE INTO reader_anchors (node_id, unit_id, after_block) VALUES (?, ?, ?)", [nid, uid, i])
    return True


async def retranscribe_local_pages(b, chapter_id: int) -> int:
    """Pages that were only cleaned locally read badly (no typeset mathematics, footnote marks
    glued to words, captions cut in two): have the model transcribe them before the chapter is
    laid out for reading. The chapter's chunks, and so every citation, stay as they are."""
    ch = b.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
    book = b.db.one("SELECT * FROM books WHERE id = ?", [ch["book_id"]])
    if book["format"] != "pdf" or b.s.transcribe == "none" or not Path(book["source_path"]).exists():
        return 0
    pages = [
        r["page_no"]
        for r in b.db.all("SELECT page_no FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? AND source = 'local' ORDER BY page_no", [book["id"], ch["page_start"], ch["page_end"]])
    ]
    batches: list[list[int]] = []
    for p in pages:
        if batches and len(batches[-1]) < tr.BATCH and batches[-1][-1] == p - 1:
            batches[-1].append(p)
        else:
            batches.append([p])
    done = 0

    async def do(batch: list[int]) -> None:
        nonlocal done
        try:
            got = await tr.transcribe_pages(b.llm, book["source_path"], batch, job_id=b.job_id)
        except ValueError as e:
            b.ctx.log(f"pages {batch}: transcription for the reader came back malformed ({e}); keeping the local text")
            return
        for p in batch:
            if got.get(p) and got[p].markdown:
                b._save_page(book["id"], p, got[p].markdown, "model")
                note_mod.flag_typos(b.db, book["id"], p, got[p].typos)
                done += 1

    await asyncio.gather(*(do(x) for x in batches))
    return done


# ---------------------------------------------------------------------- laying a unit out


def render_blocks(blocks: list[dict]) -> str:
    return "\n\n".join(f"[[block {b['i']} | {b['type']}]]\n{('#' * b['level'] + ' ') if b['type'] == 'heading' else ''}{b['md']}" for b in blocks if b.get("role") != "described")


def stop_budget(n_words: int, n_concepts: int = 1) -> tuple[int, int]:
    """The fewest and the most stops asked of a section. None are required of a short section
    (under 600 words) or of one that introduces no concept: a stop is placed where there is
    something worth asking, never only so that the section has one."""
    lo = min(4, n_words // 600) if n_concepts else 0
    return lo, max(2, min(8, n_words // 280))


def stops_wanted(lo: int, hi: int) -> str:
    """The READER_TASK's count of stops, in words."""
    return f"between {lo} and {hi} stops" if lo else f"at most {hi} stops"


def clean_layout(out: dict, blocks: list[dict], protected: set[int]) -> tuple[set[int], set[int], list[dict], list[dict], list[str]]:
    """Hold the editor's labels and stops to the rules. Returns (cut, asides, stops, examples, notes).
    `protected` are blocks that may not be cut (they hold a concept's citation)."""
    n = len(blocks)
    notes: list[str] = []
    typ = {b["i"]: b["type"] for b in blocks}
    keepable = {"para", "quote", "list", "table"}
    cut = {i for i in out.get("cut") or [] if isinstance(i, int) and 0 <= i < n and typ[i] in keepable and i not in protected}
    asides = {i for i in out.get("asides") or [] if isinstance(i, int) and 0 <= i < n and typ[i] in keepable} - cut
    total = sum(words(b) for b in blocks) or 1
    if sum(words(blocks[i]) for i in cut) > MAX_CUT_SHARE * total:
        notes.append(f"the editor marked more than {int(MAX_CUT_SHARE * 100)}% of the text as filler; nothing was cut")
        cut = set()
    examples: list[dict] = []
    for e in sorted(out.get("examples") or [], key=lambda e: e.get("from_block") if isinstance(e.get("from_block"), int) else 0):
        lo, hi = e.get("from_block"), e.get("to_block")
        if not (isinstance(lo, int) and isinstance(hi, int) and 0 <= lo <= hi < n) or (examples and lo <= examples[-1]["to_block"]):
            notes.append(f"a worked example was dropped: blocks {lo} to {hi} are not a passage of this section")
            continue
        examples.append({"from_block": lo, "to_block": hi, "concept": e.get("concept")})
        cut -= set(range(lo, hi + 1))
        asides -= set(range(lo, hi + 1))  # a worked example is read in full, never folded
    examples = examples[:MAX_EXAMPLES]
    stops: list[dict] = []
    taken: list[tuple[int, int]] = []
    for s in sorted(out.get("stops") or [], key=lambda s: (s.get("after_block") if isinstance(s.get("after_block"), int) else 0)):
        kind, a, r = s.get("kind"), s.get("after_block"), s.get("reveal_to")
        if kind not in ("recall", "predict") or not isinstance(a, int) or not 0 <= a < n:
            notes.append(f"a stop was dropped: no such block ({a})")
            continue
        if kind == "recall":
            r = None
        else:
            if not isinstance(r, int) or not a < r < n or r - a > MAX_REVEAL:
                notes.append(f"the {kind} stop after block {a} was dropped: it must hide between 1 and {MAX_REVEAL} blocks that follow it")
                continue
            if any(typ[i] == "heading" and blocks[i]["level"] <= 2 for i in range(a + 1, r + 1)):
                notes.append(f"the {kind} stop after block {a} was dropped: it hides a section heading")
                continue
        if any(e["from_block"] <= a < e["to_block"] or (r is not None and a < e["from_block"] <= r) for e in examples):
            notes.append(f"the {kind} stop after block {a} was dropped: it falls inside a worked example")
            continue
        if any(lo <= a < hi for lo, hi in taken) or (r is not None and any(a < lo <= r for lo, _hi in taken)):
            notes.append(f"the {kind} stop after block {a} was dropped: it falls inside what another stop hides")
            continue
        if r is not None:
            taken.append((a + 1, r))
            cut -= set(range(a + 1, r + 1))
            asides -= set(range(a + 1, r + 1))
        stops.append({"kind": kind, "after_block": a, "reveal_to": r, "concept": s.get("concept"), "problem": s.get("problem") or {}})
    return cut, asides, stops, examples, notes


def clean_mistakes(p: dict, facts: dict) -> list[dict]:
    """The wrong answers the author expects, each with why it is wrong. Shown only to a learner
    who gave exactly that answer."""
    out = []
    for m in p.get("mistakes") or []:
        why = (m.get("why_md") or "").strip()
        if not why or markdown_problem(why):
            continue
        if p.get("kind") == "choice":
            k = m.get("option")
            if isinstance(k, int) and 0 <= k < len(p.get("options_md") or []) and k != facts.get("correct_index"):
                out.append({"option": k, "why_md": why})
        elif p.get("kind") == "numeric":
            v = m.get("value")
            exact = facts.get("exact")
            if isinstance(v, (int, float)) and exact is not None and not verify.answers_match(float(v), float(exact)):
                out.append({"value": float(v), "why_md": why})
    return out


async def layout_unit(b, unit_id: int, system: str, chunk_text: dict[int, str]) -> dict:
    """Have the editor label one unit's blocks and place its stops; verify every stop's
    problem; store what passed. Idempotent: a unit that is `ready` is left alone."""
    from .build import _insert_item, _problem_payload

    u = b.db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
    if u is None or u["status"] == "ready":
        return {"skipped": True}
    blocks = jload(u["blocks"], [])
    anchored = b.db.all("SELECT n.*, a.after_block FROM reader_anchors a JOIN nodes n ON n.id = a.node_id WHERE a.unit_id = ? AND n.status = 'active' ORDER BY a.after_block, n.ord", [unit_id])
    by_key = {n["key"]: n for n in anchored}
    lo, hi = stop_budget(u["n_words"] or 0, len(anchored))
    task = prompts.READER_TASK.format(
        title=u["title"],
        blocks=render_blocks(blocks),
        concepts="\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}" for n in anchored) or "none",
        n_stops=stops_wanted(lo, hi),
        max_reveal=MAX_REVEAL,
        reader_rules=prompts.READER_PROBLEM_RULES,
        code_rules=prompts.CODE_RULES,
        problem_fields=prompts.PROBLEM_FIELDS,
    )
    out = await b.llm.structured("smith", system, task, prompts.READER_SCHEMA, job_id=b.job_id)
    protected = {n["after_block"] for n in anchored}
    cut, asides, stops, examples, notes = clean_layout(out, blocks, protected)
    from .bookfig import BookFigures

    figs = BookFigures(b.db, u["book_id"], u["chapter_id"])
    # After each worked example, one problem of the same structure, verified with the stops.
    made = [s for s in await asyncio.gather(*(write_example(b, blocks, e, by_key.get(e.get("concept") or ""), system) for e in examples)) if s]
    stops = stops + made

    problems = [dict(s["problem"]) for s in stops]
    locals_ = await verify_stops(b, unit_id, blocks, cut, stops, problems, figs, system, chunk_text)

    for blk in blocks:
        if blk["i"] in cut:
            blk["role"] = "cut"
        elif blk["i"] in asides:
            blk["role"] = "aside"
    ch = b.db.one("SELECT * FROM chapters WHERE id = ?", [u["chapter_id"]])
    n_ok = 0
    with b.db.tx() as con:
        con.execute("DELETE FROM reader_stops WHERE unit_id = ?", [unit_id])
        for k, (s, p, (rep, facts)) in enumerate(zip(stops, problems, locals_)):
            node = by_key.get(s.get("concept") or "")
            payload = {**_problem_payload(p, facts), "mistakes": clean_mistakes(p, facts), "stop": s["kind"]}
            if s["kind"] == "predict":
                payload["solution_md"] = ""  # the book's own hidden blocks are the solution
            difficulty = 0.0 if s["kind"] == "example" else -0.5
            item_id = _insert_item(con, node, "reader", p.get("kind", "numeric"), "generated", 0, rep.ok, payload, facts.get("exact"), facts.get("correct_index"), rep.as_json(), chapter=ch, difficulty=difficulty)
            if rep.ok:
                n_ok += 1
                con.execute(
                    "INSERT INTO reader_stops (unit_id, ord, kind, after_block, reveal_to, item_id, node_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [unit_id, k, s["kind"], s["after_block"], s["reveal_to"], item_id, node["id"] if node is not None else None],
                )
        con.execute("UPDATE reader_units SET blocks = ?, status = 'ready' WHERE id = ?", [jdump(blocks), unit_id])
    for note in notes:
        b.ctx.log(f"{u['title']}: {note}")
    return {"stops": n_ok, "rejected": len(stops) - n_ok, "cut": len(cut), "examples": len(made)}


async def verify_stops(b, unit_id: int, blocks: list[dict], cut: set[int], stops: list[dict], problems: list[dict], figs, system: str, chunk_text: dict[int, str]) -> list:
    """Verify stops' problems: the author's code locally, then a blind solver who has read exactly
    what the learner has read when the stop comes (and, for a hidden passage, nothing of it). A
    figure of the book the question names is shown with it unless the learner has just read past
    it in this unit (bookfig.py). Returns (report, facts) for each, in order."""
    locals_ = list(await asyncio.gather(*(verify.verify_local(p, figs, (unit_id, s["after_block"])) for s, p in zip(stops, problems))))

    def as_read(s: dict, p: dict) -> dict:
        passage = "\n\n".join(x["md"] for x in blocks[: s["after_block"] + 1] if x["i"] not in cut and x.get("role") != "described")
        return {**p, "setup_md": f"The learner has just read this passage of the textbook:\n\n{passage}\n\n---\n\n{p.get('setup_md') or ''}"}

    passing = [i for i, (rep, _) in enumerate(locals_) if rep.ok]
    solver_model = b.s.models["solver"]
    solved = await verify.blind_solve(b.llm, [as_read(stops[i], problems[i]) for i in passing], job_id=b.job_id, facts=[locals_[i][1] for i in passing])
    for i, sv in zip(passing, solved):
        rep, facts = locals_[i]
        verify.judge_solver(problems[i], facts.get("exact"), sv, rep, solver_model, facts)
    await verify.check_diagrams(b.llm, system, [(p, rep, facts) for p, (rep, facts) in zip(problems, locals_)], chunk_text, model=solver_model, job_id=b.job_id)
    return locals_


def ladders_to_swap(db, unit_ids: list[int]) -> list[int]:
    """Units among these, laid out and not read, that hold a faded sequence (written before
    December 2026) none of whose steps has been answered: each such sequence is to give way to
    one whole problem (swap_ladders)."""
    marks = ",".join("?" * len(unit_ids)) or "NULL"
    out = []
    for r in db.all(
        f"""SELECT u.id, s.payload FROM reader_units u JOIN reader_stops s ON s.unit_id = u.id
            WHERE u.id IN ({marks}) AND u.status = 'ready' AND u.read_at IS NULL AND s.kind = 'ladder' ORDER BY u.ord""",
        unit_ids,
    ):
        steps = [st["item_id"] for rung in (jload(r["payload"], {}) or {}).get("rungs") or [] for st in rung.get("steps") or [] if st.get("item_id") is not None]
        marks2 = ",".join("?" * len(steps)) or "NULL"
        if not db.val(f"SELECT 1 FROM attempts WHERE item_id IN ({marks2}) LIMIT 1", steps) and r["id"] not in out:
            out.append(r["id"])
    return out


async def swap_ladders(b, unit_id: int, system: str, chunk_text: dict[int, str]) -> dict:
    """Replace each unanswered faded sequence of a laid-out unit with one whole problem after its
    worked example, leaving the unit's other stops, and so what they hold back, as they are (a
    chat may already hold the unit's text). A sequence whose problem fails verification goes
    all the same: the example is then read without a problem. Safe to run again."""
    from .bookfig import BookFigures
    from .build import _insert_item, _problem_payload

    if unit_id not in ladders_to_swap(b.db, [unit_id]):
        return {"skipped": True}
    u = b.db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
    blocks = jload(u["blocks"], [])
    cut = {x["i"] for x in blocks if x.get("role") == "cut"}
    ladders = b.db.all("SELECT * FROM reader_stops WHERE unit_id = ? AND kind = 'ladder' ORDER BY ord", [unit_id])
    nodes = {r["id"]: r for r in b.db.all("SELECT * FROM nodes WHERE id IN (SELECT node_id FROM reader_stops WHERE unit_id = ?)", [unit_id])}
    examples = [{"from_block": (jload(s["payload"], {}) or {}).get("from_block", s["after_block"]), "to_block": s["after_block"]} for s in ladders]
    made = await asyncio.gather(*(write_example(b, blocks, e, nodes.get(s["node_id"]), system) for e, s in zip(examples, ladders)))
    kept = [(s, m) for s, m in zip(ladders, made) if m]
    problems = [dict(m["problem"]) for _s, m in kept]
    figs = BookFigures(b.db, u["book_id"], u["chapter_id"])
    locals_ = await verify_stops(b, unit_id, blocks, cut, [m for _s, m in kept], problems, figs, system, chunk_text)
    ch = b.db.one("SELECT * FROM chapters WHERE id = ?", [u["chapter_id"]])
    n_ok = 0
    with b.db.tx() as con:
        top = con.execute("SELECT COALESCE(MAX(ord), 0) FROM reader_stops WHERE unit_id = ?", [unit_id]).fetchone()[0]
        con.execute("DELETE FROM reader_stops WHERE unit_id = ? AND kind = 'ladder'", [unit_id])
        for k, ((s, _m), p, (rep, facts)) in enumerate(zip(kept, problems, locals_)):
            node = nodes.get(s["node_id"])
            payload = {**_problem_payload(p, facts), "mistakes": clean_mistakes(p, facts), "stop": "example"}
            item_id = _insert_item(con, node, "reader", p.get("kind", "numeric"), "generated", 0, rep.ok, payload, facts.get("exact"), facts.get("correct_index"), rep.as_json(), chapter=ch, difficulty=0.0)
            if rep.ok:
                n_ok += 1
                con.execute(
                    "INSERT INTO reader_stops (unit_id, ord, kind, after_block, reveal_to, item_id, node_id) VALUES (?, ?, 'example', ?, NULL, ?, ?)",
                    [unit_id, top + 1 + k, s["after_block"], item_id, s["node_id"]],
                )
    b.ctx.log(f"{u['title']}: {len(ladders)} faded sequence(s) replaced by {n_ok} whole problem(s)")
    return {"ladders": len(ladders), "examples": n_ok}


async def write_example(b, blocks: list[dict], example: dict, node, system: str) -> dict | None:
    """One problem modelled on a worked example of the book, posed whole, as a stop after the
    example. Verified with the unit's other stops (layout_unit): its solver has read the section
    up to the end of the example."""
    text = "\n\n".join(x["md"] for x in blocks[example["from_block"] : example["to_block"] + 1])
    task = prompts.EXAMPLE_TASK.format(
        example=text,
        concept=f"{node['name']}. {node['description']}" if node is not None else "not one of the listed components",
        code_rules=prompts.CODE_RULES,
        problem_fields=prompts.PROBLEM_FIELDS,
    )
    try:
        p = await b.llm.structured("smith", system, task, prompts.READER_PROBLEM_SCHEMA, job_id=b.job_id)
    except ValueError as e:
        b.ctx.log(f"a problem after a worked example came back malformed ({e}); the example is shown without one")
        return None
    return {"kind": "example", "after_block": example["to_block"], "reveal_to": None, "concept": node["key"] if node is not None else None, "problem": p}


async def prepare_units(b, chapter_id: int) -> bool:
    """A chapter cut into units, ready to be laid out: its pages that were only cleaned locally
    transcribed by the model first (once, while none of its units has been laid out, read or
    opened; its chunks and citations stay as they are), then the units written. Safe to run again.
    True when the chapter has units."""
    ch = b.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
    if b.db.val("SELECT COUNT(*) FROM chunks WHERE chapter_id = ?", [chapter_id], 0) == 0:
        return False
    if fresh_chapter(b.db, chapter_id) and not b.db.kv_get(f"reader:text:{chapter_id}"):
        n = await retranscribe_local_pages(b, chapter_id)
        if n:
            b.ctx.log(f"{ch['title']}: {n} page(s) transcribed again for reading")
        write_units(b.db, chapter_id)
        b.db.kv_set(f"reader:text:{chapter_id}", 1)
    return ensure_units(b.db, chapter_id)


async def layout_units(b, chapter_id: int, unit_ids: list[int]) -> dict:
    """Lay these units of one chapter out with their stops (those not laid out or read yet)."""
    marks = ",".join("?" * len(unit_ids)) or "NULL"
    todo = [r["id"] for r in b.db.all(f"SELECT id FROM reader_units WHERE chapter_id = ? AND id IN ({marks}) AND status = 'text' AND read_at IS NULL ORDER BY ord", [chapter_id, *unit_ids])]
    swaps = ladders_to_swap(b.db, [r["id"] for r in b.db.all(f"SELECT id FROM reader_units WHERE chapter_id = ? AND id IN ({marks})", [chapter_id, *unit_ids])])
    totals = {"units": 0, "stops": 0}
    if not todo and not swaps:
        return totals
    ch = b.db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id])
    _ch, _book, system, chunk_text = b.chapter_context(chapter_id)
    for uid in swaps:
        try:
            await swap_ladders(b, uid, system, chunk_text)
        except (ValueError, KeyError, TypeError) as e:  # the faded sequence stays until the next run
            b.ctx.log(f"unit {uid}: replacing its faded sequence failed ({type(e).__name__}: {e})")
    if not todo:
        return totals
    b.ctx.stage(f"laying out the reading: {ch['title']}", len(todo))

    async def one(uid: int) -> None:
        try:
            r = await layout_unit(b, uid, system, chunk_text)
            if not r.get("skipped"):
                totals["units"] += 1
                totals["stops"] += r["stops"]
        except (ValueError, KeyError, TypeError) as e:  # a malformed layout leaves the unit readable as plain text
            b.ctx.log(f"unit {uid}: layout failed ({type(e).__name__}: {e}); it stays plain text until the next run")
        finally:
            b.ctx.tick(1)

    await one(todo[0])  # the first call warms the prompt cache for the rest
    await asyncio.gather(*(one(uid) for uid in todo[1:]))
    b.ctx.log(f"{ch['title']}: {totals['units']} reading unit(s) laid out, {totals['stops']} stop(s) verified")
    return totals


def unit_minutes(n_words: int, n_stops: int) -> float:
    return round(n_words / READING_WPM + n_stops * STOP_MINUTES, 1)


__all__: list[Any] = ["prepare_units", "layout_units", "ensure_units", "write_units", "layout_unit", "unit_minutes", "render_clip_png"]
