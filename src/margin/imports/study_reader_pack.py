"""Packing Study Reader's data on the laptop for `margin import-study-reader` (`margin
study-reader-pack`). Nothing under Study Reader's folder is written: its database is opened read
only and copied with SQLite's online backup (safe while the app is open), and its folders and book
files are copied.

The pack is a folder (or a .tar.gz holding one folder, `study-reader-pack/`):

    study-reader.db      the database, consistent as of one moment
    media/               card images (as Study Reader stores them, by name)
    snippets/            images a chat quoted
    web/                 web pages saved as PDFs
    books/<id>.<ext>     every book file the `books` table points at, by its stored path
    manifest.json        when, from where, the laptop's time zone, the books found and missing,
                         and Study Reader's row counts

Uses only the standard library, so it runs without a Margin home (and never creates one).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import tarfile
import tempfile
import time
from contextlib import closing
from pathlib import Path

FORMAT = 1
DB_NAME = "study-reader.db"
FOLDERS = ("media", "snippets", "web")
ROOT = "study-reader-pack"
TABLES = (
    "books", "decks", "question_groups", "questions", "attempts", "chats", "messages", "snippets", "notes",
    "calculations", "narrations", "quiz_answers", "settings", "phone_events",
)  # fmt: skip


class PackError(RuntimeError):
    pass


def default_data_dir() -> Path:
    """Where Study Reader keeps its data (its db.data_dir, without creating it)."""
    if os.environ.get("STUDY_READER_DATA"):
        return Path(os.environ["STUDY_READER_DATA"]).expanduser()
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "study-reader"


def local_timezone() -> str:
    """This machine's time zone as an IANA name ("" if it can't be told), so the server counts
    practice days as the laptop did."""
    tz = os.environ.get("TZ", "").lstrip(":")
    if tz and "/" in tz and not tz.startswith("/"):
        return tz
    try:
        name = Path("/etc/timezone").read_text().strip()
        if name:
            return name
    except OSError:
        pass
    try:
        target = os.path.realpath("/etc/localtime")
        if "zoneinfo/" in target:
            return target.split("zoneinfo/", 1)[1]
    except OSError:
        pass
    return ""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def backup_db(src: Path, dest: Path) -> None:
    """SQLite's online backup of a database opened read only (its WAL's contents come along)."""
    with closing(sqlite3.connect(f"file:{src}?mode=ro", uri=True)) as con, closing(sqlite3.connect(dest)) as out:
        con.backup(out)
    with closing(sqlite3.connect(dest)) as out:
        ok = out.execute("PRAGMA quick_check").fetchone()[0]
        out.execute("PRAGMA journal_mode=DELETE")  # one self-contained file
    if ok != "ok":
        raise PackError(f"the copied database failed its check: {ok}")


def make_folder(data_dir: Path, out: Path, log=print) -> dict:
    """Write the pack's folder at `out` (which must not exist yet). Returns the manifest."""
    data_dir = Path(data_dir).expanduser()
    db = data_dir / DB_NAME
    if not db.is_file():
        raise PackError(f"no Study Reader database at {db}")
    out.mkdir(parents=True)
    backup_db(db, out / DB_NAME)
    for name in FOLDERS:
        if (data_dir / name).is_dir():
            shutil.copytree(data_dir / name, out / name)
    (out / "books").mkdir()
    books, missing = [], []
    with closing(sqlite3.connect(out / DB_NAME)) as con:
        con.row_factory = sqlite3.Row
        counts = {t: con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in TABLES if _has_table(con, t)}
        rows = con.execute("SELECT id, hash, path, title, source_url FROM books ORDER BY id").fetchall()
    for r in rows:
        src = Path(r["path"])
        entry = {"id": r["id"], "title": r["title"], "path": r["path"], "hash": r["hash"], "source_url": r["source_url"], "file": None}
        if src.is_file():
            name = f"books/{r['id']}{src.suffix.lower()}"
            shutil.copy2(src, out / name)
            entry["file"] = name
            entry["size"] = (out / name).stat().st_size
            digest = sha256_file(out / name)
            entry["file_hash_matches"] = digest == r["hash"]
            if digest != r["hash"]:
                entry["file_hash"] = digest
        else:
            missing.append(r["id"])
        books.append(entry)
    manifest = {
        "format": FORMAT, "made_at": time.time(), "data_dir": str(data_dir), "timezone": local_timezone(),
        "counts": counts, "books": books, "missing_books": missing,
    }  # fmt: skip
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    for b in books:
        if b["file"] is None:
            log(f"book {b['id']} ({b['title']}): file missing at {b['path']}" + (f"; it is a web page ({b['source_url']})" if b["source_url"] else ""))
        elif not b.get("file_hash_matches", True):
            log(f"book {b['id']} ({b['title']}): the file has changed since Study Reader opened it (its checksum differs)")
    return manifest


def _has_table(con, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def pack(data_dir: Path, out: Path, log=print) -> dict:
    """The pack at `out`: a .tar.gz (or .tgz) file, else a folder. Neither may exist yet."""
    out = Path(out).expanduser()
    if out.exists():
        raise PackError(f"{out} already exists")
    if not out.name.endswith((".tar.gz", ".tgz")):
        return make_folder(data_dir, out, log)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="study-reader-pack-") as tmp:
        manifest = make_folder(data_dir, Path(tmp) / ROOT, log)
        part = out.with_name(out.name + ".part")
        with tarfile.open(part, "w:gz") as tar:
            tar.add(Path(tmp) / ROOT, arcname=ROOT)
        os.replace(part, out)
    return manifest


def unpack(path: Path, into: Path) -> Path:
    """The folder of a pack: `path` itself if it is a folder, else the .tar.gz extracted into
    `into` (members that would land outside it are refused)."""
    path = Path(path).expanduser()
    if path.is_dir():
        folder = path
    elif path.is_file():
        with tarfile.open(path, "r:*") as tar:
            tar.extractall(into, filter="data")
        folder = into / ROOT if (into / ROOT).is_dir() else into
    else:
        raise PackError(f"no such file or folder: {path}")
    if not (folder / DB_NAME).is_file():
        raise PackError(f"{path} holds no {DB_NAME}")
    return folder
