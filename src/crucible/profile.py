"""The learner's profile: interests and background they type in themselves, and what can be
derived from a chat export. The export path is built around one rule: nothing leaves the
machine unredacted, and nothing raw is kept.

    upload -> parse -> keep the learner's own messages -> redact locally (redact.py) ->
    pick the conversations that bear on the books in the library -> show a preview ->
    (the learner approves) -> a model extracts interests / competences / confusions, each with
    a quote that must really be in the redacted text -> competences and confusions are matched
    to graph nodes and stored as priors capped at 0.6 -> the redacted text is deleted.

The upload itself is deleted as soon as it has been parsed.
"""

from __future__ import annotations

import io
import json
import re
import zipfile
from collections import Counter
from pathlib import Path

from .config import get_settings
from .db import DB
from .redact import redact
from .util import jdump, jload, now_iso, quote_in_text

MAX_SEND_CHARS = 120_000  # roughly 30k tokens of the learner's own words
BATCH_CHARS = 40_000
MIN_MESSAGE_CHARS = 40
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


# ------------------------------------------------------------------ parsing an export


def _text_of(msg: dict) -> str:
    """The text of one message, across the export shapes in the wild."""
    if isinstance(msg.get("text"), str) and msg["text"].strip():
        return msg["text"]
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):  # Claude: [{type: "text", text: ...}]
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and isinstance(c.get("text"), str))
    if isinstance(content, dict):  # ChatGPT: {content_type, parts: [...]}
        return "\n".join(p for p in content.get("parts") or [] if isinstance(p, str))
    return ""


def _is_human(msg: dict) -> bool:
    role = msg.get("sender") or msg.get("role") or (msg.get("author") or {}).get("role") or ""
    return str(role).lower() in ("human", "user")


def _conversations(data) -> list[tuple[str, list[str]]]:
    """[(title, [the learner's own messages])] from a parsed JSON export."""
    if isinstance(data, dict):
        data = data.get("conversations") or data.get("chats") or [data]
    out = []
    for conv in data if isinstance(data, list) else []:
        if not isinstance(conv, dict):
            continue
        title = str(conv.get("name") or conv.get("title") or "").strip()
        msgs = conv.get("chat_messages") or conv.get("messages")
        if msgs is None and isinstance(conv.get("mapping"), dict):  # ChatGPT's tree
            nodes = [n.get("message") for n in conv["mapping"].values() if isinstance(n, dict) and n.get("message")]
            msgs = sorted(nodes, key=lambda m: m.get("create_time") or 0)
        mine = [_text_of(m).strip() for m in msgs or [] if isinstance(m, dict) and _is_human(m)]
        mine = [t for t in mine if len(t) >= MIN_MESSAGE_CHARS]
        if mine:
            out.append((title, mine))
    return out


def parse_export(path: Path) -> tuple[list[tuple[str, list[str]]], list[str]]:
    """(conversations, the account holder's names) from a .zip / .json export, or one
    "conversation" from a plain text / Markdown file (notes, a syllabus, a transcript)."""
    names: list[str] = []
    suffix = path.suffix.lower()
    if suffix == ".zip":
        convs: list[tuple[str, list[str]]] = []
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                base = info.filename.rsplit("/", 1)[-1].lower()
                if info.file_size > 400 * 1024 * 1024 or not base.endswith(".json"):
                    continue
                if base in ("users.json", "user.json"):
                    try:
                        users = json.load(io.TextIOWrapper(z.open(info), encoding="utf-8"))
                        for u in users if isinstance(users, list) else [users]:
                            names += [str(u.get(k)) for k in ("full_name", "name", "display_name") if isinstance(u, dict) and u.get(k)]
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        pass
                elif "conversation" in base or base == "chats.json":
                    try:
                        convs += _conversations(json.load(io.TextIOWrapper(z.open(info), encoding="utf-8")))
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        pass
        return convs, names
    raw = path.read_text(encoding="utf-8", errors="replace")
    if suffix == ".json":
        return _conversations(json.loads(raw)), names
    return [(path.stem, [raw])], names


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
    """Parse, redact and select. Stores only the redacted selection. Returns the import id."""
    convs, holder = parse_export(path)
    names = [n for n in holder + extra_names if n]
    vocab = book_vocabulary(db)
    tallies: Counter = Counter()
    red: list[tuple[float, str, str]] = []
    n_messages = 0
    for title, msgs in convs:
        n_messages += len(msgs)
        body, counts = redact("\n\n".join(msgs), names)
        r_title, c2 = redact(title, names)
        tallies.update(counts)
        tallies.update(c2)
        red.append((relevance(r_title + " " + body, vocab), r_title, body))
    # The most relevant conversations in full, the rest as titles (titles alone show interests).
    red.sort(key=lambda x: -x[0])
    chosen, used = [], 0
    for score, title, body in red:
        room = MAX_SEND_CHARS - used
        if room < 500:
            break
        piece = body[: min(room, 12_000)]
        chosen.append((title, piece))
        used += len(piece)
    titles = [t for _, t, _ in red[len(chosen) :] if t][:400]
    doc = {"conversations": [{"title": t, "text": b} for t, b in chosen], "other_titles": titles}
    s = get_settings()
    d = s.home / "imports"
    d.mkdir(parents=True, exist_ok=True)
    stats = {
        "conversations": len(convs), "messages": n_messages, "selected_conversations": len(chosen), "chars_selected": used,
        "other_titles": len(titles), "redactions": dict(tallies), "names_redacted": sorted(set(names))[:20] if names else [],
    }
    import_id = db.insert("profile_imports", filename=filename[:200], status="redacted", stats=jdump(stats), created_at=now_iso())
    out_path = d / f"import_{import_id}.json"
    out_path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    db.update("profile_imports", import_id, redacted_path=str(out_path))
    return import_id


def import_view(db: DB, row, with_preview: bool = False, full: bool = False) -> dict:
    """`with_preview`: a sample (the start of the first six conversations). `full`: every
    character that would be sent, and the titles that go with it."""
    out = {"id": row["id"], "filename": row["filename"], "status": row["status"], "stats": jload(row["stats"], {}), "created_at": row["created_at"]}
    job = db.one("SELECT id FROM jobs WHERE kind = 'profile' AND params LIKE ? ORDER BY id DESC LIMIT 1", [f'%"import_id": {row["id"]}%'])
    out["job_id"] = job["id"] if job else None
    if (with_preview or full) and row["redacted_path"] and Path(row["redacted_path"]).exists():
        doc = json.loads(Path(row["redacted_path"]).read_text(encoding="utf-8"))
        out["preview"] = [{"title": c["title"], "text": c["text"][:700]} for c in doc["conversations"][:6]]
        if full:
            out["conversations"] = [{"title": c["title"], "text": c["text"]} for c in doc["conversations"]]
            out["other_titles"] = doc.get("other_titles") or []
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
    db.update("profile_imports", import_id, status="extracting")
    batches: list[str] = []
    cur = ""
    for c in doc["conversations"]:
        piece = f"### {c['title'] or 'untitled'}\n{c['text']}\n\n"
        if cur and len(cur) + len(piece) > BATCH_CHARS:
            batches.append(cur)
            cur = ""
        cur += piece
    if doc.get("other_titles"):
        cur += "### Titles of other conversations (titles only)\n" + "\n".join(f"- {t}" for t in doc["other_titles"]) + "\n"
    if cur.strip():
        batches.append(cur)
    if ctx:
        ctx.stage("reading the redacted excerpts", len(batches))
    n = {"interest": 0, "competence": 0, "confusion": 0, "dropped": 0, "priors": 0}
    comps: list[tuple[int, str, float]] = []
    confs: list[tuple[int, str]] = []
    for text in batches:
        out = await llm.structured("profiler", prompts.PROFILER_SYSTEM, prompts.PROFILER_TASK.format(excerpts=text), prompts.PROFILER_SCHEMA, job_id=job_id)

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
    # Nothing raw persists: the redacted excerpts go too.
    Path(row["redacted_path"]).unlink(missing_ok=True)
    stats = {**jload(row["stats"], {}), "extracted": n}
    db.update("profile_imports", import_id, status="done", redacted_path=None, stats=jdump(stats))
    if ctx:
        ctx.log(f"profile: {n['interest']} interest(s), {n['competence']} competence(s), {n['confusion']} confusion(s), {n['priors']} prior(s) on nodes; {n['dropped']} claim(s) dropped for lack of a real quote")
    return n
