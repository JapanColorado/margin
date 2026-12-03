"""Decks, card groups and cards in the database (Study Reader's question tables, renamed so they
don't collide with Margin's `items` and `attempts`). Schedules are written by schedule.py.

Decks have full `A::B` names, and parents have rows. A group (card_groups) holds the fields and
tags of one or more cards and is never shown as such: editing it changes all its cards. Edits
never delete reviewed cards: `update_group` only adds cards for blanks or sides an edit
introduces, and drops only never-reviewed cards whose blank or side was removed.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from typing import Iterable

from ..db import DB
from ..util import now as _now
from . import model

DEFAULT_DECK = "Default"
# A card is in a chapter (id ?) when it is linked to one of the chapter's concepts, or, linked to
# none, when it is about the chapter's book and draws on a page in the chapter's range (cards keep
# 0-based pages, chapters 1-based ones). {c} qualifies the cards table.
IN_CHAPTER = (
    "EXISTS (SELECT 1 FROM chapters ch WHERE ch.id = ? AND ({c}node_id IN (SELECT n.id FROM nodes n WHERE n.chapter_id = ch.id) "
    "OR ({c}node_id IS NULL AND {c}book_id = ch.book_id AND {c}page + 1 BETWEEN ch.page_start AND ch.page_end)))"
)
# The deck with id ? and every deck under it.
SUBTREE = (
    "SELECT d2.id FROM decks d1 JOIN decks d2 ON d2.id = d1.id OR substr(d2.name, 1, length(d1.name) + 2) = d1.name || '::' "
    "WHERE d1.id = ?"
)


def clock() -> float:
    """Margin's clock (util.now, which tests move) as Unix seconds: the card tables' unit."""
    return _now().timestamp()


def deck_name(name: str) -> str:
    """A deck's full name tidied: levels stripped, empty ones dropped."""
    return "::".join(p.strip() for p in str(name).split("::") if p.strip())


def like(s: str) -> str:
    """Text for a LIKE pattern with ESCAPE '\\'."""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _chunks(items: list, size: int = 900):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def _marks(n: int) -> str:
    return ",".join("?" * n)


# ---------------------------------------------------------------- scopes


@dataclass
class Scope:
    """What a practice session (or a count) covers: the union of decks (with their subdecks),
    books, tags (a tag and the tags under it, e.g. a section tag Book::Chapter::Section), concepts,
    explicit card ids and chapters of a book (`IN_CHAPTER`). Empty: every card."""

    decks: list[int] = field(default_factory=list)
    books: list[int] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    nodes: list[int] = field(default_factory=list)
    cards: list[int] = field(default_factory=list)
    chapters: list[int] = field(default_factory=list)

    def empty(self) -> bool:
        return not (self.decks or self.books or self.tags or self.nodes or self.cards or self.chapters)

    def sql(self, alias: str = "") -> tuple[str, tuple]:
        """A SQL condition on cards (with `alias`, e.g. "c."; none means the table `cards`) and its
        arguments."""
        if self.empty():
            return "1", ()
        parts: list[str] = []
        args: list = []
        for ch in self.chapters:
            parts.append(IN_CHAPTER.format(c=alias or "cards."))
            args.append(ch)
        for d in self.decks:
            parts.append(f"{alias}deck_id IN ({SUBTREE})")
            args.append(d)
        if self.books:
            parts.append(f"{alias}book_id IN ({_marks(len(self.books))})")
            args += self.books
        for t in self.tags:
            parts.append(f"{alias}group_id IN (SELECT id FROM card_groups WHERE tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
            args += [f"% {like(t)} %", f"% {like(t)}::%"]
        if self.nodes:
            parts.append(f"{alias}node_id IN ({_marks(len(self.nodes))})")
            args += self.nodes
        if self.cards:
            parts.append(f"{alias}id IN ({_marks(len(self.cards))})")
            args += self.cards
        return "(" + " OR ".join(parts) + ")", tuple(args)


EVERYTHING = Scope()


# ---------------------------------------------------------------- decks


def decks(db: DB) -> list[sqlite3.Row]:
    """Every deck, parents before their children."""
    return db.all("SELECT * FROM decks ORDER BY name COLLATE NOCASE")


def deck(db: DB, deck_id: int) -> sqlite3.Row | None:
    return db.one("SELECT * FROM decks WHERE id = ?", [deck_id])


def deck_by_name(db: DB, name: str) -> sqlite3.Row | None:
    return db.one("SELECT * FROM decks WHERE name = ?", [deck_name(name)])


def ensure_deck(db: DB, name: str) -> int:
    """The deck with this full name ('A::B'), made along with its parents if need be."""
    with db.tx() as con:
        return _ensure_deck(con, name)


def _ensure_deck(con: sqlite3.Connection, name: str) -> int:
    name = deck_name(name) or DEFAULT_DECK
    parts = name.split("::")
    deck_id = 0
    for i in range(len(parts)):
        path = "::".join(parts[: i + 1])
        row = con.execute("SELECT id FROM decks WHERE name = ?", (path,)).fetchone()
        deck_id = row["id"] if row else con.execute("INSERT INTO decks (name, created_at) VALUES (?, ?)", (path, clock())).lastrowid
    return deck_id


def deck_subtree(db: DB, deck_id: int) -> list[int]:
    """The deck and all decks under it."""
    return [r[0] for r in db.all(SUBTREE, [deck_id])]


def rename_deck(db: DB, deck_id: int, name: str) -> int:
    """Rename (or move, by changing the path) a deck along with the decks under it. Renaming onto
    an existing deck merges into it. Returns the deck's id afterwards."""
    old = deck(db, deck_id)
    name = deck_name(name)
    if old is None or not name or name == old["name"]:
        return deck_id
    if name.startswith(old["name"] + "::"):
        raise ValueError("A deck can't be moved into itself.")
    with db.tx() as con:
        rows = con.execute(f"SELECT * FROM decks WHERE id IN ({SUBTREE})", (deck_id,)).fetchall()
        for row in sorted(rows, key=lambda r: len(r["name"])):
            target = name + row["name"][len(old["name"]) :]
            existing = con.execute("SELECT id FROM decks WHERE name = ?", (target,)).fetchone()
            if existing:
                con.execute("UPDATE cards SET deck_id = ? WHERE deck_id = ?", (existing["id"], row["id"]))
                con.execute("DELETE FROM decks WHERE id = ?", (row["id"],))
            else:
                if "::" in target:
                    _ensure_deck(con, target.rsplit("::", 1)[0])
                con.execute("UPDATE decks SET name = ? WHERE id = ?", (target, row["id"]))
    return deck_by_name(db, name)["id"]


def delete_deck(db: DB, deck_id: int) -> int:
    """Delete a deck, the decks under it, and all their cards. Returns how many cards went."""
    ids = deck_subtree(db, deck_id)
    if not ids:
        return 0
    with db.tx() as con:
        groups = [r[0] for r in con.execute(f"SELECT DISTINCT group_id FROM cards WHERE deck_id IN ({_marks(len(ids))})", ids)]
        n = con.execute(f"DELETE FROM cards WHERE deck_id IN ({_marks(len(ids))})", ids).rowcount
        con.execute(f"DELETE FROM decks WHERE id IN ({_marks(len(ids))})", ids)
        _drop_orphan_groups(con, groups)
    return n


# ---------------------------------------------------------------- groups and cards


def _insert_group(con, kind: str, fields: dict, tags: str, now: float, source_ref: str | None = None, created_at: float | None = None) -> int:
    return con.execute(
        "INSERT INTO card_groups (kind, fields, tags, sort_text, search_text, source_ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
        (kind, model.dumps(fields), tags, model.sort_text(kind, fields), model.search_text(kind, fields), source_ref, created_at or now, now),
    ).lastrowid


def _insert_card(con, group_id: int, ord: int, deck_id: int, kind: str, fields: dict, now: float, created_at: float | None = None, **cols) -> int:
    cols = {k: v for k, v in cols.items() if v is not None}
    names = ["group_id", "ord", "deck_id", "data", "due", "created_at", "updated_at", *cols]
    values = [group_id, ord, deck_id, model.dumps(model.card_data(kind, fields, ord)), created_at or now, created_at or now, now, *cols.values()]
    return con.execute(f"INSERT INTO cards ({', '.join(names)}) VALUES ({_marks(len(names))})", values).lastrowid


def add_group(
    db: DB,
    kind: str,
    fields: dict,
    deck_id: int,
    tags: Iterable[str] = (),
    book_id: int | None = None,
    node_id: int | None = None,
    page: int | None = None,
    now: float | None = None,
    created_at: float | None = None,
    source_ref: str | None = None,
) -> int:
    """A group and its cards (new); returns the group's id. Raises model.CardError if it makes no card."""
    model.check(kind, fields)
    now = clock() if now is None else now
    with db.tx() as con:
        group_id = _insert_group(con, kind, fields, model.join_tags(tags), now, source_ref, created_at)
        for ord in model.card_ords(kind, fields):
            _insert_card(con, group_id, ord, deck_id, kind, fields, now, created_at=created_at, book_id=book_id, node_id=node_id, page=page)
    return group_id


def group(db: DB, group_id: int) -> sqlite3.Row | None:
    return db.one("SELECT * FROM card_groups WHERE id = ?", [group_id])


def group_cards(db: DB, group_id: int) -> list[sqlite3.Row]:
    return db.all("SELECT * FROM cards WHERE group_id = ? ORDER BY ord", [group_id])


def update_group(db: DB, group_id: int, fields: dict | None = None, tags: Iterable[str] | None = None, kind: str | None = None, now: float | None = None) -> None:
    """Change a group's fields (and kind) and/or tags. Its cards are remade from the fields. A
    blank's number (or reverse side) the edit introduces gets a new card; one the group made
    before but no longer has a card for (deleted) isn't brought back. A card whose blank the
    edit removes goes if it was never reviewed; reviewed ones stay, showing what they did, so an
    edit can't lose practice history. A card whose shown data changes loses its new version."""
    g = group(db, group_id)
    if g is None:
        return
    now = clock() if now is None else now
    kind = kind or g["kind"]
    if fields is not None:
        model.check(kind, fields)
    with db.tx() as con:
        if tags is not None:
            con.execute("UPDATE card_groups SET tags = ?, updated_at = ? WHERE id = ?", (model.join_tags(tags), now, group_id))
        if fields is None:
            return
        before = set(model.card_ords(g["kind"], json.loads(g["fields"])))
        con.execute(
            "UPDATE card_groups SET kind = ?, fields = ?, sort_text = ?, search_text = ?, updated_at = ? WHERE id = ?",
            (kind, model.dumps(fields), model.sort_text(kind, fields), model.search_text(kind, fields), now, group_id),
        )
        cards = {c["ord"]: c for c in con.execute("SELECT * FROM cards WHERE group_id = ? ORDER BY ord", (group_id,)).fetchall()}
        ords = model.card_ords(kind, fields)
        first = next(iter(cards.values()), None)
        for ord in ords:
            data = model.dumps(model.card_data(kind, fields, ord))
            if ord in cards:  # a new version of what it was before is out of date
                con.execute(
                    "UPDATE cards SET variant = CASE WHEN data = ? THEN variant ELSE '' END, data = ?, updated_at = ? WHERE id = ?",
                    (data, data, now, cards[ord]["id"]),
                )
            elif ord not in before:
                _insert_card(
                    con, group_id, ord, first["deck_id"] if first else _ensure_deck(con, DEFAULT_DECK), kind, fields, now,
                    book_id=first["book_id"] if first else None, node_id=first["node_id"] if first else None, page=first["page"] if first else None,
                )
        gone = [
            c["id"] for o, c in cards.items()
            if o not in ords and not con.execute("SELECT 1 FROM card_reviews WHERE card_id = ? LIMIT 1", (c["id"],)).fetchone()
        ]  # fmt: skip
        if gone:
            con.execute(f"DELETE FROM cards WHERE id IN ({_marks(len(gone))})", gone)


def _drop_orphan_groups(con, group_ids) -> None:
    """Delete those of these groups that no card is left on."""
    for chunk in _chunks(list(group_ids)):
        con.execute(
            f"DELETE FROM card_groups WHERE id IN ({_marks(len(chunk))}) AND NOT EXISTS (SELECT 1 FROM cards WHERE cards.group_id = card_groups.id)",
            chunk,
        )


# ---------------------------------------------------------------- tags


def all_tags(db: DB) -> list[str]:
    tags: set[str] = set()
    for (t,) in db.all("SELECT DISTINCT tags FROM card_groups WHERE tags != ''"):
        tags.update(t.split())
    return sorted(tags, key=str.lower)


def add_tags(db: DB, group_ids, tags) -> None:
    """Tags are told apart without case: one already there in another case keeps its spelling."""

    def added(old: list[str]) -> list[str]:
        seen = {t.lower() for t in old}
        for t in tags:
            if t.lower() not in seen:
                seen.add(t.lower())
                old.append(t)
        return old

    _retag(db, group_ids, added)


def remove_tags(db: DB, group_ids, tags) -> None:
    drop = {t.lower() for t in tags}
    _retag(db, group_ids, lambda old: [t for t in old if t.lower() not in drop])


def rename_tag(db: DB, old: str, new: str) -> None:
    """Rename a tag and the tags under it (old::child); to "" removes them."""
    rows = db.all("SELECT id FROM card_groups WHERE tags LIKE ? ESCAPE '\\'", [f"% {like(old)}%"])

    def renamed(t: str) -> str:
        if t.lower() == old.lower():
            return new
        if t.lower().startswith(old.lower() + "::"):
            return new + t[len(old) :] if new else ""
        return t

    _retag(db, [r["id"] for r in rows], lambda tags: [renamed(t) for t in tags if renamed(t)])


def _retag(db: DB, group_ids, change) -> None:
    now = clock()
    with db.tx() as con:
        for chunk in _chunks(list(group_ids)):
            for r in con.execute(f"SELECT id, tags FROM card_groups WHERE id IN ({_marks(len(chunk))})", chunk).fetchall():
                joined = model.join_tags(change(r["tags"].split()))
                if joined != r["tags"]:
                    con.execute("UPDATE card_groups SET tags = ?, updated_at = ? WHERE id = ?", (joined, now, r["id"]))


# ---------------------------------------------------------------- cards


def card(db: DB, card_id: int) -> sqlite3.Row | None:
    return db.one("SELECT * FROM cards WHERE id = ?", [card_id])


def cards(db: DB, where: str = "1", args: Iterable = (), order: str = "id", limit: int = -1, scope: Scope = EVERYTHING) -> list[sqlite3.Row]:
    """Cards in a scope, filtered by a SQL condition on the cards table."""
    sql, sargs = scope.sql()
    return db.all(f"SELECT * FROM cards WHERE {sql} AND ({where}) ORDER BY {order} LIMIT ?", [*sargs, *args, limit])


def count_cards(db: DB, where: str = "1", args: Iterable = (), scope: Scope = EVERYTHING) -> int:
    sql, sargs = scope.sql()
    return db.val(f"SELECT COUNT(*) FROM cards WHERE {sql} AND ({where})", [*sargs, *args], 0)


def update_card(db: DB, card_id: int, **cols) -> None:
    db.update("cards", card_id, **cols)


def update_cards(db: DB, card_ids, **cols) -> None:
    if not cols:
        return
    sets = ", ".join(f"{k} = ?" for k in cols)
    with db.tx() as con:
        for chunk in _chunks(list(card_ids)):
            con.execute(f"UPDATE cards SET {sets} WHERE id IN ({_marks(len(chunk))})", (*cols.values(), *chunk))


def delete_cards(db: DB, card_ids) -> None:
    """Delete cards (their reviews go with them); a group no card is left on goes too."""
    card_ids = list(card_ids)
    with db.tx() as con:
        groups: list[int] = []
        for chunk in _chunks(card_ids):
            groups += [r[0] for r in con.execute(f"SELECT DISTINCT group_id FROM cards WHERE id IN ({_marks(len(chunk))})", chunk)]
            con.execute(f"DELETE FROM cards WHERE id IN ({_marks(len(chunk))})", chunk)
        _drop_orphan_groups(con, groups)


def reviews(db: DB, card_id: int) -> list[sqlite3.Row]:
    return db.all("SELECT * FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at, id", [card_id])


def data(row) -> dict:
    """A card row's data: what it shows as written."""
    return json.loads(row["data"])
