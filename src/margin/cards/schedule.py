"""Scheduling cards: FSRS-6 per card, as Study Reader does it (its practice.py), apart from the
concept model in learner/.

- A card's schedule is the fsrs.Card JSON in `cards.fsrs`, mirrored in columns (stage, due,
  stability, difficulty, last_review) for queries; write it only through `schedule_columns`.
- py-fsrs fuzzes a learned card's interval with the global `random`. Here that draw is seeded
  from the card and its review count, so `previews` shows the interval a review then gives, and
  replaying a card's reviews (`rebuild_card`) gives back the schedule they made.
- An imported card whose log can't give the schedule it came with has that schedule recorded as its
  starting state (`set_start`), and a replay applies only what came after it.
- The scheduler uses the stored FSRS weights (kv `cards_fsrs_parameters`: fitted, or imported
  from Study Reader or Anki; FSRS-5's 19 are extended) and `cards.desired_retention`.
- A practice day runs from 4 am to 4 am in the learner's time zone (the `timezone` setting, else
  the machine's). Learned cards are due for the whole day they fall on.
- At most `cards.new_per_day` new cards are introduced a day across all decks, counting only
  introductions in practice (`card_reviews.source` 'practice' or 'offline', with `was_new`).
- The queue (`next_card`): due learning and learned cards first, most overdue first; then new
  cards, oldest first, while today's allowance lasts; then learning cards due within
  LEARN_AHEAD. `counts` and `next_card` take a store.Scope.
"""

from __future__ import annotations

import json
import random
import time
from bisect import bisect_right
from datetime import date, datetime, time as clock_time, timedelta, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fsrs import Card, Rating, Scheduler, State

from .. import db as db_mod
from ..config import get_settings
from ..db import DB
from . import store
from .store import EVERYTHING, Scope, clock

# The cards-table columns that make up a card's schedule.
SCHEDULE = ("fsrs", "stage", "due", "reps", "lapses", "stability", "difficulty", "last_review")
PARAMETERS_KEY = "cards_fsrs_parameters"  # kv: list of FSRS-6 weights; absent or [] for the defaults
DAY_STARTS_AT_HOUR = 4
# With nothing else left, cards in learning this soon are shown early rather than waited for.
LEARN_AHEAD = 20 * 60
MIN_OPTIMIZE_REVIEWS = 400  # below this, FSRS's defaults are a better bet than a fit

_default = Scheduler()
_schedulers: dict[tuple, Scheduler] = {}


def dt(t: float) -> datetime:
    return datetime.fromtimestamp(t, timezone.utc)


# ---------------------------------------------------------------- the day

_UNSET = object()


@lru_cache(maxsize=16)
def _zoneinfo(name: str) -> ZoneInfo | None:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return None


def zone():
    """The learner's time zone (the `timezone` setting), or None for the machine's own."""
    d = db_mod.current_db()
    if d is None:
        return None
    try:
        name = (d.kv_get("user_settings", {}) or {}).get("timezone") or ""
    except Exception:  # a database without the table yet
        return None
    return _zoneinfo(name) if name else None


def _local(t: float, tz) -> datetime:
    return datetime.fromtimestamp(t, tz) if tz is not None else datetime.fromtimestamp(t)


def day_start(now: float, tz=_UNSET) -> float:
    """When the practice day holding `now` began."""
    tz = zone() if tz is _UNSET else tz
    local = _local(now, tz)
    start = local.replace(hour=DAY_STARTS_AT_HOUR, minute=0, second=0, microsecond=0)
    if local < start:
        start -= timedelta(days=1)
    return start.timestamp()


def day_after(now: float, days: float, tz=_UNSET) -> float:
    """When the practice day `days` after (before, if negative) the one holding `now` begins: by the
    calendar, so the days a clock change makes 23 or 25 hours long don't shift it."""
    tz = zone() if tz is _UNSET else tz
    return (_local(day_start(now, tz), tz) + timedelta(days=days)).timestamp()


def next_day(now: float, tz=_UNSET) -> float:
    return day_after(now, 1, tz)


def day_of(t: float, tz=_UNSET) -> date:
    """The practice day a moment falls on."""
    tz = zone() if tz is _UNSET else tz
    return _local(day_start(t, tz), tz).date()


# Moments this close before a day's end may already be the next day once rounded to microseconds.
DAY_EDGE = 0.001


def _offset(t: float, tz):
    return _local(t, tz).utcoffset() if tz is not None else time.localtime(t).tm_gmtoff


def day_spans(lo: float, hi: float, tz=_UNSET) -> list[tuple[date, float, float, bool]]:
    """The practice days from the one holding lo to the one holding hi, as (day, start, end,
    steady). A steady day is 24 hours of one UTC offset starting at 4 am, so every moment from
    start to end - DAY_EDGE falls on it (day_of(t) is day); for any other moment ask day_of."""
    tz = zone() if tz is _UNSET else tz
    out = []
    four = clock_time(DAY_STARTS_AT_HOUR)
    first, last = day_of(lo, tz), day_of(hi, tz)
    for i in range((last - first).days + 1):
        day = first + timedelta(days=i)
        start = datetime.combine(day, four, tzinfo=tz).timestamp()
        end = datetime.combine(day + timedelta(days=1), four, tzinfo=tz).timestamp()
        steady = (
            end - start == 86400
            and _local(start, tz).replace(tzinfo=None) == datetime.combine(day, four)
            and len({_offset(x, tz) for x in (start, start + 43200, end - 1)}) == 1
        )
        out.append((day, start, end, steady))
    return out


class Days:
    """day_of for many moments, the same but much faster: the days from lo to hi are worked out
    once (day_spans) and looked up; moments outside them, or on a day a clock change touches, go
    through day_of."""

    def __init__(self, lo: float, hi: float, tz=_UNSET):
        self.tz = zone() if tz is _UNSET else tz
        self.spans = day_spans(lo, hi, self.tz) if lo <= hi else []
        self.starts = [s[1] for s in self.spans]

    def __call__(self, t: float) -> date:
        i = bisect_right(self.starts, t) - 1
        if i >= 0:
            day, _, end, steady = self.spans[i]
            if steady and t < end - DAY_EDGE:
                return day
        return day_of(t, self.tz)


# ---------------------------------------------------------------- settings and the scheduler


def new_per_day(db: DB | None = None) -> int:
    return max(int(get_settings().cards_new_per_day), 0)


def desired_retention(db: DB | None = None) -> float:
    return min(max(float(get_settings().cards_desired_retention), 0.7), 0.99)


def fsrs6_parameters(weights) -> tuple[float, ...]:
    """FSRS-6's 21 weights from 21, or from FSRS-5's 19 (which FSRS-6 extends with w19 = 0 and
    the old fixed decay w20 = 0.5)."""
    w = [float(x) for x in weights]
    if len(w) == 19:
        w += [0.0, 0.5]
    if len(w) != 21:
        raise ValueError(f"expected 19 or 21 FSRS weights, got {len(w)}")
    Scheduler(parameters=w)  # raises if out of bounds
    return tuple(w)


def parameters(db: DB | None) -> tuple[float, ...]:
    """The FSRS weights in use: fitted or imported ones if there are any, else the defaults."""
    raw = db.kv_get(PARAMETERS_KEY) if db is not None else None
    if raw:
        try:
            return fsrs6_parameters(raw)
        except (ValueError, TypeError):
            pass
    return tuple(_default.parameters)


def set_parameters(db: DB, weights) -> None:
    """Use these FSRS weights from now on ([] or None: the defaults). Cards keep their memory
    state; the new weights shape the intervals after their next reviews."""
    db.kv_set(PARAMETERS_KEY, list(fsrs6_parameters(weights)) if weights else [])


def decay(db: DB | None) -> float:
    """FSRS-6's forgetting-curve decay (its last weight) in use."""
    return parameters(db)[20]


def scheduler(db: DB | None = None) -> Scheduler:
    """A scheduler with the learner's parameters and desired retention."""
    key = (parameters(db), desired_retention(db))
    if key not in _schedulers:
        _schedulers[key] = Scheduler(parameters=key[0], desired_retention=key[1])
    return _schedulers[key]


def recall(stability, last_review, now: float, decay: float) -> float | None:
    """Retrievability on FSRS-6's forgetting curve from a card's stored stability and last review
    (None while it has neither)."""
    if not stability or stability <= 0 or last_review is None:
        return None
    t = max(now - last_review, 0) / 86400
    return (1 + (0.9 ** (-1 / decay) - 1) * t / stability) ** -decay


def retrievability(db: DB | None, row, now: float | None = None) -> float | None:
    """How likely the card is to be recalled now (None while new): `recall` on its stored columns,
    so it agrees with the browser's column and searches."""
    now = clock() if now is None else now
    return recall(row["stability"], row["last_review"], now, decay(db))


# ---------------------------------------------------------------- reviewing


def _fsrs_card(row, now: float) -> Card:
    if row["fsrs"]:
        return Card.from_json(row["fsrs"])
    return Card(card_id=row["id"], due=dt(now))


def _review(sched: Scheduler, fsrs_card: Card, card_id: int, reps: int, rating: int, now: float) -> Card:
    """The card after a rating, its fuzz drawn from the card and its review count (and `random`
    left as it was)."""
    state = random.getstate()
    random.seed(f"{card_id}:{reps}")
    try:
        return sched.review_card(fsrs_card, Rating(rating), dt(now))[0]
    finally:
        random.setstate(state)


def schedule_columns(fsrs_card: Card) -> dict:
    """The cards-table columns that hold an fsrs.Card's schedule."""
    return {
        "fsrs": fsrs_card.to_json(), "stage": fsrs_card.state.value, "due": fsrs_card.due.timestamp(),
        "stability": fsrs_card.stability, "difficulty": fsrs_card.difficulty,
        "last_review": fsrs_card.last_review.timestamp() if fsrs_card.last_review else None,
    }  # fmt: skip


def new_schedule_columns(due: float) -> dict:
    """The cards-table columns of a card that is new (again)."""
    return {"stage": 0, "fsrs": "", "due": due, "reps": 0, "lapses": 0, "stability": None, "difficulty": None, "last_review": None}


def review(
    db: DB,
    card_id: int,
    rating: int,
    now: float | None = None,
    *,
    response: dict | None = None,
    verdict: str | None = None,
    confidence: int | None = None,
    grade: dict | None = None,
    source: str = "practice",
    duration: int = 0,
    source_ref: str | None = None,
) -> int | None:
    """Log a review of a card (1 missed ... 4 easy) and schedule it; returns the review's id (None
    if there is no such card). A review older than the card's last one (an offline answer synced
    late, an import) is put in its place in the log and the schedule replayed (`rebuild_card`).
    duration: ms on the card."""
    if rating not in (1, 2, 3, 4):
        raise ValueError("a rating is 1, 2, 3 or 4")
    now = clock() if now is None else now
    row = store.card(db, card_id)
    if row is None:
        return None
    cols = {
        "card_id": card_id, "rating": rating, "confidence": confidence, "source": source,
        "response": json.dumps(response, ensure_ascii=False) if response else "", "verdict": verdict,
        "grade": json.dumps(grade, ensure_ascii=False) if grade else None, "reviewed_at": now, "duration": int(duration or 0),
        "source_ref": source_ref,
    }  # fmt: skip
    if row["last_review"] is not None and now < row["last_review"]:
        rid = db.insert("card_reviews", **cols, was_new=int(_introduced(db, card_id, now, row["stage"] == 0)))
        rebuild_card(db, card_id)
        return rid
    fsrs_card = _review(scheduler(db), _fsrs_card(row, now), card_id, row["reps"], rating, now)
    lapse = rating == 1 and row["stage"] == State.Review.value
    with db.tx() as con:
        names = [*cols, "was_new"]
        rid = con.execute(
            f"INSERT INTO card_reviews ({', '.join(names)}) VALUES ({', '.join('?' * len(names))})", [*cols.values(), int(row["stage"] == 0)]
        ).lastrowid
        upd = {**schedule_columns(fsrs_card), "reps": row["reps"] + 1, "lapses": row["lapses"] + lapse, "updated_at": now}
        con.execute(f"UPDATE cards SET {', '.join(f'{k} = ?' for k in upd)} WHERE id = ?", [*upd.values(), card_id])
    return rid


def _introduced(db: DB, card_id: int, at: float, new: bool) -> bool:
    """Whether a review at `at`, older than the card's last review, introduced the card (was_new:
    its first review, or its first after a Forget), so that an introduction is marked once: the
    first review in the log always is one (unless the card came already learned: `set_start`), and
    a review made while the card was new (`new`) is one if the next review was. That next review
    then loses its mark."""
    earlier = db.one(
        "SELECT 1 FROM card_reviews WHERE card_id = ? AND reviewed_at <= ? "
        "UNION ALL SELECT 1 FROM card_reschedules WHERE card_id = ? AND kind = 'start' AND at <= ? AND json_extract(state, '$.stage') > 0 LIMIT 1",
        [card_id, at, card_id, at],
    )
    after = db.one("SELECT id, was_new FROM card_reviews WHERE card_id = ? AND reviewed_at > ? ORDER BY reviewed_at, id LIMIT 1", [card_id, at])
    if earlier is not None and not (new and after is not None and after["was_new"]):
        return False
    if after is not None and after["was_new"]:
        db.run("UPDATE card_reviews SET was_new = 0 WHERE id = ?", [after["id"]])
    return True


def reschedules(db: DB, card_id: int) -> list:
    """A card's rescheduling by hand (Forget, Set due date) and its starting state (`set_start`),
    in time order."""
    return db.all("SELECT * FROM card_reschedules WHERE card_id = ? ORDER BY at, id", [card_id])


def set_start(con, card_id: int, cols, *, over_events: bool = True) -> None:
    """Record the schedule an imported card came with (the SCHEDULE columns of cols) as what its
    replays start from, in place of any recorded before. It takes in every review logged so far
    and, with over_events, every rescheduling; what comes later is applied on top."""
    at = con.execute(
        "SELECT COALESCE(MAX(t), (SELECT created_at FROM cards WHERE id = ?)) FROM (SELECT reviewed_at AS t FROM card_reviews WHERE card_id = ? "
        "UNION ALL SELECT at FROM card_reschedules WHERE card_id = ? AND kind != 'start' AND ?)",
        (card_id, card_id, card_id, int(over_events)),
    ).fetchone()[0]
    con.execute(
        "INSERT INTO card_reschedules (card_id, kind, due, at, state) VALUES (?, 'start', NULL, ?, ?) "
        "ON CONFLICT (card_id) WHERE kind = 'start' DO UPDATE SET at = excluded.at, state = excluded.state",
        (card_id, at, json.dumps({k: cols[k] for k in SCHEDULE})),
    )


def clear_start(con, card_id: int) -> None:
    """Drop a card's starting state: its log gives its schedule."""
    con.execute("DELETE FROM card_reschedules WHERE card_id = ? AND kind = 'start'", (card_id,))


def _same_schedule(a, b) -> bool:
    def near(x, y, within: float) -> bool:
        return x == y or (x is not None and y is not None and abs(x - y) <= within)

    return (
        all(a[k] == b[k] for k in ("stage", "reps", "lapses"))
        and all(near(a[k], b[k], 1.0) for k in ("due", "last_review"))
        and all(near(a[k], b[k], 1e-6 * abs(b[k] or 0)) for k in ("stability", "difficulty"))
    )


def backfill_starts(db: DB, con) -> int:
    """Record the starting state (`set_start`) of the imported cards that lack one: those with a
    schedule their log does not give and no review made here, so that what is stored is still what
    was imported (or a date set by hand since, whose event is replayed on it). No card's schedule
    is changed. Returns how many. For DB._record_card_starts, in its transaction `con`."""
    made = 0
    for c in con.execute(
        "SELECT * FROM cards c WHERE NOT EXISTS (SELECT 1 FROM card_reviews r WHERE r.card_id = c.id AND r.source != 'import') "
        "AND NOT EXISTS (SELECT 1 FROM card_reschedules e WHERE e.card_id = c.id AND e.kind = 'start')"
    ).fetchall():
        rows = con.execute("SELECT * FROM card_reviews WHERE card_id = ?", (c["id"],)).fetchall()
        if not rows and c["stage"] == 0:
            continue
        events = con.execute("SELECT * FROM card_reschedules WHERE card_id = ?", (c["id"],)).fetchall()
        cols = replay_log(db, c["id"], rows, events)
        if cols is None or not _same_schedule(cols, c):
            set_start(con, c["id"], c, over_events=False)
            made += 1
    return made


def replay(db: DB, card_id: int) -> dict | None:
    """The schedule a card's reviews give, replayed in time order from its last introduction (a
    review while it was new, or a Forget; the first review if none is marked) with the parameters
    in use, as cards-table columns (schedule_columns, reps, lapses); None if it has no reviews and
    was never rescheduled. An imported card's starting state (`set_start`) stands for everything up
    to it. Rescheduling by hand (`card_reschedules`) is replayed in its place: a
    Forget makes it new, a due date set moves it as `set_due` did. Nothing is stored:
    `rebuild_card` stores it, and the import compares it with the state another app kept. The
    fuzz is seeded as `review` seeds it, so a card whose reviews were all made here gets back
    exactly the schedule they made."""
    return replay_log(db, card_id, store.reviews(db, card_id), reschedules(db, card_id))


def replay_log(db: DB | None, card_id: int, rows, events=()) -> dict | None:
    """`replay` on a log given rather than read: reviews and reschedulings as rows or dicts
    ({id, reviewed_at, rating, was_new} and {id, kind, due, at, state for a start}), e.g. an
    importer's before it writes them."""
    events = list(events)
    if not rows and not events:
        return None
    # At the same moment: a rescheduling, then a review (Forget, then practise), then a starting
    # state, which takes in the review it was stored after.
    timeline = sorted(
        [(r["reviewed_at"], 1, r["id"], "review", r) for r in rows] + [(e["at"], 2 if e["kind"] == "start" else 0, e["id"], e["kind"], e) for e in events],
        key=lambda x: x[:3],
    )
    starts = [i for i, (*_, kind, x) in enumerate(timeline) if kind in ("forget", "start") or (kind == "review" and x["was_new"])]
    timeline = timeline[starts[-1] if starts else 0 :]
    sched = scheduler(db)
    fsrs_card: Card | None = None
    new_since = timeline[0][0]
    reps = lapses = 0
    for t, _, _, kind, x in timeline:
        if kind == "start":
            state = json.loads(x["state"])
            if len(timeline) == 1:
                return state
            fsrs_card = Card.from_json(state["fsrs"]) if state["fsrs"] else None
            new_since, reps, lapses = state["due"], state["reps"], state["lapses"]
        elif kind == "forget":
            fsrs_card, new_since, reps, lapses = None, t, 0, 0
        elif kind == "due":
            if fsrs_card is not None and x["due"] is not None:  # a new card stays new (set_due skips it)
                _move(fsrs_card, x["due"])
        else:
            if fsrs_card is None:
                fsrs_card = Card(card_id=card_id, due=dt(t))
            lapses += x["rating"] == 1 and fsrs_card.state == State.Review
            fsrs_card = _review(sched, fsrs_card, card_id, reps, x["rating"], t)
            reps += 1
    if fsrs_card is None:
        return new_schedule_columns(new_since)
    return {**schedule_columns(fsrs_card), "reps": reps, "lapses": lapses}


def _move(fsrs_card: Card, due: float) -> None:
    """Give a scheduled card a due date by hand: learning steps don't fit a date, so a card in
    learning graduates."""
    fsrs_card.due = dt(due)
    if fsrs_card.state != State.Review:
        fsrs_card.state, fsrs_card.step = State.Review, None


def rebuild_card(db: DB, card_id: int) -> bool:
    """Recompute a card's schedule by replaying its reviews and rescheduling (`replay`) and store
    it. False if it has neither (it is left as it is)."""
    cols = replay(db, card_id) if store.card(db, card_id) is not None else None
    if cols is None:
        return False
    store.update_card(db, card_id, **cols, updated_at=clock())
    return True


def rerate(db: DB, review_id: int, rating: int, verdict: str | None = None, *, set_verdict: bool = False) -> int:
    """Change a review's rating (and, with set_verdict, its verdict) and replay its card's
    schedule. Returns the card's id."""
    if rating not in (1, 2, 3, 4):
        raise ValueError("a rating is 1, 2, 3 or 4")
    r = db.one("SELECT * FROM card_reviews WHERE id = ?", [review_id])
    if r is None:
        raise LookupError("review not found")
    if set_verdict:
        db.run("UPDATE card_reviews SET rating = ?, verdict = ? WHERE id = ?", [rating, verdict, review_id])
    else:
        db.run("UPDATE card_reviews SET rating = ? WHERE id = ?", [rating, review_id])
    rebuild_card(db, r["card_id"])
    return r["card_id"]


def previews(db: DB | None, row, now: float | None = None) -> dict[int, str]:
    """For each rating, when the card would come back: {1: "1m", 3: "10m", ...}."""
    now = clock() if now is None else now
    sched = scheduler(db)
    return {rating: format_interval(_review(sched, _fsrs_card(row, now), row["id"], row["reps"], rating, now).due.timestamp() - now) for rating in (1, 2, 3, 4)}


def format_interval(seconds: float) -> str:
    seconds = max(seconds, 0)
    for unit, size in (("y", 365 * 86400), ("mo", 30 * 86400), ("d", 86400), ("h", 3600), ("m", 60)):
        if seconds >= size or unit == "m":
            n = seconds / size
            if unit == "y":
                return f"{n:.1f}".rstrip("0").rstrip(".") + "y"
            return f"{max(round(n), 1)}{unit}"
    return ""


def forget(db: DB, card_ids, now: float | None = None) -> None:
    """Make cards new again (their reviews stay logged; the Forget is logged too, so a replay
    keeps it)."""
    now = clock() if now is None else now
    card_ids = list(card_ids)
    store.update_cards(db, card_ids, **new_schedule_columns(now), updated_at=now)
    with db.tx() as con:
        con.executemany("INSERT INTO card_reschedules (card_id, kind, due, at) VALUES (?, 'forget', NULL, ?)", [(c, now) for c in card_ids])


def set_due(db: DB, card_ids, first: int, last: int | None = None, now: float | None = None) -> int:
    """Make cards due in `first` days (0 = today), or spread at random over first..last days. New
    cards are left in the new queue. Logged (card_reschedules), so a replay keeps it. Returns how
    many were rescheduled."""
    now = clock() if now is None else now
    tz = zone()
    moved = 0
    for card_id in card_ids:
        row = store.card(db, card_id)
        if row is None or row["stage"] == 0:
            continue
        days = random.randint(first, last) if last is not None and last > first else first
        due = day_after(now, days, tz) + (now - day_start(now, tz) if days == 0 else 0)
        fsrs_card = _fsrs_card(row, now)
        _move(fsrs_card, due)
        with db.tx() as con:
            upd = {**schedule_columns(fsrs_card), "updated_at": now}
            con.execute(f"UPDATE cards SET {', '.join(f'{k} = ?' for k in upd)} WHERE id = ?", [*upd.values(), card_id])
            con.execute("INSERT INTO card_reschedules (card_id, kind, due, at) VALUES (?, 'due', ?, ?)", (card_id, due, now))
        moved += 1
    return moved


# ---------------------------------------------------------------- the queue


def due_sql(alias: str = "") -> str:
    """Due cards; arguments (next_day(now), now)."""
    return f"{alias}suspended = 0 AND (({alias}stage = 2 AND {alias}due < ?) OR ({alias}stage IN (1, 3) AND {alias}due <= ?))"


DUE = due_sql()
NEW = "suspended = 0 AND stage = 0"
AHEAD = "suspended = 0 AND stage IN (1, 3) AND due <= ?"


def new_introduced_since(db: DB, since: float) -> int:
    """New cards (never reviewed, or forgotten) introduced in practice since `since`, on this
    server or on a phone without a connection."""
    return db.val("SELECT COUNT(*) FROM card_reviews WHERE source IN ('practice', 'offline') AND was_new = 1 AND reviewed_at >= ?", [since], 0)


def new_left_today(db: DB, now: float | None = None) -> int:
    now = clock() if now is None else now
    return max(new_per_day(db) - new_introduced_since(db, day_start(now)), 0)


def counts(db: DB, scope: Scope = EVERYTHING, when: float | None = None) -> dict:
    """What there is to practice in a scope: due cards, new ones that can be introduced today
    (`new`; `new_total` is every new card), the total and the suspended."""
    now = clock() if when is None else when
    new = store.count_cards(db, NEW, scope=scope)
    return {
        "due": store.count_cards(db, DUE, (next_day(now), now), scope=scope),
        "new": min(new, new_left_today(db, now)),
        "new_total": new,
        "total": store.count_cards(db, scope=scope),
        "suspended": store.count_cards(db, "suspended = 1", scope=scope),
    }


def _not_in(where: str, args: tuple, exclude) -> tuple[str, tuple]:
    exclude = tuple(exclude)
    if not exclude:
        return where, args
    return f"({where}) AND id NOT IN ({','.join('?' * len(exclude))})", (*args, *exclude)


def left_to_practice(db: DB, scope: Scope = EVERYTHING, when: float | None = None, exclude=()) -> int:
    """How many cards are left to practice today in a scope (due, and the new ones today's
    allowance allows), leaving out exclude (cards skipped this session)."""
    now = clock() if when is None else when
    due = store.count_cards(db, *_not_in(DUE, (next_day(now), now), exclude), scope=scope)
    new = store.count_cards(db, *_not_in(NEW, (), exclude), scope=scope)
    return due + min(new, new_left_today(db, now))


def tier(row, when: float) -> str:
    """Where a card stands in the queue at `when`: "due", "new", "ahead" (in learning, due within
    LEARN_AHEAD) or "later"."""
    if row["suspended"]:
        return "later"
    if row["stage"] == 0:
        return "new"
    if (row["stage"] == 2 and row["due"] < next_day(when)) or (row["stage"] in (1, 3) and row["due"] <= when):
        return "due"
    if row["stage"] in (1, 3) and row["due"] <= when + LEARN_AHEAD:
        return "ahead"
    return "later"


def next_card(db: DB, scope: Scope = EVERYTHING, when: float | None = None, skip=(), exclude=()):
    """The card to practice next in a scope, or None: due learning and learned cards first (most
    overdue first), then new ones while today's allowance lasts (oldest first), then learning ones
    due within LEARN_AHEAD. skip: cards not to show again yet (the one just answered), unless
    nothing else is left. exclude: cards never to show (skipped this session)."""
    now = clock() if when is None else when
    tiers = [(DUE, (next_day(now), now), "due, id")]
    if new_left_today(db, now):
        tiers.append((NEW, (), "created_at, id"))
    tiers.append((AHEAD, (now + LEARN_AHEAD,), "due, id"))
    fallback = None
    for where, args, order in tiers:
        where, args = _not_in(where, args, exclude)
        for row in store.cards(db, where, args, order=order, limit=len(tuple(skip)) + 1, scope=scope):
            if row["id"] not in skip:
                return row
            fallback = fallback or row
    return fallback


def next_due(db: DB, scope: Scope = EVERYTHING, when: float | None = None) -> float | None:
    """When the next card in a scope that isn't due yet will be."""
    now = clock() if when is None else when
    rows = store.cards(db, "suspended = 0 AND stage > 0 AND due > ?", (now,), order="due", limit=1, scope=scope)
    return rows[0]["due"] if rows else None


# Due cards in review (stage 2): what Practice's daily review cap counts (learner/practice.py).
REVIEW_DUE = "suspended = 0 AND stage = 2 AND due < ?"


def capped(due: int, review: int, review_cap: int | None) -> int:
    """Due cards with those in review held to `review_cap` (None: no cap); learning ones never are."""
    return due if review_cap is None else due - review + min(review, review_cap)


def deck_counts(db: DB, when: float | None = None, review_cap: int | None = None) -> dict[int, dict]:
    """For every deck, its cards and those of the decks under it: {deck id: {due, new, total}}
    (new: cards waiting, not capped by today's allowance; due: with `review_cap`, at most that many
    in review, as Practice serves them)."""
    now = clock() if when is None else when
    own = {
        r["deck_id"]: r
        for r in db.all(
            f"SELECT deck_id, SUM({DUE}) AS due, SUM({REVIEW_DUE}) AS review, SUM({NEW}) AS new, COUNT(*) AS total FROM cards GROUP BY deck_id",
            [next_day(now), now, next_day(now)],
        )
    }
    all_decks = store.decks(db)
    out = {d["id"]: {"due": 0, "review": 0, "new": 0, "total": 0} for d in all_decks}
    by_name = {d["name"]: d["id"] for d in all_decks}
    for d in all_decks:
        row = own.get(d["id"])
        if not row:
            continue
        parts = d["name"].split("::")
        for i in range(1, len(parts) + 1):
            target = by_name.get("::".join(parts[:i]))
            if target is not None:
                for k in ("due", "review", "new", "total"):
                    out[target][k] += row[k] or 0
    for c in out.values():
        c["due"] = capped(c["due"], c.pop("review"), review_cap)
    return out


def book_counts(db: DB, when: float | None = None) -> dict[int, dict]:
    """For every book with cards: {book id: {due, new, total}} (new: what today's allowance
    leaves, as in counts)."""
    now = clock() if when is None else when
    left = new_left_today(db, now)
    rows = db.all(
        f"SELECT book_id, SUM({DUE}) AS due, SUM({NEW}) AS new, COUNT(*) AS total FROM cards WHERE book_id IS NOT NULL GROUP BY book_id",
        [next_day(now), now],
    )
    return {r["book_id"]: {"due": r["due"] or 0, "new": min(r["new"] or 0, left), "total": r["total"]} for r in rows}


def sections(db: DB, when: float | None = None, review_cap: int | None = None) -> dict[int, list[dict]]:
    """For every book, the section tags its cards carry, as a tree in reading order: {book id:
    [{tag, name, parent (tag or None), due, new, total}]}. A section's counts include those of the
    sections in it; new: cards waiting, not capped by today's allowance; due: with `review_cap`, at
    most that many in review. A section's place is its earliest card's page."""
    from .model import tag_part

    now = clock() if when is None else when
    roots = {b["id"]: tag_part(b["title"]) or "Book" for b in db.all("SELECT id, title FROM books")}
    rows = db.all(
        f"SELECT c.book_id, c.page, g.tags, {due_sql('c.')} AS due, c.suspended = 0 AND c.stage = 2 AND c.due < ? AS review, c.suspended = 0 AND c.stage = 0 AS new "
        "FROM cards c JOIN card_groups g ON g.id = c.group_id WHERE c.book_id IS NOT NULL AND g.tags != ''",
        [next_day(now), now, next_day(now)],
    )
    nodes: dict[int, dict[str, dict]] = {}
    for r in rows:
        root = roots.get(r["book_id"])
        if root is None:
            continue
        prefix = root.lower() + "::"
        tags = set()
        for t in r["tags"].split():
            if t.lower().startswith(prefix):
                parts = t.split("::")
                tags.update("::".join(parts[:i]) for i in range(2, len(parts) + 1))
        book_nodes = nodes.setdefault(r["book_id"], {})
        for t in tags:
            n = book_nodes.setdefault(
                t, {"tag": t, "name": t.rsplit("::", 1)[-1].replace("_", " "), "parent": t.rsplit("::", 1)[0] if t.count("::") > 1 else None,
                    "due": 0, "review": 0, "new": 0, "total": 0, "page": r["page"]},
            )  # fmt: skip
            n["due"] += r["due"] or 0
            n["review"] += r["review"] or 0
            n["new"] += r["new"] or 0
            n["total"] += 1
            if r["page"] is not None and (n["page"] is None or r["page"] < n["page"]):
                n["page"] = r["page"]
    for ns in nodes.values():
        for n in ns.values():
            n["due"] = capped(n["due"], n.pop("review"), review_cap)
    return {b: sorted(ns.values(), key=lambda n: (n["page"] is None, n["page"] or 0, n["tag"].count("::"), n["tag"])) for b, ns in nodes.items()}


# ---------------------------------------------------------------- fitting the parameters


def optimizable_reviews(db: DB) -> int:
    """Reviews of cards past their first, which is what the optimiser learns from."""
    return db.val(
        "SELECT COUNT(*) FROM card_reviews r JOIN (SELECT card_id, MIN(reviewed_at) AS first FROM card_reviews GROUP BY card_id) f "
        "USING (card_id) WHERE r.reviewed_at > f.first",
        default=0,
    )


def review_logs(db: DB) -> list:
    """Every review as an fsrs.ReviewLog, for fit()."""
    from fsrs import ReviewLog

    return [
        ReviewLog(card_id=r["card_id"], rating=Rating(r["rating"]), review_datetime=dt(r["reviewed_at"]), review_duration=r["duration"] or None)
        for r in db.all("SELECT card_id, rating, reviewed_at, duration FROM card_reviews ORDER BY reviewed_at, id")
    ]


def fit(logs: list) -> list[float]:
    """FSRS weights fitted to the reviews (needs the optimiser's PyTorch: `pip install margin[fit]`)."""
    from fsrs import Optimizer

    return [float(w) for w in Optimizer(logs).compute_optimal_parameters()]
