"""Practice: what to answer next, one question at a time (GET /api/practice/next).

This takes over the Director's ordering of retrievals. In order:

  1. due reviews, most overdue first;
  2. problems on concepts just read (studied, not yet known), most recently read first;
  3. "prove it" pairs: two fresh problems on a concept the placement quiz left borderline;
  4. with a chapter or a concept chosen, the rest of its unanswered problems (extra practice).

Each answer goes through the item-answer endpoint, which updates the learner model, so the next
call sees the new state: a review answered well is no longer due. A concept is served at most
DAILY_CAP times a day in each context, so a wrong answer does not bring it straight back over
and over (FSRS decides when it returns), and the concept answered last is not served twice in a
row while another is waiting in the same tier.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from ..db import DB
from ..util import now as _now
from . import model as lm
from . import plan as plan_mod
from . import scheduler as sch

DAILY_CAP = {"review": 1, "practice": 3, "prove": 2}
ROLES = {"review": ("variant", "recall"), "practice": ("variant",), "prove": ("variant",)}
CONTEXTS = ("review", "practice", "prove")


@dataclass
class Scope:
    """One book's concepts in Practice: the whole book, or the union of some of its chapters and
    concepts (chapter_id / node_id name one; chapter_ids / node_ids several)."""

    book_id: int
    chapter_id: int | None = None
    node_id: int | None = None
    chapter_ids: frozenset[int] = frozenset()
    node_ids: frozenset[int] = frozenset()

    @property
    def chapters(self) -> set[int]:
        return set(self.chapter_ids) | ({self.chapter_id} if self.chapter_id is not None else set())

    @property
    def nodes(self) -> set[int]:
        return set(self.node_ids) | ({self.node_id} if self.node_id is not None else set())

    @property
    def narrowed(self) -> bool:
        """Some chapters or concepts are chosen, not the whole book."""
        return bool(self.chapters or self.nodes)

    def holds(self, g: sch.Graph, nid: int) -> bool:
        chapters, nodes = self.chapters, self.nodes
        if not chapters and not nodes:
            return True
        return nid in nodes or g.nodes[nid]["chapter_id"] in chapters


@dataclass
class Slot:
    context: str  # review | practice | prove
    node_id: int
    reason: str  # due | overconfident | shaky | new | borderline | extra
    left: int  # how many more times today it may be served
    recall: float | None = None  # a due review: the concept's recall chance now
    studied: str = ""  # practice on what was just read: when it was read


def _day_start(when: datetime) -> datetime:
    from ..api.learn import day_start

    return day_start(when)


def _served_today(db: DB, book_id: int, since: datetime) -> tuple[dict[tuple[int, str], int], int | None, int]:
    """({(node_id, context): answers today}, the node answered last, answers today in all)."""
    rows = db.all(
        """SELECT i.node_id, a.context FROM attempts a JOIN items i ON i.id = a.item_id
           WHERE i.book_id = ? AND a.phase = 'answer' AND a.ts >= ? AND a.context IN ('review', 'practice', 'prove') AND i.node_id IS NOT NULL
           ORDER BY a.id""",
        [book_id, since.isoformat(timespec="seconds")],
    )
    out: dict[tuple[int, str], int] = {}
    for r in rows:
        out[(r["node_id"], r["context"])] = out.get((r["node_id"], r["context"]), 0) + 1
    return out, (rows[-1]["node_id"] if rows else None), len(rows)


def slots(db: DB, scope: Scope, when: datetime | None = None) -> tuple[list[Slot], dict, sch.Graph, dict[int, lm.State_]]:
    """The concepts waiting, in the order they are served, and what the counts are built from."""
    when = when or _now()
    g = sch.load_graph(db, scope.book_id)
    states = lm.states_for_book(db, scope.book_id)
    cands = sch.candidates(db, scope.book_id, when, plan_mod.path_set(db, scope.book_id, g), g, states)
    served, last, n_today = _served_today(db, scope.book_id, _day_start(when))
    # Concepts with something to answer at all (a review falls back to a problem seen before).
    has_items = {r["node_id"] for r in db.all("SELECT DISTINCT node_id FROM items WHERE book_id = ? AND status = 'verified' AND sealed = 0 AND role IN ('variant', 'recall') AND node_id IS NOT NULL", [scope.book_id])}

    def left(nid: int, context: str) -> int:
        return DAILY_CAP[context] - served.get((nid, context), 0)

    due: list[tuple[float, Slot]] = []
    fresh: list[tuple[str, Slot]] = []
    prove: list[Slot] = []
    for c in cands:
        nid = c.node_id
        if not scope.holds(g, nid) or nid not in has_items:
            continue
        st = states[nid]
        if c.kind == "review" and c.due:
            if c.reason == "shaky":
                if left(nid, "practice") > 0:
                    studied = g.nodes[nid]["studied_at"] or st.first_studied_at or ""
                    fresh.append((studied, Slot("practice", nid, "new" if st.stability is None else "shaky", left(nid, "practice"), studied=studied)))
            elif left(nid, "review") > 0:
                overdue = (when - st.due_at).total_seconds() if st.due_at is not None else (1 - (c.recall or 0)) * 86400
                due.append((overdue, Slot("review", nid, c.reason, left(nid, "review"), recall=c.recall)))
        elif c.kind == "prove" and left(nid, "prove") > 0:
            prove.append(Slot("prove", nid, "borderline", left(nid, "prove")))
    # A prove-it pair begun today is finished, even if its first answer already moved the concept
    # out of the borderline (the second problem is what confirms it).
    queued = {s.node_id for _, s in due} | {s.node_id for _, s in fresh} | {s.node_id for s in prove}
    begun = [nid for (nid, ctx), k in served.items() if ctx == "prove" and 0 < k < DAILY_CAP["prove"] and nid not in queued and nid in g.nodes and scope.holds(g, nid) and nid in has_items]
    prove = [Slot("prove", nid, "borderline", left(nid, "prove")) for nid in begun] + prove
    due.sort(key=lambda x: -x[0])
    fresh.sort(key=lambda x: x[0], reverse=True)
    out = [s for _, s in due] + [s for _, s in fresh] + prove
    counts = {"due": len(due), "practice": len(fresh), "prove": len(prove), "extra": 0, "answered_today": n_today, "last_node_id": last}

    if scope.narrowed:
        # Extra practice: the rest of the unanswered problems in what was chosen. A whole chapter
        # offers only the concepts already read or known; a concept chosen offers its own.
        taken = {s.node_id for s in out}
        pool = sch.unseen_items(db, scope.book_id, ("variant",))
        chosen = scope.nodes
        for nid in g.order:
            if nid in taken or not scope.holds(g, nid) or nid in g.excluded:
                continue
            if nid not in chosen and g.nodes[nid]["studied_at"] is None and not states[nid].learned:
                continue
            n = len(pool.get(nid, {}).get("variant", []))
            if n:
                out.append(Slot("practice", nid, "extra", n))
                counts["extra"] += n
    return out, counts, g, states


def _pick(db: DB, slot: Slot, st: lm.State_, when: datetime, pool: dict, used: set[int]) -> tuple[Any | None, bool]:
    if slot.reason == "extra":
        rows = [r for r in pool.get(slot.node_id, {}).get("variant", []) if r["id"] not in used]
        return (rows[0], False) if rows else (None, False)
    item, repeat = sch.pick_item(db, slot.node_id, st, when, pool.get(slot.node_id), used, ROLES[slot.context])
    if repeat and slot.context == "prove":
        return None, False  # "prove it" needs fresh problems
    return item, repeat


def _entry(g: sch.Graph, slot: Slot, row, repeat: bool) -> dict:
    from ..api.common import item_view

    n = g.nodes[slot.node_id]
    return {
        "kind": "item",
        "context": slot.context,
        "reason": slot.reason,
        "repeat": repeat,
        "node_id": slot.node_id,
        "node_name": n["name"],
        "chapter_id": n["chapter_id"],
        "item": item_view(row),
    }


def next_entry(db: DB, scope: Scope, when: datetime | None = None) -> dict:
    """{"next": entry | None, "counts": {...}}: the first slot that has a question to ask. Within a
    tier, the concept answered last waits for one other concept, if there is one."""
    from ..api.common import flag_unknown

    when = when or _now()
    order, counts, g, states = slots(db, scope, when)
    pool = sch.unseen_items(db, scope.book_id, ("variant", "recall"))
    last = counts.pop("last_node_id")
    found: list[tuple[Slot, Any, bool]] = []
    for slot in order:
        row, repeat = _pick(db, slot, states[slot.node_id], when, pool, set())
        if row is None:
            continue
        found.append((slot, row, repeat))
        if slot.node_id != last or len(found) > 1:
            break
    if not found:
        return {"next": None, "counts": counts}
    slot, row, repeat = found[0]
    if len(found) > 1 and found[0][0].node_id == last and found[1][0].context == found[0][0].context:
        slot, row, repeat = found[1]
    entry = _entry(g, slot, row, repeat)
    flag_unknown(db, [entry["item"]])
    return {"next": entry, "counts": counts}


def batch(db: DB, scope: Scope, n: int = 20, when: datetime | None = None) -> list[dict]:
    """Up to n questions in the order Practice would serve them if every answer were right, with no
    question twice: what the offline bundle carries. Confusable concepts sit next to each other
    within a tier (scheduler.interleave)."""
    when = when or _now()
    order, _counts, g, states = slots(db, scope, when)
    pool = sch.unseen_items(db, scope.book_id, ("variant", "recall"))
    used: set[int] = set()
    out: list[dict] = []
    for context in ("review", "practice", "prove"):
        tier = [s for s in order if s.context == context]
        by_node = {s.node_id: s for s in tier}
        per = {"review": 1, "practice": 2, "prove": 2}[context]
        seq = sch.interleave(g, [s.node_id for s in tier for _ in range(min(per, s.left))])
        for nid in seq:
            if len(out) >= n:
                return out
            slot = by_node[nid]
            row, repeat = _pick(db, slot, states[nid], when, pool, used)
            if row is None:
                continue
            used.add(row["id"])
            out.append(_entry(g, slot, row, repeat))
    return out


def due_forecast(db: DB, book_id: int, when: datetime | None = None, days: int = 14) -> list[dict]:
    """How many concepts fall due on each of the next `days` days (today includes the overdue)."""
    when = when or _now()
    g = sch.load_graph(db, book_id)
    out = []
    dues = [st.due_at for nid, st in lm.states_for_book(db, book_id).items() if st.due_at is not None and nid not in g.excluded]
    for d in range(days):
        lo, hi = when + timedelta(days=d), when + timedelta(days=d + 1)
        k = sum(1 for x in dues if (x < hi if d == 0 else lo <= x < hi))
        out.append({"date": lo.date().isoformat(), "n_due": k})
    return out

