"""Migrating from Anki (cards/anki.py, api/anki.py): collections built here as Anki writes them
(schema 18 with protobuf configs in a zstd-compressed package, and a legacy schema-11 package),
uploaded in pieces, imported with their history, and imported again without doubling."""

from __future__ import annotations

import io
import json
import re
import sqlite3
import struct
import time
import zipfile

import pytest
import zstandard
from fastapi.testclient import TestClient

from margin.cards import anki, notetypes, schedule, store
from margin.config import get_settings

from .cards_util import assert_reveal_then_rate

PNG = b"\x89PNG\r\n\x1a\n" + b"wave-image-bytes"
EYE = b"\x89PNG\r\n\x1a\n" + b"eye-diagram-bytes"
H2O = b"\x89PNG\r\n\x1a\n" + b"h2o-bytes"

NOW = time.time()
CRT = int(NOW) - 400 * 86400  # the collection's first day; today is its day 400
TODAY = 400
MS = 1_000


def ms(t: float) -> int:
    return int(t * MS)


# ---------------------------------------------------------------- protobuf, as Anki encodes it


def varint(n: int) -> bytes:
    out = b""
    while True:
        b, n = n & 0x7F, n >> 7
        out += bytes([b | 0x80]) if n else bytes([b])
        if not n:
            return out


def pb(*fields) -> bytes:
    """(number, value): an int as a varint, bytes/str length-delimited, a float as fixed32, a list
    of floats packed."""
    out = b""
    for number, value in fields:
        if isinstance(value, bool) or isinstance(value, int):
            out += varint(number << 3) + varint(int(value))
        elif isinstance(value, float):
            out += varint(number << 3 | 5) + struct.pack("<f", value)
        elif isinstance(value, list):
            raw = struct.pack(f"<{len(value)}f", *value)
            out += varint(number << 3 | 2) + varint(len(raw)) + raw
        else:
            raw = value.encode() if isinstance(value, str) else value
            out += varint(number << 3 | 2) + varint(len(raw)) + raw
    return out


# ---------------------------------------------------------------- collections

SCHEMA_COMMON = """
CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null, ver integer not null, dty integer not null,
  usn integer not null, ls integer not null, conf text not null, models text not null, decks text not null, dconf text not null, tags text not null);
CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null, usn integer not null, tags text not null,
  flds text not null, sfld integer not null, csum integer not null, flags integer not null, data text not null);
CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null, mod integer not null, usn integer not null,
  type integer not null, queue integer not null, due integer not null, ivl integer not null, factor integer not null, reps integer not null,
  lapses integer not null, left integer not null, odue integer not null, odid integer not null, flags integer not null, data text not null);
CREATE TABLE revlog (id integer primary key, cid integer not null, usn integer not null, ease integer not null, ivl integer not null,
  lastIvl integer not null, factor integer not null, time integer not null, type integer not null);
"""
SCHEMA_18 = SCHEMA_COMMON + """
CREATE TABLE notetypes (id integer not null primary key, name text not null COLLATE unicase, mtime_secs integer not null, usn integer not null, config blob not null);
CREATE TABLE fields (ntid integer not null, ord integer not null, name text not null COLLATE unicase, config blob not null, primary key (ntid, ord));
CREATE TABLE templates (ntid integer not null, ord integer not null, name text not null COLLATE unicase, mtime_secs integer not null, usn integer not null,
  config blob not null, primary key (ntid, ord));
CREATE TABLE decks (id integer primary key not null, name text not null COLLATE unicase, mtime_secs integer not null, usn integer not null, common blob not null, kind blob not null);
CREATE UNIQUE INDEX idx_decks_name ON decks (name);
CREATE TABLE deck_config (id integer primary key not null, name text not null COLLATE unicase, mtime_secs integer not null, usn integer not null, config blob not null);
CREATE TABLE config (KEY text not null primary key, usn integer not null, mtime_secs integer not null, val blob not null);
"""

PHYSICS, WAVES, LANGUAGES, FILTERED, EXTRA = 2000, 2001, 2002, 2003, 2004
BASIC, REVERSED, CLOZE, VOCAB, OCCLUSION = 1001, 1002, 1003, 1004, 1005
FSRS_PRESET = 5000
WEIGHTS = [round(w, 4) for w in list(schedule.parameters(None))[:19]]
# notes and cards: Anki's ids are the moment they were made, in ms
N = {k: 1_600_000_000_000 + i for i, k in enumerate(["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"])}
C = {k: 1_600_000_100_000 + i for i, k in enumerate(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"])}


def _db(path, schema: str):
    con = sqlite3.connect(path)
    con.create_collation("unicase", lambda a, b: (a.casefold() > b.casefold()) - (a.casefold() < b.casefold()))
    con.executescript(schema)
    return con


def _card(con, cid, nid, did, ord_=0, type_=0, queue=0, due=0, ivl=0, odue=0, odid=0, flags=0, data="{}", reps=0, lapses=0):
    con.execute("INSERT INTO cards VALUES (?,?,?,?,?,0,?,?,?,?,2500,?,?,0,?,?,?,?)", (cid, nid, did, ord_, int(NOW) - 100, type_, queue, due, ivl, reps, lapses, odue, odid, flags, data))


def _note(con, nid, mid, fields, tags=""):
    con.execute("INSERT INTO notes VALUES (?,?,?,?,0,?,?,?,0,0,'')", (nid, f"g{nid}", mid, int(NOW) - 200, f" {tags} " if tags else "", "\x1f".join(fields), fields[0]))


def _review(con, t, cid, ease, type_, ivl=1):
    con.execute("INSERT INTO revlog VALUES (?,?,0,?,?,0,2500,?,?)", (ms(t), cid, ease, ivl, 4000, type_))


def modern_collection(path, extra_deck: bool = False):
    """Schema 18: five note types, four normal decks and a filtered one, an FSRS preset, history
    with a Forget, a suspended and a flagged card, two images."""
    con = _db(path, SCHEMA_18)
    con.execute("INSERT INTO col VALUES (1, ?, 0, 0, 18, 0, 0, 0, '', '', '', '', '')", (CRT,))
    con.execute("INSERT INTO config VALUES ('fsrs', 0, 0, ?)", (b"true",))
    for ntid, name, cfg, fields, qfmts in [
        (BASIC, "Basic", pb(), ["Front", "Back"], ["{{Front}}"]),
        (REVERSED, "Basic (and reversed card)", pb(), ["Front", "Back"], ["{{Front}}", "{{Back}}"]),
        (CLOZE, "Cloze", pb((1, 1)), ["Text", "Back Extra"], ["{{cloze:Text}}"]),
        (VOCAB, "Vocab", pb(), ["Word", "Meaning", "Example"], ["{{Word}}"]),
        (OCCLUSION, "Image Occlusion", pb((1, 1), (9, 6)), ["Occlusion", "Image", "Header", "Back Extra", "Comments"], ["{{cloze:Occlusion}}"]),
    ]:
        con.execute("INSERT INTO notetypes VALUES (?,?,0,0,?)", (ntid, name, cfg))
        for i, f in enumerate(fields):
            con.execute("INSERT INTO fields VALUES (?,?,?,?)", (ntid, i, f, b""))
        for i, q in enumerate(qfmts):
            con.execute("INSERT INTO templates VALUES (?,?,?,0,0,?)", (ntid, i, f"Card {i + 1}", pb((1, q), (2, "{{FrontSide}}"))))
    normal = lambda conf: pb((1, pb((1, conf))))  # noqa: E731
    decks = [(1, "Default", normal(1)), (PHYSICS, "Physics", normal(1)), (WAVES, "Physics\x1fWaves", normal(FSRS_PRESET)),
             (LANGUAGES, "Languages", normal(FSRS_PRESET)), (FILTERED, "Filtered Deck 1", pb((2, pb((1, "deck:Physics")))))]  # fmt: skip
    if extra_deck:
        decks.append((EXTRA, "Extra", normal(1)))
    for did, name, kind in decks:
        con.execute("INSERT INTO decks VALUES (?,?,0,0,?,?)", (did, name, b"", kind))
    con.execute("INSERT INTO deck_config VALUES (1, 'Default', 0, 0, ?)", (pb((37, 0.9)),))
    con.execute("INSERT INTO deck_config VALUES (?, 'FSRS', 0, 0, ?)", (FSRS_PRESET, pb((6, WEIGHTS), (37, 0.85))))

    _note(con, N["n1"], BASIC, ["<b>Newton's</b> second law?", '<ul><li>F = ma</li><li>\\(F = \\frac{dp}{dt}\\)</li></ul><img src="wave.png">'], "physics mechanics")
    _card(con, C["c1"], N["n1"], PHYSICS, type_=2, queue=2, due=TODAY + 200, ivl=200, flags=1, reps=3)  # learned, due far off by SM-2
    base = NOW - 30 * 86400
    _review(con, base, C["c1"], 3, 0)
    _review(con, base + 600, C["c1"], 3, 0)
    _review(con, base + 3 * 86400, C["c1"], 3, 1, ivl=200)

    _note(con, N["n2"], REVERSED, ["Wavelength", "Distance between crests"], "waves")
    _card(con, C["c2"], N["n2"], WAVES, ord_=0, type_=1, queue=1, due=int(NOW) + 600, reps=4, lapses=1)  # learning again after a Forget
    for t, ease, type_, ivl in [(NOW - 40 * 86400, 3, 0, 1), (NOW - 38 * 86400, 3, 1, 3), (NOW - 35 * 86400, 0, 4, 0), (NOW - 34 * 86400, 1, 0, 0), (NOW - 34 * 86400 + 600, 3, 0, 0)]:
        _review(con, t, C["c2"], ease, type_, ivl)
    _card(con, C["c3"], N["n2"], LANGUAGES, ord_=1, queue=-1)  # the reverse side, in another deck, suspended

    _note(con, N["n3"], CLOZE, ["{{c1::Frequency}} is cycles per {{c2::second}}", "hint"])
    _card(con, C["c4"], N["n3"], FILTERED, ord_=0, type_=2, queue=2, due=5, odue=TODAY + 7, odid=WAVES, ivl=9, data='{"s": 9.5, "d": 5.2}')  # in a filtered deck, no log
    _card(con, C["c5"], N["n3"], WAVES, ord_=1)

    _note(con, N["n4"], VOCAB, ["Hund", "dog", "Der Hund bellt. [sound:hund.mp3]"])
    _card(con, C["c6"], N["n4"], LANGUAGES)
    _note(con, N["n5"], OCCLUSION, ["{{c1::image-occlusion:rect:left=.1:top=.2:width=.3:height=.1:oi=1}}", '<img src="eye diagram.png">', "The eye", "", ""])
    _card(con, C["c7"], N["n5"], LANGUAGES)
    _note(con, N["n6"], BASIC, ["Capital of France?", "Paris"])
    _card(con, C["c8"], N["n6"], LANGUAGES)  # came through Study Reader already
    _note(con, N["n7"], BASIC, ["Speed of light?", "299 792 458 m/s"])
    _card(con, C["c9"], N["n7"], PHYSICS, type_=2, queue=2, due=TODAY + 5, ivl=10, data='{"s": 12.0, "d": 4.5}', reps=5)  # learned, no log
    if extra_deck:
        _note(con, N["n8"], BASIC, ["Extra question", "Extra answer"])
        _card(con, C["c10"], N["n8"], EXTRA)
    con.commit()
    con.close()


def legacy_collection(path, filtered_card: bool = True):
    """Schema 11: note types, decks and presets as JSON in the col table."""
    con = _db(path, SCHEMA_COMMON)
    models = {str(BASIC): {"name": "Basic", "type": 0, "flds": [{"name": "Front", "ord": 0}, {"name": "Back", "ord": 1}], "tmpls": [{"qfmt": "{{Front}}", "ord": 0}]}}
    decks = {"1": {"name": "Default", "dyn": 0, "conf": 1}, "3000": {"name": "Chemistry", "dyn": 0, "conf": 1}, "3001": {"name": "Filtered", "dyn": 1}}
    con.execute("INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, '{}', ?, ?, ?, '{}')", (CRT, json.dumps(models), json.dumps(decks), json.dumps({"1": {"name": "Default"}})))
    _note(con, 1_500_000_000_000, BASIC, ["What is H<sub>2</sub>O?", "Water <img src='h2o.png'>"], "chemistry")
    _card(con, 1_500_000_000_100, 1_500_000_000_000, 3000, type_=2, queue=2, due=TODAY + 3, ivl=4, reps=2)
    _review(con, NOW - 10 * 86400, 1_500_000_000_100, 3, 0)
    _review(con, NOW - 6 * 86400, 1_500_000_000_100, 3, 1, ivl=4)
    con.commit()
    con.close()


def package(tmp_path, name: str, modern: bool = True, extra_deck: bool = False) -> bytes:
    """A .colpkg / .apkg as Anki writes it: zstd-compressed collection, media map and images
    (with a dummy legacy collection beside), or the legacy layout."""
    coll = tmp_path / f"{name}.sqlite"
    buf = io.BytesIO()
    z = zstandard.ZstdCompressor()
    with zipfile.ZipFile(buf, "w") as zf:
        if modern:
            modern_collection(coll, extra_deck=extra_deck)
            zf.writestr("collection.anki21b", z.compress(coll.read_bytes()))
            dummy = tmp_path / f"{name}-dummy.sqlite"
            legacy_collection(dummy)
            zf.writestr("collection.anki2", dummy.read_bytes())  # older Ankis see only this
            entries = pb((1, pb((1, "wave.png"), (2, len(PNG)))), (1, pb((1, "eye diagram.png"), (2, len(EYE)))))
            zf.writestr("media", z.compress(entries))
            zf.writestr("0", z.compress(PNG))
            zf.writestr("1", z.compress(EYE))
            zf.writestr("meta", pb((1, 3)))
        else:
            legacy_collection(coll)
            zf.writestr("collection.anki2", coll.read_bytes())
            zf.writestr("media", json.dumps({"0": "h2o.png"}))
            zf.writestr("0", H2O)
    return buf.getvalue()


# ---------------------------------------------------------------- driving the API


@pytest.fixture
def client(env):
    from margin.api.app import create_app

    _, db, script = env
    with TestClient(create_app()) as c:
        yield c, db


def upload(c, data: bytes, filename: str, piece: int = 1000) -> dict:
    made = c.post("/api/anki/imports", json={"filename": filename, "size": len(data)})
    assert made.status_code == 200, made.text
    imp = made.json()
    assert imp["status"] == "uploading" and imp["chunk_bytes"] == anki.CHUNK_BYTES
    offset = 0
    while offset < len(data):
        r = c.put(f"/api/anki/imports/{imp['id']}/chunk", params={"offset": offset}, content=data[offset : offset + piece], headers={"content-type": "application/octet-stream"})
        assert r.status_code == 200, r.text
        offset = r.json()["received"]
    r = c.post(f"/api/anki/imports/{imp['id']}/finish")
    assert r.status_code == 200, r.text
    return r.json()


def run_import(c, imp_id: int, decks, **options) -> dict:
    r = c.post(f"/api/anki/imports/{imp_id}/start", json={"decks": decks, **options})
    assert r.status_code == 200, r.text
    for _ in range(300):
        got = c.get(f"/api/anki/imports/{imp_id}").json()
        if got["status"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert got["status"] == "done", got
    return got["report"]


def by_ref(db, cid: int):
    return db.one("SELECT * FROM cards WHERE source_ref = ?", [f"anki:card:{cid}"])


def fields_of(db, row) -> dict:
    return json.loads(store.group(db, row["group_id"])["fields"])


SCHEDULE_COLUMNS = ("fsrs", "stage", "due", "stability", "difficulty", "last_review", "reps", "lapses")


def test_a_modern_package_imported_twice_and_with_more_decks(client, tmp_path):
    c, db = client
    # A card Study Reader brought over from this collection before: same moment, same text.
    deck_id = store.ensure_deck(db, "Mine")
    g = store.add_group(db, "self_check", {"front": "Capital of France?", "back": "Paris", "extra": ""}, deck_id, created_at=C["c8"] / 1000)
    db.run("UPDATE card_groups SET source_ref = 'study-reader:group:1' WHERE id = ?", [g])
    db.run("UPDATE cards SET source_ref = 'study-reader:question:1' WHERE group_id = ?", [g])

    data = package(tmp_path, "modern")
    # The upload: pieces in order, one sent again, one from the wrong place refused.
    imp = c.post("/api/anki/imports", json={"filename": "collection.colpkg", "size": len(data)}).json()
    put = lambda off, n: c.put(f"/api/anki/imports/{imp['id']}/chunk", params={"offset": off}, content=data[off : off + n])  # noqa: E731
    assert put(0, 500).json() == {"received": 500}
    assert put(0, 700).json() == {"received": 700}  # sent again, longer
    assert put(900, 100).status_code == 409  # a gap
    assert c.post(f"/api/anki/imports/{imp['id']}/finish").status_code == 409  # not all there
    off = 700
    while off < len(data):
        off = put(off, 4000).json()["received"]
    assert c.put(f"/api/anki/imports/{imp['id']}/chunk", params={"offset": off}, content=b"x" * 10).status_code == 413  # past its size
    ready = c.post(f"/api/anki/imports/{imp['id']}/finish").json()
    s = ready["summary"]
    assert ready["status"] == "ready" and ready["received"] == len(data)
    assert (s["format"], s["schema"], s["notes"], s["cards"], s["reviews"], s["media"], s["fsrs"]) == ("colpkg", 18, 7, 9, 7, 2, True)
    decks = {d["name"]: d for d in s["decks"]}
    assert list(decks) == ["Default", "Languages", "Physics", "Physics::Waves"]  # the filtered deck is left out; the legacy dummy isn't read
    assert (decks["Physics::Waves"]["cards"], decks["Languages"]["cards"], decks["Languages"]["suspended"], decks["Languages"]["already"]) == (3, 4, 1, 1)
    assert decks["Physics"]["note_types"] == ["Basic"] and "Cloze" in decks["Physics::Waves"]["note_types"]

    # First Physics and its Waves, with the history, under a deck of their own.
    report = run_import(c, imp["id"], [PHYSICS, WAVES], parent="From Anki")
    assert (report["notes"], report["cards"], report["reviews"], report["decks"]) == (4, 5, 7, 3)
    assert (report["kept_anki_due"], report["schedule_only"], report["already"], report["skipped"]) == (1, 2, 0, 0)
    assert (report["media_copied"], report["missing_media"], report["parameters"]) == (1, [], None)
    assert not list(anki.upload_dir().iterdir())  # the files are deleted after the import

    c1 = by_ref(db, C["c1"])
    f1 = fields_of(db, c1)
    assert f1["front"] == "**Newton's** second law?"
    assert "- F = ma" in f1["back"] and "\\(F = \\frac{dp}{dt}\\)" in f1["back"] and "![](/api/media/wave.png)" in f1["back"]
    assert (get_settings().home / "media" / "wave.png").read_bytes() == PNG
    assert store.group(db, c1["group_id"])["tags"].split() == ["physics", "mechanics"] and store.group(db, c1["group_id"])["source_ref"] == f"anki:note:{N['n1']}"
    assert store.deck(db, c1["deck_id"])["name"] == "From Anki::Physics" and c1["flag"] == 1 and c1["created_at"] == C["c1"] / 1000
    # Anki's due date is kept (SM-2 put it 200 days off), and replaying the log gives it back.
    assert schedule.day_of(c1["due"]) == schedule.day_of(CRT + (TODAY + 200) * 86400 + 12 * 3600) and c1["stage"] == 2
    reviews = db.all("SELECT * FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at", [c1["id"]])
    assert [(r["rating"], r["source"], r["was_new"]) for r in reviews] == [(3, "import", 1), (3, "import", 0), (3, "import", 0)]
    assert reviews[0]["source_ref"].startswith("anki:revlog:") and reviews[0]["duration"] == 4000
    c2 = by_ref(db, C["c2"])
    assert [r["kind"] for r in schedule.reschedules(db, c2["id"])] == ["forget"]
    assert [r["was_new"] for r in db.all("SELECT was_new FROM card_reviews WHERE card_id = ? ORDER BY reviewed_at, id", [c2["id"]])] == [1, 0, 1, 0]
    for card in (c1, c2):
        before = dict(store.card(db, card["id"]))
        assert schedule.rebuild_card(db, card["id"])
        after = store.card(db, card["id"])
        assert {k: before[k] for k in SCHEDULE_COLUMNS} == {k: after[k] for k in SCHEDULE_COLUMNS}, card["source_ref"]
    # Learned in Anki with no log: Anki's schedule as it was (a filtered deck's card by its home deck's due).
    c4, c9 = by_ref(db, C["c4"]), by_ref(db, C["c9"])
    assert store.deck(db, c4["deck_id"])["name"] == "From Anki::Physics::Waves" and c4["stage"] == 2 and c4["stability"] == 9.5
    assert schedule.day_of(c4["due"]) == schedule.day_of(CRT + (TODAY + 7) * 86400 + 12 * 3600)
    assert c9["stage"] == 2 and c9["stability"] == 12.0
    assert schedule.rebuild_card(db, c9["id"])  # from the starting state the import recorded
    assert {k: c9[k] for k in SCHEDULE_COLUMNS} == {k: store.card(db, c9["id"])[k] for k in SCHEDULE_COLUMNS}
    c5 = by_ref(db, C["c5"])
    assert c5["stage"] == 0 and c5["group_id"] == c4["group_id"] and fields_of(db, c5)["text"] == "{{c1::Frequency}} is cycles per {{c2::second}}"
    # The reversed note came with its front side only (the back is in Languages).
    c2_cards = store.group_cards(db, c2["group_id"])
    assert [x["ord"] for x in c2_cards] == [0] and store.group(db, c2["group_id"])["kind"] == "both_ways"

    # The same file again, now every deck, with Anki's FSRS settings: only what is new comes.
    again = upload(c, data, "collection.colpkg")
    decks = {d["name"]: d for d in again["summary"]["decks"]}
    assert (decks["Physics"]["already"], decks["Physics::Waves"]["already"], decks["Languages"]["already"]) == (2, 3, 1)
    report = run_import(c, again["id"], [d["id"] for d in again["summary"]["decks"]], fsrs=True)
    assert (report["cards"], report["notes"], report["already"], report["from_study_reader"], report["reviews"]) == (3, 2, 5, 1, 0)
    assert report["fallback_types"] == {} and report["note_types"] == {"Vocab": 1} and report["converted"] == 0  # Vocab is kept as a note type
    assert report["sounds"] == 1 and report["media_copied"] == 1
    assert report["parameters"][:19] == pytest.approx(WEIGHTS, abs=1e-4) and report["retention"] == 0.85
    assert schedule.parameters(db)[:19] == pytest.approx(WEIGHTS, abs=1e-4) and get_settings().cards_desired_retention == 0.85
    c3 = by_ref(db, C["c3"])
    assert c3["group_id"] == c2["group_id"] and c3["ord"] == 1 and c3["suspended"] == 1 and store.deck(db, c3["deck_id"])["name"] == "Languages"
    vocab = by_ref(db, C["c6"])
    assert store.group(db, vocab["group_id"])["kind"] == "custom" and fields_of(db, vocab) == {"Word": "Hund", "Meaning": "dog", "Example": "Der Hund bellt. [sound:hund.mp3]"}
    eye = by_ref(db, C["c7"])
    eye_fields = fields_of(db, eye)
    assert store.group(db, eye["group_id"])["kind"] == "image_labels" and eye_fields["header"] == "The eye" and eye_fields["shapes"][0]["ord"] == 1
    name = eye_fields["image"].removeprefix("/api/media/")
    assert eye_fields["image"].startswith("/api/media/") and " " not in name and (get_settings().home / "media" / name).read_bytes() == EYE
    assert by_ref(db, C["c8"]) is None and db.val("SELECT COUNT(*) FROM cards WHERE created_at = ?", [C["c8"] / 1000]) == 1

    # A newer export with one more deck: that deck's card, nothing twice.
    newer = upload(c, package(tmp_path, "newer", extra_deck=True), "newer.colpkg")
    report = run_import(c, newer["id"], [d["id"] for d in newer["summary"]["decks"]])
    assert (report["cards"], report["already"], report["from_study_reader"]) == (1, 8, 1)
    assert db.val("SELECT COUNT(*) FROM cards") == 10 and db.val("SELECT COUNT(*) FROM card_reviews") == 7

    # A card learned in Anki with no log is scheduled from Anki's state by a review here, also once
    # the review's rating is changed (a reveal, then the learner's rating).
    for cid in ("c4", "c9"):
        assert_reveal_then_rate(db, by_ref(db, C[cid])["id"], NOW + 86400)
    assert len(c.get("/api/anki/imports").json()) == 3
    assert c.delete(f"/api/anki/imports/{newer['id']}").json() == {"deleted": True} and c.get(f"/api/anki/imports/{newer['id']}").status_code == 404


def test_a_legacy_package_without_history(client, tmp_path):
    c, db = client
    imp = upload(c, package(tmp_path, "legacy", modern=False), "Chemistry.apkg", piece=300)
    s = imp["summary"]
    assert (s["format"], s["schema"], s["notes"], s["cards"], s["reviews"], s["media"], s["fsrs"]) == ("apkg", 11, 1, 1, 2, 1, False)
    assert [d["name"] for d in s["decks"]] == ["Chemistry", "Default"]
    report = run_import(c, imp["id"], [3000], history=False)
    assert (report["notes"], report["cards"], report["reviews"], report["media_copied"]) == (1, 1, 0, 1)
    row = db.one("SELECT * FROM cards WHERE source_ref = 'anki:card:1500000000100'")
    f = fields_of(db, row)
    assert f["front"] == "What is H<sub>2</sub>O?" and "/api/media/h2o.png" in f["back"]
    assert row["stage"] == 0 and db.val("SELECT COUNT(*) FROM card_reviews") == 0 and store.deck(db, row["deck_id"])["name"] == "Chemistry"


def test_a_bare_collection_has_no_images(client, tmp_path):
    c, db = client
    path = tmp_path / "collection.anki2"
    modern_collection(path)
    imp = upload(c, path.read_bytes(), "collection.anki2", piece=8000)
    assert imp["summary"]["format"] == "collection" and imp["summary"]["media"] == 0
    report = run_import(c, imp["id"], [PHYSICS])
    assert report["cards"] == 2 and report["missing_media"] == ["wave.png"] and report["missing_media_count"] == 1 and report["hints"] == [anki.NO_IMAGES]
    assert "![](wave.png)" in fields_of(db, by_ref(db, C["c1"]))["back"]  # left as it was


def test_files_that_are_not_anki(client, tmp_path):
    c, db = client
    assert c.post("/api/anki/imports", json={"filename": "notes.txt", "size": 10}).status_code == 422
    assert c.post("/api/anki/imports", json={"filename": "huge.colpkg", "size": anki.MAX_BYTES + 1}).status_code == 413
    assert c.post("/api/anki/imports", json={"filename": "empty.apkg", "size": 0}).status_code == 422
    junk = b"not a zip and not sqlite" * 10
    imp = c.post("/api/anki/imports", json={"filename": "deck.apkg", "size": len(junk)}).json()
    c.put(f"/api/anki/imports/{imp['id']}/chunk", params={"offset": 0}, content=junk)
    r = c.post(f"/api/anki/imports/{imp['id']}/finish")
    assert r.status_code == 422 and "not an Anki file" in r.json()["detail"]
    got = c.get(f"/api/anki/imports/{imp['id']}").json()
    assert got["status"] == "error" and got["error"] and not list(anki.upload_dir().iterdir())
    assert c.post(f"/api/anki/imports/{imp['id']}/start", json={"decks": [1]}).status_code == 409
    # A zip without a collection, and a SQLite file that isn't one.
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("readme.txt", "hello")
    for data, name, words in [(buf.getvalue(), "x.colpkg", "no Anki collection"), (_sqlite_bytes(tmp_path), "collection.anki2", "not an Anki collection")]:
        imp = c.post("/api/anki/imports", json={"filename": name, "size": len(data)}).json()
        c.put(f"/api/anki/imports/{imp['id']}/chunk", params={"offset": 0}, content=data)
        r = c.post(f"/api/anki/imports/{imp['id']}/finish")
        assert r.status_code == 422 and words in r.json()["detail"], r.text
    # Picking no deck.
    ok = upload(c, package(tmp_path, "pick", modern=False), "pick.apkg")
    assert c.post(f"/api/anki/imports/{ok['id']}/start", json={"decks": [999]}).status_code == 422
    assert c.get("/api/anki/imports/999").status_code == 404


def _sqlite_bytes(tmp_path) -> bytes:
    path = tmp_path / "other.sqlite"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE things (x)")
    con.commit()
    con.close()
    return path.read_bytes()


def test_markdown_from_anki_html():
    assert anki.to_markdown("<div>One<br>two</div><div><i>three</i> &amp; 4 * 5</div>") == "One\ntwo\n*three* & 4 \\* 5"
    assert anki.to_markdown('<span style="color: red; font-size: 9px">red</span> \\(x_1\\)') == '<span style="color: red">red</span> \\(x_1\\)'
    assert anki.to_markdown("<ol><li>a</li><li>b</li></ol>") == "1. a\n2. b"
    assert anki.media_entries(json.dumps({"0": "a.png"}).encode()) == {"a.png": "0"}
    assert anki.media_entries(zstandard.ZstdCompressor().compress(pb((1, pb((1, "a.png"))), (1, pb((1, "b c.jpg")))))) == {"a.png": "0", "b c.jpg": "1"}


def test_a_custom_note_type_is_read_through_its_template():
    """A type not Anki's own shows what its card template showed: a sort field no side shows is left
    out, the answer side is what follows the line (or {{FrontSide}}), sections and filters apply."""
    fields = ["Order", "Event", "Date", "Significance", "Era"]
    question = '<div class="era">{{Era}}</div><div>{{Event}}</div>{{#Hint}}{{hint:Hint}}{{/Hint}}<div>When? Why does it matter?</div>'
    answer = '<div class="era">{{Era}}</div><div>{{Event}}</div><hr id=answer><b>{{Date}}</b>{{type:Date}}<div>{{Significance}}</div>{{^Era}}No era{{/Era}}<!-- {{Order}} -->'
    nt = anki.NoteType(1, "Timeline", fields, [question], afmts=[answer])
    values = ["001", "Big Bang", "~13.8 billion years ago", "Space and time begin.", "Cosmos"]
    assert nt.generic
    assert anki.note_fields(nt, values) == (
        "self_check", {"front": "Cosmos\nBig Bang\nWhen? Why does it matter?", "back": "**~13.8 billion years ago**\nSpace and time begin.", "extra": ""},
    )  # fmt: skip
    kind, f = anki.note_fields(nt, ["002", "Earth", "~4.5 Gya", "", ""])
    assert f["front"] == "Earth\nWhen? Why does it matter?" and f["back"] == "**~4.5 Gya**\nNo era"
    # {{FrontSide}} with no line: what follows it; nothing at all: the fields the question doesn't show.
    nt = anki.NoteType(2, "Word", ["Word", "Meaning", "Note"], ["{{Word}}"], afmts=["{{FrontSide}}<br>{{Meaning}}"])
    assert anki.note_fields(nt, ["Hund", "dog", "n."])[1] == {"front": "Hund", "back": "dog", "extra": ""}
    nt = anki.NoteType(2, "Word", ["Word", "Meaning", "Note"], ["{{Word}}"], afmts=["{{FrontSide}}"])
    assert anki.note_fields(nt, ["Hund", "dog", "n."])[1] == {"front": "Hund", "back": "dog\n\nn.", "extra": ""}
    # A question side that shows no field of the note: the fallback.
    nt = anki.NoteType(3, "Odd", ["A", "B"], ["{{Tags}}"])
    assert anki.from_template(nt, ["a", "b"]) is None and anki.note_fields(nt, ["a", "b"])[1] == {"front": "a", "back": "b", "extra": ""}


# ---------------------------------------------------------------- note types not Anki's own

WORDS, WORDS_DECK = 7001, 7100
W = {k: 1_650_000_000_000 + i for i, k in enumerate(["n1", "n2"])}
WC = {k: 1_650_000_100_000 + i for i, k in enumerate(["n1.0", "n1.1", "n2.0", "n2.1"])}
WORD_FIELDS = ["Word", "Meaning:English", "Example"]
WORD_TEMPLATES = [
    ("Recognition", '<div class="word">{{Word}}</div>', '{{FrontSide}}<hr id=answer>{{Meaning:English}}{{#Example}}<i>{{Example}}</i>{{/Example}}'),
    ("Recall", "{{text:Meaning:English}}", "{{FrontSide}}<hr id=answer>{{Word}}"),
]
WORD_CSS = '@import url("https://fonts.example.com/x.css");\n.card { color: navy; }\n.word { background: url("_bg.png"); }'
BG = b"\x89PNG\r\n\x1a\n" + b"background-bytes"
DOG = b"\x89PNG\r\n\x1a\n" + b"dog-bytes"


def words_collection(path, legacy: bool = False):
    """A note type of the learner's own (3 fields, one named with ':', 2 templates, a style sheet
    with an @import and an image), two notes with both cards each, reviews on three."""
    con = _db(path, SCHEMA_COMMON if legacy else SCHEMA_18)
    if legacy:
        model_ = {
            "name": "Words", "type": 0, "css": WORD_CSS, "flds": [{"name": f, "ord": i} for i, f in enumerate(WORD_FIELDS)],
            "tmpls": [{"name": n, "qfmt": q, "afmt": a, "ord": i} for i, (n, q, a) in enumerate(WORD_TEMPLATES)],
        }  # fmt: skip
        decks = {"1": {"name": "Default", "dyn": 0, "conf": 1}, str(WORDS_DECK): {"name": "Words", "dyn": 0, "conf": 1}}
        con.execute("INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, '{}', ?, ?, ?, '{}')", (CRT, json.dumps({str(WORDS): model_}), json.dumps(decks), json.dumps({"1": {"name": "Default"}})))
    else:
        con.execute("INSERT INTO col VALUES (1, ?, 0, 0, 18, 0, 0, 0, '', '', '', '', '')", (CRT,))
        con.execute("INSERT INTO notetypes VALUES (?,?,0,0,?)", (WORDS, "Words", pb((2, 0), (3, WORD_CSS), (9, 0))))
        for i, f in enumerate(WORD_FIELDS):
            con.execute("INSERT INTO fields VALUES (?,?,?,?)", (WORDS, i, f, b""))
        for i, (n, q, a) in enumerate(WORD_TEMPLATES):
            con.execute("INSERT INTO templates VALUES (?,?,?,0,0,?)", (WORDS, i, n, pb((1, q), (2, a))))
        for did, name in [(1, "Default"), (WORDS_DECK, "Words")]:
            con.execute("INSERT INTO decks VALUES (?,?,0,0,?,?)", (did, name, b"", pb((1, pb((1, 1))))))
        con.execute("INSERT INTO deck_config VALUES (1, 'Default', 0, 0, ?)", (pb((37, 0.9)),))
    _note(con, W["n1"], WORDS, ["Hund", "<b>dog</b>", 'Der Hund bellt. <img src="dog.png">'], "german")
    _note(con, W["n2"], WORDS, ["Katze", "cat", ""])
    for i, (key, nid, ord_) in enumerate([("n1.0", "n1", 0), ("n1.1", "n1", 1), ("n2.0", "n2", 0)]):
        _card(con, WC[key], W[nid], WORDS_DECK, ord_=ord_, type_=2, queue=2, due=TODAY + 3, ivl=4, reps=2)
        _review(con, NOW - 10 * 86400 + i, WC[key], 3, 0)
        _review(con, NOW - 6 * 86400 + i, WC[key], 3, 1, ivl=4)
    _card(con, WC["n2.1"], W["n2"], WORDS_DECK, ord_=1)
    con.commit()
    con.close()


def words_package(tmp_path, name: str) -> bytes:
    coll = tmp_path / f"{name}.sqlite"
    words_collection(coll)
    z = zstandard.ZstdCompressor()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("collection.anki21b", z.compress(coll.read_bytes()))
        zf.writestr("media", z.compress(pb((1, pb((1, "dog.png"))), (1, pb((1, "_bg.png"))))))
        zf.writestr("0", z.compress(DOG))
        zf.writestr("1", z.compress(BG))
    return buf.getvalue()


def test_the_note_types_of_a_collection_are_read_with_their_style(tmp_path):
    for legacy in (False, True):
        path = tmp_path / f"words-{legacy}.anki2"
        words_collection(path, legacy=legacy)
        with anki.Collection(path) as col:
            nt = col.note_types()[WORDS]
        assert (nt.fields, nt.tnames, nt.css, nt.generic) == (WORD_FIELDS, ["Recognition", "Recall"], WORD_CSS, True), legacy
        assert nt.qfmts == [t[1] for t in WORD_TEMPLATES] and nt.afmts == [t[2] for t in WORD_TEMPLATES]


def test_field_names_margin_cant_take_are_renamed_with_their_references():
    assert anki.safe_field_names(["Word", "Meaning:English", "Tags", "a/b", "word", "", '"Q"']) == ["Word", "Meaning English", "Tags field", "a b", "word 2", "Field 6", "Q"]
    renames = {"meaning:english": "Meaning English", "word": "Word"}
    template = "{{#Meaning:English}}{{text:Meaning:English}}{{/Meaning:English}} {{ word }} {{FrontSide}} {{Tags}} {{hint:Other}}"
    assert anki.rename_fields(template, renames) == "{{#Meaning English}}{{text:Meaning English}}{{/Meaning English}} {{Word}} {{FrontSide}} {{Tags}} {{hint:Other}}"


def test_a_note_type_of_the_learners_own_comes_over_as_one(client, tmp_path):
    c, db = client
    data = words_package(tmp_path, "words")
    imp = upload(c, data, "words.apkg")
    report = run_import(c, imp["id"], [WORDS_DECK])
    assert (report["notes"], report["cards"], report["reviews"], report["note_types"], report["fallback_types"], report["skipped"]) == (2, 4, 6, {"Words": 2}, {}, 0)

    row = db.one("SELECT * FROM note_types WHERE source_ref = ?", [f"anki:notetype:{WORDS}"])
    nt = notetypes.NoteType.from_row(row)
    assert nt.name == "Words" and nt.fields == ["Word", "Meaning English", "Example"]
    assert nt.templates == [
        {"name": "Recognition", "front": '<div class="word">{{Word}}</div>', "back": "{{FrontSide}}<hr id=answer>{{Meaning English}}{{#Example}}<i>{{Example}}</i>{{/Example}}"},
        {"name": "Recall", "front": "{{text:Meaning English}}", "back": "{{FrontSide}}<hr id=answer>{{Word}}"},
    ]
    assert "@import" not in nt.css and ".card { color: navy; }" in nt.css
    bg = re.search(r'url\("/api/media/([^"]+)"\)', nt.css)[1]  # copied, under a name the media store serves (not "_bg.png")
    assert (get_settings().home / "media" / bg).read_bytes() == BG and (get_settings().home / "media" / "dog.png").read_bytes() == DOG

    cards = {k: by_ref(db, cid) for k, cid in WC.items()}
    assert cards["n1.0"]["group_id"] == cards["n1.1"]["group_id"] != cards["n2.0"]["group_id"]
    assert [(cards[k]["ord"]) for k in WC] == [0, 1, 0, 1]
    g = store.group(db, cards["n1.0"]["group_id"])
    assert (g["kind"], g["note_type_id"], g["source_ref"], g["tags"].split()) == ("custom", nt.id, f"anki:note:{W['n1']}", ["german"])
    assert json.loads(g["fields"]) == {"Word": "Hund", "Meaning English": "**dog**", "Example": "Der Hund bellt. ![](/api/media/dog.png)"}
    shown = store.data(cards["n1.1"])
    assert "dog" in notetypes.strip_marks(shown["question"]) and shown["template"] == "Recall" and notetypes.strip_marks(shown["answer"]).endswith("<hr id=answer>Hund")
    for k in ("n1.0", "n1.1", "n2.0"):
        assert db.val("SELECT COUNT(*) FROM card_reviews WHERE card_id = ?", [cards[k]["id"]]) == 2, k
        before = dict(store.card(db, cards[k]["id"]))
        assert schedule.rebuild_card(db, cards[k]["id"])
        assert {x: before[x] for x in SCHEDULE_COLUMNS} == {x: store.card(db, cards[k]["id"])[x] for x in SCHEDULE_COLUMNS}, k
    assert cards["n2.1"]["stage"] == 0

    # The same file again adds nothing: no second note type, group or card.
    again = upload(c, data, "words.apkg")
    assert {d["name"]: d["already"] for d in again["summary"]["decks"]}["Words"] == 4
    report = run_import(c, again["id"], [WORDS_DECK])
    assert (report["notes"], report["cards"], report["already"], report["converted"], report["note_types"]) == (0, 0, 4, 0, {})
    assert db.val("SELECT COUNT(*) FROM note_types") == 1 and db.val("SELECT COUNT(*) FROM card_groups") == 2 and db.val("SELECT COUNT(*) FROM cards") == 4


def test_notes_flattened_by_an_earlier_import_move_to_their_note_type(client, tmp_path, monkeypatch):
    c, db = client
    data = words_package(tmp_path, "words")
    # As the import was before note types: self-check cards from the first template, no reverse cards.
    with monkeypatch.context() as m:
        m.setattr(anki, "margin_note_type", lambda *a, **k: None)
        report = run_import(c, upload(c, data, "words.apkg")["id"], [WORDS_DECK])
    assert (report["notes"], report["cards"], report["skipped"], report["fallback_types"], report["note_types"]) == (2, 2, 2, {"Words": 2}, {})
    first, second = by_ref(db, WC["n1.0"]), by_ref(db, WC["n2.0"])
    assert store.group(db, first["group_id"])["kind"] == "self_check" and fields_of(db, first)["front"] == "Hund"
    # The second note's card was edited here since: it is left as it is.
    store.update_group(db, second["group_id"], fields={**fields_of(db, second), "back": "a cat (my words)"})

    report = run_import(c, upload(c, data, "words.apkg")["id"], [WORDS_DECK])
    assert (report["converted"], report["note_types"], report["cards"], report["notes"], report["already"]) == (1, {"Words": 1}, 1, 0, 2)
    g = store.group(db, first["group_id"])
    assert g["kind"] == "custom" and g["note_type_id"] is not None and json.loads(g["fields"])["Word"] == "Hund"
    moved = by_ref(db, WC["n1.0"])
    assert moved["id"] == first["id"] and moved["ord"] == 0 and store.data(moved)["type"] == "custom"
    assert db.val("SELECT COUNT(*) FROM card_reviews WHERE card_id = ?", [moved["id"]]) == 2
    reverse = by_ref(db, WC["n1.1"])  # the reverse card, which had nothing to go to before
    assert reverse["group_id"] == first["group_id"] and reverse["ord"] == 1 and db.val("SELECT COUNT(*) FROM card_reviews WHERE card_id = ?", [reverse["id"]]) == 2
    assert store.group(db, second["group_id"])["kind"] == "self_check" and by_ref(db, WC["n2.1"]) is None
    # And once more: nothing moves or comes twice.
    report = run_import(c, upload(c, data, "words.apkg")["id"], [WORDS_DECK])
    assert (report["converted"], report["cards"], report["notes"]) == (0, 0, 0) and db.val("SELECT COUNT(*) FROM cards") == 3
