"""Run model-written figure JavaScript headlessly (Node), via figure_core.js."""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from functools import lru_cache

from .launch import HERE, SandboxError, run_child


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


@dataclass
class SceneResult:
    ok: bool
    scene: dict | None = None
    error: str | None = None


async def run_figure(code: str, param_sets: list[dict], *, timeout: float = 30.0) -> list[SceneResult]:
    """Evaluate a `figure(params)` at each parameter set; `scene` is the validated, normalised drawing."""
    node = node_path()
    if not node:
        return [SceneResult(False, error="node is not installed; figures cannot be verified") for _ in param_sets]
    payload = {"mode": "figure", "code": code, "runs": [{"params": p, "timeoutMs": 5000} for p in param_sets]}
    cmd = [node, "--max-old-space-size=256", *_permission_flags(), str(HERE / "node_runner.js")]
    try:
        # Node reserves a large virtual address space; an RLIMIT_AS would kill it at start-up.
        out = await run_child(cmd, payload, timeout=timeout, mem_bytes=0)
    except SandboxError as e:
        return [SceneResult(False, error=str(e)) for _ in param_sets]
    if not out.get("ok"):
        return [SceneResult(False, error=out.get("error", "unknown error")) for _ in param_sets]
    return [SceneResult(True, r.get("scene")) if r.get("ok") else SceneResult(False, error=r.get("error")) for r in out["results"]]
