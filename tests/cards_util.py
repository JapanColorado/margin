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
