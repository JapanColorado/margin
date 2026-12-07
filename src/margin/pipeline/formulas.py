"""Formula cards: a self-check card for each concept read whose key formula the book states
(design.md 2.2d). The worked problems of Practice use a formula without asking for it; this card
asks for it, and the cards' own FSRS brings it back until it is remembered.

The prepare job writes them (`needed`, then `build`, one request per chapter under the `smith`
role, with the chapter's cached context) for concepts the learner has read (`nodes.studied_at`) in
Study chapters, never for a plain chapter. The author decides which concepts have a key formula.
A card reaches Practice only if the Verifier's free-text checks pass (verify.verify_free: its
points quote the book, accept the back and reject the commonest slip) and its front does not
already show the formula. Each concept's outcome is kept in `concept_formulas`, so nothing is
written twice and a card the learner deletes stays deleted. Cards go into the deck
`Formulas::<book>`, linked to the book, the concept, the chapter's section tag and a page.
"""

from __future__ import annotations

import re
from typing import Any

from ..cards import model as cmodel
from ..cards import store
from ..config import get_settings
from ..db import DB
from ..util import jdump, now_iso
from . import prompts, verify

MAX_TRIES = 2  # rejected attempts at a concept's card before it is given up
DECK = "Formulas"
TAG = "formula"
SOURCE = "margin:formula:"  # card_groups.source_ref, by node id


def deck_for(book_title: str) -> str:
    return f"{DECK}::{book_title.replace('::', ':').strip() or 'Book'}"


def needed(db: DB, book_id: int) -> list[int]:
    """Concepts read in this book's Study chapters whose formula card is still to be decided:
    never tried, or turned down fewer than MAX_TRIES times. Empty when formula cards are off."""
    if not get_settings().prepare_formula_cards:
        return []
    from ..learner import ahead

    rows = db.all(
        """SELECT n.id, n.chapter_id FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' AND n.studied_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM concept_formulas f WHERE f.node_id = n.id AND (f.status != 'rejected' OR f.tries >= ?))
           ORDER BY c.ord, n.ord, n.id""",
        [book_id, MAX_TRIES],
    )
    if not rows:
        return []
    plain = ahead.plain_chapters(db, book_id)
    return [r["id"] for r in rows if r["chapter_id"] not in plain]


def _display_math(text: str) -> list[str]:
    return [m.strip() for m in re.findall(r"\$\$(.+?)\$\$", text or "", re.S) if m.strip()]


def _squash(text: str) -> str:
    return re.sub(r"\s+", "", text or "")


def local_problem(entry: dict) -> str | None:
    """A reason the card cannot be used whatever the grader says, or None."""
    front, back = (entry.get("front_md") or "").strip(), (entry.get("back_md") or "").strip()
    if not front or not back:
        return "the front or the back is empty"
    shown = _display_math(back)
    if not shown:
        return "the back does not show the formula in display math"
    if any(len(_squash(f)) >= 6 and _squash(f) in _squash(front) for f in shown):
        return "the front gives the formula away"
    return None


async def build(builder, chapter_id: int, node_ids: list[int]) -> dict:
    """Formula cards for these concepts of one chapter. Idempotent: concepts already decided are
    skipped, and a retry asks again with a new salt (a cached rejection is not replayed).
    Returns {"cards", "none", "rejected"}."""
    db: DB = builder.db
    todo = [r for r in (db.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [n]) for n in node_ids) if r is not None]
    done = {r["node_id"]: r for r in db.all(f"SELECT * FROM concept_formulas WHERE node_id IN ({','.join('?' * len(todo)) or 'NULL'})", [n["id"] for n in todo])}
    todo = [n for n in todo if n["id"] not in done or (done[n["id"]]["status"] == "rejected" and done[n["id"]]["tries"] < MAX_TRIES)]
    out = {"cards": 0, "none": 0, "rejected": 0}
    if not todo:
        return out
    ch, book, system, chunk_text = builder.chapter_context(chapter_id)
    if not chunk_text:  # counted as a try, so a chapter without text is not asked about for ever
        for n in todo:
            _record(db, n["id"], "rejected", {"checks": [{"name": "text", "ok": False, "detail": "the chapter has no text"}]})
        out["rejected"] = len(todo)
        return out
    listing = "\n".join(f"- {n['key']}: {n['name']} ({n['kind']}). {n['description']}" for n in todo)
    tries = max((done[n["id"]]["tries"] for n in todo if n["id"] in done), default=0)
    reply = await builder.llm.structured(
        "smith", system, prompts.FORMULA_CARDS_TASK.format(nodes=listing), prompts.FORMULA_CARDS_SCHEMA, job_id=builder.job_id, salt=f"formula-{tries}" if tries else ""
    )
    by_key = {e.get("node"): e for e in reply.get("items") or [] if isinstance(e, dict)}

    with_formula: list[tuple[Any, dict]] = []
    for n in todo:
        e = by_key.get(n["key"])
        if e is None:
            _record(db, n["id"], "rejected", {"checks": [{"name": "answered", "ok": False, "detail": "the author left this concept out"}]})
            out["rejected"] += 1
        elif not e.get("has_formula"):
            _record(db, n["id"], "none", {"checks": []})
            out["none"] += 1
        else:
            with_formula.append((n, e))

    free = [{"prompt_md": e.get("front_md"), "points": e.get("points"), "model_answer_md": e.get("back_md"), "wrong_answer_md": e.get("wrong_answer_md"), "citations": e.get("citations")} for _, e in with_formula]
    checked = await verify.verify_free(builder.llm, free, chunk_text, max_points=4, job_id=builder.job_id) if free else []
    deck_id = None
    tag = cmodel.section_tag(book["title"], ch["title"])
    for (n, e), (rep, facts) in zip(with_formula, checked):
        problem = local_problem(e)
        rep.add("card", problem is None, problem or "a front that asks, a back that shows the formula")
        if not rep.ok:
            _record(db, n["id"], "rejected", rep.as_json())
            out["rejected"] += 1
            continue
        ref = f"{SOURCE}{n['id']}"
        existing = db.val("SELECT id FROM card_groups WHERE source_ref = ?", [ref])
        if existing is None:
            deck_id = deck_id or store.ensure_deck(db, deck_for(book["title"]))
            fields = cmodel.clean_fields("self_check", {"front": e["front_md"].strip(), "back": e["back_md"].strip()})
            existing = store.add_group(
                db, "self_check", fields, deck_id, tags=[t for t in (tag, TAG) if t], book_id=book["id"], node_id=n["id"], page=_page(db, book, facts.get("citations") or []), source_ref=ref
            )
        _record(db, n["id"], "card", rep.as_json(), group_id=existing)
        out["cards"] += 1
    builder.ctx.log(f"{ch['title']}: formula cards for {len(todo)} concept(s): {out['cards']} written, {out['none']} without a key formula, {out['rejected']} turned down")
    return out


def _page(db: DB, book, citations: list[dict]) -> int | None:
    """The 0-based page the first quoted passage starts on (a PDF's; an EPUB has none)."""
    if book["format"] != "pdf" or not citations:
        return None
    page = db.val("SELECT page_start FROM chunks WHERE id = ?", [citations[0]["chunk_id"]])
    return page - 1 if page else None


def _record(db: DB, node_id: int, status: str, verification: dict, group_id: int | None = None) -> None:
    db.run(
        """INSERT INTO concept_formulas (node_id, status, group_id, tries, verification, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET status = excluded.status, group_id = COALESCE(excluded.group_id, concept_formulas.group_id),
             tries = concept_formulas.tries + excluded.tries, verification = excluded.verification, updated_at = excluded.updated_at""",
        [node_id, status, group_id, 1 if status == "rejected" else 0, jdump(verification), now_iso()],
    )
