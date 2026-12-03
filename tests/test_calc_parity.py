"""The page's calculator (web/src/calc/*.ts) and its answer parser (web/src/lib/grading.ts) against
the Python ones (margin.calc, util.parse_number), on the fixtures in tests/calc_cases.json that
scripts/calc_fixtures.py writes from the Python side. The two must read the same LaTeX into the
same expressions, give the same values (exact ones exactly, floats to within rounding) and the same
messages, so that what the calculator and an offline session accept is what the server accepts."""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from fractions import Fraction
from pathlib import Path

import pytest

from margin.calc.engine import parse_value

ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / "tests" / "calc_cases.json"


@pytest.fixture(scope="module")
def both():
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not available")
    ours = json.loads(CASES.read_text(encoding="utf-8"))
    src = (ROOT / "web" / "src").as_uri() + "/"
    out = subprocess.run([node, str(ROOT / "tests" / "calc_parity.mjs"), src, str(CASES)], capture_output=True, text=True, timeout=600)
    assert out.returncode == 0, out.stderr[-4000:]
    return ours, json.loads(out.stdout)


def close(a: float, b: float) -> bool:
    if math.isnan(a) or math.isnan(b):
        return math.isnan(a) and math.isnan(b)
    if math.isinf(a) or math.isinf(b):
        return a == b
    return abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b))


def same_number(py: dict, ts: dict, loose: bool) -> bool:
    """Exact values exactly (and their text); floats to within rounding. `loose`: a derivative's
    value may come out exact on one side and as a float on the other (the written forms differ)."""
    if "value" not in ts:
        return False
    p, t = parse_value(py["value"]), parse_value(ts["value"])
    if not py.get("float") and not ts.get("float"):
        return p == t and py["text"] == ts["text"]
    if py.get("float") != ts.get("float") and not loose:
        return False
    return close(float(p), float(t))


def same(py: dict, ts: dict, loose: bool = False) -> bool:
    if "crash" in py:
        return True  # Python itself fails (RecursionError and the like): nothing to match
    if "error" in py:
        return ts.get("error") == py["error"]
    if "function" in py:
        return ts.get("function") == py["function"] and ts.get("derivative", py.get("derivative")) == py.get("derivative")
    if "formula" in py:
        return "formula" in ts
    if "roots" in py:
        if "roots" not in ts or len(ts["roots"]) != len(py["roots"]) or ts["more"] != py["more"]:
            return False
        return all(close(float(parse_value(a)), float(parse_value(b))) for a, b in zip(py["roots"], ts["roots"]))
    return same_number(py, ts, loose)


def report(bad: list) -> str:
    return f"{len(bad)} differ, e.g.:\n" + "\n".join(json.dumps(b, ensure_ascii=False) for b in bad[:25])


def test_latex_reads_the_same(both):
    ours, theirs = both
    bad = []
    for py, ts in zip(ours["latex"], theirs["latex"]):
        if py["quiz"] != ts["quiz"] or py["calc"] != ts["calc"]:
            bad.append({"latex": py["latex"], "py": [py["quiz"], py["calc"]], "ts": [ts["quiz"], ts["calc"]]})
        elif "value" in py and not same(py["value"], ts.get("value", {})):
            bad.append({"latex": py["latex"], "py": py["value"], "ts": ts.get("value")})
    assert not bad, report(bad)


@pytest.mark.parametrize("part", ["compute", "degrees"])
def test_expressions_give_the_same_values(both, part):
    ours, theirs = both
    bad = [{"expr": py["expr"], "py": py, "ts": ts} for py, ts in zip(ours[part], theirs[part]) if not same(py, ts)]
    assert not bad, report(bad)


def test_answers_read_the_same(both):
    ours, theirs = both
    bad = []
    for py, ts in zip(ours["answers"], theirs["answers"]):
        if "error" in py:
            ok = ts.get("error") == py["error"]
        else:
            ok = "value" in ts and close(float(py["value"]), float(ts["value"]))
        if not ok:
            bad.append({"text": py["text"], "py": py, "ts": ts})
    assert not bad, report(bad)


def test_sessions_go_the_same_way(both):
    ours, theirs = both
    bad = []
    for ps, ts in zip(ours["sessions"], theirs["sessions"]):
        for py, t in zip(ps["steps"], ts["steps"]):
            if not same(py, t, loose=True) or py.get("name") != t.get("name", py.get("name")):
                bad.append({"degrees": ps["degrees"], "input": py["input"], "py": py, "ts": t})
    assert not bad, report(bad)


def test_values_are_written_the_same(both):
    ours, theirs = both
    bad = [{"py": py, "ts": ts} for py, ts in zip(ours["values"], theirs["values"]) if py != ts]
    assert not bad, report(bad)


def test_the_fixtures_are_current():
    """calc_cases.json is what the Python engine gives now: regenerate it after changing behaviour."""
    from margin.calc.engine import Calculator, store_value

    data = json.loads(CASES.read_text(encoding="utf-8"))
    for case in data["compute"][:300]:
        if "value" in case:
            assert store_value(Calculator().compute(case["expr"])) == case["value"], case["expr"]


_ = Fraction
