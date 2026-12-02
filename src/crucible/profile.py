"""The learner's profile: interests and background they type in themselves, and what can be
derived from Claude's memory export (the notes Claude keeps about them: a .zip of short
Markdown files). The import is built around one rule: nothing leaves the machine unredacted
or unseen, and nothing raw is kept.

    upload -> parse every memory file (path, name, description, body) -> redact each locally
    (redact.py; the names in Settings.redact_names and the holder's name from profile.md) ->
    tick every file except notes about other people (people/) and sensitive categories ->
    the learner reads each file in full and changes the ticks -> (the learner approves) -> a
    model reads only the ticked files and extracts interests / competences / confusions, each
    with a quote that must really be in what was sent -> competences and confusions are matched
    to graph nodes and stored as priors capped at 0.6 -> the redacted files are deleted.

The upload itself is deleted as soon as it has been parsed.
"""

from __future__ import annotations

import json
import re
import zipfile
from collections import Counter
from pathlib import Path

from .config import get_settings
from .db import DB
from .redact import redact
from .util import jdump, jload, now_iso, quote_in_text

MAX_SEND_CHARS = 120_000  # at most this much of the ticked files is sent (a real export is ~40k)
BATCH_CHARS = 40_000
MAX_FILE_BYTES = 256 * 1024  # a memory file is a few hundred bytes; anything this large is not one
MAX_FILES = 2000
MAX_EXPORT_BYTES = 20 * 1024 * 1024
RELEVANT_SCORE = 0.5  # relevance() at or above which a file is marked as bearing on the books
PRIOR_CAP = 0.6
CONFUSION_PRIOR = 0.05


# ------------------------------------------------------------------ the manual profile


def get_manual(db: DB) -> dict:
    return {"interests": [], "background_md": "", "projects": [], **(db.kv_get("profile", {}) or {})}


def set_manual(db: DB, interests: list[str], background_md: str, projects: list[str]) -> dict:
    clean = lambda xs: [x.strip()[:200] for x in xs if x and x.strip()][:40]  # noqa: E731
    db.kv_set("profile", {"interests": clean(interests), "background_md": background_md.strip()[:4000], "projects": clean(projects)})
    return get_manual(db)


def interests(db: DB) -> list[str]:
    """Everything usable as a setting for examples: typed in, then derived."""
    m = get_manual(db)
    out = list(m["interests"]) + [f"project: {p}" for p in m["projects"]]
    out += [r["text"] for r in db.all("SELECT text FROM profile_claims WHERE kind = 'interest' ORDER BY id")]
    seen, uniq = set(), []
    for x in out:
        if x.lower() not in seen:
            seen.add(x.lower())
            uniq.append(x)
    return uniq


def background_line(db: DB) -> str:
    """One line for in-session prompts that may draw an analogy from the learner's world."""
    got = interests(db)
    bg = get_manual(db)["background_md"]
    parts = ([bg.splitlines()[0][:300]] if bg else []) + ([", ".join(got[:8])] if got else [])
    return "; ".join(parts)


# ------------------------------------------------------------------ parsing a memory export


def _frontmatter(text: str) -> tuple[dict[str, str], str]:
    """({key: value}, body) of a Markdown file with an optional `---` block of `key: value`
    lines at the top (the memory export writes `name` and `description` there)."""
    text = text.lstrip("﻿")
    m = re.match(r"---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text, re.S)
    if not m:
        return {}, text.strip()
    meta: dict[str, str] = {}
    for line in m.group(1).splitlines():
        k, sep, v = line.partition(":")
        if sep and k.strip():
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1].replace('\\"', '"')
            meta[k.strip().lower()] = v
    return meta, text[m.end() :].strip()


def _decode(raw: bytes) -> str | None:
    """The text of a file, or None if it does not look like text."""
    if b"\x00" in raw[:8192]:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def parse_memory(path: Path, filename: str) -> tuple[list[dict], int]:
    """([{path, name, description, body}], number of entries skipped) from a memory export: a
    .zip of Markdown files under one top folder (the folder is stripped from the paths), or a
    single .md / .txt file read as one memory file. Non-Markdown, oversized and binary entries
    are skipped."""
    out: list[dict] = []
    skipped = 0
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path) as z:
            entries = [i for i in z.infolist() if not i.is_dir()]
            parts = [i.filename.replace("\\", "/").strip("/").split("/") for i in entries]
            tops = {p[0] for p in parts if len(p) > 1}
            strip = len(tops) == 1 and all(len(p) > 1 for p in parts)
            total = 0
            for info, segs in zip(entries, parts):
                segs = segs[1:] if strip else segs
                if not segs[-1].lower().endswith(".md") or any(s.startswith(".") or s == "__MACOSX" for s in segs):
                    skipped += 1
                    continue
                if info.file_size > MAX_FILE_BYTES or len(out) >= MAX_FILES or total + info.file_size > MAX_EXPORT_BYTES:
                    skipped += 1
                    continue
                text = _decode(z.read(info))
                if text is None:
                    skipped += 1
                    continue
                total += info.file_size
                out.append({"path": "/".join(segs), "text": text})
    else:
        raw = path.read_bytes()
        text = _decode(raw[:MAX_FILE_BYTES]) if len(raw) <= MAX_FILE_BYTES else None
        if text is None:
            raise ValueError("that file is too large or is not text")
        out.append({"path": Path(filename).name or "notes.md", "text": text})
    files = []
    for f in out:
        meta, body = _frontmatter(f["text"])
        files.append({"path": f["path"], "name": meta.get("name") or Path(f["path"]).stem, "description": meta.get("description", ""), "body": body})
    return files, skipped


_HOLDER = re.compile(r"(?im)^\s*(?:[-*]\s*)?\**(?:full |first |preferred )?name\**\s*:\s*\**\s*(.+?)\s*\**\s*$")


def holder_name(files: list[dict]) -> str | None:
    """The name on the `Name:` line of the export's top-level profile.md, if it reads as a name."""
    for f in files:
        if f["path"].lower() == "profile.md":
            m = _HOLDER.search(f["body"])
            if m:
                name = re.split(r"[(,;]| - | – ", m.group(1))[0].strip(" \"'*")
                if re.fullmatch(r"[^\W\d_][^\W\d_' .\-]{0,40}(?:[ \-'][^\W\d_][^\W\d_' .\-]{0,40}){0,3}", name):
                    return name
    return None


# Path segments or names that suggest a category a learner may well not want sent. Matched on
# the file's path and frontmatter name, word by word; never on the body.
SENSITIVE_WORDS = {
    "health", "medical", "medicine", "mental", "therapy", "finance", "finances", "financial", "money",
    "politics", "political", "religion", "religious", "faith", "relationship", "relationships", "dating", "legal", "sexuality",
}


def held_back(path: str, name: str) -> str | None:
    """Why a file is unticked by default: notes about other people, or a sensitive category."""
    segs = path.lower().split("/")
    if "people" in segs[:-1]:
        return "people"
    words = set(re.split(r"[^a-z]+", " ".join(segs) + " " + name.lower()))
    return "sensitive" if words & SENSITIVE_WORDS else None


def piece(f: dict) -> str:
    """One file exactly as it is sent: a heading with its path and description, then its body."""
    head = f"### {f['path']}" + (f" — {f['description']}" if f["description"] else "")
    return f"{head}\n{f['text']}\n\n"

# ------------------------------------------------------------------ choosing what is worth sending

_WORD = re.compile(r"[a-z][a-z\-]{3,}")
_STOP = set(
    "that this with from have what when where which would could should about there their they them then than your into just like "
    "some more most very much many been were will does also only over such each other these those here make made using used want need "
    "help please thanks know think good work code file data time first after before because being both same well even still".split()
)


def book_vocabulary(db: DB) -> Counter:
    """How characteristic a word is of the library's knowledge components."""
    vocab: Counter = Counter()
    for r in db.all("SELECT name, description FROM nodes WHERE status = 'active'"):
        for w in set(_WORD.findall((r["name"] + " " + r["description"]).lower())):
            if w not in _STOP:
                vocab[w] += 1
    return vocab


def relevance(text: str, vocab: Counter) -> float:
    if not vocab:
        return 0.0
    words = Counter(w for w in _WORD.findall(text.lower()) if w in vocab)
    return sum(min(c, 5) / (1 + vocab[w]) ** 0.5 for w, c in words.items())


def prepare_import(db: DB, path: Path, filename: str, extra_names: list[str]) -> int:
    """Parse and redact every memory file and choose the default selection. Stores only the
    redacted files and the selection. Returns the import id."""
    files, skipped = parse_memory(path, filename)
    if not files:
        raise ValueError("no memory files (.md) were found in it")
    holder = holder_name(files)
    names = [n for n in ([holder] if holder else []) + extra_names if n and n.strip()]
    # Each part of a listed name is matched in any case too: the export's slugs are lower case
    # ("people/jordan.md", `name: "avery"`).
    strip = names + [part for n in names for part in n.split() if len(part) >= 3]
    vocab = book_vocabulary(db)
    tallies: Counter = Counter()
    red: list[dict] = []
    seen: set[str] = set()
    for f in files:
        out = {}
        for k in ("path", "name", "description", "body"):
            out[k], counts = redact(f[k], strip)
            tallies.update(counts)
        p = out["path"]
        while p in seen:  # two paths can redact to the same text
            p = re.sub(r"(\.md)?$", r" (2)\1", p, count=1)
        seen.add(p)
        score = relevance(f"{out['name']} {out['description']} {out['body']}", vocab)
        red.append({"path": p, "name": out["name"], "description": out["description"], "text": out["body"], "relevance": round(score, 3), "held_back": held_back(p, out["name"])})
    # Ticked by default: everything but notes about other people and sensitive categories. If
    # that is over the limit, the least relevant files are left unticked until it fits.
    selected = [f["path"] for f in red if not f["held_back"]]
    chars = {f["path"]: len(piece(f)) for f in red}
    for f in sorted((f for f in red if not f["held_back"]), key=lambda f: f["relevance"]):
        if sum(chars[p] for p in selected) <= MAX_SEND_CHARS:
            break
        selected.remove(f["path"])
        f["held_back"] = "cap"
    s = get_settings()
    d = s.home / "imports"
    d.mkdir(parents=True, exist_ok=True)
    stats = {"files": len(red), "skipped": skipped, "redactions": dict(tallies), "names_redacted": sorted(set(names))[:20]}
    import_id = db.insert("profile_imports", filename=filename[:200], status="redacted", stats=jdump(stats), created_at=now_iso())
    out_path = d / f"import_{import_id}.json"
    out_path.write_text(json.dumps({"files": red, "selected": selected}, ensure_ascii=False), encoding="utf-8")
    db.update("profile_imports", import_id, redacted_path=str(out_path))
    _store_selection(db, import_id, red, selected)
    return import_id


def _doc(row) -> dict | None:
    if row["redacted_path"] and Path(row["redacted_path"]).exists():
        return json.loads(Path(row["redacted_path"]).read_text(encoding="utf-8"))
    return None


def _store_selection(db: DB, import_id: int, files: list[dict], selected: list[str]) -> None:
    row = db.one("SELECT stats FROM profile_imports WHERE id = ?", [import_id])
    chosen = set(selected)
    stats = {**jload(row["stats"], {}), "selected_files": len(chosen), "chars_selected": sum(len(piece(f)) for f in files if f["path"] in chosen), "max_chars": MAX_SEND_CHARS}
    db.update("profile_imports", import_id, stats=jdump(stats))


def set_selection(db: DB, import_id: int, paths: list[str]) -> None:
    """Replace the ticked files. Raises KeyError for a path not in the import, ValueError if the
    selection is over the limit."""
    row = db.one("SELECT * FROM profile_imports WHERE id = ?", [import_id])
    doc = _doc(row)
    if doc is None:
        raise KeyError("this import has no redacted files left")
    known = {f["path"] for f in doc["files"]}
    unknown = [p for p in paths if p not in known]
    if unknown:
        raise KeyError(f"not a file of this import: {unknown[0]}")
    chosen = set(paths)
    total = sum(len(piece(f)) for f in doc["files"] if f["path"] in chosen)
    if total > MAX_SEND_CHARS:
        raise ValueError(f"That selection is {total:,} characters; at most {MAX_SEND_CHARS:,} can be sent. Untick some files.")
    doc["selected"] = [f["path"] for f in doc["files"] if f["path"] in chosen]
    Path(row["redacted_path"]).write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    _store_selection(db, import_id, doc["files"], doc["selected"])


def import_view(db: DB, row) -> dict:
    """An import. While it awaits a decision ("redacted"), with every file in full, as it would
    be sent, and whether it is ticked."""
    stats = jload(row["stats"], {})
    if "files" not in stats and "conversations" in stats:  # made by the chat-export import this replaced
        stats = {"files": stats["conversations"], "selected_files": stats.get("selected_conversations", 0), "chars_selected": stats.get("chars_selected", 0), "max_chars": MAX_SEND_CHARS, "skipped": 0, **stats}
    out = {"id": row["id"], "filename": row["filename"], "status": row["status"], "stats": stats, "created_at": row["created_at"]}
    job = db.one("SELECT id FROM jobs WHERE kind = 'profile' AND params LIKE ? ORDER BY id DESC LIMIT 1", [f'%"import_id": {row["id"]}%'])
    out["job_id"] = job["id"] if job else None
    doc = _doc(row) if row["status"] == "redacted" else None
    if doc is not None:
        chosen = set(doc["selected"])
        out["files"] = [
            {
                "path": f["path"], "name": f["name"], "description": f["description"], "text": f["text"], "chars": len(piece(f)),
                "relevance": f["relevance"], "relevant": f["relevance"] >= RELEVANT_SCORE, "selected": f["path"] in chosen, "held_back": f["held_back"],
            }
            for f in doc["files"]
        ]
    return out

def delete_import(db: DB, import_id: int) -> None:
    row = db.one("SELECT * FROM profile_imports WHERE id = ?", [import_id])
    if row and row["redacted_path"]:
        Path(row["redacted_path"]).unlink(missing_ok=True)
    db.update("profile_imports", import_id, status="deleted", redacted_path=None)


# ------------------------------------------------------------------ extraction (the only step that calls a model)


async def run_extraction(db: DB, llm, import_id: int, ctx=None, job_id: int | None = None) -> dict:
    from .pipeline import prompts

    row = db.one("SELECT * FROM profile_imports WHERE id = ?", [import_id])
    if row is None or not row["redacted_path"] or not Path(row["redacted_path"]).exists():
        raise ValueError("this import has no redacted text left to read")
    doc = json.loads(Path(row["redacted_path"]).read_text(encoding="utf-8"))
    chosen = set(doc["selected"])
    files = [f for f in doc["files"] if f["path"] in chosen]
    if sum(len(piece(f)) for f in files) > MAX_SEND_CHARS:  # set_selection refuses this; checked again before sending
        raise ValueError("the selection is over the limit of what can be sent")
    db.update("profile_imports", import_id, status="extracting")
    batches: list[str] = []
    cur = ""
    for f in files:
        p = piece(f)
        if cur and len(cur) + len(p) > BATCH_CHARS:
            batches.append(cur)
            cur = ""
        cur += p
    if cur.strip():
        batches.append(cur)
    if ctx:
        ctx.stage("reading the ticked memory files", len(batches))
    n = {"interest": 0, "competence": 0, "confusion": 0, "dropped": 0, "priors": 0}
    comps: list[tuple[int, str, float]] = []
    confs: list[tuple[int, str]] = []
    for text in batches:
        out = await llm.structured("profiler", prompts.PROFILER_SYSTEM, prompts.PROFILER_TASK.format(notes=text), prompts.PROFILER_SCHEMA, job_id=job_id)

        def keep(kind: str, claim: str, quote: str) -> int | None:
            # Grounding: the quote must really be in the redacted text that was sent.
            if not claim.strip() or not quote_in_text(quote or "", text):
                n["dropped"] += 1
                return None
            if db.one("SELECT 1 FROM profile_claims WHERE kind = ? AND LOWER(text) = LOWER(?)", [kind, claim.strip()]):
                return None
            n[kind] += 1
            return db.insert("profile_claims", kind=kind, text=claim.strip()[:300], evidence=quote.strip()[:400], source="import", import_id=import_id, created_at=now_iso())

        for x in out.get("interests", []):
            keep("interest", x.get("text", ""), x.get("quote", ""))
        for x in out.get("competences", []):
            cid = keep("competence", x.get("topic", ""), x.get("quote", ""))
            if cid:
                comps.append((cid, x["topic"].strip(), max(0.0, min(1.0, float(x.get("level", 0.5))))))
        for x in out.get("confusions", []):
            cid = keep("confusion", x.get("topic", ""), x.get("quote", ""))
            if cid:
                confs.append((cid, x["topic"].strip()))
        if ctx:
            ctx.tick(1)

    # Competences and confusions become priors on graph nodes, one mapping call per book.
    if comps or confs:
        books = db.all("SELECT b.id, b.title FROM books b WHERE EXISTS (SELECT 1 FROM nodes n WHERE n.book_id = b.id AND n.status = 'active')")
        if ctx:
            ctx.stage("matching to the knowledge graph", len(books))
        claims = [("competence", cid, t, lvl) for cid, t, lvl in comps] + [("confusion", cid, t, 1.0) for cid, t in confs]
        for bk in books:
            nodes = db.all(
                "SELECT n.id, n.name, n.description, c.number, c.ord FROM nodes n JOIN chapters c ON c.id = n.chapter_id WHERE n.book_id = ? AND n.status = 'active' ORDER BY c.ord, n.ord",
                [bk["id"]],
            )
            ids = {r["id"] for r in nodes}
            task = prompts.PROFILE_MAP_TASK.format(
                competences="\n".join(f"{i}. {t}" for i, (k, _, t, _) in enumerate(claims) if k == "competence") or "(none)",
                confusions="\n".join(f"{i}. {t}" for i, (k, _, t, _) in enumerate(claims) if k == "confusion") or "(none)",
                book=bk["title"],
                nodes="\n".join(f"- {r['id']} [ch {r['number'] if r['number'] is not None else r['ord'] + 1}] {r['name']}: {r['description']}" for r in nodes),
            )
            out = await llm.structured("profiler", prompts.PROFILE_MAP_SYSTEM, task, prompts.PROFILE_MAP_SCHEMA, job_id=job_id)
            for m in out.get("matches", []):
                if m.get("node") not in ids or not isinstance(m.get("claim"), int) or not 0 <= m["claim"] < len(claims):
                    continue
                kind, cid, topic, level = claims[m["claim"]]
                if kind != m.get("kind"):
                    continue
                strength = max(0.0, min(1.0, float(m.get("strength", 0.5))))
                prior = CONFUSION_PRIOR if kind == "confusion" else min(PRIOR_CAP, 0.15 + 0.45 * strength * level)
                have = db.one("SELECT prior FROM node_priors WHERE node_id = ?", [m["node"]])
                if have is None or (kind == "confusion") or prior > have["prior"]:
                    ev = db.val("SELECT evidence FROM profile_claims WHERE id = ?", [cid])
                    db.run(
                        "INSERT INTO node_priors (node_id, prior, claim_id, evidence, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET prior = excluded.prior, claim_id = excluded.claim_id, evidence = excluded.evidence",
                        [m["node"], round(prior, 3), cid, f"{topic}: {ev}"[:500], now_iso()],
                    )
                    n["priors"] += 1
            if ctx:
                ctx.tick(1)
    # Nothing raw persists: the redacted files go too.
    Path(row["redacted_path"]).unlink(missing_ok=True)
    stats = {**jload(row["stats"], {}), "extracted": n}
    db.update("profile_imports", import_id, status="done", redacted_path=None, stats=jdump(stats))
    if ctx:
        ctx.log(f"profile: {n['interest']} interest(s), {n['competence']} competence(s), {n['confusion']} confusion(s), {n['priors']} prior(s) on nodes; {n['dropped']} claim(s) dropped for lack of a real quote")
    return n
