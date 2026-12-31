"""The import from Study Reader (imports/study_reader.py) and its pack (imports/study_reader_pack.py).

A small Study Reader data folder is made on Study Reader's own schema (tests/fixtures/
study_reader_schema.sql, copied from its db.py) with every kind of thing it holds, then packed and
imported, run again, and run dry."""

from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import timedelta
from pathlib import Path

import pytest
from fsrs import Card

from margin import rewards
from margin.cards import schedule, store
from margin.config import get_settings
from margin.imports import study_reader as sr
from margin.imports import study_reader_pack as pk
from margin.util import now_iso

from .cards_util import assert_reveal_then_rate
from .conftest import make_pdf

SCHEMA = (Path(__file__).parent / "fixtures" / "study_reader_schema.sql").read_text()
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
PNG2 = PNG[:-12] + b"\x00" + PNG[-11:]  # another image (its bytes differ)
DAY = 86400.0
MARGIN_HASH = "f" * 64  # the book Margin already has, by Study Reader's checksum

# The book Margin has, laid out in Reader units, with concepts (chapter 7 of an economics text).
UNIT_BLOCKS = [
    {"i": 0, "type": "heading", "md": "## 7.3 Long-run costs", "page": 3},
    {"i": 1, "type": "text", "md": "A firm has **increasing returns to scale** when doubling every input more than doubles its output.", "page": 3},
    {"i": 2, "type": "text", "md": "The marginal cost is the extra cost of producing one more unit of output.", "page": 4},
]
NODES = [
    ("returns_to_scale", "Returns to scale", "How output changes when every input is scaled up in the same proportion.", "doubling every input more than doubles its output"),
    ("marginal_cost", "Marginal cost", "The extra cost of producing one more unit of output.", "the extra cost of producing one more unit"),
    ("average_cost", "Average cost", "Total cost divided by the quantity produced.", "total cost divided by output"),
]


def sr_schedule(qid: int, attempts: list[tuple[int, float]]) -> dict:
    """The schedule Study Reader stores after these attempts, as Margin's own scheduler makes it
    (the same fuzz seed: Margin keeps Study Reader's ids), in Study Reader's columns."""
    sched = schedule.scheduler(None)
    c = Card(card_id=qid, due=schedule.dt(attempts[0][1]))
    for reps, (rating, t) in enumerate(attempts):
        c = schedule._review(sched, c, qid, reps, rating, t)
    cols = schedule.schedule_columns(c)
    return {
        "fsrs": cols["fsrs"], "stage": cols["stage"], "due": cols["due"], "reps": len(attempts), "lapses": 0,
        "stability": cols["stability"], "difficulty": cols["difficulty"], "last_attempt": cols["last_review"],
    }  # fmt: skip


def shifted(state: dict, days: float) -> dict:
    """A stored schedule with its due date moved (as Study Reader's own fuzz, or Anki, would)."""
    d = json.loads(state["fsrs"])
    due = state["due"] + days * DAY
    d["due"] = schedule.dt(due).isoformat()
    return {**state, "fsrs": json.dumps(d), "due": due}


class SR:
    """A Study Reader data folder being written."""

    def __init__(self, root: Path, books_at: Path):
        self.root = root
        root.mkdir(parents=True)
        (root / "media").mkdir()
        (root / "snippets").mkdir()
        self.con = sqlite3.connect(root / "study-reader.db", isolation_level=None)
        self.con.executescript(SCHEMA)
        self.books_at = books_at

    def insert(self, table: str, **cols) -> int:
        return self.con.execute(f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", list(cols.values())).lastrowid

    def update(self, table: str, id_: int, **cols) -> None:
        self.con.execute(f"UPDATE {table} SET {', '.join(f'{k} = ?' for k in cols)} WHERE id = ?", [*cols.values(), id_])

    def group(self, gid: int, kind: str, fields: dict, tags: str = "", t: float = 0.0) -> int:
        return self.insert("question_groups", id=gid, kind=kind, fields=json.dumps(fields), tags=f" {tags} " if tags else "", created_at=t, updated_at=t)

    def question(self, qid: int, gid: int, deck: int, *, ord: int = 0, book: int | None = None, page: int | None = None, state: dict | None = None, t: float = 0.0, **cols) -> int:
        state = state or {"fsrs": "", "stage": 0, "due": t, "reps": 0, "lapses": 0, "stability": None, "difficulty": None, "last_attempt": None}
        cols.setdefault("data", "{}")  # what Study Reader shows; Margin makes its own from the fields
        return self.insert("questions", id=qid, group_id=gid, ord=ord, deck_id=deck, book_id=book, page=page, created_at=t, updated_at=t, **state, **cols)


@pytest.fixture
def world(env, tmp_path, monkeypatch):
    """Margin with one book of its own (units, concepts) and a Study Reader folder. Yields a dict."""
    settings, db, _ = env
    monkeypatch.setenv("TZ", "Etc/UTC")
    now = store.clock()
    t0 = now - 30 * DAY

    # Margin's book, which Study Reader has too (matched by checksum).
    mb = db.insert("books", title="Microeconomics", format="pdf", source_path=str(tmp_path / "gone.pdf"), sha256=MARGIN_HASH, n_pages=12, created_at=now_iso())
    ch = db.insert("chapters", book_id=mb, number=7, ord=0, title="Costs", page_start=1, page_end=10)
    db.insert("reader_units", book_id=mb, chapter_id=ch, ord=0, title="Long-run costs", page_start=3, page_end=4, blocks=json.dumps(UNIT_BLOCKS), created_at=now_iso())
    chunk = db.insert("chunks", book_id=mb, chapter_id=ch, ord=0, section="7.3", page_start=3, page_end=4, text=" ".join(b["md"] for b in UNIT_BLOCKS))
    node_ids = {}
    for i, (key, name, desc, quote) in enumerate(NODES):
        node_ids[key] = db.insert("nodes", book_id=mb, chapter_id=ch, key=key, name=name, description=desc, ord=i)
        db.insert("node_citations", node_id=node_ids[key], chunk_id=chunk, quote=quote)

    books_at = tmp_path / "laptop"
    books_at.mkdir()
    pdf = make_pdf(books_at / "tiny.pdf")
    s = SR(tmp_path / "study-reader", books_at)
    # Books: one Margin lacks (added from its file), one it has (checksum), a web page whose file is gone.
    s.insert("books", id=1, hash=hashlib.sha256(pdf.read_bytes()).hexdigest(), path=str(pdf), title="Chance", page_count=2, last_page=1, finished_at=now - DAY, opened_at=now)
    s.insert("books", id=2, hash=MARGIN_HASH, path=str(books_at / "perloff.pdf"), title="Perloff - Microeconomics", page_count=12, last_page=5, opened_at=now)
    s.insert("books", id=3, hash="0" * 64, path=str(books_at / "gone.pdf"), title="A web page", page_count=1, last_page=0, source_url="https://example.org/elasticity", opened_at=now)
    s.insert("decks", id=1, name="Default", created_at=t0)
    s.insert("decks", id=2, name="Econ::Perloff", created_at=t0)
    s.insert("decks", id=3, name="Chance", created_at=t0)
    (s.root / "media" / "diagram.png").write_bytes(PNG)
    (s.root / "media" / "my pic (1).png").write_bytes(PNG2)
    (s.root / "media" / "unused.png").write_bytes(PNG)

    # 1: a self-check with an image, reviewed twice in Study Reader: replays to its stored schedule.
    a1 = [(3, t0), (3, t0 + 2 * DAY)]
    s.group(1, "self_check", {"front": 'What is shown? <img src="diagram.png">', "back": "A die"}, "chance", t0)
    s.question(1, 1, 3, book=1, page=0, state=sr_schedule(1, a1), t=t0)
    # 2: replays differently (Study Reader's older fuzz): its stored schedule must be kept.
    a2 = [(3, t0 + DAY), (4, t0 + 5 * DAY)]
    s.group(2, "both_ways", {"front": "Complement rule", "back": "One minus the probability"}, "chance", t0)
    s.question(2, 2, 3, book=1, page=1, state=shifted(sr_schedule(2, a2), 3), t=t0)
    s.question(3, 2, 3, ord=1, book=1, page=1, t=t0)  # its reverse side, new
    # 3: history from Anki (its schedule came with it).
    a4 = [(3, t0 - 200 * DAY), (3, t0 - 100 * DAY)]
    s.group(3, "fill_in", {"text": "A {{c1::fair}} die has {{c2::six}} faces"}, "chance anki::deck", t0)
    s.question(4, 3, 1, ord=0, state=shifted(sr_schedule(4, a4), -20), t=t0, anki_id=99)
    s.question(5, 3, 1, ord=1, t=t0, suspended=1, flag=2)
    # 4: Perloff cards on Margin's book: a clear concept, a vague one, one off every chapter.
    tag = "Perloff_-_Microeconomics::Chapter_7_Costs::7.3_Long-run_Costs"
    s.group(4, "self_check", {"front": "When does a firm have increasing returns to scale?", "back": "When doubling inputs more than doubles output."}, f"{tag} production::returns_to_scale", t0)
    s.question(6, 4, 2, book=2, page=2, t=t0)
    s.group(5, "self_check", {"front": "Define it.", "back": "As in the book."}, tag, t0)
    s.question(7, 5, 2, book=2, page=3, t=t0)
    s.group(6, "self_check", {"front": "Preface question", "back": "Yes"}, "", t0)
    s.question(8, 6, 2, book=2, page=11, t=t0)
    # 5: a question card, an image-labels card with an unservable file name, a bookless card,
    # one with an unchecked new version and one marked as having nothing to vary.
    s.group(7, "choice", {"type": "choice", "question": "Faces on a die?", "choices": ["4", "6"], "answer": 1}, "", t0)
    s.question(9, 7, 1, t=t0, variant=json.dumps({"type": "choice", "question": "Faces on a coin?", "choices": ["2", "3"], "answer": 0}))
    s.group(8, "image_labels", {"image": "my pic (1).png", "shapes": [{"ord": 1, "shape": "rect", "left": 0.1, "top": 0.1, "width": 0.2, "height": 0.2}]}, "", t0)
    s.question(10, 8, 1, t=t0, variant=json.dumps({"skip": True}))
    # 6: a group Margin cannot show (no front): skipped, its attempt counted as a practice day.
    s.group(9, "self_check", {"front": "", "back": "orphan"}, "", t0)
    s.question(11, 9, 1, t=t0)
    attempts = [(1, r, t) for r, t in a1] + [(2, r, t) for r, t in a2] + [(4, r, t) for r, t in a4] + [(11, 3, t0 + 3 * DAY)]
    for i, (q, rating, t) in enumerate(attempts, start=1):
        s.insert("attempts", id=i, question_id=q, rating=rating, source="anki" if q == 4 else ("chat" if i == 3 else "practice"),
                 response=json.dumps({"text": "six"}) if q == 2 else "", verdict="correct" if q == 2 else None, attempted_at=t, duration=4500, was_new=int(t in (a1[0][1], a2[0][1])))  # fmt: skip
    for q, last in ((1, a1[-1][1]), (2, a2[-1][1]), (4, a4[-1][1])):
        s.update("questions", q, last_attempt=last)

    # Chats: one on Margin's book quoting text (placeable) and an image, one on the missing web
    # page, one about a card, one throwaway.
    (s.root / "snippets" / "cut.png").write_bytes(PNG2)
    s.insert("chats", id=1, book_id=2, title="Returns to scale", created_at=t0, updated_at=t0 + 60)
    s.insert("messages", id=1, chat_id=1, role="user", text="What does this mean?", created_at=t0)
    s.insert("messages", id=2, chat_id=1, role="assistant", text="It means output grows faster.", created_at=t0 + 30)
    s.insert("snippets", id=1, message_id=1, kind="text", page=2, text="doubling every in-\nput more than doubles its output")
    s.insert("snippets", id=2, message_id=1, kind="image", page=3, text="", image_path=str(s.root / "snippets" / "cut.png"))
    s.insert("chats", id=2, book_id=3, title="Elasticity", created_at=t0, updated_at=t0)
    s.insert("messages", id=3, chat_id=2, role="user", text="Explain", created_at=t0)
    s.insert("snippets", id=3, message_id=3, kind="text", page=0, text="Price elasticity of demand measures responsiveness")
    s.insert("chats", id=3, book_id=1, question_id=2, title="About a card", created_at=t0, updated_at=t0)
    s.insert("messages", id=4, chat_id=3, role="user", text="Why?", created_at=t0)
    s.insert("chats", id=4, book_id=1, title="Scratch", throwaway=1, created_at=t0, updated_at=t0)
    s.insert("messages", id=5, chat_id=4, role="user", text="tmp", created_at=t0)
    # Notes: on Margin's book (placeable, with a ligature), and on the added book (no units: unplaced).
    s.insert("notes", id=1, book_id=2, page=3, text="The marginal cost is the extra cost of producing one more unit", rects="[]", body="**key** idea", created_at=t0, updated_at=t0)
    s.insert("notes", id=2, book_id=1, page=0, text="equally likely ordered pairs", rects="[]", body="36", created_at=t0, updated_at=t0)
    # Settings and rewards; and things not brought over.
    for k, v in {
        "practice_parameters": json.dumps(list(schedule.parameters(None))), "practice_desired_retention": "0.9", "practice_new_per_day": "15",
        "variants": "0", "daily_goal": "30",
        "gamify_state": json.dumps({"xp": 1234, "freezes": 1, "frozen": [], "goals": 3, "goal_day": "", "achievements": {"first": t0, "reviews_100": t0 + DAY}}),
    }.items():  # fmt: skip
        s.insert("settings", key=k, value=v)
    s.insert("calculations", book_id=1, expr="2+2", result="4", value="4", created_at=t0)
    s.insert("narrations", hash="h", page=0, key="k", text="Read aloud.")
    yield {"db": db, "settings": settings, "sr": s, "now": now, "t0": t0, "margin_book": mb, "nodes": node_ids, "tmp": tmp_path}
    s.con.close()


def pack_and_import(w, name: str = "pack.tar.gz", **kw) -> sr.Report:
    out = w["tmp"] / name
    if out.exists():
        out.unlink()
    pk.pack(w["sr"].root, out, log=lambda *_: None)
    return sr.run_import(out, **kw)


def card_of(db, qid: int):
    return db.one("SELECT * FROM cards WHERE source_ref = ?", [f"study-reader:question:{qid}"])


def test_import_brings_everything_and_reconciles(world):
    db, w = world["db"], world
    report = pack_and_import(w)
    assert report.ok, report.text()
    c = report.counts
    assert (c["decks"].source, c["decks"].present) == (3, 3)
    assert (c["card groups"].source, c["card groups"].present, dict(c["card groups"].skipped)) == (9, 8, {"Margin cannot show it: The front is empty.": 1})
    assert (c["cards"].source, c["cards"].present, sum(c["cards"].skipped.values())) == (11, 10, 1)
    assert (c["reviews"].source, c["reviews"].present, dict(c["reviews"].skipped)) == (7, 6, {"its card was not imported": 1})
    assert (c["books"].source, c["books"].present) == (3, 2)
    assert (c["chats"].source, c["chats"].present, c["messages"].present, c["passages"].present, c["notes"].present) == (4, 3, 4, 3, 2)
    assert set(report.not_taken) == {"calculations", "narrations"}

    # Books: added from its file (chapters from its bookmarks, no job), matched, missing.
    by_id = {b["id"]: b for b in report.books}
    assert by_id[1]["matched"] == "added" and by_id[2] == {"id": 2, "matched": "hash", "book_id": w["margin_book"], "note": None}
    assert by_id[3]["matched"] == "missing" and "https://example.org/elasticity" in by_id[3]["note"]
    added = by_id[1]["book_id"]
    assert db.one("SELECT title FROM books WHERE id = ?", [added])["title"] == "Chance"
    # A book brought over is Read only; the one matched to a book already here keeps its mode.
    assert db.val("SELECT mode FROM books WHERE id = ?", [added]) == "read" and db.val("SELECT mode FROM books WHERE id = ?", [w["margin_book"]]) == "study"
    assert db.val("SELECT COUNT(*) FROM chapters WHERE book_id = ?", [added]) == 2
    assert db.val("SELECT COUNT(*) FROM jobs") == 0 and db.val("SELECT COUNT(*) FROM llm_calls") == 0
    imp = db.one("SELECT * FROM book_imports WHERE source_ref = 'study-reader:book:1'")
    assert (imp["book_id"], imp["last_page"], imp["finished_at"] is not None) == (added, 2, True)
    gone = db.one("SELECT * FROM book_imports WHERE source_ref = 'study-reader:book:3'")
    assert gone["book_id"] is None and gone["source_url"] == "https://example.org/elasticity"

    # Cards keep Study Reader's ids, deck, tags, flags, suspension, page and book.
    c1, c5, c9, c10 = card_of(db, 1), card_of(db, 5), card_of(db, 9), card_of(db, 10)
    assert c1["id"] == 1 and c1["book_id"] == added and c1["page"] == 0
    assert store.deck(db, c1["deck_id"])["name"] == "Chance"
    assert (c5["suspended"], c5["flag"], c5["book_id"]) == (1, 2, None)
    assert db.one("SELECT tags FROM card_groups WHERE id = 3")["tags"] == " chance anki::deck "
    assert store.deck_by_name(db, "Econ") is not None  # a parent deck made for Econ::Perloff
    # Images: copied, and named by Margin's media URL; an unservable name renamed by its content.
    g1 = json.loads(db.one("SELECT fields FROM card_groups WHERE id = 1")["fields"])
    assert '<img src="/api/media/diagram.png">' in g1["front"]
    assert (get_settings().home / "media" / "diagram.png").read_bytes() == PNG
    image = json.loads(db.one("SELECT fields FROM card_groups WHERE id = 8")["fields"])["image"]
    name = image.removeprefix("/api/media/")
    assert name == hashlib.sha256(PNG2).hexdigest()[:24] + ".png" and (get_settings().home / "media" / name).exists()
    assert not (get_settings().home / "media" / "unused.png").exists()
    assert report.media["renamed"] == 1 and report.media["unused"] == 1
    # New versions: only "nothing to vary" marks come over.
    assert (c9["variant"], json.loads(c10["variant"])) == ("", {"skip": True})

    # Reviews keep rating, response, verdict, time, duration, introduction; source "import".
    r = db.all("SELECT * FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at", [card_of(db, 2)["id"]])
    assert [(x["rating"], x["source"], x["response"], x["verdict"], x["duration"], x["was_new"]) for x in r] == [
        (3, "import", '{"text": "six"}', "correct", 4500, 1), (4, "import", '{"text": "six"}', "correct", 4500, 0)
    ]

    # Schedules: the card that replays the same; the one that doesn't keeps Study Reader's, reported.
    sr_due = dict(w["sr"].con.execute("SELECT id, due FROM questions").fetchall())
    for qid in (1, 2, 3, 4, 5, 6, 9, 10):
        assert card_of(db, qid)["due"] == pytest.approx(sr_due[qid], abs=1), qid
    assert report.schedules["same"] == 1 and report.schedules["differ"] == 2
    causes = {d["source_ref"]: d["cause"] for d in report.differs}
    assert causes == {"study-reader:question:2": "replay differs", "study-reader:question:4": "history from Anki"}
    assert report.schedules["due_mismatch"] == 0

    # Settings, and the rewards baseline.
    s = get_settings()
    assert (s.cards_new_per_day, s.cards_variants, s.rewards_daily_goal) == (15, False, 30)
    assert len(db.kv_get(schedule.PARAMETERS_KEY)) == 21
    assert db.kv_get("user_settings")["timezone"] == "Etc/UTC"
    st = rewards.status(db)
    assert st["xp"] == 1234
    unlocked = {a["id"] for a in st["achievements"] if a["unlocked_at"]}
    assert {"first", "attempts_100"} <= unlocked
    days = rewards.practice_days(db)
    orphan_day = schedule.day_of(w["t0"] + 3 * DAY)
    assert days[orphan_day] >= 1  # the attempt whose card was skipped still counts as practice

    # Concepts: the clear Perloff card linked, the vague and the off-chapter ones not.
    assert card_of(db, 6)["node_id"] == w["nodes"]["returns_to_scale"]
    assert card_of(db, 7)["node_id"] is None and card_of(db, 8)["node_id"] is None
    assert (report.concepts["linked"], report.concepts["unsure"], report.concepts["no_chapter"]) == (1, 1, 1)

    # Chats as transcripts; passages and notes anchored where the book has units.
    chat = db.one("SELECT * FROM chats WHERE source_ref = 'study-reader:chat:1'")
    assert (chat["book_id"], chat["title"]) == (w["margin_book"], "Returns to scale")
    assert [m["role"] for m in db.all("SELECT role FROM messages WHERE chat_id = ? ORDER BY id", [chat["id"]])] == ["user", "assistant"]
    p_text = db.one("SELECT * FROM passages WHERE source_ref = 'study-reader:snippet:1'")
    assert p_text["unit_id"] is not None and (p_text["start_block"], p_text["page"]) == (1, 3)
    p_img = db.one("SELECT * FROM passages WHERE source_ref = 'study-reader:snippet:2'")
    assert p_img["kind"] == "image" and (get_settings().home / "media" / p_img["image"]).read_bytes() == PNG2
    p_gone = db.one("SELECT * FROM passages WHERE source_ref = 'study-reader:snippet:3'")
    assert p_gone["unit_id"] is None and p_gone["book_id"] is None and p_gone["page"] == 1 and p_gone["quote"].startswith("Price elasticity")
    assert db.one("SELECT card_id FROM chats WHERE source_ref = 'study-reader:chat:3'")["card_id"] == card_of(db, 2)["id"]
    assert db.one("SELECT 1 FROM chats WHERE source_ref = 'study-reader:chat:4'") is None
    n1 = db.one("SELECT * FROM notes WHERE source_ref = 'study-reader:note:1'")
    assert n1["unit_id"] is not None and n1["start_block"] == 2 and n1["body"] == "**key** idea"
    n2 = db.one("SELECT * FROM notes WHERE source_ref = 'study-reader:note:2'")
    assert n2["unit_id"] is None and n2["book_id"] == added and n2["page"] == 1
    assert "thirty six" in n2["context_before"].lower() or "dice" in n2["context_before"].lower()


def test_running_again_adds_only_what_is_new(world):
    db, w, s = world["db"], world, world["sr"]
    pack_and_import(w)
    n_reviews = db.val("SELECT COUNT(*) FROM card_reviews")
    xp = rewards.status(db)["xp"]

    # In Margin: a review of card 1 of its own (it earns XP).
    later = w["now"] - 2 * DAY
    schedule.review(db, card_of(db, 1)["id"], 3, now=later, source="practice")
    rewards.catch_up(db, now=later)
    own_xp = rewards.status(db)["xp"] - xp
    assert own_xp > 0
    # In Study Reader meanwhile: a new attempt on card 2, a new card, an edited card, a new message.
    t = w["now"] - DAY
    s.insert("attempts", id=100, question_id=2, rating=3, source="practice", response="", attempted_at=t, duration=2, was_new=0)
    s.update("questions", 2, due=t + 9 * DAY, last_attempt=t, reps=3)
    s.group(20, "self_check", {"front": "New one", "back": "Yes"}, "", t)
    s.question(20, 20, 1, t=t)
    s.update("question_groups", 1, fields=json.dumps({"front": 'What is shown now? <img src="diagram.png">', "back": "A die"}), updated_at=t)
    s.insert("messages", id=6, chat_id=1, role="user", text="And then?", created_at=t)
    gamify = json.loads(s.con.execute("SELECT value FROM settings WHERE key = 'gamify_state'").fetchone()[0])
    s.con.execute("UPDATE settings SET value = ? WHERE key = 'gamify_state'", [json.dumps({**gamify, "xp": 1244})])

    report = pack_and_import(w, "again.tar.gz")
    assert report.ok, report.text()
    c = report.counts
    assert (c["reviews"].new, c["reviews"].updated) == (1, 0)
    assert (c["cards"].new, c["card groups"].new, c["card groups"].updated, c["messages"].new) == (1, 1, 1, 1)
    assert (c["decks"].new, c["chats"].new, c["passages"].new, c["notes"].new, c["books"].new) == (0, 0, 0, 0, 0)
    assert db.val("SELECT COUNT(*) FROM card_reviews") == n_reviews + 2  # Margin's own + the new attempt, nothing doubled
    assert "now" in json.loads(db.one("SELECT fields FROM card_groups WHERE id = 1")["fields"])["front"]
    # Card 1 has Margin's own review: replayed from the merged log.
    c1 = card_of(db, 1)
    assert c1["reps"] == 3 and report.schedules["merged"] == 1
    # XP: Study Reader's new total once, plus Margin's own; never Study Reader's twice.
    assert rewards.status(db)["xp"] == 1244 + own_xp

    # A third run with nothing new changes nothing.
    again = pack_and_import(w, "third.tar.gz")
    assert again.ok
    assert all(k.new == 0 and k.updated == 0 for k in again.counts.values()), again.text()


def test_a_kept_schedule_survives_reveal_then_rate(world):
    db, w = world["db"], world
    # One learned with no attempts (copied as it is), beside the two whose replay differs (2, 4).
    w["sr"].group(30, "self_check", {"front": "Copied", "back": "Yes"}, "", w["t0"])
    w["sr"].question(30, 30, 1, state=sr_schedule(30, [(3, w["t0"]), (3, w["t0"] + 2 * DAY)]), t=w["t0"])
    report = pack_and_import(w)
    assert (report.schedules["copied"], report.schedules["differ"], report.schedules["same"]) == (1, 2, 1)
    columns = ("fsrs", "stage", "due", "stability", "difficulty", "last_review", "reps", "lapses")
    for qid in (1, 2, 4, 30):
        before = card_of(db, qid)
        schedule.rebuild_card(db, before["id"])
        after = card_of(db, qid)
        assert {k: before[k] for k in columns} == {k: after[k] for k in columns}, qid
    # Imported again before any review here: the same report, and one starting state a card.
    starts = "SELECT card_id, state, at FROM card_reschedules WHERE kind = 'start' ORDER BY card_id"
    first = [tuple(r) for r in db.all(starts)]
    assert [r[0] for r in first] == [2, 4, 30]
    again = pack_and_import(w, "again.tar.gz")
    assert (again.schedules["copied"], again.schedules["differ"], again.schedules["same"]) == (1, 2, 1)
    assert [tuple(r) for r in db.all(starts)] == first
    for qid in (1, 2, 4, 30):
        assert_reveal_then_rate(db, card_of(db, qid)["id"], w["now"])
    # And again after Margin's own reviews: the merged replay starts from it too.
    due = card_of(db, 2)["due"]
    pack_and_import(w, "third.tar.gz")
    assert card_of(db, 2)["due"] == due


def test_dry_run_keeps_nothing(world):
    db, w = world["db"], world
    config = (get_settings().home / "config.toml").read_text()
    report = pack_and_import(w, dry_run=True)
    assert report.ok and report.dry_run and report.counts["cards"].new == 10
    assert "dry run" in report.text()
    assert db.val("SELECT COUNT(*) FROM cards") == 0 and db.val("SELECT COUNT(*) FROM chats") == 0
    assert db.val("SELECT COUNT(*) FROM books") == 1 and db.val("SELECT COUNT(*) FROM book_imports") == 0
    assert db.kv_get("user_settings") is None and db.kv_get(schedule.PARAMETERS_KEY) is None
    assert (get_settings().home / "config.toml").read_text() == config and get_settings().cards_new_per_day == 20
    assert not (get_settings().home / "media").exists() or not any((get_settings().home / "media").iterdir())
    assert not any((get_settings().home / "books").iterdir())
    assert db.one("SELECT state FROM rewards_state") is None


def test_real_run_backs_up_first_and_book_map(world):
    db, w = world["db"], world
    # Study Reader's web page, matched by hand to a book Margin has.
    other = db.insert("books", title="Elasticity notes", format="pdf", source_path="/x.pdf", sha256="1" * 64, n_pages=1, created_at=now_iso())
    report = pack_and_import(w, book_map={3: other})
    assert report.backup and Path(report.backup).exists()
    with closing(sqlite3.connect(report.backup)) as con:
        assert con.execute("SELECT COUNT(*) FROM cards").fetchone()[0] == 0
    assert {b["id"]: b["matched"] for b in report.books}[3] == "chosen"
    p = db.one("SELECT * FROM passages WHERE source_ref = 'study-reader:snippet:3'")
    assert p["book_id"] == other
    with pytest.raises(sr.StudyReaderImportError):
        pack_and_import(w, "x.tar.gz", book_map={3: 999})


def test_pack(world, tmp_path):
    w = world
    lines = []
    m = pk.pack(w["sr"].root, tmp_path / "folder-pack", log=lines.append)
    folder = tmp_path / "folder-pack"
    assert (folder / "study-reader.db").exists() and (folder / "media" / "diagram.png").exists() and (folder / "snippets" / "cut.png").exists()
    assert sorted(p.name for p in (folder / "books").iterdir()) == ["1.pdf"]
    assert m["missing_books"] == [2, 3] and m["timezone"] == "Etc/UTC" and m["counts"]["questions"] == 11
    assert any("example.org" in line for line in lines)
    with pytest.raises(pk.PackError):
        pk.pack(w["sr"].root, folder)  # never overwrites
    with pytest.raises(pk.PackError):
        pk.pack(tmp_path / "nothing-here", tmp_path / "p2")
    # The import reads a folder as well as the .tar.gz.
    assert sr.run_import(folder).ok


def test_old_database_is_refused(world, tmp_path):
    w = world
    w["sr"].con.execute("ALTER TABLE attempts RENAME COLUMN attempted_at TO reviewed_at")
    with pytest.raises(sr.StudyReaderImportError, match="not the version"):
        pack_and_import(w)


def test_report_never_holds_card_text(world, tmp_path):
    report = pack_and_import(world)
    text = report.text() + json.dumps(report.as_json())
    for secret in ("increasing returns", "What does this mean", "key** idea", "Complement rule"):
        assert secret not in text


def test_clock_moves_do_not_break_rerun(world):
    """Imported reviews and Margin's own share one log ordered by time: a review made in Margin
    before an older Study Reader attempt arrives is replayed in time order."""
    from margin import util

    db, w, s = world["db"], world, world["sr"]
    pack_and_import(w)
    util.shift_clock(timedelta(days=1))
    try:
        schedule.review(db, card_of(db, 2)["id"], 2, source="practice")
        s.insert("attempts", id=200, question_id=2, rating=3, source="practice", response="", attempted_at=w["now"] - 3 * DAY, duration=1, was_new=0)
        report = pack_and_import(w, "later.tar.gz")
    finally:
        util.shift_clock(None)
    assert report.ok
    rows = store.reviews(db, card_of(db, 2)["id"])
    assert [r["reviewed_at"] for r in rows] == sorted(r["reviewed_at"] for r in rows) and len(rows) == 4
    assert card_of(db, 2)["reps"] == 4
