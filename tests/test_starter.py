"""Starter textbooks (export a built book, import it into another library) and the setup guide."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pymupdf
import pytest
from fastapi.testclient import TestClient

from margin import config as config_mod
from margin import db as db_mod
from margin import starter
from margin.ingest.structure import add_book
from margin.jobs import create_job
from margin.pipeline.build import run_job
from margin.util import jload, now_iso

from .conftest import reading_only


def fresh_home(tmp_path, monkeypatch, name: str):
    """Another empty library, as on another machine. The scripted model stays in place."""
    monkeypatch.setenv("MARGIN_HOME", str(tmp_path / name))
    config_mod.reset_settings_cache()
    db_mod.set_db(None)
    return config_mod.get_settings(), db_mod.get_db()


def set_source(directory: Path, slug: str, url: str) -> None:
    path = directory / "catalog.json"
    cat = json.loads(path.read_text())
    next(e for e in cat["starters"] if e["slug"] == slug)["source"]["url"] = url
    path.write_text(json.dumps(cat))


@pytest.fixture
async def exported(env, pdf_path, tmp_path, monkeypatch):
    """The fixture book built (chapter 2 for study, chapter 1 read without questions for a running
    experiment, graph, diagnostic bank), given some learner history, and exported as the starter
    "tiny".
    Yields (starters directory, bundle, source db, book id)."""
    _, db, _ = env
    book_id, _ = add_book(pdf_path)
    ch1 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])["id"]
    ch2 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])["id"]
    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch2]))
    # Mapped and linked before the experiment starts: once it runs, its chapters wait to be linked.
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    await reading_only(db, book_id, ch1)
    await run_job(create_job(db, "diagnostic_bank", book_id))
    # Things that must not travel: what the learner did, and material written for them.
    node = db.one("SELECT * FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord", [ch2])
    db.run("UPDATE nodes SET p_mastery = 0.9, studied_at = ?, study_seconds = 300 WHERE id = ?", [now_iso(), node["id"]])
    db.run("UPDATE chapters SET study_seconds = 600 WHERE id = ?", [ch2])
    proto = db.one("SELECT * FROM items WHERE node_id = ? AND role = 'variant'", [node["id"]])
    db.insert(
        "items", book_id=book_id, chapter_id=ch2, node_id=node["id"], role="mission", kind="numeric", status="verified", created_at=now_iso(),
        payload=json.dumps({"setup_md": "MY-BIKE-SHOP", "tool_node_ids": [node["id"], None]}), exact=proto["exact"],
    )
    db.insert("plans", book_id=book_id, created_at=now_iso(), updated_at=now_iso())

    directory = tmp_path / "starters"
    monkeypatch.setenv("MARGIN_STARTERS", str(directory))
    entry = starter.write_starter(book_id, "tiny", db)
    set_source(directory, "tiny", Path(db.one("SELECT source_path FROM books WHERE id = ?", [book_id])["source_path"]).as_uri())
    assert entry["built"]["n_chapters_mapped"] == 2 and entry["built"]["has_diagnostic"]
    assert [c["number"] for c in entry["built"]["ready_chapters"]] == [2]
    with gzip.open(directory / "tiny.json.gz") as f:
        raw = f.read().decode()
    yield directory, json.loads(raw), raw, db, book_id


def counts(db, book_id: int) -> dict:
    q = lambda sql: db.val(sql, [book_id], 0)  # noqa: E731
    return {
        "nodes": q("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND status = 'active'"),
        "edges": q("SELECT COUNT(*) FROM edges WHERE book_id = ? AND status = 'active'"),
        "chunks": q("SELECT COUNT(*) FROM chunks WHERE book_id = ?"),
        "citations": q("SELECT COUNT(*) FROM node_citations nc JOIN nodes n ON n.id = nc.node_id WHERE n.book_id = ?"),
        "study_items": q("SELECT COUNT(*) FROM items WHERE book_id = ? AND status = 'verified' AND role IN ('prediction', 'variant', 'diagnostic', 'sealed_check')"),
    }


def test_bundle_holds_content_and_nothing_about_a_learner(exported):
    _, bundle, raw, db, book_id = exported
    t = bundle["tables"]
    assert "MY-BIKE-SHOP" not in raw and "p_mastery" not in raw and "study_seconds" not in raw
    assert all(i["role"] != "mission" for i in t["items"])
    by_number = {c["number"]: c for c in t["chapters"]}
    # The experiment's reading-only chapter is exported as a chapter that is mapped but not
    # built: its unseen tests (somebody's experiment) stay behind, and so do its held-out exercises.
    assert by_number[1]["stage0_status"] == "none" and by_number[1]["condition"] is None and by_number[1]["graph_status"] == "ready"
    assert by_number[2]["stage0_status"] == "ready"
    assert [s["chapter_id"] for s in t["sealed_tests"]] == [by_number[2]["id"]]
    sealed = {i["id"] for i in t["items"] if i["role"] == "sealed_test"}
    assert sealed and sealed == set(t["sealed_tests"][0]["item_ids"])
    assert set(bundle["kv"]["exercises"]) == {str(by_number[2]["id"])}
    assert bundle["fingerprint"] and len(t["pages"]) == bundle["book"]["n_pages"]


def test_import_into_another_library(exported, tmp_path, monkeypatch, epub_path):
    from margin.api.app import create_app

    directory, bundle, _, src_db, src_book = exported
    want = counts(src_db, src_book)
    src_var = src_db.one("SELECT * FROM items WHERE book_id = ? AND role = 'variant' ORDER BY id", [src_book])
    src_mis = jload(src_db.val("SELECT misconception FROM nodes WHERE id = ?", [src_var["node_id"]]))

    s, db = fresh_home(tmp_path, monkeypatch, "home2")
    add_book(epub_path)  # so that no row keeps the number it had in the source library
    with TestClient(create_app()) as client:
        listed = client.get("/api/starters").json()
        assert [x["slug"] for x in listed] == ["tiny"] and listed[0]["book_id"] is None and listed[0]["built"]["n_concepts"] == want["nodes"]
        assert client.post("/api/starters/nope/import").status_code == 404
        out = client.post("/api/starters/tiny/import").json()
        assert out["file"] == "downloaded" and out["note"] is None
        book = out["book"]
        book_id = book["id"]
        assert book_id != src_book and counts(db, book_id) == want
        # Chapter 1 was in an experiment in the source library, so it has no placement questions.
        assert book["graph"]["status"] == "ready" and book["diagnostic_bank"]["n_nodes_covered"] == 3 and book["diagnostic_bank"]["n_nodes_total"] == 6
        by_number = {c["number"]: c for c in book["chapters"]}
        assert by_number[2]["stage0"]["status"] == "ready" and by_number[2]["stage0"]["n_items"] == 10  # nine variants and one exercise
        assert by_number[1]["stage0"]["status"] == "none" and by_number[1]["condition"] is None

        # Nothing of the learner arrived, and nothing points outside the new book.
        assert db.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND (p_mastery IS NOT NULL OR studied_at IS NOT NULL OR study_seconds > 0)", [book_id], 0) == 0
        assert db.val("SELECT COUNT(*) FROM plans") == 0 and db.val("SELECT COUNT(*) FROM items WHERE role = 'mission'") == 0
        own_chunks = {r["id"] for r in db.all("SELECT id FROM chunks WHERE book_id = ?", [book_id])}
        own_items = {r["id"] for r in db.all("SELECT id FROM items WHERE book_id = ?", [book_id])}
        assert {r["chunk_id"] for r in db.all("SELECT nc.chunk_id FROM node_citations nc JOIN nodes n ON n.id = nc.node_id WHERE n.book_id = ?", [book_id])} <= own_chunks
        test = db.one("SELECT * FROM sealed_tests WHERE book_id = ?", [book_id])
        assert set(jload(test["item_ids"])) <= own_items and test["taken_at"] is None and test["available_at"] is None
        for r in db.all("SELECT value FROM kv WHERE key LIKE 'exercises:%'"):
            assert {e["chunk"] for e in jload(r["value"])} <= own_chunks
        assert db.kv_get(f"reconciled:{book_id}") == [c["id"] for c in book["chapters"] if c["number"] in (1, 2)]

        # The same question gives the same verified answer, and the book can be studied.
        var = db.one("SELECT * FROM items WHERE book_id = ? AND role = 'variant' ORDER BY id", [book_id])
        assert var["exact"] == src_var["exact"] and jload(var["payload"])["question_md"] == jload(src_var["payload"])["question_md"]
        # The concept's tempting wrong answer came along, pointing at the imported problem.
        mis = jload(db.val("SELECT misconception FROM nodes WHERE id = ?", [var["node_id"]]))
        assert src_mis and mis["value"] == src_mis["value"] and db.val("SELECT book_id FROM items WHERE id = ?", [mis["item_id"]]) == book_id
        nxt = client.get("/api/practice/next", params={"node": var["node_id"]}).json()
        assert nxt["next"]["item"]["item_id"] == var["id"]
        today = client.get("/api/today")
        assert today.status_code == 200 and any(b["book_id"] == book_id for b in today.json()["books"])
        png = client.get(f"/api/books/{book_id}/pages/1/image")
        assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
        assert db.val("SELECT COUNT(*) FROM pages WHERE book_id = ? AND raw_text != ''", [book_id], 0) > 0

        # Importing again changes nothing.
        again = client.post("/api/starters/tiny/import").json()
        assert again["book"]["id"] == book_id and again["file"] == "present" and len(client.get("/api/books").json()) == 2
        assert client.get("/api/starters").json()[0]["book_id"] == book_id

        # Deleting the book makes the starter importable again.
        assert client.delete(f"/api/books/{book_id}").status_code == 200
        assert client.get("/api/starters").json()[0]["book_id"] is None


def test_import_when_the_file_cannot_be_fetched_or_was_reissued(exported, tmp_path, monkeypatch):
    from margin.api.app import create_app

    directory, bundle, _, src_db, src_book = exported
    original = Path(src_db.one("SELECT source_path FROM books WHERE id = ?", [src_book])["source_path"])
    s, db = fresh_home(tmp_path, monkeypatch, "home3")
    set_source(directory, "tiny", (tmp_path / "gone.pdf").as_uri())
    with TestClient(create_app()) as client:
        out = client.post("/api/starters/tiny/import").json()
        book_id = out["book"]["id"]
        assert out["file"] == "missing" and "could not be fetched" in out["note"]
        assert counts(db, book_id) == counts(src_db, src_book)  # everything built is there all the same
        st = client.get("/api/starters").json()[0]
        assert st["book_id"] == book_id and st["file_missing"] is True
        assert client.get(f"/api/books/{book_id}/pages/1/image").status_code == 404
        assert any(b["book_id"] == book_id for b in client.get("/api/today").json()["books"])

        # A file with other pages under the same address is refused ...
        other = pymupdf.open()
        for i in range(bundle["book"]["n_pages"]):
            other.new_page().insert_text((72, 72), f"Page {i} of an unrelated book. " + "Nothing here matches. " * 30, fontsize=8)
        other.save(tmp_path / "other.pdf")
        set_source(directory, "tiny", (tmp_path / "other.pdf").as_uri())
        out = client.post("/api/starters/tiny/import").json()
        assert out["file"] == "missing" and "no longer line up" in out["note"]

        # ... and the same pages in a re-issued file (another checksum) are accepted and linked.
        doc = pymupdf.open(original)
        doc.set_metadata({"title": "A re-issue"})
        doc.save(tmp_path / "reissue.pdf")
        set_source(directory, "tiny", (tmp_path / "reissue.pdf").as_uri())
        out = client.post("/api/starters/tiny/import").json()
        assert out["book"]["id"] == book_id and out["file"] == "downloaded" and "re-issued" in out["note"]
        assert client.get("/api/starters").json()[0]["file_missing"] is False
        assert client.get(f"/api/books/{book_id}/pages/1/image").status_code == 200
        assert db.val("SELECT COUNT(*) FROM pages WHERE book_id = ? AND raw_text != ''", [book_id], 0) > 0
        assert len(client.get("/api/books").json()) == 1
        assert client.post("/api/starters/tiny/import").json()["file"] == "present"


def test_setup_guide_state(env, pdf_path, tmp_path, monkeypatch):
    from margin.api.app import create_app

    monkeypatch.setenv("MARGIN_STARTERS", str(tmp_path / "none"))
    with TestClient(create_app()) as client:
        assert client.get("/api/starters").json() == []
        o = client.get("/api/onboarding").json()
        assert o == {"show": True, "started_at": None, "completed_at": None, "step": None, "book_id": None, "n_books": 0}
        assert client.put("/api/onboarding", json={"step": "nowhere"}).status_code == 400
        assert client.put("/api/onboarding", json={"book_id": 99}).status_code == 404
        book_id, _ = add_book(pdf_path)
        # A guide that was begun stays open once the library has a book ...
        o = client.put("/api/onboarding", json={"step": "you", "book_id": book_id}).json()
        assert o["show"] and o["step"] == "you" and o["book_id"] == book_id and o["started_at"] and o["n_books"] == 1
        o = client.put("/api/onboarding", json={"completed": True}).json()
        assert not o["show"] and o["completed_at"]
        o = client.put("/api/onboarding", json={"restart": True}).json()
        assert o["show"] and o["step"] == "setup" and o["completed_at"] is None and o["book_id"] == book_id
        client.put("/api/onboarding", json={"completed": True})
        client.delete(f"/api/books/{book_id}")
        assert client.get("/api/onboarding").json()["book_id"] is None

    # ... but a library that already has books and never saw the guide is left alone.
    _, db = fresh_home(tmp_path, monkeypatch, "home-existing")
    add_book(pdf_path)
    with TestClient(create_app()) as client:
        assert client.get("/api/onboarding").json()["show"] is False


def test_shipped_starters_are_complete(env, monkeypatch):
    """The catalogue in the repository: every starter has its bundle, a licence, a credit line
    and a download address, and the bundle is the book the catalogue says it is."""
    monkeypatch.delenv("MARGIN_STARTERS", raising=False)
    _, db, _ = env
    raw = json.loads((starter.starters_dir() / "catalog.json").read_text())["starters"]
    entries = starter.load_catalog()
    assert entries and len(entries) == len(raw)  # none is left without a bundle
    for e in entries:
        bundle = starter.load_bundle(e)
        assert bundle["book"]["sha256"] == e["source"]["sha256"] and bundle["book"]["n_pages"] == e["n_pages"]
        assert e["license"]["name"] and e["attribution"] and e["source"]["url"].startswith("https://") and e["source"]["bytes"] > 0
        assert e["built"] == starter.built_summary(bundle) and e["built"]["ready_chapters"] and e["built"]["n_concepts"] > 0
        assert all(i["role"] != "mission" for i in bundle["tables"]["items"])
        book_id = starter.import_starter(e["slug"], db, download=False)["book_id"]
        assert db.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND status = 'active'", [book_id]) == e["built"]["n_concepts"]
    assert len(starter.list_starters(db)) == len(entries) and all(s["file_missing"] for s in starter.list_starters(db))


def test_old_explanations_are_dropped_from_a_database_and_from_an_old_bundle(env):
    """Scenarios (prediction items, no longer served) once carried a model-written explanation and
    worked example. Opening a database built then removes them, and an old bundle is imported
    without them."""
    _, db, _ = env
    book = db.insert("books", title="B", format="pdf", source_path="x", sha256="s", n_pages=1, created_at=now_iso())
    ch = db.insert("chapters", book_id=book, number=1, ord=1, title="C", page_start=1, page_end=1)
    old = {"title": "T", "setup_md": "S", "explanation_md": "Because the model said so.", "worked_example_md": "Step 1.", "naive": {"value": 0.5}}
    item = db.insert("items", book_id=book, chapter_id=ch, role="prediction", kind="numeric", status="verified", created_at=now_iso(), payload=json.dumps(old))
    kept = db.insert("items", book_id=book, chapter_id=ch, role="variant", kind="numeric", status="verified", created_at=now_iso(), payload=json.dumps({"solution_md": "x = 2"}))
    reopened = db_mod.DB(db.path)
    p = json.loads(reopened.val("SELECT payload FROM items WHERE id = ?", [item]))
    assert p == {"title": "T", "setup_md": "S", "naive": {"value": 0.5}}
    assert json.loads(reopened.val("SELECT payload FROM items WHERE id = ?", [kept])) == {"solution_md": "x = 2"}
    assert json.loads(starter._without_explanations(json.dumps(old))) == p and starter._without_explanations('{"a": 1}') == '{"a": 1}'
