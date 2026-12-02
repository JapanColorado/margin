"""The sandbox service: sandboxed children run in another container, reached over a Unix socket.

Where bubblewrap cannot run (inside Docker on Ubuntu 24.04, which refuses user namespaces to containers),
model-written code is checked in a second container instead. That container has no network at all and none of
the server's data or secrets, and shares only a socket with the server (compose.yml, service `sandbox`). When
CRUCIBLE_SANDBOX_SOCKET is set, launch.run_child sends each job here; this side runs it with launch's own
local runner (rlimits, a wiped environment, an empty working directory, the timeout) and sends back what the
child printed. A job that cannot be handed over raises SandboxUnavailable, which is not a SandboxError: an
unreachable service must stop the job loudly, not quietly reject every item as if its code had failed.

Protocol: one connection per job. The client writes one JSON line
    {"cmd": [...], "payload": {...}, "timeout": seconds, "mem_bytes": n}
and reads one JSON line back: {"ok": true, "out": {...}} or {"ok": false, "error": "..."}.

    python -m crucible.sandbox.remote /run/sandbox/sandbox.sock     # the service (compose.yml)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import socket
import sys
from pathlib import Path

from .launch import HERE, SandboxError, _run_local

log = logging.getLogger("crucible.sandbox")

ENV = "CRUCIBLE_SANDBOX_SOCKET"
LIMIT = 64 << 20  # one job or one answer: code and parameters, or a simulation's samples
RUNNERS = ("py_child.py", "node_runner.js")


class SandboxUnavailable(RuntimeError):
    """The sandbox service could not be reached or answered nonsense."""


def socket_path() -> str | None:
    return os.environ.get(ENV) or None


def allowed(cmd: list) -> bool:
    """Only the two runners, under the interpreters this image has. The server is trusted; this keeps the
    service from being a general way to run programs should anything else ever reach the socket."""
    if not cmd or not all(isinstance(a, str) for a in cmd):
        return False
    interpreters = {sys.executable, shutil.which("node")} - {None}
    return cmd[0] in interpreters and cmd[-1] in {str(HERE / r) for r in RUNNERS}


# ------------------------------------------------------------------ client (the server's side)


async def run(cmd: list[str], payload: dict, *, timeout: float, mem_bytes: int, path: str | None = None) -> dict:
    path = path or socket_path()
    if not path:
        raise SandboxUnavailable(f"{ENV} is not set")
    try:
        reader, writer = await asyncio.open_unix_connection(path, limit=LIMIT)
    except OSError as e:
        raise SandboxUnavailable(f"the sandbox service at {path} cannot be reached ({e.strerror or e}); is its container running?") from None
    try:
        writer.write(json.dumps({"cmd": cmd, "payload": payload, "timeout": timeout, "mem_bytes": mem_bytes}).encode() + b"\n")
        await writer.drain()
        # The service enforces the child's timeout itself; the margin covers starting it and the answer.
        line = await asyncio.wait_for(reader.readline(), timeout=timeout + 30)
    except (OSError, asyncio.TimeoutError, asyncio.LimitOverrunError, ValueError) as e:
        raise SandboxUnavailable(f"the sandbox service did not answer ({type(e).__name__})") from None
    finally:
        writer.close()
    try:
        answer = json.loads(line)
    except json.JSONDecodeError:
        raise SandboxUnavailable("the sandbox service answered nonsense" if line else "the sandbox service closed the connection") from None
    if answer.get("ok"):
        return answer["out"]
    raise SandboxError(answer.get("error") or "the sandbox service refused the job")


def reachable(path: str | None = None) -> bool:
    path = path or socket_path()
    if not path:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(3)
            s.connect(path)
        return True
    except OSError:
        return False


# ------------------------------------------------------------------ service (the sandbox container)


async def _handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        try:
            job = json.loads(await reader.readline())
            cmd, payload = job["cmd"], job["payload"]
            timeout, mem_bytes = float(job["timeout"]), int(job["mem_bytes"])
        except (ValueError, KeyError, TypeError, asyncio.LimitOverrunError):
            answer = {"ok": False, "error": "malformed job"}
        else:
            if not allowed(cmd) or not isinstance(payload, dict) or not 0 < timeout <= 900:
                answer = {"ok": False, "error": "job refused by the sandbox service"}
            else:
                try:
                    answer = {"ok": True, "out": await _run_local(cmd, payload, timeout=timeout, mem_bytes=mem_bytes)}
                except SandboxError as e:
                    answer = {"ok": False, "error": str(e)}
        writer.write(json.dumps(answer).encode() + b"\n")
        await writer.drain()
    except (OSError, ConnectionError):
        pass  # the server went away mid-job
    finally:
        writer.close()


async def serve(path: str) -> None:
    sock = Path(path)
    sock.unlink(missing_ok=True)  # left over from the last run
    server = await asyncio.start_unix_server(_handle, path=str(sock), limit=LIMIT)
    sock.chmod(0o600)  # the server runs as the same user
    log.warning("sandbox service listening on %s", sock)
    async with server:
        await server.serve_forever()


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        raise SystemExit("usage: python -m crucible.sandbox.remote <socket path>")
    if socket_path():
        raise SystemExit(f"{ENV} is set here: the service must run its jobs itself, not hand them on")
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(name)s %(message)s")
    try:
        asyncio.run(serve(argv[0]))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
