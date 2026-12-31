"""Shared by the card tests (tests/test_cards*.py): a fixed moment, a book, and a quiz's questions
made into cards (Study Reader's test fixtures, adapted)."""

from __future__ import annotations

from margin.cards import store

NOW = 1_800_000_000.0  # a fixed moment, so "today" is the same in every run

# Study Reader's test quiz, as cards.
QUIZ = [
    {"type": "choice", "question": "How many legs?", "choices": ["Six", "Seven", "$\\frac{15}{2}$"], "answer": 1, "explanation": "Page 1 says seven."},
    {"type": "truefalse", "question": "Store it near a window?", "answer": False},
    {"type": "calculation", "question": "Rinse time in $\\theta$ units?", "answer": "41", "unit": "s"},
    {"type": "short_answer", "question": "Why rinse?", "answer": "To calibrate.", "rubric": "mentions tea"},
]
SELF_CHECKS = [
    {"front": "How long is a zorblatt rinsed?", "back": "41 seconds, in cold tea."},
    {"front": "Where must a zorblatt never be stored?", "back": "- near a window"},
]


def add_book(db, title: str = "The Zorblatt Manual") -> int:
    return db.insert("books", title=title, format="pdf", source_path="/a.pdf", sha256=f"h-{title}", n_pages=3, created_at="2026-01-01T00:00:00+00:00")


def quiz_cards(db, book_id: int | None = None, now: float = NOW, deck: str = "Zorblatts", tags=()) -> list[int]:
    """The quiz's four questions as cards in one deck, added a second apart in order; their ids."""
    deck_id = store.ensure_deck(db, deck)
    ids = []
    for i, q in enumerate(QUIZ):
        g = store.add_group(db, q["type"], q, deck_id, tags=tags, book_id=book_id, page=1 if i == 0 else 2, now=now - 10 + i)
        ids += [c["id"] for c in store.group_cards(db, g)]
    return ids


def self_check_cards(db, now: float = NOW, deck: str = "Facts") -> list[int]:
    deck_id = store.ensure_deck(db, deck)
    ids = []
    for i, f in enumerate(SELF_CHECKS):
        g = store.add_group(db, "self_check", f, deck_id, now=now - 10 + i)
        ids += [c["id"] for c in store.group_cards(db, g)]
    return ids


def expected_after(db, card_id: int, rating: int, at: float) -> dict:
    """The schedule a card's rating at `at` should give: the stored one, reviewed once."""
    from margin.cards import schedule

    row = store.card(db, card_id)
    after = schedule._review(schedule.scheduler(db), schedule._fsrs_card(row, at), card_id, row["reps"], rating, at)
    return {**schedule.schedule_columns(after), "reps": row["reps"] + 1, "lapses": row["lapses"] + (rating == 1 and row["stage"] == 2)}


def assert_reveal_then_rate(db, card_id: int, at: float) -> None:
    """Revealing a card (a provisional Missed) and then rating it, any way and more than once, gives
    what rating the schedule it had would have."""
    from margin.cards import schedule

    expected = {rating: expected_after(db, card_id, rating, at) for rating in (1, 2, 3, 4)}
    rid = schedule.review(db, card_id, 1, now=at)
    for rating in (3, 1, 4, 2):
        schedule.rerate(db, rid, rating)
        row = store.card(db, card_id)
        assert {k: row[k] for k in expected[rating]} == expected[rating], rating


def _ids(v) -> list:
    return [] if v is None else list(v) if isinstance(v, (list, tuple)) else [v]


def card_next(params: dict | None = None) -> dict:
    """The cards' own queue in a scope, from cards/schedule.py: what GET /api/cards/practice/next
    returned before it was removed in December 2026 (Practice serves cards through
    /api/practice/next)."""
    from margin.api.cards import iso, practice_card, scope_of
    from margin.cards import schedule
    from margin.db import get_db

    p = params or {}
    d = get_db()
    scope = scope_of(_ids(p.get("deck")), _ids(p.get("book")), _ids(p.get("tag")), _ids(p.get("node")), _ids(p.get("card")))
    now = store.clock()
    skip, exclude = _ids(p.get("skip")), _ids(p.get("exclude"))
    row = schedule.next_card(d, scope, now, skip=skip, exclude=exclude)
    return {
        "card": practice_card(d, row, now) if row else None,
        "counts": schedule.counts(d, scope, now),
        "left": schedule.left_to_practice(d, scope, now, exclude=exclude),
        "next_due": iso(schedule.next_due(d, scope, now)),
    }


def card_scopes() -> dict:
    """Decks and books with their card counts, and today's new-card allowance: what
    GET /api/cards/scopes returned before it was removed in December 2026."""
    from margin.api.cards import deck_rows
    from margin.cards import schedule
    from margin.db import get_db

    d = get_db()
    now = store.clock()
    bc, secs = schedule.book_counts(d, now), schedule.sections(d, now)
    titles = {b["id"]: b["title"] for b in d.all("SELECT id, title FROM books")}
    return {
        "decks": deck_rows(d, now),
        "books": [{"id": b, "title": titles.get(b, ""), **c, "sections": secs.get(b, [])} for b, c in sorted(bc.items())],
        "counts": schedule.counts(d, when=now), "new_left_today": schedule.new_left_today(d, now), "new_per_day": schedule.new_per_day(d),
    }  # fmt: skip
