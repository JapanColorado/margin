"""The import from Study Reader (`margin import-study-reader <pack>`).

It reads a pack made on the laptop (study_reader_pack.py) and brings over, as often as it is run:

- settings: the FSRS weights, desired retention, new cards a day, the new-versions switch, the
  rewards switch and daily goal; the laptop's time zone if Margin has none, so days fall the same;
- books: each matched to one in Margin's library by its file's SHA-256, else added from its file
  as an upload is (ingest/structure.add_book: which finds the same pages in another copy already
  here, too); no job is started and no model called, so a PDF without bookmarks is added without
  chapters, which a model must find later. A book whose file is missing is recorded, with a web
  page's address, in `book_imports`, which also keeps the page last open and when it was finished;
- decks, card groups and cards (types, fields, tags, flags, suspension, page, book), with the images
  their fields name copied to $MARGIN_HOME/media and the references rewritten to /api/media/<name>;
  Study Reader's new versions of cards are not taken (none was checked by the Verifier;
  Margin writes and checks its own after the next answer), its "nothing to vary" marks are;
- attempts as card reviews (source "import": they count for streaks and the calendar, not XP), then
  every card's schedule: replayed from its reviews (schedule.replay) and compared with what Study
  Reader stored; where they differ (history from Anki, attempts made before Study Reader seeded its
  fuzz, an older FSRS) Study Reader's is kept, recorded as what later replays start from
  (schedule.set_start), and the difference reported. A card that also has Margin's own reviews is
  replayed from the merged log (and the starting state recorded before them);
- the rewards (XP, freezes, frozen days, achievements, goals met) as the rewards baseline;
- chats as transcripts (no Claude session carries over), their messages, and the passages they
  quoted (image ones copied), anchored to the book's Reader units where it has any (anchors.py),
  else kept unplaced with their page and quote; notes likewise;
- links from cards of books with a concept map to their concepts (concept_links.py).

Everything is keyed by `source_ref` ("study-reader:question:123"), so running it again adds what is
new and updates what changed, and never doubles an attempt. Study Reader is the source of truth
until the cutover: what it holds overwrites the imported copy (edits made in Margin to an imported
card's fields, deck, flag or suspension are lost at the next run); what only Margin has (its own
reviews, verified new versions, concept links) is kept. Nothing is ever deleted, except a chat
message Study Reader no longer has (a reply regenerated there), while the chat has no message of
Margin's own.

Not taken, and counted as such: calculator history (Margin keeps it in the browser), read-aloud
narrations (rewritten per section), quiz answers in chats (Quiz me is retired; a question's first
answer is already an attempt), phone-sync bookkeeping, and Make with Claude drafts and rewrites.

A dry run does all of it on a copy of the database (SQLite's online backup) with files written to
a temporary folder, and throws the copy away. A real run first backs the database up to
$MARGIN_HOME/backups/.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import logging
import re
import sqlite3
import tempfile
import urllib.parse
from collections import Counter, defaultdict
from contextlib import closing, contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fsrs import Card

from .. import anchors, rewards
from .. import db as db_mod
from ..cards import model, schedule, store
from ..config import Settings, get_settings, write_config
from ..db import DB
from ..util import now_iso
from . import concept_links
from .study_reader_pack import DB_NAME, PackError, backup_db, sha256_file, unpack

log = logging.getLogger(__name__)

SOURCE = "study-reader"
SAFE_MEDIA = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")  # what GET /api/media/{name} serves
DUE_TOLERANCE = 1.0  # seconds within which a replayed due date is Study Reader's
REQUIRED = {
    "books": {"id", "hash", "path", "title", "last_page", "source_url", "finished_at"},
    "decks": {"id", "name", "created_at"},
    "question_groups": {"id", "kind", "fields", "tags", "created_at", "updated_at"},
    "questions": {
        "id", "group_id", "ord", "deck_id", "book_id", "variant", "page", "stage", "fsrs", "due", "reps", "lapses",
        "suspended", "flag", "stability", "difficulty", "last_attempt", "created_at", "updated_at",
    },
    "attempts": {"id", "question_id", "rating", "source", "response", "verdict", "attempted_at", "duration", "was_new"},
    "chats": {"id", "book_id", "question_id", "title", "model", "throwaway", "created_at", "updated_at"},
    "messages": {"id", "chat_id", "role", "text", "stopped", "created_at"},
    "snippets": {"id", "message_id", "kind", "page", "text", "image_path"},
    "notes": {"id", "book_id", "page", "text", "body", "created_at", "updated_at"},
    "settings": {"key", "value"},
}  # fmt: skip
# Kept by Study Reader and not brought over: table -> why.
NOT_TAKEN = {
    "calculations": "calculator history: Margin keeps it in the browser",
    "narrations": "read-aloud narration: Margin writes it again per section",
    "quiz_answers": "answers to quizzes in chats: Quiz me is retired, and a question's first answer is already a review",
    "phone_events": "phone sync bookkeeping: the Syncthing sync is retired",
    "deck_drafts": "a Make with Claude draft",
    "draft_items": "a Make with Claude draft",
    "question_rewrites": "a Make with Claude rewrite's undo record",
}
KINDS = ("decks", "card groups", "cards", "reviews", "books", "chats", "messages", "passages", "notes")


class StudyReaderImportError(RuntimeError):
    """A pack that can't be imported (the message is shown)."""


def ref(kind: str, id_) -> str:
    return f"{SOURCE}:{kind}:{id_}"


def iso(t: float | None) -> str | None:
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds") if t is not None else None


# ---------------------------------------------------------------- the report


@dataclasses.dataclass
class Count:
    source: int = 0  # rows in Study Reader
    present: int = 0  # rows in Margin made from them, after the run
    new: int = 0
    updated: int = 0
    skipped: Counter = dataclasses.field(default_factory=Counter)  # reason -> rows not brought over
    gone: int = 0  # rows imported before whose Study Reader row no longer exists (kept)

    @property
    def ok(self) -> bool:
        return self.present + sum(self.skipped.values()) == self.source


@dataclasses.dataclass
class Report:
    dry_run: bool
    pack: str
    made_at: float | None = None
    timezone: str = ""
    counts: dict[str, Count] = dataclasses.field(default_factory=lambda: {k: Count() for k in KINDS})
    not_taken: dict[str, tuple[int, str]] = dataclasses.field(default_factory=dict)
    settings: list[str] = dataclasses.field(default_factory=list)
    books: list[dict] = dataclasses.field(default_factory=list)
    media: dict = dataclasses.field(default_factory=dict)
    schedules: dict = dataclasses.field(default_factory=dict)
    differs: list[dict] = dataclasses.field(default_factory=list)
    rewards: dict = dataclasses.field(default_factory=dict)
    concepts: dict = dataclasses.field(default_factory=dict)
    anchors: dict = dataclasses.field(default_factory=dict)
    notes: list[str] = dataclasses.field(default_factory=list)
    tally: dict[str, int] = dataclasses.field(default_factory=dict)  # things worth a note, counted
    backup: str | None = None

    @property
    def ok(self) -> bool:
        return all(c.ok for c in self.counts.values()) and self.schedules.get("due_mismatch", 0) == 0

    def as_json(self) -> dict:
        d = dataclasses.asdict(self)
        d["counts"] = {k: {**dataclasses.asdict(c), "skipped": {w: n for w, n in c.skipped.items() if n}, "ok": c.ok} for k, c in self.counts.items()}
        d["ok"] = self.ok
        return d

    def text(self, max_differences: int = 15) -> str:
        out = []
        when = datetime.fromtimestamp(self.made_at).strftime("%Y-%m-%d %H:%M") if self.made_at else "?"
        out.append(f"Import from Study Reader{' (dry run: nothing was kept)' if self.dry_run else ''}: pack made {when}" + (f" in {self.timezone}" if self.timezone else ""))
        if self.backup:
            out.append(f"database backed up first to {self.backup}")
        out.append("")
        out.append(f"{'':<14}{'Study Reader':>13}{'in Margin':>11}{'new':>7}{'updated':>9}{'skipped':>9}{'gone':>6}  check")
        for k, c in self.counts.items():
            out.append(f"{k:<14}{c.source:>13}{c.present:>11}{c.new:>7}{c.updated:>9}{sum(c.skipped.values()):>9}{c.gone:>6}  {'ok' if c.ok else 'MISMATCH'}")
            for why, n in sorted(c.skipped.items()):
                if n:
                    out.append(f"{'':<16}skipped {n}: {why}")
        if self.not_taken:
            out.append("")
            out.append("Not brought over:")
            for table, (n, why) in self.not_taken.items():
                out.append(f"  {n:>5} {table}: {why}")
        out.append("")
        out.append("Settings: " + ("; ".join(self.settings) if self.settings else "unchanged"))
        if self.media:
            m = self.media
            out.append(
                f"Card images: {m['referenced']} named by cards, {m['copied']} copied, {m['present']} already there, {m['renamed']} renamed to a servable name, "
                f"{m['missing']} missing from the pack; {m['unused']} files in Study Reader's media folder that no card names were left behind"
            )
        out.append("")
        out.append("Books:")
        for b in self.books:
            out.append(f"  study-reader:book:{b['id']}: {b['matched']}" + (f" -> Margin book {b['book_id']}" if b["book_id"] else "") + (f" ({b['note']})" if b.get("note") else ""))
        s = self.schedules
        if s:
            out.append("")
            out.append(
                f"Schedules: {s['new']} new cards, {s['copied']} scheduled cards without reviews copied as they are; {s['replayed']} cards with reviews: "
                f"{s['same']} replay to Study Reader's due date, {s['differ']} differ (Study Reader's schedule kept: {s['differ_anki']} with history from Anki, "
                f"{s['differ_other']} other), {s['merged']} merged with Margin's own reviews"
                + (f"; {s['unreadable']} with a stored state Margin could not read (replayed instead)" if s.get("unreadable") else "")
            )
            out.append(
                f"Due dates: {s['due_same']} of {s['due_checked']} cards are due exactly when Study Reader has them due"
                + (f"; {s['due_mismatch']} are not" if s["due_mismatch"] else "")
                + (f" ({s['due_merged']} more are merged with Margin's own reviews)" if s.get("due_merged") else "")
            )
            if self.differs:
                largest = max(abs(d["days"]) for d in self.differs)
                out.append(f"  replay and Study Reader differ by up to {largest:.1f} days; the first {min(max_differences, len(self.differs))} (all with --report):")
                for d in self.differs[:max_differences]:
                    out.append(f"    card {d['card_id']} ({d['source_ref']}): Study Reader due {d['due'][:16]}, replay {d['replayed_due'][:16]} ({d['days']:+.1f} d, {d['cause']})")
        if self.rewards:
            r = self.rewards
            out.append("")
            out.append(
                f"Rewards: XP {r['margin_xp']:,} in Margin ({r['study_reader_xp']:,} from Study Reader + {r['margin_xp'] - r['study_reader_xp']:,} of Margin's own); "
                f"streak {r['margin_streak']} (Study Reader shows {r['study_reader_streak']}); freezes {r['margin_freezes']} ({r['study_reader_freezes']}); "
                f"achievements {r['margin_achievements']} ({r['study_reader_achievements']}); daily goals met {r['margin_goals']} ({r['study_reader_goals']})"
            )
        if self.anchors:
            a = self.anchors
            out.append(f"Anchors: passages {a['passages_placed']} placed, {a['passages_unplaced']} unplaced; notes {a['notes_placed']} placed, {a['notes_unplaced']} unplaced")
        if self.concepts:
            c = self.concepts
            out.append(
                f"Concepts: {c['considered']} cards of books with a concept map: {c['linked']} linked now, {c['already']} already linked, "
                f"{c['unsure']} without a clear match, {c['no_chapter']} whose chapter could not be told"
            )
        for n in self.notes:
            out.append(f"Note: {n}")
        out.append("")
        out.append("Reconciled: every count matches." if self.ok else "NOT reconciled: see MISMATCH above.")
        return "\n".join(out)


# ---------------------------------------------------------------- the import


class Importer:
    def __init__(self, db: DB, folder: Path, *, home: Path, settings: Settings, dry_run: bool, book_map: dict[int, int] | None = None, keep_settings: bool = False):
        self.db = db
        self.folder = folder
        self.home = home  # where files go: media, books
        self.settings = settings  # the settings add_book writes the library copy under (home's)
        self.dry_run = dry_run
        self.book_map = book_map or {}
        self.keep_settings = keep_settings
        self.manifest = json.loads((folder / "manifest.json").read_text()) if (folder / "manifest.json").is_file() else {}
        self.report = Report(dry_run=dry_run, pack=str(folder), made_at=self.manifest.get("made_at"), timezone=self.manifest.get("timezone", ""))
        self.sr: sqlite3.Connection | None = None
        self.book_ids: dict[int, int | None] = {}
        self.book_files: dict[int, Path | None] = {}
        self.deck_ids: dict[int, int] = {}
        self.group_ids: dict[int, int] = {}
        self.card_ids: dict[int, int] = {}
        self.review_ids: set[int] = set()
        self.media_names: dict[str, str] = {}
        self.texts: dict[int, anchors.BookText] = {}

    # -- reading Study Reader

    def rows(self, sql: str, args=()) -> list[sqlite3.Row]:
        return self.sr.execute(sql, args).fetchall()

    def open_source(self, tmp: Path) -> None:
        copy = tmp / "study-reader.db"
        backup_db(self.folder / DB_NAME, copy)  # its own copy: the pack is never written, and a WAL is read
        self.sr = sqlite3.connect(copy)
        self.sr.row_factory = sqlite3.Row
        tables = {r[0] for r in self.sr.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        for table, cols in REQUIRED.items():
            have = {r[1] for r in self.sr.execute(f"PRAGMA table_info({table})")} if table in tables else set()
            if not cols <= have:
                raise StudyReaderImportError(
                    f"This Study Reader database is not the version the importer reads (table {table} lacks {', '.join(sorted(cols - have))}). "
                    "Open it once in the current Study Reader so it updates itself, then pack it again."
                )
        self.sr_settings = {r["key"]: r["value"] for r in self.rows("SELECT key, value FROM settings")}
        for table, why in NOT_TAKEN.items():
            if table in tables:
                n = self.sr.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                if n:
                    self.report.not_taken[table] = (n, why)

    def run(self) -> Report:
        for sr_id, book_id in self.book_map.items():  # before anything is written
            if self.db.one("SELECT 1 FROM books WHERE id = ?", [book_id]) is None:
                raise StudyReaderImportError(f"--book {sr_id}={book_id}: Margin has no book {book_id}")
        with tempfile.TemporaryDirectory(prefix="margin-sr-") as tmp:
            self.open_source(Path(tmp))
            missing = set(self.book_map) - {r[0] for r in self.sr.execute("SELECT id FROM books")}
            if missing:
                self.sr.close()
                raise StudyReaderImportError(f"--book: Study Reader has no book {', '.join(map(str, sorted(missing)))}")
            try:
                self.import_settings()
                self.import_books()
                self.import_cards()
                self.import_schedules()
                self.import_rewards()
                self.link_concepts()
                self.import_chats()
                self.import_notes()
                self.reconcile()
            finally:
                self.sr.close()
        return self.report

    # -- settings

    def import_settings(self) -> None:
        sr, out = self.sr_settings, self.report.settings
        user = self.db.kv_get("user_settings", {}) or {}
        zone = self.manifest.get("timezone") or ""
        if zone and not user.get("timezone"):
            try:
                ZoneInfo(zone)
            except (ZoneInfoNotFoundError, ValueError):
                self.report.notes.append(f"the laptop's time zone {zone!r} is unknown here; Margin's is left unset")
            else:
                self.db.kv_set("user_settings", {**user, "timezone": zone})
                out.append(f"time zone set to {zone} (the laptop's), so practice days fall as they did")
        elif zone and user.get("timezone") != zone:
            self.report.notes.append(f"Margin's time zone is {user.get('timezone')}, the laptop's {zone}: days around midnight may be counted differently")
        if self.keep_settings:
            out.append("left as they are (--keep-settings)")
            return
        try:
            weights = json.loads(sr.get("practice_parameters") or "[]")
            target = list(schedule.fsrs6_parameters(weights)) if weights else []
        except (ValueError, TypeError) as e:
            self.report.notes.append(f"Study Reader's FSRS weights could not be used ({e}); Margin's are kept")
        else:
            current = self.db.kv_get(schedule.PARAMETERS_KEY) or []
            if [round(x, 9) for x in current] != [round(x, 9) for x in target]:
                schedule.set_parameters(self.db, target)
                out.append(f"FSRS weights: Study Reader's {len(target)} {'fitted' if target else 'default'} weights")

        def num(key, default, kind):
            try:
                return kind(sr.get(key, default))
            except (TypeError, ValueError):
                return kind(default)

        wanted = {
            "cards.desired_retention": ("cards_desired_retention", min(max(num("practice_desired_retention", 0.9, float), 0.7), 0.99)),
            "cards.new_per_day": ("cards_new_per_day", max(num("practice_new_per_day", 20, int), 0)),
            "cards.variants": ("cards_variants", sr.get("variants", "1") != "0"),
            "rewards.enabled": ("rewards_enabled", sr.get("gamify", "1") != "0"),
            "rewards.daily_goal": ("rewards_daily_goal", max(num("daily_goal", 20, int), 1)),
        }
        s = get_settings()
        changes = {key: value for key, (attr, value) in wanted.items() if getattr(s, attr) != value}
        for key, value in changes.items():
            out.append(f"{key} = {value} (was {getattr(s, wanted[key][0])})")
        if changes and not self.dry_run:
            write_config(changes)
        elif changes:
            for key, value in changes.items():  # in this process only (run_import puts them back)
                setattr(s, wanted[key][0], value)

    # -- books

    def book_file(self, b) -> Path | None:
        """Where the pack holds a book's file (books/<id>.<ext>; a web page also in web/)."""
        entry = next((e for e in self.manifest.get("books", []) if e.get("id") == b["id"]), None)
        candidates = []
        if entry and entry.get("file"):
            candidates.append(self.folder / entry["file"])
        suffix = Path(b["path"]).suffix.lower()
        candidates += [self.folder / "books" / f"{b['id']}{suffix}", self.folder / "web" / Path(b["path"]).name]
        return next((p for p in candidates if p.is_file()), None)

    def import_books(self) -> None:
        from ..ingest import structure

        c = self.report.counts["books"]
        for b in self.rows("SELECT * FROM books ORDER BY id"):
            c.source += 1
            sref = ref("book", b["id"])
            prev = self.db.one("SELECT * FROM book_imports WHERE source_ref = ?", [sref])
            path = self.book_file(b)
            self.book_files[b["id"]] = path
            book_id, how, note = None, None, None
            if b["id"] in self.book_map:
                book_id, how = self.book_map[b["id"]], "chosen"
            elif prev is not None and prev["book_id"] is not None and self.db.one("SELECT 1 FROM books WHERE id = ?", [prev["book_id"]]):
                book_id, how, note = prev["book_id"], prev["matched"], prev["note"]
            else:
                digest = sha256_file(path) if path else None
                row = self.db.one("SELECT id FROM books WHERE sha256 IN (?, ?)", [b["hash"], digest or b["hash"]])
                if row is not None:
                    book_id, how = row["id"], "hash"
                elif path is not None:
                    try:
                        before = {r["id"] for r in self.db.all("SELECT id FROM books")}
                        book_id, needs_structure = structure.add_book(path, db=self.db, settings=self.settings)
                    except Exception as e:  # an unreadable or encrypted file
                        how, note = "missing", f"its file could not be read: {e}"
                    else:
                        if book_id in before:  # add_book found the same pages in a book here (another copy), as an upload would
                            how, note = "content", "the same pages as a book already here; its library copy is now this fuller file"
                        else:
                            how = "added"
                            # Study Reader's books were read, not studied: Read only until the owner
                            # switches one to Study (no layout or authoring calls before that).
                            self.db.update("books", book_id, mode="read")
                            if b["title"]:
                                self.db.update("books", book_id, title=b["title"])
                            if needs_structure:
                                note = "its chapters are not marked in the file; finding them needs a model, left for later"
                else:
                    how = "missing"
                    note = "its file is missing" + (f"; a web page, to fetch again from {b['source_url']}" if b["source_url"] else "")
            if how == "missing":
                c.skipped["not in the library: its file is missing or unreadable (kept in book_imports)"] += 1
            self.book_ids[b["id"]] = book_id
            cols = {
                "book_id": book_id, "title": b["title"], "sha256": b["hash"], "source_url": b["source_url"],
                "last_page": b["last_page"] + 1 if b["last_page"] is not None else None, "finished_at": iso(b["finished_at"]),
                "matched": how, "note": note,
            }  # fmt: skip
            self.upsert(None, "book_imports", sref, cols, c if how != "missing" else None, created=True)
            self.report.books.append({"id": b["id"], "matched": how, "book_id": book_id, "note": note})

    # -- the generic upsert

    def upsert(
        self, con, table: str, source_ref: str, cols: dict, count: Count | None, *, keep_id: int | None = None, created: bool = False, quiet: tuple = ()
    ) -> int:
        """Insert or update the row of `table` made from `source_ref`; counts it as new or updated.
        keep_id: the id to give a new row if it is free. created: the table has created_at /
        updated_at TEXT columns that this fills. quiet: columns written with the others but that
        are no change by themselves (a card's updated_at, which Margin's own reviews move)."""
        run = (lambda sql, args: con.execute(sql, args)) if con is not None else None
        one = (lambda sql, args: con.execute(sql, args).fetchone()) if con is not None else self.db.one
        row = one(f"SELECT * FROM {table} WHERE source_ref = ?", [source_ref])
        if row is None:
            values = dict(cols)
            if created:
                values.setdefault("created_at", now_iso())
                values.setdefault("updated_at", values["created_at"])
            if keep_id is not None and one(f"SELECT 1 FROM {table} WHERE id = ?", [keep_id]) is None:
                values = {"id": keep_id, **values}
            values["source_ref"] = source_ref
            sql = f"INSERT INTO {table} ({', '.join(values)}) VALUES ({', '.join('?' * len(values))})"
            new_id = run(sql, list(values.values())).lastrowid if run else self.db.run(sql, list(values.values()))
            if count is not None:
                count.new += 1
            return new_id
        changed = {k: v for k, v in cols.items() if row[k] != v}
        if changed and all(k in quiet for k in changed):
            changed = {}
        if changed:
            if created and "updated_at" not in changed:
                changed["updated_at"] = now_iso()
            sql = f"UPDATE {table} SET {', '.join(f'{k} = ?' for k in changed)} WHERE id = ?"
            run(sql, [*changed.values(), row["id"]]) if run else self.db.run(sql, [*changed.values(), row["id"]])
            if count is not None:
                count.updated += 1
        return row["id"]

    # -- media

    def media_dir(self) -> Path:
        p = self.home / "media"
        p.mkdir(parents=True, exist_ok=True)
        return p

    def media_name(self, name: str) -> str | None:
        """The name a Study Reader media file has in Margin's media folder, copying it there the
        first time; None if the pack doesn't have it."""
        if name in self.media_names:
            return self.media_names[name]
        m = self.report.media
        src = self.folder / "media" / name
        if not src.is_file() and (self.folder / "media" / urllib.parse.unquote(name)).is_file():
            src = self.folder / "media" / urllib.parse.unquote(name)
        if not src.is_file() or "/" in name or "\\" in name or name.startswith("."):
            m["missing"] += 1
            self.media_names[name] = None
            return None
        data = src.read_bytes()
        target = src.name
        dest = self.media_dir() / target
        if not SAFE_MEDIA.match(target) or (dest.exists() and dest.read_bytes() != data):
            target = hashlib.sha256(data).hexdigest()[:24] + src.suffix.lower()
            dest = self.media_dir() / target
            m["renamed"] += 1
        if dest.exists():
            m["present"] += 1
        else:
            dest.write_bytes(data)
            m["copied"] += 1
        self.media_names[name] = target
        return target

    def rewrite_media(self, kind: str, fields: dict) -> dict:
        """Fields with every image they name (bare file names, as Study Reader stores them) copied
        and referred to by Margin's media URL."""

        def url(name: str) -> str | None:
            bare = model.media_name(name)
            if bare is None or name.startswith(model.MEDIA_URL):
                return None
            new = self.media_name(bare)
            return model.media_url(new) if new else None

        def text(s: str) -> str:
            s = re.sub(r'(<img\b[^>]*?\bsrc=)(["\'])([^"\']+)\2', lambda m: m.group(1) + m.group(2) + (url(m.group(3)) or m.group(3)) + m.group(2), s, flags=re.I)
            return re.sub(r"(!\[[^\]]*\]\(<?)([^)>\s]+)(>?\))", lambda m: m.group(1) + (url(m.group(2)) or m.group(2)) + m.group(3), s)

        out = {}
        for k, v in fields.items():
            if k == "image" and kind == "image_labels" and isinstance(v, str):
                out[k] = url(v) or v
            elif isinstance(v, str):
                out[k] = text(v)
            elif isinstance(v, list):
                out[k] = [text(x) if isinstance(x, str) else x for x in v]
            else:
                out[k] = v
        return out

    # -- decks, groups, cards, reviews

    def import_cards(self) -> None:
        counts = self.report.counts
        self.report.media = {"referenced": 0, "copied": 0, "present": 0, "renamed": 0, "missing": 0, "unused": 0}
        groups = []
        for g in self.rows("SELECT * FROM question_groups ORDER BY id"):
            kind = model.kind_name(g["kind"])
            try:
                fields = json.loads(g["fields"])
                if not isinstance(fields, dict):
                    raise ValueError("not an object")
            except ValueError:
                groups.append((g, kind, None, "its fields are not readable JSON"))
                continue
            fields = self.rewrite_media(kind, fields)
            try:
                model.check(kind, fields)
            except model.CardError as e:
                groups.append((g, kind, None, f"Margin cannot show it: {e}"))
                continue
            groups.append((g, kind, fields, None))
        named = {n for n, v in self.media_names.items()}
        self.report.media["referenced"] = len(named)
        if (self.folder / "media").is_dir():
            self.report.media["unused"] = sum(1 for p in (self.folder / "media").iterdir() if p.is_file() and p.name not in named)

        questions = defaultdict(list)
        for q in self.rows("SELECT * FROM questions ORDER BY id"):
            questions[q["group_id"]].append(q)
        with self.db.tx() as con:
            c = counts["decks"]
            for d in self.rows("SELECT * FROM decks ORDER BY name"):
                c.source += 1
                name = store.deck_name(d["name"]) or store.DEFAULT_DECK
                row = con.execute("SELECT id FROM decks WHERE name = ?", (name,)).fetchone()
                if row is None:
                    if "::" in name:
                        store._ensure_deck(con, name.rsplit("::", 1)[0])
                    self.deck_ids[d["id"]] = con.execute("INSERT INTO decks (name, created_at) VALUES (?, ?)", (name, d["created_at"])).lastrowid
                    c.new += 1
                else:
                    self.deck_ids[d["id"]] = row["id"]
            cg, cc = counts["card groups"], counts["cards"]
            for g, kind, fields, problem in groups:
                cg.source += 1
                cc.source += len(questions[g["id"]])
                if problem:
                    cg.skipped[problem] += 1
                    cc.skipped[f"its group was skipped: {problem}"] += len(questions[g["id"]])
                    continue
                gcols = {
                    "kind": kind, "fields": model.dumps(fields), "tags": model.join_tags(g["tags"].split()), "sort_text": model.sort_text(kind, fields),
                    "search_text": model.search_text(kind, fields), "created_at": g["created_at"], "updated_at": g["updated_at"],
                }  # fmt: skip
                gid = self.upsert(con, "card_groups", ref("group", g["id"]), gcols, cg, keep_id=g["id"])
                self.group_ids[g["id"]] = gid
                for q in questions[g["id"]]:
                    self.import_card(con, q, gid, kind, fields, cc)
            cr = counts["reviews"]
            for a in self.rows("SELECT * FROM attempts ORDER BY id"):
                cr.source += 1
                card_id = self.card_ids.get(a["question_id"])
                if card_id is None:
                    cr.skipped["its card was not imported"] += 1
                    continue
                cols = {
                    "card_id": card_id, "rating": a["rating"], "source": "import", "response": a["response"] or "", "verdict": a["verdict"],
                    "reviewed_at": a["attempted_at"], "duration": a["duration"] or 0, "was_new": a["was_new"],
                }  # fmt: skip
                self.upsert(con, "card_reviews", ref("attempt", a["id"]), cols, cr)
                self.review_ids.add(a["id"])

    def import_card(self, con, q, group_id: int, kind: str, fields: dict, count: Count) -> None:
        try:
            data = model.dumps(model.card_data(kind, fields, q["ord"]))
        except model.CardError as e:
            count.skipped[f"Margin cannot show it: {e}"] += 1
            return
        variant = q["variant"] or ""
        try:
            skip = json.loads(variant) == {"skip": True} if variant else False
        except ValueError:
            skip = False
        cols = {
            "group_id": group_id, "ord": q["ord"], "deck_id": self.deck_ids.get(q["deck_id"]) or store._ensure_deck(con, store.DEFAULT_DECK),
            "book_id": self.book_ids.get(q["book_id"]) if q["book_id"] is not None else None, "data": data, "page": q["page"],
            "suspended": q["suspended"], "flag": q["flag"], "created_at": q["created_at"], "updated_at": q["updated_at"] or q["created_at"],
        }  # fmt: skip
        sref = ref("question", q["id"])
        row = con.execute("SELECT id, variant, data FROM cards WHERE source_ref = ?", (sref,)).fetchone()
        if row is None:
            # A new card starts with the schedule Study Reader stored; import_schedules settles it.
            cols |= {"variant": model.dumps({"skip": True}) if skip else "", **self.stored_schedule(q)}
        else:
            # Margin's own verified new version stays, unless the card's text changed under it.
            if skip and not row["variant"]:
                cols["variant"] = model.dumps({"skip": True})
            elif row["data"] != data and row["variant"]:
                cols["variant"] = ""
        if variant and not skip:
            why = "of Study Reader's new versions of cards were not taken (none was checked by the Verifier); Margin writes its own"
            self.report.tally[why] = self.report.tally.get(why, 0) + 1
        self.card_ids[q["id"]] = self.upsert(con, "cards", sref, cols, count, keep_id=q["id"], quiet=("updated_at",))

    @staticmethod
    def stored_schedule(q) -> dict:
        return {
            "fsrs": q["fsrs"] or "", "stage": q["stage"], "due": q["due"], "reps": q["reps"], "lapses": q["lapses"],
            "stability": q["stability"], "difficulty": q["difficulty"], "last_review": q["last_attempt"],
        }  # fmt: skip

    # -- schedules

    def import_schedules(self) -> None:
        s = self.report.schedules = Counter()
        sources = defaultdict(set)
        for r in self.rows("SELECT question_id, source FROM attempts"):
            sources[r["question_id"]].add(r["source"])
        own = {r["card_id"] for r in self.db.all("SELECT DISTINCT card_id FROM card_reviews WHERE source != 'import'")}
        reviewed = {r["card_id"] for r in self.db.all("SELECT DISTINCT card_id FROM card_reviews")}
        started = {r["card_id"] for r in self.db.all("SELECT card_id FROM card_reschedules WHERE kind = 'start'")}
        for q in self.rows("SELECT * FROM questions ORDER BY id"):
            card_id = self.card_ids.get(q["id"])
            if card_id is None:
                continue
            stored = self.stored_schedule(q)
            kept = False  # the stored schedule is kept though the log doesn't give it
            if card_id not in reviewed:
                target = stored
                kept = q["stage"] != 0
                s["new" if q["stage"] == 0 else "copied"] += 1
            elif card_id in own:
                target = schedule.replay(self.db, card_id)
                s["replayed"] += 1
                s["merged"] += 1
            else:
                events = [e for e in schedule.reschedules(self.db, card_id) if e["kind"] != "start"]
                replayed = schedule.replay_log(self.db, card_id, store.reviews(self.db, card_id), events)
                s["replayed"] += 1
                readable = True
                if stored["fsrs"]:
                    try:
                        Card.from_json(stored["fsrs"])
                    except Exception:
                        readable = False
                if replayed["stage"] == stored["stage"] and abs(replayed["due"] - stored["due"]) < DUE_TOLERANCE:
                    target = replayed
                    s["same"] += 1
                elif not readable:
                    target = replayed
                    s["unreadable"] += 1
                else:
                    target = stored
                    kept = True
                    s["differ"] += 1
                    anki = "anki" in sources[q["id"]]
                    s["differ_anki" if anki else "differ_other"] += 1
                    self.report.differs.append({
                        "card_id": card_id, "source_ref": ref("question", q["id"]), "due": iso(stored["due"]), "replayed_due": iso(replayed["due"]),
                        "days": round((replayed["due"] - stored["due"]) / 86400, 2), "stage": stored["stage"], "replayed_stage": replayed["stage"],
                        "cause": "history from Anki" if anki else "replay differs",
                    })  # fmt: skip
            if kept or (card_id in started and card_id not in own):
                with self.db.tx() as con:
                    if kept:
                        schedule.set_start(con, card_id, stored)
                    else:
                        schedule.clear_start(con, card_id)
            row = store.card(self.db, card_id)
            if any(row[k] != target[k] for k in schedule.SCHEDULE):
                store.update_card(self.db, card_id, **{k: target[k] for k in schedule.SCHEDULE}, updated_at=store.clock())
        for k in ("new", "copied", "replayed", "same", "differ", "differ_anki", "differ_other", "merged"):
            s.setdefault(k, 0)
        # The check that matters for the move: every card due when Study Reader has it due.
        due_same = due_mismatch = due_merged = 0
        for q in self.rows("SELECT id, due FROM questions"):
            card_id = self.card_ids.get(q["id"])
            if card_id is None:
                continue
            if card_id in own:
                due_merged += 1
                continue
            row = store.card(self.db, card_id)
            if abs(row["due"] - q["due"]) < DUE_TOLERANCE:
                due_same += 1
            else:
                due_mismatch += 1
        s.update(due_checked=due_same + due_mismatch, due_same=due_same, due_mismatch=due_mismatch, due_merged=due_merged)
        self.report.schedules = dict(s)

    # -- rewards

    def sr_state(self) -> dict:
        try:
            state = json.loads(self.sr_settings.get("gamify_state") or "")
        except ValueError:
            state = None
        if not isinstance(state, dict):  # never shown in Study Reader: made from the log as its gamify.load would
            n, new = self.sr.execute("SELECT COUNT(*), COALESCE(SUM(was_new), 0) FROM attempts").fetchone()
            state = {"xp": rewards.BASE_XP * n + rewards.NEW_XP * new}
        return {"xp": 0, "freezes": rewards.START_FREEZES, "frozen": [], "freeze_earned": "", "goals": 0, "goal_day": "", "achievements": {}, **state}

    def import_rewards(self) -> None:
        state = self.sr_state()
        tz = schedule.zone()
        days: Counter = Counter()
        for a in self.rows("SELECT id, attempted_at FROM attempts"):
            if a["id"] not in self.review_ids:  # attempts not imported as reviews still count as practice days
                days[schedule.day_of(a["attempted_at"], tz).isoformat()] += 1
        known = {a[0] for a in rewards.ACHIEVEMENTS}
        achievements = {rewards.achievement_key(k): v for k, v in (state.get("achievements") or {}).items() if rewards.achievement_key(k) in known}
        rewards.set_baseline(
            self.db, xp=int(state.get("xp") or 0), days=dict(days), freezes=int(state.get("freezes") or 0), frozen=list(state.get("frozen") or []),
            achievements=achievements, goals=int(state.get("goals") or 0), goal_day=state.get("goal_day") or None, freeze_earned=state.get("freeze_earned") or None,
        )  # fmt: skip
        status = rewards.status(self.db)
        self.report.rewards = {
            "study_reader_xp": int(state.get("xp") or 0), "margin_xp": status["xp"],
            "study_reader_streak": self.sr_streak(state, tz), "margin_streak": status["streak"],
            "study_reader_freezes": int(state.get("freezes") or 0), "margin_freezes": status["freezes"],
            "study_reader_achievements": len(achievements), "margin_achievements": sum(1 for a in status["achievements"] if a["unlocked_at"]),
            "study_reader_goals": int(state.get("goals") or 0), "margin_goals": rewards.load(self.db)["goals"],
        }  # fmt: skip

    def sr_streak(self, state: dict, tz) -> int:
        """The streak Study Reader would show now (its gamify.status), days counted in `tz`."""
        times = [r[0] for r in self.rows("SELECT attempted_at FROM attempts")]
        if not times:
            return 0
        day_of = schedule.Days(min(times), max(times), tz)
        days: dict[date, int] = Counter(day_of(t) for t in times)
        st = {"freezes": int(state.get("freezes") or 0), "frozen": list(state.get("frozen") or [])}
        today = schedule.day_of(store.clock(), tz)
        rewards._settle(st, days, today)
        return rewards.streak(days, rewards._frozen(st), today)

    # -- concepts

    def link_concepts(self) -> None:
        ids = sorted(set(self.card_ids.values()))
        links = concept_links.link_cards(self.db, ids)
        considered = len(links.linked) + len(links.unsure) + len(links.no_chapter) + links.already
        self.report.concepts = {
            "considered": considered, "linked": len(links.linked), "already": links.already, "unsure": len(links.unsure), "no_chapter": len(links.no_chapter),
            "links": [{"card_id": c, "node_id": n, "score": s} for c, n, s in links.linked],
            "unsure_cards": [{"card_id": c, "best": b, "runner_up": r} for c, b, r in links.unsure],
        }  # fmt: skip

    # -- chats, passages, notes

    def text_of(self, book_id: int | None) -> anchors.BookText | None:
        if book_id is None:
            return None
        if book_id not in self.texts:
            self.texts[book_id] = anchors.BookText(self.db, book_id)
        return self.texts[book_id]

    def anchor(self, existing, sr_book: int | None, book_id: int | None, quote: str, page0: int | None) -> dict:
        """The anchor columns for a passage or note: kept if already placed, else placed now if the
        book has Reader units, else unplaced with its page, quote and the context around it on the
        page of Study Reader's file."""
        if existing is not None and existing["unit_id"] is not None and existing["quote"] == quote:
            return {k: existing[k] for k in anchors.ANCHOR_COLUMNS}
        page = page0 + 1 if page0 is not None else None
        path = self.book_files.get(sr_book) if sr_book is not None else None
        before, after = anchors.context_from_pdf(str(path), page, quote) if path is not None and path.suffix.lower() == ".pdf" and quote else ("", "")
        text = self.text_of(book_id)
        placed = anchors.place(self.db, book_id, quote, before, after, page, text=text) if text else None
        return (placed or anchors.unplaced(quote, before, after, page)).columns()

    def chapter_at(self, book_id: int | None, page0: int | None) -> int | None:
        if book_id is None or page0 is None:
            return None
        return self.db.val("SELECT id FROM chapters WHERE book_id = ? AND ? BETWEEN page_start AND page_end ORDER BY ord LIMIT 1", [book_id, page0 + 1])

    def import_chats(self) -> None:
        counts = self.report.counts
        cchat, cmsg, cpass = counts["chats"], counts["messages"], counts["passages"]
        messages = defaultdict(list)
        for m in self.rows("SELECT * FROM messages ORDER BY chat_id, id"):
            messages[m["chat_id"]].append(m)
        snippets = defaultdict(list)
        for s in self.rows("SELECT * FROM snippets ORDER BY message_id, id"):
            snippets[s["message_id"]].append(s)
        self.chat_ids: dict[int, int] = {}
        for ch in self.rows("SELECT * FROM chats ORDER BY id"):
            cchat.source += 1
            n_msgs = len(messages[ch["id"]])
            n_snips = sum(len(snippets[m["id"]]) for m in messages[ch["id"]])
            cmsg.source += n_msgs
            cpass.source += n_snips
            if ch["throwaway"]:
                cchat.skipped["a throwaway chat (not kept)"] += 1
                cmsg.skipped["in a throwaway chat"] += n_msgs
                cpass.skipped["in a throwaway chat"] += n_snips
                continue
            book_id = self.book_ids.get(ch["book_id"]) if ch["book_id"] is not None else None
            first_page = next((s["page"] for m in messages[ch["id"]] for s in snippets[m["id"]]), None)
            cols = {
                "book_id": book_id, "chapter_id": self.chapter_at(book_id, first_page), "card_id": self.card_ids.get(ch["question_id"]),
                "title": ch["title"], "model": ch["model"] or "", "throwaway": 0,
                "source_book": ref("book", ch["book_id"]) if ch["book_id"] is not None else None,
                "created_at": iso(ch["created_at"]), "updated_at": iso(ch["updated_at"]),
            }  # fmt: skip
            chat_id = self.upsert(None, "chats", ref("chat", ch["id"]), cols, cchat)
            self.chat_ids[ch["id"]] = chat_id
            keep = set()
            for m in messages[ch["id"]]:
                mcols = {"chat_id": chat_id, "role": m["role"], "text": m["text"], "stopped": m["stopped"] or 0, "created_at": iso(m["created_at"])}
                msg_id = self.upsert(None, "messages", ref("message", m["id"]), mcols, cmsg)
                keep.add(ref("message", m["id"]))
                for s in snippets[m["id"]]:
                    self.import_passage(s, msg_id, ch["book_id"], book_id, iso(m["created_at"]), cpass)
            if not self.db.one("SELECT 1 FROM messages WHERE chat_id = ? AND (source_ref IS NULL OR source_ref NOT LIKE ?)", [chat_id, f"{SOURCE}:message:%"]):
                for r in self.db.all("SELECT id, source_ref FROM messages WHERE chat_id = ?", [chat_id]):
                    if r["source_ref"] not in keep:  # regenerated or edited in Study Reader since
                        self.db.run("DELETE FROM messages WHERE id = ?", [r["id"]])
                        cmsg.updated += 1

    def import_passage(self, s, message_id: int, sr_book: int | None, book_id: int | None, created: str, count: Count) -> None:
        sref = ref("snippet", s["id"])
        existing = self.db.one("SELECT * FROM passages WHERE source_ref = ?", [sref])
        image = None
        if s["kind"] == "image":
            image = self.copy_snippet_image(s["image_path"])
            if image is None and not s["text"]:
                count.skipped["an image the pack does not hold"] += 1
                return
        cols = {
            "message_id": message_id, "book_id": book_id, "kind": "image" if s["kind"] == "image" else "text", "image": image,
            **self.anchor(existing, sr_book, book_id, s["text"] or "", s["page"]), "created_at": created,
        }  # fmt: skip
        self.upsert(None, "passages", sref, cols, count)

    def copy_snippet_image(self, path: str) -> str | None:
        if not path:
            return None
        src = self.folder / "snippets" / Path(path).name
        if not src.is_file():
            return None
        data = src.read_bytes()
        name = hashlib.sha256(data).hexdigest()[:24] + (src.suffix.lower() or ".png")
        dest = self.media_dir() / name
        if not dest.exists():
            dest.write_bytes(data)
        return name

    def import_notes(self) -> None:
        c = self.report.counts["notes"]
        for n in self.rows("SELECT * FROM notes ORDER BY id"):
            c.source += 1
            book_id = self.book_ids.get(n["book_id"])
            sref = ref("note", n["id"])
            existing = self.db.one("SELECT * FROM notes WHERE source_ref = ?", [sref])
            cols = {
                "book_id": book_id, "body": n["body"] or "", **self.anchor(existing, n["book_id"], book_id, n["text"] or "", n["page"]),
                "source_book": ref("book", n["book_id"]), "created_at": iso(n["created_at"]), "updated_at": iso(n["updated_at"]),
            }  # fmt: skip
            self.upsert(None, "notes", sref, cols, c)

    # -- the reconciliation

    def reconcile(self) -> None:
        """How many of Study Reader's rows each kind has in Margin now, counted afresh from
        Margin's tables, and how many imported before have gone from Study Reader."""
        tables = {
            "card groups": ("card_groups", "group", "question_groups"), "cards": ("cards", "question", "questions"),
            "reviews": ("card_reviews", "attempt", "attempts"), "chats": ("chats", "chat", "chats"), "messages": ("messages", "message", "messages"),
            "passages": ("passages", "snippet", "snippets"), "notes": ("notes", "note", "notes"),
        }  # fmt: skip
        for kind, (table, name, sr_table) in tables.items():
            ids = {r[0] for r in self.sr.execute(f"SELECT id FROM {sr_table}")}
            prefix = f"{SOURCE}:{name}:"
            have = [int(r["source_ref"][len(prefix):]) for r in self.db.all(f"SELECT source_ref FROM {table} WHERE source_ref LIKE ?", [prefix + "%"])]
            c = self.report.counts[kind]
            c.present = sum(1 for i in have if i in ids)
            c.gone = sum(1 for i in have if i not in ids)
        c = self.report.counts["decks"]
        names = {store.deck_name(r["name"]) or store.DEFAULT_DECK for r in self.rows("SELECT name FROM decks")}
        c.present = sum(1 for n in names if self.db.one("SELECT 1 FROM decks WHERE name = ?", [n]))
        c = self.report.counts["books"]
        c.present = self.db.val(f"SELECT COUNT(*) FROM book_imports WHERE source_ref LIKE ? AND book_id IS NOT NULL", [f"{SOURCE}:book:%"], 0)
        a = self.report.anchors = {}
        for table in anchors.TABLES:
            rows = self.db.all(f"SELECT unit_id FROM {table} WHERE source_ref LIKE ?", [f"{SOURCE}:%"])
            a[f"{table}_placed"] = sum(1 for r in rows if r["unit_id"] is not None)
            a[f"{table}_unplaced"] = sum(1 for r in rows if r["unit_id"] is None)
        for why, n in self.report.tally.items():
            self.report.notes.append(f"{n} {why}")


# ---------------------------------------------------------------- running it


@contextmanager
def _restored_settings():
    s = get_settings()
    saved = dataclasses.replace(s)
    try:
        yield
    finally:
        for f in dataclasses.fields(Settings):
            setattr(s, f.name, getattr(saved, f.name))


@contextmanager
def _quiet_mupdf():
    """MuPDF's complaints about damaged PDFs (which it repairs) kept off the console."""
    import pymupdf

    was = pymupdf.TOOLS.mupdf_display_errors()
    pymupdf.TOOLS.mupdf_display_errors(False)
    try:
        yield
    finally:
        pymupdf.TOOLS.mupdf_display_errors(was)


def backup_margin(db: DB, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with closing(db.connect()) as con, closing(sqlite3.connect(dest)) as out:
        con.backup(out)


def run_import(pack: Path, *, dry_run: bool = False, book_map: dict[int, int] | None = None, keep_settings: bool = False, backup: bool = True) -> Report:
    """Import a Study Reader pack (a folder or its .tar.gz) into Margin's database. dry_run: into a
    copy, thrown away afterwards."""
    s = get_settings()
    live = db_mod.get_db()
    with tempfile.TemporaryDirectory(prefix="margin-import-") as tmp, _quiet_mupdf():
        tmp = Path(tmp)
        try:
            folder = unpack(Path(pack), tmp / "pack")
        except PackError as e:
            raise StudyReaderImportError(str(e)) from None
        if not dry_run:
            path = None
            if backup:
                path = s.home / "backups" / f"margin-before-study-reader-import-{datetime.now().strftime('%Y%m%d-%H%M%S')}.db"
                backup_margin(live, path)
            imp = Importer(live, folder, home=s.home, settings=s, dry_run=False, book_map=book_map, keep_settings=keep_settings)
            report = imp.run()
            report.backup = str(path) if path else None
            return report
        copy_home = tmp / "home"
        copy_home.mkdir()
        copy = tmp / "margin.db"
        backup_margin(live, copy)
        db = DB(copy)
        with _restored_settings():
            db_mod.set_db(db)
            try:
                imp = Importer(db, folder, home=copy_home, settings=dataclasses.replace(s, home=copy_home), dry_run=True, book_map=book_map, keep_settings=keep_settings)
                return imp.run()
            finally:
                db_mod.set_db(live)
