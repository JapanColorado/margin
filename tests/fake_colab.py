"""A stand-in for the `colab` command (google-colab-cli), for tests/test_colab.py: no network.

Each session is a pretend VM, a folder under $FAKE_COLAB_ROOT/vm/<name>, where `exec` runs the code
it is given for real (with /content/margin moved into that folder), so audio/colab.py's snippets,
run.sh and assets/kokoro_render.py run as they would on Colab, with stand-ins for torch, Kokoro and
soundfile (tests/fake_vm). Signing in is looked up where the real command keeps it (keyring, in
the file audio/colab.py points it at); with none, it asks for a code as the real one does, and fails
with no terminal. $FAKE_COLAB_ROOT/control.json can make `new` fail (`refuse_new`) or a session
vanish (`lost`)."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(os.environ["FAKE_COLAB_ROOT"])
HERE = Path(__file__).resolve().parent
REMOTE = "/content/margin"


def load(name, default):
    try:
        return json.loads((ROOT / name).read_text())
    except (OSError, ValueError):
        return default


def save(name, data):
    ROOT.mkdir(parents=True, exist_ok=True)
    (ROOT / name).write_text(json.dumps(data))


def signed_in():
    import keyring

    return bool(keyring.get_password("google-colab-cli", "oauth_token"))


def vm(name):
    return ROOT / "vm" / name


def local(name, remote):
    return Path(remote.replace(REMOTE, str(vm(name) / "content" / "margin")))


def main(argv):
    args = list(argv)
    if args[:1] == ["--config"]:
        args = args[2:]
    cmd, rest = args[0], args[1:]
    calls = load("calls.json", [])
    calls.append([cmd, *rest[:2]])
    save("calls.json", calls)
    if not signed_in():
        print("\nTo authorize colab-cli, visit this URL in any browser:\n", file=sys.stderr)
        print("  https://accounts.google.com/o/oauth2/auth?client_id=x\n", file=sys.stderr)
        print("Enter the authorization code: ", end="", flush=True)
        try:
            input()
        except EOFError:
            print("Traceback (most recent call last):\nEOFError: EOF when reading a line", file=sys.stderr)
            return 1
    control = load("control.json", {})
    sessions = load("sessions.json", {})
    for gone in control.get("lost", []):
        sessions.pop(gone, None)
    opt = dict(zip(rest[::2], rest[1::2]))
    if cmd == "sessions":
        if not sessions:
            print("[colab] No active sessions found on server.")
        for name, s in sessions.items():
            print(f"[{name}] {s['gpu']} running")
        print("[?] someone-else  T4")
        return 0
    if cmd == "new":
        if control.get("refuse_new"):
            print("Error: no GPU available right now", file=sys.stderr)
            return 1
        name = opt["-s"]
        sessions[name] = {"gpu": opt["--gpu"]}
        save("sessions.json", sessions)
        bin_ = vm(name) / "content" / "margin" / "kokoro-env" / "bin"
        bin_.mkdir(parents=True, exist_ok=True)
        (bin_ / "python").write_text(f'#!/bin/bash\nexec {sys.executable} "$@"\n')
        (bin_ / "python").chmod(0o755)
        stubs = vm(name) / "stubs"
        stubs.mkdir(exist_ok=True)
        for tool in ("uv", "pip", "nvidia-smi"):
            (stubs / tool).write_text("#!/bin/bash\nexit 0\n")
            (stubs / tool).chmod(0o755)
        return 0
    name = opt.get("-s")
    if name not in sessions:
        print(f"Session {name} not found.")
        return 1
    if cmd == "stop":
        root = vm(name) / "content" / "margin"
        try:
            pid = int((root / "runner.pid").read_text())
            os.killpg(pid, 9)
        except (OSError, ValueError):
            pass
        sessions.pop(name)
        save("sessions.json", sessions)
        shutil.rmtree(vm(name), ignore_errors=True)
        return 0
    if cmd == "exec":
        code = sys.stdin.read().replace(REMOTE, str(vm(name) / "content" / "margin"))
        (vm(name) / "content" / "margin").mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, PATH=f"{vm(name) / 'stubs'}:{os.environ['PATH']}", PYTHONPATH=str(HERE / "fake_vm"), FAKE_VM=str(vm(name)))
        p = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True)
        print(p.stdout, end="")
        print(p.stderr, end="", file=sys.stderr)
        return 0  # as the real one: 0 even when the code raised
    if cmd == "upload":
        dest = local(name, rest[3])
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(rest[2], dest)
        return 0
    if cmd == "download":
        shutil.copyfile(local(name, rest[2]), rest[3])
        return 0
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
