"""Formula cards (pipeline/formulas.py): a self-check card for each concept read whose key
formula the book states, written by the prepare job and checked by the Verifier. The model is
scripted (conftest's "Write formula cards"): of a chapter's concepts the first has a formula,
the second none, and the third's front shows its formula, which the checks turn down."""

from __future__ import annotations

from margin.cards import store
from margin.learner import ahead, stock
from margin.learner import scheduler as sch
from margin.pipeline import formulas
from margin.pipeline.build import Builder, JobCtx
from margin.util import now_iso


def concepts(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord, id", [chapter_id])


def read(db, chapter_id: int) -> list[int]:
    ids = [n["id"] for n in concepts(db, chapter_id)]
    db.run(f"UPDATE nodes SET studied_at = ? WHERE id IN ({','.join('?' * len(ids))})", [now_iso(), *ids])
    return ids


def outcome(db, node_id: int):
    return db.one("SELECT * FROM concept_formulas WHERE node_id = ?", [node_id])


def formula_calls(script) -> int:
    return sum(1 for c in script.calls if c == ("smith", "formulas"))


async def test_the_prepare_job_writes_a_card_for_each_concept_read_with_a_key_formula(graph_book, env, monkeypatch):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    s.prepare_formula_cards = True
    assert formulas.needed(db, book_id) == []  # nothing read yet
    ids = read(db, ch2)
    assert len(ids) >= 3
    assert stock.needs(db, book_id)["formulas"] == ids

    # Only the formula cards are missing: the rest of the job has nothing to do.
    monkeypatch.setattr(ahead, "needs", lambda db, book_id, start=None, n=None: {"text": [], "units": [], "pools": [], "chapter": []})
    monkeypatch.setattr(sch, "stock_needs", lambda db, book_id, when=None: {"review": []})
    await Builder(JobCtx(db, None)).run_prepare_job(book_id, force=True)
    assert formula_calls(script) == 1  # one request for the chapter

    card_node, none_node, giveaway_node = ids[:3]
    assert outcome(db, card_node)["status"] == "card"
    assert outcome(db, none_node)["status"] == "none"
    turned_down = outcome(db, giveaway_node)
    assert turned_down["status"] == "rejected" and turned_down["tries"] == 1
    assert "gives the formula away" in turned_down["verification"]

    group = store.group(db, outcome(db, card_node)["group_id"])
    assert group["kind"] == "self_check" and group["source_ref"] == f"margin:formula:{card_node}"
    assert " formula " in group["tags"] and "::" in group["tags"]  # and the chapter's section tag
    (card,) = store.group_cards(db, group["id"])
    assert card["node_id"] == card_node and card["book_id"] == book_id and card["page"] is not None
    title = db.val("SELECT title FROM books WHERE id = ?", [book_id])
    deck = store.deck_by_name(db, formulas.deck_for(title))
    assert card["deck_id"] == deck["id"]

    # It is served in Practice like any new card.
    nxt = client.get("/api/practice/next", params={"deck": deck["id"]}).json()["next"]
    assert nxt["kind"] == "card" and nxt["card"]["id"] == card["id"]

    # The one turned down is tried again (asked alone, the scripted author gets it right) ...
    assert formulas.needed(db, book_id) == [giveaway_node]
    await formulas.build(Builder(JobCtx(db, None)), ch2, [giveaway_node])
    assert formula_calls(script) == 2
    assert outcome(db, giveaway_node)["status"] == "card"
    assert formulas.needed(db, book_id) == []
    # ... and given up after MAX_TRIES turned down.
    db.run("UPDATE concept_formulas SET status = 'rejected', tries = ? WHERE node_id = ?", [formulas.MAX_TRIES - 1, giveaway_node])
    assert formulas.needed(db, book_id) == [giveaway_node]
    db.run("UPDATE concept_formulas SET tries = ? WHERE node_id = ?", [formulas.MAX_TRIES, giveaway_node])
    assert formulas.needed(db, book_id) == []
    db.run("DELETE FROM card_groups WHERE source_ref = ?", [f"margin:formula:{giveaway_node}"])

    # Nothing is written twice, and a card the learner deletes stays deleted.
    store.delete_cards(db, [card["id"]])
    await formulas.build(Builder(JobCtx(db, None)), ch2, ids)
    assert formula_calls(script) == 2
    assert formulas.needed(db, book_id) == []
    assert db.val("SELECT COUNT(*) FROM card_groups WHERE source_ref LIKE 'margin:formula:%'", [], 0) == 0


def test_no_formula_cards_when_off_or_for_a_read_only_book(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    ids = read(db, ch2)
    s.prepare_formula_cards = False
    assert formulas.needed(db, book_id) == []
    s.prepare_formula_cards = True
    assert formulas.needed(db, book_id) == ids
    db.run("UPDATE books SET mode = 'read' WHERE id = ?", [book_id])
    assert formulas.needed(db, book_id) == []


def test_local_checks():
    back = "$$MRTS = -MP_L/MP_K$$\n\nThe slope of the isoquant."
    assert formulas.local_problem({"front_md": "What is the MRTS?", "back_md": back}) is None
    assert "display math" in formulas.local_problem({"front_md": "What is the MRTS?", "back_md": "It is $-MP_L/MP_K$."})
    assert "away" in formulas.local_problem({"front_md": "Is it $MRTS = -MP_L / MP_K$?", "back_md": back})
    assert "empty" in formulas.local_problem({"front_md": "", "back_md": back})
