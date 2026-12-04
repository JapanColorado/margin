"""Render on Colab, per book, and the audio the Reader plays (docs/margin-plan.md 5.6).

`can_render` says why a book cannot be sent now (the colab command missing, Colab not signed in,
too little free disk), in words for the book's page. Sending one starts a `render` job
(`run_render_job`): it narrates the book's units that have no narration yet (audio/narrate.py: the
narrator is called for tables and dense formulas only), queues them for the watcher (audio/colab.py)
and starts it, so the job ends in minutes and the hours of rendering hold no job lane. `status` is
what the book's page shows; `unit_audio` is what the Reader plays for a unit.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from ..config import Settings, get_settings
from ..db import DB
from . import colab, narrate


def audio_key(narration_key: str, voice: str, speed: float) -> str:
    return hashlib.sha1(f"{narration_key}|{voice}|{colab.render_speed(speed):.2f}".encode()).hexdigest()[:20]


def book_units(db: DB, book_id: int) -> list:
    return db.all("SELECT u.id, u.blocks FROM reader_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.book_id = ? ORDER BY c.ord, u.ord", [book_id])


def colab_view(s: Settings | None = None) -> dict:
    """Whether rendering can happen at all, for the Settings tab and the book's page."""
    s = s or get_settings()
    base = colab.colab_dir(s.home)
    st = colab.read_state(base) if base.is_dir() else {}
    return {
        "cli": colab.colab_exe() is not None,
        "signed_in": colab.signed_in(base),
        "sign_in_steps": colab.SIGN_IN_STEPS,
        "free_gb": round(colab.free_gb(colab.audio_dir(s.home)), 1),
        "min_free_gb": colab.MIN_FREE_GB,
        "phase": st.get("phase"),
        "message": st.get("message"),
        "failed": colab.failure(base) if base.is_dir() else None,
        "running": colab.watcher_running(base) if base.is_dir() else False,
        "gpu": st.get("gpu") or s.read_gpu,
    }


def can_render(s: Settings | None = None) -> tuple[str, str] | None:
    """(state, message) when nothing can be sent to Colab now; None when it can."""
    s = s or get_settings()
    base = colab.colab_dir(s.home)
    if colab.colab_exe() is None:
        return "no_cli", colab.NO_CLI
    if not colab.signed_in(base):
        return "needs_sign_in", colab.SIGN_IN
    if colab.free_gb(colab.audio_dir(s.home)) < colab.MIN_FREE_GB:
        return "low_disk", colab.low_disk_message(colab.audio_dir(s.home))
    return None


async def run_render_job(db: DB, book_id: int, ctx, llm=None, s: Settings | None = None) -> int:
    """Narrate the book's units and queue those with no audio at the owner's voice; start the
    watcher. Returns how many units were queued."""
    s = s or get_settings()
    book = db.one("SELECT id, title FROM books WHERE id = ?", [book_id])
    rows = book_units(db, book_id)
    ctx.stage("narrating", len(rows))
    units = []
    folder = colab.audio_dir(s.home) / str(book_id)
    for r in rows:
        n = await narrate.narration(db, r["id"], llm)
        ctx.tick(1)
        if not n["sentences"]:
            continue
        key = audio_key(n["key"], s.read_voice, s.read_speed)
        if colab.has_audio(folder, key):
            continue
        units.append({"key": key, "unit_id": r["id"], "narration_key": n["key"], "sentences": [[x["text"], x["pause"]] for x in n["sentences"]]})
    base = colab.colab_dir(s.home)
    if units:
        colab.queue(base, book_id, book["title"], s.read_voice, s.read_speed, s.read_gpu, units)
        ctx.log(f"{len(units)} section(s) sent to render on Colab")
        colab.start_watcher(s.home)
    else:
        ctx.log("every section already has audio")
    return len(units)


def status(db: DB, book_id: int, s: Settings | None = None) -> dict:
    """The book's rendering, for its page: state none | narrating | queued | starting | installing |
    rendering | done | stopped | failed | needs_sign_in | low_disk | no_cli, with a message and counts."""
    s = s or get_settings()
    base = colab.colab_dir(s.home)
    rows = book_units(db, book_id)
    have = db.val(
        "SELECT COUNT(DISTINCT a.unit_id) FROM audio_parts a JOIN narrations n ON n.unit_id = a.unit_id AND n.key = a.narration_key WHERE a.book_id = ? AND a.voice = ?",
        [book_id, s.read_voice],
        0,
    )
    out = {"book_id": book_id, "state": "none", "message": None, "units": len(rows), "units_with_audio": have, "rendered": 0, "total": 0, "job_id": None, "gpu": s.read_gpu}
    job = db.one("SELECT id, status, error FROM jobs WHERE book_id = ? AND kind = 'render' ORDER BY id DESC LIMIT 1", [book_id])
    if job is not None and job["status"] in ("queued", "running", "paused"):
        out.update(state="narrating", job_id=job["id"], message="Writing what each section says aloud…")
        return out
    req = colab.request(base, book_id) if base.is_dir() else None
    st = colab.read_state(base) if base.is_dir() else {}
    book = (st.get("books") or {}).get(str(book_id)) or {}
    failed = colab.failure(base) if base.is_dir() else None
    if req is not None and not req["done"]:
        out.update(total=len(req["units"]), rendered=int(book.get("copied", 0)) if book.get("id") == req["id"] else 0, gpu=st.get("gpu") or req.get("gpu"))
        if failed:
            out.update(state="needs_sign_in" if st.get("phase") == "needs_sign_in" else "failed", message=failed)
        else:
            phase = st.get("phase") if str(book_id) in (st.get("runs") or {}) or st.get("phase") in ("starting", "installing") else None
            out.update(state=phase if phase in ("starting", "installing", "rendering") else "queued", message=st.get("message") if phase else "Waiting for Colab…")
        return out
    if req is not None and req["done"]:
        out.update(state="done", total=len(req["units"]), rendered=len(req["units"]), message="Rendered.")
    elif st.get("phase") == "stopped" and str(book_id) not in (st.get("books") or {}):
        out.update(state="stopped", message=st.get("message"))
    if job is not None and job["status"] == "error":
        out.update(state="failed", message=job["error"] or "Narrating the book failed.")
    return out


def unit_audio(db: DB, unit_id: int, narration_key: str, s: Settings | None = None) -> dict | None:
    """The unit's rendered audio for its current narration, at the owner's voice if there is
    such (else another voice's): {voice, speed, src, src_skip, plain, skip} (timings by sentence)."""
    s = s or get_settings()
    rows = db.all("SELECT * FROM audio_parts WHERE unit_id = ? AND narration_key = ? ORDER BY (voice = ?) DESC, id DESC", [unit_id, narration_key, s.read_voice])
    for r in rows:
        folder = colab.audio_dir(s.home) / str(r["book_id"])
        if not colab.has_audio(folder, r["key"]):
            continue
        try:
            t = json.loads((folder / f"{r['key']}.json").read_text())
        except (OSError, ValueError):
            continue
        return {
            "voice": r["voice"], "speed": r["speed"],
            "src": f"/api/audio/files/{r['book_id']}/{r['key']}.opus", "src_skip": f"/api/audio/files/{r['book_id']}/{r['key']}-s.opus",
            "plain": t["plain"], "skip": t["skip"],
        }  # fmt: skip
    return None


def file_path(s: Settings, book_id: int, name: str) -> Path | None:
    import re

    if not re.fullmatch(r"[0-9a-f]{20}(-s)?\.opus", name):
        return None
    p = colab.audio_dir(s.home) / str(book_id) / name
    return p if p.is_file() else None


def unit_view(db: DB, unit_id: int, n: dict, hidden: set[int], s: Settings | None = None) -> dict:
    """What the Reader reads aloud for a unit: its sentences (a held-back one as `held`, with no
    text), and its audio if rendered."""
    sentences = [{**x, "text": "", "words": [], "held": True} if x["block"] in hidden else {**x, "held": False} for x in n["sentences"]]
    return {"unit_id": unit_id, "key": n["key"], "sentences": sentences, "model_blocks": n["model_blocks"], "audio": unit_audio(db, unit_id, n["key"], s)}
