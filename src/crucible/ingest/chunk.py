"""Chapter Markdown -> subsection-level chunks with page anchors.

Chunks are what citations point at, so they are small enough to quote from and carry the
page range they came from.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

MAX_CHARS = 1800
_HEADING = re.compile(r"^(#{1,6})\s+(.*\S)\s*$")
_EXERCISE_HEAD = re.compile(r"^(exercises?|problems?|questions?|practice( problems)?|review (questions|problems)|homework)\b", re.I)
_SENT_END = re.compile(r"[.!?:;)\]\"'”’*$|]\s*$")


@dataclass
class Chunk:
    section: str | None
    kind: str  # prose | exercises
    page_start: int
    page_end: int
    text: str


def _blocks(pages: list[tuple[int, str]]) -> list[tuple[int, int, str]]:
    """Split page Markdown into blank-line-separated blocks, tracking pages, and re-join a
    paragraph that was cut by a page break. Returns (page_start, page_end, text)."""
    out: list[tuple[int, int, str]] = []
    for page_no, md in pages:
        parts = [b.strip("\n") for b in re.split(r"\n\s*\n", md or "") if b.strip()]
        for i, b in enumerate(parts):
            if (
                i == 0
                and out
                and out[-1][1] == page_no - 1
                and not _SENT_END.search(out[-1][2])
                and not _HEADING.match(out[-1][2])
                and not _HEADING.match(b)
                and not b.lstrip().startswith(("$$", "|", ">", "-", "*", "[", "1.", "a."))
                and (b[:1].islower() or out[-1][2].endswith(("-", ",")))
            ):
                ps, _, prev = out[-1]
                joined = prev[:-1] + b if prev.endswith("-") and b[:1].islower() else prev + " " + b
                out[-1] = (ps, page_no, joined)
            else:
                out.append((page_no, page_no, b))
    return out


def chunk_chapter(pages: list[tuple[int, str]]) -> list[Chunk]:
    """`pages` is [(page_no, markdown)] in order for one chapter."""
    chunks: list[Chunk] = []
    section: str | None = None
    kind = "prose"
    exercise_level = 0
    cur: list[tuple[int, int, str]] = []

    def flush() -> None:
        nonlocal cur
        if cur:
            text = "\n\n".join(b for _, _, b in cur)
            if text.strip():
                chunks.append(Chunk(section, kind, cur[0][0], cur[-1][1], text))
        cur = []

    for ps, pe, block in _blocks(pages):
        first_line = block.splitlines()[0]
        m = _HEADING.match(first_line)
        if m:
            flush()
            level = len(m.group(1))
            title = m.group(2).strip()
            bare = re.sub(r"^[\d.\s]+", "", title)
            if _EXERCISE_HEAD.match(bare):
                kind, exercise_level = "exercises", level
            elif kind == "exercises" and level <= exercise_level:
                kind = "prose"
            section = title
            cur.append((ps, pe, block))
            continue
        size = sum(len(b) for _, _, b in cur)
        if cur and size + len(block) > MAX_CHARS:
            flush()
        cur.append((ps, pe, block))
    flush()
    return chunks


def render_for_prompt(chunks: list[dict]) -> str:
    """The chapter as the models see it: each chunk prefixed by its citable id and pages.

    `chunks` rows need: id, section, page_start, page_end, text, kind.
    """
    parts = []
    for c in chunks:
        if c["page_start"] is None:
            pages = ""
        elif c["page_start"] == c["page_end"]:
            pages = f" | p.{c['page_start']}"
        else:
            pages = f" | p.{c['page_start']}-{c['page_end']}"
        tag = f"[[chunk {c['id']}{pages}{' | exercises' if c['kind'] == 'exercises' else ''}]]"
        parts.append(f"{tag}\n{c['text']}")
    return "\n\n".join(parts)
