"""Cards linked to the concept they practise (decision 5: Study Reader's Perloff cards, so the
concept map can list them), without a model. A link only lists the card on the map; the concept
model never schedules cards.

For a card of a book that has a concept map: its chapter is the one holding the card's page, else
the one its section tag (Book::Chapter_7_Costs::7.3_…) names. Among that chapter's concepts, each is
scored by the words it shares with the card (its text, and its concept tags such as
production::returns_to_scale, which count more), weighted by how rare each word is among the
chapter's concepts, with the concept's name counting more than its description and citations, and
a little extra when one of its citations is on the card's page. The best is linked only when it is
clearly the best (MIN_SCORE, and RATIO times the runner-up); the rest are reported, not guessed. A
card that already has a concept keeps it.
"""

from __future__ import annotations

import json
import math
import re
from collections import defaultdict
from dataclasses import dataclass, field

from ..cards import model
from ..db import DB

MIN_SCORE = 2.5
RATIO = 1.5
PAGE_BONUS = 1.0
NAME_WEIGHT, TEXT_WEIGHT = 3.0, 1.0
TAG_WEIGHT, CARD_WEIGHT = 2.0, 1.0
STOP = set(
    "the and for are but not you all any can had her was one our out has have how its may new now see two way who did get "
    "let put say she too use with that this from they what when which will would there their than then them these those into "
    "each such only also more most some very much many other about above after again below between both does doing during "
    "here just over same should through under until where while why your yours been being were what's is it of in on to a an "
    "as at by be or if so no do we he his him".split()
)  # fmt: skip
_WORD = re.compile(r"[a-z][a-z0-9]+")


def stem(w: str) -> str:
    for suffix, keep in (("ies", "y"), ("sses", "ss"), ("ness", ""), ("ing", ""), ("ed", ""), ("es", "e"), ("s", "")):
        if w.endswith(suffix) and len(w) - len(suffix) >= 4:
            return w[: len(w) - len(suffix)] + keep
    return w


def words(text: str) -> set[str]:
    text = re.sub(r"\\[A-Za-z]+", " ", text or "").lower().replace("_", " ")
    return {stem(w) for w in _WORD.findall(text) if len(w) >= 3 and w not in STOP}


@dataclass
class Links:
    linked: list[tuple[int, int, float]] = field(default_factory=list)  # (card, concept, score)
    unsure: list[tuple[int, float, float]] = field(default_factory=list)  # (card, best, runner-up)
    no_chapter: list[int] = field(default_factory=list)  # the card's page and tags name no chapter with concepts
    already: int = 0  # cards that had a concept


@dataclass
class _Chapter:
    id: int
    number: int | None
    title: str
    page_start: int
    page_end: int
    concepts: list[tuple[int, dict[str, float], list[tuple[int, int]]]] = field(default_factory=list)  # (node, word weights, cited pages)
    idf: dict[str, float] = field(default_factory=dict)


def _chapters(db: DB, book_id: int) -> list[_Chapter]:
    chapters = {
        r["id"]: _Chapter(r["id"], r["number"], r["title"], r["page_start"], r["page_end"])
        for r in db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    }
    cites: dict[int, list] = defaultdict(list)
    for c in db.all(
        "SELECT nc.node_id, nc.quote, k.page_start, k.page_end FROM node_citations nc JOIN chunks k ON k.id = nc.chunk_id JOIN nodes n ON n.id = nc.node_id "
        "WHERE n.book_id = ?",
        [book_id],
    ):
        cites[c["node_id"]].append(c)
    for n in db.all("SELECT id, chapter_id, name, description FROM nodes WHERE book_id = ? AND status = 'active' ORDER BY ord", [book_id]):
        ch = chapters.get(n["chapter_id"])
        if ch is None:
            continue
        weights: dict[str, float] = {}
        for w in words(n["description"]) | {w for c in cites[n["id"]] for w in words(c["quote"])}:
            weights[w] = TEXT_WEIGHT
        for w in words(n["name"]):
            weights[w] = NAME_WEIGHT
        pages = [(c["page_start"], c["page_end"] or c["page_start"]) for c in cites[n["id"]] if c["page_start"] is not None]
        ch.concepts.append((n["id"], weights, pages))
    out = [ch for ch in chapters.values() if ch.concepts]
    for ch in out:
        df: dict[str, int] = defaultdict(int)
        for _, weights, _ in ch.concepts:
            for w in weights:
                df[w] += 1
        n = len(ch.concepts)
        ch.idf = {w: math.log((n + 1) / (d + 0.5)) for w, d in df.items()}
    return out


def _roots(db: DB, book_id: int) -> set[str]:
    """The first part of the book's section tags, lower case: its title as a tag, as Margin and as
    the app its cards came from title it."""
    titles = [db.val("SELECT title FROM books WHERE id = ?", [book_id], "")]
    titles += [r["title"] for r in db.all("SELECT title FROM book_imports WHERE book_id = ?", [book_id])]
    return {(model.tag_part(t) or "Book").lower() for t in titles}


def _tag_chapter(chapters: list[_Chapter], tags: list[str]) -> _Chapter | None:
    """The chapter a section tag (Book::Chapter…::Section…) names, by its number or its title."""
    for t in tags:
        parts = t.split("::")
        if len(parts) < 2:
            continue
        part = parts[1].replace("_", " ")
        m = re.match(r"(?i)\s*(?:chapter|ch\.?)?\s*(\d+)\b", part)
        if m:
            hits = [c for c in chapters if c.number == int(m.group(1))]
            if len(hits) == 1:
                return hits[0]
        key = re.sub(r"[^a-z0-9]+", "", part.lower())
        hits = [c for c in chapters if (title := re.sub(r"[^a-z0-9]+", "", c.title.lower())) and (title in key or key in title)]
        if len(hits) == 1:
            return hits[0]
    return None


def _score(ch: _Chapter, card_words: dict[str, float], page: int | None) -> list[tuple[float, int]]:
    out = []
    for node_id, weights, pages in ch.concepts:
        s = sum(cw * weights[w] * ch.idf.get(w, 0.0) for w, cw in card_words.items() if w in weights)
        s /= math.sqrt(max(len(weights), 1)) / 2
        if page is not None and any(a <= page <= b for a, b in pages):
            s += PAGE_BONUS
        out.append((s, node_id))
    return sorted(out, reverse=True)


def link_cards(db: DB, card_ids: list[int] | None = None, *, write: bool = True) -> Links:
    """Link cards (these, or every card) of books with a concept map to their concept, where the
    match is confident. Cards that already have one are left as they are."""
    out = Links()
    where, args = "c.book_id IS NOT NULL", []
    if card_ids is not None:
        if not card_ids:
            return out
        where += f" AND c.id IN ({','.join('?' * len(card_ids))})"
        args = list(card_ids)
    rows = db.all(
        f"SELECT c.id, c.book_id, c.page, c.node_id, g.kind, g.fields, g.tags FROM cards c JOIN card_groups g ON g.id = c.group_id "
        f"WHERE {where} AND c.book_id IN (SELECT DISTINCT book_id FROM nodes WHERE status = 'active') ORDER BY c.id",
        args,
    )
    books: dict[int, list[_Chapter]] = {}
    roots: dict[int, set[str]] = {}
    for r in rows:
        if r["node_id"] is not None:
            out.already += 1
            continue
        chapters = books.setdefault(r["book_id"], _chapters(db, r["book_id"]))
        root = roots.setdefault(r["book_id"], _roots(db, r["book_id"]))
        page = r["page"] + 1 if r["page"] is not None else None  # cards keep 0-based pages; chapters 1-based
        tags = r["tags"].split()
        sections = [t for t in tags if "::" in t and t.split("::")[0].lower() in root]
        ch = next((c for c in chapters if page is not None and c.page_start <= page <= c.page_end), None) or _tag_chapter(chapters, sections)
        if ch is None:
            out.no_chapter.append(r["id"])
            continue
        card_words: dict[str, float] = {}
        for w in words(" ".join(model.text_fields(r["kind"], json.loads(r["fields"])))):
            card_words[w] = CARD_WEIGHT
        for t in tags:
            if t not in sections:  # a section tag found the chapter; it says nothing of the concept
                for w in words(t.replace("::", " ")):
                    card_words[w] = TAG_WEIGHT
        scored = _score(ch, card_words, page)
        best, node_id = scored[0]
        runner = scored[1][0] if len(scored) > 1 else 0.0
        if best >= MIN_SCORE and best >= RATIO * runner:
            out.linked.append((r["id"], node_id, round(best, 2)))
            if write:
                db.run("UPDATE cards SET node_id = ? WHERE id = ? AND node_id IS NULL", [node_id, r["id"]])
        else:
            out.unsure.append((r["id"], round(best, 2), round(runner, 2)))
    return out
