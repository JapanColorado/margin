"""Chats beside the Reader and Practice, after Study Reader's ChatService.

How a message reaches Claude. Each turn is one request to the Messages API (llm.ChatAPI, with the
API key, billed to its Console organization), carrying the whole conversation:

- **The cached prefix.** The system prompt is the instructions (SYSTEM_PROMPT), then the chat's
  base: the chapter's reflowed text from its Reader units, with page markers, and the book's
  contents with each chapter's concepts (the concept map in brief). A chat with no chapter (a book
  without units, a card whose page is not known) gets the book's base: its contents and concept map
  only. A chat with no book has none. The base ends in a one-hour cache breakpoint
  (`system_blocks`).
- **Bases are kept** (`chat_base_texts`, each text stored once by its hash). A chat keeps the base
  it started with, byte for byte (`chats.base_id`), whatever is read or answered since, so its
  prefix stays cached. New chats on a chapter share its latest base while it is warm, even when
  reading has moved past it, so they read it from the cache too. A new base is written only when
  there is none, the latest has gone unused for over an hour (its cache has expired), or what was
  reached since is more than half its chapter text (BASE_REWRITE_SHARE): each new base text is a
  fresh one-hour cache write (`chat_base`).
- **The transcript** follows, from the messages table (`conversation`): each user message with
  what went with it when it was sent (kept in `messages.context.sent`, so it is sent again byte for
  byte and the cache holds), each reply as text, a stopped reply as far as it got. A second
  breakpoint on the newest message caches the conversation turn to turn. Regenerate and edit send
  the transcript cut before the reply; an imported chat simply continues.
- **Text reached later** goes with a turn, never into a base, as the learner sees it
  (`messages.context.sections`): with a chat's first message every section reached that its base
  lacks, in reading order (what a fresh base would have held); with a later one the section it is
  continued from (the Reader's open section, a passage's) if its base lacks it; and passages
  unlocked since (below). Each is sent once per conversation and kept in `context.sent`.
- Nothing of Claude Code's is used: no sessions, no forks, no base sessions. `chat_bases` and the
  session columns (`chats.session_id`, `messages.session_id` / `session_uuid`) stay in the schema,
  unused, as databases are never rewritten.

What the model may know is what the learner can see (CLAUDE.md's server-enforced invariants):

- **Held-back blocks.** The blocks a predict stop keeps back until it is answered are never in a
  base, answered or not, so a base never changes when a question is answered and can never leak
  one. Once a block is unlocked (its question has an attempt), it goes with the next message of
  every chat on that chapter, once per conversation (`messages.context.unlocked` records what each
  message carried). A faded problem's working lives in its stop, never in the book's blocks.
- **Sections not reached.** In a Study book the questions are written a section or two ahead of
  the reading (learner/ahead.py), so which passages a section's stops will hold back is not known
  until then. A section still plain text that has not been opened or read is left out of a base
  (NOT_REACHED); a base holds laid-out sections (held-back passages marked) and those opened or
  read. A Read-only book's chapters hold nothing back: their bases have the whole text.
- **Practice questions.** A message sent beside a card or problem carries only what practice shows
  of it until the page says it has been answered *and* an attempt for it is recorded; then its
  answer, explanation or solution and the learner's answer. Unseen-test (sealed) items and placement
  questions cannot be discussed at all (Forbidden, a 403).
- **Figures.** A figure inside a held-back passage cannot be asked about until it is unlocked.

What chats may spend: `[chat] monthly_usd`, summed over the calendar month in the learner's time
zone from llm_calls (roles chat and titler). Past it a new message is refused before any request.

A reply runs as a task of its own (`Reply`), not tied to the request that started it: the page
follows it over server-sent events, can leave and follow it again (`follow`), and Stop cancels it,
keeping what arrived as a reply marked stopped, which stays in the transcript.
"""

from __future__ import annotations

import asyncio
import base64
import functools
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, AsyncIterator

from .config import get_settings
from .db import DB, get_db
from .llm import ChatAPIError, ChatReply, LLMError, NoAPIKey, chat_api
from .util import jdump, jload, now, now_iso, sha

log = logging.getLogger("margin.chat")

# The first part of the cached prefix: the same for every chat, so it never changes per chat or
# per turn (anything that varies goes in the messages). Study Reader's instructions, without its
# quiz protocol (Quiz me is retired: nothing a chat writes enters practice).
SYSTEM_PROMPT = (
    "You are a study companion inside Margin, an app for reading and practising textbooks. The "
    "reader is studying a book and asks short questions about passages, figures or practice "
    "questions from it. Answer directly and concisely, grounded in the book where it is relevant, "
    "and mention page numbers when you refer to other parts of it. Use Markdown, and LaTeX "
    "($...$ or $$...$$) for math. You have no tools.\n\n"
    "<reader_instructions>\n"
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
NOT_REACHED = "[[a section the reader has not reached yet: not shared; do not guess what it says]]"
BASE_IDLE_S = 3600  # a base unused this long has left the cache: the next new chat on its chapter gets a fresh one
BASE_REWRITE_SHARE = 0.5  # a new chat gets a fresh base when what was reached since the latest is more than this share of its chapter text (characters)
KEEP_FINISHED_S = 120  # a finished reply stays followable this long
CHAT_MAX_TOKENS = 32_000  # Opus 5.5 always thinks, and its thinking counts against this; replies are short
TITLE_MAX_TOKENS = 2_000
BASE_CACHE = {"type": "ephemeral", "ttl": "1h"}  # the instructions and the chapter: shared by every chat on it
TURN_CACHE = {"type": "ephemeral"}  # the conversation so far: read by the chat's next turn
STOPPED_NOTE = "(I stopped your previous reply partway: what is above is as far as it got.)"
STOPPED_EMPTY = "(I stopped your reply to my previous message before any of it arrived.)"


class Forbidden(Exception):
    """A chat may not see this (an unseen-test or placement question, a figure still held back)."""


class Conflict(Exception):
    """A reply is still on its way in this chat."""


class ChatLimitReached(Exception):
    """This month's chats have cost [chat] monthly_usd: no new message until the month turns."""

    def __init__(self, message: str, resets_at: datetime):
        super().__init__(message)
        self.resets_at = resets_at


# ---------------------------------------------------------------------- the chat's model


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


def reached(u, plain: bool) -> bool:
    """A section (Reader unit) the learner could read now, so its text may be shared: laid out
    (its held-back passages known and marked), opened or read, or in a Read-only book's chapter."""
    return plain or u["status"] == "ready" or u["read_at"] is not None or u["opened_at"] is not None


def _section(u, held: dict, paged: bool, page: int | None = None) -> tuple[list[str], int | None]:
    """One section as the learner reads it, each held-back passage replaced by a mark: its parts,
    and the last page marked."""
    parts = [f"\n<section title=\"{u['title']}\">"]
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
    return parts, page


def _paged(d: DB, chapter_id: int) -> bool:
    return d.val("SELECT b.format FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?", [chapter_id]) == "pdf"


def chapter_part(d: DB, chapter_id: int) -> tuple[str | None, list[int]]:
    """The chapter as the learner reads it, from its Reader units (written on the spot if there are
    none, without a model), with [[page N]] markers in a PDF, each held-back passage replaced by a
    mark, and (in a Study book) each section not reached yet (still plain text, unopened and
    unread: its stops, and so what they will hold back, are not written yet) replaced by another.
    Also the units whose text it holds. (None, []) if nothing of it can be shared."""
    from .learner import ahead
    from .pipeline import reader

    try:
        if not reader.ensure_units(d, chapter_id):
            return None, []
    except Exception:  # an unreadable chapter: the book's base serves instead
        log.exception("chapter %s: no units for its chat base", chapter_id)
        return None, []
    paged = _paged(d, chapter_id)
    held = held_back(d, chapter_id)
    plain = ahead.plain_chapter(d, chapter_id)
    text, units, page = "", [], None
    for u in d.all("SELECT id, title, blocks, status, read_at, opened_at FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id]):
        if reached(u, plain):
            parts, page = _section(u, held, paged, page)
        else:
            parts = [f"\n<section title=\"{u['title']}\">", NOT_REACHED, "</section>"]
        piece = "\n\n".join(parts)
        whole = f"{text}\n\n{piece}" if text else piece
        if len(whole.strip()) > MAX_BASE_CHARS:
            if not text:  # the first section alone is too long: as much of it as fits
                text = whole.strip()[:MAX_BASE_CHARS]
                units.append(u["id"])
            text += "\n\n[[the rest of the chapter is too long to share]]"
            break
        text = whole
        if reached(u, plain):
            units.append(u["id"])
    if not units:
        return None, []  # nothing of the chapter can be shared yet: the book's base serves
    return text.strip(), units


def chapter_text(d: DB, chapter_id: int) -> str | None:
    """The chapter as a base holds it (chapter_part), or None."""
    return chapter_part(d, chapter_id)[0]


def section_text(d: DB, unit_id: int) -> str:
    """A section the chat's base lacks, as the learner sees it, held-back passages still marked
    (unlocked ones go with a turn on their own, `unlocked_blocks`)."""
    u = d.one("SELECT id, chapter_id, title, blocks FROM reader_units WHERE id = ?", [unit_id])
    parts, _page = _section(u, held_back(d, u["chapter_id"]), _paged(d, u["chapter_id"]))
    return "\n\n".join(parts).strip()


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


def _base(d: DB, book_id: int, chapter_id: int | None) -> tuple[str, int | None, list[int]]:
    """A base as it would be written now: its text, the chapter it holds (None: the book's base),
    and the sections (units) whose text it holds."""
    book = d.one("SELECT title, author FROM books WHERE id = ?", [book_id])
    title = f"\"{book['title']}\"" + (f" by {book['author']}" if book["author"] else "")
    text, units = chapter_part(d, chapter_id) if chapter_id is not None else (None, [])
    m = book_map(d, book_id, chapter_id if text else None)
    if text:
        ch = d.one("SELECT number, title, page_start, page_end FROM chapters WHERE id = ?", [chapter_id])
        label = (f"chapter {ch['number']}, " if ch["number"] is not None else "") + f"\"{ch['title']}\" (pages {ch['page_start']}–{ch['page_end']})"
        ahead_note = (
            " Sections the reader has not reached yet are left out, marked; one they reach later is sent to you then."
            if NOT_REACHED in text else ""
        )  # fmt: skip
        return (
            f"The reader is studying the book {title}, and this chat is about one of its chapters: {label}. Here is "
            "that chapter as they read it in the app. Page boundaries are marked as [[page N]]. A few passages are held "
            "back until the reader answers a question placed before them: their places are marked, and each is sent to "
            f"you once they have read it.{ahead_note}\n\n"
            f"<chapter>\n{text}\n</chapter>\n\n"
            "The book's contents, with the concepts of each chapter (the app's concept map), in brief:\n"
            f"<book_map>\n{m}\n</book_map>"
        ), chapter_id, units
    return (
        f"The reader is studying the book {title}. Its text is not shared with you: the reader quotes the passages "
        "they ask about. Here are its contents, with the concepts of each chapter (the app's concept map), in brief:\n"
        f"<book_map>\n{m}\n</book_map>"
    ), None, []


def base_text(d: DB, book_id: int, chapter_id: int | None) -> tuple[str, int | None]:
    """A base as a new one would be written now, and the chapter it holds (None: the book's base).
    Answering a question never changes it."""
    text, held, _units = _base(d, book_id, chapter_id)
    return text, held


# ---------------------------------------------------------------------- which base a chat has


def latest_base(d: DB, book_id: int, chapter_id: int | None) -> Any | None:
    """The base new chats on the chapter (or the book, chapter None) share."""
    return d.one("SELECT * FROM chat_base_texts WHERE book_id = ? AND chapter_id IS ? ORDER BY latest_at DESC, id DESC LIMIT 1", [book_id, chapter_id])


def make_base(d: DB, book_id: int, chapter_id: int | None) -> Any:
    """Write the chapter's base as it can be shared now, stored once (by the hash of its book,
    chapter and text), and make it the chapter's latest. Older bases no chat holds are dropped."""
    text, _held, units = _base(d, book_id, chapter_id)
    key = sha("chat-base", book_id, chapter_id, text)
    t = now_iso()
    with d.tx() as con:
        con.execute(
            "INSERT INTO chat_base_texts (key, book_id, chapter_id, text, units, created_at, latest_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT (key) DO UPDATE SET latest_at = excluded.latest_at, used_at = excluded.used_at",
            [key, book_id, chapter_id, text, jdump(units), t, t, t],
        )
        row = con.execute("SELECT * FROM chat_base_texts WHERE key = ?", [key]).fetchone()
        con.execute(
            "DELETE FROM chat_base_texts WHERE book_id = ? AND chapter_id IS ? AND id != ? AND id NOT IN (SELECT base_id FROM chats WHERE base_id IS NOT NULL)",
            [book_id, chapter_id, row["id"]],
        )
    return row


def unit_reached(d: DB, unit_id: int) -> bool:
    from .learner import ahead

    u = d.one("SELECT id, chapter_id, status, read_at, opened_at FROM reader_units WHERE id = ?", [unit_id])
    return u is not None and reached(u, ahead.plain_chapter(d, u["chapter_id"]))


def sections_from(d: DB, chat, m: dict) -> list[int]:
    """The sections of the chat's chapter a message comes from, in reading order: the one the
    Reader had open when it was sent (`context.at`), and those its passages are in."""
    if chat["chapter_id"] is None:
        return []
    ids = sorted({int(x) for x in [m["_context"].get("at"), *(p.get("unit_id") for p in m["passages"])] if x is not None})
    if not ids:
        return []
    marks = ",".join("?" for _ in ids)
    return [r["id"] for r in d.all(f"SELECT id FROM reader_units WHERE chapter_id = ? AND id IN ({marks}) ORDER BY ord", [chat["chapter_id"], *ids])]


def reached_since(d: DB, chapter_id: int, base) -> list[int]:
    """The sections of the chapter the learner has reached that a base lacks, in reading order."""
    from .learner import ahead

    held = set(jload(base["units"], []))
    plain = ahead.plain_chapter(d, chapter_id)
    rows = d.all("SELECT id, status, read_at, opened_at FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])
    return [u["id"] for u in rows if u["id"] not in held and reached(u, plain)]


def _chapter_chars(text: str) -> int:
    """The size of a base's chapter text (0: the book's base)."""
    a, b = text.find("<chapter>\n"), text.rfind("\n</chapter>")
    return b - a - len("<chapter>\n") if 0 <= a < b else 0


def _outgrown(d: DB, chapter_id: int | None, base) -> bool:
    """What the learner has reached since a base was written is more than BASE_REWRITE_SHARE of its
    chapter text: a fresh base is cheaper than sending it with each new chat's first message."""
    if chapter_id is None:
        return False
    extra = sum(len(section_text(d, u)) for u in reached_since(d, chapter_id, base))
    return extra > BASE_REWRITE_SHARE * _chapter_chars(base["text"])


def chat_base(d: DB, chat) -> Any | None:
    """The base a chat's turns send (None: a chat with no book). A chat keeps the base it started
    with, byte for byte. Its first turn takes the chapter's latest base while that is warm (used
    within BASE_IDLE_S), even when reading has moved past it: what the learner has reached since
    goes with that first message instead (`reached_since`). A new base is written only when there
    is none, the latest has gone unused for over an hour (its cache has expired), or what was
    reached since is more than BASE_REWRITE_SHARE of its chapter text."""
    if chat["book_id"] is None:
        return None
    row = d.one("SELECT * FROM chat_base_texts WHERE id = ?", [chat["base_id"]]) if chat["base_id"] is not None else None
    if row is None:
        row = latest_base(d, chat["book_id"], chat["chapter_id"])
        if (
            row is None
            or now() - datetime.fromisoformat(row["used_at"]) > timedelta(seconds=BASE_IDLE_S)
            or _outgrown(d, chat["chapter_id"], row)
        ):
            row = make_base(d, chat["book_id"], chat["chapter_id"])
        d.run("UPDATE chats SET base_id = ? WHERE id = ?", [row["id"], chat["id"]])
    d.run("UPDATE chat_base_texts SET used_at = ? WHERE id = ?", [now_iso(), row["id"]])
    return row


def system_blocks(base: str | None) -> list[dict]:
    """The system prompt: the instructions, then the chat's base (if it is about a book), the
    last block carrying the one-hour cache breakpoint. Nothing in it varies by turn."""
    blocks = [{"type": "text", "text": SYSTEM_PROMPT}]
    if base is not None:
        blocks.append({"type": "text", "text": base})
    blocks[-1]["cache_control"] = dict(BASE_CACHE)
    return blocks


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
    "custom": "flashcard",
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
    """The practice question on display beside a message (q: {card_id | item_id, answered}, and a
    card's version), as the model may see it: what practice shows of it, and only once it has been
    answered (the page says so and an attempt is recorded) its answer and the learner's."""
    if q.get("card_id") is not None:
        return _card_context(d, int(q["card_id"]), bool(q.get("answered")), q.get("version"))
    return _item_context(d, int(q["item_id"]), bool(q.get("answered")))


def card_version(row, version: str | None, answered: bool) -> dict:
    """The version of a card the page showed, by the fingerprint practice gave it (a card's
    `version`). Without one that matches: before an answer, what practice shows now; after one, the
    card as written. Never a new version written since the answer (cards/variants.py writes one
    after every answer): the learner has not seen it, and its answer is not theirs to know yet."""
    from .cards import variants

    original = jload(row["data"], {})
    if version:
        for data in (variants.shown(row), original, jload(row["variant"], None) if variants.is_varied(row) else None):
            if data is not None and variants.version(data) == version:
                return data
    return original if answered else variants.shown(row)


def _card_context(d: DB, card_id: int, answered: bool, version: str | None = None) -> str:
    from .api.cards import answer_view, prompt_view
    from .cards import model as cmodel
    from .cards import notetypes, store

    row = check_question(d, card_id=card_id)
    last = d.one("SELECT * FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at DESC, id DESC LIMIT 1", [card_id])
    data = card_version(row, version, answered and last is not None)
    shown = prompt_view(data)
    deck = store.deck(d, row["deck_id"])
    kind = str(data.get("type") or "")
    where = (deck["name"].replace("::", " › ") if deck else "") or ""
    lines = [f"Question ({CARD_LABELS.get(kind, kind)}){f', from the deck {where}' if where else ''}:"]
    if kind == "image_labels":
        lines.append(f"An image with labels hidden (shape {shown.get('active')} is asked)" + (f", headed: {shown['question']}" if str(shown.get("question") or "").strip() else "") + ".")
    else:
        lines.append(notetypes.strip_marks(str(shown.get("question") or "")))
    choices = shown.get("choices") or []
    lines += [f"- {c}" for c in choices]  # unlettered: practice shows them in a new order each time
    if shown.get("unit"):
        lines.append(f"(The answer is in {shown['unit']}.)")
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
    elif kind == "custom":  # the back without the front it repeats
        right = cmodel.answer_text(data)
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
    if v.get("book_figures"):
        lines.append("Shown with it: the book's " + ", ".join(f["label"] for f in v["book_figures"]) + ".")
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


IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


@functools.lru_cache(maxsize=32)
def _clip_png(path: str, page: int, clip: tuple[float, ...]) -> bytes | None:
    """A figure cut from its page (kept: a chat's figures are sent again with every turn)."""
    from .pipeline import reader

    try:
        return reader.render_clip_png(path, page, list(clip))
    except Exception:
        return None


def figure_part(d: DB, unit_id: int, block: int, *, check: bool = True) -> tuple[str, bytes | None]:
    """A Reader figure for the model: a line naming it (and the book's description, if the
    transcription wrote one) and its picture cut from the page (None if the book has no file, or
    the figure is described in words only). Forbidden while the figure is held back (`check`: an
    earlier message's figure was checked when it was sent)."""
    u = d.one("SELECT u.blocks, b.source_path, b.format FROM reader_units u JOIN books b ON b.id = u.book_id WHERE u.id = ?", [unit_id])
    b = next((x for x in jload(u["blocks"], []) if x.get("i") == block), None) if u else None
    if b is None or b.get("type") != "figure":
        raise LookupError("figure")
    if check and block in hidden_now(d, unit_id):
        raise Forbidden("That figure is in a passage still held back: answer the question before it first.")
    label = b.get("label") or "A figure"
    where = f" from page {b['page']}" if b.get("page") is not None else ""
    png = None
    if b.get("figure") and u["format"] == "pdf" and Path(u["source_path"]).exists():
        png = _clip_png(u["source_path"], int(b["figure"]["page"]), tuple(float(x) for x in b["figure"]["clip"]))
    elif b.get("figure", {}).get("file") and u["format"] == "web":
        png = _web_png(Path(u["source_path"]) / b["figure"]["file"])
    desc = str(b.get("md") or "").strip()
    text = f"{label}{where}" + (" (its picture follows)" if png else "") + (f". The book's text gives it as: {desc}" if desc else "")
    return text, png


def _web_png(path: Path) -> bytes | None:
    """A web book's image as a PNG for the model (None if it is not one the model reads)."""
    if not path.is_file() or path.suffix.lower() in (".svg", ".avif"):
        return None
    try:
        import pymupdf

        pix = pymupdf.Pixmap(str(path))
        if pix.alpha or pix.n > 3:
            pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        return pix.tobytes("png")
    except Exception:  # noqa: BLE001 - an image pymupdf cannot read goes as its description
        return None


def _text(t: str) -> dict:
    return {"type": "text", "text": t}


def _image(data: bytes, media_type: str) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": media_type, "data": base64.standard_b64encode(data).decode()}}


def user_content(d: DB, m: dict, *, after_stopped: str = "") -> list[dict]:
    """A user message as content blocks: a note if the reply before it was stopped, what went with
    it when it was sent (`context.sent`: unlocked passages, the practice question), its passages
    and figures, then its text. The same blocks every time it is sent, so the cache holds."""
    blocks: list[dict] = []
    if after_stopped:
        blocks.append(_text(after_stopped))
    blocks += [_text(x) for x in m["_context"].get("sent") or [] if str(x).strip()]
    for p in m["passages"]:
        where = f" from page {p['page']}" if p.get("page") else ""
        if p["kind"] == "figure" and p["unit_id"] is not None and p["start_block"] is not None:
            try:
                text, png = figure_part(d, p["unit_id"], p["start_block"], check=False)
            except LookupError:  # its unit was written again: the label is what is left
                text, png = (p["quote"] or "A figure") + where, None
            blocks.append(_text(f"The figure I mean: {text}"))
            if png:
                blocks.append(_image(png, "image/png"))
        elif p["kind"] == "image":
            name = m["_images"].get(p["id"])
            path = get_settings().home / "media" / name if name else None
            kind = IMAGE_TYPES.get(path.suffix.lower()) if path else None
            if path is not None and kind and path.is_file():
                blocks += [_text(f"A picture I cut from the book{where}:"), _image(path.read_bytes(), kind)]
            else:
                blocks.append(_text(f"[A picture I cut from the book{where}, no longer available.]"))
            if p["quote"]:
                blocks.append(_text(f"Its text:\n<passage>\n{p['quote']}\n</passage>"))
        elif p["quote"]:
            blocks.append(_text(f"Selected passage{where}:\n<passage>\n{p['quote']}\n</passage>"))
    blocks.append(_text(m["text"]))
    return blocks


def conversation(d: DB, history: list[dict]) -> list[dict]:
    """The transcript up to and including the message being answered, as Messages API turns: a
    stopped reply as far as it got (one that never started is left out), error notes left out.
    The newest message's last block carries the turn-to-turn cache breakpoint."""
    out: list[dict] = []
    note = ""
    for m in history:
        if m["role"] == "user":
            out.append({"role": "user", "content": user_content(d, m, after_stopped=note)})
            note = ""
        elif m["role"] == "assistant" and out:  # a transcript starts with the reader
            if m["text"].strip():
                out.append({"role": "assistant", "content": [_text(m["text"])]})
            note = (STOPPED_NOTE if m["text"].strip() else STOPPED_EMPTY) if m["stopped"] else ""
    out[-1]["content"][-1]["cache_control"] = dict(TURN_CACHE)
    return out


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
    images: dict[int, dict[int, str]] = {}
    for p in d.all("SELECT p.* FROM passages p JOIN messages m ON m.id = p.message_id WHERE m.chat_id = ? ORDER BY p.id", [chat_id]):
        by_msg.setdefault(p["message_id"], []).append(passage_view(p))
        if p["kind"] == "image" and p["image"]:
            images.setdefault(p["message_id"], {})[p["id"]] = p["image"]
    out = []
    for m in rows:
        ctx = jload(m["context"], {}) or {}
        out.append({
            "id": m["id"], "role": m["role"], "text": m["text"], "stopped": bool(m["stopped"]), "created_at": m["created_at"],
            "passages": by_msg.get(m["id"], []), "question": ctx.get("question"),
            # kept on the server: what the turn sent, the files of its pictures
            "_context": ctx, "_images": images.get(m["id"], {}),
        })  # fmt: skip
    return out


def public(m: dict) -> dict:
    return {k: v for k, v in m.items() if not k.startswith("_")}


# ---------------------------------------------------------------------- what chats may spend


def month_bounds(when: datetime | None = None) -> tuple[datetime, datetime]:
    """The calendar month holding `when` (now), in the learner's time zone, as UTC instants."""
    from .api.learn import local_now

    start = local_now(when).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def month_usage(d: DB) -> dict:
    """This month's chats on the API (replies and titles), against [chat] monthly_usd, and whether
    there is a key to send them with. Chats made through Claude Code before December 2026 drew on
    the plan, not the key's credits, and are not counted."""
    from .config import api_key

    s = get_settings()
    start, end = month_bounds()
    spent = float(
        d.val(
            "SELECT COALESCE(SUM(cost_usd), 0) FROM llm_calls WHERE role IN ('chat', 'titler') AND ts >= ? AND ts < ? "
            "AND json_valid(usage) AND json_extract(usage, '$.api') = 'messages'",
            [start.isoformat(timespec="seconds"), end.isoformat(timespec="seconds")],
            0.0,
        )
    )
    source = api_key(s)[1]
    return {
        "has_key": source is not None, "key_source": source, "spent_usd": round(spent, 4), "limit_usd": s.chat_monthly_usd,
        "resets_at": end.isoformat(timespec="seconds"), "over": spent >= s.chat_monthly_usd,
    }  # fmt: skip


def check_limit(d: DB) -> None:
    """ChatLimitReached once this month's chats have cost [chat] monthly_usd."""
    from .api.learn import local_now

    u = month_usage(d)
    if not u["over"]:
        return
    resets = datetime.fromisoformat(u["resets_at"])
    day = local_now(resets)
    raise ChatLimitReached(
        f"This month's chats have cost ${u['spent_usd']:.2f}, which reaches their limit of ${u['limit_usd']:.2f}, so this message was not sent. "
        f"Chats work again on {day.day} {day.strftime('%B')}, when the month turns. To change the limit, see \"Most chats may spend a month\" "
        "in Settings, on the Claude tab.",
        resets,
    )


# ---------------------------------------------------------------------- the replies on their way


@dataclass
class Reply:
    """A reply on its way to a chat: what has arrived, the events so far (so a page that comes
    late, or comes back, sees all of it), and who is following."""

    chat_id: int
    text: str = ""
    events: list[dict] = field(default_factory=list)
    queues: list[asyncio.Queue] = field(default_factory=list)
    task: asyncio.Task | None = None
    replied: bool = False  # the reply (or its failure) is saved: only its title may still come
    finished: bool = False
    stopping: bool = False

    def emit(self, ev: dict) -> None:
        if ev["type"] == "delta":
            self.text += ev["text"]
        self.events.append(ev)
        for q in self.queues:
            q.put_nowait(ev)


class ChatService:
    def __init__(self) -> None:
        self.replies: dict[int, Reply] = {}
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

    def start(self, chat_id: int, user_message_id: int) -> Reply:
        """Answer a user message: the reply to the transcript up to it (regenerate and edit have
        deleted what came after it)."""
        if self.running(chat_id):
            raise Conflict()
        reply = Reply(chat_id)
        self.replies[chat_id] = reply
        reply.task = asyncio.create_task(self._run(reply, user_message_id))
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

    async def _run(self, reply: Reply, user_id: int) -> None:
        d = get_db()
        chat_id = reply.chat_id

        def failed(text: str, reason: str, resets_at: datetime | None = None) -> None:
            if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]):
                mid = self._add(d, chat_id, "error", text)
                when = resets_at.isoformat(timespec="minutes") if resets_at else None
                reply.emit({"type": "error", "message": self._view(d, chat_id, mid), "reason": reason, "resets_at": when})

        try:
            try:
                turn = await self._turn(d, reply, user_id)
            except asyncio.CancelledError:
                if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]):
                    mid = self._add(d, chat_id, "assistant", reply.text, stopped=True)
                    reply.emit({"type": "stopped", "message": self._view(d, chat_id, mid)})
                reply.replied = True
                if not reply.stopping:
                    raise  # the server is shutting down
                return
            except ChatLimitReached as e:
                failed(str(e), "limit", e.resets_at)
                return
            except NoAPIKey as e:
                failed(str(e), "key")
                return
            except ChatAPIError as e:
                failed(str(e), e.kind, e.retry_at)
                return
            except Exception as e:  # noqa: BLE001 - shown in the chat, as Study Reader did
                if not isinstance(e, (LLMError, Forbidden)):
                    log.exception("chat %s: reply failed", chat_id)
                failed(str(e) if isinstance(e, Forbidden) else f"Claude request failed: {e or type(e).__name__}", "forbidden" if isinstance(e, Forbidden) else "failed")
                return
            if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]) is None:  # deleted while it was written
                return
            mid = self._add(d, chat_id, "assistant", turn.text)
            d.run("UPDATE chats SET updated_at = ? WHERE id = ?", [now_iso(), chat_id])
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

    def _add(self, d: DB, chat_id: int, role: str, text: str, *, stopped: bool = False) -> int:
        return d.insert("messages", chat_id=chat_id, role=role, text=text, stopped=int(stopped), created_at=now_iso())

    def _view(self, d: DB, chat_id: int, message_id: int) -> dict:
        return public(next(m for m in messages(d, chat_id) if m["id"] == message_id))

    async def _turn(self, d: DB, reply: Reply, user_id: int) -> ChatReply:
        s = get_settings()
        chat = d.one("SELECT * FROM chats WHERE id = ?", [reply.chat_id])
        msgs = messages(d, reply.chat_id)
        user = next(m for m in msgs if m["id"] == user_id)
        history = [m for m in msgs if m["id"] < user_id and m["role"] != "error"]
        check_limit(d)
        api = chat_api()
        api.client()  # NoAPIKey before anything is written

        for m in history:
            if m["role"] == "user" and "sent" not in m["_context"] and (m["_context"].get("question") or "unlocked" in m["_context"]):
                self._freeze(d, m)
        # The chat's first message (or its first since it got a base): every section reached that
        # its base lacks goes with it, so it sees what a fresh base would hold. Later ones: the
        # section the message comes from, if its base lacks it.
        first = chat["base_id"] is None or not any(m["role"] == "user" for m in history)
        base = await asyncio.to_thread(chat_base, d, chat)
        # What goes with this message, kept with it: sections reached that the chat's base lacks,
        # held-back passages unlocked since the conversation last had them, and the practice
        # question as it stands now.
        ctx = {k: v for k, v in user["_context"].items() if k not in ("replayed",)}
        sent: list[str] = []
        unlocked: list[str] = []
        sections: list[int] = []
        if chat["chapter_id"] is not None and base is not None:
            have = set(jload(base["units"], [])) | {u for m in history if m["role"] == "user" for u in m["_context"].get("sections") or []}
            wanted = reached_since(d, chat["chapter_id"], base) if first else [u for u in sections_from(d, chat, user) if unit_reached(d, u)]
            sections = [u for u in wanted if u not in have]
            if sections:
                sent.append(
                    "Sections of the chapter I have reached that the text you have lacks, as I read them:\n<sections>\n"
                    + "\n\n".join(section_text(d, u) for u in sections) + "\n</sections>"
                )
            given = {k for m in history if m["role"] == "user" for k in m["_context"].get("unlocked") or []}
            fresh = [(k, t) for k, t in unlocked_blocks(d, chat["chapter_id"]) if k not in given]
            if fresh:
                sent.append(
                    "Passages of the chapter that were held back until I answered the question before them, which I have now read:\n<unlocked>\n"
                    + "\n\n".join(t for _k, t in fresh) + "\n</unlocked>"
                )
                unlocked = [k for k, _t in fresh]
        if ctx.get("question"):
            sent.append(question_context(d, ctx["question"]))
        ctx.update(sent=sent, unlocked=unlocked, sections=sections)
        d.run("UPDATE messages SET context = ? WHERE id = ?", [jdump(ctx), user_id])
        user["_context"] = ctx

        system = system_blocks(base["text"] if base is not None else None)
        turns = await asyncio.to_thread(conversation, d, [*history, user])
        return await api.stream(
            role="chat", model=resolve_model(chat["model"]), effort=s.effort.get("chat"), system=system, messages=turns, max_tokens=CHAT_MAX_TOKENS,
            on_delta=lambda t: reply.emit({"type": "delta", "text": t}),
        )  # fmt: skip

    @staticmethod
    def _freeze(d: DB, m: dict) -> None:
        """A message sent before what went with it was kept (Claude Code's sessions held it, or an
        import): its practice question as it stands now, kept from here on so the transcript is
        sent the same way every turn. Unlocked passages it carried are sent again with the next."""
        sent: list[str] = []
        if m["_context"].get("question"):
            try:
                sent.append(question_context(d, m["_context"]["question"]))
            except (LookupError, Forbidden):
                pass
        ctx = {k: v for k, v in m["_context"].items() if k not in ("replayed", "unlocked")}
        ctx.update(sent=sent, unlocked=[])
        d.run("UPDATE messages SET context = ? WHERE id = ?", [jdump(ctx), m["id"]])
        m["_context"] = ctx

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
        s = get_settings()
        try:
            check_limit(d)
            named = await chat_api().stream(
                role="titler", model=s.models["titler"], effort=s.effort.get("titler"), system=[_text(TITLE_PROMPT)],
                messages=[{"role": "user", "content": [_text("\n".join(parts))]}], max_tokens=TITLE_MAX_TOKENS,
            )  # fmt: skip
            title = clean_title(named.text)
        except Exception as e:  # noqa: BLE001
            log.info("chat %s: no title (%s)", chat_id, e)
            return
        if title and d.val("SELECT title FROM chats WHERE id = ?", [chat_id]) == provisional:
            d.run("UPDATE chats SET title = ? WHERE id = ?", [title, chat_id])
            if reply is not None:
                reply.emit({"type": "title", "title": title})

    # -- deleting

    async def delete(self, d: DB, chat_id: int) -> None:
        """Delete a chat (a throwaway one when it is left), after stopping a reply still on its way."""
        if d.one("SELECT 1 FROM chats WHERE id = ?", [chat_id]) is None:
            return
        if self.stop(chat_id):
            await self.wait(chat_id)
        d.run("DELETE FROM chats WHERE id = ?", [chat_id])
        self.untitled.pop(chat_id, None)

    async def drop_throwaway(self, d: DB) -> int:
        """Throwaway chats left by a server that stopped before the page left them."""
        rows = d.all("SELECT id FROM chats WHERE throwaway = 1")
        for r in rows:
            await self.delete(d, r["id"])
        return len(rows)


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
