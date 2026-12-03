"""Checking an answer to a card, and the rating it earns (docs/margin-plan.md 5.2, decision 3).

- choice and truefalse are graded here, by code; calculation too, reading the answer with
  `util.parse_number` (Margin's one answer grammar) and Study Reader's tolerance: the card's own
  `tolerance` (absolute) if it has one, else 1% of the expected value.
- short_answer is graded by the `grader` role (grader.grade_free) against the card's rubric, and
  the learner can override the verdict.
- self_check, fill_in and image_labels are self-rated: the answer is revealed and the learner rates.

The rating of an auto-graded answer comes from its verdict and the confidence tapped before
checking: wrong is 1 (Missed) whatever the tap; right at 40 / 70 / 95% (confidence 1 / 2 / 3) is
2 Shaky / 3 Got it / 4 Easy. A partly right short answer is 2.
"""

from __future__ import annotations

import math
import re

from ..util import NumberParseError, parse_number
from .model import RELATIVE_TOLERANCE, expected_value

# Confidence taps, as on concept problems (calibration levels): 1 → 40%, 2 → 70%, 3 → 95%.
CONFIDENCE_LEVELS = {1: 0.40, 2: 0.70, 3: 0.95}
RIGHT_RATINGS = {1: 2, 2: 3, 3: 4}
# A verdict as a rating when no confidence was tapped (an override without one, an import).
VERDICT_RATINGS = {"correct": 3, "partial": 2, "incorrect": 1}


class AnswerError(ValueError):
    """An answer that can't be graded as entered (an unreadable number, no choice); nothing is
    recorded and the message is shown."""


def rating_for(verdict: str, confidence: int | None) -> int:
    """The FSRS rating an auto-graded answer earns (module docstring)."""
    if verdict == "incorrect":
        return 1
    if verdict == "partial":
        return 2
    if confidence in RIGHT_RATINGS:
        return RIGHT_RATINGS[confidence]
    return VERDICT_RATINGS.get(verdict, 1)


def response_text(response: dict) -> str:
    """What was typed for a calculation or short answer (`text`; `latex` as Study Reader sent it)."""
    return str(response.get("text", response.get("latex", "")) or "").strip()


def grade_local(data: dict, response: dict) -> str:
    """The verdict on an answer to a choice, true/false or calculation card. response:
    {"choice": i} | {"value": bool} | {"text": "41"}. Raises AnswerError if it can't be graded."""
    kind = data.get("type")
    if kind == "choice":
        choice = response.get("choice")
        if isinstance(choice, bool) or not isinstance(choice, int) or not 0 <= choice < len(data.get("choices", [])):
            raise AnswerError("Pick one of the choices.")
        return "correct" if choice == data["answer"] else "incorrect"
    if kind == "truefalse":
        value = response.get("value")
        if not isinstance(value, bool):
            raise AnswerError("Answer true or false.")
        return "correct" if value is data["answer"] else "incorrect"
    if kind == "calculation":
        text = response_text(response)
        if not text:
            raise AnswerError("Enter a number.")
        try:
            given = parse_number(text)
        except NumberParseError as e:
            raise AnswerError(str(e)) from None
        expected = expected_value(data["answer"])
        tol = data.get("tolerance")
        if tol is None:
            tol = RELATIVE_TOLERANCE * abs(expected)
        return "correct" if math.isclose(given, expected, rel_tol=0, abs_tol=tol + 1e-12) else "incorrect"
    raise ValueError(f"a {kind} card isn't graded by code")


def rubric_points(data: dict) -> list[str]:
    """A short answer's key points for the grader: the rubric's lines (a list as '- a\\n- b'), else
    the rubric as one point, else the model answer."""
    rubric = str(data.get("rubric") or "").strip()
    if rubric:
        lines = [re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", ln).strip() for ln in rubric.splitlines()]
        lines = [ln for ln in lines if ln]
        if len(lines) > 1:
            return lines
        return [rubric]
    return [str(data.get("answer") or "").strip() or "A correct answer to the question."]


def verdict_of(grade: dict) -> str:
    """A short answer's verdict from the grader's marks: passed is correct, some credit partial."""
    if grade.get("passed"):
        return "correct"
    return "partial" if (grade.get("score") or 0) > 0 else "incorrect"


async def grade_short(llm, data: dict, text: str) -> dict:
    """Grade a short answer with the `grader` role: {score, passed, points, wrong_claims,
    feedback_md, verdict}. Raises whatever the model call raises (the caller records the review as
    pending a rating)."""
    from ..grader import grade_free

    out = await grade_free(llm, question_md=str(data.get("question", "")), points=rubric_points(data), answer=text, role="grader")
    return {**out, "verdict": verdict_of(out)}


def shown_answer(data: dict) -> dict:
    """What is shown once an attempt is recorded: the answer and explanation (and a short answer's
    rubric), keyed for the client."""
    out = {"answer": data.get("answer"), "explanation": data.get("explanation", "")}
    if data.get("type") == "short_answer":
        out["rubric"] = data.get("rubric", "")
    if data.get("type") == "calculation":
        out["unit"] = data.get("unit", "")
        try:
            out["value"] = expected_value(data.get("answer"))
        except ValueError:
            out["value"] = None
    return out
