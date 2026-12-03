"""New versions of cards for practice (decision 4; Study Reader's variants.py, verified).

After a calculation card is answered, the `varier` role writes the same problem with new numbers,
with exact Python for its answer; after a multiple-choice card, a new set of choices for the same
question (the right answer reworded, the wrong ones replaced, so it can't be picked by its
familiar wording). The new version is then checked by Margin's Verifier (pipeline/verify.py): the
exact code is run in the sandbox and must agree with the answer the version states, and the blind
solver, on another model, must reach the same value (or pick the same choice). A version that
fails is thrown away, and the card shows its original next time. What passes is stored in
`cards.variant` and shown the next time the card comes up; the attempt after that asks for the
next one.

Variants are made in the background after an answer (`make`, run by the API as a background
task), never while the learner waits. The `cards.variants` setting turns them off for
every card (practice then shows the cards as written), and a card's own `varies: false` for that
card. A calculation the varier says has nothing to vary (a definition rather than a worked
problem) is remembered ({"skip": true}) unless it is marked `varies: true`.

Short answers, which Study Reader also varied, are not: the Verifier has nothing to check a
rewritten free-text question against, and decision 4 allows only verified versions.
"""

from __future__ import annotations

import hashlib
import json
import logging

from ..config import get_settings
from ..db import DB
from ..llm import LLM, LLMError, get_llm
from ..pipeline import verify
from ..pipeline.prompts import BOOL, INT, STR, _arr, _obj
from . import model, store

log = logging.getLogger(__name__)

ROLE = "varier"
TYPES = ("calculation", "choice")
SKIP = {"skip": True}
MIN_CHOICES = 3  # the Verifier's own minimum for a choice problem
# Fields of a card that aren't part of the problem itself.
_EXTRA = ("page", "tags", "html", "varies")

_making: set[int] = set()  # cards whose next version is being made, so one answer makes one


def enabled() -> bool:
    return bool(get_settings().cards_variants)


def _load(row) -> dict | None:
    return json.loads(row["variant"]) if row["variant"] else None


def may_skip(q: dict) -> bool:
    """Whether the varier may say a card has nothing to vary, which is then remembered: not a
    multiple-choice card (it always gets new choices) or one marked "varies": true."""
    return q.get("type") != "choice" and q.get("varies") is not True


def wants_variant(row) -> bool:
    """A card whose next version is worth asking for: a calculation, or a multiple-choice card
    with enough choices to verify, not marked `varies: false` nor known to have nothing to vary."""
    q = json.loads(row["data"])
    if q.get("type") not in TYPES or q.get("varies") is False:
        return False
    if q.get("type") == "choice" and len(q.get("choices") or []) < MIN_CHOICES:
        return False
    return _load(row) != SKIP or not may_skip(q)


def is_varied(row) -> bool:
    variant = _load(row)
    return bool(variant) and variant != SKIP


def shown(row) -> dict:
    """What practice shows of a card: its latest verified new version, else the card as written
    (always as written while variants are turned off or the card is marked not to vary)."""
    data = json.loads(row["data"])
    variant = _load(row)
    if variant and variant != SKIP and enabled() and data.get("varies") is not False:
        return variant
    return data


def version(data: dict) -> str:
    """A short fingerprint of what was shown, which an answer names so it is graded against the
    version the learner saw even if a new one was stored in between."""
    return hashlib.sha1(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:12]


def _problem(q: dict) -> str:
    return json.dumps({k: v for k, v in q.items() if k not in _EXTRA and v not in ("", None)}, ensure_ascii=False)


# ---------------------------------------------------------------- asking


VARIER_SYSTEM = """\
You write a fresh version of a practice question for Margin, a personal learning tool, so that \
when the question comes back the learner practices the method instead of remembering the answer \
or recognising the wording. Write Markdown with LaTeX in $...$. Check your work before answering.
"""

CALC_TASK = """\
This calculation question keeps coming back in practice{named}:

<question>
{question}
</question>
{last}
Write a new version: the same idea, method and difficulty, with different given values (and, if \
it helps, a different setting), so its answer differs from the original's{last_too}. Work the \
solution out step by step and check it before writing the question.

- `question`: the new question, complete in itself.
- `answer`: its exact value, as a number or a short expression like "3/8" or "sqrt(2)/2".
- `unit` and `tolerance`: as the original has them (rescaled to the new answer), else "" and null.
- `explanation`: the worked solution, briefly.
- `exact_py`: Python defining `def exact(params):` that computes the answer from the givens \
(ignore `params`; use `fractions.Fraction` or `math` as needed). It is run to check your answer.
{skip_rule}"""

CALC_SKIP = """\
- `skip`: true only if the question has no givens that could change (it asks about a concept, a \
definition or a fixed fact rather than posing a worked problem); then the other fields are ignored.
"""
CALC_NO_SKIP = """\
- `skip`: false. If the question has no givens that could change, ask about the same idea in other \
words or from another angle instead.
"""

CALC_SCHEMA = _obj(
    {"skip": BOOL, "question": STR, "answer": STR, "unit": STR, "tolerance": {"type": ["number", "null"]}, "explanation": STR, "exact_py": STR}
)

CHOICE_TASK = """\
This multiple-choice question keeps coming back in practice{named}. I want to pick the right answer \
because I know it, not because I recognise its wording or the wrong answers I have seen beside it.

<question>
{question}
</question>
{last}
Write a new set of choices for it. The question itself stays exactly as written, and so does what it \
tests: {n} choices, exactly one of them right, no harder and no easier. Say the right answer in \
other words (leave it as it is only where it can't be put differently, as with a number, a formula \
or a name), and write fresh wrong answers, different from the original's{last_too} where the \
material allows: plausible, the mistakes someone who half understands the material would make, yet \
clearly wrong to someone who knows it. Keep all the choices alike in length, form and level of \
detail. None may refer to another by letter or position.

- `choices`: the {n} choices.
- `answer`: the 0-based index of the right one.
- `explanation`: briefly, why the right answer is right, naming no choice by letter.
"""

CHOICE_SCHEMA = _obj({"choices": _arr(STR), "answer": INT, "explanation": STR})


def _request(original: dict, last: dict | None, title: str) -> tuple[str, dict]:
    named = f' ("{title}")' if title else ""
    last_block = f"\n<last_version>\n{_problem(last)}\n</last_version>\n" if last else ""
    last_too = " and the last version's" if last else ""
    if original.get("type") == "choice":
        prompt = CHOICE_TASK.format(named=named, question=_problem(original), last=last_block, last_too=last_too, n=len(original.get("choices") or []))
        return prompt, CHOICE_SCHEMA
    prompt = CALC_TASK.format(
        named=named, question=_problem(original), last=last_block, last_too=last_too, skip_rule=CALC_SKIP if may_skip(original) else CALC_NO_SKIP
    )
    return prompt, CALC_SCHEMA


# ---------------------------------------------------------------- checking


class Rejected(ValueError):
    """A new version that isn't usable or didn't pass the Verifier; the message says why."""


def parse(out: dict, original: dict) -> tuple[dict, str | None]:
    """The new version from the varier's reply, and its exact code (None for a choice card); SKIP
    if it declined, where it may. Raises Rejected if unusable."""
    if original.get("type") == "choice":
        data = {"type": "choice", "question": original["question"], "choices": out.get("choices"), "answer": out.get("answer"),
                "explanation": out.get("explanation") or original.get("explanation", "")}  # fmt: skip
        if len(data["choices"] or []) != len(original.get("choices") or []):
            raise Rejected(f"{len(data['choices'] or [])} choices in place of {len(original.get('choices') or [])}")
        code = None
    else:
        if out.get("skip") is True:
            if not may_skip(original):
                raise Rejected("declined a card that always gets a new version")
            return dict(SKIP), None
        data = {k: out.get(k) for k in ("question", "answer", "unit", "tolerance", "explanation")}
        data["type"] = "calculation"
        if data.get("tolerance") is None:
            data.pop("tolerance")
        code = out.get("exact_py") or ""
        if not code.strip():
            raise Rejected("no exact code")
    try:
        q = model.validate_question(data)
    except model.CardError as e:
        raise Rejected(str(e)) from None
    if original.get("html"):
        q["html"] = True  # the original's text may hold HTML, and a choice card keeps its question
    if q["type"] == "calculation" and q["question"].strip() == str(original.get("question", "")).strip():
        raise Rejected("the same question as before")
    return q, code


def as_problem(q: dict, code: str | None) -> dict:
    """A new version as a problem the Verifier checks (verify.verify_problems)."""
    if q["type"] == "choice":
        return {"kind": "choice", "title": "", "setup_md": "", "question_md": q["question"], "options_md": q["choices"],
                "correct_index": q["answer"], "solution_md": q.get("explanation", ""), "exact_py": None, "sim_js": None, "params": []}  # fmt: skip
    return {"kind": "numeric", "title": "", "setup_md": "", "question_md": q["question"], "answer": {"kind": "number", "unit": q.get("unit", ""), "integer": False},
            "exact_py": code, "sim_js": None, "params": [], "solution_md": q.get("explanation", "")}  # fmt: skip


async def check(llm: LLM, q: dict, code: str | None) -> verify.Report:
    """The Verifier's checks on a new version, plus (calculation) that the answer it states is the
    value its exact code computes."""
    s = get_settings()
    ((rep, facts),) = await verify.verify_problems(llm, [as_problem(q, code)], solver_model=s.models["solver"])
    if rep.ok and q["type"] == "calculation":
        stated = model.expected_value(q["answer"])
        exact = facts.get("exact")
        tol = q.get("tolerance")
        same = exact is not None and (abs(stated - exact) <= tol + 1e-12 if tol is not None else verify.answers_match(stated, exact))
        rep.add("stated_answer", same, f"the stated answer {q['answer']} " + ("matches" if same else f"is not exact()'s {exact}"))
    return rep


# ---------------------------------------------------------------- making one


async def make(db: DB, card_id: int, llm: LLM | None = None) -> dict | None:
    """Ask for, check and store a card's next version; returns it (or SKIP), or None if none was
    made (not wanted, turned off, failed or rejected: then the card shows its original). Never
    raises: it runs in the background."""
    if card_id in _making:
        return None
    _making.add(card_id)
    try:
        return await _make(db, card_id, llm or get_llm())
    except Exception as e:  # a background task: log, never raise
        log.warning("card %s: no new version (%s)", card_id, e)
        _store(db, card_id, None)
        return None
    finally:
        _making.discard(card_id)


async def _make(db: DB, card_id: int, llm: LLM) -> dict | None:
    row = store.card(db, card_id)
    if row is None or not enabled() or not wants_variant(row):
        return None
    original = json.loads(row["data"])
    last = _load(row) if is_varied(row) else None
    deck = store.deck(db, row["deck_id"])
    prompt, schema = _request(original, last, deck["name"].rsplit("::", 1)[-1] if deck else "")
    try:
        out = await llm.structured(ROLE, VARIER_SYSTEM, prompt, schema, salt=f"card:{card_id}:{row['reps']}")
        q, code = parse(out, original)
    except (LLMError, Rejected) as e:
        log.info("card %s: new version not made (%s)", card_id, e)
        _store(db, card_id, None, row["data"])
        return None
    if q == SKIP:
        _store(db, card_id, q, row["data"])
        return q
    rep = await check(llm, q, code)
    if not rep.ok:
        log.info("card %s: new version rejected (%s)", card_id, rep.failures())
        _store(db, card_id, None, row["data"])
        return None
    if not _store(db, card_id, q, row["data"]):
        return None
    return q


def _store(db: DB, card_id: int, variant: dict | None, data: str | None = None) -> bool:
    """Store a card's next version (None: none, so it shows its original), unless the card was
    edited meanwhile (its data is no longer `data`)."""
    value = json.dumps(variant, ensure_ascii=False) if variant else ""
    if data is None:
        return db.run("UPDATE cards SET variant = ? WHERE id = ?", [value, card_id]) is not None
    with db.tx() as con:
        return con.execute("UPDATE cards SET variant = ? WHERE id = ? AND data = ?", (value, card_id, data)).rowcount > 0
