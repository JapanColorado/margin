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


# ---------------------------------------------------------------- graph questions

GRAPH_MODES = ("regions", "point", "curve", "shift", "place")
DIRECTIONS = ("left", "right", "up", "down")
PLACE_TOL = 0.06  # a placed point counts within this share of the plot of where it belongs


def graph_answered(mode: str, answer: dict | None) -> bool:
    """Has the learner marked anything a graph question of this mode can be graded on?"""
    a = answer or {}
    if mode == "shift":
        return isinstance(a.get("curve"), str) and a.get("direction") in DIRECTIONS
    if mode == "place":
        return all(isinstance(a.get(k), (int, float)) and math.isfinite(a[k]) for k in ("x", "y"))
    marks = a.get("marks")
    return isinstance(marks, list) and bool(marks) and all(isinstance(m, str) for m in marks)


def graph_correct(mode: str, figure: dict, key: dict, answer: dict | None) -> bool:
    """Grade a graph answer against the key (both in the GraphAnswer shape of web/src/api/types.ts).
    Regions: the same set of ids. Point, curve: the one id. Shift: curve and direction.
    Place: within PLACE_TOL of the target, each axis scaled by its range."""
    if not graph_answered(mode, answer):
        return False
    a = answer or {}
    if mode == "shift":
        return a["curve"] == key.get("curve") and a["direction"] == key.get("direction")
    if mode == "place":
        sx = figure["x"]["max"] - figure["x"]["min"]
        sy = figure["y"]["max"] - figure["y"]["min"]
        return math.hypot((a["x"] - key["x"]) / sx, (a["y"] - key["y"]) / sy) <= PLACE_TOL + 1e-12
    if mode in ("point", "curve") and len(a["marks"]) != 1:
        return False
    return set(a["marks"]) == set(key.get("marks") or [])


def graph_n_options(p: dict) -> int:
    """Roughly how many equally likely answers a guesser chooses between on a graph item (for
    the guess rates of the learner model and the placement quiz)."""
    fig, mode = p.get("figure") or {}, (p.get("graph") or {}).get("mode")
    if mode == "regions":
        return max(2, 2 ** len(fig.get("regions") or []) - 1)
    if mode == "point":
        return max(2, len(fig.get("points") or []))
    if mode == "curve":
        return max(2, len(fig.get("curves") or []))
    if mode == "shift":
        return max(2, 2 * len(fig.get("curves") or []))
    return 20  # place: a tap lands within tolerance of a given spot about one time in twenty or less
