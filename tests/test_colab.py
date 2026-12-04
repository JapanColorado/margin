"""Render on Colab (audio/render.py, audio/colab.py) against a stand-in `colab` command
(tests/fake_colab.py): its pretend VMs run the real snippets, run.sh and kokoro_render.py, with
stand-ins for torch, Kokoro and soundfile. No network, no GPU."""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

import pytest

from margin.audio import colab, narrate, render
from margin.pipeline import reader
from margin.pipeline.build import Builder, JobCtx

HERE = Path(__file__).parent


@pytest.fixture
def fake(env, tmp_path, monkeypatch):
    """(settings, db, the stand-in's folder, the watcher starts asked for)."""
    s, db, _ = env
    root = tmp_path / "fake-colab"
    root.mkdir()
    exe = tmp_path / "colab"
    exe.write_text(f'#!/bin/bash\nexec {sys.executable} {HERE / "fake_colab.py"} "$@"\n')
    exe.chmod(0o755)
    monkeypatch.setenv("MARGIN_COLAB_CLI", str(exe))
    monkeypatch.setenv("FAKE_COLAB_ROOT", str(root))
    started: list[int] = []
    monkeypatch.setattr(colab, "start_watcher", lambda home=None: started.append(1) or True)
    yield s, db, root, started
    for name in json.loads((root / "sessions.json").read_text()) if (root / "sessions.json").exists() else []:
        try:  # never leave a stand-in render running
            import os

            os.killpg(int((root / "vm" / name / "content" / "margin" / "runner.pid").read_text()), 9)
        except (OSError, ValueError):
            pass


def sign_in(s) -> None:
    from keyrings.alt.file import PlaintextKeyring

    path = colab.keyring_file(colab.colab_dir(s.home))
    path.parent.mkdir(parents=True, exist_ok=True)
    kr = PlaintextKeyring()
    kr.file_path = str(path)
    kr.set_password("google-colab-cli", "oauth_token", '{"token": "t", "refresh_token": "r"}')


def book_with_units(db, epub_path) -> int:
    from margin.ingest.structure import add_book

    book_id, _ = add_book(epub_path)
    db.run("UPDATE books SET mode = 'read' WHERE id = ?", [book_id])
    chapters = [r["id"] for r in db.all("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])]
    asyncio.run(Builder(JobCtx(db, None)).prepare_text(chapters))
    for c in chapters:
        reader.ensure_units(db, c)
    return book_id


def queue_book(db, book_id: int) -> int:
    return asyncio.run(render.run_render_job(db, book_id, JobCtx(db, None)))


def watcher(s, db, log=None) -> colab.Watcher:
    base = colab.colab_dir(s.home)
    return colab.Watcher(base, colab.audio_dir(s.home), colab.Colab(base), db=db, log=(log.append if log is not None else lambda m: None))


def wait_for(cond, timeout: float = 30.0) -> None:
    end = time.time() + timeout
    while not cond():
        if time.time() > end:
            raise AssertionError("timed out")
        time.sleep(0.05)


def vm_status(root: Path) -> dict:
    for p in (root / "vm").glob("*/content/margin/books/*/status.json"):
        return json.loads(p.read_text())
    return {}


def sessions(root: Path) -> dict:
    return json.loads((root / "sessions.json").read_text()) if (root / "sessions.json").exists() else {}


def test_render_queue_progress_download_and_release(fake, epub_path):
    s, db, root, started = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    n_units = db.val("SELECT COUNT(*) FROM reader_units WHERE book_id = ?", [book_id])
    assert render.can_render() is None
    assert queue_book(db, book_id) == n_units and started == [1]
    st = render.status(db, book_id)
    assert (st["state"], st["total"], st["units_with_audio"]) == ("queued", n_units, 0)
    req = colab.request(colab.colab_dir(s.home), book_id)
    assert req["voice"] == "af_heart" and req["speed"] == 1.3 and req["stretch"] == pytest.approx(2.3 / 1.3, abs=0.001)

    (root / "hold").write_text("")  # Kokoro waits: the first look sees it set up and rendering
    w = watcher(s, db)
    assert w.step() is True
    assert list(sessions(root).values()) == [{"gpu": "T4"}] and w.state["session"].startswith(colab.SESSION_PREFIX)
    st = render.status(db, book_id)
    assert st["state"] in ("installing", "rendering") and st["rendered"] == 0 and st["gpu"] == "T4"

    (root / "hold").unlink()
    wait_for(lambda: vm_status(root).get("done"))
    assert w.step() is True  # downloads every unit, finishes the book
    folder = colab.audio_dir(s.home) / str(book_id)
    parts = db.all("SELECT * FROM audio_parts WHERE book_id = ?", [book_id])
    assert len(parts) == n_units
    for p in parts:
        assert (folder / f"{p['key']}.opus").read_bytes().startswith(b"OggS") and (folder / f"{p['key']}-s.opus").exists()
        assert p["voice"] == "af_heart" and p["speed"] == 1.3 and p["seconds_skip"] < p["seconds"]  # skip silence shortened it
    assert render.status(db, book_id)["state"] == "done"
    assert w.step() is False  # nothing left: the GPU is released
    assert sessions(root) == {} and w.state["phase"] == "done"

    # The Reader gets the audio, with when each sentence and word is said.
    unit = db.one("SELECT id FROM reader_units WHERE book_id = ? ORDER BY id LIMIT 1", [book_id])["id"]
    n = asyncio.run(narrate.narration(db, unit))
    a = render.unit_audio(db, unit, n["key"])
    assert a["src"].endswith(".opus") and a["src_skip"].endswith("-s.opus") and a["speed"] == 1.3
    assert len(a["plain"]["sentences"]) == len(n["sentences"])
    first, second = a["plain"]["sentences"][:2]
    assert first["start"] == 0 and first["end"] < second["start"]  # the pause after a sentence
    words = first["words"]
    assert words and [k for _, _, k in words] == list(range(len(words)))
    assert words[0][0] == pytest.approx(0.3, abs=0.01) and all(t0 < t1 for t0, t1, _ in words)
    skip = a["skip"]["sentences"][0]["words"]
    assert skip[0][0] < 0.05  # skip silence cut the quiet before the first word

    # Sent again with nothing new: no VM needed.
    calls = len(json.loads((root / "calls.json").read_text()))
    assert queue_book(db, book_id) == 0
    assert len(json.loads((root / "calls.json").read_text())) == calls


def test_stop_releases_the_gpu_and_drops_the_queue(fake, epub_path):
    s, db, root, _ = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    queue_book(db, book_id)
    (root / "hold").write_text("")
    w = watcher(s, db)
    w.step()
    assert len(sessions(root)) == 1
    colab.request_stop(colab.colab_dir(s.home))
    assert w.step() is False
    assert sessions(root) == {} and colab.pending(colab.colab_dir(s.home)) == []
    assert w.state["phase"] == "stopped" and "released" in w.state["message"]
    assert render.status(db, book_id)["state"] == "stopped"


def test_rendering_carries_on_after_a_restart(fake, epub_path):
    s, db, root, started = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    queue_book(db, book_id)
    (root / "hold").write_text("")
    watcher(s, db).step()
    name = next(iter(sessions(root)))
    # The server restarts: on start-up it starts the watcher again, which finds its VM and carries on.
    started.clear()
    assert colab.resume(s.home) is True and started == [1]
    (root / "hold").unlink()
    wait_for(lambda: vm_status(root).get("done"))
    w2 = watcher(s, db)
    assert w2.state["session"] == name
    w2.step()
    assert render.status(db, book_id)["state"] == "done"
    assert w2.step() is False and sessions(root) == {}


def test_a_failed_render_gives_up_and_releases_the_vm(fake, epub_path):
    s, db, root, _ = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    queue_book(db, book_id)
    (root / "fail").write_text("")
    w = watcher(s, db)
    w.run(sleep=lambda _: time.sleep(0.2), poll=0)
    st = render.status(db, book_id)
    assert st["state"] == "failed" and "CUDA out of memory" in st["message"]
    assert sessions(root) == {}  # released
    # Rendering again clears the failure.
    (root / "fail").unlink()
    queue_book(db, book_id)
    assert render.status(db, book_id)["state"] == "queued"


def test_colab_that_will_not_start_a_gpu(fake, epub_path):
    s, db, root, _ = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    queue_book(db, book_id)
    (root / "control.json").write_text(json.dumps({"refuse_new": True}))
    watcher(s, db).run(sleep=lambda _: None, poll=0)
    st = render.status(db, book_id)
    assert st["state"] == "failed" and "would not start a T4" in st["message"]


def test_needs_sign_in(fake, epub_path):
    s, db, root, _ = fake
    book_id = book_with_units(db, epub_path)
    assert render.can_render() == ("needs_sign_in", colab.SIGN_IN)
    assert render.colab_view()["signed_in"] is False and "docker exec -it margin-web margin colab sign-in" in " ".join(render.colab_view()["sign_in_steps"])
    queue_book(db, book_id)  # (queued before the sign-in was revoked, say)
    watcher(s, db).run(sleep=lambda _: None, poll=0)
    st = render.status(db, book_id)
    assert (st["state"], st["message"]) == ("needs_sign_in", colab.SIGN_IN)
    assert sessions(root) == {}


def test_low_disk_is_refused(fake, epub_path, monkeypatch):
    s, db, root, _ = fake
    sign_in(s)
    book_id = book_with_units(db, epub_path)
    queue_book(db, book_id)
    monkeypatch.setattr(colab, "free_gb", lambda path: 0.4)
    why = render.can_render()
    assert why[0] == "low_disk" and "Only 0.4 GB of disk is free" in why[1]
    watcher(s, db).run(sleep=lambda _: None, poll=0)
    st = render.status(db, book_id)
    assert st["state"] == "failed" and "0.4 GB" in st["message"] and sessions(root) == {}


def test_render_api(fake, epub_path):
    from fastapi.testclient import TestClient

    from margin.api.app import create_app

    s, db, root, started = fake
    book_id = book_with_units(db, epub_path)
    with TestClient(create_app()) as client:
        r = client.post(f"/api/books/{book_id}/render")
        assert r.status_code == 409 and r.json()["detail"] == colab.SIGN_IN
        sign_in(s)
        r = client.post(f"/api/books/{book_id}/render")
        assert r.status_code == 200 and r.json()["state"] in ("narrating", "queued")
        wait_for(lambda: client.get(f"/api/books/{book_id}/render").json()["state"] == "queued")
        assert started
        v = client.get("/api/audio/colab").json()
        assert v["cli"] and v["signed_in"] and v["min_free_gb"] == colab.MIN_FREE_GB
        unit = db.val("SELECT id FROM reader_units WHERE book_id = ? ORDER BY id LIMIT 1", [book_id])
        n = client.get(f"/api/reader/units/{unit}/narration").json()
        assert n["sentences"] and n["audio"] is None and all(not x["held"] for x in n["sentences"])
        r = client.post("/api/audio/render/stop")
        assert r.status_code == 200 and (colab.colab_dir(s.home) / "stop").exists()
        assert client.get("/api/audio/files/1/../../margin.db").status_code == 404


def test_deleting_a_book_drops_its_audio_and_its_place_in_the_queue(fake, epub_path):
    from fastapi.testclient import TestClient

    from margin.api.app import create_app

    s, db, root, started = fake
    book_id = book_with_units(db, epub_path)
    sign_in(s)
    queue_book(db, book_id)
    base, folder = colab.colab_dir(s.home), colab.audio_dir(s.home) / str(book_id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "0123456789abcdef0123.opus").write_bytes(b"ogg")
    (base / "requests" / f"{book_id}.done").write_text("old")
    assert colab.pending(base)
    with TestClient(create_app()) as client:
        assert client.delete(f"/api/books/{book_id}").json() == {"ok": True}
    assert not folder.exists()
    assert not (base / "requests" / f"{book_id}.json").exists() and not (base / "requests" / f"{book_id}.done").exists()
    assert colab.pending(base) == []

    # A watcher that had the book on its VM drops the run instead of fetching into a folder
    # nobody owns.
    w = watcher(s, db)
    key = str(book_id)
    w.state["runs"][key] = {"id": "x", "run": "r1", "total": 1}
    w.state["books"][key] = {"book_id": book_id, "title": "gone", "copied": 0, "id": "x"}
    w._collect("margin-tts-abc", key, {"units": ["0123456789abcdef0123"], "status": {"run": "r1", "done": True}})
    assert key not in w.state["runs"] and key not in w.state["books"] and not folder.exists()
