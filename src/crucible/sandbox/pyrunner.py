"""Run model-written exact-answer Python in the sandbox."""

from __future__ import annotations

import sys
from dataclasses import dataclass

from .launch import HERE, SandboxError, run_child


@dataclass
class PyResult:
    ok: bool
    value: float | None = None
    text: str | None = None  # exact form when there is one, e.g. "3/10"
    error: str | None = None
    data: dict | None = None  # structured results (run_points)


async def run_calls(code: str, calls: list[tuple[str, list]], *, timeout: float = 30.0) -> list[PyResult]:
    """Call each `(function name, args)` in one sandboxed child process."""
    payload = {"code": code, "calls": [{"fn": fn, "args": args} for fn, args in calls]}
    try:
        out = await run_child([sys.executable, "-I", "-B", str(HERE / "py_child.py")], payload, timeout=timeout)
    except SandboxError as e:
        return [PyResult(False, error=str(e)) for _ in calls]
    if not out.get("ok"):
        return [PyResult(False, error=out.get("error", "unknown error")) for _ in calls]
    return [
        PyResult(True, r["value"], r.get("text")) if r.get("ok") else PyResult(False, error=r.get("error"))
        for r in out["results"]
    ]


async def run_exact(code: str, param_sets: list[dict], *, fn: str = "exact", timeout: float = 30.0) -> list[PyResult]:
    """Call `fn(params)` once per parameter set."""
    return await run_calls(code, [(fn, [p]) for p in param_sets], timeout=timeout)


async def run_points(code: str, param_sets: list[dict], *, fn: str = "exact_points", timeout: float = 30.0) -> list[PyResult]:
    """Call `fn(params)`, which returns {point id: (x, y)}, once per parameter set."""
    payload = {"code": code, "calls": [{"fn": fn, "args": [p], "points": True} for p in param_sets]}
    try:
        out = await run_child([sys.executable, "-I", "-B", str(HERE / "py_child.py")], payload, timeout=timeout)
    except SandboxError as e:
        return [PyResult(False, error=str(e)) for _ in param_sets]
    if not out.get("ok"):
        return [PyResult(False, error=out.get("error", "unknown error")) for _ in param_sets]
    return [PyResult(True, data=r.get("data")) if r.get("ok") else PyResult(False, error=r.get("error")) for r in out["results"]]
