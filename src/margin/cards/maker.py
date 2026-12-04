"""Make a deck with Claude and Improve with Claude (Study Reader's deck_maker.py; docs/margin-plan.md
Phase 8 and the decision "Card verification").

Claude writes cards into a draft that the learner looks over before anything changes:

- new: a deck made from what the learner asks for, drawing on material if given: a passage they
  paste, or a chapter or section of a book in the library (its Reader text, else its chunks, else
  its pages' text; `source_text`). Claude decides how many cards the subject needs and names the
  deck. Cards made from a book are linked to it, with its section tag and page.
- improve: existing cards rewritten as the types that fit them best, split when they ask several
  things, or kept; BATCH_SIZE cards to a request (IMAGE_BATCH_SIZE when they show images, which
  are attached for Claude to see).

A draft (`deck_drafts`, its items in `draft_items`) is written by a background job (jobs kind
'cards_draft', `run_job`) through llm.py under the `maker` role, one request per batch. Each item
can then be kept (ticked), edited or dropped, and a follow-up ("make #4 harder") is one more request
given the draft as it stands, which answers with changes only. A request that fails marks its items
as errors, and Retry asks again (with a new salt, so the cached failure is not replayed).

Verification (decision "Card verification"): every calculation and multiple-choice card a draft
proposes goes through the Verifier (pipeline/verify.py), as card variants do: a calculation's exact
Python must run and give the answer the card states, and the blind solver (another model) must reach
the same value; a choice card's solver must pick the same choice. A card that fails is flagged in
the draft with the Verifier's reasons and unticked; the learner may still keep it. An item the
learner edits says so (what was checked is no longer what will be saved).

Saving (`apply`) adds the ticked new cards to the draft's deck and applies the ticked rewrites; the
draft is then gone. Nothing reaches practice before. A rewritten card keeps its deck, schedule and
history: what it was is kept in `card_rewrites`, and `undo_rewrite` puts it back.
"""

from __future__ import annotations

import json
import logging
import re
from collections import Counter
from pathlib import Path

from ..config import get_settings
from ..db import DB
from ..llm import LLM, BudgetExceeded, Doc, LLMError, RateLimited
from ..pipeline import verify
from ..pipeline.prompts import STR, _arr, _obj
from . import model, store, variants
from .store import clock

log = logging.getLogger(__name__)

ROLE = "maker"
JOB_KIND = "cards_draft"
DEFAULT_DECK = "Made with Claude"
BATCH_SIZE = 8  # existing cards per request
IMAGE_BATCH_SIZE = 3  # existing cards per request when they show images
MAX_SPLIT = 4  # cards one card may be split into
MAX_NEW = 60  # new cards Claude may add in one reply
MAX_IMPROVE = 400  # cards one draft may improve
MAX_CARD_IMAGES = 6  # images of existing cards attached per request
MAX_IMAGE_BYTES = 3_000_000
MAX_SOURCE_CHARS = 300_000  # text of the material (about 100k tokens)
MAX_FOLLOW_UP_ITEMS = 120  # a follow-up naming no card is sent with at most this many
MAX_TAGS = 120  # the learner's tags shown to Claude, most used first
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
ANSWERED = ("choice", "truefalse", "calculation")  # types the learner answers before seeing the answer
SELF_CHECKS = ("self_check", "both_ways")
VERIFIED = ("calculation", "choice")  # checked by the Verifier
WRITABLE = ("self_check", "both_ways", "fill_in", "choice", "truefalse", "calculation", "short_answer")
STATUSES = ("pending", "proposed", "kept", "error", "removed")


class MakerError(ValueError):
    """A request that can't be made, or a draft that can't be changed; the message is shown."""


# ---------------------------------------------------------------- what Claude is told

SYSTEM = """\
You write practice cards for Margin, a study app that brings each card back right before the \
learner would forget it, and you improve the learner's existing cards. Each message says what to \
do. Text is Markdown with $LaTeX$ for math. Check every answer before you give it.
"""

CARD_FORMAT = r"""Each card is an object with "type", "tags" and the fields its type uses (set the others to null):
- "self_check": a question the learner answers in their head, then checks and rates themselves:
  "question", "answer" (shown when they check) and optionally "explanation" (shown under the answer);
- "both_ways": a self_check that is also asked the other way round (term and definition, word and
  translation), with the same fields;
- "fill_in": "text" holding blanks {{c1::hidden text}} or {{c1::hidden text::hint}}, and optionally
  "explanation". Each number becomes its own card, so number things to recall separately c1, c2,
  ..., and give things to recall together the same number;
- "choice": "question", "choices" (3-5 strings), "answer" (the 0-based index of the right one) and
  "explanation";
- "truefalse": "question" (a claim), "answer" (true or false) and "explanation";
- "calculation": "question", "answer" (a number or an expression like "3/8" or "sqrt(2)/2"),
  "tolerance" (absolute; null for 1% of the answer), "unit" (shown beside the input, or null),
  "explanation", "varies": true if its given values could be changed to make a fresh version of
  the problem for later practice, else false, and "exact_py": Python defining `def exact(params):`
  that computes the answer from the givens (ignore `params`; use `fractions.Fraction` or `math`).
  The code is run, and another model solves the problem blind: both must agree with "answer";
- "short_answer": "question", "answer" (a model answer), "rubric" (the key points a full answer must
  contain, one a line, each starting "- "), "explanation", and "varies" as for calculation.
"explanation" is shown after answering: briefly, why the answer is right. "tags": 1-3 short tags
naming the concepts the card tests, lowercase with underscores for spaces and :: for nesting (e.g.
["entropy", "thermodynamics::second_law"]); reuse the learner's tags in <existing_tags> rather than
near-duplicates.

Choosing a type:
- "calculation" when the answer is a single quantity that can be computed. Pose the problem so it
  needs the idea, not memorized arithmetic.
- "choice" to tell apart ideas that are easily confused: plausible wrong choices, and vary where the
  right one sits.
- "truefalse" for a crisp claim that people commonly get wrong.
- "self_check" for recall worth memorizing (a definition, a formula, a name, a short explanation of
  why or how): a specific question (not "Explain X") and a short answer, the answer or its few key
  points, not an essay. "both_ways" only when both directions are worth recalling.
- "fill_in" for a statement, formula or list whose key words are worth recalling in context.
- "short_answer" only as a last resort, when no other type could fit (a derivation or argument the
  learner must produce in full, that no number, choice or short self_check answer captures): it is
  the slowest to practice.
Each card tests one idea and stands alone: it names the concept or setup it is about instead of
saying "the passage", "above" or "this", and doesn't rely on other cards. Never add facts that aren't
standard, correct knowledge of the subject or in the learner's material."""

NEW_INSTRUCTIONS = f"""Make a deck of practice cards on what the learner asks for in <request>. Cover what someone
learning it would most want to remember and be able to use months later: the central ideas, the
intuition behind them, why results hold, how concepts relate, and when and how to apply methods.
Skip trivia (incidental numbers, names, dates) unless it is the point or the learner asks for it.
Make as many cards as the subject needs and no more: roughly 10-20 for a narrow topic and 20-40 for
a broad one, never padded, and at most {MAX_NEW} in one reply (if it needs more, make the {MAX_NEW}
that matter most and say in "note" what is left). The learner's own wishes about the number, types,
difficulty or style of cards come first. When they give material (<material>, <book_text>), draw the
cards from it.

Reply with "deck" (a short name for the deck; Parent::Child to nest), "note" (optional: a sentence
or two to the learner, e.g. what you left out; else "") and "entries": one per card, each
{{"id": null, "action": "add", "reason": "", "cards": [the card]}}."""

IMPROVE_INSTRUCTIONS = """Improve the learner's cards in <cards>: rewrite each as the type that fits it best, split it,
or keep it. Each card has a number ("id"); refer to it by that.
- Rewrite a card when another type would make the learner think harder about what it really tests,
  or practice faster without losing that, or when its question is vague or its answer overloaded.
- A card the learner already answers (choice, truefalse, calculation) never becomes a self_check:
  keep it, or rewrite it as another of those types if that is clearly better.
- A "short_answer" card: rewrite it as another type whenever one fits; keep it only if none could.
- Split a card that asks several separate things (what something is, why it holds, what follows
  from it...) into 2-4 cards, each on one part and each of whatever type fits that part; together
  they must cover everything the card asks. Don't split parts that are one idea, or a card whose
  answer is already short.
- Keep a card that already works well (good fill_in, self_check, choice, truefalse and calculation
  cards usually do), when a rewrite would only reword it, or when it depends on an image or context
  you can't see. Keep image_labels cards unless the learner asks otherwise.
A rewrite keeps the card's scope: it tests everything the card does, no more and no less (split the
card instead if one card can't). A fill_in card's "blank" says which of its text's blanks this card
asks for.
{adding}

Reply with "deck": null, "note" (optional: a sentence or two to the learner; else "") and "entries":
exactly one per card, in order, each one of
  {{"id": <n>, "action": "keep", "reason": "<a few words>", "cards": []}}
  {{"id": <n>, "action": "rewrite", "reason": "<a few words>", "cards": [the new card]}}
  {{"id": <n>, "action": "split", "reason": "<a few words>", "cards": [2-4 cards]}}"""

ADD_ALLOWED = 'Add new cards only when the learner asks for them, each as {"id": null, "action": "add", "reason": "", "cards": [the card]}; they go into the deck the learner chose.'
ADD_ELSEWHERE = "Don't add new cards: another request handles that. Only change the cards here."

FOLLOW_UP_INSTRUCTIONS = """The learner has looked over the draft and asks for changes in <learner_feedback>. <draft> is
the draft as it stands now. Each card has its number ("id") and "ticked" (false means the learner
unticked it: they don't want it as it is). A card that is one of the learner's existing cards also
has "now" (what it is) and "proposed" (your proposal for it, absent if you kept it). The other cards
are new cards you proposed.

Reply with "deck" (a new name for the deck, only if the learner asks to rename it; else null),
"note" (optional; else "") and "entries": the changes only, each one of
  {{"id": <n>, "action": "rewrite", "reason": "<a few words>", "cards": [the card]}}: replace card n
    (for an existing card, this is your new proposal for it)
  {{"id": <n>, "action": "split", "reason": "<a few words>", "cards": [2-4 cards]}}: the same, as several
  {{"id": <n>, "action": "remove", "reason": "", "cards": []}}: drop a new card from the draft
  {{"id": <n>, "action": "keep", "reason": "<a few words>", "cards": []}}: withdraw your proposal for an
    existing card, leaving it as it is
  {{"id": null, "action": "add", "reason": "", "cards": [the card]}}: a new card. {adding}
Leave out every card you don't change."""

ANSWER = {"type": ["string", "number", "boolean", "null"]}
CARD_SCHEMA = _obj({
    "type": {"type": "string", "enum": list(WRITABLE)}, "question": {"type": ["string", "null"]}, "text": {"type": ["string", "null"]},
    "answer": ANSWER, "choices": {"type": ["array", "null"], "items": STR}, "explanation": {"type": ["string", "null"]},
    "unit": {"type": ["string", "null"]}, "tolerance": {"type": ["number", "null"]}, "rubric": {"type": ["string", "null"]},
    "varies": {"type": ["boolean", "null"]}, "exact_py": {"type": ["string", "null"]}, "tags": _arr(STR),
})  # fmt: skip
ENTRY_SCHEMA = _obj({
    "id": {"type": ["integer", "null"]}, "action": {"type": "string", "enum": ["add", "keep", "rewrite", "split", "remove"]},
    "reason": STR, "cards": _arr(CARD_SCHEMA),
})  # fmt: skip
REPLY_SCHEMA = _obj({"deck": {"type": ["string", "null"]}, "note": STR, "entries": _arr(ENTRY_SCHEMA)})


# ---------------------------------------------------------------- cards as Claude writes them


def card_spec(raw) -> dict:
    """{"kind", "fields", "tags"} (and "exact_py" for a calculation) of a card as Claude writes it
    (CARD_FORMAT). Raises ValueError if it can't make a card. The older type names (flashcard,
    reversed, cloze, numeric, written...) are read too."""
    if not isinstance(raw, dict):
        raise ValueError("a card isn't an object")
    name = str(raw.get("type") or "").lower().replace("-", "_").replace(" ", "_")
    kind = model.kind_name(name)
    raw_tags = raw.get("tags")
    tags = [model.clean_tag(t) for t in (raw_tags.split() if isinstance(raw_tags, str) else raw_tags or []) if isinstance(t, str)]
    tags = list(dict.fromkeys(t for t in tags if t))
    explanation = str(raw.get("explanation") or raw.get("extra") or "")
    if kind == "fill_in":
        fields = {"text": str(raw.get("text") or raw.get("question") or ""), "extra": explanation}
    elif kind in SELF_CHECKS:
        answer = raw.get("answer") if raw.get("answer") is not None else raw.get("back")
        back = "\n".join(f"- {a}" for a in answer) if isinstance(answer, list) else "" if answer is None else str(answer)
        fields = {"front": str(raw.get("question") or raw.get("front") or ""), "back": back, "extra": explanation}
    elif kind == "image_labels":
        raise ValueError("image labels can't be written here")
    elif kind in model.QUESTION_TYPES:
        fields = {k: raw[k] for k in ("question", "answer", "choices", "unit", "tolerance", "rubric", "varies") if raw.get(k) is not None}
        fields.update(type=kind, explanation=explanation)
        if kind == "choice" and not isinstance(fields.get("answer"), bool):
            try:  # "2" or 2.0 for 2
                fields["answer"] = int(float(fields.get("answer")))
            except (TypeError, ValueError):
                pass
    else:
        raise ValueError(f"unknown card type {raw.get('type')!r}")
    try:
        fields = model.clean_fields(kind, fields)
    except model.CardError as e:
        raise ValueError(str(e)) from None
    spec = {"kind": kind, "fields": fields, "tags": tags}
    if kind == "calculation" and str(raw.get("exact_py") or "").strip():
        spec["exact_py"] = str(raw["exact_py"])
    return spec


def clean_spec(raw) -> dict:
    """A card as the learner edited it in the draft ({kind, fields, tags}), checked. Raises
    MakerError."""
    if not isinstance(raw, dict):
        raise MakerError("A card is an object with a type, fields and tags.")
    kind = model.kind_name(str(raw.get("kind") or raw.get("type") or ""))
    if kind not in model.TYPES or kind == "image_labels":
        raise MakerError(f"A draft can't hold a card of type {kind!r}.")
    try:
        fields = model.clean_fields(kind, dict(raw.get("fields") or {}))
    except model.CardError as e:
        raise MakerError(str(e)) from None
    tags = [model.clean_tag(t) for t in raw.get("tags") or [] if isinstance(t, str)]
    out = {"kind": kind, "fields": fields, "tags": list(dict.fromkeys(t for t in tags if t))}
    if kind == "calculation" and raw.get("exact_py"):
        out["exact_py"] = str(raw["exact_py"])
    return out


def for_claude(spec: dict) -> dict:
    """A card spec back in the form Claude writes (CARD_FORMAT), without the null fields."""
    kind, f = model.kind_name(spec["kind"]), spec["fields"]
    if kind in SELF_CHECKS:
        out = {"type": kind, "question": f.get("front", ""), "answer": f.get("back", "")}
        if f.get("extra"):
            out["explanation"] = f["extra"]
    elif kind == "fill_in":
        out = {"type": "fill_in", "text": f.get("text", "")}
        if f.get("extra"):
            out["explanation"] = f["extra"]
    else:
        out = {k: v for k, v in f.items() if k not in ("html",) and v not in ("", None)}
        out["type"] = kind
    if spec.get("tags"):
        out["tags"] = spec["tags"]
    return out


def previews(spec: dict) -> list[dict]:
    """The cards a spec makes, as practice shows them as written (each blank of a fill-in, both
    sides of a both-ways self-check)."""
    kind = model.kind_name(spec["kind"])
    return [model.card_data(kind, spec["fields"], o) for o in model.card_ords(kind, spec["fields"])]


def specs(proposal) -> list[dict]:
    """A draft item's proposed cards (its JSON column, or the list)."""
    if isinstance(proposal, str):
        proposal = json.loads(proposal) if proposal else []
    return [{**s, "kind": model.kind_name(s.get("kind"))} for s in proposal or [] if isinstance(s, dict)]


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False)


# ---------------------------------------------------------------- the learner's cards, as Claude sees them


def existing_payload(db: DB, row, number: int) -> dict:
    """What Claude sees of one of the learner's cards: where it is, its type and its content."""
    group = store.group(db, row["group_id"])
    deck = store.deck(db, row["deck_id"])
    kind = model.kind_name(group["kind"])
    fields = json.loads(group["fields"])
    out: dict = {"id": number, "deck": deck["name"] if deck else "", "tags": group["tags"].split()}
    if kind in SELF_CHECKS:
        out.update(for_claude({"kind": kind, "fields": fields}))
        if kind == "both_ways":
            out["side"] = "back to front" if row["ord"] == 1 else "front to back"
    elif kind == "fill_in":
        out.update(for_claude({"kind": kind, "fields": fields}), blank=row["ord"] + 1)
    elif kind == "image_labels":
        out.update(type="image_labels", header=fields.get("header", ""), note=f"masks region {row['ord'] + 1} of the image {fields.get('image', '')}")
        if fields.get("extra"):
            out["explanation"] = fields["extra"]
    else:
        out.update(for_claude({"kind": kind, "fields": fields}))
    if not out["tags"]:
        del out["tags"]
    return out


def card_images(db: DB, row) -> list[Path]:
    """Image files a card shows that can be attached for Claude to see."""
    group = store.group(db, row["group_id"])
    names = model.media_files(group["kind"], json.loads(group["fields"])) if group else []
    media = get_settings().home / "media"
    out = []
    for name in names:
        path = media / name
        if path.suffix.lower() in IMAGE_TYPES and path.is_file() and path.stat().st_size <= MAX_IMAGE_BYTES:
            out.append(path)
    return out


def batches(db: DB, card_ids) -> list[list[int]]:
    """Existing cards grouped into requests: smaller groups for cards with images."""
    plain, pictured = [], []
    for card_id in dict.fromkeys(card_ids):
        row = store.card(db, card_id)
        if row is not None:
            (pictured if card_images(db, row) else plain).append(card_id)
    return [plain[i : i + BATCH_SIZE] for i in range(0, len(plain), BATCH_SIZE)] + [
        pictured[i : i + IMAGE_BATCH_SIZE] for i in range(0, len(pictured), IMAGE_BATCH_SIZE)
    ]


def usual_deck(db: DB, card_ids) -> str:
    """The deck most of these cards are in (where cards added while improving them go)."""
    decks = Counter(r["deck_id"] for r in (store.card(db, c) for c in card_ids) if r is not None)
    deck = store.deck(db, decks.most_common(1)[0][0]) if decks else None
    return deck["name"] if deck else DEFAULT_DECK


def known_tags(db: DB) -> list[str]:
    """The learner's tags, most used first, leaving out books' section tags (Book::Chapter::...)."""
    roots = {model.tag_part(b["title"]).lower() + "::" for b in db.all("SELECT title FROM books")}
    counts: Counter = Counter()
    for (tags,) in db.all("SELECT tags FROM card_groups WHERE tags != ''"):
        counts.update(t for t in tags.split() if not any(t.lower().startswith(r) for r in roots))
    return [t for t, _ in counts.most_common(MAX_TAGS)]


# ---------------------------------------------------------------- material from the library


def source_text(db: DB, chapter_id: int | None = None, unit_id: int | None = None) -> dict:
    """A section (a Reader unit) or a chapter of a book as material: {book_id, chapter_id, unit_id,
    title, text, page (0-based, for the cards), tag (its section tag)}. A chapter's text is its
    Reader units' if it has any, else its chunks', else its pages'. Raises MakerError."""
    unit = None
    if unit_id is not None:
        unit = db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
        if unit is None:
            raise MakerError("That section is not in the library.")
        chapter_id = unit["chapter_id"]
    ch = db.one("SELECT * FROM chapters WHERE id = ?", [chapter_id]) if chapter_id is not None else None
    if ch is None:
        raise MakerError("That chapter is not in the library.")
    book = db.one("SELECT * FROM books WHERE id = ?", [ch["book_id"]])
    units = [unit] if unit is not None else db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [ch["id"]])
    parts: list[str] = []
    for u in units:
        blocks = json.loads(u["blocks"] or "[]")
        parts.append(f"## {u['title']}\n\n" + "\n\n".join(b.get("md", "") for b in blocks if b.get("md")))
    if not parts:
        parts = [c["text"] for c in db.all("SELECT text FROM chunks WHERE chapter_id = ? ORDER BY ord", [ch["id"]])]
    if not parts:
        parts = [
            p["markdown"] or p["raw_text"]
            for p in db.all("SELECT page_no, markdown, raw_text FROM pages WHERE book_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no", [book["id"], ch["page_start"], ch["page_end"]])
        ]
    text = "\n\n".join(p.strip() for p in parts if p and p.strip())
    if not text:
        raise MakerError("That chapter has no text yet.")
    if len(text) > MAX_SOURCE_CHARS:
        raise MakerError(f"That is too long for one request (over {MAX_SOURCE_CHARS // 1000}k characters). Pick a section of it.")
    titles = [ch["title"]] + ([unit["title"]] if unit is not None and unit["title"] != ch["title"] else [])
    page = (unit["page_start"] if unit is not None and unit["page_start"] else ch["page_start"]) if book["format"] == "pdf" else None
    return {
        "book_id": book["id"], "chapter_id": ch["id"], "unit_id": unit["id"] if unit is not None else None,
        "title": " · ".join([book["title"], *titles]), "text": text, "page": page - 1 if page else None,
        "tag": model.section_tag(book["title"], *titles),
    }  # fmt: skip


def sources(db: DB) -> list[dict]:
    """What a new deck can be made from: every book with its chapters and their sections."""
    units: dict[int, list[dict]] = {}
    for u in db.all("SELECT id, chapter_id, title FROM reader_units ORDER BY chapter_id, ord"):
        units.setdefault(u["chapter_id"], []).append({"id": u["id"], "title": u["title"]})
    chapters: dict[int, list[dict]] = {}
    for c in db.all("SELECT id, book_id, number, title FROM chapters ORDER BY book_id, ord"):
        chapters.setdefault(c["book_id"], []).append({"id": c["id"], "number": c["number"], "title": c["title"], "sections": units.get(c["id"], [])})
    return [{"id": b["id"], "title": b["title"], "chapters": chapters.get(b["id"], [])} for b in db.all("SELECT id, title FROM books ORDER BY title COLLATE NOCASE")]


# ---------------------------------------------------------------- prompts


def _tags_block(db: DB) -> str:
    tags = known_tags(db)
    return f"Tags already in the learner's cards:\n<existing_tags>{' '.join(tags)}</existing_tags>" if tags else ""


def new_prompt(db: DB, request: dict) -> str:
    parts = [CARD_FORMAT, NEW_INSTRUCTIONS, _tags_block(db)]
    if request.get("material", "").strip():
        parts.append(f"The learner's material:\n<material>\n{request['material'].strip()}\n</material>")
    if request.get("chapter_id") or request.get("unit_id"):
        src = source_text(db, request.get("chapter_id"), request.get("unit_id"))
        parts.append(f'<book_text title="{src["title"]}">\n{src["text"]}\n</book_text>')
    description = request.get("description", "").strip() or "Cards on what matters most in this material."
    parts.append(f"<request>\n{description}\n</request>")
    return "\n\n".join(p for p in parts if p)


def improve_prompt(db: DB, items, instructions: str, adding: bool) -> tuple[str, list[Doc]]:
    """The request for a batch of existing cards (items: their draft rows), and the images
    attached."""
    parts = [CARD_FORMAT, IMPROVE_INSTRUCTIONS.format(adding=ADD_ALLOWED if adding else ADD_ELSEWHERE), _tags_block(db)]
    if instructions.strip():
        parts.append(f"The learner adds:\n<learner_instructions>\n{instructions.strip()}\n</learner_instructions>")
    payload, docs, named = [], [], []
    for item in items:
        row = store.card(db, item["card_id"])
        if row is None:
            continue
        payload.append(existing_payload(db, row, item["number"]))
        for path in card_images(db, row):
            if len(docs) >= MAX_CARD_IMAGES:
                break
            docs.append(Doc(path.read_bytes(), IMAGE_TYPES[path.suffix.lower()]))
            named.append(f"image {len(docs)}: {path.name} (card {item['number']})")
    if named:
        parts.append("The images attached, in order: " + "; ".join(named) + ".")
    parts.append(f"<cards>\n{json.dumps(payload, ensure_ascii=False, indent=1)}\n</cards>")
    return "\n\n".join(p for p in parts if p), docs


def draft_state(db: DB, items) -> list[dict]:
    """The draft's cards as a follow-up shows them to Claude."""
    out = []
    for item in items:
        entry: dict = {"id": item["number"], "ticked": bool(item["checked"])}
        proposed = [for_claude(s) for s in specs(item["proposal"])]
        if item["card_id"] is not None:
            row = store.card(db, item["card_id"])
            if row is None:
                continue
            now = existing_payload(db, row, item["number"])
            now.pop("id", None)
            entry["now"] = now
            if proposed:
                entry["proposed"] = proposed if len(proposed) > 1 else proposed[0]
            elif item["status"] == "error":
                entry["error"] = item["reason"]
        elif proposed:
            entry["card"] = proposed[0]
        else:
            continue
        out.append(entry)
    return out


MENTION = re.compile(r"#\s*(\d+)(?:\s*(?:-|–|—|to)\s*#?\s*(\d+))?")
MAX_RANGE = 1000


def mentioned(feedback: str) -> set[int]:
    """The card numbers a follow-up names: "#4", "#12-15", "#3 to #6"."""
    out: set[int] = set()
    for m in MENTION.finditer(feedback):
        a = int(m.group(1))
        b = int(m.group(2)) if m.group(2) else a
        lo, hi = min(a, b), max(a, b)
        out.update(range(lo, min(hi, lo + MAX_RANGE) + 1))
    return out


def follow_up_prompt(db: DB, draft, feedback: str) -> str:
    items = live_items(db, draft["id"])
    numbers = mentioned(feedback)
    if numbers and any(i["number"] in numbers for i in items):
        batches_named = {i["batch"] for i in items if i["number"] in numbers}
        items = [i for i in items if i["batch"] in batches_named]
    elif len(items) > MAX_FOLLOW_UP_ITEMS:
        raise MakerError(f"This draft has {len(items)} cards: name the ones to change (#4, #12-15).")
    state = json.dumps(draft_state(db, items), ensure_ascii=False, indent=1)
    deck = f'The deck is called "{draft["deck"]}".\n' if draft["deck"] else ""
    return "\n\n".join(
        [CARD_FORMAT, FOLLOW_UP_INSTRUCTIONS.format(adding=ADD_ALLOWED), f"{deck}<draft>\n{state}\n</draft>", f"<learner_feedback>\n{feedback.strip()}\n</learner_feedback>"]
    )


# ---------------------------------------------------------------- replies


def parse(reply: dict) -> dict:
    """{"deck", "note", "entries"} of a reply; each entry {"id" (a number or None), "action" ("add"
    | "rewrite" | "keep" | "remove" | "error"), "specs", "reason"}. A card that can't be used makes
    its entry an error (with "adding" when it was to be added)."""
    if not isinstance(reply, dict):
        raise MakerError("Claude's reply was not an object")
    raw_entries = reply.get("entries")
    if not isinstance(raw_entries, list):
        raise MakerError("Claude's reply had no list of cards")
    entries = []
    for raw in raw_entries:
        if not isinstance(raw, dict):
            continue
        try:
            number = int(raw["id"]) if raw.get("id") is not None else None
        except (TypeError, ValueError):
            number = None
        action = str(raw.get("action") or "").lower()
        given = raw.get("cards") if isinstance(raw.get("cards"), list) else []
        if not action:
            action = "add" if number is None else "rewrite" if given else "keep"
        action = {"split": "rewrite", "convert": "rewrite", "replace": "rewrite", "delete": "remove", "drop": "remove", "new": "add"}.get(action, action)
        if action not in ("add", "rewrite", "keep", "remove"):
            continue
        if action == "add" and number is not None and not given:
            continue
        entry: dict = {"id": number, "action": action, "specs": None, "reason": str(raw.get("reason") or "")}
        if action in ("add", "rewrite"):
            try:
                if not given:
                    raise ValueError("no card was given")
                if len(given) > MAX_SPLIT and action == "rewrite":
                    raise ValueError(f"split into {len(given)} cards (at most {MAX_SPLIT})")
                entry["specs"] = [card_spec(g) for g in given]
            except (ValueError, TypeError, KeyError) as e:
                entry.update(action="error", reason=f"unusable card: {e}", adding=action == "add")
        entries.append(entry)
    deck, note = reply.get("deck"), reply.get("note")
    return {"deck": deck.strip() if isinstance(deck, str) else "", "note": note.strip() if isinstance(note, str) else "", "entries": entries}


def needless(current_kind: str, current_fields: dict, spec: dict) -> str | None:
    """Why a proposed self-check shouldn't replace a card, if it shouldn't: cards the learner
    answers don't become self-checks, and a self-check saying the same needs no change."""
    current_kind = model.kind_name(current_kind)
    if spec["kind"] not in SELF_CHECKS:
        return None
    if current_kind in ANSWERED:
        return "cards you answer stay that way"
    if current_kind == spec["kind"] and all(model.plain(str(current_fields.get(k) or "")) == model.plain(str(spec["fields"].get(k) or "")) for k in ("front", "back")):
        return "the self-check would be the same"
    return None


# ---------------------------------------------------------------- drafts in the database


def draft(db: DB, draft_id: int):
    return db.one("SELECT * FROM deck_drafts WHERE id = ?", [draft_id])


def drafts(db: DB) -> list:
    return db.all("SELECT * FROM deck_drafts ORDER BY id DESC")


def items_of(db: DB, draft_id: int) -> list:
    """Every item of a draft, dropped ones included, by number."""
    return db.all("SELECT * FROM draft_items WHERE draft_id = ? ORDER BY number", [draft_id])


def live_items(db: DB, draft_id: int, batch: int | None = None) -> list:
    """A draft's items that aren't dropped (of one batch, if given)."""
    if batch is None:
        return db.all("SELECT * FROM draft_items WHERE draft_id = ? AND status != 'removed' ORDER BY number", [draft_id])
    return db.all("SELECT * FROM draft_items WHERE draft_id = ? AND batch = ? AND status != 'removed' ORDER BY number", [draft_id, batch])


def item(db: DB, item_id: int):
    return db.one("SELECT * FROM draft_items WHERE id = ?", [item_id])


def _state(d) -> dict:
    try:
        return json.loads(d["state"] or "{}")
    except ValueError:
        return {}


def _set_state(db: DB, draft_id: int, **changes) -> None:
    d = draft(db, draft_id)
    db.update("deck_drafts", draft_id, state=_dumps({**_state(d), **changes}), updated_at=clock())


def add_item(db: DB, draft_id: int, batch: int, card_id: int | None = None, status: str = "pending", proposal: str = "", reason: str = "", checked: int = 1) -> int:
    with db.tx() as con:
        number = con.execute("SELECT COALESCE(MAX(number), 0) + 1 FROM draft_items WHERE draft_id = ?", (draft_id,)).fetchone()[0]
        return con.execute(
            "INSERT INTO draft_items (draft_id, number, batch, card_id, status, proposal, reason, checked) VALUES (?,?,?,?,?,?,?,?)",
            (draft_id, number, batch, card_id, status, proposal, reason, checked),
        ).lastrowid


def update_item(db: DB, item_id: int, **cols) -> None:
    db.update("draft_items", item_id, **cols)


def start_new(db: DB, description: str = "", material: str = "", chapter_id: int | None = None, unit_id: int | None = None, parent: str = "") -> int:
    """A draft for a new deck, to be written by a job; returns its id. Raises MakerError."""
    description, material = description.strip(), material.strip()
    src = source_text(db, chapter_id, unit_id) if chapter_id is not None or unit_id is not None else None
    if not (description or material or src):
        raise MakerError("Say what the deck should cover, or give it material to draw on.")
    if len(material) > MAX_SOURCE_CHARS:
        raise MakerError(f"The material is too long for one request (over {MAX_SOURCE_CHARS // 1000}k characters).")
    request = {
        "description": description, "material": material, "parent": store.deck_name(parent),
        "book_id": src["book_id"] if src else None, "chapter_id": src["chapter_id"] if src else None, "unit_id": src["unit_id"] if src else None,
        "source_title": src["title"] if src else "", "page": src["page"] if src else None, "tag": src["tag"] if src else None,
    }  # fmt: skip
    title = description.split("\n")[0][:80] or (f"From {src['title']}" if src else "From your material")
    now = clock()
    return db.insert("deck_drafts", mode="new", title=title, request=_dumps(request), deck="", status="pending", created_at=now, updated_at=now)


def start_improve(db: DB, card_ids, instructions: str = "") -> int:
    """A draft improving existing cards, to be written by a job; returns its id. Raises MakerError."""
    groups = batches(db, card_ids)
    ids = [i for g in groups for i in g]
    if not ids:
        raise MakerError("Choose the cards to improve.")
    if len(ids) > MAX_IMPROVE:
        raise MakerError(f"That is {len(ids)} cards; improve at most {MAX_IMPROVE} at a time.")
    now = clock()
    title = f"Improving {len(ids)} card{'s' if len(ids) != 1 else ''}"
    draft_id = db.insert(
        "deck_drafts", mode="improve", title=title, request=_dumps({"instructions": instructions.strip(), "count": len(ids)}),
        deck=usual_deck(db, ids), status="pending", created_at=now, updated_at=now,
    )  # fmt: skip
    for b, group in enumerate(groups):
        for card_id in group:
            add_item(db, draft_id, b, card_id=card_id)
    return draft_id


def ask(db: DB, draft_id: int, feedback: str) -> None:
    """Queue a follow-up for the job: the draft goes back to pending until it is answered."""
    d = draft(db, draft_id)
    if d is None:
        raise LookupError("draft not found")
    if d["status"] == "pending":
        raise MakerError("Claude is still writing this draft.")
    if not feedback.strip():
        raise MakerError("Say what to change.")
    follow_up_prompt(db, d, feedback)  # raises if it can't be sent
    st = _state(d)
    asks = [*st.get("asks", []), {"feedback": feedback.strip(), "done": False}]
    db.update("deck_drafts", draft_id, status="pending", error="", state=_dumps({**st, "asks": asks}), updated_at=clock())


def retry(db: DB, draft_id: int) -> None:
    """Ask again for the requests that failed: their items go back to waiting."""
    d = draft(db, draft_id)
    if d is None:
        raise LookupError("draft not found")
    if d["status"] == "pending":
        raise MakerError("Claude is still writing this draft.")
    st = _state(d)
    # A batch is asked again when its request failed, or when its answer left cards out: then
    # only those cards are open to the new answer (record).
    failed = set(st.get("failed", {})) | {str(r[0]) for r in db.all("SELECT DISTINCT batch FROM draft_items WHERE draft_id = ? AND status = 'error' AND card_id IS NOT NULL", [draft_id])}
    if not failed and d["status"] != "error":
        raise MakerError("Nothing failed.")
    tries = st.get("tries", {})
    for b in failed:
        tries[b] = tries.get(b, 0) + 1
    done = [b for b in st.get("done", []) if str(b) not in failed]
    for b in failed:
        db.run("UPDATE draft_items SET status = 'pending', reason = '' WHERE draft_id = ? AND batch = ? AND status = 'error' AND card_id IS NOT NULL", [draft_id, int(b)])
    db.update("deck_drafts", draft_id, status="pending", error="", state=_dumps({**st, "done": done, "failed": {}, "tries": tries}), updated_at=clock())


# ---------------------------------------------------------------- the job


async def run_job(db: DB, llm: LLM, draft_id: int, job_id: int | None = None, ctx=None) -> None:
    """Write a draft: every batch not yet answered, then any follow-ups waiting, then the
    Verifier on the cards that need it. Safe to run again: what is done is kept, and model calls
    are cached."""
    d = draft(db, draft_id)
    if d is None:
        return
    st = _state(d)
    done = set(st.get("done", []))
    failed: dict = dict(st.get("failed", {}))
    tries = st.get("tries", {})
    request = json.loads(d["request"] or "{}")
    if d["mode"] == "new":
        todo = [0] if 0 not in done else []
    else:
        todo = sorted({i["batch"] for i in live_items(db, draft_id)} - done)
    if ctx:
        ctx.stage("writing cards", len(todo))
    for b in todo:
        salt = f"draft:{draft_id}:batch:{b}:try:{tries.get(str(b), 0)}"
        try:
            if d["mode"] == "new":
                prompt, docs = new_prompt(db, request), None
            else:
                prompt, docs = improve_prompt(db, live_items(db, draft_id, b), request.get("instructions", ""), adding=b == 0)
            reply = await llm.structured(ROLE, SYSTEM, prompt, REPLY_SCHEMA, job_id=job_id, docs=docs or None, salt=salt)
            record(db, draft_id, b, reply, first=True)
            done.add(b)
            failed.pop(str(b), None)
        except (RateLimited, BudgetExceeded):
            _set_state(db, draft_id, done=sorted(done), failed=failed)
            raise  # the job pauses, and resumes where it stopped
        except (LLMError, MakerError) as e:
            log.warning("draft %s batch %s failed: %s", draft_id, b, e)
            failed[str(b)] = str(e)
            fail(db, draft_id, b, str(e))
        _set_state(db, draft_id, done=sorted(done), failed=failed)
        if ctx:
            ctx.tick(1)
    st = _state(draft(db, draft_id))
    asks = st.get("asks", [])
    for n, a in enumerate(asks):
        if a.get("done"):
            continue
        try:
            prompt = follow_up_prompt(db, draft(db, draft_id), a["feedback"])
            reply = await llm.structured(ROLE, SYSTEM, prompt, REPLY_SCHEMA, job_id=job_id, salt=f"draft:{draft_id}:ask:{n}")
            record(db, draft_id, None, reply, first=False)
            a["done"] = True
        except (RateLimited, BudgetExceeded):
            raise
        except (LLMError, MakerError) as e:
            a.update(done=True, error=str(e))
        _set_state(db, draft_id, asks=asks)
    if ctx:
        ctx.stage("checking calculation and choice cards")
    await verify_items(db, llm, draft_id, job_id)
    st = _state(draft(db, draft_id))
    errors = [m for m in st.get("failed", {}).values()] + [a["error"] for a in st.get("asks", []) if a.get("error")]
    total = len(todo) or 1
    if d["mode"] == "new" and not live_items(db, draft_id) and errors:
        db.update("deck_drafts", draft_id, status="error", error=errors[-1], updated_at=clock())
        return
    error = "" if not errors else (errors[-1] if len(errors) == 1 else f"{len(errors)} requests failed (of {total}); the last: {errors[-1]}")
    db.update("deck_drafts", draft_id, status="ready", error=error, updated_at=clock())


def record(db: DB, draft_id: int, batch: int | None, reply: dict, first: bool) -> None:
    """Apply Claude's reply to the draft. A batch's first reply settles every card of the batch
    (one the reply leaves out is an error); a follow-up's changes only the cards it names."""
    d = draft(db, draft_id)
    parsed = parse(reply)
    request = json.loads(d["request"] or "{}")
    cols: dict = {"note": parsed["note"] or d["note"], "updated_at": clock()}
    if parsed["deck"] and (d["mode"] == "new" or not first):
        parent, name = request.get("parent", ""), store.deck_name(parsed["deck"])
        cols["deck"] = store.deck_name(f"{parent}::{name}") if parent and not name.startswith(parent + "::") else name
    db.update("deck_drafts", draft_id, **cols)
    items = {i["number"]: i for i in live_items(db, draft_id)}
    reask = first and batch is not None and any(i["status"] != "pending" for i in items.values() if i["batch"] == batch and i["card_id"] is not None)
    adding = batch in (0, None) and not reask  # a batch asked again adds nothing twice
    add_to = batch if batch is not None else max((i["batch"] for i in items.values()), default=0)
    added = 0
    for entry in parsed["entries"]:
        it = items.get(entry["id"]) if entry["id"] is not None else None
        if it is not None and batch is not None and it["batch"] != batch:
            it = None  # another batch's card
        if it is None:
            if entry["action"] == "add" or (entry["action"] == "error" and entry.get("adding")):
                if not adding or added >= MAX_NEW:
                    continue
                for spec in entry["specs"] or [None]:
                    if spec is None:
                        add_item(db, draft_id, add_to, status="error", reason=entry["reason"])
                    else:
                        add_item(db, draft_id, add_to, status="proposed", proposal=_dumps([spec]), reason=entry["reason"])
                    added += 1
            continue
        if first and batch is not None and it["status"] != "pending":
            continue  # asked again for the cards an earlier answer left out: the others stand
        _apply_entry(db, draft_id, add_to, it, entry)
    if first and batch is not None:
        for it in live_items(db, draft_id, batch):
            if it["status"] == "pending":
                update_item(db, it["id"], status="error", reason="Claude left this card out")


def _apply_entry(db: DB, draft_id: int, batch: int, it, entry: dict) -> None:
    action, reason = entry["action"], entry["reason"]
    if it["card_id"] is None:  # a new card the draft proposes
        if action == "remove":
            update_item(db, it["id"], status="removed")
        elif action == "rewrite":
            first, *rest = entry["specs"]
            update_item(db, it["id"], status="proposed", proposal=_dumps([first]), reason=reason, checked=1, checks="", edited=0)
            for spec in rest:
                add_item(db, draft_id, batch, status="proposed", proposal=_dumps([spec]), reason=reason)
        elif action == "error" and it["status"] != "proposed":
            update_item(db, it["id"], status="error", reason=reason)
        return
    row = store.card(db, it["card_id"])
    group = store.group(db, row["group_id"]) if row else None
    if group is None:
        return
    if action in ("keep", "remove"):
        update_item(db, it["id"], status="kept", proposal="", reason=reason, checked=1, checks="", edited=0)
    elif action == "error":
        update_item(db, it["id"], status="error", proposal="", reason=reason)
    else:
        fields = json.loads(group["fields"])
        why = next((w for s in entry["specs"] if (w := needless(group["kind"], fields, s))), None)
        if why:
            update_item(db, it["id"], status="kept", proposal="", checked=1, checks="", edited=0, reason=f"{reason} ({why})" if reason else why)
        else:
            update_item(db, it["id"], status="proposed", proposal=_dumps(entry["specs"]), reason=reason, checked=1, checks="", edited=0)


def fail(db: DB, draft_id: int, batch: int, message: str) -> None:
    """A request failed: the cards still waiting for its first answer are errors."""
    for it in live_items(db, draft_id, batch):
        if it["status"] == "pending":
            update_item(db, it["id"], status="error", reason=message)


# ---------------------------------------------------------------- verification


def _problem(spec: dict) -> tuple[dict | None, dict | None]:
    """The problem the Verifier checks for a calculation or choice card, or the failed check that
    stands in for it when it can't be checked."""
    q = {**spec["fields"], "type": spec["kind"]}
    if spec["kind"] == "calculation" and not str(spec.get("exact_py") or "").strip():
        return None, {"ok": False, "checks": [{"name": "exact", "ok": False, "detail": "no exact code was written to check the answer with"}]}
    if spec["kind"] == "choice" and len(q.get("choices") or []) < variants.MIN_CHOICES:
        return None, {"ok": False, "checks": [{"name": "choices", "ok": False, "detail": f"the Verifier needs at least {variants.MIN_CHOICES} choices to check a choice card"}]}
    return variants.as_problem(q, spec.get("exact_py")), None


async def verify_specs(llm: LLM, todo: list[dict], job_id: int | None = None) -> list[dict]:
    """The Verifier's verdict on each calculation or choice card spec: {ok, checks}. One batch:
    the exact code of every calculation run in the sandbox, one blind solve for all, and the
    calculation's stated answer compared with its code's value."""
    out: list[dict | None] = []
    problems, where = [], []
    for spec in todo:
        problem, verdict = _problem(spec)
        out.append(verdict)
        if problem is not None:
            where.append(len(out) - 1)
            problems.append(problem)
    if problems:
        reports = await verify.verify_problems(llm, problems, solver_model=get_settings().models["solver"], job_id=job_id)
        for i, (rep, facts) in zip(where, reports):
            spec = todo[i]
            if rep.ok and spec["kind"] == "calculation":
                stated = model.expected_value(spec["fields"]["answer"])
                exact = facts.get("exact")
                tol = spec["fields"].get("tolerance")
                same = exact is not None and (abs(stated - exact) <= tol + 1e-12 if tol is not None else verify.answers_match(stated, exact))
                rep.add("stated_answer", same, f"the answer the card states, {spec['fields']['answer']}, " + ("matches its exact code" if same else f"is not its exact code's {exact}"))
            out[i] = {"ok": rep.ok, "checks": rep.checks}
    return [v or {"ok": False, "checks": []} for v in out]


def _checks(it) -> list:
    try:
        return json.loads(it["checks"]) if it["checks"] else []
    except ValueError:
        return []


async def verify_items(db: DB, llm: LLM, draft_id: int, job_id: int | None = None) -> int:
    """Run the Verifier on the draft's calculation and choice cards not yet checked; untick an
    item any part of which fails. Returns how many parts were checked."""
    todo: list[tuple[int, int, dict]] = []
    for it in live_items(db, draft_id):
        if it["status"] != "proposed":
            continue
        checks = _checks(it)
        for n, spec in enumerate(specs(it["proposal"])):
            if spec["kind"] in VERIFIED and (n >= len(checks) or checks[n] is None):
                todo.append((it["id"], n, spec))
    if not todo:
        return 0
    verdicts = await verify_specs(llm, [s for _, _, s in todo], job_id)
    by_item: dict[int, dict[int, dict]] = {}
    for (item_id, n, _), v in zip(todo, verdicts):
        by_item.setdefault(item_id, {})[n] = v
    for item_id, found in by_item.items():
        it = item(db, item_id)
        parts = specs(it["proposal"])
        checks = _checks(it) + [None] * len(parts)
        checks = checks[: len(parts)]
        for n, v in found.items():
            checks[n] = v
        flagged = any(c is not None and not c["ok"] for c in checks)
        update_item(db, item_id, checks=_dumps(checks), **({"checked": 0} if flagged else {}))
    return len(todo)


# ---------------------------------------------------------------- the learner's changes


def _editable(db: DB, draft_id: int):
    d = draft(db, draft_id)
    if d is None:
        raise LookupError("draft not found")
    if d["status"] == "pending":
        raise MakerError("Claude is still writing this draft; wait for it to finish.")
    return d


def edit_item(db: DB, draft_id: int, item_id: int, *, checked: bool | None = None, parts: list | None = None, drop: bool = False, deck: str | None = None) -> None:
    """Tick or untick an item, replace its proposed cards with the learner's own, or drop it (a new
    card leaves the draft; a rewrite is withdrawn, keeping the card as it is). Raises MakerError."""
    _editable(db, draft_id)
    it = item(db, item_id)
    if it is None or it["draft_id"] != draft_id:
        raise LookupError("item not found")
    cols: dict = {}
    if drop:
        if it["card_id"] is None:
            cols.update(status="removed")
        else:
            cols.update(status="kept", proposal="", checks="", edited=0, reason="you kept it as it is")
    if parts is not None and not drop:
        cleaned = [clean_spec(p) for p in parts]
        if not cleaned or len(cleaned) > MAX_SPLIT:
            raise MakerError(f"An item holds one card, or up to {MAX_SPLIT} when a card is split.")
        old = specs(it["proposal"])
        for n, spec in enumerate(cleaned):  # code Claude wrote stays with the card it checked
            if spec["kind"] == "calculation" and "exact_py" not in spec and n < len(old) and old[n].get("exact_py"):
                spec["exact_py"] = old[n]["exact_py"]
        cols.update(status="proposed", proposal=_dumps(cleaned), edited=1)
        if checked is None:
            cols["checked"] = 1
    if checked is not None and not drop:
        if it["status"] != "proposed" and "proposal" not in cols:
            raise MakerError("Only a proposed card can be ticked.")
        cols["checked"] = int(checked)
    if cols:
        update_item(db, item_id, **cols)
    if deck is not None:
        set_deck(db, draft_id, deck)


def set_deck(db: DB, draft_id: int, deck: str) -> None:
    _editable(db, draft_id)
    name = store.deck_name(deck)
    if not name:
        raise MakerError("A deck needs a name.")
    db.update("deck_drafts", draft_id, deck=name, updated_at=clock())


def tick_all(db: DB, draft_id: int, checked: bool) -> None:
    _editable(db, draft_id)
    db.run("UPDATE draft_items SET checked = ? WHERE draft_id = ? AND status = 'proposed'", [int(checked), draft_id])


def counts(db: DB, draft_id: int) -> dict:
    """How the draft's items stand: {status: n}, plus "ticked" (proposed and ticked, new and
    rewrites), "rewrites" of those, "new_cards" (the cards the ticked new ones make) and
    "flagged" (proposed items the Verifier failed)."""
    out: Counter = Counter({s: 0 for s in STATUSES})
    out.update(ticked=0, rewrites=0, new_cards=0, flagged=0)
    for it in items_of(db, draft_id):
        out[it["status"]] += 1
        if it["status"] != "proposed":
            continue
        if any(c is not None and not c["ok"] for c in _checks(it)):
            out["flagged"] += 1
        if it["checked"]:
            out["ticked"] += 1
            if it["card_id"] is not None:
                out["rewrites"] += 1
            else:
                out["new_cards"] += sum(len(previews(s)) for s in specs(it["proposal"]))
    return dict(out)


def discard(db: DB, draft_id: int) -> None:
    db.run("DELETE FROM deck_drafts WHERE id = ?", [draft_id])


# ---------------------------------------------------------------- saving


def apply(db: DB, draft_id: int) -> dict:
    """Add the draft's ticked new cards to its deck and apply its ticked rewrites; the draft is
    then gone. {"added": card ids, "rewritten": card ids, "deck_id": deck id or None}."""
    d = _editable(db, draft_id)
    request = json.loads(d["request"] or "{}")
    chosen = [i for i in live_items(db, draft_id) if i["status"] == "proposed" and i["checked"]]
    deck_id = None
    added: list[int] = []
    rewritten: list[int] = []
    for it in chosen:
        if it["card_id"] is not None:
            if store.card(db, it["card_id"]) is not None:
                added += rewrite(db, it["card_id"], specs(it["proposal"]))
                rewritten.append(it["card_id"])
            continue
        if deck_id is None:
            deck_id = store.ensure_deck(db, d["deck"] or DEFAULT_DECK)
        for spec in specs(it["proposal"]):
            tags = [*spec.get("tags", []), *([request["tag"]] if request.get("tag") else [])]
            group_id = store.add_group(db, spec["kind"], spec["fields"], deck_id, tags=list(dict.fromkeys(tags)), book_id=request.get("book_id"), page=request.get("page"))
            added += [c["id"] for c in store.group_cards(db, group_id)]
    discard(db, draft_id)
    return {"added": added, "rewritten": rewritten, "deck_id": deck_id}


def rewrite(db: DB, card_id: int, new: list[dict]) -> list[int]:
    """Give a card its proposed content (the first spec; a split's others become new cards in its
    deck, book and page, with its tags), keeping its deck, schedule and reviews. What it was is
    kept for undo_rewrite. Returns the ids of the cards it added."""
    row = store.card(db, card_id)
    group = store.group(db, row["group_id"])
    first, *rest = new
    old_tags = group["tags"].split()
    original = {"group_id": group["id"], "kind": group["kind"], "fields": json.loads(group["fields"]), "tags": old_tags, "ord": row["ord"], "data": json.loads(row["data"])}
    ords = model.card_ords(first["kind"], first["fields"])
    now = clock()
    links = {"book_id": row["book_id"], "node_id": row["node_id"], "page": row["page"]}
    with db.tx() as con:
        tags = model.join_tags(dict.fromkeys([*old_tags, *first.get("tags", [])]))
        group_id = store._insert_group(con, first["kind"], first["fields"], tags, now, created_at=group["created_at"])
        data = model.dumps(model.card_data(first["kind"], first["fields"], ords[0]))
        con.execute("UPDATE cards SET group_id = ?, ord = ?, data = ?, variant = '', updated_at = ? WHERE id = ?", (group_id, ords[0], data, now, card_id))
        added = [store._insert_card(con, group_id, o, row["deck_id"], first["kind"], first["fields"], now, **links) for o in ords[1:]]
        for spec in rest:
            other = store._insert_group(con, spec["kind"], spec["fields"], model.join_tags(dict.fromkeys([*old_tags, *spec.get("tags", [])])), now)
            added += [store._insert_card(con, other, o, row["deck_id"], spec["kind"], spec["fields"], now, **links) for o in model.card_ords(spec["kind"], spec["fields"])]
        store._drop_orphan_groups(con, [group["id"]])
        original["added"] = added
        con.execute("INSERT INTO card_rewrites (card_id, original, created_at) VALUES (?, ?, ?)", (card_id, _dumps(original), now))
    return added


def undo_rewrite(db: DB, card_id: int) -> bool:
    """Put a rewritten card back as it was (on its old group if that is still there without a card
    in its place, else on a group remade from what it was), keeping its schedule. Cards the
    rewrite added go unless they have been reviewed. False if there is nothing to undo."""
    r = db.one("SELECT * FROM card_rewrites WHERE card_id = ? ORDER BY id DESC LIMIT 1", [card_id])
    row = store.card(db, card_id)
    if r is None or row is None:
        return False
    original = json.loads(r["original"])
    kind, fields, ord_ = model.kind_name(original["kind"]), original["fields"], original["ord"]
    old = store.group(db, original["group_id"])
    taken = old is not None and any(c["ord"] == ord_ for c in store.group_cards(db, old["id"]))
    now = clock()
    with db.tx() as con:
        if old is not None and not taken:
            group_id, kind, fields = old["id"], old["kind"], json.loads(old["fields"])
        else:
            group_id = store._insert_group(con, kind, fields, model.join_tags(original.get("tags", [])), now)
        data = model.dumps(model.card_data(kind, fields, ord_))
        con.execute("UPDATE cards SET group_id = ?, ord = ?, data = ?, variant = '', updated_at = ? WHERE id = ?", (group_id, ord_, data, now, card_id))
        store._drop_orphan_groups(con, [row["group_id"]])
        gone = [
            i for i in original.get("added", [])
            if con.execute("SELECT 1 FROM cards WHERE id = ?", (i,)).fetchone() and not con.execute("SELECT 1 FROM card_reviews WHERE card_id = ? LIMIT 1", (i,)).fetchone()
        ]  # fmt: skip
        if gone:
            groups = [g[0] for g in con.execute(f"SELECT DISTINCT group_id FROM cards WHERE id IN ({','.join('?' * len(gone))})", gone)]
            con.execute(f"DELETE FROM cards WHERE id IN ({','.join('?' * len(gone))})", gone)
            store._drop_orphan_groups(con, groups)
        con.execute("DELETE FROM card_rewrites WHERE id = ?", (r["id"],))
    return True
