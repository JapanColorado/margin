"""Narration: what a Reader unit says aloud (docs/margin-plan.md 5.6).

A unit's blocks are said by speech.py's rules: each word of a block's Markdown said as Study Reader
said a word of a page (abbreviations and addresses expanded, Unicode maths named), each formula
($…$) through `tex_to_speech`, Markdown's marks and link targets silent, a heading and a list item
closed with a full stop, and sentences found with `sentence_ends`. Every source word keeps where it
is in its block's Markdown, so the Reader can highlight the sentence and the word being said.

Blocks the rules cannot say well, tables and dense mathematics (`needs_model`), are put into words
by the narrator (a model role, Haiku at low effort, in the interactive lane), and are highlighted as
a whole. Figures, folded filler and footnotes, and code are not read.

A narration is written when it is first wanted (the Reader reading aloud, a little ahead of where it
is, or a book sent to render on Colab) and never in bulk on its own. It is kept in `narrations`
under the hash of the unit's blocks and RULES_VERSION, so a unit whose text changed (Fetch a fresh
copy) is narrated again.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from dataclasses import dataclass, field

from ..db import DB
from ..util import jdump, jload, now_iso
from . import speech

log = logging.getLogger("margin.audio")

RULES_VERSION = 1
PAUSE = 0.12  # seconds after a sentence
LONG_PAUSE = 0.35  # after a block
CONTEXT_CHARS = 500  # of the text before a block the narrator is shown

NARRATOR_SYSTEM = """You put a table or a passage of mathematics from a book into the words a narrator says when reading the book aloud to a listener who cannot see the page.

- A table: say what it shows in one short sentence, then go through it row by row, naming each value's column, so the listener could rebuild it. Keep every number and label.
- Mathematics: say it as a mathematician would read it aloud, plainly ("x squared plus y squared equals one"), in order, without explaining or simplifying it. Keep every symbol's meaning.
- Write plain sentences only: no Markdown, no LaTeX, no symbols, no lists, no preamble ("Here is…"), nothing that is not said."""

NARRATOR_SCHEMA = {"type": "object", "properties": {"spoken": {"type": "string"}}, "required": ["spoken"], "additionalProperties": False}

_MD_TOKEN = re.compile(
    r"\$\$(?P<dm>.+?)\$\$"
    r"|(?<![\\$])\$(?=[^\s$])(?P<im>(?:\\.|[^$\\])+?)(?<=\S)\$(?!\d)"
    r"|!\[(?P<alt>[^\]]*)\]\([^)]*\)"
    r"|\[(?P<link>[^\]\n]+)\]\([^)\s]*\)"
    r"|(?P<word>\S+)",
    re.S,
)
_ITEM = re.compile(r"^[ \t]*(?:>[ \t]*)*(?:[-*+]|\d+[.)])[ \t]+", re.M)  # a list item's start
_MARKS = "*_`~"
_STRUCTURE = re.compile(r"^(?:>+|[-*+]|\d+[.)]|#+|\|)$")


@dataclass
class Tok:
    s: int  # in the block's Markdown
    e: int
    said: str
    word: str  # the source word, for finding sentence ends


@dataclass
class Sentence:
    block: int
    start: int
    end: int
    text: str = ""
    pause: float = PAUSE
    words: list[list[int]] = field(default_factory=list)  # [a, b, s, e]

    def view(self) -> dict:
        return {"block": self.block, "start": self.start, "end": self.end, "text": self.text, "pause": self.pause, "words": self.words}


def unit_key(blocks: list[dict]) -> str:
    raw = jdump([RULES_VERSION, [[b.get("i"), b.get("type"), b.get("role"), b.get("md")] for b in blocks]])
    return hashlib.sha1(raw.encode()).hexdigest()[:20]


def spoken_blocks(blocks: list[dict]) -> list[dict]:
    """The blocks read aloud: not figures, folded filler or footnotes, or code."""
    return [
        b for b in blocks
        if b.get("type") != "figure" and b.get("role") not in ("cut", "aside", "described") and str(b.get("md") or "").strip()
        and not str(b.get("md") or "").lstrip().startswith("```")
    ]  # fmt: skip


def needs_model(b: dict) -> bool:
    """A table, or mathematics too dense for the rules to read well."""
    md = str(b.get("md") or "")
    if b.get("type") == "table":
        return True
    maths = [m.group("dm") or m.group("im") or "" for m in _MD_TOKEN.finditer(md) if m.group("dm") or m.group("im")]
    tex = "".join(maths)
    if not tex:
        return False
    if b.get("type") == "math":
        return len(tex) > 220 or tex.count("\\\\") >= 2 or bool(re.search(r"\\begin\{(array|aligned|align|cases|pmatrix|bmatrix|matrix)", tex))
    return len(tex) > 160 and len(tex) > 0.6 * len(md)


def tokens(md: str) -> list[Tok]:
    """A block's Markdown as the words to say, each with where it is."""
    out: list[Tok] = []
    bullets = [(m.start(), m.end()) for m in _ITEM.finditer(md)]  # a list item's bullet or number, and a quote's ">"

    def add(s: int, e: int, said: str, word: str) -> None:
        if not said.strip():
            return
        if out and not any(c.isalnum() for c in said) and s == out[-1].e:  # punctuation stuck to the word before ("$x$.")
            out[-1].said += said
            out[-1].e = e
            out[-1].word += word
            return
        out.append(Tok(s, e, said, word))

    for m in _MD_TOKEN.finditer(md):
        if m.group("dm") is not None or m.group("im") is not None:
            add(m.start(), m.end(), speech.tex_to_speech(m.group("dm") or m.group("im")), m.group(0))
        elif m.group("alt") is not None:
            continue
        elif m.group("link") is not None:
            base = m.start("link")
            for w in re.finditer(r"\S+", m.group("link")):
                _word(md, base + w.start(), base + w.end(), add)
        else:
            if _STRUCTURE.match(m.group(0)) or any(a <= m.start() < z for a, z in bullets):
                continue
            _word(md, m.start(), m.end(), add)
    return out


def _word(md: str, s: int, e: int, add) -> None:
    raw = md[s:e]
    lead = len(raw) - len(raw.lstrip(_MARKS + ">"))
    trail = len(raw) - len(raw.rstrip(_MARKS))
    core = raw[lead : len(raw) - trail] if len(raw) > lead + trail else ""
    if not core:
        return
    said = speech.speak_word(re.sub(r"\\([\\$*_`#\[\](){}|>~-])", r"\1", core))
    add(s + lead, e - trail, said, core)


def _sentences(block: int, md: str, toks: list[Tok], *, close: bool) -> list[Sentence]:
    out: list[Sentence] = []
    if not toks:
        return out
    ends = speech.sentence_ends([t.word for t in toks])
    for start_idx, end_idx in zip([0, *ends], ends):
        part = toks[start_idx:end_idx]
        sen = Sentence(block, part[0].s, part[-1].e)
        text = ""
        for t in part:
            if text:
                text += " "
            a = len(text)
            text += t.said
            sen.words.append([a, len(text), t.s, t.e])
        sen.text = text
        out.append(sen)
    if close and out and not re.search(r"[.!?…:;][\"'”’)\]»]*$", out[-1].text):
        out[-1].text += "."
    return out


def rule_sentences(b: dict) -> list[Sentence]:
    """A block said by the rules: a heading or each list item closed with a full stop."""
    md = str(b.get("md") or "")
    i = int(b.get("i", 0))
    starts = sorted({0, *[m.start() for m in _ITEM.finditer(md)]})
    every = tokens(md)
    out: list[Sentence] = []
    for k, a in enumerate(starts):
        z = starts[k + 1] if k + 1 < len(starts) else len(md)
        toks = [t for t in every if a <= t.s < z]
        out += _sentences(i, md, toks, close=b.get("type") in ("heading", "list") or len(starts) > 1)
    if out:
        out[-1].pause = LONG_PAUSE
    return out


def said_sentences(b: dict, spoken: str) -> list[Sentence]:
    """A block put into words by the narrator: its sentences, each highlighting the whole block."""
    md = str(b.get("md") or "")
    words = speech.speak_text(spoken).split()
    out, start = [], 0
    for end in speech.sentence_ends(words):
        out.append(Sentence(int(b.get("i", 0)), 0, len(md), " ".join(words[start:end])))
        start = end
    if out:
        out[-1].pause = LONG_PAUSE
    return out


def fallback_said(b: dict) -> str:
    """A table or formula said by the rules alone (when the narrator cannot be reached): a table's
    cells row by row, a formula through tex_to_speech."""
    md = str(b.get("md") or "")
    if b.get("type") == "table":
        rows = [[c.strip() for c in ln.strip().strip("|").split("|")] for ln in md.splitlines() if ln.strip().startswith("|") and not re.match(r"^\|[\s:|-]+\|?$", ln.strip())]
        return " ".join(", ".join(speech.speak_text(c) for c in r if c) + "." for r in rows if any(r))
    return speech.speak_text(md)


async def _narrator(llm, b: dict, before: str) -> str:
    kind = "table" if b.get("type") == "table" else "mathematics"
    prompt = f"The text just before it, for context:\n<before>\n{before[-CONTEXT_CHARS:]}\n</before>\n\nThe {kind} to say:\n<block>\n{b['md']}\n</block>"
    out = await llm.structured("narrator", NARRATOR_SYSTEM, prompt, NARRATOR_SCHEMA)
    spoken = str(out.get("spoken") or "").strip()
    if not spoken:
        raise ValueError("the narrator said nothing")
    return spoken


async def build(blocks: list[dict], llm=None) -> tuple[list[Sentence], int, bool]:
    """(sentences, blocks the narrator said, whether it all came as it should: False when the
    narrator could not be reached and the rules stood in)."""
    from ..llm import get_llm

    said = spoken_blocks(blocks)
    hard = [b for b in said if needs_model(b)]
    texts: dict[int, str] = {}
    complete = True
    if hard:
        llm = llm or get_llm()
        before = {}
        prev = ""
        for b in blocks:
            before[b.get("i")] = prev
            prev = (prev + "\n\n" + str(b.get("md") or ""))[-CONTEXT_CHARS:]
        got = await asyncio.gather(*(_narrator(llm, b, before.get(b.get("i"), "")) for b in hard), return_exceptions=True)
        for b, g in zip(hard, got):
            if isinstance(g, BaseException):
                log.warning("narrator failed on block %s: %s", b.get("i"), g)
                complete = False
                texts[b["i"]] = fallback_said(b)
            else:
                texts[b["i"]] = g
    out: list[Sentence] = []
    for b in said:
        out += said_sentences(b, texts[b["i"]]) if b.get("i") in texts else rule_sentences(b)
    return out, len([b for b in hard if b.get("i") in texts]), complete


def stored(db: DB, unit_id: int, key: str):
    return db.one("SELECT * FROM narrations WHERE unit_id = ? AND key = ?", [unit_id, key])


_locks: dict[int, asyncio.Lock] = {}


async def narration(db: DB, unit_id: int, llm=None) -> dict:
    """The unit's narration, written now if there is none for its current text:
    {key, sentences, model_blocks}. One unit is narrated once at a time."""
    u = db.one("SELECT id, blocks FROM reader_units WHERE id = ?", [unit_id])
    if u is None:
        raise LookupError("unit")
    blocks = jload(u["blocks"], [])
    key = unit_key(blocks)
    row = stored(db, unit_id, key)
    if row is None:
        lock = _locks.setdefault(unit_id, asyncio.Lock())
        async with lock:
            row = stored(db, unit_id, key)
            if row is None:
                sentences, n_model, complete = await build(blocks, llm)
                views = [s.view() for s in sentences]
                if not complete:  # the narrator was not reached: said by the rules for now, tried again next time
                    return {"key": key, "sentences": views, "model_blocks": n_model}
                with db.tx() as con:
                    con.execute("DELETE FROM narrations WHERE unit_id = ? AND key != ?", [unit_id, key])
                    con.execute(
                        "INSERT OR IGNORE INTO narrations (unit_id, key, sentences, model_blocks, created_at) VALUES (?, ?, ?, ?, ?)",
                        [unit_id, key, jdump(views), n_model, now_iso()],
                    )
                row = stored(db, unit_id, key)
    return {"key": key, "sentences": jload(row["sentences"], []), "model_blocks": row["model_blocks"]}
