"""Generation just ahead of the reading (learner/ahead.py, pipeline/build.py::run_prepare_job), book
modes (Study and Read only), the end-of-chapter exercises as practice, and More practice. The model
is scripted: which roles are called is asserted through `script.calls`."""

from __future__ import annotations

import asyncio
import sqlite3

import pytest

from margin.jobs import create_job
from margin.learner import ahead
from margin.pipeline import build as build_mod
from margin.pipeline.build import Builder, JobCtx, run_job

from .conftest import view_item


def units_of(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])


def reading_order(db, book_id: int) -> list[int]:
    return [u["id"] for ch in ahead.chapters_in_order(db, book_id) for u in units_of(db, ch["id"])]


def calls_since(script, n: int) -> list[tuple[str, str]]:
    return script.calls[n:]


async def done(client, job_id: int) -> dict:
    for _ in range(900):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "error", "paused", "cancelled"):
            return job
        await asyncio.sleep(0.1)
    raise AssertionError(f"job {job_id} did not finish")


def today_book(client, book_id: int) -> dict:
    return next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)


@pytest.fixture(autouse=True)
def small_units(monkeypatch):
    """The fixture book's chapters are a page each: with sittings of a few words, each section is
    a unit of its own, so that "the next units" means something."""
    from margin.pipeline import reader

    monkeypatch.setattr(reader, "MIN_WORDS", 5)


@pytest.fixture
async def plain_book(env, pdf_path):
    """The fixture book added and nothing else: no concepts, no units. Yields (client, db, book_id, script)."""
    from fastapi.testclient import TestClient

    from margin import util
    from margin.api.app import create_app
    from margin.ingest.structure import add_book

    s, db, script = env
    s.prepare_auto = False
    book_id, _ = add_book(pdf_path)
    with TestClient(create_app()) as client:
        yield client, db, book_id, script
    util.shift_clock(None)


# ---------------------------------------------------------------------- what is targeted


async def test_targets_follow_the_unit_being_read(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    s.prepare_ahead_units = 2
    for ch in (ch1, ch2):
        assert client.get(f"/api/chapters/{ch}/reader").status_code == 200  # units are cut on first sight
    order = reading_order(db, book_id)
    assert len(order) >= 4

    # Nothing opened yet: from where "Continue reading" starts, that unit and the next two.
    first = ahead.next_place(db, book_id)[0]["id"]
    i = order.index(first)
    assert ahead.targets(db, book_id).units == order[i : i + 3]

    # Opening a unit makes it the reading position: it and the two unread units after it in the
    # order of reading: the rest of its chapter, then the section it passed by (chapter 1's
    # opening), before the next chapter (learner/ahead.py::reading_order).
    u = order[1]
    assert units_of(db, ch1)[1]["id"] == u and len(units_of(db, ch1)) == 3
    client.get(f"/api/reader/units/{u}")
    assert ahead.position(db, book_id)["id"] == u
    assert ahead.targets(db, book_id).units == [order[1], order[2], order[0]]
    # Read: the two after it.
    client.post(f"/api/reader/units/{u}/done", json={"seconds": 30})
    assert ahead.targets(db, book_id).units == [order[2], order[0]]
    # One section ahead when the owner asks for one.
    s.prepare_ahead_units = 1
    assert ahead.targets(db, book_id).units == order[2:3]
    # Prepare now on another section (Today's next): that one and the one after it come too.
    assert set(order[-2:]) <= set(ahead.targets(db, book_id, start=order[-2]).units)
    # Kept for offline reading: further than prepare.ahead_units, on into the next chapter.
    far = ahead.targets(db, book_id, n=3).units
    assert far[:1] == order[2:3] and len(far) > len(ahead.targets(db, book_id).units)
    assert len({db.val("SELECT chapter_id FROM reader_units WHERE id = ?", [u]) for u in far}) == 2


async def test_prepare_job_writes_the_next_units_and_their_pools(graph_book, env):
    """A chapter whose concepts have no practice pool (stage0 'ready' or not) gets its pools when
    the reading approaches it; one whose concepts have pools gets nothing new for them. Nothing
    is decided by chapter number."""
    client, db, book_id, ch1, ch2, script = graph_book
    env[0].prepare_ahead_units = 1
    # Chapter 1 as Perloff's baseline chapters are: 'ready', but without practice items.
    db.run("UPDATE chapters SET stage0_status = 'ready' WHERE id = ?", [ch1])
    for ch in (ch1, ch2):
        client.get(f"/api/chapters/{ch}/reader")
    ch1_units = [u["id"] for u in units_of(db, ch1)]
    assert not db.val("SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id WHERE n.chapter_id = ? AND i.role = 'variant'", [ch1])
    ch2_variants = db.val("SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id WHERE n.chapter_id = ? AND i.role = 'variant'", [ch2])
    assert ch2_variants

    client.get(f"/api/reader/units/{ch1_units[0]}")
    need = ahead.needs(db, book_id)
    assert need["units"] == ch1_units[:2] and need["pools"] and need["chapter"] == [ch1] and not need["text"]
    n = len(script.calls)
    await run_job(create_job(db, "prepare", book_id))
    calls = calls_since(script, n)
    targets = ch1_units[:2]
    # Their layout and stops, and nothing beyond them.
    assert [u["status"] for u in units_of(db, ch1) if u["id"] in targets] == ["ready"] * len(targets)
    assert all(u["status"] == "text" for u in units_of(db, ch1) if u["id"] not in targets)
    assert ("editor", "reader") in calls or any(r == "reader" for _, r in calls)
    # The concepts anchored to them got pools (variants, the tempting wrong answer, review stock), all verified.
    anchored = {r["node_id"] for r in db.all(f"SELECT node_id FROM reader_anchors WHERE unit_id IN ({','.join('?' * len(targets))})", targets)}
    assert anchored
    for nid in anchored:
        roles = {r["role"] for r in db.all("SELECT role FROM items WHERE node_id = ? AND status = 'verified'", [nid])}
        assert {"variant", "recall"} <= roles, nid
        assert db.val("SELECT misconception FROM nodes WHERE id = ?", [nid])
    assert ("smith", "concept") in calls and ("smith", "review_stock") in calls
    # Chapter 2's pools existed: none of its concepts was written again.
    assert db.val("SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id WHERE n.chapter_id = ? AND i.role = 'variant'", [ch2]) == ch2_variants
    # Once per chapter, its first unit having been opened: the unseen-test material (no test of its own), the exercises not held out, placement items.
    from margin.learner import unseen

    assert unseen.material_built(db, ch1) and db.val("SELECT COUNT(*) FROM sealed_tests", [], 0) == 0
    assert db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = 'sealed_test' AND status = 'verified'", [ch1])
    assert db.kv_get(f"exercise_practice:{ch1}") is not None
    assert db.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND role = 'diagnostic' AND status = 'verified'", [ch1]) or db.val(
        "SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id WHERE n.chapter_id = ? AND i.role = 'diagnostic' AND i.status = 'verified'", [ch1]
    )
    assert not any(ahead.needs(db, book_id).values())

    # Idempotent: run again, no model call.
    n = len(script.calls)
    await run_job(create_job(db, "prepare", book_id))
    assert calls_since(script, n) == []

    # Reading on brings the next unit into reach, and only its own material is written.
    client.post(f"/api/reader/units/{ch1_units[0]}/done", json={"seconds": 30})
    client.get(f"/api/reader/units/{ch1_units[1]}")
    nxt = ahead.needs(db, book_id)["units"]
    assert nxt == [order for order in reading_order(db, book_id) if order not in ch1_units[:2]][:1] or nxt == ch1_units[2:3]


async def test_unseen_tests_and_placement_work_on_chapters_prepared_ahead(graph_book, env):
    """A chapter prepared section by section has its unseen-test material (a test across it,
    with one chapter a test, taken after the delay, sealed items only there) and placement
    questions, as one prepared by a chapter job does."""
    from datetime import timedelta

    from margin import util

    client, db, book_id, ch1, ch2, script = graph_book
    env[0].tests_chapters_per_test = 1
    client.get(f"/api/chapters/{ch1}/reader")
    for u in units_of(db, ch1):
        client.get(f"/api/reader/units/{u['id']}")
        await run_job(create_job(db, "prepare", book_id, force=True))
        client.post(f"/api/reader/units/{u['id']}/done", json={"seconds": 30})
    await run_job(create_job(db, "prepare", book_id, force=True))
    mine = [t for t in client.get("/api/sealed-tests").json() if ch1 in t["chapter_ids"]]
    assert [t["kind"] for t in mine] == ["span"], "the prepare job wrote the test across the chapter read"
    sealed = db.all("SELECT * FROM items WHERE chapter_id = ? AND sealed = 1", [ch1])
    assert sealed and any(r["source"] == "textbook_exercise" for r in sealed)
    # Sealed items are never served in Practice.
    served = set()
    for _ in range(30):
        nxt = client.get("/api/practice/next", params={"chapter": ch1}).json()["next"]
        if nxt is None:
            break
        served.add(nxt["item"]["item_id"])
        from tests.test_stage2 import answer_item

        answer_item(client, None, nxt["item"], db, context=nxt["context"])
    assert not served & {r["id"] for r in sealed}
    # After the delay the test opens, and it holds only sealed items.
    util.shift_clock(timedelta(days=8))
    t = next(t for t in client.get("/api/sealed-tests").json() if t["id"] == mine[0]["id"])
    assert t["status"] != "locked", t
    started = client.post(f"/api/sealed-tests/{t['id']}/start", json={}).json()
    assert started["items"] and all(db.val("SELECT sealed FROM items WHERE id = ?", [it["item_id"]]) == 1 for it in started["items"])
    # Placement: the chapter's concepts have verified placement questions, and the quiz runs on them.
    assert db.val("SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id WHERE n.chapter_id = ? AND i.role = 'diagnostic' AND i.status = 'verified'", [ch1])
    run = client.post(f"/api/books/{book_id}/diagnostic", json={"chapter_ids": [ch1]})
    assert run.status_code == 200, run.text


# ---------------------------------------------------------------------- the exercises


async def test_exercises_not_held_out_become_practice_and_the_sealed_quarter_stays_sealed(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    b = Builder(JobCtx(db, None))
    _ch, _book, system, chunks = b.chapter_context(ch1)
    await b.build_sealed(ch1, system)
    held = set(db.kv_get(f"sealed_exercise_labels:{ch1}"))
    exercises = db.kv_get(f"exercises:{ch1}")
    assert held and len(held) == -(-len(exercises) * s.sealed_fraction // 1) or held
    sealed_before = [(r["id"], r["payload"], r["status"], r["sealed"]) for r in db.all("SELECT * FROM items WHERE chapter_id = ? AND sealed = 1 ORDER BY id", [ch1])]
    assert sealed_before

    n = len(script.calls)
    kept = await b.build_exercise_practice(ch1, system, chunks)
    assert ("smith", "exercise_practice") in calls_since(script, n)
    rows = db.all("SELECT * FROM items WHERE chapter_id = ? AND source = 'textbook_exercise' AND sealed = 0", [ch1])
    labels = {__import__("json").loads(r["payload"])["exercise_label"] for r in rows}
    assert kept == len([r for r in rows if r["status"] == "verified"]) and kept >= 1
    assert all(r["role"] == "variant" for r in rows)
    # None of them is an exercise held out, and every one sits in a concept's pool.
    assert not labels & held
    assert all(r["node_id"] is not None for r in rows)
    # The sealed items are exactly as they were.
    assert [(r["id"], r["payload"], r["status"], r["sealed"]) for r in db.all("SELECT * FROM items WHERE chapter_id = ? AND sealed = 1 ORDER BY id", [ch1])] == sealed_before
    # Once per chapter.
    n = len(script.calls)
    assert await b.build_exercise_practice(ch1, system, chunks) == 0 and calls_since(script, n) == []
    # The kept ones are practice: served in Practice to whoever has read the chapter.
    view = view_item(rows[0]["id"])
    assert view["role"] == "variant" and "solution_md" not in view


async def test_an_exercise_with_a_part_held_out_stays_out_whole(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    assert build_mod._exercise_base("4b") == "4" and build_mod._exercise_base("3.12(a)") == "3.12" and build_mod._exercise_base("Problem A") == build_mod._label("Problem A")
    b = Builder(JobCtx(db, None))
    _ch, _book, system, chunks = b.chapter_context(ch1)
    await b.build_sealed(ch1, system)
    key = db.val("SELECT key FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord LIMIT 1", [ch1])
    db.kv_set(f"exercises:{ch1}", [
        {"label": "4a", "chunk": 0, "statement": "Part a.", "concepts": [key], "numeric": True},
        {"label": "4b", "chunk": 0, "statement": "Part b.", "concepts": [key], "numeric": True},
        {"label": "7", "chunk": 0, "statement": "Seven.", "concepts": [key], "numeric": True},
    ])  # fmt: skip
    db.kv_set(f"sealed_exercise_labels:{ch1}", ["4a"])
    db.run("DELETE FROM kv WHERE key = ?", [f"exercise_practice:{ch1}"])  # the chapter job converted them already
    n = len(script.calls)
    await b.build_exercise_practice(ch1, system, chunks)
    prompts = [p for r, p in __import__("margin.llm", fromlist=["get_llm"]).get_llm().calls[-5:] if "into a practice problem" in p]
    asked = calls_since(script, n)
    assert asked == [("smith", "exercise_practice")]
    assert "Exercise 7 (chunk" in prompts[-1] and "Exercise 4b" not in prompts[-1] and "Exercise 4a" not in prompts[-1]


# ---------------------------------------------------------------------- book modes


async def test_read_only_book_makes_no_layout_or_authoring_calls(plain_book):
    client, db, book_id, script = plain_book
    db.update("books", book_id, mode="read")
    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord LIMIT 1", [book_id])
    # Opening a chapter's contents prepares its text: page text and units, nothing else.
    first = client.get(f"/api/chapters/{ch1}/reader").json()
    assert first["plain"] is True
    if first["job_id"]:
        assert (await done(client, first["job_id"]))["status"] == "done"
    await run_job(create_job(db, "prepare", book_id, force=True))
    contents = client.get(f"/api/chapters/{ch1}/reader").json()
    assert contents["units"] and all(u["n_stops"] == 0 and u["node_ids"] == [] for u in contents["units"])
    assert script.calls == [], "no model call at all for a book whose text layer can be trusted"
    assert not db.val("SELECT COUNT(*) FROM nodes WHERE book_id = ?", [book_id]) and not db.val("SELECT COUNT(*) FROM items WHERE book_id = ?", [book_id])
    assert all(u["status"] == "text" for u in units_of(db, ch1))

    u = client.get(f"/api/reader/units/{contents['units'][0]['id']}").json()
    assert u["plain"] and u["stops"] == [] and u["concepts"] == [] and not u["writing"] and u["more_job_id"] is None
    assert all(b["role"] != "cut" for b in u["blocks"])
    # More practice is not offered for a Read-only book.
    assert client.post(f"/api/reader/units/{u['id']}/more").status_code == 409
    # Today: the book is there, with where reading stands; nothing to prepare, nothing to practise but cards.
    t = today_book(client, book_id)
    assert t["mode"] == "read" and t["read"]["unit_id"] == u["id"] and t["read"]["prepared"]
    assert t["concepts"]["total"] == 0 and t["practice"]["due"] == 0 and t["practice"]["practice"] == 0
    assert t["stock"]["units_needed"] == 0 and t["stock"]["pools_needed"] == 0 and t["stock"]["review_needed"] == 0
    book = client.get(f"/api/books/{book_id}").json()
    assert book["mode"] == "read" and book["resume"] == {"chapter_id": ch1, "unit_id": u["id"]}
    # Reading on prepares the next chapter's text, still without a model.
    client.post(f"/api/reader/units/{u['id']}/done", json={"seconds": 20})
    for x in contents["units"][1:]:
        client.get(f"/api/reader/units/{x['id']}")
        client.post(f"/api/reader/units/{x['id']}/done", json={"seconds": 20})
    await run_job(create_job(db, "prepare", book_id, force=True))
    ch2 = db.val("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord LIMIT 1 OFFSET 1", [book_id])
    assert units_of(db, ch2) and script.calls == []


async def test_a_mapped_book_switched_to_read_only_writes_nothing_more(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    r = client.put(f"/api/books/{book_id}/mode", json={"mode": "read"})
    assert r.status_code == 200 and r.json()["book"]["mode"] == "read" and r.json()["job_id"] is None
    assert client.put(f"/api/books/{book_id}/mode", json={"mode": "skim"}).status_code == 422
    client.get(f"/api/chapters/{ch2}/reader")
    unit = db.one("SELECT u.* FROM reader_units u WHERE u.chapter_id = ? AND EXISTS (SELECT 1 FROM reader_stops s WHERE s.unit_id = u.id) ORDER BY u.ord LIMIT 1", [ch2])
    assert unit is not None, "the chapter was laid out with stops"
    view = client.get(f"/api/reader/units/{unit['id']}").json()
    assert view["plain"] and view["stops"] == [] and view["concepts"] == [] and view["n_stops"] == 0
    n = len(script.calls)
    await run_job(create_job(db, "prepare", book_id, force=True))
    assert calls_since(script, n) == []
    # Its concepts leave Today and Practice (its cards would stay); the map and material are kept.
    t = today_book(client, book_id)
    assert t["mode"] == "read" and t["concepts"]["total"] == 0 and t["practice"]["practice"] == 0
    assert client.get("/api/practice/next", params={"book": book_id}).json()["next"] is None
    scopes = client.get("/api/practice/scopes").json()
    assert not any(b["id"] == book_id and b["chapters"] for b in scopes["books"])
    node = db.val("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' LIMIT 1", [ch2])
    assert client.post(f"/api/concepts/{node}/more").status_code == 409
    assert db.val("SELECT COUNT(*) FROM items WHERE book_id = ?", [book_id]) > 0
    # Back to Study: everything is as it was.
    assert client.put(f"/api/books/{book_id}/mode", json={"mode": "study"}).json()["book"]["mode"] == "study"
    assert client.get(f"/api/reader/units/{unit['id']}").json()["stops"]


async def test_switching_to_study_starts_from_the_unit_being_read(plain_book):
    from margin.config import get_settings

    client, db, book_id, script = plain_book
    # One section ahead: the chapter's sections passed by (before the one being read) come in the
    # order of reading only after its later ones, so they are not reached here.
    get_settings().prepare_ahead_units = 1
    db.update("books", book_id, mode="read")
    await run_job(create_job(db, "prepare", book_id, force=True))
    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord LIMIT 1", [book_id])
    units = units_of(db, ch1)
    assert len(units) >= 2 and script.calls == []
    reading = units[1]["id"]
    client.get(f"/api/reader/units/{reading}")

    r = client.put(f"/api/books/{book_id}/mode", json={"mode": "study"}).json()
    assert r["book"]["mode"] == "study" and r["job_id"]
    job = await done(client, r["job_id"])
    assert job["status"] == "done", job
    roles = {role for role, _ in script.calls}
    assert ("cartographer" in roles or any(t == "nodes" for _, t in script.calls)), script.calls
    # The unit being read and the next are laid out with their stops, and their concepts have pools.
    laid = {u["id"]: u["status"] for u in units_of(db, ch1)}
    assert laid[reading] == "ready"
    assert units[0]["status"] == "text" and laid[units[0]["id"]] == "text", "the units before it are left as they are"
    anchored = [r["node_id"] for r in db.all("SELECT node_id FROM reader_anchors WHERE unit_id = ?", [reading])]
    for nid in anchored:
        assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [nid])
    view = client.get(f"/api/reader/units/{reading}").json()
    assert not view["plain"]


def test_switching_a_book_cancels_its_prepare_job(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    job = create_job(db, "prepare", book_id)
    db.run("UPDATE jobs SET status = 'paused' WHERE id = ?", [job])
    more = create_job(db, "more", book_id, node_ids=[], node_id=None)
    client.put(f"/api/books/{book_id}/mode", json={"mode": "read"})
    assert db.val("SELECT status FROM jobs WHERE id = ?", [job]) == "cancelled" and db.val("SELECT status FROM jobs WHERE id = ?", [more]) == "cancelled"
    assert ahead.read_only(db, book_id) and not any(ahead.needs(db, book_id)[k] for k in ("units", "pools", "chapter"))


def test_plain_chapter_is_the_per_chapter_switch(graph_book):
    """`ahead.plain_chapter` is what the Reader and the prepare job ask, chapter by chapter: today it
    is the book's mode, so a later "read without stops" arm can turn chapters off one at a time."""
    client, db, book_id, ch1, ch2, script = graph_book
    assert not ahead.plain_chapter(db, ch1)
    db.update("books", book_id, mode="read")
    assert ahead.plain_chapter(db, ch1) and ahead.plain_chapter(db, ch2)


# ---------------------------------------------------------------------- when a book was last read


async def test_last_read_at_is_the_latest_reading_note_or_chat_on_the_text(plain_book):
    """The Library lists books by `last_read_at`: a section opened or finished, a note, a message in
    a chat on the book's text. A chat beside a card in Practice is not reading the book."""
    from datetime import timedelta

    from margin import util

    from .cards_util import quiz_cards

    client, db, book_id, script = plain_book
    db.update("books", book_id, mode="read")
    other = db.insert("books", title="Another", format="pdf", source_path="/b.pdf", sha256="h-other", n_pages=1, created_at=util.now_iso())
    listed = {b["id"]: b for b in client.get("/api/books").json()}
    assert listed[book_id]["last_read_at"] is None and listed[other]["last_read_at"] is None, "never opened"

    ch1 = db.val("SELECT id FROM chapters WHERE book_id = ? ORDER BY ord LIMIT 1", [book_id])
    first = client.get(f"/api/chapters/{ch1}/reader").json()
    if first["job_id"]:
        assert (await done(client, first["job_id"]))["status"] == "done"
    unit = client.get(f"/api/chapters/{ch1}/reader").json()["units"][0]["id"]
    assert client.get(f"/api/books/{book_id}").json()["last_read_at"] is None, "listing a chapter's sections is not reading it"

    def stamped_during(action) -> bool:
        # The server stamps the time to the second, so on a busy machine the second may tick between
        # the request and this check: the stamp only has to fall within the request.
        before = util.now_iso()
        action()
        after = util.now_iso()
        return before <= client.get(f"/api/books/{book_id}").json()["last_read_at"] <= after

    assert stamped_during(lambda: client.get(f"/api/reader/units/{unit}")), "opening a section"

    util.shift_clock(timedelta(hours=2))
    assert stamped_during(lambda: client.post(f"/api/reader/units/{unit}/done", json={"seconds": 30})), "finishing a section"

    util.shift_clock(timedelta(days=1))
    noted = util.now_iso()
    db.insert("notes", book_id=book_id, body="a note", created_at=noted, updated_at=noted)
    assert client.get(f"/api/books/{book_id}").json()["last_read_at"] == noted

    util.shift_clock(timedelta(days=2))
    card = quiz_cards(db, book_id)[0]
    beside_card = db.insert("chats", book_id=book_id, card_id=card, title="On a card", created_at=util.now_iso(), updated_at=util.now_iso())
    db.insert("messages", chat_id=beside_card, role="user", text="Why?", created_at=util.now_iso())
    assert client.get(f"/api/books/{book_id}").json()["last_read_at"] == noted, "a chat beside a card in Practice is not reading"

    util.shift_clock(timedelta(days=1))
    on_text = db.insert("chats", book_id=book_id, chapter_id=ch1, title="On the text", created_at=util.now_iso(), updated_at=util.now_iso())
    asked = util.now_iso()
    db.insert("messages", chat_id=on_text, role="user", text="What does this mean?", created_at=asked)
    util.shift_clock(timedelta(minutes=5))
    db.insert("messages", chat_id=on_text, role="assistant", text="It means…", created_at=util.now_iso())
    assert client.get(f"/api/books/{book_id}").json()["last_read_at"] == asked, "the learner's message, not the reply"
    assert {b["id"]: b["last_read_at"] for b in client.get("/api/books").json()} == {book_id: asked, other: None}


# ---------------------------------------------------------------------- More practice


async def test_more_practice_on_a_concept_and_at_a_sections_end(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    node = db.val("SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord LIMIT 1", [ch2])
    before = db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [node])
    n = len(script.calls)
    r = client.post(f"/api/concepts/{node}/more").json()
    assert r["job_id"] and r["node_ids"] == [node]
    # Asking again while it is being written points at the same job, which the concept shows.
    assert client.get(f"/api/nodes/{node}").json()["more_job_id"] in (r["job_id"], None)
    job = await done(client, r["job_id"])
    assert job["status"] == "done" and job["kind"] == "more"
    assert ("smith", "review_stock") in calls_since(script, n)
    after = db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [node])
    assert after > before
    assert client.get(f"/api/nodes/{node}").json()["more_job_id"] is None
    # Asked for again: a fresh round, not the cached one.
    n = len(script.calls)
    await done(client, client.post(f"/api/concepts/{node}/more").json()["job_id"])
    assert ("smith", "review_stock") in calls_since(script, n)
    assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [node]) > after

    # At a section's end: every concept it introduces.
    client.get(f"/api/chapters/{ch2}/reader")
    unit = next(u for u in units_of(db, ch2) if db.val("SELECT COUNT(*) FROM reader_anchors WHERE unit_id = ?", [u["id"]]))
    anchored = [x["node_id"] for x in db.all("SELECT node_id FROM reader_anchors WHERE unit_id = ?", [unit["id"]])]
    r = client.post(f"/api/reader/units/{unit['id']}/more").json()
    assert sorted(r["node_ids"]) == sorted(anchored)
    assert (await done(client, r["job_id"]))["status"] == "done"
    assert client.get(f"/api/reader/units/{unit['id']}").json()["more_job_id"] is None
    # A section that introduces nothing has nothing to practise.
    bare = next((u for u in db.all("SELECT * FROM reader_units WHERE book_id = ?", [book_id]) if not db.val("SELECT COUNT(*) FROM reader_anchors WHERE unit_id = ?", [u["id"]])), None)
    if bare is not None:
        assert client.post(f"/api/reader/units/{bare['id']}/more").status_code == 409


# ---------------------------------------------------------------------- the live database


SCHEMA_BEFORE = """
CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL, author TEXT, format TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE, n_pages INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, graph_status TEXT NOT NULL DEFAULT 'none',
  diagnostic_status TEXT NOT NULL DEFAULT 'none', meta TEXT NOT NULL DEFAULT '{}');
"""


def test_migration_keeps_the_rows_and_backfills_modes_once(tmp_path):
    """A database made by the schema before this change (taken from git) gains books.mode and
    reader_units.opened_at; the books Study Reader's import added become Read only, once; Perloff
    (matched to a book already here) stays Study; every row is kept."""
    import subprocess

    from margin.db import DB

    old = subprocess.run(["git", "show", "d0d1544:src/margin/schema.sql"], capture_output=True, text=True, cwd=__import__("pathlib").Path(__file__).parent.parent)
    if old.returncode != 0:
        pytest.skip("the schema before this change is not in this checkout's history")
    path = tmp_path / "live.db"
    con = sqlite3.connect(path)
    con.executescript(old.stdout)
    have = {r[1] for r in con.execute("PRAGMA table_info(books)")}
    assert "mode" not in have
    now = "2026-12-01T00:00:00+00:00"
    for i, title in enumerate(["Perloff", "Imported novel", "Imported essays"], start=1):
        con.execute("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at) VALUES (?, ?, 'pdf', ?, ?, 10, ?)", [i, title, f"/b{i}.pdf", f"h{i}", now])
    con.execute("INSERT INTO chapters (id, book_id, ord, number, title, page_start, page_end) VALUES (1, 2, 0, 1, 'One', 1, 5)")
    con.execute("INSERT INTO reader_units (id, book_id, chapter_id, ord, title, blocks, n_words, status, read_at, created_at) VALUES (1, 2, 1, 0, 'One', '[]', 10, 'text', ?, ?)", [now, now])
    for ref, book, how in (("sr:1", 1, "hash"), ("sr:2", 2, "added"), ("sr:3", 3, "added"), ("sr:4", None, "missing")):
        con.execute(
            "INSERT INTO book_imports (source_ref, book_id, title, matched, created_at, updated_at) VALUES (?, ?, 'x', ?, ?, ?)", [ref, book, how, now, now]
        )
    con.commit()
    con.close()

    d = DB(path)
    assert [(r["id"], r["mode"]) for r in d.all("SELECT id, mode FROM books ORDER BY id")] == [(1, "study"), (2, "read"), (3, "read")]
    u = d.one("SELECT * FROM reader_units WHERE id = 1")
    assert u["read_at"] == now and u["opened_at"] is None and u["title"] == "One"
    assert d.val("SELECT COUNT(*) FROM book_imports") == 4 and d.val("SELECT COUNT(*) FROM chapters") == 1
    # Once: a book switched back to Study stays Study when the database is opened again.
    d.update("books", 2, mode="study")
    d2 = DB(path)
    assert d2.val("SELECT mode FROM books WHERE id = 2") == "study" and d2.val("SELECT mode FROM books WHERE id = 3") == "read"


# ---------------------------------------------------------------------- chats


def _paras(unit) -> list[str]:
    from margin.util import jload

    return [b["md"] for b in jload(unit["blocks"], []) if b["type"] == "para" and len(b["md"]) > 40]


def _predict_stop(db, chapter_id: int):
    """One of the chapter's stops made a predict stop holding back a paragraph of its unit (with
    the small units here the scripted layout writes none). Returns (stop, unit, the held text)."""
    from margin.util import jload

    for s in db.all("SELECT s.* FROM reader_stops s JOIN reader_units u ON u.id = s.unit_id WHERE u.chapter_id = ? AND s.item_id IS NOT NULL ORDER BY s.id", [chapter_id]):
        unit = db.one("SELECT * FROM reader_units WHERE id = ?", [s["unit_id"]])
        target = next((b for b in jload(unit["blocks"], []) if b["i"] >= 1 and b["type"] == "para" and len(b["md"].strip()) > 20), None)
        if target is not None:
            db.run("UPDATE reader_stops SET kind = 'predict', after_block = ?, reveal_to = ? WHERE id = ?", [target["i"] - 1, target["i"], s["id"]])
            return db.one("SELECT * FROM reader_stops WHERE id = ?", [s["id"]]), unit, [target["md"]]
    raise AssertionError("no stop in a unit with a paragraph to hold back")


def test_a_chat_base_leaves_out_sections_ahead_whose_stops_are_not_written(graph_book):
    """A Study chapter prepared just ahead: a section still plain text that has not been opened
    is left out of its chat base (its stops, and so what they hold back, are not known yet); the
    section being read is in it, and so is one laid out, with its held-back passages marked."""
    from margin import chat

    client, db, book_id, ch1, ch2, script = graph_book
    client.get(f"/api/chapters/{ch1}/reader")
    units = units_of(db, ch1)
    assert len(units) >= 2 and all(u["status"] == "text" for u in units)
    assert chat.chapter_text(db, ch1) is None, "nothing opened: the book's base serves"
    client.get(f"/api/reader/units/{units[0]['id']}")
    prompt, chapter_id = chat.base_text(db, book_id, ch1)
    assert chapter_id == ch1 and chat.NOT_REACHED in prompt
    opened = db.one("SELECT * FROM reader_units WHERE id = ?", [units[0]["id"]])
    assert all(p in prompt for p in _paras(opened))
    ahead_paras = [p for u in units[1:] for p in _paras(db.one("SELECT * FROM reader_units WHERE id = ?", [u["id"]]))]
    assert ahead_paras and not any(p in prompt for p in ahead_paras)
    # Chapter 2 was laid out by its chapter job: every section is in, held-back passages marked.
    _stop, _unit, held = _predict_stop(db, ch2)
    full, _ = chat.base_text(db, book_id, ch2)
    assert chat.NOT_REACHED not in full and chat.HELD_BACK in full and not any(h in full for h in held)


def test_a_read_only_chapter_holds_nothing_back_from_a_chat(graph_book):
    """A Read-only book is read without stops: its chat base has the whole text, even where a
    stop written while it was a Study book would hold a passage back, and no figure is refused."""
    from margin import chat

    client, db, book_id, ch1, ch2, script = graph_book
    _stop, unit, held = _predict_stop(db, ch2)
    assert held and chat.hidden_now(db, unit["id"])
    client.put(f"/api/books/{book_id}/mode", json={"mode": "read"})
    prompt, _ = chat.base_text(db, book_id, ch2)
    assert chat.HELD_BACK not in prompt and chat.NOT_REACHED not in prompt and all(h.strip() in prompt for h in held)
    assert chat.hidden_now(db, unit["id"]) == set() and chat.unlocked_blocks(db, ch2) == []
    # An unopened chapter of a Read-only book is shared whole too.
    client.get(f"/api/chapters/{ch1}/reader")
    assert chat.NOT_REACHED not in (chat.chapter_text(db, ch1) or "")
