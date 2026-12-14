"""Practice's one queue: concept problems (learner/queue.py) and cards (cards/schedule.py) in one
line (GET /api/practice/next). In order:

  1. due reviews from either side, the least likely to be recalled first: a concept's recall
     chance (its FSRS retrievability) against a card's own; at most the daily review cap of them
     (below), and cards in learning that are due, which the cap leaves alone;
  2. problems on concepts just read, most recently read first;
  3. "prove it" pairs on concepts the placement quiz left borderline;
  4. new cards, oldest first, while today's allowance lasts (cards.new_per_day);
  5. with chapters or concepts chosen, the rest of their unanswered problems (extra practice);
  6. cards in learning that fall due within the next few minutes (schedule.LEARN_AHEAD).

Two daily limits keep a day's share small (docs/overview.md, section 3). Both are counted per
practice day from what was answered (attempts, card_reviews), never stored:

- The allowance of new concepts (`review.new_concepts_per_day`): a concept just read, or left
  borderline by the placement quiz, that has never been answered in Practice (queue.Slot.new)
  enters only while today's allowance lasts, the most recently read (or placed) first. Answering
  it the first time introduces it (queue.introduced_since counts them); from then on it is served
  as before until it is learned, outside the allowance, as Anki's learning cards are. The rest
  wait quietly for later days: not counted as waiting, only as `new_later`. In a chosen chapter
  or concept they are offered as extra practice.
- The review cap (`review.max_reviews_per_day`): due concept reviews and due cards in review
  (stage 2) together, the least likely to be recalled first, less the reviews answered today
  (`reviews_left_today`); the rest are carried to later days. Cards in learning or relearning
  are never capped.

The limits are per day across every scope, applied within the scope asked for: a scope gets the
first of its own new concepts and reviews, up to what is left of each today (as new cards are
across decks). `counts`, `next_entry`, `scopes` (the picker's numbers), push.py's reminder and the
offline `batch` all go through them, so they agree.

A scope (`Mix`) is any union of decks (with their subdecks), books, chapters, card tags (sections)
and concepts; nothing chosen is everything. Decks and tags hold cards only; books, chapters and
concepts hold both their concepts and the cards about them.

Each side keeps its own rules: a concept is served at most queue.DAILY_CAP times a day in each
context, and the concept answered last waits for another in its tier; the card answered last waits
for any other question (schedule.next_card's skip). Whichever of the two was answered more recently
is the one held back.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from ..cards import schedule as cs
from ..cards import store
from ..config import get_settings
from ..db import DB
from ..util import now as _now
from ..util import parse_iso
from . import model as lm
from . import queue
from . import scheduler as sch

TIERS = ("due", "fresh", "prove", "new", "extra", "ahead")
CONCEPT_TIER = {"review": "due", "practice": "fresh", "prove": "prove"}


@dataclass(frozen=True)
class Mix:
    """What a Practice session covers (see the module's docstring)."""

    decks: tuple[int, ...] = ()
    books: tuple[int, ...] = ()
    chapters: tuple[int, ...] = ()
    tags: tuple[str, ...] = ()
    nodes: tuple[int, ...] = ()

    def empty(self) -> bool:
        return not (self.decks or self.books or self.chapters or self.tags or self.nodes)

    def card_scope(self) -> store.Scope:
        return store.Scope(decks=list(self.decks), books=list(self.books), tags=list(self.tags), nodes=list(self.nodes), chapters=list(self.chapters))

    def concept_scopes(self, db: DB) -> list[queue.Scope]:
        """One queue.Scope for every book whose concepts the mix holds."""
        if self.empty():
            return [queue.Scope(r["id"]) for r in db.all("SELECT id FROM books b WHERE EXISTS (SELECT 1 FROM nodes n WHERE n.book_id = b.id AND n.status = 'active') ORDER BY id")]
        whole = set(self.books)
        parts: dict[int, tuple[set[int], set[int]]] = {}
        for table, ids, k in (("chapters", self.chapters, 0), ("nodes", self.nodes, 1)):
            if not ids:
                continue
            for r in db.all(f"SELECT id, book_id FROM {table} WHERE id IN ({','.join('?' * len(ids))})", list(ids)):
                if r["book_id"] not in whole:
                    parts.setdefault(r["book_id"], (set(), set()))[k].add(r["id"])
        known = {r["id"] for r in db.all(f"SELECT id FROM books WHERE id IN ({','.join('?' * len(whole))})", list(whole))} if whole else set()
        out = [queue.Scope(b) for b in sorted(known)]
        out += [queue.Scope(b, chapter_ids=frozenset(ch), node_ids=frozenset(nd)) for b, (ch, nd) in sorted(parts.items())]
        return out

    def whole_book(self) -> int | None:
        """The book, when the mix is one whole book and nothing else."""
        if len(self.books) == 1 and not (self.decks or self.chapters or self.tags or self.nodes):
            return self.books[0]
        return None

    def one_book(self, db: DB) -> int | None:
        """The book, when the mix is some or all of one book's concepts (and their cards) and no
        decks or tags."""
        if self.empty() or self.decks or self.tags:
            return None
        books = {s.book_id for s in self.concept_scopes(db)}
        return books.pop() if len(books) == 1 else None


@dataclass
class Waiting:
    """Something in the queue: a concept's slot (with its book) or a card."""

    tier: str
    key: float  # order within the tier, smallest first
    slot: queue.Slot | None = None
    book_id: int | None = None
    card: Any = None
    review: bool = False  # a due review (a concept's, or a card's in review): within the daily review cap


@dataclass
class _Books:
    """What the concept side was built from, per book, to pick problems with."""

    graphs: dict[int, sch.Graph] = field(default_factory=dict)
    states: dict[int, dict] = field(default_factory=dict)
    pools: dict[int, dict] = field(default_factory=dict)

    def pool(self, db: DB, book_id: int) -> dict:
        if book_id not in self.pools:
            self.pools[book_id] = sch.unseen_items(db, book_id, ("variant", "recall"))
        return self.pools[book_id]


# ---------------------------------------------------------------- the daily limits


def max_reviews_per_day() -> int:
    return max(int(get_settings().max_reviews_per_day), 0)


def card_reviews_since(db: DB, since: float) -> int:
    """Cards reviewed in practice since `since` that were in review then: each card's first review
    in that time that did not introduce it. (A card's stage before a review is not stored; a card
    in learning carried over from an earlier day counts too, which is rare.)"""
    return db.val(
        """SELECT COUNT(*) FROM card_reviews r WHERE r.reviewed_at >= ? AND r.source IN ('practice', 'offline') AND r.was_new = 0
           AND NOT EXISTS (SELECT 1 FROM card_reviews p WHERE p.card_id = r.card_id AND p.reviewed_at >= ?
                           AND (p.reviewed_at < r.reviewed_at OR (p.reviewed_at = r.reviewed_at AND p.id < r.id)))""",
        [since, since], 0,
    )  # fmt: skip


def reviews_left_today(db: DB, when: datetime | None = None) -> int:
    """What is left of the daily review cap: the cap, less the concept reviews answered since the
    concepts' day began and the cards reviewed since the cards' day began (4 am)."""
    when = when or _now()
    done = queue.reviews_answered_since(db, queue._day_start(when)) + card_reviews_since(db, cs.day_start(when.timestamp()))
    return max(max_reviews_per_day() - done, 0)


@dataclass(frozen=True)
class Limits:
    """What is left today, across every scope: new concepts to introduce, reviews to serve."""

    new_left: int
    reviews_left: int


def limits(db: DB, when: datetime | None = None) -> Limits:
    when = when or _now()
    return Limits(queue.new_left_today(db, when), reviews_left_today(db, when))


def _cap_reviews(db: DB, waiting: list[Waiting], left: int, now: float) -> list[Waiting]:
    """The due reviews within what is left of today's cap, the least likely to be recalled first;
    everything else as it is."""
    reviews = [w for w in waiting if w.review]
    if len(reviews) <= left:
        return waiting
    for w in reviews:
        if w.card is not None:
            w.key = cs.retrievability(db, w.card, now) or 0.0
    reviews.sort(key=lambda w: w.key)
    later = {id(w) for w in reviews[left:]}
    return [w for w in waiting if id(w) not in later]


# ---------------------------------------------------------------- the two sides


def _concepts(db: DB, mix: Mix, when: datetime, new_left: int, extra_for_queued: bool = False) -> tuple[list[Waiting], dict, _Books]:
    """The concept side in a scope, within today's allowance of new concepts (`new_left`); due
    reviews are all there (the cap is applied with the cards')."""
    out: list[Waiting] = []
    counts = {"due": 0, "practice": 0, "prove": 0, "extra": 0, "answered_today": 0, "new_later": 0}
    books = _Books()
    scopes: dict[int, queue.Scope] = {}
    for scope in mix.concept_scopes(db):
        slots, c, g, states = queue.slots(db, scope, when, extra_for_queued)
        books.graphs[scope.book_id], books.states[scope.book_id] = g, states
        scopes[scope.book_id] = scope
        for k in ("extra", "answered_today"):
            counts[k] += c[k]
        fresh = prove = extra = 0
        for s in slots:
            if s.reason == "extra":
                out.append(Waiting("extra", extra, s, scope.book_id))
                extra += 1
            elif s.context == "review":
                out.append(Waiting("due", s.recall or 0.0, s, scope.book_id, review=True))
            elif s.context == "practice":
                # Most recently read first: queue.slots has them in that order within a book.
                out.append(Waiting("fresh", -_stamp(s.studied) + fresh * 1e-6, s, scope.book_id))
                fresh += 1
            else:
                out.append(Waiting("prove", prove, s, scope.book_id))
                prove += 1
    # Today's allowance of new concepts: the most recently read (or placed) first.
    new = sorted((w for w in out if w.slot.new), key=lambda w: w.slot.since, reverse=True)
    later = new[new_left:]
    if later:
        drop = {id(w) for w in later}
        out = [w for w in out if id(w) not in drop]
        counts["new_later"] = len(later)
        if not extra_for_queued:  # (with it, queue.slots has their extra practice already)
            for i, w in enumerate(later):
                # A chapter or concept chosen offers them as extra practice, as queue.slots does
                # the concepts outside the queue.
                b, nid, sc = w.book_id, w.slot.node_id, scopes[w.book_id]
                if not sc.narrowed or (nid not in sc.nodes and not queue.extra_ok(books.graphs[b], books.states[b], nid, set())):
                    continue
                n = len(sch.unseen_items(db, b, ("variant",)).get(nid, {}).get("variant", []))
                if n:
                    out.append(Waiting("extra", 1e6 + i, queue.Slot("practice", nid, "extra", n), b))
                    counts["extra"] += n
    counts["practice"] = sum(1 for w in out if w.tier == "fresh")
    counts["prove"] = sum(1 for w in out if w.tier == "prove")
    return out, counts, books


def _stamp(iso: str) -> float:
    try:
        return parse_iso(iso).timestamp() if iso else 0.0
    except ValueError:
        return 0.0


def _due_cards(db: DB, mix: Mix, now: float, recall: bool = True) -> list[Waiting]:
    """The due cards (all of them, to order by recall; `recall` False leaves the order to
    _cap_reviews, which needs it only when the cap is reached). Those in review count against
    the daily review cap."""
    rows = store.cards(db, cs.DUE, (cs.next_day(now), now), order="due, id", scope=mix.card_scope())
    return [Waiting("due", (cs.retrievability(db, r, now) or 0.0) if recall else 0.0, card=r, review=r["stage"] == 2) for r in rows]


def _more_cards(db: DB, mix: Mix, now: float, n_new: int = 2) -> list[Waiting]:
    """The next new cards while today's allowance lasts, and the learning ones due soon."""
    scope = mix.card_scope()
    out = []
    if cs.new_left_today(db, now):
        out += [Waiting("new", i, card=r) for i, r in enumerate(store.cards(db, cs.NEW, (), order="created_at, id", limit=n_new, scope=scope))]
    out += [Waiting("ahead", i, card=r) for i, r in enumerate(store.cards(db, f"{cs.AHEAD} AND due > ?", (now + cs.LEARN_AHEAD, now), order="due, id", limit=n_new, scope=scope))]
    return out


def order(waiting: list[Waiting]) -> list[Waiting]:
    rank = {t: i for i, t in enumerate(TIERS)}
    return sorted(waiting, key=lambda w: (rank[w.tier], w.key))


def cards_answered_today(db: DB, mix: Mix, now: float) -> int:
    where, args = mix.card_scope().sql("c.")
    return db.val(
        f"SELECT COUNT(*) FROM card_reviews r JOIN cards c ON c.id = r.card_id WHERE r.reviewed_at >= ? AND r.source != 'import' AND {where}",
        [cs.day_start(now), *args], default=0,
    )  # fmt: skip


def _today(db: DB, mix: Mix, when: datetime, *, recall: bool = True, extra_for_queued: bool = False) -> tuple[list[Waiting], dict, _Books]:
    """Today's share of a scope's concepts and due cards, within both daily limits (new cards and
    learning cards due soon are added by the caller), and the counts: the concepts' due / practice
    / prove / extra / new_later, the cards' due / new (within today's allowance) / total, and the
    answers given today."""
    now = when.timestamp()
    lim = limits(db, when)
    concept_side, c, books = _concepts(db, mix, when, lim.new_left, extra_for_queued)
    line = _cap_reviews(db, concept_side + _due_cards(db, mix, now, recall), lim.reviews_left, now)
    cc = cs.counts(db, mix.card_scope(), now)
    c["due"] = sum(1 for w in line if w.tier == "due" and w.slot is not None)
    c.update({"cards_due": sum(1 for w in line if w.tier == "due" and w.card is not None), "cards_new": cc["new"], "cards_total": cc["total"]})
    c["answered_today"] += cards_answered_today(db, mix, now)
    return line, c, books


def _last_answered(db: DB, when: datetime) -> tuple[str, int] | None:
    """What was answered last today: ("node", id) or ("card", id)."""
    since = queue._day_start(when)
    a = db.one(
        """SELECT i.node_id, a.ts FROM attempts a JOIN items i ON i.id = a.item_id
           WHERE a.phase = 'answer' AND a.ts >= ? AND a.context IN ('review', 'practice', 'prove') AND i.node_id IS NOT NULL
           ORDER BY a.id DESC LIMIT 1""",
        [since.isoformat(timespec="seconds")],
    )
    r = db.one("SELECT card_id, reviewed_at FROM card_reviews WHERE reviewed_at >= ? AND source = 'practice' ORDER BY reviewed_at DESC, id DESC LIMIT 1", [since.timestamp()])
    if a is None and r is None:
        return None
    if r is None or (a is not None and _stamp(a["ts"]) > r["reviewed_at"]):
        return ("node", a["node_id"])
    return ("card", r["card_id"])


def counts(db: DB, mix: Mix, when: datetime | None = None) -> dict:
    """What is waiting today in a scope, both sides, within the daily limits: the concepts' due /
    practice / prove / extra (and new_later, the new ones left for later days), the cards' due /
    new (within today's allowance) / total, and the answers given today."""
    when = when or _now()
    _line, c, _b = _today(db, mix, when, recall=False)
    return c


def line(db: DB, mix: Mix, when: datetime | None = None) -> tuple[list[Waiting], dict, _Books]:
    """Practice's queue in a scope as it stands, in order, with the counts."""
    when = when or _now()
    waiting, c, books = _today(db, mix, when)
    return order(waiting + _more_cards(db, mix, when.timestamp())), c, books


def next_entry(db: DB, mix: Mix, when: datetime | None = None) -> dict:
    """{"next": an item entry (queue._entry) or a card entry {"kind": "card", "reason", "card"} | None,
    "counts": as counts()}."""
    from ..api.cards import practice_card
    from ..api.common import flag_unknown

    when = when or _now()
    now = when.timestamp()
    queued, c, books = line(db, mix, when)
    last = _last_answered(db, when)

    def is_last(w: Waiting) -> bool:
        if last is None:
            return False
        return (last[0] == "card" and w.card is not None and w.card["id"] == last[1]) or (last[0] == "node" and w.slot is not None and w.slot.node_id == last[1])

    found: list[tuple[Waiting, Any, bool]] = []
    for w in queued:
        if w.card is not None:
            found.append((w, w.card, False))
        else:
            row, repeat = queue._pick(db, w.slot, books.states[w.book_id][w.slot.node_id], when, books.pool(db, w.book_id), set())
            if row is None:
                continue
            found.append((w, row, repeat))
        if not is_last(w):
            break
        if len(found) > 1:
            break
    if not found:
        return {"next": None, "counts": c}
    w, row, repeat = found[0]
    if len(found) > 1 and is_last(w):
        # The card answered last gives way to anything else; the concept answered last only to
        # another question of its tier.
        if w.card is not None or found[1][0].tier == w.tier:
            w, row, repeat = found[1]
    if w.card is not None:
        return {"next": {"kind": "card", "reason": w.tier, "card": practice_card(db, row, now)}, "counts": c}
    entry = {**queue._entry(books.graphs[w.book_id], w.slot, row, repeat), "book_id": w.book_id}
    flag_unknown(db, [entry["item"]])
    return {"next": entry, "counts": c}


def forecast(db: DB, mix: Mix, when: datetime | None = None, days: int = 7) -> list[dict]:
    """How much falls due on each of the next `days` practice days (cards' days: from 4 am), both
    sides: [{date, concepts, cards}]. Today's counts hold what is overdue."""
    when = when or _now()
    now = when.timestamp()
    tz = cs.zone()
    start = cs.day_start(now, tz)
    edges = [cs.day_after(start, d, tz) for d in range(days + 1)]
    dues: list[float] = []
    for scope in mix.concept_scopes(db):
        g = sch.load_graph(db, scope.book_id)
        for nid, st in lm.states_for_book(db, scope.book_id).items():
            if st.due_at is not None and nid not in g.excluded and nid in g.nodes and scope.holds(g, nid):
                dues.append(st.due_at.timestamp())
    where, args = mix.card_scope().sql()
    card_dues = [r["due"] for r in db.all(f"SELECT due FROM cards WHERE suspended = 0 AND stage > 0 AND due < ? AND {where}", [edges[-1], *args])]

    def bucket(xs: list[float]) -> list[int]:
        n = [0] * days
        for x in xs:
            for d in range(days):
                if x < edges[d + 1] and (d == 0 or x >= edges[d]):
                    n[d] += 1
                    break
        return n

    concepts, cards = bucket(dues), bucket(card_dues)
    return [{"date": cs.day_of(edges[d] + 1, tz).isoformat(), "concepts": concepts[d], "cards": cards[d]} for d in range(days)]


def scopes(db: DB, when: datetime | None = None) -> dict:
    """What the Practice page's picker offers, with what is waiting today in each: every deck
    (subdecks counted in), and every book with concepts or cards, opening onto its chapters in
    reading order and the section tags its cards carry (each placed in the chapter its first card's
    page is in; none: under the book). due: today's share of concepts and due cards, each row
    within the daily limits as `counts` applies them to that scope (its reviews up to what is left
    of the cap, its new concepts up to what is left of the allowance); new: new cards, within
    today's allowance."""
    from ..api.cards import deck_rows

    when = when or _now()
    now = when.timestamp()
    left = cs.new_left_today(db, now)
    lim = limits(db, when)
    # chapter id: [concept reviews due, new concepts, concepts in learning]
    concepts_in: dict[int, list[int]] = {}
    for scope in Mix().concept_scopes(db):
        slots, _c, g, _s = queue.slots(db, scope, when)
        for s in slots:
            t = concepts_in.setdefault(g.nodes[s.node_id]["chapter_id"], [0, 0, 0])
            t[0 if s.context == "review" else 1 if s.new else 2] += 1
    chapters = db.all("SELECT id, book_id, number, title, page_start, page_end FROM chapters ORDER BY book_id, ord, id")
    by_book: dict[int, list] = {}
    for ch in chapters:
        by_book.setdefault(ch["book_id"], []).append(ch)
    node_chapter = {r["id"]: r["chapter_id"] for r in db.all("SELECT id, chapter_id FROM nodes")}
    # A plain chapter (a Read-only book's, an experiment's reading-only one) is offered for its
    # cards only: its concepts are not practised.
    from .ahead import plain_chapters

    plain: set[int] = set().union(*(plain_chapters(db, r["id"]) for r in db.all("SELECT id FROM books")))
    with_nodes = {r["chapter_id"] for r in db.all("SELECT DISTINCT chapter_id FROM nodes WHERE status = 'active'")} - plain

    def chapter_of(book_id: int | None, page: int | None) -> int | None:
        if book_id is None or page is None:
            return None
        return next((ch["id"] for ch in by_book.get(book_id, []) if ch["page_start"] <= page + 1 <= ch["page_end"]), None)

    card_rows = db.all(
        f"""SELECT book_id, node_id, page, {cs.due_sql()} AS due, {cs.REVIEW_DUE} AS review, suspended = 0 AND stage = 0 AS new
            FROM cards WHERE book_id IS NOT NULL OR node_id IS NOT NULL""",
        [cs.next_day(now), now, cs.next_day(now)],
    )
    tally: dict[tuple[str, int], dict] = {}
    for r in card_rows:
        ch = node_chapter.get(r["node_id"]) if r["node_id"] is not None else chapter_of(r["book_id"], r["page"])
        keys = [("book", r["book_id"])] if r["book_id"] is not None else []
        if ch is not None:
            keys.append(("chapter", ch))
        for k in keys:
            t = tally.setdefault(k, {"due": 0, "review": 0, "new": 0, "total": 0})
            t["due"] += r["due"] or 0
            t["review"] += r["review"] or 0
            t["new"] += r["new"] or 0
            t["total"] += 1
    zero = {"due": 0, "review": 0, "new": 0, "total": 0}

    def share(concepts: list[int], cards: dict) -> int:
        """Today's share of a scope: its reviews (both sides) within the cap, its new concepts
        within the allowance, and what is in learning (both sides)."""
        reviews, new, learning = concepts
        return min(reviews + cards["review"], lim.reviews_left) + min(new, lim.new_left) + learning + cards["due"] - cards["review"]

    def concepts_of(chapter_ids) -> list[int]:
        return [sum(concepts_in.get(c, [0, 0, 0])[i] for c in chapter_ids) for i in range(3)]

    sections = cs.sections(db, now, review_cap=lim.reviews_left)
    titles = {b["id"]: b["title"] for b in db.all("SELECT id, title FROM books ORDER BY id")}
    books = []
    for book_id, title in titles.items():
        rows = []
        for ch in by_book.get(book_id, []):
            t = tally.get(("chapter", ch["id"]), zero)
            if ch["id"] not in with_nodes and not t["total"]:
                continue
            rows.append({"id": ch["id"], "number": ch["number"], "title": ch["title"], "due": share(concepts_of([ch["id"]]), t), "new": min(t["new"], left), "sections": []})
        loose = []
        placed = {r["id"]: r for r in rows}
        roots: dict[str, int | None] = {}
        for s in sections.get(book_id, []):
            s = {**s, "new": min(s["new"], left)}
            root = "::".join(s["tag"].split("::")[:2])
            if root not in roots:
                roots[root] = chapter_of(book_id, s["page"]) if s["parent"] is None else None
            ch = roots[root]
            (placed[ch]["sections"] if ch in placed else loose).append(s)
        t = tally.get(("book", book_id), zero)
        if not rows and not t["total"]:
            continue
        books.append({"id": book_id, "title": title, "due": share(concepts_of([ch["id"] for ch in by_book.get(book_id, [])]), t), "new": min(t["new"], left), "chapters": rows, "sections": loose})
    everything = cs.counts(db, store.EVERYTHING, now)
    all_cards = {"due": everything["due"], "review": store.count_cards(db, cs.REVIEW_DUE, (cs.next_day(now),))}
    return {
        "all": {"due": share(concepts_of(list(concepts_in)), all_cards), "new": everything["new"]},
        "decks": [{**d, "new": min(d["new"], left)} for d in deck_rows(db, now, review_cap=lim.reviews_left)],
        "books": books,
        "new_left_today": left,
        "new_per_day": cs.new_per_day(db),
    }


# ---------------------------------------------------------------- the offline batch

# Problems an offline batch carries for one concept in each tier: one review; two on a concept just
# read (online it is served up to three times a day while it stays shaky); a "prove it" pair.
BATCH_PER_CONCEPT = {"due": 1, "fresh": 2, "prove": 2}
BATCH_MIN = 20  # a narrowed scope with less than this waiting is filled up with extra practice
BATCH_MAX = 300


def batch(db: DB, mix: Mix, n: int | None = None, when: datetime | None = None) -> list[dict]:
    """What an offline batch carries: the entries Practice would serve in this scope if
    every answer were right, in its order, no question twice. Items are queue._entry dicts with
    their `book_id`; cards are {"kind": "card", "reason", "card"} as next_entry gives them. With n
    None, a day's worth: today's share in both schedulers, within the daily limits as Practice
    serves it (each concept with BATCH_PER_CONCEPT problems, the new cards today's allowance
    leaves, the cards in learning that fall due before the day ends), filled up to BATCH_MIN with extra practice when the scope is
    narrowed (also on the concepts already in it, as Practice offers once they are answered), at
    most BATCH_MAX. Several problems on one concept are spread out (each concept's
    first, then each one's second)."""
    from ..api.cards import practice_card

    when = when or _now()
    now = when.timestamp()
    today, _c, books = _today(db, mix, when, extra_for_queued=True)
    scope = mix.card_scope()
    cards: list[Waiting] = []
    left = cs.new_left_today(db, now)
    if left:
        cards += [Waiting("new", i, card=r) for i, r in enumerate(store.cards(db, cs.NEW, (), order="created_at, id", limit=left, scope=scope))]
    later = store.cards(db, "suspended = 0 AND stage IN (1, 3) AND due > ? AND due < ?", (now, cs.next_day(now)), order="due, id", scope=scope)
    cards += [Waiting("ahead", i, card=r) for i, r in enumerate(later)]

    used: set[int] = set()
    out: list[tuple[str, dict]] = []  # (tier, entry)
    for tier in TIERS:
        here = order([w for w in today + cards if w.tier == tier])
        rounds: list[list[tuple[Waiting, Any, bool]]] = []
        for w in here:
            if w.card is not None:
                rounds.append([(w, w.card, False)])
                continue
            per = w.slot.left if tier == "extra" else min(BATCH_PER_CONCEPT.get(tier, 1), w.slot.left)
            picks = []
            for _ in range(max(per, 0)):
                row, repeat = queue._pick(db, w.slot, books.states[w.book_id][w.slot.node_id], when, books.pool(db, w.book_id), used)
                if row is None:
                    break
                used.add(row["id"])
                picks.append((w, row, repeat))
            if picks:
                rounds.append(picks)
        k = 0
        while any(k < len(r) for r in rounds):
            for r in rounds:
                if k < len(r):
                    w, row, repeat = r[k]
                    if w.card is not None:
                        out.append((tier, {"kind": "card", "reason": tier, "card": practice_card(db, row, now)}))
                    else:
                        entry = {**queue._entry(books.graphs[w.book_id], w.slot, row, repeat), "book_id": w.book_id}
                        entry["item"]["can_mark_unknown"] = False  # marking a concept as not known needs the server
                        out.append((tier, entry))
            k += 1
    if n is None:
        day = [e for t, e in out if t != "extra"]
        extra = [e for t, e in out if t == "extra"]
        chosen = day + extra[: max(BATCH_MIN - len(day), 0)]
        # Keep Practice's order: the extra problems go where their tier does (before cards in learning).
        keep = {id(e) for e in chosen}
        return [e for _t, e in out if id(e) in keep][:BATCH_MAX]
    return [e for _t, e in out][: max(0, min(n, BATCH_MAX))]
