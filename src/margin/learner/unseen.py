"""Unseen tests: one across every few chapters read, not one per chapter.

A Study book's chapters each get their unseen-test *material* once (pipeline/build.py::
build_sealed): a share of the end-of-chapter exercises held out, and far-transfer problems on its
concepts, all verified and sealed (never practised). The placement quiz's sealed check items
(role `sealed_check`) are material too. No test is written per chapter any more.

Instead, once `tests.chapters_per_test` (5) chapters of the book are complete (read, or marked
read: `chapters.study_completed_at`) and not yet covered by a test, `write_due` writes one test of
kind `span` across all of them (`sealed_tests.chapter_ids`), drawing up to PER_CHAPTER questions a
chapter (at most MAX_ITEMS) round-robin from their material not used before. It opens
`tests.delay_days` (7) after the last of those chapters was completed (a chapter of it no longer
complete locks it until it is again: `lock`, `reopen`). One at a time per book:
while a span waits untaken, no new one is written, and the chapters completed meanwhile wait for
the next. `write_due` needs no model, so the prepare job runs it after each chapter's material
(pipeline/build.py::run_prepare_job), and Today does too (api/learn.py), so a test is never
waiting on a job.

Older databases hold tests of other kinds: `chapter` (one per chapter and delay), `diagnostic_check`
(written after each placement quiz), `cumulative` (an older exam). Untaken ones are hidden
(`SHOWN`) and cannot be started; taken `chapter` and `diagnostic_check` tests still count in the
results, and a chapter whose own test was taken counts as covered.

Measurement only: a test's answers are logged (`attempts.phase = 'sealed'`, learner events of
source `sealed`) and can mark a concept's transfer, but never move mastery or the schedule.
"""

from __future__ import annotations

import random
import sqlite3
from datetime import timedelta
from typing import Any

from ..config import get_settings
from ..db import DB
from ..ingest.pdf import is_front_or_back_matter
from ..util import jdump, jload, parse_iso

KIND = "span"
PER_CHAPTER = 3  # questions drawn from each chapter a test covers
MAX_ITEMS = 15  # and at most this many in a test
MATERIAL_ROLES = ("sealed_test", "sealed_check")

# The tests the learner sees: spans, and older tests already taken (an old cumulative exam never).
SHOWN = f"(kind = '{KIND}' OR (kind IN ('chapter', 'diagnostic_check') AND taken_at IS NOT NULL))"


def shown(t: Any) -> bool:
    return t["kind"] == KIND or (t["kind"] in ("chapter", "diagnostic_check") and t["taken_at"] is not None)


def built_key(chapter_id: int) -> str:
    return f"sealed_built:{chapter_id}"


def material_built(db: DB, chapter_id: int) -> bool:
    """The chapter's unseen-test material has been written (build_sealed), or it has a test of
    its own from before tests spanned chapters."""
    if db.kv_get(built_key(chapter_id)) is not None:
        return True
    return bool(db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [chapter_id], 0))


def chapters_of(t: Any) -> list[int]:
    """The chapters a test covers: a span's list, or an older test's own chapter."""
    ids = jload(t["chapter_ids"], None) if "chapter_ids" in t.keys() else None
    if ids:
        return [int(c) for c in ids]
    return [t["chapter_id"]] if t["chapter_id"] is not None else []


def covered(db: DB, book_id: int) -> set[int]:
    """Chapters an unseen test already covers: those of any span (taken or not), and those whose
    own older test was taken."""
    out: set[int] = set()
    for t in db.all("SELECT chapter_id, chapter_ids FROM sealed_tests WHERE book_id = ? AND kind = ?", [book_id, KIND]):
        out |= set(chapters_of(t))
    out |= {r["chapter_id"] for r in db.all("SELECT DISTINCT chapter_id FROM sealed_tests WHERE book_id = ? AND kind = 'chapter' AND taken_at IS NOT NULL", [book_id])}
    return out


def taken_chapters(db: DB, chapter_ids: list[int]) -> set[int]:
    """Of these chapters, those a taken test covers (a span or their own older test)."""
    want = set(chapter_ids)
    if not want:
        return set()
    out: set[int] = set()
    for t in db.all("SELECT chapter_id, chapter_ids FROM sealed_tests WHERE taken_at IS NOT NULL AND kind IN (?, 'chapter')", [KIND]):
        out |= set(chapters_of(t)) & want
    return out


def waiting(db: DB, book_id: int) -> Any | None:
    """The book's span test not taken yet, if any (there is at most one)."""
    return db.one("SELECT * FROM sealed_tests WHERE book_id = ? AND kind = ? AND taken_at IS NULL ORDER BY id LIMIT 1", [book_id, KIND])


def pending(db: DB, book_id: int) -> list[Any]:
    """The book's chapters completed and not covered by a test, whose material is written, in the
    order they were completed. Chapters without concepts, and front and back matter, never count."""
    if db.val("SELECT mode FROM books WHERE id = ?", [book_id], "study") == "read":
        return []
    done = covered(db, book_id)
    rows = db.all(
        """SELECT c.* FROM chapters c WHERE c.book_id = ? AND c.study_completed_at IS NOT NULL
           AND EXISTS (SELECT 1 FROM nodes n WHERE n.chapter_id = c.id AND n.status = 'active')
           ORDER BY c.study_completed_at, c.ord, c.id""",
        [book_id],
    )
    return [c for c in rows if c["id"] not in done and not is_front_or_back_matter(c["title"]) and material_built(db, c["id"])]


def label_for(chapters: list[Any]) -> str:
    """"chapters 3–7", "chapters 1, 2 and 4–6", "chapter 6"; "5 chapters" when one has no number."""
    nums = sorted({c["number"] for c in chapters if c["number"] is not None})
    if len(nums) != len(chapters) or not nums:
        return f"{len(chapters)} chapters" if len(chapters) != 1 else chapters[0]["title"]
    if len(nums) == 1:
        return f"chapter {nums[0]}"
    runs: list[list[int]] = []
    for n in nums:
        if runs and n == runs[-1][-1] + 1:
            runs[-1].append(n)
        else:
            runs.append([n])
    parts = [p for r in runs for p in ([f"{r[0]}–{r[-1]}"] if len(r) > 2 else map(str, r))]
    if len(parts) == 1:
        return f"chapters {parts[0]}"
    return f"chapters {', '.join(parts[:-1])} and {parts[-1]}"


def _used_items(db: DB, book_id: int) -> set[int]:
    """Questions that may have been seen: in a span (taken or not), in any test taken or started,
    or answered anywhere."""
    used: set[int] = set()
    started = {r["ref_id"] for r in db.all("SELECT DISTINCT ref_id FROM sessions WHERE kind = 'sealed_test' AND ref_id IS NOT NULL")}
    for t in db.all("SELECT id, kind, item_ids, taken_at, session_id FROM sealed_tests WHERE book_id = ?", [book_id]):
        if t["kind"] == KIND or t["taken_at"] or t["session_id"] or t["id"] in started:
            used |= set(jload(t["item_ids"], []) or [])
    used |= {r["item_id"] for r in db.all("SELECT DISTINCT a.item_id FROM attempts a JOIN items i ON i.id = a.item_id WHERE i.book_id = ?", [book_id])}
    return used


def _pick_items(db: DB, book_id: int, chapters: list[Any]) -> list[int]:
    """Up to PER_CHAPTER unused questions a chapter, at most MAX_ITEMS: each chapter's held-out
    exercises and far-transfer problems alternately, then its placement check items."""
    used = _used_items(db, book_id)
    rnd = random.Random(f"unseen-{book_id}-{chapters[0]['id']}-{len(chapters)}")
    pools: list[list[int]] = []
    for c in chapters:
        rows = db.all(
            f"""SELECT id, role, source FROM items WHERE chapter_id = ? AND role IN ({",".join("?" * len(MATERIAL_ROLES))})
                AND status = 'verified' AND sealed = 1 ORDER BY id""",
            [c["id"], *MATERIAL_ROLES],
        )
        ex = [r["id"] for r in rows if r["role"] == "sealed_test" and r["source"] == "textbook_exercise" and r["id"] not in used]
        far = [r["id"] for r in rows if r["role"] == "sealed_test" and r["source"] != "textbook_exercise" and r["id"] not in used]
        check = [r["id"] for r in rows if r["role"] == "sealed_check" and r["id"] not in used]
        for xs in (ex, far, check):
            rnd.shuffle(xs)
        mixed: list[int] = []
        while ex or far:
            for xs in (ex, far):
                if xs:
                    mixed.append(xs.pop())
        pools.append((mixed + check)[:PER_CHAPTER])
    out: list[int] = []
    cap = min(MAX_ITEMS, PER_CHAPTER * len(chapters))
    while len(out) < cap and any(pools):
        for p in pools:
            if p and len(out) < cap:
                out.append(p.pop(0))
    return out


def _covering(con: sqlite3.Connection, chapter_ids: list[int]) -> list[Any]:
    """Untaken spans covering any of these chapters."""
    marks = ",".join("?" * len(chapter_ids))
    return con.execute(
        f"""SELECT * FROM sealed_tests WHERE kind = ? AND taken_at IS NULL
            AND EXISTS (SELECT 1 FROM json_each(sealed_tests.chapter_ids) WHERE value IN ({marks}))""",
        [KIND, *chapter_ids],
    ).fetchall()


def lock(con: sqlite3.Connection, chapter_ids: list[int]) -> None:
    """These chapters are no longer complete (Mark unread, a reset): a span not taken that covers
    any of them locks until they are complete again (`reopen`)."""
    if chapter_ids:
        for t in _covering(con, chapter_ids):
            con.execute("UPDATE sealed_tests SET available_at = NULL WHERE id = ?", [t["id"]])


def reopen(con: sqlite3.Connection, chapter_ids: list[int]) -> None:
    """These chapters were just completed: a locked span covering them whose chapters are all
    complete again opens its delay after the last of them."""
    if not chapter_ids:
        return
    for t in _covering(con, chapter_ids):
        if t["available_at"] is not None:
            continue
        ids = chapters_of(t)
        stamps = [r[0] for r in con.execute(f"SELECT study_completed_at FROM chapters WHERE id IN ({','.join('?' * len(ids))})", ids).fetchall()]
        if stamps and all(stamps):
            opens = max(parse_iso(x) for x in stamps) + timedelta(days=max(0, t["delay_days"] or 0))
            con.execute("UPDATE sealed_tests SET available_at = ? WHERE id = ?", [opens.isoformat(timespec="seconds"), t["id"]])


def write_due(db: DB, book_id: int) -> int | None:
    """Write the book's next unseen test if it is due: no span waiting untaken, and at least
    `tests.chapters_per_test` chapters pending. It covers every pending chapter (a book catching
    up, such as one with many chapters read before tests spanned chapters, gets one test across
    them all). Returns the new test's id, or None."""
    s = get_settings()
    if waiting(db, book_id) is not None:
        return None
    chapters = pending(db, book_id)
    if len(chapters) < max(1, s.tests_chapters_per_test):
        return None
    items = _pick_items(db, book_id, chapters)
    if not items:
        return None
    last = max(parse_iso(c["study_completed_at"]) for c in chapters)
    opens = (last + timedelta(days=max(0, s.tests_delay_days))).isoformat(timespec="seconds")
    ids = [c["id"] for c in chapters]
    with db.tx() as con:
        # Checked again inside the transaction: Today and the prepare job may both get here.
        if con.execute("SELECT COUNT(*) FROM sealed_tests WHERE book_id = ? AND kind = ? AND taken_at IS NULL", [book_id, KIND]).fetchone()[0]:
            return None
        cur = con.execute(
            "INSERT INTO sealed_tests (kind, book_id, chapter_id, chapter_ids, label, delay_days, item_ids, available_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)",
            [KIND, book_id, jdump(ids), label_for(chapters), s.tests_delay_days, jdump(items), opens],
        )
        return cur.lastrowid
