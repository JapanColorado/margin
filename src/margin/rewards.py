"""Rewards for practicing (Study Reader's gamify.py, moved to the server): XP and
levels, a combo that raises the XP multiplier, a daily goal, a streak that streak freezes carry
over a missed day, achievements. Nothing here touches scheduling, and XP never depends on how an
answer went, so it never pays to rate a card better than it went.

XP is earned for every attempt: card reviews made in practice or synced from a phone
(`card_reviews` with source practice | offline) and Margin's own attempts (the `attempts` table:
concept problems, Reader stops; apprentice turns and missions in older data). Sealed tests, placement questions and
the explanation written after an answer earn nothing (EXCLUDED_PHASES), and neither do reviews
imported from another app (their days still count for the streak and the calendar).

Nothing calls in here when an attempt is recorded. `catch_up` reads the attempts recorded since
its checkpoint (the last card review and attempt it counted), in time order, and works out what
each earned, as Study Reader did right after each answer; the API calls it before reporting.
Attempts synced from a phone that practised without a connection arrive late, with the times they
were given: they earn what they would have earned then. Those older than the last attempt counted
make a combo and a sitting of their own (the live ones go on), their days count for the streak and
the daily goal (each day's goal is met once), and a streak freeze spent on a day they turn out to
cover is given back.
What was earned is kept in `reward_events` (the page celebrates the ones it hasn't seen), and the
running state (XP, freezes, frozen days, goals met, achievements, the combo, the checkpoint) in
the one row of `rewards_state`. The first time, the state is made from the logs quietly, as
Study Reader made it from its attempt log. `set_baseline` adds what another app earned (the import of
Study Reader's rewards).

A combo is attempts in a row without a pause of COMBO_PAUSE or more between them; a sitting,
attempts without a pause of SITTING_PAUSE (the "marathon" achievement, the 25-attempt
milestones). Days roll over at 4 am in the learner's time zone, as for cards.

`reset` (Settings, Books: Reset XP and achievements) starts the rewards over without touching
any learning data: the state goes back to its defaults with the checkpoint after the last attempt
and `since` set to now. Attempts before `since` then count for nothing here (no XP, and no days
for the streak, the daily goal or the achievements), so neither a later catch-up nor the first-time
replay in `load` brings them back; an attempt synced late from a phone with a time before the
reset is passed over the same way. The practice calendar (`status`'s heat) still shows every day,
as it is a record of practice, not a reward. The reward events stay (ids must not be reused: the
page remembers the last one it showed).
"""

from __future__ import annotations

import json
import threading
from datetime import date, datetime, timedelta

from .cards import schedule as card_schedule
from .cards.store import clock
from .config import get_settings
from .db import DB
from .util import parse_iso

BASE_XP = 10  # per attempt, whatever how it went
NEW_XP = 5  # extra for a card's first review, or a concept's first attempt
COMBO_STEP = 5  # every this many attempts in a row add 0.1 to the XP multiplier …
MAX_MULTIPLIER = 2.0  # … up to this
COMBO_PAUSE = 120  # seconds between attempts that break the combo (probably stepped away)
SITTING_PAUSE = 30 * 60  # seconds between attempts that end a sitting
MILESTONE_EVERY = 25  # attempts in a sitting
FREEZE_EVERY = 7  # streak days that earn a streak freeze
MAX_FREEZES = 2
START_FREEZES = 1
COMEBACK_DAYS = 3  # days away after which practice is a comeback
HEAT_WEEKS = 18
MATURE_DAYS = 21  # a card's interval from which it counts as mature (as in stats)
XP_SOURCES = ("practice", "offline")  # card reviews that earn XP; others (imports) count only for days
EXCLUDED_PHASES = ("sealed", "diagnostic", "self_explain")

LEVEL_TITLES = (
    (1, "Novice"), (5, "Apprentice"), (10, "Student"), (20, "Scholar"), (35, "Sage"), (50, "Polymath"),
    (75, "Luminary"), (100, "Grandmaster"),
)  # fmt: skip

# id, icon (a name the page draws), name, what it takes, and the context value (see _count) that
# must reach the threshold.
ACHIEVEMENTS = (
    ("first", "sprout", "First steps", "Answer your first question", "attempts", 1),
    ("attempts_100", "hundred", "Centurion", "Answer 100 questions", "attempts", 100),
    ("attempts_1000", "books", "Bookworm", "Answer 1,000 questions", "attempts", 1000),
    ("attempts_10000", "library", "Library of Alexandria", "Answer 10,000 questions", "attempts", 10000),
    ("streak_3", "flame", "Warming up", "Reach a 3-day streak", "streak", 3),
    ("streak_7", "calendar", "A week of it", "Reach a 7-day streak", "streak", 7),
    ("streak_30", "moon", "Month of memory", "Reach a 30-day streak", "streak", 30),
    ("streak_100", "gem", "Centennial", "Reach a 100-day streak", "streak", 100),
    ("streak_365", "crown", "Year of learning", "Reach a 365-day streak", "streak", 365),
    ("goal_1", "target", "On target", "Meet your daily goal", "goals", 1),
    ("goal_30", "bow", "Sharpshooter", "Meet your daily goal on 30 days", "goals", 30),
    ("combo_25", "bolt", "In the flow", "Answer 25 questions in a row without a long pause", "combo", 25),
    ("combo_100", "wave", "Deep focus", "Answer 100 questions in a row without a long pause", "combo", 100),
    ("marathon", "runner", "Marathon", "Answer 100 questions in one sitting", "session", 100),
    ("caught_up", "broom", "Inbox zero", "Practice everything that's due", "caught_up", 1),
    ("quick", "cookie", "Snack-sized", "Finish a quick session", "quick", 1),
    ("mature_1", "tree", "Taking root", "Get a card to a 3-week interval", "mature", 1),
    ("mature_100", "forest", "Forest", "Have 100 cards at 3-week intervals or longer", "mature", 100),
    ("level_10", "star", "Rising star", "Reach level 10", "level", 10),
    ("level_25", "stars", "Shining", "Reach level 25", "level", 25),
    ("night_owl", "owl", "Night owl", "Practice after midnight", "night_owl", 1),
    ("early_bird", "bird", "Early bird", "Practice before 7 am", "early_bird", 1),
    ("comeback", "handshake", "Welcome back", f"Come back after {COMEBACK_DAYS} or more days away", "comeback", 1),
)
# Achievement ids as Study Reader once stored them.
ACHIEVEMENT_ALIASES = {"reviews_100": "attempts_100", "reviews_1000": "attempts_1000", "reviews_10000": "attempts_10000"}

_lock = threading.RLock()  # load() is called with it held


def achievement_key(key: str) -> str:
    """An achievement id as it is now, from one perhaps stored under an older name."""
    return ACHIEVEMENT_ALIASES.get(key, key)


def enabled() -> bool:
    return bool(get_settings().rewards_enabled)


def daily_goal() -> int:
    return max(int(get_settings().rewards_daily_goal), 1)


# ---------------------------------------------------------------- XP


def level_xp(level: int) -> int:
    """The XP it takes to reach a level: 100 more for level 2, then 50 more for each level after."""
    return 100 * (level - 1) + 25 * (level - 1) * (level - 2)


def level(xp: int) -> dict:
    n = 1
    while level_xp(n + 1) <= xp:
        n += 1
    title = [t for at, t in LEVEL_TITLES if at <= n][-1]
    return {"level": n, "title": title, "xp": xp, "into": xp - level_xp(n), "need": level_xp(n + 1) - level_xp(n)}


def multiplier(combo: int) -> float:
    return min(1 + (combo // COMBO_STEP) / 10, MAX_MULTIPLIER)


# ---------------------------------------------------------------- the attempt logs


def _ts(text: str) -> float:
    d = parse_iso(text)
    if d.tzinfo is None:  # Margin writes UTC
        from datetime import timezone

        d = d.replace(tzinfo=timezone.utc)
    return d.timestamp()


def _attempts_sql(after: int) -> tuple[str, list]:
    marks = ",".join("?" * len(EXCLUDED_PHASES))
    return (
        f"SELECT a.id, a.ts, i.node_id, a.item_id FROM attempts a LEFT JOIN items i ON i.id = a.item_id "
        f"WHERE a.id > ? AND a.phase NOT IN ({marks}) AND COALESCE(i.sealed, 0) = 0 ORDER BY a.id",
        [after, *EXCLUDED_PHASES],
    )


def _new_concepts(db: DB, rows) -> set[int]:
    """Of these attempts, those that are the first counted attempt on their concept (or, without
    one, their item)."""
    if not rows:
        return set()
    first_by_node = {r["node_id"]: r["first"] for r in db.all(
        f"SELECT i.node_id, MIN(a.id) AS first FROM attempts a JOIN items i ON i.id = a.item_id "
        f"WHERE i.node_id IS NOT NULL AND a.phase NOT IN ({','.join('?' * len(EXCLUDED_PHASES))}) AND i.sealed = 0 GROUP BY i.node_id",
        EXCLUDED_PHASES,
    )}  # fmt: skip
    first_by_item = {r["item_id"]: r["first"] for r in db.all(
        f"SELECT item_id, MIN(id) AS first FROM attempts WHERE phase NOT IN ({','.join('?' * len(EXCLUDED_PHASES))}) GROUP BY item_id", EXCLUDED_PHASES
    )}  # fmt: skip
    out = set()
    for r in rows:
        first = first_by_node.get(r["node_id"]) if r["node_id"] is not None else first_by_item.get(r["item_id"])
        if first == r["id"]:
            out.add(r["id"])
    return out


def _pending(db: DB, state: dict) -> list[dict]:
    """The attempts after the checkpoint, oldest first: {ref, at, new, xp (whether it earns any)}."""
    cp = state["checkpoint"]
    out = []
    for r in db.all("SELECT id, reviewed_at, was_new, source FROM card_reviews WHERE id > ? ORDER BY id", [cp["card_review"]]):
        out.append({"table": "card_review", "id": r["id"], "at": r["reviewed_at"], "new": bool(r["was_new"]), "earns": r["source"] in XP_SOURCES})
    rows = db.all(*_attempts_sql(cp["attempt"]))
    new = _new_concepts(db, rows)
    for r in rows:
        out.append({"table": "attempt", "id": r["id"], "at": _ts(r["ts"]), "new": r["id"] in new, "earns": True})
    out.sort(key=lambda a: (a["at"], a["table"], a["id"]))
    return out


def _all_times(db: DB, since: float = 0.0) -> list[float]:
    times = [r[0] for r in db.all("SELECT reviewed_at FROM card_reviews")]
    sql, args = _attempts_sql(0)
    times += [_ts(r["ts"]) for r in db.all(sql, args)]
    return [t for t in times if t >= since] if since else times


def practice_days(db: DB, state: dict | None = None, tz=None, whole: bool = False) -> dict[date, int]:
    """Attempts per practice day (cards and concepts, with the baseline's days), days rolling over
    at 4 am as for cards. Only those since the last reset, unless `whole` (the calendar)."""
    state = load(db) if state is None else state
    times = _all_times(db, 0.0 if whole else float(state.get("since") or 0.0))
    days: dict[date, int] = {}
    if times:
        day_of = card_schedule.Days(min(times), max(times), tz)
        for t in times:
            d = day_of(t)
            days[d] = days.get(d, 0) + 1
    for iso, n in (state.get("baseline") or {}).get("days", {}).items():
        d = date.fromisoformat(iso)
        days[d] = days.get(d, 0) + int(n)
    return dict(sorted(days.items()))


def _mature(db: DB) -> int:
    return db.val(
        "SELECT COUNT(*) FROM cards WHERE stage = 2 AND last_review IS NOT NULL AND due - last_review >= ?", [MATURE_DAYS * 86400], 0
    )


# ---------------------------------------------------------------- state


def _defaults() -> dict:
    return {
        "xp": 0, "freezes": START_FREEZES, "frozen": [], "freeze_earned": "", "goals": 0, "goal_day": "", "goal_days": [], "achievements": {},
        "checkpoint": {"card_review": 0, "attempt": 0}, "since": 0.0, "combo": {"n": 0, "best": 0, "last": None},
        "sitting": {"n": 0, "xp": 0, "best": 0, "started": None, "last": None}, "baseline": {},
        # The combo and sitting of attempts counted late (older than the live combo's last).
        "late": {"combo": {"n": 0, "best": 0, "last": None}, "sitting": {"n": 0, "xp": 0, "best": 0, "started": None, "last": None}},
    }  # fmt: skip


def _read(db: DB) -> dict | None:
    row = db.one("SELECT state FROM rewards_state WHERE id = 1")
    if row is None:
        return None
    try:
        state = {**_defaults(), **json.loads(row["state"])}
    except ValueError:
        return None
    renamed: dict = {}
    for k, at in state["achievements"].items():
        k = achievement_key(k)
        renamed[k] = min(at, renamed.get(k, at))
    state["achievements"] = renamed
    return state


def _save(db: DB, state: dict) -> None:
    db.run(
        "INSERT INTO rewards_state (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
        [json.dumps(state), clock()],
    )


def load(db: DB, now: float | None = None) -> dict:
    """The stored state, made from the attempt logs the first time: XP for what was done before,
    achievements earned before unlocked quietly (no events), the checkpoint after the last attempt."""
    state = _read(db)
    if state is not None:
        return state
    with _lock:
        state = _read(db)
        if state is not None:
            return state
        now = clock() if now is None else now
        state = _defaults()
        pending = _pending(db, state)
        earning = [a for a in pending if a["earns"]]
        state["xp"] = BASE_XP * len(earning) + NEW_XP * sum(a["new"] for a in earning)
        state["checkpoint"] = {
            "card_review": db.val("SELECT MAX(id) FROM card_reviews", default=0) or 0,
            "attempt": db.val("SELECT MAX(id) FROM attempts", default=0) or 0,
        }
        days = practice_days(db, state, card_schedule.zone())
        _unlock(state, {"attempts": sum(days.values()), "streak": _longest(days), "level": level(state["xp"])["level"], "mature": _mature(db)}, now)
        _save(db, state)
        return state


# ---------------------------------------------------------------- streaks


def _frozen(state: dict) -> set[date]:
    return {date.fromisoformat(d) for d in state["frozen"]}


def streak(days: dict[date, int], frozen: set[date], today: date) -> int:
    """Days practiced in a row up to today (or yesterday, if today has none yet). Frozen days
    bridge the run without adding to it."""
    covered = days.keys() | frozen
    d = today if today in days else today - timedelta(days=1)
    n = 0
    while d in covered:
        n += d in days
        d -= timedelta(days=1)
    return n


def _longest(days: dict[date, int]) -> int:
    longest = run = 0
    last = None
    for d in sorted(days):
        run = run + 1 if last is not None and (d - last).days == 1 else 1
        longest = max(longest, run)
        last = d
    return longest


def _settle(state: dict, days: dict[date, int], today: date) -> list[date]:
    """Spend streak freezes on the days missed just before today, if there are enough to carry the
    streak over all of them. Returns the days frozen."""
    if not days:
        return []
    covered = days.keys() | _frozen(state)
    missed = []
    d = today - timedelta(days=1)
    while d not in covered and len(missed) <= state["freezes"]:
        missed.append(d)
        d -= timedelta(days=1)
    if not missed or len(missed) > state["freezes"] or d < min(days):
        return []
    state["freezes"] -= len(missed)
    state["frozen"] += [m.isoformat() for m in missed]
    return missed


# ---------------------------------------------------------------- achievements and events


def _unlock(state: dict, ctx: dict, now: float) -> list[dict]:
    events = []
    for key, icon, name, desc, value, threshold in ACHIEVEMENTS:
        if key not in state["achievements"] and ctx.get(value, 0) >= threshold:
            state["achievements"][key] = now
            events.append({"kind": "achievement", "achievement": key, "icon": icon, "name": name, "desc": desc})
    return events


GOAL_DAYS_KEPT = 400  # the days the goal was met, remembered so a day's goal counts once even when its attempts arrive late


def _goal_met(state: dict, today: date) -> list[dict]:
    day = today.isoformat()
    if state["goal_day"] == day or day in state["goal_days"]:
        return []
    state["goals"] += 1
    state["goal_day"] = max(state["goal_day"], day)
    state["goal_days"] = sorted({*state["goal_days"], day})[-GOAL_DAYS_KEPT:]
    return [{"kind": "goal", "goal": daily_goal()}]


def _record(con, at: float, ref: str, events: list[dict]) -> None:
    for e in events:
        payload = {k: v for k, v in e.items() if k != "kind"}
        con.execute(
            "INSERT INTO reward_events (kind, at, xp, ref, payload) VALUES (?, ?, ?, ?, ?)",
            (e["kind"], at, int(e.get("xp", 0)) if e["kind"] == "xp" else 0, ref, json.dumps(payload, ensure_ascii=False)),
        )


def _count(db: DB, state: dict, days: dict[date, int], a: dict, tz, mature: int) -> list[dict]:
    """What one attempt earned (Study Reader's gamify.attempted), with `days` already holding it."""
    at = a["at"]
    today = card_schedule.day_of(at, tz)
    events: list[dict] = []
    for d in _settle(state, days, today):
        events.append({"kind": "freeze_spent", "day": d.isoformat(), "freezes": state["freezes"]})

    combo, sitting = state["combo"], state["sitting"]
    combo["n"] = combo["n"] + 1 if combo["last"] is not None and 0 <= at - combo["last"] < COMBO_PAUSE else 1
    combo["last"] = at
    combo["best"] = max(combo["best"], combo["n"])
    if sitting["last"] is None or not 0 <= at - sitting["last"] < SITTING_PAUSE:
        sitting.update(n=0, xp=0, best=0, started=at)
    sitting["n"] += 1
    sitting["last"] = at
    sitting["best"] = max(sitting["best"], combo["n"])

    before = level(state["xp"])["level"]
    gained = round((BASE_XP + NEW_XP * a["new"]) * multiplier(combo["n"]))
    state["xp"] += gained
    sitting["xp"] += gained
    events.append({"kind": "xp", "xp": gained, "combo": combo["n"], "multiplier": multiplier(combo["n"])})
    after = level(state["xp"])
    if after["level"] > before:
        events.append({"kind": "level", **after})
    if combo["n"] % COMBO_STEP == 0 and multiplier(combo["n"]) > multiplier(combo["n"] - 1):
        events.append({"kind": "combo", "combo": combo["n"], "multiplier": multiplier(combo["n"])})
    if sitting["n"] % MILESTONE_EVERY == 0:
        events.append({"kind": "milestone", "n": sitting["n"]})

    current = streak(days, _frozen(state), today)
    if current and current % FREEZE_EVERY == 0 and state["freeze_earned"] != today.isoformat() and state["freezes"] < MAX_FREEZES:
        state["freezes"] += 1
        state["freeze_earned"] = max(state["freeze_earned"], today.isoformat())
        events.append({"kind": "freeze", "freezes": state["freezes"]})
    if days.get(today, 0) >= daily_goal():
        events += _goal_met(state, today)

    earlier = [d for d in days if d < today]
    comeback = days.get(today, 0) == 1 and bool(earlier) and (today - max(earlier)).days >= COMEBACK_DAYS
    if comeback:
        events.append({"kind": "welcome", "days": (today - max(earlier)).days})
    hour = (datetime.fromtimestamp(at, tz) if tz is not None else datetime.fromtimestamp(at)).hour
    hour_start = card_schedule.DAY_STARTS_AT_HOUR
    events += _unlock(state, {
        "attempts": sum(days.values()), "streak": current, "level": after["level"], "mature": mature, "goals": state["goals"],
        "combo": combo["n"], "session": sitting["n"], "comeback": comeback, "night_owl": hour < hour_start, "early_bird": hour_start <= hour < 7,
    }, at)  # fmt: skip
    return events


def catch_up(db: DB, now: float | None = None) -> list[dict]:
    """Count the attempts recorded since the checkpoint: XP and what each earned, stored as
    reward_events. Returns the new events (with their ids), oldest first."""
    load(db, now)
    with _lock:
        state = _read(db)
        pending = _pending(db, state)
        if not pending:
            return []
        # Attempts given before a reset (synced late from a phone) earn nothing and count for no day.
        since = float(state.get("since") or 0.0)
        before = [a for a in pending if a["at"] < since]
        if before:
            pending = [a for a in pending if a["at"] >= since]
            for a in before:
                state["checkpoint"][a["table"]] = max(state["checkpoint"][a["table"]], a["id"])
            if not pending:
                _save(db, state)
                return []
        tz = card_schedule.zone()
        days = practice_days(db, state, tz)
        for a in pending:  # take them off, to add them back one by one
            d = card_schedule.day_of(a["at"], tz)
            days[d] -= 1
            if not days[d]:
                del days[d]
        mature = _mature(db)
        first_new = db.val("SELECT COALESCE(MAX(id), 0) FROM reward_events", default=0)
        # Attempts older than the last one counted (synced late from a phone) run a combo and a
        # sitting of their own, so the live ones are neither broken nor stretched by them.
        live_last = state["combo"]["last"]
        late = state["late"]
        touched: set[date] = set()
        with db.tx() as con:
            for a in pending:
                d = card_schedule.day_of(a["at"], tz)
                days[d] = days.get(d, 0) + 1
                touched.add(d)
                if a["earns"]:
                    if live_last is not None and a["at"] < live_last:
                        live = state["combo"], state["sitting"]
                        state["combo"], state["sitting"] = late["combo"], late["sitting"]
                        try:
                            events = _count(db, state, days, a, tz, mature)
                        finally:
                            late["combo"], late["sitting"] = state["combo"], state["sitting"]
                            state["combo"], state["sitting"] = live
                        state["combo"]["best"] = max(state["combo"]["best"], late["combo"]["best"])
                    else:
                        events = _count(db, state, days, a, tz, mature)
                    _record(con, a["at"], f"{a['table']}:{a['id']}", events)
                state["checkpoint"][a["table"]] = max(state["checkpoint"][a["table"]], a["id"])
            # A freeze spent on a day these attempts cover (practised offline, synced since) is given back.
            back = [f for f in state["frozen"] if date.fromisoformat(f) in touched]
            if back:
                state["frozen"] = [f for f in state["frozen"] if f not in back]
                state["freezes"] = min(state["freezes"] + len(back), MAX_FREEZES)
            con.execute(
                "INSERT INTO rewards_state (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
                (json.dumps(state), clock()),
            )
        return events_since(db, first_new)


def finished(db: DB, caught_up: bool, quick: bool, now: float | None = None) -> list[dict]:
    """A practice session ended: by practicing everything there was (which meets the daily goal
    too, if anything was practiced today), or by finishing a quick session."""
    counted = catch_up(db, now)
    now = clock() if now is None else now
    with _lock:
        state = _read(db)
        tz = card_schedule.zone()
        today = card_schedule.day_of(now, tz)
        events = []
        if caught_up and practice_days(db, state, tz).get(today):
            events += _goal_met(state, today)
        events += _unlock(state, {"caught_up": caught_up, "quick": quick, "goals": state["goals"]}, now)
        first_new = db.val("SELECT COALESCE(MAX(id), 0) FROM reward_events", default=0)
        with db.tx() as con:
            _record(con, now, "finished", events)
        _save(db, state)
        return counted + events_since(db, first_new)


def set_baseline(
    db: DB, *, xp: int = 0, days: dict[str, int] | None = None, freezes: int | None = None, frozen: list[str] | None = None,
    achievements: dict[str, float] | None = None, goals: int = 0, events: list[dict] | None = None,
    goal_day: str | None = None, freeze_earned: str | None = None,
) -> dict:
    """What another app earned before (Study Reader's rewards), added to Margin's: its XP,
    its practice days ({"2026-11-30": attempts}: only those not imported as card reviews, which
    count already), its freezes (replacing Margin's count), frozen days, achievements ({id: when}),
    daily goals met, and its history of rewards ([{kind, at, xp, ...}], stored as reward events
    without being shown as new). goal_day / freeze_earned: the last day (ISO) it met the daily goal
    and earned a freeze, so that day's goal or freeze is not earned again here. Setting it again
    replaces the earlier baseline."""
    load(db)
    with _lock:
        state = _read(db)
        old = state.get("baseline") or {}
        state["xp"] += int(xp) - int(old.get("xp", 0))
        state["goals"] += int(goals) - int(old.get("goals", 0))
        if freezes is not None:
            state["freezes"] = min(max(int(freezes), 0), MAX_FREEZES)
        state["frozen"] = sorted(set(state["frozen"]) | set(frozen or []))
        state["goal_day"] = max(state["goal_day"], goal_day or "")
        state["freeze_earned"] = max(state["freeze_earned"], freeze_earned or "")
        for k, at in (achievements or {}).items():
            k = achievement_key(k)
            state["achievements"][k] = min(at, state["achievements"].get(k, at))
        state["baseline"] = {"xp": int(xp), "goals": int(goals), "days": {str(k): int(v) for k, v in (days or {}).items()}}
        with db.tx() as con:
            con.execute("DELETE FROM reward_events WHERE ref = 'baseline'")
            for e in events or []:
                e = dict(e)
                kind, at = e.pop("kind"), float(e.pop("at"))
                con.execute(
                    "INSERT INTO reward_events (kind, at, xp, ref, payload) VALUES (?, ?, ?, 'baseline', ?)",
                    (kind, at, int(e.get("xp", 0)), json.dumps(e, ensure_ascii=False)),
                )
        _save(db, state)
        return state


def reset(db: DB, now: float | None = None) -> dict:
    """Start the rewards over (module docstring): XP, level, achievements, streak, freezes, goals
    met and the combo back to the start, counting only attempts after now. Learning data
    (card_reviews, attempts) is untouched, and so are the reward events (the record of what was
    earned, whose ids the page keeps)."""
    load(db, now)
    now = clock() if now is None else now
    with _lock:
        state = _defaults()
        state["since"] = now
        state["checkpoint"] = {
            "card_review": db.val("SELECT MAX(id) FROM card_reviews", default=0) or 0,
            "attempt": db.val("SELECT MAX(id) FROM attempts", default=0) or 0,
        }
        _save(db, state)
        return state


def events_since(db: DB, after_id: int, limit: int = 200) -> list[dict]:
    """Reward events after an id (not the baseline's), oldest first."""
    rows = db.all("SELECT * FROM reward_events WHERE id > ? AND ref IS NOT 'baseline' ORDER BY id LIMIT ?", [after_id, limit])
    return [{"id": r["id"], "kind": r["kind"], "at": r["at"], **json.loads(r["payload"] or "{}")} for r in rows]


def last_event_id(db: DB) -> int:
    return db.val("SELECT COALESCE(MAX(id), 0) FROM reward_events", default=0)


def goal_met_today(db: DB, now: float | None = None) -> bool:
    """Whether today's practice is done (the daily goal reached). Read-only: the daily reminder asks."""
    now = clock() if now is None else now
    state = _read(db) or _defaults()
    tz = card_schedule.zone()
    today = card_schedule.day_of(now, tz)
    if state["goal_day"] == today.isoformat() or today.isoformat() in state["goal_days"]:
        return True
    return practice_days(db, state, tz).get(today, 0) >= daily_goal()


def status(db: DB, now: float | None = None) -> dict:
    """For Today and Practice: level and XP, the streak and freezes, today against the goal, the
    calendar of recent weeks, the achievements and the current sitting."""
    now = clock() if now is None else now
    with _lock:
        state = _read(db) or load(db, now)
        tz = card_schedule.zone()
        days = practice_days(db, state, tz)
        today = card_schedule.day_of(now, tz)
        if _settle(state, days, today):
            _save(db, state)
    current = streak(days, _frozen(state), today)
    goal = daily_goal()
    start = today - timedelta(days=HEAT_WEEKS * 7 - 1)
    sitting = state["sitting"]
    live = sitting["last"] is not None and now - sitting["last"] < SITTING_PAUSE
    combo = state["combo"]
    combo_now = combo["n"] if combo["last"] is not None and now - combo["last"] < COMBO_PAUSE else 0
    return {
        "enabled": enabled(),
        **level(state["xp"]),
        "streak": current, "longest_streak": _longest(days), "freezes": state["freezes"], "max_freezes": MAX_FREEZES, "freeze_every": FREEZE_EVERY,
        "at_risk": current > 0 and today not in days, "lapsed": current == 0 and bool(days),
        "today": days.get(today, 0), "goal": goal, "goal_met": state["goal_day"] == today.isoformat() or days.get(today, 0) >= goal,
        "combo": combo_now, "multiplier": multiplier(combo_now),
        "sitting": {"attempts": sitting["n"], "xp": sitting["xp"], "best_combo": sitting["best"]} if live else None,
        "heat": {
            "start": start.isoformat(), "end": today.isoformat(),
            "days": [{"date": d.isoformat(), "count": n} for d, n in practice_days(db, state, tz, whole=True).items() if d >= start],
            "frozen": sorted(d for d in state["frozen"] if d >= start.isoformat()),
        },
        "achievements": [
            {"id": key, "icon": icon, "name": name, "desc": desc, "unlocked_at": state["achievements"].get(key)}
            for key, icon, name, desc, _, _ in ACHIEVEMENTS
        ],
        "last_event_id": last_event_id(db),
    }  # fmt: skip
