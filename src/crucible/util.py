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


_clock_offset = timedelta(0)


def now() -> datetime:
    return datetime.now(timezone.utc) + _clock_offset


def shift_clock(delta: timedelta | None) -> None:
    """Move Crucible's clock (tests and `crucible simulate` only): spacing, forgetting and
    sealed-test delays are all functions of now(). None resets it."""
    global _clock_offset
    _clock_offset = timedelta(0) if delta is None else _clock_offset + delta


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


# The functions and constants an answer may use. `web/src/lib/grading.ts` (parseNumber) has the
# same list and the same rules: angles in radians, `log` base 10 and `ln` natural, as on a
# calculator's keys and as the in-app calculator reads them.
_FUNCTIONS = {
    "sqrt": math.sqrt, "exp": math.exp, "ln": math.log, "log": math.log10, "log10": math.log10, "log2": math.log2,
    "sin": math.sin, "cos": math.cos, "tan": math.tan, "asin": math.asin, "acos": math.acos, "atan": math.atan,
    "abs": abs,
}  # fmt: skip
_COUNTING = {"factorial": (1, math.factorial), "comb": (2, math.comb), "perm": (2, math.perm)}
_CONSTANTS = {"pi": math.pi, "e": math.e}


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
    if isinstance(node, ast.Name) and node.id in _CONSTANTS:
        return _CONSTANTS[node.id]
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
        name, args = node.func.id, [_ev(a) for a in node.args]
        if name in _FUNCTIONS and len(args) == 1:
            try:
                return _FUNCTIONS[name](float(args[0]))
            except (ValueError, OverflowError):
                raise NumberParseError(f"{name}({float(args[0]):g}) is not a real number") from None
        if name in _COUNTING and len(args) == _COUNTING[name][0]:
            if any(a != int(a) or not 0 <= a <= 170 for a in args):
                raise NumberParseError(f"{name} needs whole numbers from 0 to 170")
            return Fraction(_COUNTING[name][1](*(int(a) for a in args)))
    raise NumberParseError("unsupported expression")


def parse_number(text: str) -> float:
    """Parse what a learner types as a numeric answer: 0.3, .3, 3/10, 30%, 1 - (5/6)^4,
    $1,250, 2*sqrt(3), exp(-0.5), ln(2), comb(5, 2)/2^5, pi/4. Raises NumberParseError with a
    readable message otherwise."""
    s = (text or "").strip()
    if not s:
        raise NumberParseError("Enter a number, e.g. 0.3, 3/10 or 30%.")
    s = s.replace("−", "-").replace("–", "-").replace("×", "*").replace("÷", "/").replace("^", "**")
    s = s.replace("$", "").replace("£", "").replace("€", "")
    if "comb" not in s and "perm" not in s:  # there a comma separates arguments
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


# ---------------------------------------------------------------- double-escaped model output

# Occasionally a model writes a JSON string field as if it were escaping it a second time:
# newlines arrive as the two characters "\n" and every LaTeX backslash is doubled ("\\frac").
# In such a field, single-backslash sequences are JSON escapes and double backslashes are the
# real ones, so the cure is to decode it as a JSON string body once more. The danger is doing
# that to healthy text, where "\neq" and "\times" are LaTeX: detection must be strict.

_LATEX_N = {
    "nabla", "natural", "ne", "nearrow", "neg", "neq", "newline", "nexists", "ngeq", "ni", "nleq", "nmid", "nolimits", "nonumber",
    "normalsize", "not", "notin", "nparallel", "nrightarrow", "nleftarrow", "nsim", "nsubseteq", "nsupseteq", "nu", "nwarrow", "ncong",
}
_DOUBLED_CMD = re.compile(r"\\\\[A-Za-z]{2,}")
_SINGLE_CMD = re.compile(r"(?<!\\)\\([A-Za-z]+)")


def _escape_signals(s: str) -> tuple[int, int, int]:
    """(doubled LaTeX commands, healthy single-backslash commands, literal newline escapes)."""
    doubled = len(_DOUBLED_CMD.findall(s))
    healthy = literal_nl = 0
    for m in _SINGLE_CMD.finditer(s):
        word = m.group(1)
        if word[0] == "n" and not any(word.startswith(c) and (len(word) == len(c) or not word[len(c)].islower()) for c in _LATEX_N):
            literal_nl += 1  # "\nThe", "\n" + digits/space ... : a newline escape, not a command
        elif word[0] == "n" and word not in _LATEX_N and not any(word.startswith(c) for c in _LATEX_N):
            literal_nl += 1
        else:
            healthy += 1
    literal_nl += len(re.findall(r"(?<!\\)\\n(?![A-Za-z])", s))
    return doubled, healthy, literal_nl


def looks_double_escaped(s: str) -> bool:
    if "\\" not in s:
        return False
    doubled, healthy, literal_nl = _escape_signals(s)
    if literal_nl >= 2 and healthy == 0:
        return True
    return doubled >= 1 and healthy == 0 and (literal_nl >= 1 or doubled >= 2)


def unescape_once(s: str) -> str:
    """Decode one level of JSON string escaping, leaving unknown escapes untouched."""
    out = []
    i = 0
    simple = {"n": "\n", "t": "\t", '"': '"', "/": "/", "\\": "\\", "r": ""}
    while i < len(s):
        c = s[i]
        if c == "\\" and i + 1 < len(s) and s[i + 1] in simple:
            out.append(simple[s[i + 1]])
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def fix_text(s: str, code: bool = False) -> str:
    """Repair a double-escaped string field; return healthy text unchanged."""
    if code:
        # Source code that arrived as one line with literal "\n" in it.
        return unescape_once(s) if "\n" not in s and "\\n" in s else s
    return unescape_once(s) if looks_double_escaped(s) else s


_CODE_KEYS = {"exact_py", "sim_js", "naive_py", "solve_py"}


def fix_strings(obj: Any, key: str | None = None) -> Any:
    """Apply fix_text to every string in a JSON-like structure."""
    if isinstance(obj, str):
        return fix_text(obj, code=key in _CODE_KEYS)
    if isinstance(obj, list):
        return [fix_strings(x, key) for x in obj]
    if isinstance(obj, dict):
        return {k: fix_strings(v, k) for k, v in obj.items()}
    return obj


def markdown_problem(s: str | None) -> str | None:
    """A reason this Markdown would render wrongly, or None."""
    if not s:
        return None
    doubled, healthy, literal_nl = _escape_signals(s)
    if literal_nl:
        return "contains literal \\n sequences instead of line breaks"
    if doubled and doubled >= max(2, healthy):
        return "LaTeX backslashes are doubled (\\\\frac instead of \\frac)"
    if s.count("$$") % 2:
        return "unbalanced $$ display-math delimiters"
    return None
