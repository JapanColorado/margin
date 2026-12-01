"""Starter textbooks: openly licensed books whose builds ship with the repository.

A starter is two things in `starters/`: an entry in `catalog.json` (what the book is, its
licence, where the publisher serves its file) and a bundle `<slug>.json.gz` (what Crucible
built from it: transcribed pages, chunks, the knowledge graph, verified items, sealed chapter
tests). Importing a starter inserts the bundle into the library and fetches the book's file
from its publisher, so the repository carries no PDF.

A bundle holds content only. Nothing about a learner travels in it: no attempts, mastery,
plans or profile, and nothing written from somebody's interests (missions are left out).

    crucible starter list
    crucible starter import <slug>
    crucible starter export <book_id> <slug>     (maintainers: write a bundle from a built book)
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import shutil
import statistics
import tempfile
import threading
import urllib.request
from pathlib import Path
from typing import Any

from . import __version__
from .config import Settings, get_settings
from .db import DB, get_db
from .util import jdump, jload, now_iso

FORMAT = "crucible-starter"
VERSION = 1
MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024
FINGERPRINT_PAGES = 40

_import_lock = threading.Lock()


class StarterError(ValueError):
    pass


# ---------------------------------------------------------------- the catalogue


def starters_dir() -> Path:
    """$CRUCIBLE_STARTERS, or `starters/` in a source checkout."""
    if os.environ.get("CRUCIBLE_STARTERS"):
        return Path(os.environ["CRUCIBLE_STARTERS"])
    return Path(__file__).resolve().parents[2] / "starters"


def load_catalog(directory: Path | None = None) -> list[dict]:
    path = (directory or starters_dir()) / "catalog.json"
    if not path.exists():
        return []
    # An entry written ahead of its build (no bundle yet) is not on offer.
    return [e for e in json.loads(path.read_text(encoding="utf-8")).get("starters", []) if e.get("bundle") and (e.get("source") or {}).get("sha256")]


def _entry(slug: str, directory: Path | None = None) -> dict:
    for e in load_catalog(directory):
        if e["slug"] == slug:
            return e
    raise StarterError(f"no starter called {slug!r}; see `crucible starter list`")


def _book_for(db: DB, entry: dict) -> Any | None:
    """The library's copy of this starter, if it has one: the book an earlier import made, or
    a book added from the same file."""
    book_id = db.kv_get(f"starter:{entry['slug']}")
    if book_id is not None:
        row = db.one("SELECT * FROM books WHERE id = ?", [book_id])
        if row is not None:
            return row
    return db.one("SELECT * FROM books WHERE sha256 = ?", [entry["source"]["sha256"]])


def starter_view(db: DB, entry: dict) -> dict:
    book = _book_for(db, entry)
    lic = entry.get("license") or {}
    return {
        "slug": entry["slug"],
        "title": entry["title"],
        "author": entry.get("author") or "",
        "subject": entry.get("subject") or "",
        "blurb": entry.get("blurb") or "",
        "license": {"name": lic.get("name") or "", "url": lic.get("url"), "note": lic.get("note")},
        "attribution": entry.get("attribution") or "",
        "homepage": entry.get("homepage"),
        "n_pages": entry.get("n_pages") or 0,
        "download_mb": round((entry["source"].get("bytes") or 0) / 1e6, 1),
        "built": entry.get("built") or {"n_chapters": 0, "n_chapters_mapped": 0, "n_concepts": 0, "n_items": 0, "ready_chapters": [], "has_diagnostic": False},
        "book_id": book["id"] if book else None,
        "file_missing": bool(book) and not Path(book["source_path"]).exists(),
    }


def list_starters(db: DB | None = None) -> list[dict]:
    db = db or get_db()
    return [starter_view(db, e) for e in load_catalog()]


# ---------------------------------------------------------------- export

# The columns that are content. Everything else on these tables is about a learner.
_CHUNK_COLS = ["id", "chapter_id", "ord", "section", "kind", "page_start", "page_end", "text"]
_NODE_COLS = ["id", "chapter_id", "key", "name", "kind", "description", "ord", "status", "merged_into"]
_EDGE_COLS = ["src", "dst", "type", "confidence", "rationale", "origin", "status", "review_sample"]
_ITEM_COLS = ["id", "chapter_id", "node_id", "role", "kind", "source", "sealed", "payload", "exact", "correct_index", "verification", "form", "audit_sample", "created_at", "difficulty"]
_EPISODE_COLS = ["chapter_id", "node_id", "item_id", "clean", "payload", "verification", "created_at"]
_CAPSTONE_COLS = ["chapter_id", "kind", "payload", "verification", "created_at"]


def _rows(db: DB, sql: str, params: list, cols: list[str]) -> list[dict]:
    return [{c: r[c] for c in cols} for r in db.all(sql, params)]


def export_bundle(book_id: int, db: DB | None = None) -> dict:
    """Everything built for a book, as one JSON-serialisable document (ids are the source
    library's; `import_bundle` renumbers them)."""
    db = db or get_db()
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    if book is None:
        raise StarterError(f"no book {book_id}")

    chapters = []
    kept_ready: set[int] = set()
    for c in db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id]):
        # A chapter built for the textbook-only arm of somebody's experiment has a sealed test
        # and no study material. For a new learner it is simply a chapter not built yet.
        ready = c["stage0_status"] == "ready" and c["condition"] == "crucible"
        if ready:
            kept_ready.add(c["id"])
        chapters.append(
            {
                "id": c["id"], "number": c["number"], "ord": c["ord"], "title": c["title"], "page_start": c["page_start"], "page_end": c["page_end"],
                "stage0_status": "ready" if ready else "none", "condition": "crucible" if ready else None,
                "graph_status": "ready" if c["graph_status"] == "ready" else "none",
            }
        )

    pages = _rows(db, "SELECT page_no, markdown, source FROM pages WHERE book_id = ? AND markdown IS NOT NULL ORDER BY page_no", [book_id], ["page_no", "markdown", "source"])
    needs_model = [r["page_no"] for r in db.all("SELECT page_no FROM pages WHERE book_id = ? AND needs_model = 1 ORDER BY page_no", [book_id])]
    # A spread of pages as the publisher's file reads them, to recognise a re-issued file.
    wordy = [r for r in db.all("SELECT page_no, raw_text FROM pages WHERE book_id = ? ORDER BY page_no", [book_id]) if len(r["raw_text"].split()) >= 40]
    step = max(1, len(wordy) // FINGERPRINT_PAGES)
    fingerprint = {str(r["page_no"]): " ".join(r["raw_text"].split()[:150]) for r in wordy[::step]}

    chunks = _rows(db, "SELECT * FROM chunks WHERE book_id = ? ORDER BY id", [book_id], _CHUNK_COLS)
    nodes = _rows(db, "SELECT * FROM nodes WHERE book_id = ? ORDER BY id", [book_id], _NODE_COLS)
    citations = _rows(
        db, "SELECT nc.node_id, nc.chunk_id, nc.quote FROM node_citations nc JOIN nodes n ON n.id = nc.node_id WHERE n.book_id = ? ORDER BY nc.id", [book_id], ["node_id", "chunk_id", "quote"]
    )
    edges = _rows(db, "SELECT * FROM edges WHERE book_id = ? AND status = 'active' ORDER BY id", [book_id], _EDGE_COLS)

    # Verified items only. Missions are written from one learner's interests and stay behind;
    # so do sealed forms that belong to a diagnostic run, a cumulative exam or an experiment.
    tests = [
        t
        for t in db.all("SELECT * FROM sealed_tests WHERE book_id = ? AND kind = 'chapter' ORDER BY id", [book_id])
        if t["chapter_id"] in kept_ready and t["experiment_id"] is None
    ]
    test_items = {i for t in tests for i in jload(t["item_ids"], [])}
    items = []
    for r in db.all("SELECT * FROM items WHERE book_id = ? AND status = 'verified' AND role != 'mission' ORDER BY id", [book_id]):
        if r["role"] == "sealed_test" and r["id"] not in test_items:
            continue
        items.append({c: r[c] for c in _ITEM_COLS})
    item_ids = {i["id"] for i in items}
    sealed_tests = [
        {"chapter_id": t["chapter_id"], "label": t["label"], "delay_days": t["delay_days"], "item_ids": [i for i in jload(t["item_ids"], []) if i in item_ids]} for t in tests
    ]
    episodes = [e for e in _rows(db, "SELECT * FROM apprentice_episodes WHERE book_id = ? AND status = 'verified' ORDER BY id", [book_id], _EPISODE_COLS) if e["item_id"] in item_ids]
    capstones = _rows(db, "SELECT * FROM capstones WHERE book_id = ? AND status = 'verified' ORDER BY id", [book_id], _CAPSTONE_COLS)

    kv: dict[str, Any] = {"exercises": {}, "sealed_exercise_labels": {}, "reconciled": db.kv_get(f"reconciled:{book_id}", [])}
    for cid in kept_ready:
        for name in ("exercises", "sealed_exercise_labels"):
            v = db.kv_get(f"{name}:{cid}")
            if v is not None:
                kv[name][str(cid)] = v

    return {
        "format": FORMAT,
        "version": VERSION,
        "crucible_version": __version__,
        "exported_at": now_iso(),
        "book": {"title": book["title"], "author": book["author"], "format": book["format"], "sha256": book["sha256"], "n_pages": book["n_pages"]},
        "needs_model": needs_model,
        "fingerprint": fingerprint,
        "tables": {
            "chapters": chapters, "pages": pages, "chunks": chunks, "nodes": nodes, "node_citations": citations, "edges": edges,
            "items": items, "sealed_tests": sealed_tests, "apprentice_episodes": episodes, "capstones": capstones,
        },
        "kv": kv,
    }


def built_summary(bundle: dict) -> dict:
    t = bundle["tables"]
    active = [n for n in t["nodes"] if n["status"] == "active"]
    mapped = {n["chapter_id"] for n in active}
    return {
        "n_chapters": len(t["chapters"]),
        "n_chapters_mapped": len(mapped),
        "n_concepts": len(active),
        "n_items": len(t["items"]),
        "ready_chapters": [{"number": c["number"], "title": c["title"]} for c in t["chapters"] if c["stage0_status"] == "ready"],
        "has_diagnostic": any(i["role"] == "diagnostic" for i in t["items"]),
    }


def write_starter(book_id: int, slug: str, db: DB | None = None, directory: Path | None = None) -> dict:
    """Export a built book as the starter `slug`: writes the bundle and fills in the catalogue
    entry's measured fields. The descriptive fields (subject, blurb, licence, attribution,
    homepage, source url) are written by hand in catalog.json; a new slug gets placeholders."""
    db = db or get_db()
    directory = directory or starters_dir()
    directory.mkdir(parents=True, exist_ok=True)
    bundle = export_bundle(book_id, db)
    book = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    raw = json.dumps(bundle, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    name = f"{slug}.json.gz"
    with open(directory / name, "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", mtime=0) as gz:
        gz.write(raw)

    path = directory / "catalog.json"
    catalog = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"starters": []}
    entry = next((e for e in catalog["starters"] if e["slug"] == slug), None)
    if entry is None:
        entry = {
            "slug": slug, "title": book["title"], "author": book["author"] or "", "subject": "", "blurb": "",
            "license": {"name": "", "url": None, "note": None}, "attribution": "", "homepage": None, "source": {"url": ""},
        }
        catalog["starters"].append(entry)
    src = Path(book["source_path"])
    entry["source"].update({"sha256": book["sha256"], "format": book["format"]})
    if src.exists():
        entry["source"]["bytes"] = src.stat().st_size
    entry.update({"bundle": name, "n_pages": book["n_pages"], "built": built_summary(bundle)})
    path.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return entry


# ---------------------------------------------------------------- import


def load_bundle(entry: dict, directory: Path | None = None) -> dict:
    path = (directory or starters_dir()) / entry["bundle"]
    if not path.exists():
        raise StarterError(f"the bundle for {entry['slug']!r} is missing from {path.parent}")
    with gzip.open(path, "rb") as f:
        bundle = json.loads(f.read().decode("utf-8"))
    if bundle.get("format") != FORMAT:
        raise StarterError(f"{path.name} is not a Crucible starter bundle")
    if bundle.get("version", 0) > VERSION:
        raise StarterError(f"{path.name} was written by a newer Crucible (bundle version {bundle['version']}); update this checkout")
    return bundle


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def _download(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": f"crucible/{__version__}"})
    done = 0
    with urllib.request.urlopen(req, timeout=60) as res, open(dest, "wb") as out:  # noqa: S310 - the URL comes from the repository's own catalogue
        while chunk := res.read(1 << 20):
            done += len(chunk)
            if done > MAX_DOWNLOAD_BYTES:
                raise StarterError("the file is far larger than expected; stopped")
            out.write(chunk)


def _page_texts(path: Path) -> dict[int, str]:
    from .ingest import pdf as pdf_mod

    with pdf_mod.open_pdf(path) as doc:
        return {p: pdf_mod.page_text(doc, p) for p in range(1, doc.page_count + 1)}


def _same_pages(texts: dict[int, str], bundle: dict) -> bool:
    """Is this file, whose checksum differs, still the book the bundle was built from? The
    built material cites page numbers, so the pages must be the same pages in the same places."""
    from .ingest.structure import _words_alike

    if len(texts) != bundle["book"]["n_pages"]:
        return False
    fp = bundle.get("fingerprint") or {}
    if len(fp) < min(8, sum(1 for t in texts.values() if len(t.split()) >= 40)):
        return False
    scores = [_words_alike(want, " ".join(texts.get(int(p), "").split()[:150])) for p, want in fp.items()]
    return statistics.median(scores) >= 0.9 and sum(x >= 0.75 for x in scores) >= 0.9 * len(scores)


def fetch_source(entry: dict, bundle: dict, s: Settings) -> tuple[Path, str | None, str, str | None, dict[int, str] | None]:
    """Make sure the book's file is in the library.
    Returns (path, its sha256 or None, "downloaded" | "present" | "missing", note, page texts)."""
    src = entry["source"]
    fmt = src.get("format") or bundle["book"]["format"]
    s.books_dir.mkdir(parents=True, exist_ok=True)
    dest = s.books_dir / f"{src['sha256'][:16]}.{fmt}"
    if dest.exists():
        digest = _sha256(dest)
        if digest == src["sha256"]:
            return dest, digest, "present", None, _page_texts(dest) if fmt == "pdf" else None
        if fmt == "pdf":  # an accepted re-issue, fetched by an earlier import
            texts = _page_texts(dest)
            if _same_pages(texts, bundle):
                return dest, digest, "present", None, texts
    if not src.get("url"):
        return dest, None, "missing", "This starter has no download address. Add the book's file with `crucible add` to link it.", None
    tmp = Path(tempfile.mkstemp(dir=s.books_dir, suffix=".part")[1])
    try:
        try:
            _download(src["url"], tmp)
        except Exception as e:  # noqa: BLE001 - no network, a moved file, a full disk: the book still imports
            return dest, None, "missing", (
                f"The book's file could not be fetched from {src['url']} ({e}). Everything built for it is imported; "
                "page images are unavailable and new material cannot be written until the file is linked. Try the import again, or add the file with `crucible add`."
            ), None
        digest = _sha256(tmp)
        texts = None
        note = None
        if fmt == "pdf":
            try:
                texts = _page_texts(tmp)
            except Exception as e:  # noqa: BLE001 - an error page saved as .pdf
                return dest, None, "missing", f"What {src['url']} returned is not a readable PDF ({e}). Everything built for the book is imported; add its file with `crucible add` to link it.", None
        if digest != src["sha256"]:
            if texts is None or not _same_pages(texts, bundle):
                return dest, None, "missing", (
                    f"The publisher's file at {src['url']} has changed since this starter was built and its pages no longer line up, "
                    "so it was not linked. Everything built for the book is imported; page images are unavailable."
                ), None
            note = "The publisher has re-issued this file since the starter was built. Its pages line up with the built material, so it was linked."
        shutil.move(str(tmp), dest)
        return dest, digest, "downloaded", note, texts
    finally:
        tmp.unlink(missing_ok=True)


def _remap_json(obj: Any, maps: dict[str, dict[int, int]]) -> Any:
    """Row ids that live inside JSON payloads: citations ({chunk_id}), a mission case's tools
    ({tool_node_ids}), a held-out exercise's chunk ({chunk})."""
    if isinstance(obj, list):
        return [_remap_json(x, maps) for x in obj]
    if not isinstance(obj, dict):
        return obj
    out = {}
    for k, v in obj.items():
        if k in ("chunk_id", "chunk") and isinstance(v, int):
            out[k] = maps["chunks"].get(v, v)
        elif k == "tool_node_ids" and isinstance(v, list):
            out[k] = [maps["nodes"].get(x) if isinstance(x, int) else x for x in v]
        elif k == "case_item_ids" and isinstance(v, list):
            out[k] = [maps["items"].get(x, x) for x in v]
        else:
            out[k] = _remap_json(v, maps)
    return out


def _remap_text(s: str | None, maps: dict[str, dict[int, int]]) -> str | None:
    if not s:
        return s
    return jdump(_remap_json(json.loads(s), maps))


_RETIRED_FIELDS = ("explanation_md", "worked_example_md")


def _without_explanations(payload: str | None) -> str | None:
    """A bundle exported before the Reader carries a model-written explanation and worked
    example with each scenario. Nothing serves them any more, so they are not imported."""
    if not payload or not any(f in payload for f in _RETIRED_FIELDS):
        return payload
    p = json.loads(payload)
    if not isinstance(p, dict):
        return payload
    return json.dumps({k: v for k, v in p.items() if k not in _RETIRED_FIELDS}, ensure_ascii=False)


def insert_bundle(db: DB, bundle: dict, source_path: Path, sha256: str, texts: dict[int, str] | None) -> int:
    """Insert a bundle as a new book, renumbering every row. One transaction."""
    t = bundle["tables"]
    b = bundle["book"]
    needs = set(bundle.get("needs_model") or [])
    md = {p["page_no"]: p for p in t["pages"]}
    maps: dict[str, dict[int, int]] = {"chapters": {}, "chunks": {}, "nodes": {}, "items": {}}
    with db.tx() as con:
        book_id = con.execute(
            "INSERT INTO books (title, author, format, source_path, sha256, n_pages, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [b["title"], b["author"], b["format"], str(source_path), sha256, b["n_pages"], now_iso()],
        ).lastrowid
        con.executemany(
            "INSERT INTO pages (book_id, page_no, raw_text, markdown, source, needs_model) VALUES (?, ?, ?, ?, ?, ?)",
            [
                (book_id, p, (texts or {}).get(p) or (md[p]["markdown"] if b["format"] == "epub" and p in md else ""), md[p]["markdown"] if p in md else None, md[p]["source"] if p in md else None, int(p in needs))
                for p in range(1, b["n_pages"] + 1)
            ],
        )
        for c in t["chapters"]:
            maps["chapters"][c["id"]] = con.execute(
                "INSERT INTO chapters (book_id, number, ord, title, page_start, page_end, condition, stage0_status, graph_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [book_id, c["number"], c["ord"], c["title"], c["page_start"], c["page_end"], c["condition"], c["stage0_status"], c["graph_status"]],
            ).lastrowid
        ch = maps["chapters"]
        for c in t["chunks"]:
            maps["chunks"][c["id"]] = con.execute(
                "INSERT INTO chunks (book_id, chapter_id, ord, section, kind, page_start, page_end, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [book_id, ch[c["chapter_id"]], c["ord"], c["section"], c["kind"], c["page_start"], c["page_end"], c["text"]],
            ).lastrowid
        for n in t["nodes"]:
            maps["nodes"][n["id"]] = con.execute(
                "INSERT INTO nodes (book_id, chapter_id, key, name, kind, description, ord, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [book_id, ch[n["chapter_id"]], n["key"], n["name"], n["kind"], n["description"], n["ord"], n["status"]],
            ).lastrowid
        nd = maps["nodes"]
        for n in t["nodes"]:
            if n["merged_into"] is not None and n["merged_into"] in nd:
                con.execute("UPDATE nodes SET merged_into = ? WHERE id = ?", [nd[n["merged_into"]], nd[n["id"]]])
        con.executemany(
            "INSERT INTO node_citations (node_id, chunk_id, quote) VALUES (?, ?, ?)",
            [(nd[c["node_id"]], maps["chunks"][c["chunk_id"]], c["quote"]) for c in t["node_citations"] if c["node_id"] in nd and c["chunk_id"] in maps["chunks"]],
        )
        con.executemany(
            "INSERT INTO edges (book_id, src, dst, type, confidence, rationale, origin, status, review_sample) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(book_id, nd[e["src"]], nd[e["dst"]], e["type"], e["confidence"], e["rationale"], e["origin"], e["status"], e["review_sample"]) for e in t["edges"] if e["src"] in nd and e["dst"] in nd],
        )
        for i in t["items"]:
            i = {**i, "payload": _without_explanations(i["payload"])}
            maps["items"][i["id"]] = con.execute(
                """INSERT INTO items (book_id, chapter_id, node_id, role, kind, source, sealed, status, payload, exact, correct_index, verification, form,
                                      audit_sample, created_at, difficulty) VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    book_id, ch[i["chapter_id"]], nd.get(i["node_id"]), i["role"], i["kind"], i["source"], i["sealed"], _remap_text(i["payload"], maps), i["exact"],
                    i["correct_index"], i["verification"], i["form"], i["audit_sample"], i["created_at"], i.get("difficulty"),
                ],
            ).lastrowid
        it = maps["items"]
        for s in t["sealed_tests"]:
            con.execute(
                "INSERT INTO sealed_tests (kind, book_id, chapter_id, label, delay_days, item_ids) VALUES ('chapter', ?, ?, ?, ?, ?)",
                [book_id, ch[s["chapter_id"]], s["label"], s["delay_days"], jdump([it[x] for x in s["item_ids"] if x in it])],
            )
        for e in t["apprentice_episodes"]:
            if e["node_id"] in nd and e["item_id"] in it:
                con.execute(
                    "INSERT INTO apprentice_episodes (book_id, chapter_id, node_id, item_id, status, clean, payload, verification, created_at) VALUES (?, ?, ?, ?, 'verified', ?, ?, ?, ?)",
                    [book_id, ch[e["chapter_id"]], nd[e["node_id"]], it[e["item_id"]], e["clean"], _remap_text(e["payload"], maps), e["verification"], e["created_at"]],
                )
        for c in t["capstones"]:
            con.execute(
                "INSERT INTO capstones (book_id, chapter_id, kind, status, payload, verification, created_at) VALUES (?, ?, ?, 'verified', ?, ?, ?)",
                [book_id, ch[c["chapter_id"]], c["kind"], _remap_text(c["payload"], maps), c["verification"], c["created_at"]],
            )
        kv = bundle.get("kv") or {}

        def put(key: str, value: Any) -> None:
            con.execute("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, json.dumps(value)])

        for name in ("exercises", "sealed_exercise_labels"):
            for cid, value in (kv.get(name) or {}).items():
                if int(cid) in ch:
                    put(f"{name}:{ch[int(cid)]}", _remap_json(value, maps))
        put(f"reconciled:{book_id}", [ch[c] for c in kv.get("reconciled") or [] if c in ch])
    return book_id


def import_starter(slug: str, db: DB | None = None, settings: Settings | None = None, download: bool = True) -> dict:
    """Put a starter in the library. Safe to repeat: a starter that is already there is
    returned as it is, and only its file is fetched again if that was missing.
    Returns {"book_id", "file": "downloaded" | "present" | "missing", "note", "created"}."""
    db = db or get_db()
    s = settings or get_settings()
    entry = _entry(slug)
    with _import_lock:
        bundle = load_bundle(entry)
        existing = _book_for(db, entry)
        if existing is not None and Path(existing["source_path"]).exists():
            db.kv_set(f"starter:{slug}", existing["id"])
            return {"book_id": existing["id"], "file": "present", "note": None, "created": False}

        if download:
            path, digest, state, note, texts = fetch_source(entry, bundle, s)
        else:
            fmt = entry["source"].get("format") or bundle["book"]["format"]
            path, digest, state, note, texts = s.books_dir / f"{entry['source']['sha256'][:16]}.{fmt}", None, "missing", "The book's file was not fetched.", None

        if existing is not None:
            # In the library without its file (an earlier import could not fetch it, or the
            # database came from another machine): link the file, fill in the page texts.
            if state != "missing":
                with db.tx() as con:
                    con.execute("UPDATE books SET source_path = ?, sha256 = ? WHERE id = ?", [str(path), digest, existing["id"]])
                    if texts:
                        con.executemany(
                            "UPDATE pages SET raw_text = ? WHERE book_id = ? AND page_no = ? AND raw_text = ''", [(txt, existing["id"], p) for p, txt in texts.items()]
                        )
            db.kv_set(f"starter:{slug}", existing["id"])
            return {"book_id": existing["id"], "file": state, "note": note, "created": False}

        book_id = insert_bundle(db, bundle, path, digest or entry["source"]["sha256"], texts)
        db.kv_set(f"starter:{slug}", book_id)
        return {"book_id": book_id, "file": state, "note": note, "created": True}
