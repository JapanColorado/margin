"""The order of reading (learner/ahead.py): which chapters the concept map opens, and where
"Continue reading" goes. A chapter opens once every chapter with an arrow into it on the map is
read (a chapter with no arrow follows the one before it); Continue reading goes on from the
chapter read last, not from the earliest unread one in the book. A Read-only book has nothing
waiting.

The book here is made by hand in the database: five chapters of two sections each, concepts and
prerequisite links between them, and no model."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from margin import util
from margin.learner import ahead
from margin.pipeline import graphops


@pytest.fixture
def book(env):
    """Chapters 1-5. Concepts: one per chapter 1-4 (two in chapter 1), none in chapter 5 (not
    mapped yet). Links between chapters: 1 -> 3 twice, 2 -> 3 once (too weak beside two), 1 -> 4
    and 3 -> 4 once each (1 -> 4 is reached through 3), none into 2. Yields (db, book_id,
    {chapter number: id}, {chapter number: [unit ids]}, {chapter number: [node ids]})."""
    s, db, script = env
    now = util.now_iso()
    book_id = db.insert("books", title="Hand made", format="pdf", source_path="/nowhere", sha256="hand", n_pages=10, created_at=now)
    ch, units, nodes = {}, {}, {}
    for n in range(1, 6):
        ch[n] = db.insert("chapters", book_id=book_id, number=n, ord=n, title=f"Chapter {n} title", page_start=2 * n - 1, page_end=2 * n)
        units[n] = [
            db.insert("reader_units", book_id=book_id, chapter_id=ch[n], ord=k, title=f"{n}.{k}", blocks="[]", created_at=now, status="text") for k in (1, 2)
        ]
        nodes[n] = []
        for k in range({1: 2, 5: 0}.get(n, 1)):
            nid = db.insert("nodes", book_id=book_id, chapter_id=ch[n], key=f"c{n}{k}", name=f"Concept {n}.{k}", description="-", status="active")
            db.insert("reader_anchors", node_id=nid, unit_id=units[n][k % 2], after_block=0)
            nodes[n].append(nid)

    def link(a, b):
        db.insert("edges", book_id=book_id, src=a, dst=b, type="prerequisite", status="active")

    link(nodes[1][0], nodes[3][0])
    link(nodes[1][1], nodes[3][0])
    link(nodes[2][0], nodes[3][0])
    link(nodes[1][0], nodes[4][0])
    link(nodes[3][0], nodes[4][0])
    yield db, book_id, ch, units, nodes


def read(db, *unit_ids):
    for u in unit_ids:
        db.run("UPDATE reader_units SET read_at = ? WHERE id = ?", [util.now_iso(), u])


def test_the_maps_arrows_and_the_chapter_before(book):
    db, book_id, ch, units, nodes = book
    links = ahead.chapter_links(db, book_id)
    assert list(links) == [ch[n] for n in range(1, 6)], "every chapter, in reading order"
    assert links[ch[1]] == ([], False)
    assert links[ch[2]] == ([ch[1]], False), "no arrow: after the chapter before it"
    assert links[ch[3]] == ([ch[1]], True), "the strong link only"
    assert links[ch[4]] == ([ch[3]], True), "1 -> 4 is reached through 3"
    assert links[ch[5]] == ([ch[4]], False), "not mapped: after the chapter before it"


def test_an_unnumbered_opening_holds_nothing_back(book):
    """"Introduction" before chapter 1 (unnumbered): chapter 1 does not wait for
    it, and an unnumbered chapter after the last (an appendix) follows the chapter before it."""
    db, book_id, ch, units, nodes = book
    about = db.insert("chapters", book_id=book_id, number=None, ord=0, title="Introduction", page_start=1, page_end=1)
    appendix = db.insert("chapters", book_id=book_id, number=None, ord=9, title="Appendix A", page_start=11, page_end=11)
    links = ahead.chapter_links(db, book_id)
    assert links[about] == ([], False) and links[ch[1]] == ([], False)
    assert links[ch[2]] == ([ch[1]], False) and links[appendix] == ([ch[5]], False)


def test_concepts_mapped_in_back_matter_are_deleted(book):
    """A book mapped before the title check knew "Notes" and "Inside Back Cover": their concepts
    are deleted (their links and problems with them), the chapters leave the order of reading,
    and running it again changes nothing."""
    db, book_id, ch, units, nodes = book
    gone = []
    for ord_, title in ((10, "Notes"), (11, "Inside Back Cover")):
        cid = db.insert("chapters", book_id=book_id, number=None, ord=ord_, title=title, page_start=10, page_end=10)
        nid = db.insert("nodes", book_id=book_id, chapter_id=cid, key=f"m{ord_}", name=title, description="-", status="active")
        db.insert("edges", book_id=book_id, src=nodes[2][0], dst=nid, type="prerequisite", status="active")
        gone.append(nid)
    assert graphops.drop_matter_concepts(db) == 2
    assert {r["status"] for r in db.all(f"SELECT status FROM nodes WHERE id IN ({gone[0]}, {gone[1]})")} == {"deleted"}
    assert db.val(f"SELECT COUNT(*) FROM edges WHERE dst IN ({gone[0]}, {gone[1]}) AND status = 'active'") == 0
    assert db.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND status = 'active'", [book_id]) == 5, "the book's own concepts stay"
    assert list(ahead.chapter_links(db, book_id)) == [ch[n] for n in range(1, 6)]
    assert graphops.drop_matter_concepts(db) == 0


def test_a_chapter_opens_when_its_arrows_are_read_not_the_chapters_before_it(book):
    db, book_id, ch, units, nodes = book
    st = ahead.standing(db, book_id)
    assert [st.after(ch[n]) for n in range(1, 6)] == [[], [ch[1]], [ch[1]], [ch[3]], [ch[4]]]
    read(db, *units[1])
    st = ahead.standing(db, book_id)
    assert ch[1] in st.read
    assert st.after(ch[2]) == [] and st.after(ch[3]) == [], "chapter 3 is open though chapter 2 is unread"
    assert st.after(ch[4]) == [ch[3]]
    # Its reading marked complete counts as read too.
    db.run("UPDATE chapters SET study_completed_at = ? WHERE id = ?", [util.now_iso(), ch[3]])
    assert ahead.standing(db, book_id).after(ch[4]) == []


def test_continue_reading_follows_the_chapter_read_last(book):
    db, book_id, ch, units, nodes = book
    # Nothing opened: the book's first chapter.
    assert ahead.next_place(db, book_id)[0]["id"] == units[1][0]
    read(db, *units[1])
    # Chapter 1 read, nothing opened: the first open chapter from the start.
    assert ahead.next_place(db, book_id)[0]["id"] == units[2][0]
    # Reading in chapter 3 (open by the map): Continue stays there, not back to chapter 2.
    ahead.open_unit(db, units[3][0])
    assert ahead.next_place(db, book_id)[0]["id"] == units[3][0], "the unit opened last while unread"
    read(db, units[3][0])
    assert ahead.next_place(db, book_id)[0]["id"] == units[3][1]
    assert ahead.resume(db, book_id) == {"chapter_id": ch[3], "unit_id": units[3][1]}
    # Chapter 3 read: chapter 4 (just opened by it) comes next, after it in the book.
    read(db, units[3][1])
    assert ahead.next_place(db, book_id)[0]["id"] == units[4][0]
    # Chapter 4 and 5 read: back to chapter 2, the only one left.
    read(db, *units[4], *units[5])
    assert ahead.next_place(db, book_id)[0]["id"] == units[2][0]
    read(db, *units[2])
    assert ahead.next_place(db, book_id) == (None, None)
    assert ahead.resume(db, book_id) == {"chapter_id": ch[3], "unit_id": units[3][0]}, "everything read: where reading stopped"


def test_a_locked_chapter_is_never_next_but_its_rest_is_once_opened(book):
    """Continue reading never goes into a chapter that is not open; one opened from its contents
    anyway is carried on with, then the order of the map resumes."""
    db, book_id, ch, units, nodes = book
    ahead.open_unit(db, units[4][0])  # chapter 4 opened from its contents, chapter 3 unread
    read(db, units[4][0])
    assert ahead.next_place(db, book_id)[0]["id"] == units[4][1]
    read(db, units[4][1])
    # Chapter 5 follows chapter 4, now read: the next open chapter after the one read last.
    assert ahead.next_place(db, book_id)[0]["id"] == units[5][0]
    read(db, *units[5])
    assert ahead.next_place(db, book_id)[0]["id"] == units[1][0], "then from the start"


def test_known_sections_are_passed_over_and_count_as_read(book):
    """A section whose concepts are all known already (the placement quiz) is passed over, and
    counts as read: chapter 1 known whole opens chapters 2 and 3."""
    db, book_id, ch, units, nodes = book
    db.run(f"UPDATE nodes SET p_mastery = 0.95, mastery_source = 'diagnostic' WHERE id IN ({','.join('?' * len(nodes[1]))})", nodes[1])
    st = ahead.standing(db, book_id)
    assert set(units[1]) <= st.finished and ch[1] in st.read
    assert ahead.next_place(db, book_id)[0]["id"] == units[2][0]


def test_targets_follow_the_order_of_reading(book, env):
    """Generation just ahead walks the same order: from chapter 3's last section to chapter 4, not
    to chapter 4 in the book's order past a locked chapter."""
    db, book_id, ch, units, nodes = book
    env[0].prepare_ahead_units = 2
    read(db, *units[1])
    ahead.open_unit(db, units[3][1])
    t = ahead.targets(db, book_id)
    assert t.units == [units[3][1], units[3][0]] and t.text == [ch[4]], "chapter 4's text is prepared next (its sections are plain text)"


def test_the_api_says_what_each_chapter_waits_for(book):
    from margin.api.app import create_app

    db, book_id, ch, units, nodes = book
    read(db, *units[1])
    with TestClient(create_app()) as client:
        b = client.get(f"/api/books/{book_id}").json()
        by = {c["id"]: c["reading"] for c in b["chapters"]}
        assert by[ch[1]]["read"] and by[ch[1]]["after"] == []
        assert by[ch[3]]["after"] == [] and not by[ch[3]]["read"]
        assert by[ch[4]]["after"] == [{"id": ch[3], "number": 3, "title": "Chapter 3 title"}]
        assert b["resume"] == {"chapter_id": ch[2], "unit_id": units[2][0]}
        g = client.get(f"/api/books/{book_id}/graph").json()
        assert g["chapters"][2] == {"id": ch[3], "after": [ch[1]], "linked": True}
        assert g["chapters"][1] == {"id": ch[2], "after": [ch[1]], "linked": False}
        # A Read-only book: nothing waits.
        client.put(f"/api/books/{book_id}/mode", json={"mode": "read"})
        b = client.get(f"/api/books/{book_id}").json()
        assert all(c["reading"]["after"] == [] for c in b["chapters"])
