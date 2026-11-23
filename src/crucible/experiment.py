"""The self-experiment proper (design, part 2, section 6).

    draft      choose chapter-sized units in matched pairs; edit the pre-registration text
    register   the text is frozen (hash + timestamp), THEN each pair is randomised (one unit
               to Crucible, one to the textbook-only baseline) from a recorded seed, and the
               units are built with sealed forms at +1, +7 and +28 days
    report     verified-learning efficiency = sealed score / study hours, per unit and delay;
               speed-up = efficiency(Crucible) / efficiency(baseline) within each pair; the
               geometric mean over pairs with a bootstrap interval; and the kill rule

Grading is blind by construction: sealed items are numeric or multiple choice and are graded
by code that never sees a condition label.
"""

from __future__ import annotations

import math
import random

from .db import DB
from .util import jload, now, now_iso, parse_iso, sha

DELAYS = [1, 7, 28]
PRIMARY_DELAY = 28
KILL_THRESHOLD = 1.3
KILL_WEEKS = 8
BOOT_N = 5000


def prereg_template(db: DB, book_id: int, name: str, pairs: list[list[int]]) -> str:
    book = db.one("SELECT title FROM books WHERE id = ?", [book_id])
    lines = []
    for i, pair in enumerate(pairs, 1):
        titles = [db.val("SELECT title FROM chapters WHERE id = ?", [c], "?") for c in pair]
        lines.append(f"{i}. \"{titles[0]}\" and \"{titles[1]}\"")
    return f"""# Pre-registration: {name}

Book: *{book['title'] if book else ''}*. Written before any unit is assigned or studied. Once
registered, this text is frozen; its hash and time are recorded.

## Question
Does studying with Crucible give more verified learning per hour than studying the textbook
on my own?

## Hypothesis
Efficiency with Crucible is at least {KILL_THRESHOLD}x the baseline on sealed tests taken {PRIMARY_DELAY} days
after study.

## Units and pairing
{len(pairs) * 2} chapter-sized units in {len(pairs)} pairs, matched by me for difficulty and length before assignment:

{chr(10).join(lines)}

## Assignment
Within each pair, one unit is assigned to Crucible and the other to the baseline by the
app's random number generator, at registration, after this text is frozen. The seed is recorded.

## Procedure
- **Crucible units**: studied in the app (daily sessions, reviews, everything it offers).
- **Baseline units**: read the chapter, do end-of-chapter problems, self-test however I normally
  would. No AI. Time is logged with the app's timer.
- Each unit is studied until I feel ready, then marked complete. Time on a Crucible unit includes
  later reviews of its concepts.
- Sealed tests, built before study and held out from it, are taken at +1, +7 and +{PRIMARY_DELAY} days.
  They are numeric or multiple choice and graded by code, so grading is blind to condition.

## Outcomes
- **Primary**: verified-learning efficiency = sealed score at +{PRIMARY_DELAY} days / study hours.
  Speed-up = efficiency(Crucible) / efficiency(baseline) within a pair.
- Secondary: the same at +1 and +7 days; minutes per concept; how much I want to return (1-5).

## Analysis
The geometric mean of the per-pair speed-ups, with a 95% bootstrap interval over pairs. With
this few pairs only a large effect can be detected, which is the effect being claimed.

## Decision rule
If, {KILL_WEEKS} weeks after registration, the +{PRIMARY_DELAY}-day speed-up is below {KILL_THRESHOLD}x, strip the app back to the
mechanics that showed gains.

## Exclusions fixed in advance
A unit is excluded if its sealed form has fewer than 5 verified items, or if I study it outside
its assigned condition. Exclusions are listed in the report, never silently dropped.

## Known threats
Carry-over between units, my own expectations, and novelty (so the experiment runs at least
{KILL_WEEKS} weeks). I am the only participant.
"""


def validate_pairs(db: DB, book_id: int, pairs: list[list[int]], experiment_id: int | None = None) -> None:
    flat = [c for p in pairs for c in p]
    if not pairs or any(len(p) != 2 for p in pairs):
        raise ValueError("Give the units as pairs of two chapters.")
    if len(set(flat)) != len(flat):
        raise ValueError("A chapter can be in only one pair.")
    for c in flat:
        ch = db.one("SELECT * FROM chapters WHERE id = ?", [c])
        if ch is None or ch["book_id"] != book_id:
            raise ValueError(f"chapter {c} is not in this book")
        from .ingest.pdf import is_front_or_back_matter

        if is_front_or_back_matter(ch["title"]):
            raise ValueError(f"\"{ch['title']}\" is front or back matter, not a chapter to study.")
        if ch["stage0_status"] != "none" or ch["study_seconds"] or ch["study_completed_at"]:
            raise ValueError(f"\"{ch['title']}\" has already been built or studied; an experimental unit must be untouched.")
        if db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND studied_at IS NOT NULL", [c], 0):
            raise ValueError(f"\"{ch['title']}\" has concepts that were already studied.")
        other = db.one("SELECT experiment_id FROM experiment_units WHERE chapter_id = ? AND experiment_id != ?", [c, experiment_id or -1])
        if other:
            raise ValueError(f"\"{ch['title']}\" is already part of another experiment.")


def set_units(db: DB, experiment_id: int, pairs: list[list[int]]) -> None:
    with db.tx() as con:
        con.execute("DELETE FROM experiment_units WHERE experiment_id = ?", [experiment_id])
        for i, pair in enumerate(pairs, 1):
            for c in pair:
                con.execute("INSERT INTO experiment_units (experiment_id, chapter_id, pair_no) VALUES (?, ?, ?)", [experiment_id, c, i])


def create(db: DB, book_id: int, name: str, pairs: list[list[int]]) -> int:
    validate_pairs(db, book_id, pairs)
    eid = db.insert(
        "experiments", book_id=book_id, name=name.strip()[:120] or "Self-experiment", status="draft", prereg_md=prereg_template(db, book_id, name, pairs),
        seed=random.randrange(1, 2**31), created_at=now_iso(),
    )
    set_units(db, eid, pairs)
    return eid


def register(db: DB, experiment_id: int) -> dict[str, list[int]]:
    """Freeze the text, then randomise. Returns {"crucible": [chapter ids], "baseline": [...]}."""
    exp = db.one("SELECT * FROM experiments WHERE id = ?", [experiment_id])
    if exp["status"] != "draft":
        raise ValueError("This experiment is already registered.")
    units = db.all("SELECT * FROM experiment_units WHERE experiment_id = ? ORDER BY pair_no, chapter_id", [experiment_id])
    validate_pairs(db, exp["book_id"], [[u["chapter_id"] for u in units if u["pair_no"] == p] for p in sorted({u["pair_no"] for u in units})], experiment_id)
    digest = sha(exp["prereg_md"])
    registered_at = now_iso()
    db.update("experiments", experiment_id, status="registered", prereg_sha=digest, registered_at=registered_at)
    rnd = random.Random(f"{exp['seed']}-{digest}")  # the assignment depends on the frozen text: it cannot be chosen first
    out: dict[str, list[int]] = {"crucible": [], "baseline": []}
    for p in sorted({u["pair_no"] for u in units}):
        pair = [u for u in units if u["pair_no"] == p]
        first = rnd.random() < 0.5
        for u, cond in zip(pair, ("crucible", "baseline") if first else ("baseline", "crucible")):
            db.update("experiment_units", u["id"], condition=cond)
            out[cond].append(u["chapter_id"])
    return out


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
    units = db.all(
        """SELECT u.*, c.title, c.number, c.stage0_status, c.study_seconds, c.study_completed_at, c.condition AS built_as
           FROM experiment_units u JOIN chapters c ON c.id = u.chapter_id WHERE u.experiment_id = ? ORDER BY u.pair_no, u.id""",
        [exp["id"]],
    )
    from .api.common import sealed_test_view

    unit_views = []
    eff: dict[tuple[int, str], dict[int, float]] = {}
    excluded: list[str] = []
    for u in units:
        tests = db.all("SELECT * FROM sealed_tests WHERE chapter_id = ? AND kind = 'chapter' ORDER BY delay_days", [u["chapter_id"]])
        tv = [{**sealed_test_view(db, t), "delay_days": t["delay_days"]} for t in tests]
        hours = (u["study_seconds"] or 0) / 3600
        n_concepts = db.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [u["chapter_id"]], 0)
        e: dict[int, float] = {}
        for t in tests:
            n_items = len(jload(t["item_ids"], []))
            if t["taken_at"] and hours > 0:
                if n_items < 5:
                    excluded.append(f"\"{u['title']}\" {t['label']}: only {n_items} verified sealed item(s)")
                else:
                    e[t["delay_days"]] = t["score"] / hours
        if u["condition"]:
            eff[(u["pair_no"], u["condition"])] = e
        unit_views.append(
            {
                "chapter_id": u["chapter_id"], "title": u["title"], "number": u["number"], "pair_no": u["pair_no"], "condition": u["condition"],
                "stage0_status": u["stage0_status"], "study_seconds": round(u["study_seconds"] or 0, 1), "completed_at": u["study_completed_at"],
                "n_concepts": n_concepts, "minutes_per_concept": round(hours * 60 / n_concepts, 2) if hours > 0 and n_concepts else None,
                "tests": tv, "efficiency": {str(d): round(v, 4) for d, v in e.items()},
            }
        )
    pair_nos = sorted({u["pair_no"] for u in units})
    pairs, by_delay = [], {}
    for d in DELAYS:
        ratios = []
        for p in pair_nos:
            a, b = eff.get((p, "crucible"), {}).get(d), eff.get((p, "baseline"), {}).get(d)
            if a is not None and b is not None and a > 0 and b > 0:
                ratios.append(a / b)
        lo, hi = bootstrap_gm(ratios)
        by_delay[str(d)] = {"n_pairs": len(ratios), "speedup": _gm(ratios) if ratios else None, "ci_low": lo, "ci_high": hi}
    for p in pair_nos:
        row = {"pair_no": p, "speedup": {}}
        for d in DELAYS:
            a, b = eff.get((p, "crucible"), {}).get(d), eff.get((p, "baseline"), {}).get(d)
            row["speedup"][str(d)] = round(a / b, 3) if a and b else None
        pairs.append(row)

    primary = by_delay[str(PRIMARY_DELAY)]
    weeks = (now() - parse_iso(exp["registered_at"])).total_seconds() / 604800 if exp["registered_at"] else None
    if exp["status"] == "draft":
        kill = {"status": "not_registered", "text": "Register the experiment to assign the units and start the clock."}
    elif primary["speedup"] is None:
        kill = {"status": "pending", "text": f"No pair has both +{PRIMARY_DELAY}-day tests yet."}
    elif weeks is not None and weeks < KILL_WEEKS:
        kill = {"status": "too_early", "text": f"+{PRIMARY_DELAY}-day speed-up so far: {primary['speedup']:.2f}x over {primary['n_pairs']} pair(s). The rule is read at {KILL_WEEKS} weeks; it has been {weeks:.1f}."}
    elif primary["speedup"] >= KILL_THRESHOLD:
        kill = {"status": "met", "text": f"+{PRIMARY_DELAY}-day speed-up {primary['speedup']:.2f}x is at or above {KILL_THRESHOLD}x: continue."}
    else:
        kill = {"status": "not_met", "text": f"+{PRIMARY_DELAY}-day speed-up {primary['speedup']:.2f}x is below {KILL_THRESHOLD}x after {KILL_WEEKS} weeks: strip back to the mechanics that showed gains."}
    kill.update({"threshold": KILL_THRESHOLD, "weeks": KILL_WEEKS, "weeks_elapsed": None if weeks is None else round(weeks, 1)})
    return {
        "id": exp["id"], "book_id": exp["book_id"], "name": exp["name"], "status": exp["status"], "prereg_md": exp["prereg_md"], "prereg_sha": exp["prereg_sha"],
        "registered_at": exp["registered_at"], "seed": exp["seed"] if exp["status"] != "draft" else None, "delays": DELAYS, "primary_delay": PRIMARY_DELAY,
        "units": unit_views, "pairs": pairs, "summary": {"by_delay": by_delay, "kill_rule": kill, "excluded": excluded},
    }
