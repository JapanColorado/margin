"""Run model-written simulation JavaScript headlessly (Node), via the shared sim core."""

from __future__ import annotations

import re
import shutil
import subprocess
from dataclasses import dataclass, field
from functools import lru_cache

from .launch import HERE, SandboxError, run_child


@dataclass
class SimResult:
    ok: bool
    estimate: float | None = None
    se: float | None = None
    n: int = 0
    accepted: int = 0
    min: float | None = None
    max: float | None = None
    samples: list = field(default_factory=list)
    error: str | None = None


@lru_cache(maxsize=1)
def node_path() -> str | None:
    return shutil.which("node")


@lru_cache(maxsize=1)
def _permission_flags() -> tuple[str, ...]:
    """Node's permission model (no fs writes, no child processes, no workers), if this Node has it."""
    node = node_path()
    if not node:
        return ()
    for flag in ("--permission", "--experimental-permission"):
        flags = (flag, f"--allow-fs-read={HERE}")
        try:
            r = subprocess.run(
                [node, *flags, "-e", "process.stdout.write('ok')"], capture_output=True, text=True, timeout=20
            )
            if r.returncode == 0 and r.stdout == "ok":
                return flags
        except Exception:
            pass
    return ()


async def run_sim(
    code: str,
    param_sets: list[dict],
    *,
    estimand: str = "mean",
    batches: int = 40,
    batch_size: int = 5000,
    seed: int = 12345,
    keep_samples: int = 0,
    timeout: float = 240.0,
    budget_ms: int = 6000,
) -> list[SimResult]:
    node = node_path()
    if not node:
        return [SimResult(False, error="node is not installed; simulations cannot be verified") for _ in param_sets]
    payload = {
        "code": code,
        "keepSamples": keep_samples,
        "runs": [
            {
                "params": p, "seed": seed + i, "batches": batches, "batchSize": batch_size, "estimand": estimand,
                # Aim for a few seconds per setting however slow one trial is; hard stop at 30 s.
                "budgetMs": budget_ms, "minBatchSize": 250, "timeoutMs": 30000,
            }
            for i, p in enumerate(param_sets)
        ],
    }
    cmd = [node, "--max-old-space-size=256", *_permission_flags(), str(HERE / "node_runner.js")]
    try:
        # Node reserves a large virtual address space; an RLIMIT_AS would kill it at start-up.
        out = await run_child(cmd, payload, timeout=timeout, mem_bytes=0)
    except SandboxError as e:
        return [SimResult(False, error=str(e)) for _ in param_sets]
    if not out.get("ok"):
        return [SimResult(False, error=out.get("error", "unknown error")) for _ in param_sets]
    res = []
    for r in out["results"]:
        if r.get("ok"):
            res.append(
                SimResult(True, r.get("estimate"), r.get("se"), r.get("n", 0), r.get("accepted", 0), r.get("min"), r.get("max"), r.get("samples") or [])
            )
        else:
            res.append(SimResult(False, error=r.get("error")))
    return res


_MODEL_RE = re.compile(r"function\s+model\s*\(")
_TRIAL_RE = re.compile(r"function\s+trial\s*\(")
_SCENE_RE = re.compile(r"function\s+scene\s*\(")


def sim_kind(code: str | None) -> str:
    """Which contract the code follows (the same rule as SimCore.simKind): "trial" if it defines
    trial(); otherwise "scene" (a drawn picture) or "model" (one number); "trial" by default."""
    code = code or ""
    if _TRIAL_RE.search(code):
        return "trial"
    if _SCENE_RE.search(code):
        return "scene"
    return "model" if _MODEL_RE.search(code) else "trial"


@dataclass
class SceneResult:
    ok: bool
    scene: dict | None = None
    error: str | None = None


async def run_figure(code: str, param_sets: list[dict], *, timeout: float = 30.0) -> list[SceneResult]:
    """Evaluate a `figure(params)` at each parameter set; `scene` is the validated, normalised drawing."""
    return await run_scene(code, param_sets, timeout=timeout, mode="figure")


async def run_scene(code: str, param_sets: list[dict], *, timeout: float = 30.0, mode: str = "scene") -> list[SceneResult]:
    """Evaluate a `scene(params)` at each parameter set; returns the validated, normalised scene."""
    node = node_path()
    if not node:
        return [SceneResult(False, error="node is not installed; simulations cannot be verified") for _ in param_sets]
    payload = {"mode": mode, "code": code, "runs": [{"params": p, "timeoutMs": 5000} for p in param_sets]}
    cmd = [node, "--max-old-space-size=256", *_permission_flags(), str(HERE / "node_runner.js")]
    try:
        out = await run_child(cmd, payload, timeout=timeout, mem_bytes=0)
    except SandboxError as e:
        return [SceneResult(False, error=str(e)) for _ in param_sets]
    if not out.get("ok"):
        return [SceneResult(False, error=out.get("error", "unknown error")) for _ in param_sets]
    return [SceneResult(True, r.get("scene")) if r.get("ok") else SceneResult(False, error=r.get("error")) for r in out["results"]]


@dataclass
class ModelResult:
    ok: bool
    value: float | None = None
    error: str | None = None


async def run_model(code: str, param_sets: list[dict], *, timeout: float = 30.0) -> list[ModelResult]:
    """Evaluate a deterministic `model(params)` at each parameter set."""
    node = node_path()
    if not node:
        return [ModelResult(False, error="node is not installed; simulations cannot be verified") for _ in param_sets]
    payload = {"mode": "model", "code": code, "runs": [{"params": p, "timeoutMs": 5000} for p in param_sets]}
    cmd = [node, "--max-old-space-size=256", *_permission_flags(), str(HERE / "node_runner.js")]
    try:
        out = await run_child(cmd, payload, timeout=timeout, mem_bytes=0)
    except SandboxError as e:
        return [ModelResult(False, error=str(e)) for _ in param_sets]
    if not out.get("ok"):
        return [ModelResult(False, error=out.get("error", "unknown error")) for _ in param_sets]
    return [ModelResult(True, r.get("value")) if r.get("ok") else ModelResult(False, error=r.get("error")) for r in out["results"]]
