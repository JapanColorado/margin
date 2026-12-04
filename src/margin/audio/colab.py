"""Rendering read-aloud audio on a Colab GPU through the `colab` CLI, from the server (ported from
Study Reader's colab_render.py; docs/margin-plan.md 5.6).

Render on Colab (a `render` job: audio/render.py) narrates a book's units and queues them by
writing `$MARGIN_HOME/colab/requests/<book_id>.json`, then starts the watcher. The watcher rents a
VM (`colab new`), uploads each queued book's units that have no audio here yet, and starts
assets/kokoro_render.py in the background there (run.sh installs Kokoro first: Kokoro and torch
run on Colab only, never here). Every POLL seconds it downloads finished units into
`$MARGIN_HOME/audio/<book_id>/` (`<key>.opus`, `<key>-s.opus` with its silences shortened, and
`<key>.json`, when each sentence and word is said), records them in `audio_parts`, and once every
book is done releases the VM (`colab stop`). `state.json` says how it is going; a `stop` file asks
it to release the VM and drop the queue; it leaves a `failed` file (the reason) when it gives up.

The watcher is a thread of the server process, not a job: it spends hours waiting on Colab, and a
job would hold the builds' one-at-a-time lane all that while; a thread costs no memory to speak of
(the container has 1 GB), where a second Python process would cost tens of MB. A lock file keeps it
to one across processes, and the server starts it again on start-up when requests are pending, so
rendering resumes after a restart.

Everything the CLI writes is under `$MARGIN_HOME/colab/` (the container's root is read only): its
HOME (settings, log, history), its sessions file (`--config sessions.json`, so the owner's other
Colab sessions are never touched) and its Google sign-in, kept by `keyring` in a plain file
(`keyring/python_keyring/keyring_pass.cfg`, there being no desktop keyring on a server). That
folder is not backed up (it holds the sign-in). Signing in is done once by the owner in a terminal
(`margin colab sign-in`, docs/design.md 3.10). `colab exec` exits 0 even when the code raises, so
every snippet prints its result after MARK.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import traceback
from pathlib import Path

log = logging.getLogger("margin.audio")

POLL = 60  # seconds between looks at the VM
MAX_FAILURES = 15  # Colab unreachable this many polls in a row: give up
DEFAULT_GPU = "T4"
REMOTE = "/content/margin"
SESSION_PREFIX = "margin-tts-"
OPUS_QUALITY = 0.9  # libsndfile's Opus compression level: about 30 kbit/s, clear for speech
MARK = "@@margin@@"
NATIVE_SPEED = 1.3  # Kokoro drops sounds above this; faster reading is played faster (playbackRate)
MIN_FREE_GB = 2.0  # below this much free disk, rendering is refused
RENDER_SCRIPT = Path(__file__).parent / "assets" / "kokoro_render.py"
SIGN_IN = "Colab is not signed in. Sign in once from a terminal on the server (Settings, Read aloud, says how), then render again."
NO_CLI = "The colab command is not installed on this server."
SIGN_IN_STEPS = [
    "On your computer, open a terminal and run: ssh rdwhite-vps",
    "Then run: docker exec -it margin-web margin colab sign-in",
    "Open the address it prints in a browser where you are signed in to Google, and allow Colab CLI.",
    "Google shows a code: paste it into the terminal and press Enter. It says when Margin is signed in.",
]

RUN_SH = f"""#!/bin/bash
cd "$(dirname "$0")"
(
  set -e
  echo installing > phase
  nvidia-smi --query-gpu=name,memory.total --format=csv,noheader || true
  command -v uv >/dev/null || pip -q install uv
  # Kokoro needs Python 3.12 or older, so it gets its own environment.
  [ -x kokoro-env/bin/python ] || uv venv -q --python 3.12 kokoro-env
  uv pip install -q -p kokoro-env/bin/python "kokoro>=0.9.4,<0.10" "misaki[en]" "soundfile>=0.13" \\
    "en_core_web_sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl"
  echo rendering > phase
  kokoro-env/bin/python -W ignore -u kokoro_render.py "$PWD" {OPUS_QUALITY}
)
echo $? > exit
"""

# Snippets run on the VM by `Colab.exec`: each defines _main(), whose result comes back.
_ALIVE = """
def _alive(R):
    try:
        pid = int(open(R + "/runner.pid").read())
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except (OSError, ValueError, IndexError):
        return False
"""

PREPARE = (
    _ALIVE
    + """
def _main():
    import os
    for key in KEYS:
        os.makedirs(f"{R}/books/{key}", exist_ok=True)
    return {"ok": True}
"""
)

LAUNCH = (
    _ALIVE
    + """
def _main():
    import os, subprocess
    if _alive(R):
        return {"started": False}
    with open(R + "/kokoro_render.py", "w") as f:
        f.write(SCRIPT)
    with open(R + "/run.sh", "w") as f:
        f.write(RUN_SH)
    try:
        os.remove(R + "/exit")
    except OSError:
        pass
    log = open(R + "/runner.log", "ab")
    p = subprocess.Popen(["bash", R + "/run.sh"], cwd=R, stdin=subprocess.DEVNULL, stdout=log,
                         stderr=subprocess.STDOUT, start_new_session=True)
    with open(R + "/runner.pid", "w") as f:
        f.write(str(p.pid))
    return {"started": True}
"""
)

STATUS = (
    _ALIVE
    + """
def _main():
    import glob, json, os
    def read(p):
        try:
            return open(p).read()
        except OSError:
            return None
    books = {}
    for d in glob.glob(R + "/books/*"):
        status = read(d + "/status.json")
        units = sorted(os.path.basename(p)[:-5] for p in glob.glob(d + "/audio/*.json"))
        books[os.path.basename(d)] = {"status": json.loads(status) if status else None, "units": units}
    code = (read(R + "/exit") or "").strip()
    return {"alive": _alive(R), "phase": (read(R + "/phase") or "").strip(),
            "exit": int(code) if code else None, "log": (read(R + "/runner.log") or "")[-3000:], "books": books}
"""
)

_WRAP = """
import json as _json, traceback as _tb
try:
    _result = _main()
except Exception:
    _result = {"error": _tb.format_exc()}
print(MARK + _json.dumps(_result), flush=True)
"""


class CliError(Exception):
    """A colab command failed (perhaps only for now: the network, Colab itself)."""


class AuthError(CliError):
    """The CLI is not signed in (and cannot ask, with no terminal)."""


class StartError(CliError):
    """Colab would not give us a VM."""


class RenderFailed(Exception):
    """The render on the VM stopped with an error, or there is no room for its audio here."""


# ---------------------------------------------------------------------- where things are


def colab_dir(home: Path | None = None) -> Path:
    from ..config import get_settings

    return Path(home or get_settings().home) / "colab"


def audio_dir(home: Path | None = None) -> Path:
    from ..config import get_settings

    return Path(home or get_settings().home) / "audio"


def colab_exe() -> str | None:
    return os.environ.get("MARGIN_COLAB_CLI") or shutil.which("colab")


def keyring_file(base: Path) -> Path:
    return base / "keyring" / "python_keyring" / "keyring_pass.cfg"


def cli_env(base: Path) -> dict:
    """The CLI's environment: everything it writes under `base` (module docstring)."""
    home = base / "home"
    (home / ".config" / "colab-cli").mkdir(parents=True, exist_ok=True)
    try:
        base.chmod(0o700)  # the Google sign-in is kept in here: its owner's alone
    except OSError:
        pass
    settings = home / ".config" / "colab-cli" / "settings.json"
    if not settings.exists():
        settings.write_text(json.dumps({"enable_update_check": False}))  # no daily look at PyPI
    return dict(
        os.environ,
        HOME=str(home),
        XDG_DATA_HOME=str(base / "keyring"),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_CACHE_HOME=str(base / "cache"),
        PYTHON_KEYRING_BACKEND="keyrings.alt.file.PlaintextKeyring",
        PYTHONDONTWRITEBYTECODE="1",
    )


def signed_in(base: Path) -> bool:
    """Whether the CLI has a Google sign-in stored (it may still have been revoked: the watcher
    then reports AuthError)."""
    path = keyring_file(base)
    if not path.exists():
        return False
    try:
        from keyrings.alt.file import PlaintextKeyring

        kr = PlaintextKeyring()
        kr.file_path = str(path)
        return bool(kr.get_password("google-colab-cli", "oauth_token"))
    except Exception:  # noqa: BLE001 - an unreadable file is no sign-in
        return False


def free_gb(path: Path) -> float:
    path.mkdir(parents=True, exist_ok=True)
    return shutil.disk_usage(path).free / 1e9


# ---------------------------------------------------------------------- the CLI


class Colab:
    """The `colab` CLI, with its sessions kept in `base/sessions.json`."""

    def __init__(self, base: Path, exe: str | None = None):
        self.base = Path(base)
        self.exe = exe or colab_exe()

    def _run(self, *args: str, input: str | None = None, timeout: float = 300) -> str:
        if not self.exe:
            raise StartError(NO_CLI)
        try:
            # In its own process group, so a hung call (the CLI sometimes waits forever on a
            # websocket) is killed whole, then tried again on the next look.
            p = subprocess.Popen(
                [self.exe, "--config", str(self.base / "sessions.json"), *args], text=True, env=cli_env(self.base), cwd=str(self.base),
                stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
            )  # fmt: skip
        except OSError as e:
            raise CliError(f"could not run colab: {e}") from e
        try:
            stdout, stderr = p.communicate(input, timeout=timeout)
        except subprocess.TimeoutExpired as e:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            p.communicate()
            raise CliError(f"colab {args[0]} took over {timeout:.0f} s") from e
        out = stdout + stderr
        # With no terminal, signing in (an address to visit, a code to paste back) cannot happen.
        if re.search(r"EOFError|invalid_grant|RefreshError|visit this URL|authorization code", out):
            raise AuthError(SIGN_IN)
        if p.returncode:
            raise CliError(_tail(out) or f"colab {args[0]} failed ({p.returncode})")
        return stdout

    def sessions(self) -> set[str]:
        """Our sessions Colab still has (others' show as [?]; the CLI's own lines start "[colab]")."""
        out = self._run("sessions", timeout=90)
        return {n for n in re.findall(r"^\[([^\]]*)\]", out, re.M) if n.startswith(SESSION_PREFIX)}

    def new(self, name: str, gpu: str) -> None:
        try:
            self._run("new", "-s", name, "--gpu", gpu, timeout=600)
        except AuthError:
            raise
        except CliError as e:
            raise StartError(f"Colab would not start a {gpu}: {e}") from e
        if name not in self.sessions():
            raise StartError(f"Colab would not start a {gpu}.")

    def stop(self, name: str) -> None:
        self._run("stop", "-s", name, timeout=120)

    def exec(self, name: str, snippet: str, **values) -> dict:
        """Run a snippet defining _main() with `values` as globals; what it returned."""
        head = "".join(f"{k} = {v!r}\n" for k, v in {"MARK": MARK, "R": REMOTE, **values}.items())
        out = self._run("exec", "-s", name, "--timeout", "60", input=head + snippet + _WRAP, timeout=150)
        for line in reversed(out.splitlines()):
            if line.startswith(MARK):
                result = json.loads(line[len(MARK) :])
                if "error" in result:
                    raise CliError(_tail(result["error"]))
                return result
        if re.search(r"appears to be lost|not found", out):
            raise CliError("the Colab VM is gone")
        raise CliError(_tail(out) or "no answer from the Colab VM")

    def upload(self, name: str, local: Path, remote: str) -> None:
        self._run("upload", "-s", name, str(local), remote, timeout=600)

    def download(self, name: str, remote: str, local: Path) -> None:
        self._run("download", "-s", name, remote, str(local), timeout=600)


def _tail(text: str, lines: int = 6) -> str:
    return "\n".join(line for line in text.strip().splitlines()[-lines:])


# ---------------------------------------------------------------------- the queue


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    os.replace(tmp, path)


def _read_json(path: Path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def render_speed(speed: float) -> float:
    """The speed audio is made at for reading at `speed` (faster is played faster)."""
    return round(min(speed, NATIVE_SPEED), 2)


def queue(base: Path, book_id: int, title: str, voice: str, speed: float, gpu: str, units: list[dict]) -> int:
    """Ask for a book's units to be rendered: units [{key, unit_id, narration_key, sentences:
    [[text, pause]]}] in reading order. Returns how many."""
    _write_json(
        base / "requests" / f"{book_id}.json",
        {
            "version": 1, "id": secrets.token_hex(4), "key": str(book_id), "book_id": book_id, "title": title, "voice": voice,
            "speed": render_speed(speed), "stretch": round(max(speed / render_speed(speed), 1.0), 3), "gpu": gpu, "units": units, "queued": time.time(),
        },
    )  # fmt: skip
    (base / "failed").unlink(missing_ok=True)
    (base / "stop").unlink(missing_ok=True)
    return len(units)


def request(base: Path, book_id: int) -> dict | None:
    """The book's latest request, with "done" saying whether it has all been rendered."""
    req = _read_json(base / "requests" / f"{book_id}.json")
    if req:
        req["done"] = _done_id(base, req["key"]) == req["id"]
    return req


def _done_id(base: Path, key: str) -> str | None:
    try:
        return (base / "requests" / f"{key}.done").read_text().strip()
    except OSError:
        return None


def pending(base: Path) -> list[dict]:
    """Requests not finished yet, in the order they were made."""
    reqs = []
    for path in (base / "requests").glob("*.json"):
        req = _read_json(path)
        if req and _done_id(base, req["key"]) != req["id"]:
            reqs.append(req)
    return sorted(reqs, key=lambda r: r["queued"])


def request_stop(base: Path) -> None:
    base.mkdir(parents=True, exist_ok=True)
    (base / "stop").write_text(str(time.time()))


def read_state(base: Path) -> dict:
    return _read_json(base / "state.json") or {}


def failure(base: Path) -> str | None:
    try:
        return (base / "failed").read_text()
    except OSError:
        return None


def has_audio(folder: Path, key: str) -> bool:
    return (folder / f"{key}.json").exists() and (folder / f"{key}.opus").exists()


# ---------------------------------------------------------------------- downloaded units


def word_timings(sentences: list[dict], rendered: list) -> list[dict]:
    """The VM's timings for a unit ([[start, end, tokens]] a sentence, in one of its two tracks),
    with each timed token mapped to the narration's word it says: [{start, end, words: [[t0, t1,
    k]]}], k indexing the sentence's `words`."""
    from .speech import align_tokens

    out = []
    for sen, (start, end, toks) in zip(sentences, rendered):
        words = sen.get("words") or []
        marks = []
        for t0, t1, a, _b in align_tokens(sen["text"], [(t, x, y) for t, x, y in toks]):
            k = next((k for k, w in enumerate(words) if w[0] <= a < w[1]), None)
            if k is not None and (not marks or marks[-1][2] != k):
                marks.append([round(start + t0, 3), round(start + t1, 3), k])
            elif k is not None:
                marks[-1][1] = round(start + t1, 3)
        out.append({"start": round(start, 3), "end": round(end, 3), "words": marks})
    return out


# ---------------------------------------------------------------------- the watcher


class Watcher:
    """Drives one Colab VM through the queue; `step` is one look at it."""

    def __init__(self, base: Path, audio: Path, cli: Colab, db=None, log=log.info):
        from ..db import get_db

        self.base, self.audio, self.cli, self.log = Path(base), Path(audio), cli, log
        self.db = db or get_db()
        self.state = read_state(self.base)
        self.state.setdefault("runs", {})  # book key -> {"id", "run", "total"}, uploaded to this VM
        self.state.setdefault("books", {})  # book key -> progress, for the book's page
        self.failures = 0

    def save(self, phase: str | None = None, message: str | None = None) -> None:
        if phase is not None:
            self.state["phase"] = phase
        if message is not None:
            self.state["message"] = message
            self.log(message)
        self.state["updated"] = time.time()
        _write_json(self.base / "state.json", self.state)

    def run(self, sleep=time.sleep, poll: float = POLL) -> None:
        while True:
            try:
                more = self.step()
                self.failures = 0
            except AuthError as e:
                return self._give_up(str(e), release=False, phase="needs_sign_in")
            except (StartError, RenderFailed) as e:
                return self._give_up(str(e))
            except CliError as e:
                self.failures += 1
                if self.failures >= MAX_FAILURES:
                    return self._give_up(f"Colab did not answer for {self.failures} tries: {e}")
                self.save(message=f"Cannot reach Colab ({e}); trying again.")
                more = True
            if not more and not pending(self.base) and not (self.base / "stop").exists():
                return  # (a book queued while the VM was being released is picked up instead)
            sleep(poll)

    def _give_up(self, reason: str, release: bool = True, phase: str = "failed") -> None:
        if release:
            try:
                self._release(everything=True)
            except CliError as e:
                self.log(f"could not release the VM: {e}")
        (self.base / "failed").write_text(reason)
        self.save(phase, reason)

    def _release(self, everything: bool = False) -> bool:
        """Stop our VM (`everything`: and any other in our sessions, say one whose start was cut
        short before it was written down). Whether they all stopped: one that did not stays written
        down, so it is tried again rather than left running."""
        ours = self.state.get("session")
        names = {ours} - {None}
        if everything:
            names |= self.cli.sessions()
        left = set()
        for name in sorted(names):
            try:
                self.cli.stop(name)
            except CliError as e:
                self.log(f"could not stop {name}: {e}")
                try:
                    gone = name not in self.cli.sessions()
                except CliError:
                    gone = False
                if not gone:
                    left.add(name)
        self.state["runs"] = {}
        if ours not in left:
            self.state["session"] = min(left) if left else None
        return not left

    def step(self) -> bool:
        """One look: start, upload, download, finish; whether there is more to do."""
        if (self.base / "stop").exists():
            if not self._release(everything=True):
                raise CliError("the Colab VM did not stop")
            for req in pending(self.base):
                (self.base / "requests" / f"{req['key']}.json").unlink(missing_ok=True)
                self.state["books"].pop(req["key"], None)
            (self.base / "stop").unlink(missing_ok=True)
            (self.base / "failed").unlink(missing_ok=True)  # what went wrong before is over with
            self.save("stopped", "Stopped, and the Colab GPU was released.")
            return False
        reqs = pending(self.base)
        if not reqs:
            had = self.state.get("session")
            if not self._release(everything=True):
                raise CliError("the Colab VM did not stop")
            if had:
                self.save("done", "All rendered, and the Colab GPU was released.")
            return False
        if free_gb(self.audio) < MIN_FREE_GB:
            raise RenderFailed(low_disk_message(self.audio))
        todos = {}  # book key -> (request, units to send), for the ones not on the VM yet
        for req in reqs:
            if self.state["runs"].get(req["key"], {}).get("id") != req["id"]:
                if todo := self._todo(req):
                    todos[req["key"]] = (req, todo)
                else:  # sent again with nothing new to render: no VM needed
                    self._finish(req)
        reqs = pending(self.base)
        if not reqs:
            return self.step()
        live = self.cli.sessions()
        name = self.state.get("session")
        if name and name not in live:
            self.state.update(session=None, runs={})
            self.save(message="Colab ended the VM; starting another to carry on.")
            name = None
        if not name:
            ours = sorted(live)
            if ours:  # one whose start was cut short: use it
                name = ours[0]
                self.state.update(session=name, runs={})
                self.save(message="Carrying on with the Colab VM already running.")
            else:
                gpu = reqs[0].get("gpu") or DEFAULT_GPU
                name = SESSION_PREFIX + secrets.token_hex(3)
                self.state.update(session=name, gpu=gpu, runs={})  # written down first, so it is stopped even if cut short
                self.save("starting", f"Starting a {gpu} on Colab…")
                self.cli.new(name, gpu)
                self.save()
                todos = None  # that took minutes: audio may have come in meanwhile
        self._upload([r for r in reqs if self.state["runs"].get(r["key"], {}).get("id") != r["id"]], todos)
        if not self.state["runs"]:
            return True  # all here already: the next look releases the VM
        status = self.cli.exec(name, STATUS)
        for key in list(self.state["runs"]):
            if key in status["books"]:
                self._collect(name, key, status["books"][key])
            else:  # the VM lost it (restarted?): send it again
                del self.state["runs"][key]
        if self.state["runs"] and not status["alive"]:
            if status["exit"]:
                raise RenderFailed("Rendering on Colab stopped with an error:\n" + _tail(status["log"], 12))
            self.cli.exec(name, LAUNCH, SCRIPT=RENDER_SCRIPT.read_text(), RUN_SH=RUN_SH)  # queued after it finished
        self.save(*self._describe(status))
        return True

    def _upload(self, reqs: list[dict], todos: dict | None = None) -> None:
        name, sends = self.state["session"], []
        for req in reqs:
            known = (todos or {}).get(req["key"])
            todo = known[1] if known and known[0]["id"] == req["id"] else self._todo(req)
            if not todo:
                self._finish(req)
                continue
            sends.append((req, todo))
        if not sends:
            return
        self.cli.exec(name, PREPARE, KEYS=[req["key"] for req, _ in sends])
        with tempfile.TemporaryDirectory(dir=str(self.base)) as tmp:
            for req, todo in sends:
                run = secrets.token_hex(3)
                path = Path(tmp) / f"{req['key']}.json"
                path.write_text(
                    json.dumps(
                        {"run": run, "title": req["title"], "voice": req["voice"], "speed": req["speed"], "stretch": req.get("stretch", 1.0),
                         "units": [{"key": u["key"], "sentences": u["sentences"]} for u in todo]},
                        ensure_ascii=False,
                    )
                )  # fmt: skip
                self.save(message=f"Sending {req['title']} to Colab…")
                self.cli.upload(name, path, f"{REMOTE}/books/{req['key']}/request.json")
                self.state["runs"][req["key"]] = {"id": req["id"], "run": run, "total": len(todo)}
                book = self.state["books"].get(req["key"], {})
                self.state["books"][req["key"]] = {
                    "title": req["title"], "book_id": req["book_id"], "rendered": 0, "total": len(todo), "copied": book.get("copied", 0) if book.get("id") == req["id"] else 0, "id": req["id"],
                }  # fmt: skip
                self.save()
        self.cli.exec(name, LAUNCH, SCRIPT=RENDER_SCRIPT.read_text(), RUN_SH=RUN_SH)

    def _todo(self, req: dict) -> list:
        """The request's units with no audio here yet."""
        folder = self.audio / str(req["book_id"])
        return [u for u in req["units"] if not has_audio(folder, u["key"])]

    def _collect(self, name: str, key: str, remote: dict) -> None:
        """Download the book's finished units (also those of a run its newer request stopped short,
        which are still good audio); finish it when its run's are all here."""
        run = self.state["runs"][key]["run"]
        book = self.state["books"][key]
        req = _read_json(self.base / "requests" / f"{key}.json") or {}
        if not req:  # the book was deleted meanwhile: nothing of it to fetch
            del self.state["runs"][key]
            self.state["books"].pop(key, None)
            return
        units = {u["key"]: u for u in req.get("units", [])}
        folder = self.audio / str(book["book_id"])
        folder.mkdir(parents=True, exist_ok=True)
        status = remote.get("status") or {}
        mine = status.get("run") == run
        for ukey in remote.get("units", []):
            if has_audio(folder, ukey) or ukey not in units:
                continue
            for ext in (".opus", "-s.opus", ".json"):  # the audio first: an index is only there with its audio
                tmp = folder / f"{ukey}{ext}.tmp"
                self.cli.download(name, f"{REMOTE}/books/{key}/audio/{ukey}{ext}", tmp)
                if ext == ".json":
                    self._index(units[ukey], book["book_id"], folder, ukey, tmp)
                else:
                    os.replace(tmp, folder / f"{ukey}{ext}")
            book["copied"] = book.get("copied", 0) + 1
            self.save()
        if mine:
            book.update(rendered=status.get("rendered", 0), total=status.get("total", book["total"]), speech=status.get("speech", 0), took=status.get("took", 0))
        if mine and status.get("done") and all(has_audio(folder, u) for u in remote.get("units", []) if u in units):
            if req and req["id"] == self.state["runs"][key]["id"]:
                self._finish(req)
            del self.state["runs"][key]

    def _index(self, unit: dict, book_id: int, folder: Path, ukey: str, tmp: Path) -> None:
        """A unit's timings as the Reader plays them, and its row in audio_parts."""
        from ..util import now_iso

        got = json.loads(tmp.read_text())
        row = self.db.one("SELECT sentences FROM narrations WHERE unit_id = ? AND key = ?", [unit["unit_id"], unit["narration_key"]])
        sentences = json.loads(row["sentences"]) if row else [{"text": t, "words": []} for t, _ in unit["sentences"]]
        out = {
            "version": 1, "voice": got.get("voice"), "speed": got.get("speed"),
            "plain": {"seconds": got["plain"]["seconds"], "sentences": word_timings(sentences, got["plain"]["sentences"])},
            "skip": {"seconds": got["skip"]["seconds"], "sentences": word_timings(sentences, got["skip"]["sentences"])},
        }  # fmt: skip
        (folder / f"{ukey}.json.part").write_text(json.dumps(out))
        os.replace(folder / f"{ukey}.json.part", folder / f"{ukey}.json")
        tmp.unlink(missing_ok=True)
        size = sum((folder / f"{ukey}{x}").stat().st_size for x in (".opus", "-s.opus", ".json"))
        self.db.run(
            """INSERT INTO audio_parts (unit_id, book_id, key, narration_key, voice, speed, seconds, seconds_skip, bytes, created_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM reader_units WHERE id = ?)
               ON CONFLICT (key) DO UPDATE SET seconds = excluded.seconds, seconds_skip = excluded.seconds_skip, bytes = excluded.bytes""",
            [unit["unit_id"], book_id, ukey, unit["narration_key"], got.get("voice") or "", float(got.get("speed") or 1.0), out["plain"]["seconds"], out["skip"]["seconds"], size, now_iso(), unit["unit_id"]],
        )  # fmt: skip

    def _finish(self, req: dict) -> None:
        (self.base / "requests" / f"{req['key']}.done").write_text(req["id"])
        self.state["books"].setdefault(req["key"], {"title": req["title"], "book_id": req["book_id"], "copied": 0, "id": req["id"]})
        self.state["books"][req["key"]].update(done=True)
        prune(self.db, self.audio / str(req["book_id"]), int(req["book_id"]))
        self.log(f"{req['title']}: done")

    def _describe(self, status: dict) -> tuple[str, str]:
        gpu = self.state.get("gpu", DEFAULT_GPU)
        if status.get("phase") != "rendering":
            return "installing", f"Setting up Kokoro on a Colab {gpu}…"
        for key in self.state["runs"]:
            book = self.state["books"][key]
            if book.get("rendered", 0) < book.get("total", 0):
                rate = book.get("speech", 0) / book["took"] if book.get("took") else 0
                speed = f" · {rate:.0f}× real time" if rate >= 1 else ""
                return "rendering", f"Rendering {book['title']} on a Colab {gpu}: {book['rendered']:,} of {book['total']:,} sections{speed}."
        return "rendering", "Copying the last audio from Colab…"


def prune(db, folder: Path, book_id: int) -> int:
    """Remove a book's audio files no unit uses any more (a unit fetched again, a voice changed)."""
    if not folder.is_dir():
        return 0
    keep = {r["key"] for r in db.all("SELECT a.key FROM audio_parts a JOIN reader_units u ON u.id = a.unit_id WHERE a.book_id = ?", [book_id])}
    db.run("DELETE FROM audio_parts WHERE book_id = ? AND unit_id NOT IN (SELECT id FROM reader_units WHERE book_id = ?)", [book_id, book_id])
    removed = 0
    for f in folder.iterdir():
        stem = f.name.split(".")[0].removesuffix("-s")
        if f.is_file() and not f.name.endswith(".tmp") and stem not in keep:
            f.unlink(missing_ok=True)
            removed += 1
    return removed


def low_disk_message(path: Path) -> str:
    return f"Only {free_gb(path):.1f} GB of disk is free on the server; rendering needs at least {MIN_FREE_GB:g} GB. Free some space, then render again."


# ---------------------------------------------------------------------- running it


_thread: threading.Thread | None = None
_thread_lock = threading.Lock()


def watcher_running(base: Path) -> bool:
    import fcntl

    if _thread is not None and _thread.is_alive():
        return True
    base.mkdir(parents=True, exist_ok=True)
    with open(base / "watch.lock", "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True
        fcntl.flock(f, fcntl.LOCK_UN)
        return False


def run_watcher(base: Path, audio: Path, db=None, cli: Colab | None = None, sleep=time.sleep, poll: float = POLL) -> None:
    """Run the watcher until the queue is done, unless another holds the lock."""
    import fcntl

    base.mkdir(parents=True, exist_ok=True)
    with open(base / "watch.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return  # another watcher has it
        w = Watcher(base, audio, cli or Colab(base), db=db)
        try:
            w.run(sleep=sleep, poll=poll)
        except Exception:  # noqa: BLE001 - written down for the book's page
            w._give_up("The Colab watcher stopped:\n" + _tail(traceback.format_exc(), 8))


def start_watcher(home: Path | None = None) -> bool:
    """Start the watcher thread if it is not running; whether one was started."""
    global _thread
    base, audio = colab_dir(home), audio_dir(home)
    with _thread_lock:
        if watcher_running(base):
            return False
        _thread = threading.Thread(target=run_watcher, args=(base, audio), name="colab-watcher", daemon=True)
        _thread.start()
        return True


def resume(home: Path | None = None) -> bool:
    """On start-up: carry on with what was queued (or asked to stop) before a restart."""
    base = colab_dir(home)
    if not base.is_dir() or failure(base) is not None:
        return False
    if pending(base) or (base / "stop").exists() or read_state(base).get("session"):
        return start_watcher(home)
    return False
