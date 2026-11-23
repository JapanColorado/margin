"""Grading numeric answers. One place, used by study, sealed tests and the diagnostic."""

from __future__ import annotations

import math


def round_sig(x: float, sig: int) -> float:
    if x == 0 or not math.isfinite(x):
        return x
    return round(x, sig - 1 - int(math.floor(math.log10(abs(x)))))


def is_correct(value: float, exact: float, integer: bool = False) -> bool:
    """An answer is right if it is within 2% of the exact value, or is the exact value
    correctly rounded to 2 or more significant figures. Whole-number answers must be exact."""
    if integer:
        return abs(value - exact) < 1e-9
    if abs(value - exact) <= 0.02 * abs(exact) + 1e-12:
        return True
    scale = max(1.0, abs(exact))
    return any(abs(value - round_sig(exact, s)) <= 1e-9 * scale for s in (2, 3, 4))


def prediction_tolerance(answer: dict) -> dict:
    """How close a pre-instruction prediction must be to count as a hit."""
    if answer.get("integer"):
        return {"abs": 0.0, "rel": 0.0}
    if answer.get("kind") == "probability":
        return {"abs": 0.02, "rel": 0.05}
    return {"abs": 0.0, "rel": 0.05}


def prediction_verdict(value: float, exact: float, answer: dict) -> str:
    tol = prediction_tolerance(answer)
    err = abs(value - exact)
    if err <= max(tol["abs"], tol["rel"] * abs(exact)) + 1e-12:
        return "hit"
    near_abs = 0.07 if answer.get("kind") == "probability" else 0.0
    if err <= max(near_abs, 0.15 * abs(exact)):
        return "near"
    return "miss"
