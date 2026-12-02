"""Launching sandboxed child processes.

Model-written code (exact-answer Python, simulation JavaScript) only ever runs through here.
Layers, strongest available first:

  1. bubblewrap (`bwrap`), when installed and working: no network, no home directory, a
     read-only view of just the interpreter and its libraries, a private /tmp.
  2. Always: a wiped environment, an empty working directory, CPU / memory / file-size
     rlimits (set with the `prlimit` utility, never with a preexec_fn), a hard wall-clock
     timeout, and stdin/stdout as the only channel.
  3. In-language restrictions (import allow-list in py_child.py; an empty vm context and
     Node's permission model in node_runner.js).

Where bubblewrap cannot run (a Docker container), CRUCIBLE_SANDBOX_SOCKET hands every child to the
sandbox service in a separate container with no network and none of the server's data (remote.py),
which runs it with layers 2 and 3.
"""

from __future__ import annotations

import asyncio
import json
import os
import resource
import shutil
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).resolve().parent


class SandboxError(RuntimeError):
    pass


def _ro_paths() -> list[str]:
    """Everything a Python or Node child needs to read."""
    paths = {str(HERE), sys.prefix, sys.base_prefix, sys.exec_prefix}
    # An interpreter is often reached through a chain of symlinks (a uv venv links to
    # `cpython-3.13-…/bin/python3.13`, and that directory is itself a link to `cpython-3.13.14-…`).
    # Every hop has to exist inside the sandbox, not just the final target.
    for exe in (sys.executable, shutil.which("node")):
        hop = Path(exe) if exe else None
        for _ in range(16):
            if hop is None:
                break
            paths.add(str(hop.parent.parent))
            paths.add(str(hop.resolve().parent.parent))
            hop = (hop.parent / os.readlink(hop)) if hop.is_symlink() else None
    return sorted(p for p in paths if p and os.path.exists(p))


def _bwrap_prefix() -> list[str]:
    cmd = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    for p in ("/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc/ld.so.cache", "/etc/alternatives", "/opt"):
        cmd += ["--ro-bind-try", p, p]
    for p in _ro_paths():
        cmd += ["--ro-bind", p, p]
    return cmd + ["--chdir", "/tmp"]


@lru_cache(maxsize=1)
def bwrap_available() -> bool:
    if os.environ.get("CRUCIBLE_NO_BWRAP") or not shutil.which("bwrap"):
        return False
    try:
        r = subprocess.run(
            _bwrap_prefix() + [sys.executable, "-I", "-c", "print('ok')"], capture_output=True, text=True, timeout=20
        )
        return r.returncode == 0 and r.stdout.strip() == "ok"
    except Exception:
        return False


@lru_cache(maxsize=1)
def _prlimit() -> str | None:
    return shutil.which("prlimit")


def _limit_prefix(cpu_seconds: int, mem_bytes: int) -> list[str]:
    """Resource limits applied by the `prlimit` utility before the child starts. Deliberately
    not a `preexec_fn`: running Python between fork and exec can deadlock a threaded process,
    and the server is one (request handlers run in threads)."""
    exe = _prlimit()
    if not exe:
        return []
    cmd = [exe, f"--cpu={cpu_seconds}", f"--fsize={1 << 20}", "--core=0"]
    if mem_bytes:
        cmd.append(f"--as={mem_bytes}")
    return cmd + ["--"]


def _limit_after_spawn(pid: int, cpu_seconds: int, mem_bytes: int) -> None:
    """Fallback when `prlimit` is not installed: set the limits on the running child."""
    try:
        resource.prlimit(pid, resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds + 2))
        resource.prlimit(pid, resource.RLIMIT_FSIZE, (1 << 20, 1 << 20))
        if mem_bytes:
            resource.prlimit(pid, resource.RLIMIT_AS, (mem_bytes, mem_bytes))
    except (OSError, ValueError, AttributeError):
        pass


# Verification is CPU-bound (hundreds of thousands of simulated trials per item) while generation
# only waits on the network, so a big build can queue far more checks than there are cores.
_slots: dict[int, asyncio.Semaphore] = {}


def _slot() -> asyncio.Semaphore:
    """One semaphore per event loop, sized to the machine."""
    loop_id = id(asyncio.get_running_loop())
    if loop_id not in _slots:
        _slots[loop_id] = asyncio.Semaphore(max(2, min(8, os.cpu_count() or 2)))
    return _slots[loop_id]


async def run_child(cmd: list[str], payload: dict, *, timeout: float = 30.0, mem_bytes: int = 4 << 30) -> dict:
    """Run `cmd` with `payload` as JSON on stdin; parse JSON from stdout. The timeout covers
    the child's own run time, not time spent waiting for a free slot."""
    async with _slot():
        if os.environ.get("CRUCIBLE_SANDBOX_SOCKET"):
            from . import remote

            return await remote.run(cmd, payload, timeout=timeout, mem_bytes=mem_bytes)
        return await _run_local(cmd, payload, timeout=timeout, mem_bytes=mem_bytes)


async def _run_local(cmd: list[str], payload: dict, *, timeout: float, mem_bytes: int) -> dict:
    """Run the child here (in this process's machine or container), with every layer available."""
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
    }
    cpu = int(timeout) + 5
    limits = _limit_prefix(cpu, mem_bytes)
    full = limits + ((_bwrap_prefix() + cmd) if bwrap_available() else cmd)
    with tempfile.TemporaryDirectory(prefix="crucible-sbx-") as cwd:
        proc = await asyncio.create_subprocess_exec(
            *full,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            cwd=cwd,
            start_new_session=True,  # its own process group, so a timeout can kill the whole tree
        )
        if not limits:
            _limit_after_spawn(proc.pid, cpu, mem_bytes)
        try:
            out, err = await asyncio.wait_for(proc.communicate(json.dumps(payload).encode()), timeout=timeout)
        except asyncio.TimeoutError:
            try:
                os.killpg(proc.pid, 9)
            except (ProcessLookupError, PermissionError):
                proc.kill()
            await proc.wait()
            raise SandboxError(f"timed out after {timeout:.0f}s") from None
    if not out.strip():
        raise SandboxError(f"child produced no output (exit {proc.returncode}): {err.decode(errors='replace')[-400:]}")
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        raise SandboxError(f"child produced invalid output: {out[:200]!r}") from None


def service_ok() -> bool:
    """False only when a sandbox service is configured and cannot be reached."""
    if not os.environ.get("CRUCIBLE_SANDBOX_SOCKET"):
        return True
    from . import remote

    return remote.reachable()


def describe() -> str:
    if os.environ.get("CRUCIBLE_SANDBOX_SOCKET"):
        from . import remote

        where = "separate sandbox container (no network, no data) + rlimits"
        return where if remote.reachable() else where + ": NOT REACHABLE, so new material cannot be checked"
    return "bubblewrap + rlimits" if bwrap_available() else "rlimits + in-language restrictions (install bubblewrap for network/filesystem isolation)"
