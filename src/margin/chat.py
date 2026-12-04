"""Chats beside the Reader and Practice (docs/margin-plan.md 5.3), after Study Reader's ChatService.

How a message reaches Claude. Every book's chats live in one Claude Code project folder
(`$MARGIN_HOME/sessions/book-<id>`; chats with no book in `sessions/cards`), as Study Reader's did:

- **The base.** One session per (book, chapter) is primed with the chapter's reflowed text from its
  Reader units, with page markers, and the book's contents with each chapter's concepts (the concept
  map in brief). A chat with no chapter (a book without units, a card whose page is not known) gets
  the book's base: its contents and concept map only. A chat with no book has no base: a fresh
  session. Bases are kept in `chat_bases`, keyed by a hash of what they were primed with.
- **New chats fork from the base**, follow-ups resume the chat's own session (`chats.session_id`),
  and regenerate and edit fork at the reply before the message (`messages.session_id` /
  `session_uuid`), so later turns drop out of the conversation.
- **A session that is gone** (Claude Code prunes old transcripts; imported chats never had one):
  the chat forks the base afresh and its saved transcript is replayed in the turn.
- **The instructions travel with every turn** (READER_INSTRUCTIONS), because a fork keeps the
  system prompt its base was made with.

What the model may know is what the learner can see (CLAUDE.md's server-enforced invariants):

- **Held-back blocks.** The blocks a predict stop keeps back until it is answered are never in a
  base, answered or not, so a base never changes when a question is answered and can never leak
  one. Once a block is unlocked (its question has an attempt), it is sent in the next turn of every
  chat on that chapter, once per session (`messages.context.unlocked` records what each session
  holds). A faded problem's working lives in its stop, never in the book's blocks, so no base has it.
- **Sections ahead not laid out yet.** In a Study book the questions are written a section or two
  ahead of the reading (learner/ahead.py), so which passages a section's stops will hold back is
  not known until then. A section still plain text that has not been opened or read is left out of
  the base (NOT_YET); it enters a later base once it is laid out (its held-back passages marked)
  or opened. A Read-only book's chapters hold nothing back: their bases have the whole text.
- **Practice questions.** A message sent beside a card or problem carries only what practice shows
  of it until the page says it has been answered *and* an attempt for it is recorded; then its
  answer, explanation or solution and the learner's answer. Unseen-test (sealed) items and placement
  questions cannot be discussed at all (Forbidden, a 403).
- **Figures.** A figure inside a held-back passage cannot be asked about until it is unlocked.

A reply runs as a task of its own (`Reply`), not tied to the request that started it: the page
follows it over server-sent events, can leave and follow it again (`follow`), and Stop cancels it,
keeping what arrived as a reply marked stopped.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator

from .config import get_settings
from .db import DB, get_db
from .llm import ChatTurn, LLMError, RateLimited, get_llm
from .util import jdump, jload, now_iso, sha

log = logging.getLogger("margin.chat")

SYSTEM_PROMPT = (
    "You are a study companion inside Margin, an app for reading and practising textbooks. The "
    "reader is studying a book and asks short questions about passages, figures or practice "
    "questions from it. Answer directly and concisely, grounded in the book where it is relevant, "
    "and mention page numbers when you refer to other parts of it. Use Markdown, and LaTeX "
    "($...$ or $$...$$) for math. You have no tools."
)

# Sent with every message rather than in SYSTEM_PROMPT: a resumed or forked session keeps the system
# prompt it was created with, so edits there would never reach chats started before the change.
# Study Reader's, without its quiz protocol (Quiz me is retired: nothing a chat writes enters practice).
READER_INSTRUCTIONS = (
    "<reader_instructions>\n"
    "These describe how to reply and what the reader app can display. They apply to every reply "
    "and replace any earlier statement about what you can or can't show.\n\n"
    "Be concise: the reply is read in a narrow side panel, or on a phone. Answer the question "
    "directly, lead with the key point, and skip preamble, restating the question, and closing "
    "summaries. Use short paragraphs or a few bullets; go into detail only when the user asks for it.\n\n"
    "Some passages of the chapter are held back until the reader answers a question placed before "
    "them; their places are marked in the text. Never guess or reconstruct what a held-back passage "
    "says. Once the reader has unlocked one, it is sent to you.\n\n"
    "When a message comes with a practice question the reader has not answered yet, the app leaves "
    "its answer out. Don't give the answer away: help them get there themselves (a hint, a related "
    "idea, a question back) unless they ask you outright for the answer. Once they have answered, "
    "the app sends the answer and what they answered.\n\n"
    "When a picture would genuinely help (a plot, a diagram, a simulation, something to explore "
    "with sliders), you can include an interactive visualization: a fenced code block whose info "
    "string is `visualization` followed by a short title, e.g. "
    "```visualization Damped oscillator\\n...\\n```. Its content is an HTML fragment (elements, "
    "<svg>, <canvas>, <style>, <script>) that the app renders inline in a sandboxed frame, with a "
    "button to open it larger. Rules:\n"
    "- Put the visualization first: start the reply with the fence (at most one short lead-in "
    "sentence before it), then the explanation after it. Don't bury it below the text.\n"
    "- It starts in a narrow panel (about 360-440px wide), so size to the container width (e.g. "
    "SVG viewBox with width:100%) and redraw on resize; never use vh units or fixed full-page "
    "heights. Keep it under ~600px tall.\n"
    "- Keep the controls (sliders, inputs, buttons, with their labels and value readouts) together "
    "in their own element, apart from the plot.\n"
    "- No network access: no external scripts, fonts, images or fetch. Plain JS, SVG and canvas "
    "always work; `d3` (v7) and `Chart` (Chart.js v4) are available as globals when your code uses "
    "them. No alert/prompt/confirm, popups or forms.\n"
    "- Match the app's theme: CSS variables --fg, --muted, --border, --surface, --accent and "
    "--series-1 ... --series-6 (categorical colors), or from JS `vizTheme.colors` (keys fg, muted, "
    "border, surface, accent) and `vizTheme.series` (array of colors), plus `vizTheme.dark`.\n"
    "- Label axes and units and keep the code self-contained and correct. KaTeX is not available "
    "inside the frame, so put math in the prose after it, which should be a brief explanation of "
    "what to look at, not a repeat of what the visualization shows.\n"
    "Only add a visualization when it adds real understanding, not for every answer, but always "
    "make one when asked to.\n"
    "</reader_instructions>"
)

TITLE_PROMPT = (
    "You name conversations for a list in a study app. Given a reader's first message about a book "
    "(and the passage it is about) plus the start of the reply, write a short title, 3 to 7 words, "
    "naming the topic. Plain text in sentence case: no quotes, Markdown, or final period. Reply with "
    "the title only."
)
TITLE_LENGTH = 70
NEW_TITLE = "New chat"
DEFAULT_MESSAGE = "Explain this."
MAX_BASE_CHARS = 450_000  # about 150k tokens of technical text: room is left for the chat itself
MODEL_ALIASES = {"opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5", "haiku": "claude-haiku-5-5"}  # Study Reader's chats name these
HELD_BACK = "[[held back: a passage the reader unlocks by answering a question placed before it; do not guess what it says]]"
NOT_YET = "[[a section the reader has not reached yet: not shared; do not guess what it says]]"
KEEP_FINISHED_S = 120  # a finished reply stays followable this long


class Forbidden(Exception):
    """A chat may not see this (an unseen-test or placement question, a figure still held back)."""


class Conflict(Exception):
    """A reply is still on its way in this chat."""


# ---------------------------------------------------------------------- where things are


def sessions_dir(book_id: int | None) -> Path:
    """The Claude Code project folder of a book's chats and bases (None: chats with no book)."""
    return get_settings().home / "sessions" / (f"book-{book_id}" if book_id is not None else "cards")


def resolve_model(chat_model: str | None) -> str:
    m = (chat_model or "").strip()
    return MODEL_ALIASES.get(m, m) or get_settings().models["chat"]


def chapter_of_page(d: DB, book_id: int | None, page0: int | None) -> int | None:
    """The chapter holding a 0-based page (a card's), if any."""
    if book_id is None or page0 is None:
        return None
    return d.val("SELECT id FROM chapters WHERE book_id = ? AND ? BETWEEN page_start AND page_end ORDER BY ord LIMIT 1", [book_id, page0 + 1])


# ---------------------------------------------------------------------- what is held back


def held_back(d: DB, chapter_id: int) -> dict[tuple[int, int], int]:
    """Every block of the chapter a stop keeps back until it is answered (a predict stop's): (unit
    id, block i) -> the stop's item id. All of them, answered or not (a base leaves them all out).
    None in a Read-only book's chapter, which is read without stops (api/reader.py's unit_view)."""
    from .learner import ahead

    out: dict[tuple[int, int], int] = {}
    if ahead.plain_chapter(d, chapter_id):
        return out
    rows = d.all(
        "SELECT s.unit_id, s.after_block, s.reveal_to, s.item_id FROM reader_stops s JOIN reader_units u ON u.id = s.unit_id "
        "WHERE u.chapter_id = ? AND s.reveal_to IS NOT NULL AND s.item_id IS NOT NULL",
        [chapter_id],
    )
    for r in rows:
        for i in range(r["after_block"] + 1, r["reveal_to"] + 1):
            out[(r["unit_id"], i)] = r["item_id"]
    return out


def attempted(d: DB, item_ids) -> set[int]:
    ids = sorted({int(i) for i in item_ids})
    if not ids:
        return set()
    marks = ",".join("?" for _ in ids)
    return {r["item_id"] for r in d.all(f"SELECT DISTINCT item_id FROM attempts WHERE phase = 'answer' AND item_id IN ({marks})", ids)}


def hidden_now(d: DB, unit_id: int) -> set[int]:
    """The blocks of a unit the learner cannot see yet (as api/reader.py's unit_view hides them)."""
    ch = d.val("SELECT chapter_id FROM reader_units WHERE id = ?", [unit_id])
    if ch is None:
        return set()
    held = {k: v for k, v in held_back(d, ch).items() if k[0] == unit_id}
    done = attempted(d, held.values())
    return {i for (_u, i), item in held.items() if item not in done}


# ---------------------------------------------------------------------- what a base holds


def _block_text(b: dict) -> str:
    md = str(b.get("md") or "").strip()
    if b.get("type") == "heading":
        return "#" * min(4, max(2, int(b.get("level") or 2))) + " " + md
    return md


def chapter_text(d: DB, chapter_id: int) -> str | None:
    """The chapter as the learner reads it, from its Reader units (written on the spot if there are
    none, without a model), with [[page N]] markers in a PDF, each held-back passage replaced by a
    mark, and (in a Study book) each section ahead whose stops are not written yet, unopened and
    unread, replaced by another. None if the chapter has no text."""
    from .learner import ahead
    from .pipeline import reader

    try:
        if not reader.ensure_units(d, chapter_id):
            return None
    except Exception:  # an unreadable chapter: the book's base serves instead
        log.exception("chapter %s: no units for its chat base", chapter_id)
        return None
    paged = d.val("SELECT b.format FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [chapter_id]) == "pdf"
    held = held_back(d, chapter_id)
    plain = ahead.plain_chapter(d, chapter_id)
    parts: list[str] = []
    page = None
    shared = 0
    for u in d.all("SELECT id, title, blocks, status, read_at, opened_at FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id]):
        parts.append(f"\n<section title=\"{u['title']}\">")
        if not plain and u["status"] != "ready" and u["read_at"] is None and u["opened_at"] is None:
            # Ahead of the reading, its stops not written yet: what they will hold back is unknown.
            parts += [NOT_YET, "</section>"]
            continue
        shared += 1
        in_held = False
        for b in jload(u["blocks"], []):
            if paged and b.get("page") is not None and b.get("page") != page:
                page = b["page"]
                parts.append(f"[[page {page}]]")
            if (u["id"], b.get("i")) in held:
                if not in_held:
                    parts.append(HELD_BACK)
                in_held = True
                continue
            in_held = False
            t = _block_text(b)
            if t:
                parts.append(t)
        parts.append("</section>")
    if not shared:
        return None  # nothing of the chapter can be shared yet: the book's base serves
    text = "\n\n".join(parts).strip()
    if len(text) > MAX_BASE_CHARS:
        text = text[:MAX_BASE_CHARS] + "\n\n[[the rest of the chapter is too long to share]]"
    return text or None


def book_map(d: DB, book_id: int, chapter_id: int | None) -> str:
    """The book's contents with each chapter's concepts (the concept map in brief); the chat's own
    chapter with each concept's description."""
    names: dict[int, list[Any]] = {}
    for n in d.all("SELECT chapter_id, name, description FROM nodes WHERE book_id = ? AND status = 'active' ORDER BY chapter_id, ord, id", [book_id]):
        names.setdefault(n["chapter_id"], []).append(n)
    lines = []
    for c in d.all("SELECT id, number, title, page_start, page_end FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]):
        head = (f"Chapter {c['number']}: " if c["number"] is not None and not str(c["title"]).lstrip().startswith(str(c["number"])) else "") + c["title"]
        head += f" (pp. {c['page_start']}–{c['page_end']})"
        ns = names.get(c["id"], [])
        if c["id"] == chapter_id and ns:
            lines.append(f"- {head}, the chapter being read. Its concepts:")
            lines += [f"  - {n['name']}: {' '.join(str(n['description'] or '').split())}" for n in ns]
        else:
            lines.append(f"- {head}" + (f". Concepts: {'; '.join(n['name'] for n in ns)}" if ns else ""))
    return "\n".join(lines)


def base_prompt(d: DB, book_id: int, chapter_id: int | None) -> tuple[str, int | None]:
    """The first message of a base session, and the chapter it holds (None: the book's base)."""
    book = d.one("SELECT title, author FROM books WHERE id = ?", [book_id])
    title = f"\"{book['title']}\"" + (f" by {book['author']}" if book["author"] else "")
    text = chapter_text(d, chapter_id) if chapter_id is not None else None
    m = book_map(d, book_id, chapter_id if text else None)
    if text:
        ch = d.one("SELECT number, title, page_start, page_end FROM chapters WHERE id = ?", [chapter_id])
        label = (f"chapter {ch['number']}, " if ch["number"] is not None else "") + f"\"{ch['title']}\" (pages {ch['page_start']}–{ch['page_end']})"
        return (
            f"Here is one chapter of the book I am reading, {title}: {label}. Page boundaries are marked "
            "as [[page N]]. A few passages are held back until I answer a question placed before them: "
            "their places are marked, and I will send you each one once I have read it.\n\n"
            f"<chapter>\n{text}\n</chapter>\n\n"
            "The book's contents, with the concepts of each chapter (the app's concept map), in brief:\n"
            f"<book_map>\n{m}\n</book_map>\n\n"
            "I will ask questions about it. Reply with just: Ready."
        ), chapter_id
    return (
        f"I am reading the book {title}. Its text is not shared with you; I will quote the passages I "
        "ask about. Here are its contents, with the concepts of each chapter (the app's concept map), "
        f"in brief:\n<book_map>\n{m}\n</book_map>\n\n"
        "I will ask questions about it. Reply with just: Ready."
    ), None


def unlocked_blocks(d: DB, chapter_id: int) -> list[tuple[str, str]]:
    """The chapter's held-back blocks the learner has unlocked: ("unit:i", the block as sent)."""
    held = held_back(d, chapter_id)
    done = attempted(d, held.values())
    keys = [k for k, item in held.items() if item in done]
    if not keys:
        return []
    out = []
    units = {r["id"]: r for r in d.all("SELECT id, title, blocks FROM reader_units WHERE chapter_id = ?", [chapter_id])}
    order = {r["id"]: r["ord"] for r in d.all("SELECT id, ord FROM reader_units WHERE chapter_id = ?", [chapter_id])}
    for uid, i in sorted(keys, key=lambda k: (order.get(k[0], 0), k[1])):
        u = units.get(uid)
        b = next((x for x in jload(u["blocks"], []) if x.get("i") == i), None) if u else None
        if b is not None:
            where = f"[[page {b['page']}]] " if b.get("page") is not None else ""
            out.append((f"{uid}:{i}", f"{where}(in the section \"{u['title']}\")\n{_block_text(b)}"))
    return out


# ---------------------------------------------------------------------- practice questions


CARD_LABELS = {
    "fill_in": "fill-in-the-blank", "image_labels": "image labels", "truefalse": "true/false", "choice": "multiple-choice",
    "self_check": "self-check", "both_ways": "self-check", "short_answer": "short answer", "calculation": "calculation",
}  # fmt: skip
NOT_YET = (
    "\nI haven't answered it yet. Don't give the answer away: help me get there myself (a hint, a related idea, "
    "a question back) unless I ask you outright for the answer."
)


def check_question(d: DB, card_id: int | None = None, item_id: int | None = None) -> Any:
    """The card or item a chat is about, or Forbidden / LookupError."""
    if card_id is not None:
        row = d.one("SELECT * FROM cards WHERE id = ?", [card_id])
        if row is None:
            raise LookupError("card")
        return row
    if item_id is not None:
        row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
        if row is None:
            raise LookupError("item")
        if row["sealed"] or str(row["role"]).startswith("sealed"):
            raise Forbidden("Questions of an unseen test cannot be discussed in a chat: their results measure what you remember on your own.")
        if row["role"] == "diagnostic":
            raise Forbidden("Placement questions measure what you already know, so they cannot be discussed in a chat.")
        return row
    raise LookupError("question")


def question_context(d: DB, q: dict) -> str:
    """The practice question on display beside a message (q: {card_id | item_id, answered}), as the
    model may see it: what practice shows of it, and only once it has been answered (the page says
    so and an attempt is recorded) its answer and the learner's."""
    if q.get("card_id") is not None:
        return _card_context(d, int(q["card_id"]), bool(q.get("answered")))
    return _item_context(d, int(q["item_id"]), bool(q.get("answered")))


def _card_context(d: DB, card_id: int, answered: bool) -> str:
    from .api.cards import answer_view, prompt_view
    from .cards import store, variants

    row = check_question(d, card_id=card_id)
    data = variants.shown(row)
    shown = prompt_view(data)
    deck = store.deck(d, row["deck_id"])
    kind = str(data.get("type") or "")
    where = (deck["name"].replace("::", " › ") if deck else "") or ""
    lines = [f"Question ({CARD_LABELS.get(kind, kind)}){f', from the deck {where}' if where else ''}:"]
    if kind == "image_labels":
        lines.append(f"An image with labels hidden (shape {shown.get('active')} is asked)" + (f", headed: {shown['question']}" if str(shown.get("question") or "").strip() else "") + ".")
    else:
        lines.append(str(shown.get("question") or ""))
    choices = shown.get("choices") or []
    lines += [f"- {c}" for c in choices]  # unlettered: practice shows them in a new order each time
    if shown.get("unit"):
        lines.append(f"(The answer is in {shown['unit']}.)")
    last = d.one("SELECT * FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at DESC, id DESC LIMIT 1", [card_id])
    if not answered or last is None:
        lines.append(NOT_YET)
        return "The practice question I'm looking at:\n<practice_question>\n" + "\n".join(lines) + "\n</practice_question>"
    ans = answer_view(data)
    right = ans.get("answer")
    if kind == "choice":
        right = choices[right] if isinstance(right, int) and 0 <= right < len(choices) else "?"
    elif kind == "truefalse":
        right = "true" if right else "false"
    elif kind == "image_labels":
        right = "(shown on the image)"
    lines.append(f"\nAnswer: {right}{(' ' + ans['unit']) if ans.get('unit') else ''}")
    for key, name in (("rubric", "Rubric"), ("explanation", "Explanation")):
        if str(ans.get(key) or "").strip():
            lines.append(f"{name}: {ans[key]}")
    resp = jload(last["response"], {}) or {}
    mine = ""
    if kind == "choice" and isinstance(resp.get("choice"), int) and 0 <= resp["choice"] < len(choices):
        mine = choices[resp["choice"]]
    elif kind == "truefalse" and isinstance(resp.get("value"), bool):
        mine = "true" if resp["value"] else "false"
    elif str(resp.get("text") or "").strip():
        mine = str(resp["text"]).strip()
    verdict = {"correct": "right", "partial": "partly right", "incorrect": "wrong"}.get(last["verdict"] or "", "")
    if mine:
        lines.append(f"I answered: {mine}" + (f" ({verdict})" if verdict else ""))
    elif verdict:
        lines.append(f"My answer was {verdict}.")
    return "The practice question I'm looking at, which I have answered:\n<practice_question>\n" + "\n".join(lines) + "\n</practice_question>"


def _num(x: float | None) -> str:
    if x is None:
        return "?"
    return f"{x:.6g}"


def _item_context(d: DB, item_id: int, answered: bool) -> str:
    from .api.common import item_view, option_order

    row = check_question(d, item_id=item_id)
    v = item_view(row)
    p = jload(row["payload"], {})
    node = d.val("SELECT name FROM nodes WHERE id = ?", [row["node_id"]]) if row["node_id"] else None
    label = {"numeric": "a number", "choice": "multiple-choice", "free": "a short written answer", "graph": "answered on its graph"}.get(row["kind"], row["kind"])
    lines = [f"Problem ({label}){f', on the concept {node}' if node else ''}:"]
    if v.get("title"):
        lines.append(f"{v['title']}")
    for part in (v["setup_md"], v["question_md"]):
        if str(part or "").strip():
            lines.append(str(part).strip())
    opts = v.get("options_md") or []
    lines += [f"{chr(65 + k)}. {o}" for k, o in enumerate(opts)]
    if v.get("answer") and v["answer"].get("unit"):
        lines.append(f"(The answer is in {v['answer']['unit']}.)")
    if row["kind"] == "graph":
        lines.append("(It is answered by marking its graph, which you cannot see.)")
    att = d.one("SELECT * FROM attempts WHERE item_id = ? AND phase = 'answer' ORDER BY id DESC LIMIT 1", [item_id])
    if not answered or att is None:
        lines.append(NOT_YET)
        return "The practice problem I'm looking at:\n<practice_question>\n" + "\n".join(lines) + "\n</practice_question>"
    if row["kind"] == "numeric":
        lines.append(f"\nAnswer: {_num(row['exact'])}")
    elif row["kind"] == "choice":
        order = option_order(row["id"], len(p.get("options_md") or []))
        if row["correct_index"] in order:
            k = order.index(row["correct_index"])
            lines.append(f"\nAnswer: {chr(65 + k)}. {opts[k]}")
    if row["kind"] == "free":
        if p.get("model_answer_md"):
            lines.append(f"\nModel answer: {p['model_answer_md']}")
        if p.get("points"):
            lines.append("Points a full answer makes: " + "; ".join(str(x) for x in p["points"]))
    elif p.get("solution_md") or p.get("why_md"):
        lines.append(f"Solution: {p.get('solution_md') or p.get('why_md')}")
    mine = ""
    if (jload(att["grade"], {}) or {}).get("unknown"):
        mine = "I said I had no idea"
    elif row["kind"] == "choice" and att["choice_index"] is not None:
        order = option_order(row["id"], len(p.get("options_md") or []))
        if att["choice_index"] in order:
            k = order.index(att["choice_index"])
            mine = f"I chose {chr(65 + k)}. {opts[k]}"
    elif row["kind"] == "numeric" and att["value"] is not None:
        mine = f"I answered {_num(att['value'])}"
    elif row["kind"] == "free" and str(att["response"] or "").strip():
        mine = f"I wrote: {str(att['response']).strip()}"
    if mine:
        right = "" if att["correct"] is None else (" (right)" if att["correct"] else " (wrong)")
        lines.append(mine + right)
    return "The practice problem I'm looking at, which I have answered:\n<practice_question>\n" + "\n".join(lines) + "\n</practice_question>"


# ---------------------------------------------------------------------- a turn's content


def figure_part(d: DB, unit_id: int, block: int) -> tuple[str, bytes | None]:
    """A Reader figure for the model: a line naming it (and the book's description, if the
    transcription wrote one) and its picture cut from the page (None if the book has no file, or
    the figure is described in words only). Forbidden while the figure is held back."""
    from .pipeline import reader

    u = d.one("SELECT u.blocks, b.source_path, b.format FROM reader_units u JOIN books b ON b.id = u.book_id WHERE u.id = ?", [unit_id])
    b = next((x for x in jload(u["blocks"], []) if x.get("i") == block), None) if u else None
    if b is None or b.get("type") != "figure":
        raise LookupError("figure")
    if block in hidden_now(d, unit_id):
        raise Forbidden("That figure is in a passage still held back: answer the question before it first.")
    label = b.get("label") or "A figure"
    where = f" from page {b['page']}" if b.get("page") is not None else ""
    png = None
    if b.get("figure") and u["format"] == "pdf" and Path(u["source_path"]).exists():
        try:
            png = reader.render_clip_png(u["source_path"], b["figure"]["page"], b["figure"]["clip"])
        except Exception:
            png = None
    desc = str(b.get("md") or "").strip()
    text = f"{label}{where}" + (" (its picture follows)" if png else "") + (f". The book's text gives it as: {desc}" if desc else "")
    return text, png


def build_content(message: str, passages: list[dict], extra: str, figures: dict[int, tuple[str, bytes | None]]) -> list[dict]:
    """A message, its passages and anything sent with it, as content blocks."""
    blocks: list[dict] = [{"type": "text", "text": READER_INSTRUCTIONS}]
    if extra:
        blocks.append({"type": "text", "text": extra})
    for p in passages:
        if p["kind"] == "figure" and p["id"] in figures:
            text, png = figures[p["id"]]
            blocks.append({"type": "text", "text": f"The figure I mean: {text}"})
            if png:
                blocks.append({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": base64.standard_b64encode(png).decode()}})
        elif p["quote"]:
            where = f" from page {p['page']}" if p.get("page") else ""
            blocks.append({"type": "text", "text": f"Selected passage{where}:\n<passage>\n{p['quote']}\n</passage>"})
    blocks.append({"type": "text", "text": message})
    return blocks


def replay(history: list[dict]) -> str:
    """The chat so far, for a session that does not hold it."""
    lines = []
    for m in history:
        if m["role"] == "user":
            quoted = "".join(
                f"[the passage{(' on page ' + str(p['page'])) if p.get('page') else ''}: «{' '.join(p['quote'].split())}»] " for p in m["passages"] if p["quote"] and p["kind"] != "figure"
            ) + "".join(f"[the figure {p['quote']}] " for p in m["passages"] if p["kind"] == "figure")
            lines.append(f"Me: {quoted}{m['text']}")
        else:
            lines.append(f"You: {m['text']}" + (" [I stopped this reply here]" if m["stopped"] else ""))
    return "Earlier in this conversation:\n<transcript>\n" + "\n\n".join(lines) + "\n</transcript>"


def stopped_context(message: str, reply: str) -> str:
    """For the message after a reply the learner stopped: what they sent and how much they saw."""
    seen = f"I saw only this much of it:\n<stopped_reply>\n{reply}\n</stopped_reply>" if reply.strip() else "I stopped it before any of it arrived."
    return f"I stopped your reply to my previous message partway. That message was:\n<message>\n{message}\n</message>\n{seen}"


def clean_title(text: str) -> str:
    """The first line of a title reply, without quotes, Markdown, or a final period."""
    line = next((ln for ln in text.strip().splitlines() if ln.strip()), "")
    line = " ".join(line.strip().lstrip("#").replace("**", "").replace("`", "").split())
    if line.lower().startswith("title:"):
        line = line[6:].strip()
    line = line.strip("\"'“”‘’*_ ").rstrip(".")
    return line[:TITLE_LENGTH].strip()


def provisional_title(text: str, passages: list[dict]) -> str:
    first = passages[0] if passages else None
    if text != DEFAULT_MESSAGE or first is None:
        t = text
    elif first["kind"] == "figure":
        t = first["quote"] or "A figure"
    else:
        t = first["quote"] or (f"A picture, p. {first['page']}" if first.get("page") else "A picture")
    t = re.sub(r"\$+", "", " ".join(t.split()))
    return t[:TITLE_LENGTH] or NEW_TITLE


# ---------------------------------------------------------------------- reading the tables


def passage_view(p) -> dict:
    out = {
        "id": p["id"], "kind": p["kind"], "quote": p["quote"], "page": p["page"], "unit_id": p["unit_id"],
        "start_block": p["start_block"], "start_offset": p["start_offset"], "end_block": p["end_block"], "end_offset": p["end_offset"], "image_url": None,
    }  # fmt: skip
    if p["kind"] == "image" and p["image"]:
        out["image_url"] = f"/api/media/{p['image']}"
    elif p["kind"] == "figure" and p["unit_id"] is not None and p["start_block"] is not None:
        out["image_url"] = f"/api/reader/units/{p['unit_id']}/figures/{p['start_block']}"
    return out


def messages(d: DB, chat_id: int) -> list[dict]:
    rows = d.all("SELECT * FROM messages WHERE chat_id = ? ORDER BY id", [chat_id])
    by_msg: dict[int, list[dict]] = {}
    for p in d.all("SELECT p.* FROM passages p JOIN messages m ON m.id = p.message_id WHERE m.chat_id = ? ORDER BY p.id", [chat_id]):
        by_msg.setdefault(p["message_id"], []).append(passage_view(p))
    out = []
    for m in rows:
        ctx = jload(m["context"], {}) or {}
        out.append({
            "id": m["id"], "role": m["role"], "text": m["text"], "stopped": bool(m["stopped"]), "created_at": m["created_at"],
            "passages": by_msg.get(m["id"], []), "question": ctx.get("question"),
            # kept on the server: where the reply's session is, what the turn sent
            "_session_id": m["session_id"], "_session_uuid": m["session_uuid"], "_context": ctx,
        })  # fmt: skip
    return out


def public(m: dict) -> dict:
    return {k: v for k, v in m.items() if not k.startswith("_")}


# ---------------------------------------------------------------------- the replies on their way


@dataclass
class Reply:
    """A reply on its way to a chat: what has arrived, the events so far (so a page that comes
    late, or comes back, sees all of it), and who is following."""

    chat_id: int
    text: str = ""
    status: str = ""
    events: list[dict] = field(default_factory=list)
    queues: list[asyncio.Queue] = field(default_factory=list)
    task: asyncio.Task | None = None
    replied: bool = False  # the reply (or its failure) is saved: only its title may still come
    finished: bool = False
    stopping: bool = False

    def emit(self, ev: dict) -> None:
        if ev["type"] == "delta":
            self.text += ev["text"]
        elif ev["type"] == "status":
            self.status = ev["text"]
        self.events.append(ev)
        for q in self.queues:
            q.put_nowait(ev)


class ChatService:
    def __init__(self) -> None:
        self.replies: dict[int, Reply] = {}
        self.base_locks: dict[str, asyncio.Lock] = {}
        # Chats still named after their first message (chat id -> that title): named by the titler
        # after the first reply, unless renamed meanwhile.
        self.untitled: dict[int, str] = {}

    # -- following

    def running(self, chat_id: int) -> Reply | None:
        r = self.replies.get(chat_id)
        return r if r is not None and not r.replied else None

    async def follow(self, chat_id: int, keepalive: float = 15.0) -> AsyncIterator[dict | None]:
        """The events of the chat's reply, from its first (None now and then: a keep-alive), up to
        and including "end"; just "end" when there is none."""
        reply = self.replies.get(chat_id)
        if reply is None:
            yield {"type": "end"}
            return
        q: asyncio.Queue = asyncio.Queue()
        backlog = list(reply.events)
        reply.queues.append(q)
        try:
            for ev in backlog:
                yield ev
                if ev["type"] == "end":
                    return
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=keepalive)
                except asyncio.TimeoutError:
                    yield None
                    continue
                yield ev
                if ev["type"] == "end":
                    return
        finally:
            if q in reply.queues:
                reply.queues.remove(q)

    # -- starting and stopping

    def start(self, chat_id: int, user_message_id: int, *, branch: bool) -> Reply:
        if self.running(chat_id):
            raise Conflict()
        reply = Reply(chat_id)
        self.replies[chat_id] = reply
        reply.task = asyncio.create_task(self._run(reply, user_message_id, branch))
        return reply

    def stop(self, chat_id: int) -> bool:
        r = self.running(chat_id)
        if r is None or r.task is None or r.task.done():
            return False
        r.stopping = True
        r.task.cancel()
        return True

    async def wait(self, chat_id: int) -> None:
        """Until the chat's reply task has finished (tests, and deleting a chat)."""
        r = self.replies.get(chat_id)
        if r is not None and r.task is not None:
            await asyncio.gather(r.task, return_exceptions=True)

    # -- the reply

    async def _run(self, reply: Reply, user_id: int, branch: bool) -> None:
        d = get_db()
        chat_id = reply.chat_id
        try:
            try:
                turn = await self._turn(d, reply, user_id, branch)
            except asyncio.CancelledError:
                if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]):
                    mid = self._add(d, chat_id, "assistant", reply.text, stopped=True)
                    reply.emit({"type": "stopped", "message": self._view(d, chat_id, mid)})
                reply.replied = True
                if not reply.stopping:
                    raise  # the server is shutting down
                return
            except RateLimited as e:
                when = e.resets_at.isoformat(timespec="minutes") if e.resets_at else None
                text = "Claude's usage limit is reached, so this reply could not be written." + (" Chats work again when the limit resets." if when else " Try again later.")
                mid = self._add(d, chat_id, "error", text)
                reply.emit({"type": "error", "message": self._view(d, chat_id, mid), "resets_at": when})
                return
            except Exception as e:  # noqa: BLE001 - shown in the chat, as Study Reader did
                if not isinstance(e, (LLMError, Forbidden)):
                    log.exception("chat %s: reply failed", chat_id)
                msg = str(e) if isinstance(e, Forbidden) else f"Claude request failed: {e or type(e).__name__}"
                if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]):
                    mid = self._add(d, chat_id, "error", msg)
                    reply.emit({"type": "error", "message": self._view(d, chat_id, mid), "resets_at": None})
                return
            if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]) is None:  # deleted while it was written
                return
            mid = self._add(d, chat_id, "assistant", turn.text, session_id=turn.session_id, session_uuid=turn.message_uuid)
            d.run("UPDATE chats SET session_id = ?, updated_at = ? WHERE id = ?", [turn.session_id, now_iso(), chat_id])
            reply.replied = True
            reply.emit({"type": "done", "message": self._view(d, chat_id, mid)})
            await self.name(d, chat_id, turn.text, reply)
        finally:
            reply.replied = True
            reply.finished = True
            reply.emit({"type": "end"})
            try:
                asyncio.get_running_loop().call_later(KEEP_FINISHED_S, self._drop, reply)
            except RuntimeError:
                pass

    def _drop(self, reply: Reply) -> None:
        if self.replies.get(reply.chat_id) is reply and not reply.queues:
            self.replies.pop(reply.chat_id, None)

    def _add(self, d: DB, chat_id: int, role: str, text: str, *, stopped: bool = False, session_id: str | None = None, session_uuid: str | None = None) -> int:
        return d.insert(
            "messages", chat_id=chat_id, role=role, text=text, stopped=int(stopped), session_id=session_id, session_uuid=session_uuid, created_at=now_iso()
        )

    def _view(self, d: DB, chat_id: int, message_id: int) -> dict:
        return public(next(m for m in messages(d, chat_id) if m["id"] == message_id))

    async def _turn(self, d: DB, reply: Reply, user_id: int, branch: bool) -> ChatTurn:
        llm = get_llm()
        s = get_settings()
        chat = d.one("SELECT * FROM chats WHERE id = ?", [reply.chat_id])
        msgs = messages(d, reply.chat_id)
        user = next(m for m in msgs if m["id"] == user_id)
        prior = [m for m in msgs if m["id"] < user_id and m["role"] != "error"]
        cwd = sessions_dir(chat["book_id"])
        model = resolve_model(chat["model"])
        effort = s.effort.get("chat")
        ctx = dict(user["_context"])

        session, resume_at = chat["session_id"], None
        if branch:
            # Until the new reply lands, nothing may continue the old conversation.
            d.run("UPDATE chats SET session_id = NULL WHERE id = ?", [reply.chat_id])
            session = None
            last = next((m for m in reversed(prior) if m["role"] == "assistant" and m["_session_uuid"]), None)
            if last is not None:
                session, resume_at = last["_session_id"], last["_session_uuid"]

        figures = {p["id"]: figure_part(d, p["unit_id"], p["start_block"]) for p in user["passages"] if p["kind"] == "figure" and p["unit_id"] is not None}

        async def attempt(session: str | None, resume_at: str | None) -> ChatTurn:
            extra: list[str] = []
            if session and await asyncio.to_thread(llm.session_exists, session, cwd):
                resume, fork, at, replayed = session, bool(resume_at), resume_at, False
            else:
                base = await self.ensure_base(d, reply, chat, model, effort)
                resume, fork, at, replayed = base, bool(base), None, True
                if prior:
                    extra.append(replay(prior))
            last = prior[-1] if prior else None
            if last is not None and last["role"] == "assistant" and last["stopped"]:
                asked = next((m for m in reversed(prior[:-1]) if m["role"] == "user"), None)
                extra.insert(0, stopped_context(asked["text"] if asked else "", last["text"]))
            if chat["chapter_id"] is not None and chat["book_id"] is not None:
                given = set() if replayed else _given(prior)
                fresh = [(k, t) for k, t in unlocked_blocks(d, chat["chapter_id"]) if k not in given]
                if fresh:
                    extra.append(
                        "Passages of the chapter that were held back until I answered the question before them, which I have now read:\n<unlocked>\n"
                        + "\n\n".join(t for _k, t in fresh) + "\n</unlocked>"
                    )
                ctx["unlocked"] = sorted(given | {k for k, _t in fresh})
            if ctx.get("question"):
                extra.append(question_context(d, ctx["question"]))
            ctx["replayed"] = replayed
            d.run("UPDATE messages SET context = ? WHERE id = ?", [jdump(ctx), user_id])
            content = build_content(user["text"], user["passages"], "\n\n".join(extra), figures)
            return await llm.chat(
                model=model, effort=effort, system=SYSTEM_PROMPT, content=content, cwd=cwd, resume=resume, fork=fork, resume_at=at,
                on_delta=lambda t: reply.emit({"type": "delta", "text": t}),
            )  # fmt: skip

        try:
            return await attempt(session, resume_at)
        except RateLimited:
            raise
        except LLMError:
            if not resume_at or reply.text:
                raise
            # The branch point could not be loaded: start over from the base and replay.
            return await attempt(None, None)

    async def ensure_base(self, d: DB, reply: Reply, chat, model: str, effort: str | None) -> str | None:
        """The session new turns of this chat fork from (primed now if it is missing), or None for
        a chat with no book."""
        if chat["book_id"] is None:
            return None
        llm = get_llm()
        cwd = sessions_dir(chat["book_id"])
        prompt, chapter_id = await asyncio.to_thread(base_prompt, d, chat["book_id"], chat["chapter_id"])
        key = sha("chat-base-1", SYSTEM_PROMPT, prompt)
        async with self.base_locks.setdefault(key, asyncio.Lock()):
            row = d.one("SELECT * FROM chat_bases WHERE key = ?", [key])
            if row is not None and await asyncio.to_thread(llm.session_exists, row["session_id"], cwd):
                return row["session_id"]
            reply.emit({"type": "status", "text": "Sharing the chapter with Claude (once per chapter; it can take a minute)…" if chapter_id else "Sharing the book's contents with Claude…"})
            try:
                turn = await llm.chat(model=model, effort=effort, system=SYSTEM_PROMPT, content=[{"type": "text", "text": prompt}], cwd=cwd)
            finally:
                reply.emit({"type": "status", "text": ""})
            d.run(
                """INSERT INTO chat_bases (book_id, chapter_id, key, session_id, model, chars, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(key) DO UPDATE SET session_id = excluded.session_id, model = excluded.model, created_at = excluded.created_at""",
                [chat["book_id"], chapter_id, key, turn.session_id, model, len(prompt), now_iso()],
            )
            return turn.session_id

    # -- titles

    async def name(self, d: DB, chat_id: int, reply_text: str, reply: Reply | None = None) -> None:
        """Give a chat a title from its first exchange, once (a throwaway chat's when it is saved).
        Failures are ignored: the chat keeps the title it has."""
        provisional = self.untitled.get(chat_id)
        chat = d.one("SELECT * FROM chats WHERE id = ?", [chat_id])
        if provisional is None or chat is None or chat["throwaway"]:
            return
        self.untitled.pop(chat_id, None)
        if chat["title"] != provisional:
            return
        first = next((m for m in messages(d, chat_id) if m["role"] == "user"), None)
        if first is None:
            return
        passage = next((p["quote"] for p in first["passages"] if p["quote"]), "")
        parts = []
        if passage:
            parts.append(f"<passage>\n{passage[:600]}\n</passage>")
        parts.append(f"<message>\n{first['text'][:600]}\n</message>")
        parts.append(f"<reply>\n{reply_text[:1500]}\n</reply>")
        try:
            title = clean_title(await get_llm().text("titler", TITLE_PROMPT, "\n".join(parts), use_cache=False))
        except Exception as e:  # noqa: BLE001
            log.info("chat %s: no title (%s)", chat_id, e)
            return
        if title and d.val("SELECT title FROM chats WHERE id = ?", [chat_id]) == provisional:
            d.run("UPDATE chats SET title = ? WHERE id = ?", [title, chat_id])
            if reply is not None:
                reply.emit({"type": "title", "title": title})

    # -- deleting

    async def delete(self, d: DB, chat_id: int) -> None:
        """Delete a chat (a throwaway one when it is left), with the Claude sessions it was in, after
        stopping a reply still on its way. A base's session is never one of them."""
        chat = d.one("SELECT * FROM chats WHERE id = ?", [chat_id])
        if chat is None:
            return
        if self.stop(chat_id):
            await self.wait(chat_id)
        sids = {chat["session_id"], *[r["session_id"] for r in d.all("SELECT DISTINCT session_id FROM messages WHERE chat_id = ? AND session_id IS NOT NULL", [chat_id])]}
        sids.discard(None)
        bases = {r["session_id"] for r in d.all("SELECT session_id FROM chat_bases")}
        d.run("DELETE FROM chats WHERE id = ?", [chat_id])
        self.untitled.pop(chat_id, None)
        cwd = sessions_dir(chat["book_id"])
        llm = get_llm()
        for sid in sids - bases:
            await asyncio.to_thread(llm.forget_session, sid, cwd)

    async def drop_throwaway(self, d: DB) -> int:
        """Throwaway chats left by a server that stopped before the page left them."""
        rows = d.all("SELECT id FROM chats WHERE throwaway = 1")
        for r in rows:
            await self.delete(d, r["id"])
        return len(rows)


def _given(prior: list[dict]) -> set[str]:
    """The held-back blocks the session at the end of `prior` already holds: those recorded on the
    last user message whose reply came back whole (a stopped turn may not have reached the session)."""
    for k in range(len(prior) - 1, -1, -1):
        m = prior[k]
        if m["role"] == "user" and k + 1 < len(prior) and prior[k + 1]["role"] == "assistant" and not prior[k + 1]["stopped"]:
            return set(m["_context"].get("unlocked") or [])
    return set()


_service: ChatService | None = None


def service() -> ChatService:
    global _service
    if _service is None:
        _service = ChatService()
    return _service


def reset_service() -> None:
    """Tests: forget the replies of an earlier app."""
    global _service
    _service = None
