"""Web Push for the installed phone app: the daily reminder, a content-free ping ("12 questions
are waiting").

The server holds a VAPID key pair (generated on first use, kept in the database). A ping
carries a kind, a count and a book id: never a question, an answer or anything about the
learner. It travels, encrypted, through the browser vendor's push service, which is the only
way a web app that is not open can be reached. Requires HTTPS on the phone side (a public
hostname behind Cloudflare Access, or `tailscale serve`).

Pings are sent by `tick()`, called once a minute by the server, at the local times each kind of
ping in `KINDS` names, when something waits for it. Each slot fires at most once. There is one
kind (plan decision 6): the daily reminder, at the time the learner set in Settings
(`reminder_at`, "HH:MM"; empty, the default, is off). It says how many questions Practice has
waiting across everything (due and new, concepts and cards), and is skipped when nothing waits or
the day's practice is done (the daily goal reached, when rewards are on).

A client that cannot receive Web Push (the Android app's WebView has no PushManager) polls
`due()` instead, through `GET /api/push/due`: the same slots and counts, read-only, with the
time of the next slot so it knows when to ask again. It shows each slot once itself.
"""

from __future__ import annotations

import base64
import json
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from .db import DB
from .util import jdump, jload, now_iso

log = logging.getLogger("margin.push")

WINDOW = timedelta(minutes=20)  # a slot missed by more than this (server was off) is skipped
# VAPID "sub": a contact for the push service, never a personal address. A server with a public hostname
# sets MARGIN_PUSH_CONTACT to it (https://...), which every push service accepts; the default is a placeholder.
CONTACT = os.environ.get("MARGIN_PUSH_CONTACT") or "mailto:margin-push@localhost"


def _vapid(db: DB):
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid

    stored = db.kv_get("vapid")
    if stored:
        v = Vapid.from_pem(stored["private_pem"].encode())
    else:
        v = Vapid()
        v.generate_keys()
        pub = v.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        stored = {"private_pem": v.private_pem().decode(), "public_key": base64.urlsafe_b64encode(pub).rstrip(b"=").decode()}
        db.kv_set("vapid", stored)
    return v, stored["public_key"]


def public_key(db: DB) -> str:
    """The application server key the browser needs to subscribe (base64url)."""
    return _vapid(db)[1]


def subscribe(db: DB, subscription: dict) -> None:
    endpoint = subscription.get("endpoint")
    keys = subscription.get("keys") or {}
    if not isinstance(endpoint, str) or not endpoint.startswith("https://") or not keys.get("p256dh") or not keys.get("auth"):
        raise ValueError("not a push subscription")
    db.run(
        "INSERT INTO push_subscriptions (endpoint, subscription, created_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET subscription = excluded.subscription, failures = 0",
        [endpoint, jdump({"endpoint": endpoint, "keys": {"p256dh": keys["p256dh"], "auth": keys["auth"]}}), now_iso()],
    )


def unsubscribe(db: DB, endpoint: str) -> None:
    db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint])


def _send_one(vapid, subscription: dict, payload: dict) -> int:
    """Blocking. Returns the HTTP status (0 on a network error)."""
    from pywebpush import WebPushException, webpush

    try:
        r = webpush(subscription_info=subscription, data=json.dumps(payload), vapid_private_key=vapid, vapid_claims={"sub": CONTACT}, ttl=3600, timeout=15)
        return getattr(r, "status_code", 201)
    except WebPushException as e:
        return getattr(e.response, "status_code", 0) if e.response is not None else 0
    except Exception as e:  # noqa: BLE001 - a push must never take the server down
        log.warning("push failed: %s", e)
        return 0


def send(db: DB, payload: dict) -> int:
    """Send one ping to every subscribed device. Returns how many accepted it."""
    vapid, _ = _vapid(db)
    sent = 0
    for row in db.all("SELECT * FROM push_subscriptions"):
        status = _send_one(vapid, jload(row["subscription"], {}), payload)
        if 200 <= status < 300:
            sent += 1
            db.update("push_subscriptions", row["id"], last_ok_at=now_iso(), failures=0)
        elif status in (404, 410):  # the browser dropped the subscription
            db.run("DELETE FROM push_subscriptions WHERE id = ?", [row["id"]])
        else:
            db.run("UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?", [row["id"]])
    return sent


def _at(local_now: datetime, hhmm: str) -> datetime:
    h, m = (int(x) for x in hhmm.split(":"))
    return local_now.replace(hour=h, minute=m, second=0, microsecond=0)


@dataclass(frozen=True)
class Kind:
    """One kind of ping: the local times it fires at (from the learner's settings) and how many
    things wait for it, with the book they are in (None: several, or it does not matter)."""

    times: Callable[[dict], list[str]]  # user settings -> ["HH:MM", ...]
    waiting: Callable[[DB], tuple[int, int | None]]  # db -> (how many wait, book id)


def _reminder_times(settings: dict) -> list[str]:
    t = settings.get("reminder_at") or ""
    return [t] if t else []


def _reminder_waiting(db: DB) -> tuple[int, int | None]:
    """What Practice has waiting over everything (as its page counts it: due, just read, prove it,
    cards due, new cards today), or 0 when the day's practice is done."""
    from . import rewards
    from .learner import practice

    if rewards.enabled() and rewards.goal_met_today(db):
        return 0, None
    c = practice.counts(db, practice.Mix())
    return c["due"] + c["practice"] + c["prove"] + c["cards_due"] + c["cards_new"], None


KINDS: dict[str, Kind] = {"reminder": Kind(times=_reminder_times, waiting=_reminder_waiting)}


def due_slots(settings: dict, local_now: datetime) -> list[tuple[str, str]]:
    """(kind, slot label) for every ping whose time has just come."""
    out = []
    day = local_now.date().isoformat()
    for kind, k in KINDS.items():
        for t in k.times(settings):
            if timedelta(0) <= local_now - _at(local_now, t) < WINDOW:
                out.append((kind, f"{day} {t}"))
    return out


def next_slot(settings: dict, local_now: datetime) -> datetime | None:
    """The start of the next slot strictly after `local_now` (today's or tomorrow's); None with no slots."""
    out = None
    for k in KINDS.values():
        for t in k.times(settings):
            s = _at(local_now, t)
            if s <= local_now:
                s += timedelta(days=1)
            out = s if out is None or s < out else out
    return out


def waiting(db: DB, kind: str) -> tuple[int, int | None] | None:
    """(count, book id) of what waits for a ping of this kind; None when nothing does."""
    n, book_id = KINDS[kind].waiting(db)
    return (n, book_id) if n else None


def due(db: DB) -> dict:
    """What a polling client should show now: the slots whose time has come, each with the same
    kind, count and book id a push would carry (n = 0: nothing waits, show nothing), and when the
    next slot starts. Read-only: it neither sends nor records anything, so each device keeps its own
    "shown once" record."""
    from .api.learn import local_now, user_settings

    settings = user_settings(db)
    loc = local_now()
    out = []
    for kind, slot in due_slots(settings, loc):
        best = waiting(db, kind)
        out.append({"kind": kind, "slot": slot, "n": best[0] if best else 0, "book_id": best[1] if best else None})
    nxt = next_slot(settings, loc)
    return {"due": out, "next_at": nxt.astimezone(timezone.utc).isoformat(timespec="seconds") if nxt else None}


def tick(db: DB) -> list[dict]:
    """Send whatever is due now. Safe to call as often as you like: each slot fires once."""
    from .api.learn import local_now, user_settings

    settings = user_settings(db)
    if db.val("SELECT COUNT(*) FROM push_subscriptions", default=0) == 0:  # notifications are per device: no device, no ping
        return []
    fired = []
    for kind, slot in due_slots(settings, local_now()):
        if db.one("SELECT 1 FROM push_log WHERE kind = ? AND slot = ?", [kind, slot]):
            continue
        best = waiting(db, kind)
        n_sent = send(db, {"kind": kind, "n": best[0], "book_id": best[1]}) if best else 0
        db.run("INSERT OR IGNORE INTO push_log (kind, slot, n_items, n_sent, ts) VALUES (?, ?, ?, ?, ?)", [kind, slot, best[0] if best else 0, n_sent, now_iso()])
        fired.append({"kind": kind, "slot": slot, "n_items": best[0] if best else 0, "n_sent": n_sent})
    return fired
