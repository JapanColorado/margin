"""The learner model: what Margin believes about each knowledge component.

Three things are tracked per node, deliberately kept apart:

  mastery   P(the learner has this component). Bayesian knowledge tracing with a difficulty
            per item: each graded answer is evidence, and each piece of feedback is a chance
            to have learned. It answers "have they got it?" and never decays by itself.
  memory    FSRS stability / difficulty for the node's whole problem family. Every surface
            variant counts as a review of the same family, so spacing becomes spaced
            problem-solving and no card is ever repeated. It answers "could they retrieve
            it today?" (retrievability), and when the next review is due.
  transfer  successes on sealed far-transfer items (and missions, in older logs): "do they
            recognise it in disguise?".

Alongside sit a calibration tally (stated confidence against outcomes) and an error-type
history, which is simply the event log. Every graded interaction goes through `record()`,
which also stores what the model predicted beforehand, so the model itself can be checked
(retention curves, calibration of predicted recall).

Sealed tests are measurement only: their outcomes are logged and can mark a node "transfer
verified", but they never move mastery or the review schedule. The app does not train on its
held-out tests, not even by reacting to their results.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any

from fsrs import Card, Rating, Scheduler, State

from ..config import get_settings
from ..db import DB, current_db
from ..grading import graph_n_options
from ..util import jload, parse_iso
from ..util import now as _now

# ------------------------------------------------------------------ constants

PRIOR_DEFAULT = 0.10  # a node nothing is known about
# Belief is capped below certainty on purpose. Knowledge tracing has no forgetting, so an
# uncapped estimate would shrug off a failed review; with this cap one lapse takes a node out
# of "mastered" (to about 0.85) and a second takes it out of "learned".
P_MIN, P_MAX = 0.01, 0.98

LEARNED = 0.80  # enough to build on: prerequisites at this level open the next node
# ... unless the only evidence is the placement quiz: then only its "known" (diagnostic.model.CLEARED)
# counts as learned, and a concept it placed from 0.5 up to that gets the two-question check
# (the scheduler's "prove" pair) before it is skipped and anything built on it opens.
PLACED_LEARNED = 0.90
MASTERY_P = 0.95  # the design's mastery rule, with ...
SPACING = timedelta(hours=24)  # ... two correct answers on distinct surfaces this far apart
TRANSFER_DELAY = timedelta(days=7)

SLIP = 0.10
GUESS_NUMERIC = 0.04
GUESS_FREE = 0.10
CONF_GUESS_SCALE = {1: 1.6, 2: 1.0, 3: 0.5}
PASS_SCORE = 0.6  # a model-graded free-text answer counts as correct from here

# P(outcome | has the component), P(outcome | lacks it) for a pre-instruction prediction: the
# cold guess that opened a concept before the Reader. Nothing records source `predict` any more,
# nor `try`, `presleep`, `micro`, `oral` or `capstone` below (those features are gone); they stay so
# that histories from before replay as they were recorded.
# The scenario is built so that the intuitive answer is wrong: a miss is the expected outcome
# for someone who lacks the component and still fairly common for someone who has it.
PREDICT_LIK = {"hit": (0.50, 0.04), "near": (0.20, 0.12), "miss": (0.30, 0.84)}

# Chance that an episode with feedback teaches the component to someone who lacked it. Sources
# no longer written (predict, try, presleep, micro, mission, apprentice, oral, capstone) stay here
# and in the sets below so that older logs replay as they did.
TRANSIT = {
    "predict": 0.25,  # the prediction is followed by the collision and the instruction
    "read": 0.15,  # a question answered while reading the book's own text (a stop of the Reader)
    "try": 0.10,  # a simulation predicted and run after its passage has been read
    "practice": 0.12,
    "review": 0.08,
    "recall": 0.08,
    "presleep": 0.08,
    "micro": 0.05,
    "mission": 0.08,
    "apprentice": 0.10,
    "oral": 0.08,
    "capstone": 0.10,
}
# Sources that are retrievals of the node's problem family (they move the memory model).
MEMORY_SOURCES = {"practice", "review", "recall", "presleep", "micro", "mission", "oral"}
# Sources whose correct answers count toward "two distinct surfaces, 24 h apart".
SURFACE_SOURCES = {"practice", "review", "recall", "presleep", "mission", "oral"}
MEASUREMENT_ONLY = {"sealed"}
# The learner's own word that the placement quiz was wrong about a concept (`mark_unknown`).
UNKNOWN = "unknown"

IMPLICIT_BASE = 0.5  # share of a review credited to a direct prerequisite, times edge confidence
IMPLICIT_DEPTH = 2
IMPLICIT_MIN = 0.12
CLEARED_STABILITY_DAYS = 21.0  # a node cleared by the diagnostic is checked again about this late

DEFAULT_PARAMETERS: tuple[float, ...] = tuple(float(w) for w in Scheduler(enable_fuzzing=False).parameters)


# ------------------------------------------------------------------ memory (FSRS)

# The FSRS parameters in use: py-fsrs's defaults, or ones fitted to this learner's own reviews
# (learner/fit.py), stored in the kv table as {"parameters": [21 floats], "fitted_at", "reviews",
# "nodes"}. They are read through a short cache, since the forgetting curve is evaluated for
# every node on most requests; a fit or reset in this process clears it at once, one in another
# process (`margin fit` while the server runs) is picked up within PARAMETERS_TTL seconds.
PARAMETERS_KEY = "fsrs_parameters"
PARAMETERS_TTL = 5.0
_parameters_cache: dict[str, tuple[float, tuple[float, ...]]] = {}


def valid_parameters(weights: Any) -> tuple[float, ...]:
    """FSRS-6's 21 weights as floats; ValueError if they are not 21 or out of py-fsrs's bounds."""
    w = tuple(float(x) for x in weights)
    if len(w) != len(DEFAULT_PARAMETERS):
        raise ValueError(f"expected {len(DEFAULT_PARAMETERS)} FSRS parameters, got {len(w)}")
    Scheduler(parameters=w)  # raises when out of bounds
    return w


def fitted_parameters(db: DB) -> dict | None:
    """The stored fit, or None while the defaults are in use (or the stored record is unusable)."""
    rec = db.kv_get(PARAMETERS_KEY)
    if not isinstance(rec, dict):
        return None
    try:
        return {**rec, "parameters": list(valid_parameters(rec.get("parameters") or ()))}
    except (TypeError, ValueError):
        return None


def parameters(db: DB | None = None) -> tuple[float, ...]:
    """The FSRS parameters every memory computation uses. Without a database open (a pure
    calculation, as in some tests) they are the defaults."""
    db = db or current_db()
    if db is None:
        return DEFAULT_PARAMETERS
    t = time.monotonic()
    hit = _parameters_cache.get(db.path)
    if hit is not None and hit[0] > t:
        return hit[1]
    rec = fitted_parameters(db)
    w = tuple(rec["parameters"]) if rec else DEFAULT_PARAMETERS
    _parameters_cache[db.path] = (t + PARAMETERS_TTL, w)
    return w


def use_parameters(db: DB, record: dict | None) -> None:
    """Store a fit (None: back to the defaults). Stored state was computed with the old
    parameters, so callers replay the history afterwards (learner/fit.py does)."""
    if record is None:
        db.run("DELETE FROM kv WHERE key = ?", [PARAMETERS_KEY])
    else:
        db.kv_set(PARAMETERS_KEY, {**record, "parameters": list(valid_parameters(record["parameters"]))})
    _parameters_cache.pop(db.path, None)


def first_stability() -> float:
    """Stability after a first "Good" review."""
    return float(parameters()[2])


@lru_cache(maxsize=8)
def _scheduler(target: float, weights: tuple[float, ...]) -> Scheduler:
    return Scheduler(parameters=weights, desired_retention=target, learning_steps=(), relearning_steps=(), enable_fuzzing=False)


def _curve(weights: tuple[float, ...] | None) -> tuple[float, float]:
    """(decay, factor) of the FSRS-6 forgetting curve; the decay is parameter 20."""
    decay = -(weights or parameters())[20]
    return decay, 0.9 ** (1 / decay) - 1


def retrievability(stability: float | None, elapsed_days: float, weights: tuple[float, ...] | None = None) -> float | None:
    """Probability of recalling the family after `elapsed_days` (FSRS-6 forgetting curve)."""
    if stability is None or stability <= 0:
        return None
    decay, factor = _curve(weights)
    return float((1 + factor * max(0.0, elapsed_days) / stability) ** decay)


def interval_days(stability: float, target: float, weights: tuple[float, ...] | None = None) -> float:
    """Days until retrievability falls to `target`."""
    decay, factor = _curve(weights)
    return float(stability / factor * (target ** (1 / decay) - 1))


def rating_for(correct: bool, confidence: int | None, latency_ms: int | None, typical_ms: float | None) -> Rating:
    """Turn one graded answer into an FSRS rating. Wrong is a lapse. A right answer is Good,
    Hard when it was hesitant (low confidence, or much slower than this learner's usual), and
    Easy only when it was both certain and quick."""
    if not correct:
        return Rating.Again
    slow = bool(latency_ms and typical_ms and latency_ms > 2.5 * typical_ms)
    quick = bool(latency_ms and typical_ms and latency_ms <= 0.6 * typical_ms)
    if confidence == 1 or slow:
        return Rating.Hard
    if confidence == 3 and quick:
        return Rating.Easy
    return Rating.Good


def _card(stability: float | None, difficulty: float | None, last: datetime | None) -> Card:
    if stability is None or last is None:
        return Card(card_id=1)
    return Card(card_id=1, state=State.Review, step=None, stability=stability, difficulty=difficulty, due=last, last_review=last)


def review(stability: float | None, difficulty: float | None, last: datetime | None, rating: Rating, when: datetime, target: float) -> tuple[float, float, datetime]:
    """(stability, difficulty, due) after one review."""
    card, _ = _scheduler(round(target, 4), parameters()).review_card(_card(stability, difficulty, last), rating, when)
    return float(card.stability), float(card.difficulty), card.due


# ------------------------------------------------------------------ mastery (BKT)


def item_difficulty(item: Any | None) -> float:
    """Difficulty on a logit-like scale: 0 is typical, +1 clearly harder, -1 clearly easier."""
    if item is None:
        return 0.0
    try:
        d = item["difficulty"]
    except (KeyError, IndexError):
        d = None
    if d is not None:
        return float(d)
    return 0.8 if item["source"] == "far_transfer" else 0.0


def n_options(item: Any | None) -> int:
    if item is None or item["kind"] not in ("choice", "graph"):
        return 0
    if item["kind"] == "graph":  # answered on a figure: a guesser picks among its marks
        return graph_n_options(jload(item["payload"], {}))
    return len(jload(item["payload"], {}).get("options_md") or []) or 4


def emission(kind: str, n_opts: int, difficulty: float, correct: bool, confidence: int | None) -> tuple[float, float]:
    """(P(answer | has the component), P(answer | lacks it)) for a graded item."""
    slip = min(0.40, max(0.03, SLIP * math.exp(0.5 * difficulty)))
    if kind in ("choice", "graph"):
        guess = 1.0 / max(2, n_opts or 4)
    elif kind == "free":
        guess = GUESS_FREE
    else:
        guess = GUESS_NUMERIC
    if correct:
        return 1 - slip, min(0.6, guess * CONF_GUESS_SCALE.get(confidence or 2, 1.0))
    return slip, 1 - guess


def bayes(p: float, lik_m: float, lik_u: float) -> float:
    num = p * lik_m
    den = num + (1 - p) * lik_u
    return p if den <= 0 else num / den


def clip(p: float) -> float:
    return min(P_MAX, max(P_MIN, p))


def success_probability(p: float, recall: float | None, kind: str, n_opts: int, difficulty: float) -> float:
    """Predicted chance of a correct answer now: knows it AND retrieves it, else guesses."""
    lik_m, lik_u = emission(kind, n_opts, difficulty, True, 2)
    known = p * (recall if recall is not None else 1.0)
    return known * lik_m + (1 - known) * lik_u


# ------------------------------------------------------------------ state


@dataclass
class State_:
    node_id: int
    book_id: int
    p: float
    stability: float | None = None
    difficulty: float | None = None
    last_review_at: datetime | None = None
    due_at: datetime | None = None
    reps: int = 0
    lapses: int = 0
    spaced_ok: bool = False
    mastered_at: str | None = None
    transfer_n: int = 0
    transfer_k: float = 0.0
    transfer_verified_at: str | None = None
    calib_n: int = 0
    calib_conf: float = 0.0
    calib_hit: float = 0.0
    first_studied_at: str | None = None
    exists: bool = False
    # Mastery came from the placement quiz alone: no study evidence since (sealed results do
    # not count either way). Folded from the event log like everything else (`_apply`).
    placed: bool = False

    def recall(self, when: datetime) -> float | None:
        if self.stability is None or self.last_review_at is None:
            return None
        return retrievability(self.stability, (when - self.last_review_at).total_seconds() / 86400)

    @property
    def mastered(self) -> bool:
        return self.p >= MASTERY_P and self.spaced_ok

    @property
    def learned(self) -> bool:
        return self.p >= (PLACED_LEARNED if self.placed else LEARNED)


def _from_row(r) -> State_:
    return State_(
        node_id=r["node_id"], book_id=r["book_id"], p=r["p_mastery"], stability=r["stability"], difficulty=r["difficulty"],
        last_review_at=parse_iso(r["last_review_at"]) if r["last_review_at"] else None,
        due_at=parse_iso(r["due_at"]) if r["due_at"] else None,
        reps=r["reps"], lapses=r["lapses"], spaced_ok=bool(r["spaced_ok"]), mastered_at=r["mastered_at"],
        transfer_n=r["transfer_n"], transfer_k=r["transfer_k"], transfer_verified_at=r["transfer_verified_at"],
        calib_n=r["calib_n"], calib_conf=r["calib_conf"], calib_hit=r["calib_hit"], first_studied_at=r["first_studied_at"], exists=True,
    )


def initial_p(db: DB, node) -> float:
    """Where belief starts for a node with no state: the diagnostic's estimate if there is
    one, else a low flat prior."""
    if node["p_mastery"] is not None:
        return clip(float(node["p_mastery"]))
    return PRIOR_DEFAULT


def get_state(db: DB, node_id: int) -> State_:
    r = db.one("SELECT * FROM learner_state WHERE node_id = ?", [node_id])
    node = db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
    # nodes.mastery_source is the source of the last evidence that moved mastery (see _save).
    placed = node["mastery_source"] == "diagnostic"
    if r is not None:
        st = _from_row(r)
        st.placed = placed
        return st
    return State_(node_id=node_id, book_id=node["book_id"], p=initial_p(db, node), placed=placed and node["p_mastery"] is not None)


def states_for_book(db: DB, book_id: int) -> dict[int, State_]:
    """State for every active node of a book (default state where none is stored)."""
    stored = {r["node_id"]: _from_row(r) for r in db.all("SELECT * FROM learner_state WHERE book_id = ?", [book_id])}
    out: dict[int, State_] = {}
    for n in db.all("SELECT id, book_id, p_mastery, mastery_source FROM nodes WHERE book_id = ? AND status = 'active'", [book_id]):
        placed = n["mastery_source"] == "diagnostic"
        if n["id"] in stored:
            out[n["id"]] = stored[n["id"]]
            out[n["id"]].placed = placed
        elif n["p_mastery"] is not None:
            out[n["id"]] = State_(n["id"], book_id, clip(float(n["p_mastery"])), placed=placed)
        else:
            out[n["id"]] = State_(n["id"], book_id, PRIOR_DEFAULT)
    return out


def _save(db: DB, st: State_, when: datetime, source: str) -> None:
    iso = lambda d: d.isoformat(timespec="seconds") if d else None  # noqa: E731
    db.run(
        """INSERT INTO learner_state (node_id, book_id, p_mastery, stability, difficulty, last_review_at, due_at, reps, lapses, spaced_ok,
                                      mastered_at, transfer_n, transfer_k, transfer_verified_at, calib_n, calib_conf, calib_hit,
                                      first_studied_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET p_mastery = excluded.p_mastery, stability = excluded.stability,
               difficulty = excluded.difficulty, last_review_at = excluded.last_review_at, due_at = excluded.due_at,
               reps = excluded.reps, lapses = excluded.lapses, spaced_ok = excluded.spaced_ok, mastered_at = excluded.mastered_at,
               transfer_n = excluded.transfer_n, transfer_k = excluded.transfer_k, transfer_verified_at = excluded.transfer_verified_at,
               calib_n = excluded.calib_n, calib_conf = excluded.calib_conf, calib_hit = excluded.calib_hit,
               first_studied_at = excluded.first_studied_at, updated_at = excluded.updated_at""",
        [
            st.node_id, st.book_id, round(st.p, 5), st.stability, st.difficulty, iso(st.last_review_at), iso(st.due_at), st.reps, st.lapses,
            int(st.spaced_ok), st.mastered_at, st.transfer_n, st.transfer_k, st.transfer_verified_at, st.calib_n, st.calib_conf, st.calib_hit,
            st.first_studied_at, when.isoformat(timespec="seconds"),
        ],
    )
    db.run("UPDATE nodes SET p_mastery = ?, mastery_source = ? WHERE id = ?", [round(st.p, 4), source, st.node_id])


def typical_latency_ms(db: DB) -> float | None:
    """This learner's median time on a correctly answered item (the yardstick for 'quick')."""
    rows = db.all("SELECT latency_ms FROM attempts WHERE correct = 1 AND latency_ms > 0 AND phase = 'answer' ORDER BY id DESC LIMIT 60")
    vals = sorted(r["latency_ms"] for r in rows)
    return float(vals[len(vals) // 2]) if len(vals) >= 5 else None


def confidence_probability(confidence: int | None) -> float | None:
    if confidence not in (1, 2, 3):
        return None
    return get_settings().calibration_levels[confidence - 1]


# ------------------------------------------------------------------ recording evidence

SURFACE_SQL = "('practice', 'review', 'recall', 'presleep', 'mission', 'oral')"


def _apply(st: State_, ev: dict, target: float, earlier_surface) -> None:
    """Fold one event into a state, in place. `ev` carries everything the update depends on,
    so the same function serves live recording and replay (`rebuild_node`).
    `earlier_surface(item_id, before)` says whether a correct answer on a different surface
    exists at or before `before`."""
    when: datetime = ev["when"]
    source, ok = ev["source"], ev["ok"]
    iso = when.isoformat(timespec="seconds")

    if source == "diagnostic":
        st.placed = True
        st.p = clip(ev["p_after"])
        from ..diagnostic.model import CLEARED

        if st.p >= CLEARED and st.stability is None:
            st.stability, st.difficulty = CLEARED_STABILITY_DAYS, 5.0
            st.last_review_at = when
            st.due_at = when + timedelta(days=interval_days(CLEARED_STABILITY_DAYS, target))
        return

    if source == UNKNOWN:
        # The learner says they do not have this one: back to a node nothing is known about, with
        # no memory, so the scheduler teaches it as a new concept instead of reviewing it.
        st.placed = False
        st.p = PRIOR_DEFAULT
        st.stability = st.difficulty = st.last_review_at = st.due_at = None
        return

    if source not in MEASUREMENT_ONLY:
        st.placed = False  # study evidence: the placement quiz is no longer all there is
    if source == "implicit":
        c = ev["credit"]
        if st.stability is None or st.last_review_at is None:
            return
        s_good, _d, _due = review(st.stability, st.difficulty, st.last_review_at, Rating.Good, when, target)
        st.stability = st.stability + c * (s_good - st.stability)
        st.last_review_at = st.last_review_at + c * (when - st.last_review_at)
        st.due_at = st.last_review_at + timedelta(days=max(1.0, interval_days(st.stability, target)))
        st.p = clip(bayes(st.p, 1.0, 1.0 - 0.5 * c))  # mild: B was solved, so A was probably available
        return

    repeat = bool(ev.get("repeat"))
    if source not in MEASUREMENT_ONLY:
        # --- mastery
        if source == "predict":
            lik = PREDICT_LIK.get(ev.get("verdict") or ("hit" if ok else "miss"), PREDICT_LIK["miss"])
        else:
            lik = emission(ev["kind"], ev["n_opts"], ev["diff"], ok, ev.get("confidence"))
            if repeat and ok:  # a remembered answer to a seen surface says little
                lik = (lik[0], min(0.6, max(lik[1], 0.5)))
        p = bayes(st.p, *lik)
        st.p = clip(p + (1 - p) * TRANSIT.get(source, 0.0))

        # --- memory
        if source in MEMORY_SOURCES and not repeat and ev.get("rating"):
            had_memory = st.stability is not None
            st.stability, st.difficulty, st.due_at = review(st.stability, st.difficulty, st.last_review_at, Rating(ev["rating"]), when, target)
            st.last_review_at = when
            st.reps += 1
            if not ok and had_memory:
                st.lapses += 1

        # --- mastery rule: two correct answers on distinct surfaces at least 24 h apart
        if ok and not repeat and source in SURFACE_SOURCES and not st.spaced_ok and ev.get("item_id") is not None:
            st.spaced_ok = bool(earlier_surface(ev["item_id"], when - SPACING))
        if st.mastered and st.mastered_at is None:
            st.mastered_at = iso

        # --- calibration tally (graded answers only; predictions are meant to be missed)
        cp = confidence_probability(ev.get("confidence"))
        if cp is not None and source != "predict":
            st.calib_n += 1
            st.calib_conf += cp
            st.calib_hit += 1.0 if ok else 0.0

        if st.first_studied_at is None and source in ("predict", "practice", "read", "try"):
            st.first_studied_at = iso

    # --- transfer
    if ev.get("transfer"):
        st.transfer_n += 1
        st.transfer_k += 1.0 if ok else 0.0
        if ev.get("far_sealed") and ok and st.transfer_verified_at is None and st.first_studied_at:
            if when - parse_iso(st.first_studied_at) >= TRANSFER_DELAY:
                st.transfer_verified_at = iso


def _earlier_surface_db(db: DB, node_id: int):
    def f(item_id: int, before: datetime) -> bool:
        return (
            db.one(
                f"""SELECT 1 FROM learner_events WHERE node_id = ? AND credit >= 1 AND repeat = 0 AND correct >= ? AND item_id IS NOT NULL
                    AND item_id != ? AND source IN {SURFACE_SQL} AND ts <= ? LIMIT 1""",
                [node_id, PASS_SCORE, item_id, before.isoformat(timespec="seconds")],
            )
            is not None
        )

    return f


def record(
    db: DB,
    node_id: int | None,
    *,
    source: str,
    correct: float | bool | None,
    item: Any | None = None,
    attempt_id: int | None = None,
    session_id: int | None = None,
    confidence: int | None = None,
    latency_ms: int | None = None,
    verdict: str | None = None,
    error_type: str | None = None,
    transfer: bool = False,
    repeat: bool = False,
    kind: str | None = None,
    when: datetime | None = None,
) -> dict | None:
    """Fold one piece of evidence into the model. Returns a small summary for the UI, or None
    when there is nothing to update (no node, or an ungraded answer).

    `correct` is True/False or a score in [0, 1]; `verdict` (hit/near/miss) is used for
    pre-instruction predictions; `transfer` marks evidence of recognising the idea in disguise;
    `repeat` marks a surface the learner has seen before (it counts for less)."""
    if node_id is None or (correct is None and verdict is None):
        return None
    node = db.one("SELECT id, book_id, status, name FROM nodes WHERE id = ?", [node_id])
    if node is None or node["status"] != "active":
        return None
    when = when or _now()
    target = get_settings().target_retention
    st = get_state(db, node_id)
    score = (1.0 if verdict == "hit" else 0.0) if correct is None else float(correct)
    ok = score >= (0.5 if isinstance(correct, bool) or correct is None else PASS_SCORE)
    # `kind` overrides the item's own kind when the task was not "answer this item" (arguing
    # with the apprentice, removed, about a numeric problem was graded like free text).
    kind = kind or (item["kind"] if item is not None else "free")
    n_opts, diff = (n_options(item) if kind in ("choice", "graph") else 0), item_difficulty(item)

    p_before, s_before = st.p, st.stability
    recall_before = st.recall(when)
    elapsed = (when - st.last_review_at).total_seconds() / 86400 if st.last_review_at else None
    success_pred = success_probability(st.p, recall_before, kind, n_opts, diff) if source != "predict" else None
    if error_type is None and not ok and source != "predict":
        error_type = "confident_miss" if confidence == 3 else "wrong"
    rating = None
    if source in MEMORY_SOURCES and not repeat:
        rating = int(rating_for(ok, confidence, latency_ms, typical_latency_ms(db)))
    far_sealed = source == "sealed" and item is not None and item["source"] == "far_transfer"
    ev = {
        "when": when, "source": source, "ok": ok, "verdict": verdict, "kind": kind, "n_opts": n_opts, "diff": diff, "confidence": confidence,
        "rating": rating, "repeat": repeat, "transfer": transfer, "far_sealed": far_sealed, "item_id": item["id"] if item is not None else None,
    }
    was_mastered = st.mastered
    _apply(st, ev, target, _earlier_surface_db(db, node_id))
    measurement = source in MEASUREMENT_ONLY
    _save(db, st, when, (db.val("SELECT mastery_source FROM nodes WHERE id = ?", [node_id]) or "study") if measurement else "study")
    db.insert(
        "learner_events",
        node_id=node_id, book_id=st.book_id, item_id=ev["item_id"], attempt_id=attempt_id, session_id=session_id, ts=when.isoformat(timespec="seconds"),
        source=source, correct=score, credit=1.0, confidence=confidence, latency_ms=latency_ms, error_type=error_type, verdict=verdict, kind=kind,
        n_opts=n_opts, diff=diff, rating=rating, repeat=int(repeat), transfer=int(transfer), far_sealed=int(far_sealed),
        p_before=round(p_before, 5), p_after=round(st.p, 5), recall_pred=recall_before, success_pred=success_pred, elapsed_days=elapsed,
        s_before=s_before, s_after=st.stability,
    )
    if ok and not measurement and not repeat and source in SURFACE_SOURCES:
        _credit_prerequisites(db, node_id, when, session_id, target)
    return {
        "node_id": node_id,
        "node_name": node["name"],
        "p_before": round(p_before, 4),
        "p_mastery": round(st.p, 4),
        "learned": st.learned,
        "mastered": st.mastered,
        "newly_mastered": st.mastered and not was_mastered,
        "recall_before": None if recall_before is None else round(recall_before, 4),
        "due_at": st.due_at.isoformat(timespec="seconds") if st.due_at else None,
        "stability_days": None if st.stability is None else round(st.stability, 2),
    }


def _credit_prerequisites(db: DB, node_id: int, when: datetime, session_id: int | None, target: float) -> None:
    """Implicit repetition: solving a problem on B also exercises what B is built on, so each
    prerequisite gets part of a review, in proportion to how strongly B depends on it (the
    edge's confidence stands in for "how much of A it exercises"), fading with distance."""
    credits: dict[int, float] = {}
    level = {node_id: 1.0}
    for _depth in range(IMPLICIT_DEPTH):
        nxt: dict[int, float] = {}
        for nid, weight in level.items():
            for e in db.all("SELECT src, confidence FROM edges WHERE dst = ? AND type = 'prerequisite' AND status = 'active'", [nid]):
                c = weight * IMPLICIT_BASE * float(e["confidence"] or 0.7)
                if c >= IMPLICIT_MIN and c > credits.get(e["src"], 0.0) and e["src"] != node_id:
                    credits[e["src"]] = c
                    nxt[e["src"]] = c
        level = nxt
    for pid, c in credits.items():
        r = db.one("SELECT * FROM learner_state WHERE node_id = ?", [pid])
        if r is None or r["stability"] is None or r["last_review_at"] is None:
            continue  # nothing to refresh: it has never been retrieved directly
        st = _from_row(r)
        recall_before, p_before, s_before = st.recall(when), st.p, st.stability
        _apply(st, {"when": when, "source": "implicit", "ok": True, "credit": c}, target, lambda *_: False)
        _save(db, st, when, "study")
        db.insert(
            "learner_events",
            node_id=pid, book_id=st.book_id, session_id=session_id, ts=when.isoformat(timespec="seconds"), source="implicit", correct=1.0,
            credit=round(c, 3), p_before=round(p_before, 5), p_after=round(st.p, 5), recall_pred=recall_before, s_before=s_before, s_after=st.stability,
        )


def replay_rating(r) -> int | None:
    """The FSRS rating a replay applies for one `learner_events` row, or None when the event is
    not a full review of the node's problem family (not a memory source, a repeated surface, or
    no rating: sealed tests, predictions, implicit credit, the diagnostic). The rating was fixed
    when the answer was given; only a flipped outcome changes it."""
    if r["source"] not in MEMORY_SOURCES or r["repeat"] or not r["rating"]:
        return None
    ok = r["correct"] is not None and r["correct"] >= PASS_SCORE
    return int(Rating.Again) if not ok else (r["rating"] if r["rating"] != int(Rating.Again) else int(Rating.Good))


def _event_time(ts: str) -> datetime:
    t = parse_iso(ts)
    return t if t.tzinfo is not None else t.replace(tzinfo=timezone.utc)


def rebuild_node(db: DB, node_id: int, refresh: set[int] | frozenset[int] = frozenset()) -> State_:
    """Recompute a node's state by replaying its event log in time order. Used when a grade is
    corrected after the fact, and when evidence older than the node's last arrives (an answer given
    offline and synced late); it is also the way to apply changed settings to existing history.
    Events in `refresh` (just recorded out of order) also get the state before them written back
    (p_before, s_before, recall_pred, success_pred, elapsed_days), as if recorded in place."""
    node = db.one("SELECT * FROM nodes WHERE id = ?", [node_id])
    target = get_settings().target_retention
    first = db.one("SELECT p_before FROM learner_events WHERE node_id = ? ORDER BY id LIMIT 1", [node_id])
    start = first["p_before"] if first and first["p_before"] is not None else PRIOR_DEFAULT
    st = State_(node_id=node_id, book_id=node["book_id"], p=clip(float(start)))
    surface: list[tuple[datetime, int]] = []
    updates: list[tuple] = []
    befores: list[tuple] = []
    last_source = "study"
    rows = db.all("SELECT * FROM learner_events WHERE node_id = ? ORDER BY id", [node_id])
    rows.sort(key=lambda r: (_event_time(r["ts"]), r["id"]))
    for r in rows:
        when = _event_time(r["ts"])
        score = r["correct"]
        ok = score is not None and score >= PASS_SCORE
        ev = {
            "when": when, "source": r["source"], "ok": ok, "verdict": r["verdict"], "kind": r["kind"] or "numeric", "n_opts": r["n_opts"] or 0,
            "diff": r["diff"] or 0.0, "confidence": r["confidence"], "rating": r["rating"], "repeat": bool(r["repeat"]), "transfer": bool(r["transfer"]),
            "far_sealed": bool(r["far_sealed"]), "item_id": r["item_id"], "credit": r["credit"], "p_after": r["p_after"],
        }
        if r["source"] in MEMORY_SOURCES and not ev["repeat"] and r["rating"]:
            ev["rating"] = replay_rating(r)
        if r["id"] in refresh:
            recall = st.recall(when)
            elapsed = (when - st.last_review_at).total_seconds() / 86400 if st.last_review_at else None
            success = success_probability(st.p, recall, ev["kind"], ev["n_opts"], ev["diff"]) if r["source"] not in ("predict", "implicit") else None
            befores.append((round(st.p, 5), st.stability, recall, success, elapsed, r["id"]))
        _apply(st, ev, target, lambda item_id, before: any(t <= before and i != item_id for t, i in surface))
        if ok and not ev["repeat"] and r["source"] in SURFACE_SOURCES and r["item_id"] is not None and r["credit"] >= 1:
            surface.append((when, r["item_id"]))
        if r["source"] == "diagnostic":
            last_source = "diagnostic"
        elif r["source"] not in MEASUREMENT_ONLY:
            last_source = "study"
        updates.append((round(st.p, 5), st.stability, ev["rating"], r["id"]))
    with db.tx() as con:  # one transaction: replaying every node after a fit writes every event
        con.executemany("UPDATE learner_events SET p_after = ?, s_after = ?, rating = ? WHERE id = ?", updates)
        con.executemany("UPDATE learner_events SET p_before = ?, s_before = ?, recall_pred = ?, success_pred = ?, elapsed_days = ? WHERE id = ?", befores)
    st.exists = True
    _save(db, st, _now(), last_source)
    return st


# ------------------------------------------------------------------ evidence from elsewhere


def apply_diagnostic(db: DB, book_id: int, marginals: dict[int, float], when: datetime | None = None) -> None:
    """Take over the diagnostic's estimates for nodes the learner has not studied. A node it
    cleared enters the review rotation with a provisional memory, so the claim gets checked."""
    when = when or _now()
    # A concept the learner marked as not known counts as studied here: their word outranks the quiz.
    studied = {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM learner_events WHERE book_id = ? AND source NOT IN ('diagnostic', 'prior', 'sealed')", [book_id])}
    target = get_settings().target_retention
    for nid, p in marginals.items():
        if nid in studied:
            continue
        st = get_state(db, nid)
        p_before = st.p
        _apply(st, {"when": when, "source": "diagnostic", "ok": True, "p_after": float(p)}, target, lambda *_: False)
        _save(db, st, when, "diagnostic")
        db.insert(
            "learner_events", node_id=nid, book_id=book_id, ts=when.isoformat(timespec="seconds"), source="diagnostic", correct=None,
            p_before=round(p_before, 5), p_after=round(st.p, 5),
        )


def _one_or_book(book_id: int | None, node_id: int | None) -> tuple[str, list]:
    return ("n.id = ?", [node_id]) if node_id is not None else ("n.book_id = ?", [book_id])


def can_mark_unknown(db: DB, *, book_id: int | None = None, node_id: int | None = None) -> set[int]:
    """Concepts (of a book, or the one given) the learner may mark as not known: the placement
    quiz placed them, no lesson has taught them, and they are still treated as possibly known
    (in the review rotation, or placed at 0.5 or above), so they are reviewed or checked rather
    than taught. One that was marked already is not offered again."""
    where, args = _one_or_book(book_id, node_id)
    rows = db.all(
        f"""SELECT n.id FROM nodes n JOIN learner_state s ON s.node_id = n.id
            WHERE {where} AND n.status = 'active' AND n.studied_at IS NULL AND s.first_studied_at IS NULL
              AND (s.stability IS NOT NULL OR s.p_mastery >= 0.5)
              AND EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id AND e.source = 'diagnostic')
              AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id AND e.source = '{UNKNOWN}')""",
        args,
    )
    return {r["id"] for r in rows}


def marked_unknown(db: DB, book_id: int) -> set[int]:
    """Concepts the learner marked as not known that no lesson has taught yet. A later placement
    quiz leaves them alone (`apply_diagnostic`), so the mark stands until the lesson, or until
    the learner takes it back (`unmark_unknown`), which is possible for exactly these."""
    rows = db.all(
        f"""SELECT DISTINCT n.id FROM nodes n JOIN learner_events e ON e.node_id = n.id
            WHERE n.book_id = ? AND n.status = 'active' AND n.studied_at IS NULL AND e.source = '{UNKNOWN}'""",
        [book_id],
    )
    return {r["id"] for r in rows}


def mark_unknown(db: DB, node_id: int, *, session_id: int | None = None, when: datetime | None = None) -> State_:
    """The learner's correction of the placement quiz: forget its estimate and the provisional
    memory that came with it. Logged as an event, so a replay (`rebuild_node`) arrives at the
    same state. Answers already given stay in the log; they no longer shape the state, unless
    the mark is taken back (`unmark_unknown`)."""
    when = when or _now()
    st = get_state(db, node_id)
    p_before, s_before = st.p, st.stability
    _apply(st, {"when": when, "source": UNKNOWN, "ok": False}, get_settings().target_retention, lambda *_: False)
    _save(db, st, when, "study")
    db.insert(
        "learner_events", node_id=node_id, book_id=st.book_id, session_id=session_id, ts=when.isoformat(timespec="seconds"), source=UNKNOWN, correct=None,
        p_before=round(p_before, 5), p_after=round(st.p, 5), s_before=s_before, s_after=None,
    )
    return st


def unmark_unknown(db: DB, node_id: int) -> State_:
    """Take the mark back: the event is removed and the state replayed from what remains, so the
    placement quiz's estimate, its provisional memory and any answers given since all count
    again, exactly as if the mark had never been made."""
    db.run("DELETE FROM learner_events WHERE node_id = ? AND source = ?", [node_id, UNKNOWN])
    return rebuild_node(db, node_id)


# ------------------------------------------------------------------ views


def weather(recall: float | None) -> str:
    """Memory weather for the map: how likely the node is to be retrievable right now."""
    if recall is None:
        return "fog"
    if recall >= 0.9:
        return "clear"
    if recall >= 0.75:
        return "cloudy"
    if recall >= 0.5:
        return "rain"
    return "storm"


def view(st: State_, when: datetime | None = None) -> dict:
    when = when or _now()
    recall = st.recall(when)
    return {
        "p_mastery": round(st.p, 4),
        "learned": st.learned,
        "mastered": st.mastered,
        "spaced_ok": st.spaced_ok,
        "recall": None if recall is None else round(recall, 4),
        "weather": weather(recall),
        "stability_days": None if st.stability is None else round(st.stability, 2),
        "due_at": st.due_at.isoformat(timespec="seconds") if st.due_at else None,
        "reps": st.reps,
        "lapses": st.lapses,
        "transfer": {
            "n": st.transfer_n,
            "score": round((st.transfer_k + 1) / (st.transfer_n + 2), 3) if st.transfer_n else None,
            "verified": st.transfer_verified_at is not None,
        },
        "overconfidence": round((st.calib_conf - st.calib_hit) / st.calib_n, 3) if st.calib_n >= 3 else None,
    }
