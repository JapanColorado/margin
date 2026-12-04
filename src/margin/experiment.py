"""The self-experiment (docs/margin-plan.md decision 8; design.md 2.7), on any book.

    draft      choose untouched chapters in matched pairs; edit the pre-registration text
    register   the text is frozen (hash + time), THEN each pair is randomised from a recorded
               seed: one chapter to Margin (read with its stops, then practised), the other to
               reading only (read in Margin's Reader with stops and practice turned off). A job
               (pipeline/build.py::run_experiment_job) prepares what the chapters need: their
               text, cut into sections the same way for both arms, their concepts, and unseen
               tests at +1, +7 and +28 days. Margin's chapters get their stops and practice from
               generation just ahead, as any chapter does
    run        a chapter's arm is its registered experiment's (`arms`), never chapters.condition
               (unused since December 2026). A reading-only chapter is plain
               (learner/ahead.plain_chapter): no stops, nothing written for it, its concepts
               left out of practice and placement. Time in the Reader is study time in both
               arms; practice and reviews add to a Margin chapter's
    report     verified-learning efficiency = unseen-test score / study hours, per chapter and
               delay; speed-up = efficiency(Margin) / efficiency(reading only) within a pair; the
               geometric mean over pairs with a bootstrap interval; and the kill rule
    withdraw   the experiment stops and stays as the record (its text, hash and seed, and the
               results taken by then, which stop counting). Its tests not taken are deleted,
               except the one each chapter has as an ordinary chapter, and its chapters are
               ordinary again

Grading is blind by construction: unseen tests are numeric or multiple choice and are graded
by code that never sees an arm.
"""

from __future__ import annotations

import math
import random
from typing import Any

from .db import DB
from .ingest.pdf import is_front_or_back_matter
from .util import jdump, jload, now, now_iso, parse_iso, sha

DELAYS = [1, 7, 28]
PRIMARY_DELAY = 28
KILL_THRESHOLD = 1.3
KILL_WEEKS = 8
BOOT_N = 5000
MIN_FORM_ITEMS = 5  # a test with fewer verified questions is excluded from the report
FORM_TARGET = 6  # what each test is written to have, so a question or two turned down leaves it above that


# ------------------------------------------------------------------ arms


def arms(db: DB, book_id: int | None = None) -> dict[int, str]:
    """{chapter id: "margin" | "baseline"} for the chapters of registered experiments (of one
    book, or of every book). A draft assigns nothing; a withdrawn experiment no longer does."""
    sql = """SELECT u.chapter_id, u.condition FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id
             WHERE e.status = 'registered' AND u.condition IS NOT NULL"""
    args: list[Any] = []
    if book_id is not None:
        sql += " AND e.book_id = ?"
        args.append(book_id)
    return {r["chapter_id"]: r["condition"] for r in db.all(sql, args)}


def arm(db: DB, chapter_id: int) -> str | None:
    """The chapter's arm in a registered experiment, or None."""
    return db.val(
        "SELECT u.condition FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id WHERE e.status = 'registered' AND u.chapter_id = ?", [chapter_id]
    )


def live_chapter_ids(db: DB, book_id: int) -> set[int]:
    """Chapters of the book's draft or registered experiment: never in the placement quiz (a
    pre-test would contaminate them)."""
    rows = db.all(
        "SELECT u.chapter_id FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id WHERE e.book_id = ? AND e.status IN ('draft', 'registered')", [book_id]
    )
    return {r["chapter_id"] for r in rows}


def test_arm(db: DB, t) -> tuple[int | None, str | None]:
    """(experiment id, arm) of the experiment a chapter's unseen test belongs to: a registered
    experiment of its chapter, or a withdrawn one when the test was taken before it was
    withdrawn (its record). (None, None) for an ordinary test."""
    if t["kind"] != "chapter" or t["chapter_id"] is None:
        return None, None
    rows = db.all(
        """SELECT e.id, e.status, e.withdrawn_at, u.condition FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id
           WHERE u.chapter_id = ? AND e.status IN ('registered', 'withdrawn') ORDER BY e.id DESC""",
        [t["chapter_id"]],
    )
    for r in rows:
        if r["status"] == "registered":
            return r["id"], r["condition"]
        if t["taken_at"] and r["withdrawn_at"] and parse_iso(t["taken_at"]) <= parse_iso(r["withdrawn_at"]):
            return r["id"], r["condition"]
    return None, None


# ------------------------------------------------------------------ which chapters may join


def unit_problem(db: DB, chapter, experiment_id: int | None = None) -> str | None:
    """Why this chapter cannot be in an experiment, in a sentence, or None when it can. A chapter
    in an experiment must be untouched: not front or back matter, in no other experiment that
    is a draft or running, without unseen tests yet (they are written at registration, with the
    experiment's delays), never opened in the Reader, studied or marked complete, and with no
    concept met in any way (read, practised, or placed by the quiz). Material written for it
    ahead of the reading does not count: nothing of it has been seen."""
    cid, title = chapter["id"], chapter["title"]
    if is_front_or_back_matter(title):
        return f'"{title}" is front or back matter, not a chapter to study.'
    other = db.one(
        "SELECT e.id FROM experiment_units u JOIN experiments e ON e.id = u.experiment_id WHERE u.chapter_id = ? AND e.status IN ('draft', 'registered') AND e.id != ?",
        [cid, experiment_id or -1],
    )
    if other:
        return f'"{title}" is already part of another experiment.'
    if db.val("SELECT COUNT(*) FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter'", [cid], 0):
        return f'"{title}" already has its unseen tests: it has been opened as an ordinary chapter, or was in an earlier experiment.'
    opened = db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND (opened_at IS NOT NULL OR read_at IS NOT NULL)", [cid], 0)
    if (chapter["study_seconds"] or 0) > 0 or chapter["study_completed_at"] or opened:
        return f'"{title}" has already been opened or studied.'
    met = db.val(
        "SELECT COUNT(*) FROM nodes n WHERE n.chapter_id = ? AND (n.studied_at IS NOT NULL OR EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id))",
        [cid],
        0,
    )
    if met:
        return f'"{title}" has concepts you have already met (read, practised, or placed by the quiz).'
    return None


def chapter_choices(db: DB, book_id: int, experiment_id: int | None = None) -> list[dict]:
    """The book's chapters (front and back matter left out), each with why it cannot join an
    experiment (`problem`), or None when it can. `experiment_id`: a draft whose own chapters may
    stay in it."""
    rows = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord, id", [book_id])
    return [{"id": c["id"], "number": c["number"], "title": c["title"], "problem": unit_problem(db, c, experiment_id)} for c in rows if not is_front_or_back_matter(c["title"])]


def validate_pairs(db: DB, book_id: int, pairs: list[list[int]], experiment_id: int | None = None) -> None:
    flat = [c for p in pairs for c in p]
    if not pairs or any(len(p) != 2 for p in pairs):
        raise ValueError("Give the chapters as pairs of two.")
    if len(set(flat)) != len(flat):
        raise ValueError("A chapter can be in only one pair.")
    for c in flat:
        ch = db.one("SELECT * FROM chapters WHERE id = ?", [c])
        if ch is None or ch["book_id"] != book_id:
            raise ValueError(f"chapter {c} is not in this book")
        problem = unit_problem(db, ch, experiment_id)
        if problem:
            raise ValueError(problem)


# ------------------------------------------------------------------ draft and registration


def prereg_template(db: DB, book_id: int, name: str, pairs: list[list[int]]) -> str:
    book = db.one("SELECT title FROM books WHERE id = ?", [book_id])
    lines = []
    for i, pair in enumerate(pairs, 1):
        titles = [db.val("SELECT title FROM chapters WHERE id = ?", [c], "?") for c in pair]
        lines.append(f'{i}. "{titles[0]}" and "{titles[1]}"')
    delays = ", ".join(str(d) for d in DELAYS[:-1]) + f" and {DELAYS[-1]}"
    secondary = " and ".join(f"+{d}" for d in DELAYS if d != PRIMARY_DELAY)
    return f"""# Pre-registration: {name}

Book: *{book['title'] if book else ''}*. Written before any chapter is assigned or studied. Once
registered, this text is frozen; its hash and time are recorded.

## Question
Do Margin's questions between the paragraphs, and the practice that follows them, give more
verified learning per hour of study than reading the same kind of chapter in Margin's Reader
without them?

## Hypothesis
Efficiency with stops and practice is at least {KILL_THRESHOLD}x that of reading only, on unseen tests taken
{PRIMARY_DELAY} days after study.

## Chapters and pairing
{len(pairs) * 2} chapters in {len(pairs)} pairs, matched by me for difficulty and length before assignment:

{chr(10).join(lines)}

## Assignment
Within each pair, one chapter is assigned to Margin (stops and practice) and the other to reading
only, by the app's random number generator, at registration, after this text is frozen. The
seed is recorded, and the draw depends on this text's hash.

## Procedure
- **Both arms** are read in Margin's Reader, a section at a time, from the same text. The time
  the Reader records is study time in both.
- **Margin chapters**: read with their stops, then practised and reviewed as Margin schedules
  them. Practice and review time on their concepts counts as study time too.
- **Reading-only chapters**: read with stops and practice turned off. Margin writes no practice
  for them and schedules nothing from them. I make no cards on them, and do not study them
  anywhere else, until their last test is taken.
- Chats and notes may be used in both arms alike.
- Each chapter is studied until I feel ready, then marked complete. That starts its tests.
- Unseen tests, written before study and kept out of it, are taken {delays} days after a chapter
  is marked complete. They are numeric or multiple choice and graded by code, so grading is
  blind to the arm.

## Outcomes
- **Primary**: verified-learning efficiency = unseen-test score at +{PRIMARY_DELAY} days / study hours.
  Speed-up = efficiency(Margin) / efficiency(reading only) within a pair.
- Secondary: the same at {secondary} days; minutes per concept.

## Analysis
The geometric mean of the per-pair speed-ups, with a 95% bootstrap interval over pairs. With
this few pairs only a large effect can be detected, which is the effect being claimed.

## Decision rule
If, {KILL_WEEKS} weeks after registration, the +{PRIMARY_DELAY}-day speed-up is below {KILL_THRESHOLD}x, strip the app back to the
mechanics that showed gains.

## Exclusions fixed in advance
A test is excluded if it has fewer than {MIN_FORM_ITEMS} verified questions, and a chapter if I study it outside
its arm. Exclusions are listed in the report, never silently dropped.

## Known threats
Carry-over between chapters, my own expectations, and novelty (so the experiment runs at least
{KILL_WEEKS} weeks). I am the only participant.
"""


def set_units(db: DB, experiment_id: int, pairs: list[list[int]]) -> None:
    with db.tx() as con:
        con.execute("DELETE FROM experiment_units WHERE experiment_id = ?", [experiment_id])
        for i, pair in enumerate(pairs, 1):
            for c in pair:
                con.execute("INSERT INTO experiment_units (experiment_id, chapter_id, pair_no) VALUES (?, ?, ?)", [experiment_id, c, i])


def live(db: DB, book_id: int):
    """The book's draft or registered experiment (a book has one at a time), or None."""
    return db.one("SELECT * FROM experiments WHERE book_id = ? AND status IN ('draft', 'registered') ORDER BY id DESC LIMIT 1", [book_id])


def create(db: DB, book_id: int, name: str, pairs: list[list[int]]) -> int:
    """A draft. RuntimeError when the book already has a draft or a registered experiment;
    ValueError when a chapter cannot join."""
    if live(db, book_id) is not None:
        raise RuntimeError("This book already has an experiment, drafted or running. Delete the draft, or withdraw the one running, first.")
    validate_pairs(db, book_id, pairs)
    eid = db.insert(
        "experiments", book_id=book_id, name=name.strip()[:120] or "Self-experiment", status="draft", prereg_md=prereg_template(db, book_id, name, pairs),
        seed=random.randrange(1, 2**31), created_at=now_iso(),
    )
    set_units(db, eid, pairs)
    return eid


def register(db: DB, experiment_id: int) -> dict[str, list[int]]:
    """Freeze the text, then randomise. Returns {"margin": [chapter ids], "baseline": [...]}."""
    exp = db.one("SELECT * FROM experiments WHERE id = ?", [experiment_id])
    if exp["status"] != "draft":
        raise ValueError("This experiment is already registered.")
    units = db.all("SELECT * FROM experiment_units WHERE experiment_id = ? ORDER BY pair_no, chapter_id", [experiment_id])
    validate_pairs(db, exp["book_id"], [[u["chapter_id"] for u in units if u["pair_no"] == p] for p in sorted({u["pair_no"] for u in units})], experiment_id)
    digest = sha(exp["prereg_md"])
    registered_at = now_iso()
    db.update("experiments", experiment_id, status="registered", prereg_sha=digest, registered_at=registered_at)
    rnd = random.Random(f"{exp['seed']}-{digest}")  # the assignment depends on the frozen text: it cannot be chosen first
    out: dict[str, list[int]] = {"margin": [], "baseline": []}
    for p in sorted({u["pair_no"] for u in units}):
        pair = [u for u in units if u["pair_no"] == p]
        first = rnd.random() < 0.5
        for u, cond in zip(pair, ("margin", "baseline") if first else ("baseline", "margin")):
            db.update("experiment_units", u["id"], condition=cond)
            out[cond].append(u["chapter_id"])
    return out


# ------------------------------------------------------------------ withdrawal


def withdraw(db: DB, experiment_id: int, ordinary_delays: list[int] | None = None) -> dict:
    """Withdraw a registered experiment, keeping it as the record. Idempotent: run again, it
    changes nothing more (and finishes what an interrupted run left).

    - The experiment is marked withdrawn, with the time, and each chapter's study time and
      completion as they stood are kept with its unit. Its text, hash, seed and the tests taken
      by then stay: they are the record, and they count toward nothing.
    - Of each chapter's unseen tests not taken, the one an ordinary chapter has is kept (at the
      delay `stage0.sealed_delays_days` gives, +7 days by default), and takes in the questions
      of the others, which are deleted: an ordinary chapter's one test holds all its unseen
      questions. A chapter whose ordinary test was already taken keeps no other.
    - Its chapters are ordinary again: nothing assigns them an arm any more, so they are read
      with stops, practised, scheduled and in the placement quiz like any other, and generation
      just ahead writes the stops and practice a reading-only chapter never had, as the reading
      reaches it (learner/ahead.py).

    Returns what it did: {"experiment_id", "name", "status", "withdrawn_at", "chapters",
    "tests_deleted", "tests_kept", "results_kept"}."""
    from .config import get_settings

    exp = db.one("SELECT * FROM experiments WHERE id = ?", [experiment_id])
    if exp is None:
        raise LookupError(f"There is no experiment {experiment_id}.")
    if exp["status"] == "draft":
        raise ValueError("A draft is not withdrawn: delete it instead.")
    ordinary = sorted(set(ordinary_delays or get_settings().sealed_delays_days or [7]))
    deleted, kept, results = 0, [], 0
    with db.tx() as con:
        e = con.execute("SELECT * FROM experiments WHERE id = ?", [experiment_id]).fetchone()
        when = e["withdrawn_at"] or now_iso()
        units = con.execute(
            """SELECT u.id, u.chapter_id, c.study_seconds, c.study_completed_at FROM experiment_units u JOIN chapters c ON c.id = u.chapter_id
               WHERE u.experiment_id = ? ORDER BY u.pair_no, u.id""",
            [experiment_id],
        ).fetchall()
        if e["status"] != "withdrawn":
            for u in units:
                con.execute("UPDATE experiment_units SET study_seconds = ?, completed_at = ? WHERE id = ?", [u["study_seconds"] or 0.0, u["study_completed_at"], u["id"]])
            con.execute("UPDATE experiments SET status = 'withdrawn', withdrawn_at = ? WHERE id = ?", [when, experiment_id])
        for u in units:
            tests = con.execute("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days, id", [u["chapter_id"]]).fetchall()
            taken = [t for t in tests if t["taken_at"]]
            waiting = [t for t in tests if not t["taken_at"]]
            keep = []
            for d in ordinary:
                at_d = [t for t in waiting if t["delay_days"] == d]
                if at_d:
                    keep.append(at_d[0])
            if not keep and not taken and waiting:  # none at the ordinary delay: the nearest stands in
                keep = [min(waiting, key=lambda t: (abs((t["delay_days"] or 0) - ordinary[0]), t["id"]))]
            keep_ids = {t["id"] for t in keep}
            gone = [t for t in waiting if t["id"] not in keep_ids]
            if keep and gone:
                ids = jload(keep[0]["item_ids"], [])
                ids += [i for t in gone for i in jload(t["item_ids"], []) if i not in ids]
                con.execute("UPDATE sealed_tests SET item_ids = ? WHERE id = ?", [jdump(ids), keep[0]["id"]])
            for t in gone:
                con.execute("DELETE FROM sealed_tests WHERE id = ?", [t["id"]])
            deleted += len(gone)
            for t in keep:
                con.execute("UPDATE sealed_tests SET experiment_id = NULL WHERE id = ?", [t["id"]])  # an ordinary test now
                kept.append({"chapter_id": u["chapter_id"], "test_id": t["id"], "label": t["label"]})
            for t in taken:
                if parse_iso(t["taken_at"]) <= parse_iso(when):
                    con.execute("UPDATE sealed_tests SET experiment_id = ? WHERE id = ?", [experiment_id, t["id"]])
                    results += 1
    return {
        "experiment_id": experiment_id, "name": exp["name"], "status": "withdrawn", "withdrawn_at": when, "chapters": [u["chapter_id"] for u in units],
        "tests_deleted": deleted, "tests_kept": kept, "results_kept": results,
    }  # fmt: skip


# ------------------------------------------------------------------ report


def _gm(xs: list[float]) -> float:
    return math.exp(sum(math.log(x) for x in xs) / len(xs))


def bootstrap_gm(ratios: list[float], n: int = BOOT_N) -> tuple[float | None, float | None]:
    if len(ratios) < 2:
        return None, None
    rnd = random.Random(20261123)
    stats = sorted(_gm([rnd.choice(ratios) for _ in ratios]) for _ in range(n))
    return stats[int(0.025 * n)], stats[int(0.975 * n)]


def view(db: DB, exp) -> dict:
    from .api.common import sealed_test_view

    withdrawn = exp["status"] == "withdrawn"
    units = db.all(
        """SELECT u.*, c.title, c.number, c.stage0_status, c.study_seconds AS ch_seconds, c.study_completed_at AS ch_completed
           FROM experiment_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.experiment_id = ? ORDER BY u.pair_no, u.id""",
        [exp["id"]],
    )
    unit_views = []
    eff: dict[tuple[int, str], dict[int, float]] = {}
    excluded: list[str] = []
    for u in units:
        tests = db.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days, id", [u["chapter_id"]])
        if withdrawn:  # the record: what was taken before it was withdrawn (a test kept then is an ordinary one now)
            tests = [t for t in tests if t["taken_at"] and exp["withdrawn_at"] and parse_iso(t["taken_at"]) <= parse_iso(exp["withdrawn_at"])]
        tv = [{**sealed_test_view(db, t), "delay_days": t["delay_days"]} for t in tests]
        seconds = (u["study_seconds"] if u["study_seconds"] is not None else u["ch_seconds"]) if withdrawn else u["ch_seconds"]
        completed = u["completed_at"] if withdrawn else u["ch_completed"]
        hours = (seconds or 0) / 3600
        n_concepts = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [u["chapter_id"]], 0)
        e: dict[int, float] = {}
        for t in tests:
            n_items = len(jload(t["item_ids"], []))
            if t["taken_at"] and hours > 0:
                if n_items < MIN_FORM_ITEMS:
                    excluded.append(f"\"{u['title']}\" {t['label']}: only {n_items} verified sealed item(s)")
                else:
                    e[t["delay_days"]] = t["score"] / hours
        if u["condition"]:
            eff[(u["pair_no"], u["condition"])] = e
        has_units = db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ?", [u["chapter_id"]], 0) > 0
        unit_views.append(
            {
                "chapter_id": u["chapter_id"], "title": u["title"], "number": u["number"], "pair_no": u["pair_no"], "condition": u["condition"],
                "stage0_status": u["stage0_status"], "prepared": exp["status"] == "registered" and has_units and bool(tests),
                "study_seconds": round(seconds or 0, 1), "completed_at": completed,
                "n_concepts": n_concepts, "minutes_per_concept": round(hours * 60 / n_concepts, 2) if hours > 0 and n_concepts else None,
                "tests": tv, "efficiency": {str(d): round(v, 4) for d, v in e.items()},
            }
        )  # fmt: skip
    pair_nos = sorted({u["pair_no"] for u in units})
    pairs, by_delay = [], {}
    for d in DELAYS:
        ratios = []
        for p in pair_nos:
            a, b = eff.get((p, "margin"), {}).get(d), eff.get((p, "baseline"), {}).get(d)
            if a is not None and b is not None and a > 0 and b > 0:
                ratios.append(a / b)
        lo, hi = bootstrap_gm(ratios)
        by_delay[str(d)] = {"n_pairs": len(ratios), "speedup": _gm(ratios) if ratios else None, "ci_low": lo, "ci_high": hi}
    for p in pair_nos:
        row = {"pair_no": p, "speedup": {}}
        for d in DELAYS:
            a, b = eff.get((p, "margin"), {}).get(d), eff.get((p, "baseline"), {}).get(d)
            row["speedup"][str(d)] = round(a / b, 3) if a and b else None
        pairs.append(row)

    primary = by_delay[str(PRIMARY_DELAY)]
    end = parse_iso(exp["withdrawn_at"]) if withdrawn and exp["withdrawn_at"] else now()
    weeks = (end - parse_iso(exp["registered_at"])).total_seconds() / 604800 if exp["registered_at"] else None
    if exp["status"] == "draft":
        kill = {"status": "not_registered", "text": "Register the experiment to assign the chapters and start the clock."}
    elif withdrawn:
        n_taken = sum(len(u["tests"]) for u in unit_views)
        after = f", {weeks:.1f} weeks after registration" if weeks is not None else ""
        kill = {
            "status": "withdrawn",
            "text": f"Withdrawn on {(exp['withdrawn_at'] or '')[:10]}{after}. It is kept as the record: its text, hash and seed, and the "
            f"{n_taken} test{'' if n_taken == 1 else 's'} taken by then, which count toward nothing.",
        }
    elif primary["speedup"] is None:
        kill = {"status": "pending", "text": f"No pair has both +{PRIMARY_DELAY}-day tests yet."}
    elif weeks is not None and weeks < KILL_WEEKS:
        kill = {"status": "too_early", "text": f"+{PRIMARY_DELAY}-day speed-up so far: {primary['speedup']:.2f}x over {primary['n_pairs']} pair(s). The rule is read at {KILL_WEEKS} weeks; it has been {weeks:.1f}."}
    elif primary["speedup"] >= KILL_THRESHOLD:
        kill = {"status": "met", "text": f"+{PRIMARY_DELAY}-day speed-up {primary['speedup']:.2f}x is at or above {KILL_THRESHOLD}x: continue."}
    else:
        kill = {"status": "not_met", "text": f"+{PRIMARY_DELAY}-day speed-up {primary['speedup']:.2f}x is below {KILL_THRESHOLD}x after {KILL_WEEKS} weeks: strip back to the mechanics that showed gains."}
    kill.update({"threshold": KILL_THRESHOLD, "weeks": KILL_WEEKS, "weeks_elapsed": None if weeks is None else round(weeks, 1)})
    book = db.one("SELECT title FROM books WHERE id = ?", [exp["book_id"]])
    return {
        "id": exp["id"], "book_id": exp["book_id"], "book_title": book["title"] if book else "", "name": exp["name"], "status": exp["status"],
        "prereg_md": exp["prereg_md"], "prereg_sha": exp["prereg_sha"], "registered_at": exp["registered_at"], "withdrawn_at": exp["withdrawn_at"],
        "seed": exp["seed"] if exp["status"] != "draft" else None, "delays": DELAYS, "primary_delay": PRIMARY_DELAY,
        "units": unit_views, "pairs": pairs, "summary": {"by_delay": by_delay, "kill_rule": kill, "excluded": excluded},
    }  # fmt: skip


def brief(db: DB, exp) -> dict:
    """One line about an experiment, for lists."""
    book = db.one("SELECT title FROM books WHERE id = ?", [exp["book_id"]])
    n_units = db.val("SELECT COUNT(*) FROM experiment_units WHERE experiment_id = ?", [exp["id"]], 0)
    return {
        "id": exp["id"], "book_id": exp["book_id"], "book_title": book["title"] if book else "", "name": exp["name"], "status": exp["status"],
        "created_at": exp["created_at"], "registered_at": exp["registered_at"], "withdrawn_at": exp["withdrawn_at"], "n_pairs": n_units // 2,
    }  # fmt: skip


def book_view(db: DB, book_id: int) -> dict:
    """What the book's experiment page shows: the draft or running experiment, the withdrawn ones
    (newest first), and the book's chapters with whether each may join one."""
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    cur = live(db, book_id)
    past = db.all("SELECT * FROM experiments WHERE book_id = ? AND status = 'withdrawn' ORDER BY id DESC", [book_id])
    return {
        "book_id": book_id, "book_title": book["title"], "mode": book["mode"] or "study",
        "current": view(db, cur) if cur is not None else None,
        "past": [brief(db, e) for e in past],
        "chapters": chapter_choices(db, book_id, cur["id"] if cur is not None and cur["status"] == "draft" else None),
    }  # fmt: skip
