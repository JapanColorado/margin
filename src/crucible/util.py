"""Small shared helpers: time, statistics, text matching, safe number parsing."""

from __future__ import annotations

import ast
import hashlib
import json
import math
import operator
import re
import unicodedata
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from fractions import Fraction
from typing import Any


def now() -> datetime:
    return datetime.now(timezone.utc)


def now_iso() -> str:
    return now().isoformat(timespec="seconds")


def parse_iso(s: str) -> datetime:
    return datetime.fromisoformat(s)


def iso_in(days: float) -> str:
    return (now() + timedelta(days=days)).isoformat(timespec="seconds")


def sha(*parts: Any) -> str:
    h = hashlib.sha256()
    for p in parts:
        if isinstance(p, bytes):
            h.update(p)
        else:
            h.update(json.dumps(p, sort_keys=True, default=str).encode())
        h.update(b"\x00")
    return h.hexdigest()


def wilson(successes: int, n: int, z: float = 1.96) -> tuple[float | None, float | None]:
    """Wilson score interval for a binomial proportion."""
    if n == 0:
        return None, None
    p = successes / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return max(0.0, centre - half), min(1.0, centre + half)


# ---------------------------------------------------------------- quote matching

_WS = re.compile(r"\s+")
_DROP = re.compile(r"[^a-z0-9]+")


def normalise_text(s: str) -> str:
    """Lower-case, strip accents/ligatures/markup so a quote can be found in its source
    even after Markdown or LaTeX reformatting."""
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.lower()
    s = _DROP.sub(" ", s)
    return _WS.sub(" ", s).strip()


def quote_in_text(quote: str, text: str, threshold: float = 0.85) -> bool:
    """True if `quote` appears in `text` verbatim (after normalisation) or nearly so."""
    q = normalise_text(quote)
    t = normalise_text(text)
    if not q:
        return False
    if q in t:
        return True
    if len(q) < 12:
        return False
    # Fuzzy: find the best-aligned window of the text and require most of the quote to match.
    m = SequenceMatcher(None, q, t, autojunk=False)
    blocks = [b for b in m.get_matching_blocks() if b.size > 0]
    if not blocks:
        return False
    best = 0.0
    for b in blocks:
        start = max(0, b.b - b.a)
        window = t[start : start + len(q) + 20]
        r = SequenceMatcher(None, q, window, autojunk=False).ratio()
        best = max(best, r)
        if best >= threshold:
            return True
    return best >= threshold


# ---------------------------------------------------------------- number parsing

_BIN = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.Pow: operator.pow,
}


class NumberParseError(ValueError):
    pass


def _ev(node: ast.AST) -> Fraction | float:
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return Fraction(str(node.value)) if isinstance(node.value, int) else Fraction(repr(node.value))
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        v = _ev(node.operand)
        return -v if isinstance(node.op, ast.USub) else v
    if isinstance(node, ast.BinOp) and type(node.op) in _BIN:
        a, b = _ev(node.left), _ev(node.right)
        if isinstance(node.op, ast.Pow):
            if abs(float(b)) > 200 or abs(float(a)) > 1e6:
                raise NumberParseError("exponent too large")
            if isinstance(b, Fraction) and b.denominator == 1 and isinstance(a, Fraction):
                return a ** int(b)
            return float(a) ** float(b)
        if isinstance(node.op, ast.Div) and b == 0:
            raise NumberParseError("division by zero")
        return _BIN[type(node.op)](a, b)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "sqrt" and len(node.args) == 1:
        return math.sqrt(float(_ev(node.args[0])))
    raise NumberParseError("unsupported expression")


def parse_number(text: str) -> float:
    """Parse what a learner types as a numeric answer: 0.3, .3, 3/10, 30%, 1 - (5/6)^4,
    $1,250, 2*sqrt(3). Raises NumberParseError with a readable message otherwise."""
    s = (text or "").strip()
    if not s:
        raise NumberParseError("Enter a number, e.g. 0.3, 3/10 or 30%.")
    s = s.replace("−", "-").replace("–", "-").replace("×", "*").replace("÷", "/").replace("^", "**")
    s = s.replace("$", "").replace("£", "").replace("€", "")
    s = re.sub(r"(?<=\d),(?=\d{3}\b)", "", s)  # thousands separators
    percent = s.endswith("%")
    if percent:
        s = s[:-1].strip()
    if len(s) > 80:
        raise NumberParseError("That answer is too long to be a number.")
    try:
        tree = ast.parse(s, mode="eval")
        v = _ev(tree.body)
    except NumberParseError:
        raise
    except Exception:
        raise NumberParseError(f"Could not read {text.strip()!r} as a number. Try 0.3, 3/10 or 30%.") from None
    out = float(v)
    if percent:
        out /= 100.0
    if not math.isfinite(out):
        raise NumberParseError("That is not a finite number.")
    return out


def within_tolerance(value: float, exact: float, abs_tol: float, rel_tol: float) -> bool:
    return abs(value - exact) <= max(abs_tol, rel_tol * abs(exact)) + 1e-12


def jdump(x: Any) -> str:
    return json.dumps(x, ensure_ascii=False)


def jload(s: str | None, default: Any = None) -> Any:
    if s is None or s == "":
        return default
    return json.loads(s)
