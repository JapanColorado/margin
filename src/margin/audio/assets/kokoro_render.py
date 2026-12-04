"""Renders the units Margin queued on this Colab VM with Kokoro (run on the VM by audio/colab.py, in
a Python 3.12 environment, since Kokoro needs one; ported from Study Reader's kokoro_render.py).

Usage: python kokoro_render.py ROOT OPUS_QUALITY

Each ``ROOT/books/<book>/request.json`` ({"run", "title", "voice", "speed", "stretch", "units":
[{"key", "sentences": [[text, pause], …]}]}) is rendered, oldest first: each unit into
``audio/<key>.opus`` (Ogg Opus), ``audio/<key>-s.opus`` (the same with the silences inside its
sentences shortened: Skip silence) and then ``audio/<key>.json`` ({"voice", "speed", "plain":
{"seconds", "sentences": [[start, end, tokens]]}, "skip": {…}}, tokens [text, start, end] in
seconds from the sentence's start). After each sentence comes its pause, made `stretch` times as
long, since the Reader plays the audio that much faster. ``status.json`` beside the request says how
far it has got. Books queued while it runs are picked up; it exits when none are left. A book sent
again while it renders (a new run in its request.json) stops its old run at the next unit."""

import glob
import json
import os
import sys
import tempfile
import time

import numpy as np
import soundfile as sf
import torch
from kokoro import KPipeline

ROOT, OPUS_QUALITY = sys.argv[1], float(sys.argv[2])
RATE = 24000
TMP = tempfile.mkdtemp(dir=ROOT)  # on the same disk, so finished files are renamed into place
assert torch.cuda.is_available(), "this Colab VM has no GPU"
pipelines = {}
# Skip silence (as Study Reader's audio_cache.skip_silence): a sentence keeps this much of the quiet
# before its first sound and after its last, and a pause inside it is cut down to GAP_KEEP.
SILENCE_FRAME = 0.01
SILENCE_DB = -50.0
HEAD_KEEP, TAIL_KEEP, GAP_KEEP = 0.02, 0.05, 0.15


def pipeline(lang):
    if lang not in pipelines:
        pipelines[lang] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M", device="cuda")
    return pipelines[lang]


def speak(text, voice, speed):
    """Samples and Kokoro's timed tokens [text, start s, end s] for one sentence."""
    parts, tokens, t0 = [], [], 0.0
    for r in pipeline(voice[0])(text, voice=voice, speed=speed, split_pattern=None):
        if r.audio is None:
            continue
        audio = r.audio.detach().cpu().numpy().astype(np.float32)
        for t in r.tokens or []:
            timed = t.start_ts is not None and t.end_ts is not None
            tokens.append([t.text, t0 + t.start_ts if timed else None, t0 + t.end_ts if timed else None])
        parts.append(audio)
        t0 += len(audio) / RATE
    return (np.concatenate(parts) if parts else np.zeros(0, np.float32)), tokens


def skip_silence(x, tokens, rate=RATE):
    """Speech with its silences shortened and its tokens moved to match. Cuts fall on quiet frames."""
    x = np.asarray(x, dtype=np.float32)
    frame = int(rate * SILENCE_FRAME)
    m = -(-len(x) // frame)
    if m < 2:
        return x, tokens
    padded = np.concatenate([x, np.zeros(m * frame - len(x), np.float32)])
    rms = np.sqrt(np.mean(padded.reshape(m, frame) ** 2, axis=1))
    floor = min(10 ** (SILENCE_DB / 20), rms.max() * 0.01)
    loud = np.flatnonzero(rms >= floor)
    if not len(loud):
        return x, tokens
    keep = []
    first, last = loud[0] * frame, min((loud[-1] + 1) * frame, len(x))
    pos = max(first - int(HEAD_KEEP * rate), 0)
    gap = int(GAP_KEEP * rate)
    for i in np.flatnonzero(np.diff(loud) * frame > gap + frame):
        a, b = (loud[i] + 1) * frame, loud[i + 1] * frame
        keep.append((pos, a + gap // 2))
        pos = b - (gap - gap // 2)
    keep.append((pos, min(last + int(TAIL_KEEP * rate), len(x))))
    if keep == [(0, len(x))]:
        return x, tokens
    out = np.concatenate([x[a:b] for a, b in keep])
    src, dst, at = [], [], 0
    for a, b in keep:
        src += [a / rate, b / rate]
        dst += [at / rate, (at + b - a) / rate]
        at += b - a

    def move(t):
        return None if t is None else float(np.interp(t, src, dst))

    return out, [[text, move(t0), move(t1)] for text, t0, t1 in tokens]


def write_json(path, data):
    tmp = os.path.join(TMP, os.path.basename(path))
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def pending():
    """Queued books not finished yet, oldest request first."""
    books = []
    for path in glob.glob(f"{ROOT}/books/*/request.json"):
        book_dir = os.path.dirname(path)
        request = read_json(path)
        status = read_json(f"{book_dir}/status.json") or {}
        if request and not (status.get("done") and status.get("run") == request["run"]):
            books.append((os.path.getmtime(path), book_dir, request))
    return [(d, r) for _, d, r in sorted(books, key=lambda b: b[0])]


def superseded(path, run):
    request = read_json(path)
    return request is not None and request.get("run") != run


def track(clips, pauses, stretch):
    """Sentences joined with their pauses: (samples, [[start, end, tokens]], seconds)."""
    out, timings, pos = [], [], 0
    for (audio, tokens), pause in zip(clips, pauses):
        out.append(audio)
        timings.append([pos / RATE, (pos + len(audio)) / RATE, tokens])
        pos += len(audio)
        gap = np.zeros(int(RATE * max(pause, 0) * stretch), np.float32)
        out.append(gap)
        pos += len(gap)
    samples = np.concatenate(out) if out else np.zeros(0, np.float32)
    return samples, timings, len(samples) / RATE


def render_book(book_dir, request):
    run, voice, speed, stretch = request["run"], request["voice"], request["speed"], request.get("stretch", 1.0)
    audio_dir = f"{book_dir}/audio"
    os.makedirs(audio_dir, exist_ok=True)
    units = request["units"]
    done = {u["key"] for u in units if os.path.exists(f"{audio_dir}/{u['key']}.json")}
    print(f"{request['title']}: {len(done)} of {len(units)} sections already rendered", flush=True)
    start, seconds = time.time(), 0.0

    def status(finished):
        write_json(
            f"{book_dir}/status.json",
            {"run": run, "rendered": len(done), "total": len(units), "done": finished, "speech": seconds, "took": time.time() - start, "updated": time.time()},
        )

    status(False)
    for unit in units:
        if unit["key"] in done:
            continue
        if superseded(f"{book_dir}/request.json", run):
            print(f"{request['title']}: sent again, so this run stops here", flush=True)
            return
        clips = [speak(text, voice, speed) for text, _ in unit["sentences"]]
        pauses = [p for _, p in unit["sentences"]]
        plain, plain_t, plain_s = track(clips, pauses, stretch)
        skip, skip_t, skip_s = track([skip_silence(a, t) for a, t in clips], pauses, stretch)
        key = unit["key"]
        for name, samples in ((f"{key}.opus", plain), (f"{key}-s.opus", skip)):
            sf.write(f"{TMP}/{name}", samples, RATE, format="OGG", subtype="OPUS", compression_level=OPUS_QUALITY)
            os.replace(f"{TMP}/{name}", f"{audio_dir}/{name}")
        write_json(
            f"{audio_dir}/{key}.json", {"voice": voice, "speed": speed, "plain": {"seconds": plain_s, "sentences": plain_t}, "skip": {"seconds": skip_s, "sentences": skip_t}}
        )
        done.add(key)
        seconds += plain_s
        status(False)
        took = time.time() - start
        print(f"  {len(done)} of {len(units)} · {seconds / 60:.1f} min of speech in {took / 60:.1f} min ({seconds / max(took, 1e-9):.0f}× real time)", flush=True)
    status(True)


while True:
    books = pending()
    if not books:
        break
    render_book(*books[0])
print("Done.", flush=True)
