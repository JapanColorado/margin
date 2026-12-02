"""The sandbox service (sandbox/remote.py): children handed to another container over a Unix socket."""

from __future__ import annotations

import asyncio
import sys

import pytest

from crucible.sandbox import launch, pyrunner, remote


@pytest.fixture
async def service(tmp_path, monkeypatch):
    path = str(tmp_path / "sandbox.sock")
    monkeypatch.delenv(remote.ENV, raising=False)  # the service runs its jobs itself
    task = asyncio.create_task(remote.serve(path))
    for _ in range(100):
        if remote.reachable(path):
            break
        await asyncio.sleep(0.02)
    monkeypatch.setenv(remote.ENV, path)  # and the server hands them over
    yield path
    task.cancel()


async def test_children_run_in_the_service(service):
    code = "from fractions import Fraction\ndef exact(p):\n    return Fraction(p['k'], 10)\n"
    res = await pyrunner.run_exact(code, [{"k": 3}, {"k": 5}])
    assert [(r.ok, r.value, r.text) for r in res] == [(True, 0.3, "3/10"), (True, 0.5, "1/2")]
    # The child's own failure comes back as a failed result, as it does locally.
    bad = await pyrunner.run_exact("import os\ndef exact(p):\n    return 1\n", [{}])
    assert not bad[0].ok and "not allowed" in bad[0].error
    assert launch.service_ok() and launch.describe().startswith("separate sandbox container")


async def test_the_service_runs_only_the_two_runners(service):
    with pytest.raises(launch.SandboxError, match="refused"):
        await launch.run_child(["/bin/sh", "-c", "echo '{}'"], {}, timeout=5)
    with pytest.raises(launch.SandboxError, match="refused"):
        await launch.run_child([sys.executable, "-c", "print('{}')", str(launch.HERE / "py_child.py")[:-3]], {}, timeout=5)
    assert remote.allowed([sys.executable, "-I", "-B", str(launch.HERE / "py_child.py")])
    assert not remote.allowed([sys.executable, str(launch.HERE / "py_child.py"), "extra"]), "the runner must come last"
    assert not remote.allowed(["python3", str(launch.HERE / "py_child.py")]), "only this image's interpreter, by full path"


async def test_a_child_that_overruns_is_killed_by_the_service(service):
    code = "def exact(p):\n    while True:\n        pass\n"
    res = await pyrunner.run_exact(code, [{}], timeout=2)
    assert not res[0].ok and "timed out" in res[0].error


async def test_an_unreachable_service_stops_the_job_instead_of_failing_items(tmp_path, monkeypatch):
    monkeypatch.setenv(remote.ENV, str(tmp_path / "nobody-listens.sock"))
    with pytest.raises(remote.SandboxUnavailable, match="cannot be reached"):
        await pyrunner.run_exact("def exact(p):\n    return 1\n", [{}])
    assert not launch.service_ok() and "NOT REACHABLE" in launch.describe()


def test_the_service_refuses_to_hand_jobs_on(monkeypatch):
    monkeypatch.setenv(remote.ENV, "/run/sandbox/sandbox.sock")
    with pytest.raises(SystemExit, match="must run its jobs itself"):
        remote.main(["/tmp/x.sock"])
