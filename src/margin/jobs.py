"""Job lifecycle: queue, run, pause on rate limits, resume.

Jobs run as asyncio tasks inside whichever process starts them (the server, or the CLI).
Because every pipeline step is idempotent and model calls are cached, "resume" just means
"run it again".
"""

from __future__ import annotations

import asyncio
import logging
import os
import traceback
from datetime import timedelta

from .db import DB, get_db
from .llm import BudgetExceeded, RateLimited
from .util import jdump, jload, now, now_iso, parse_iso

log = logging.getLogger("margin.jobs")


def create_job(db: DB, kind: str, book_id: int, **params) -> int:
    return db.insert("jobs", kind=kind, book_id=book_id, params=jdump(params), status="queued", created_at=now_iso(), updated_at=now_iso())


def job_view(db: DB, row) -> dict:
    params = jload(row["params"], {})
    cost = db.val("SELECT COALESCE(SUM(cost_usd), 0) FROM llm_calls WHERE job_id = ?", [row["id"]], 0.0)
    return {
        "id": row["id"],
        "kind": row["kind"],
        "book_id": row["book_id"],
        "chapter_ids": params.get("chapter_ids") or [],
        "status": row["status"],
        "progress": {"stage": row["stage"], "done": row["done"], "total": row["total"], "detail": row["detail"]},
        "cost_usd": round(float(cost), 4),
        "error": row["error"],
        "resume_at": row["resume_at"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "log_tail": [ln for ln in (row["log"] or "").splitlines()[-30:]],
    }


class JobRunner:
    def __init__(self, db: DB | None = None):
        self.db = db or get_db()
        self.tasks: dict[int, asyncio.Task] = {}
        self.timers: dict[int, asyncio.Task] = {}
        # Jobs on the same book run one at a time: they share chapters, and two jobs
        # extracting the same chapter's concepts at once would both write them.
        self.book_locks: dict[int, asyncio.Lock] = {}
        self.user_cancelled: set[int] = set()

    def _on_cancel(self, job_id: int) -> None:
        """A task was cancelled: by the user (final), or because the server is shutting down
        (leave it queued so the next start picks it up)."""
        if job_id in self.user_cancelled:
            self.user_cancelled.discard(job_id)
            self._set(job_id, status="cancelled")
        else:
            self._set(job_id, status="queued", detail="interrupted; will continue when the server restarts")

    def _set(self, job_id: int, **cols) -> None:
        self.db.update("jobs", job_id, updated_at=now_iso(), **cols)

    def start(self, job_id: int) -> None:
        if job_id in self.tasks and not self.tasks[job_id].done():
            return
        self._set(job_id, status="queued", error=None, resume_at=None, pid=os.getpid())
        self.tasks[job_id] = asyncio.create_task(self._run_locked(job_id))

    async def _run_locked(self, job_id: int) -> None:
        book_id = self.db.val("SELECT book_id FROM jobs WHERE id = ?", [job_id])
        lock = self.book_locks.setdefault(book_id, asyncio.Lock())
        try:
            async with lock:
                if self.db.val("SELECT status FROM jobs WHERE id = ?", [job_id]) != "queued":
                    return  # cancelled while waiting its turn
                self._set(job_id, status="running")
                await self._run(job_id)
        except asyncio.CancelledError:
            self._on_cancel(job_id)
            raise

    async def run_to_completion(self, job_id: int) -> str:
        """For the CLI: run in the foreground, waiting through rate-limit pauses."""
        while True:
            self._set(job_id, status="running", error=None, resume_at=None, pid=os.getpid())
            await self._run(job_id, auto_resume=False)
            row = self.db.one("SELECT status, resume_at FROM jobs WHERE id = ?", [job_id])
            if row["status"] == "paused" and row["resume_at"]:
                wait = max(5.0, (parse_iso(row["resume_at"]) - now()).total_seconds())
                log.warning("rate limited; waiting %.0f s until %s", wait, row["resume_at"])
                await asyncio.sleep(wait)
                continue
            return row["status"]

    async def _run(self, job_id: int, auto_resume: bool = True) -> None:
        from .pipeline.build import run_job

        try:
            await run_job(job_id, self.db)
            self._set(job_id, status="done", stage="done")
            self._then(job_id)
        except asyncio.CancelledError:
            self._on_cancel(job_id)
            raise
        except RateLimited as e:
            resume = e.resets_at or (now() + timedelta(minutes=30))
            self._set(job_id, status="paused", resume_at=resume.isoformat(timespec="seconds"), error=f"Usage limit reached. Resumes automatically at {resume.isoformat(timespec='minutes')}.")
            if auto_resume:
                self.timers[job_id] = asyncio.create_task(self._resume_later(job_id, resume))
        except BudgetExceeded as e:
            self._set(job_id, status="paused", error=str(e))
        except Exception as e:  # noqa: BLE001 - surfaced to the user through the job row
            log.exception("job %s failed", job_id)
            tail = "".join(traceback.format_exception(e))[-1500:]
            self._set(job_id, status="error", error=f"{type(e).__name__}: {e}\n{tail}")

    def _then(self, job_id: int) -> None:
        """What follows a finished job: chapters marked read (kind `mark_read`, or a Map all's graph
        job marking read again what was read: pipeline/remap.py) get their practice written by the
        prepare job, as a section finished in the Reader does (learner/marking.py)."""
        row = self.db.one("SELECT kind, book_id, params FROM jobs WHERE id = ?", [job_id])
        remark = (jload(row["params"], {}) or {}).get("remark") if row is not None else None
        if row is None or not (row["kind"] == "mark_read" or (row["kind"] == "graph" and remark and (remark.get("chapters") or remark.get("units")))):
            return
        try:
            from .api.learn import start_prepare

            start_prepare(self, self.db, row["book_id"])
        except Exception:  # noqa: BLE001 - never fail the finished job over background work
            log.exception("could not start the prepare job after job %s", job_id)

    async def _resume_later(self, job_id: int, when) -> None:
        await asyncio.sleep(max(5.0, (when - now()).total_seconds() + 20))
        row = self.db.one("SELECT status FROM jobs WHERE id = ?", [job_id])
        if row and row["status"] == "paused":
            self.start(job_id)

    def cancel(self, job_id: int) -> None:
        t = self.tasks.get(job_id)
        if t and not t.done():
            self.user_cancelled.add(job_id)
            t.cancel()
        timer = self.timers.pop(job_id, None)
        if timer and not timer.done():
            timer.cancel()
        row = self.db.one("SELECT status FROM jobs WHERE id = ?", [job_id])
        if row and row["status"] in ("queued", "running", "paused"):
            self._set(job_id, status="cancelled")

    def recover(self) -> None:
        """On server start, continue whatever was interrupted: jobs still marked running whose
        process is gone, and jobs that were queued. Finished work and cached model calls are
        kept, so continuing is cheap. Jobs owned by another live process (a CLI build) are left
        alone, and jobs that paused for a usage limit keep their own timer."""
        for row in self.db.all("SELECT id, pid, status, resume_at FROM jobs WHERE status IN ('running', 'queued') ORDER BY id"):
            if not _alive(row["pid"]):
                self.start(row["id"])
        for row in self.db.all("SELECT id, resume_at FROM jobs WHERE status = 'paused' AND resume_at IS NOT NULL"):
            # A usage-limit pause whose timer died with the old process.
            self.timers[row["id"]] = asyncio.create_task(self._resume_later(row["id"], parse_iso(row["resume_at"])))

    def is_tracked(self, job_id: int) -> bool:
        t = self.tasks.get(job_id)
        return t is not None and not t.done()


def _alive(pid: int | None) -> bool:
    if not pid or pid == os.getpid():
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True
