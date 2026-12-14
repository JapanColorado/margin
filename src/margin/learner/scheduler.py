"""What to do next.

Every possible activity is scored by its expected gain in verified mastery per minute, where
"verified mastery" of a node is P(mastered) x P(still retrievable a week from now):

  learn   a frontier node (never studied, all prerequisites learned): gains most of a node.
  prove   a node the placement quiz left borderline: a couple of fresh problems
          can settle it for a fraction of the time reading it anew takes. The same holds for a
          node marked read whose placement is still all there is to go on. "Borderline" is
          0.5 <= p < learned, and a node whose mastery came from the placement quiz alone counts
          as learned only from the quiz's "known" (0.90, model.PLACED_LEARNED), so one it placed
          at 0.80-0.90 is checked with the pair too instead of being skipped.
          A concept marked read waits for the placement quiz (`awaiting_placement`): it is
          no candidate at all until a quiz places it or an answer on it says something.
          A concept the learner marked as not known (model.mark_unknown) is learned like any
          frontier node (its section read again), and stays out of reviews until it is studied again.
  review  a studied node: the gain is how much a successful retrieval now lifts recall a week
          out, which is nothing for a fresh memory and a lot for one about to be lost. Topics
          the learner has been overconfident on are pulled forward.

Reviews and new material therefore compete on one scale (the plan's forecast uses the scores;
Practice orders its questions in learner/queue.py, and learner/practice.py holds a day to the
allowance of new concepts and the review cap). A review is always a surface the learner has
not seen; when the stock of those is empty the node is flagged for the "prepare" job and, only
as a last resort, an already-seen problem is reused (and counted for less by the learner model).
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Iterator

from fsrs import Rating

from ..config import get_settings
from ..db import DB
from ..util import jload
from ..util import now as _now
from . import model as lm

HORIZON_DAYS = 7.0
OVERCONFIDENCE_BOOST = 1.5  # review gain is multiplied by 1 + this x (stated confidence - hit rate)
OFF_PATH_WEIGHT = 0.35  # nodes outside the plan's path still count, but less
PROVE_MIN_P = 0.5
TARGET_SUCCESS = 0.8  # practice should succeed 70-90% of the time
DEFAULT_CONCEPT_MIN = 9.0
DEFAULT_REVIEW_MIN = 1.5


@dataclass
class Graph:
    nodes: dict[int, Any]
    order: list[int]  # book order
    parents: dict[int, list[tuple[int, float]]]
    children: dict[int, list[int]]
    related: dict[int, set[int]]  # contrasts_with / confused_with, both directions
    excluded: set[int]  # nodes of plain chapters (learner/ahead.plain_chapters): a Read-only book's, an experiment's reading-only arm
    chapters: dict[int, Any] = field(default_factory=dict)


# A read-only request that asks the same book's graph and stock many times (Today: each book's
# queue, plan, forecast and stock each load the graph) answers the repeats from memory inside
# `read_memo()`. Only for code that writes nothing these depend on: concepts, edges, chapters,
# items, attempts. What they return is shared, so callers must not change it (none does).
_MEMO: ContextVar[dict | None] = ContextVar("margin_scheduler_memo", default=None)


@contextmanager
def read_memo() -> Iterator[None]:
    token = _MEMO.set({})
    try:
        yield
    finally:
        _MEMO.reset(token)


def _memoised(key: tuple, load):
    memo = _MEMO.get()
    if memo is None:
        return load()
    if key not in memo:
        memo[key] = load()
    return memo[key]


def load_graph(db: DB, book_id: int) -> Graph:
    return _memoised(("graph", db.path, book_id), lambda: _load_graph(db, book_id))


def _load_graph(db: DB, book_id: int) -> Graph:
    rows = db.all(
        """SELECT n.*, c.ord AS ch_ord, c.number AS ch_number, c.title AS ch_title, c.study_completed_at AS ch_completed
           FROM nodes n JOIN chapters c ON c.id = n.chapter_id
           WHERE n.book_id = ? AND n.status = 'active' ORDER BY c.ord, n.ord, n.id""",
        [book_id],
    )
    nodes = {r["id"]: r for r in rows}
    parents: dict[int, list[tuple[int, float]]] = {i: [] for i in nodes}
    children: dict[int, list[int]] = {i: [] for i in nodes}
    related: dict[int, set[int]] = {i: set() for i in nodes}
    for e in db.all("SELECT src, dst, type, confidence FROM edges WHERE book_id = ? AND status = 'active'", [book_id]):
        if e["src"] not in nodes or e["dst"] not in nodes:
            continue
        if e["type"] == "prerequisite":
            parents[e["dst"]].append((e["src"], float(e["confidence"] or 0.7)))
            children[e["src"]].append(e["dst"])
        elif e["type"] in ("contrasts_with", "confused_with"):
            related[e["src"]].add(e["dst"])
            related[e["dst"]].add(e["src"])
    # Left out of teaching and scheduling: the concepts of plain chapters, read without stops or
    # practice. That is every chapter of a Read-only book (its map and practice are kept, unused,
    # until it is switched back to Study) except those a running experiment gives to Margin, and
    # the chapters a running experiment gives to reading only (experiment.py).
    from .ahead import plain_chapters

    plain = plain_chapters(db, book_id)
    excluded = {i for i, n in nodes.items() if n["chapter_id"] in plain}
    chapters = {c["id"]: c for c in db.all("SELECT * FROM chapters WHERE book_id = ?", [book_id])}
    return Graph(nodes, [r["id"] for r in rows], parents, children, related, excluded, chapters)


# ------------------------------------------------------------------ stock of unseen items


def unseen_items(db: DB, book_id: int, roles: tuple[str, ...] = ("variant", "recall")) -> dict[int, dict[str, list[Any]]]:
    """{node_id: {role: [item rows the learner has never attempted]}}"""
    return _memoised(("unseen", db.path, book_id, tuple(roles)), lambda: _unseen_items(db, book_id, roles))


def _unseen_items(db: DB, book_id: int, roles: tuple[str, ...]) -> dict[int, dict[str, list[Any]]]:
    marks = ",".join("?" * len(roles))
    rows = db.all(
        f"""SELECT i.* FROM items i WHERE i.book_id = ? AND i.status = 'verified' AND i.sealed = 0 AND i.role IN ({marks})
            AND i.node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.item_id = i.id) ORDER BY i.id""",
        [book_id, *roles],
    )
    out: dict[int, dict[str, list[Any]]] = {}
    for r in rows:
        out.setdefault(r["node_id"], {}).setdefault(r["role"], []).append(r)
    return out


def pick_item(db: DB, node_id: int, st: lm.State_, when: datetime, pool: dict[str, list[Any]] | None, exclude: set[int], roles: tuple[str, ...] = ("variant", "recall")) -> tuple[Any | None, bool]:
    """(item row, repeat?) for one retrieval of this node: an unseen surface whose predicted
    success rate is closest to the target; failing that, the surface seen longest ago."""
    recall = st.recall(when)
    cands = [r for role in roles for r in (pool or {}).get(role, []) if r["id"] not in exclude]
    if cands:
        def gap(r) -> float:
            return abs(lm.success_probability(st.p, recall, r["kind"], lm.n_options(r), lm.item_difficulty(r)) - TARGET_SUCCESS)

        return min(cands, key=lambda r: (round(gap(r), 3), r["id"])), False
    marks = ",".join("?" * len(roles))
    row = db.one(
        f"""SELECT i.*, (SELECT MAX(a.id) FROM attempts a WHERE a.item_id = i.id) AS last_attempt FROM items i
            WHERE i.node_id = ? AND i.status = 'verified' AND i.sealed = 0 AND i.role IN ({marks}) AND i.kind != 'free'
            ORDER BY last_attempt, i.id LIMIT 1""",
        [node_id, *roles],
    )
    if row is not None and row["id"] not in exclude:
        return row, True
    return None, False


# ------------------------------------------------------------------ time estimates


def concept_minutes(db: DB, book_id: int) -> float:
    """Minutes of reading it takes to meet one new concept: from the units the learner has read
    (their median, per concept introduced), else from the length of the book's units, else a
    default. Practice and reviews are counted separately (`review_minutes`)."""
    rows = db.all(
        """SELECT u.read_seconds, u.n_words, u.read_at, (SELECT COUNT(*) FROM reader_anchors a WHERE a.unit_id = u.id) AS n
           FROM reader_units u WHERE u.book_id = ?""",
        [book_id],
    )
    rows = [r for r in rows if r["n"] > 0]
    timed = sorted(r["read_seconds"] / 60 / r["n"] for r in rows if r["read_at"] is not None and r["read_seconds"] > 60)
    if len(timed) >= 3:
        return min(20.0, max(2.0, timed[len(timed) // 2]))
    if rows:
        from ..pipeline.reader import READING_WPM

        return min(20.0, max(2.0, sum(r["n_words"] for r in rows) / READING_WPM / sum(r["n"] for r in rows) * 1.3))  # the questions on the way add about a third
    return DEFAULT_CONCEPT_MIN


def review_minutes(db: DB) -> float:
    ms = lm.typical_latency_ms(db)
    return min(5.0, max(0.5, ms / 60000 + 0.4)) if ms else DEFAULT_REVIEW_MIN


# ------------------------------------------------------------------ candidates


def awaiting_lesson(db: DB, book_id: int, states: dict[int, lm.State_]) -> set[int]:
    """Concepts the learner marked as not known and has not been taught since. They are owed a
    lesson, not reviews: a stray answer (an offline session composed earlier, a queue left open)
    gives one a memory again, and that must not put it back in the review rotation untaught.
    Enough right answers to count as learned lift the mark."""
    return {nid for nid in lm.marked_unknown(db, book_id) if nid in states and not states[nid].learned}


def awaiting_placement(db: DB, book_id: int) -> set[int]:
    """Concepts marked read (read elsewhere, learner/marking.py) that wait for the placement quiz:
    nothing has shown yet whether they are known (no answer on them, no "not known" mark) and no
    placement quiz has placed them since they were marked. They stay out of Practice, neither
    served nor counted, until a quiz covers them (its verdict then decides, `candidates`) or an
    answer on them in the Reader does. One the quiz placed as known before it was marked keeps
    its reviews (`candidates`)."""
    from ..diagnostic.scope import EVIDENCE_SQL

    rows = db.all(
        f"""SELECT n.id FROM nodes n WHERE n.book_id = ? AND n.status = 'active' AND n.marked_read_at IS NOT NULL AND n.studied_at IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id AND e.source NOT IN {EVIDENCE_SQL})
              AND NOT EXISTS (SELECT 1 FROM learner_events e WHERE e.node_id = n.id AND e.source = 'diagnostic' AND e.ts >= n.marked_read_at)""",
        [book_id],
    )
    return {r["id"] for r in rows}


@dataclass
class Candidate:
    kind: str  # learn | prove | review
    node_id: int
    score: float
    gain: float
    minutes: float
    recall: float | None = None
    due: bool = False
    reason: str = ""
    ready: bool = True  # it can be done now (the concept's chapter can be read / a problem to review with exists)


def _learned(g: Graph, states: dict[int, lm.State_], nid: int) -> bool:
    """Enough to build on, as a prerequisite: learned, or of a chapter whose reading the learner
    has marked complete (POST /chapters/{id}/study-complete, or a whole chapter marked read:
    learner/marking.py). The learner's word that a chapter is done opens the reading after it, as
    it always has for a plain chapter's concepts, which are never practised; a concept read but
    not yet practised still waits in Practice as before."""
    return bool(g.nodes[nid]["ch_completed"]) or states[nid].learned


def candidates(
    db: DB, book_id: int, when: datetime | None = None, path: set[int] | None = None, g: Graph | None = None,
    states: dict[int, lm.State_] | None = None, assume_studied: set[int] | None = None,
) -> list[Candidate]:
    when = when or _now()
    assume_studied = assume_studied or set()
    s = get_settings()
    g = g or load_graph(db, book_id)
    states = states or lm.states_for_book(db, book_id)
    stock = unseen_items(db, book_id, ("variant", "recall"))
    # A node is ready to learn once its chapter can be read in the app: new material is met in
    # the book's own text (learner/reading.py), which needs only the chapter's pages.
    readable = {r["id"] for r in db.all("SELECT n.id FROM nodes n WHERE n.book_id = ? AND EXISTS (SELECT 1 FROM chunks c WHERE c.chapter_id = n.chapter_id)", [book_id])}
    c_min, r_min = concept_minutes(db, book_id), review_minutes(db)
    s0 = lm.first_stability()
    owed = awaiting_lesson(db, book_id, states)
    held = awaiting_placement(db, book_id)
    out: list[Candidate] = []
    for nid in g.order:
        if nid in g.excluded:
            continue
        n, st = g.nodes[nid], states[nid]
        if nid in held and not (st.placed and st.learned):
            continue  # marked read: waits for the placement quiz (a verdict of known from before keeps its reviews)
        w = 1.0 if path is None or nid in path else OFF_PATH_WEIGHT
        n_unseen = sum(len(v) for v in stock.get(nid, {}).values())
        # Marked read (read elsewhere) with the placement quiz still all there is to go on: its
        # verdict decides, as for a concept not read. Known: reviewed when its memory says;
        # borderline: the two-question check; not known: practised as just read. Any answer on
        # it since (st.placed is then False) decides instead. Until a quiz has placed it, it
        # waits (`awaiting_placement`, above).
        placed_read = st.placed and n["studied_at"] is not None and n["marked_read_at"] is not None
        checkable = st.p >= PROVE_MIN_P and len(stock.get(nid, {}).get("variant", [])) >= 2
        if st.stability is not None and st.last_review_at is not None and nid not in owed:
            recall = st.recall(when) or 0.0
            elapsed = (when - st.last_review_at).total_seconds() / 86400
            s_good, _, _ = lm.review(st.stability, st.difficulty, st.last_review_at, Rating.Good, when, s.target_retention)
            lift = (lm.retrievability(s_good, HORIZON_DAYS) or 0) - (lm.retrievability(st.stability, elapsed + HORIZON_DAYS) or 0)
            over = max(0.0, (st.calib_conf - st.calib_hit) / st.calib_n) if st.calib_n >= 3 else 0.0
            gain = w * st.p * max(0.0, lift) * (1 + OVERCONFIDENCE_BOOST * over)
            shaky = (n["studied_at"] is not None or nid in assume_studied) and not st.learned
            if shaky and placed_read and checkable:
                gain = w * st.p * (0.95 - st.p)
                out.append(Candidate("prove", nid, gain / (2 * r_min), gain, 2 * r_min, None, True, "borderline", ready=True))
                continue
            if shaky:
                gain += w * 0.5 * (lm.LEARNED - st.p)
            due = recall < s.target_retention or shaky
            reason = "shaky" if shaky else ("overconfident" if over > 0.15 and due else ("due" if due else "not due"))
            out.append(Candidate("review", nid, gain / r_min, gain, r_min, recall, due, reason, ready=n_unseen > 0))
            continue
        if n["studied_at"] is not None and placed_read and (st.learned or checkable):
            if st.learned:
                # Placed as known with no memory to say when to come back (the quiz gives a cleared
                # concept one, so this is rare): reviewed now, which starts one.
                gain = w * st.p * 0.5
                out.append(Candidate("review", nid, gain / r_min, gain, r_min, None, True, "due", ready=n_unseen > 0))
            else:
                gain = w * st.p * (0.95 - st.p)
                out.append(Candidate("prove", nid, gain / (2 * r_min), gain, 2 * r_min, None, True, "borderline", ready=True))
            continue
        if n["studied_at"] is not None:
            # Studied, but no graded retrieval yet (the session ended before practice): practise now.
            gain = w * 0.5 * max(0.05, lm.LEARNED - st.p)
            out.append(Candidate("review", nid, gain / r_min, gain, r_min, None, True, "shaky", ready=n_unseen > 0))
            continue
        if st.learned:
            continue  # cleared without study and no memory yet: nothing to do until evidence says otherwise
        if not all(_learned(g, states, p) for p, _ in g.parents[nid]):
            continue
        if st.p >= PROVE_MIN_P and len(stock.get(nid, {}).get("variant", [])) >= 2:
            gain = w * st.p * (0.95 - st.p)
            out.append(Candidate("prove", nid, gain / (2 * r_min), gain, 2 * r_min, None, True, "borderline", ready=True))
            continue
        gain = w * (0.9 - st.p) * (lm.retrievability(s0, HORIZON_DAYS) or 0.8)
        out.append(Candidate("learn", nid, gain / c_min, gain, c_min, None, False, "frontier", ready=nid in readable))
    out.sort(key=lambda c: -c.score)
    return out


def frontier_options(g: Graph, cands: list[Candidate], n: int = 3) -> list[Candidate]:
    """Up to n learnable nodes to choose between, from different chapters where possible."""
    learn = [c for c in cands if c.kind == "learn" and c.ready]
    out: list[Candidate] = []
    seen_chapters: set[int] = set()
    for c in learn:
        ch = g.nodes[c.node_id]["chapter_id"]
        if ch not in seen_chapters:
            out.append(c)
            seen_chapters.add(ch)
        if len(out) == n:
            return out
    for c in learn:
        if c not in out:
            out.append(c)
        if len(out) == n:
            break
    return out


def interleave(g: Graph, node_ids: list[int]) -> list[int]:
    """Order retrievals so the same node never comes twice in a row and confusable nodes
    (contrasts_with / confused_with) sit next to each other: choosing between them is the practice."""
    left = list(node_ids)
    out: list[int] = []
    while left:
        prev = out[-1] if out else None
        pick = next((x for x in left if prev is not None and x != prev and x in g.related.get(prev, ())), None)
        if pick is None:
            pick = next((x for x in left if x != prev), left[0])
        left.remove(pick)
        out.append(pick)
    return out


# ------------------------------------------------------------------ what the prepare job should write


def stock_needs(db: DB, book_id: int, when: datetime | None = None) -> dict[str, list[int]]:
    """Concepts already met whose stock of unseen problems is running low while they come due
    soon: {"review": [...]}. What the next sections need is learner/ahead.py's."""
    when = when or _now()
    s = get_settings()
    g = load_graph(db, book_id)
    states = lm.states_for_book(db, book_id)
    stock = unseen_items(db, book_id, ("variant", "recall"))
    soon = when + timedelta(days=s.prepare_lookahead_days)
    review: list[int] = []
    for nid in g.order:
        st = states[nid]
        if nid in g.excluded or (st.stability is None and g.nodes[nid]["studied_at"] is None):
            continue
        n_unseen = sum(len(v) for v in stock.get(nid, {}).values())
        if n_unseen < s.review_stock and (st.due_at is None or st.due_at <= soon or not st.learned):
            review.append(nid)
    return {"review": review}


def plan_path_or_none(db: DB, book_id: int, g: Graph | None = None) -> set[int] | None:
    from .plan import path_set

    return path_set(db, book_id, g)


def options_count(item: Any) -> int:
    return len(jload(item["payload"], {}).get("options_md") or [])
