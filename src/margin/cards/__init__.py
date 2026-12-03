"""Cards: Study Reader's questions, moved into Margin. Anki-style cards (hand-made, imported or
made with Claude) in decks, each scheduled by its own FSRS, apart from the concept model.

- model.py: what a card is made of (its type and fields) and what practice shows of it;
- store.py: decks, card groups and cards in the database;
- schedule.py: FSRS per card, the day, the new-card cap, the queue and its scopes, replay;
- grading.py: checking an answer and the rating it earns;
- search.py: Anki-style search over cards;
- variants.py: a verified new version of a card after an attempt.
"""
