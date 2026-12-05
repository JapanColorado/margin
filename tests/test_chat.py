"""Chats (chat.py, api/chat.py, llm.ChatAPI) and notes (notes.py). Chats run through the real
`anthropic` SDK client on an in-memory HTTP transport (FakeAPI: no network) that answers as the
Messages API does, streams, keeps the API's request rules and simulates its prompt cache: what each
turn sends (the cached chapter, the transcript, nothing of an answer before an attempt), regenerate
and edit, Stop, imported chats, metering, the monthly limit, each error, no key at all."""

from __future__ import annotations

import asyncio
import json
import shutil
import sqlite3
import subprocess
import threading
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import anthropic
import httpx2
import pytest

from margin import chat, pricing, util
from margin import config as config_mod
from margin import db as db_mod
from margin import llm as llm_mod
from margin.db import DB
from margin.util import jload, sha
from tests.cards_util import quiz_cards

KEY = "sk-ant-api03-test-" + "k" * 30


# ---------------------------------------------------------------------- the stand-in Messages API


@dataclass
class Fail:
    """An error answer: an HTTP status with the API's error body, or (mid_stream) an `error`
    event after the reply has begun, or (connect) no connection at all."""

    status: int = 500
    type: str = "api_error"
    message: str = "Internal server error"
    headers: dict = field(default_factory=dict)
    details: dict | None = None
    mid_stream: bool = False
    connect: bool = False


@dataclass
class Refuse:
    """A reply the safety checks stop (after `partial` has streamed): stop_reason refusal."""

    partial: str = ""


def text_of(content) -> str:
    return "\n".join(b.get("text", "") for b in content if b.get("type") == "text")


@dataclass
class Sent:
    body: dict
    headers: dict

    @property
    def titling(self) -> bool:
        return self.body["system"][0]["text"] == chat.TITLE_PROMPT

    @property
    def last(self) -> str:
        """The text of the message being answered."""
        return text_of(self.body["messages"][-1]["content"])

    @property
    def everything(self) -> str:
        return text_of(self.body["system"]) + "\n" + "\n".join(text_of(m["content"]) for m in self.body["messages"])

    @property
    def turns(self) -> list[tuple[str, str]]:
        return [(m["role"], text_of(m["content"])) for m in self.body["messages"]]


def _clean(b: dict) -> dict:
    return {k: v for k, v in b.items() if k != "cache_control"}


class FakeAPI:
    """The Messages API as chats see it, behind a real AsyncAnthropic client."""

    def __init__(self):
        self.requests: list[Sent] = []
        self.script: list = []  # what the next chat requests get, in order: a reply's text, a Fail, a Refuse; then "Reply n."
        self.title = "Conditioning on what is known"
        self.hold: threading.Event | None = None  # set: a reply waits after its first piece until it is set
        self.n = 0
        self.cached: set[str] = set()
        self.usages: list[dict] = []  # the usage each answered request reported, in order
        self.broken: list[str] = []  # requests that broke the API's rules
        self.flying = 0
        self.most_flying = 0

    def client(self, key: str):
        transport = httpx2.MockTransport(self.handle)
        return anthropic.AsyncAnthropic(api_key=key, max_retries=0, http_client=httpx2.AsyncClient(transport=transport))

    def chats(self) -> list[Sent]:
        return [r for r in self.requests if not r.titling]

    def _check(self, body: dict, headers: dict) -> None:
        """What the API would reject (a 400) or what Margin must always send."""
        bad = self.broken.append
        if "thinking" in body and body["thinking"].get("type") != "adaptive":
            bad("thinking can be neither disabled nor budgeted on Opus 5.5")
        if any(k in body for k in ("temperature", "top_p", "top_k")):
            bad("sampling parameters")
        if not body["messages"] or body["messages"][0]["role"] != "user" or body["messages"][-1]["role"] != "user":
            bad("a transcript starts with the reader and ends with the message answered (no prefill)")
        if not (body.get("output_config") or {}).get("effort"):
            bad("effort is set explicitly")
        titling = body["system"][0]["text"] == chat.TITLE_PROMPT
        if titling and ("fallbacks" in body or "anthropic-beta" in headers):
            bad("no fallbacks for Haiku")
        if not titling and (body.get("fallbacks") != "default" or llm_mod.FALLBACK_BETA not in headers.get("anthropic-beta", "")):
            bad("refusal fallbacks by default")
        blocks = list(body["system"]) + [b for m in body["messages"] for b in m["content"]]
        marks = [b["cache_control"].get("ttl", "5m") for b in blocks if "cache_control" in b]
        if len(marks) > 4 or marks != sorted(marks, key=lambda t: t != "1h"):
            bad("at most four breakpoints, the one-hour ones first")
        for b in blocks:
            if b["type"] == "image" and (b["source"]["type"] != "base64" or not b["source"]["data"]):
                bad("images go as base64")

    def _account(self, body: dict) -> dict:
        """The usage the API would report: a cache read of the longest prefix written before (at
        a breakpoint of an earlier request, found from a breakpoint of this one looking back up to
        20 blocks), writes up to the last breakpoint (one-hour or five-minute), the rest fresh."""
        blocks = [("system", b) for b in body["system"]] + [(m["role"], b) for m in body["messages"] for b in m["content"]]

        def toks(seq) -> int:
            return sum(len(json.dumps(_clean(b))) for _r, b in seq) // 4

        def key(j: int) -> str:
            return sha(body["model"], [(r, _clean(b)) for r, b in blocks[: j + 1]])

        marks = [i for i, (_r, b) in enumerate(blocks) if "cache_control" in b]
        ttls = {i: blocks[i][1]["cache_control"].get("ttl", "5m") for i in marks}
        hit = max((j for j in range(len(blocks)) if any(0 <= m - j <= 20 for m in marks) and key(j) in self.cached), default=-1)
        start = hit + 1
        read, w = toks(blocks[:start]), {"5m": 0, "1h": 0}
        for m in marks:
            if m >= start:
                w[ttls[m]] += toks(blocks[start : m + 1])
                start = m + 1
        self.cached.update(key(m) for m in marks)
        return {
            "input_tokens": toks(blocks[start:]) + 3, "output_tokens": 1, "cache_read_input_tokens": read,
            "cache_creation_input_tokens": w["5m"] + w["1h"], "cache_creation": {"ephemeral_5m_input_tokens": w["5m"], "ephemeral_1h_input_tokens": w["1h"]},
        }  # fmt: skip

    async def handle(self, request):
        body = json.loads(request.content)
        headers = dict(request.headers)
        self.requests.append(Sent(body, headers))
        self._check(body, headers)
        titling = self.requests[-1].titling
        step = self.title if titling else (self.script.pop(0) if self.script else None)
        if isinstance(step, Fail) and step.connect:
            raise httpx2.ConnectError("no route to host", request=request)
        if isinstance(step, Fail) and not step.mid_stream:
            err = {"type": step.type, "message": step.message} | ({"details": step.details} if step.details else {})
            return httpx2.Response(step.status, headers={"request-id": "req_failed", **step.headers}, json={"type": "error", "error": err, "request_id": "req_failed"})
        if not titling:
            self.n += 1
        text = step if isinstance(step, str) else (f"Reply {self.n}." if step is None else getattr(step, "partial", ""))
        usage = self._account(body)
        self.flying += 1
        self.most_flying = max(self.most_flying, self.flying)
        rid = f"req_{len(self.requests)}"

        def ev(e: dict) -> bytes:
            return f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode()

        async def gen():
            try:
                yield ev({"type": "message_start", "message": {
                    "id": rid, "type": "message", "role": "assistant", "model": body["model"], "content": [], "stop_reason": None, "stop_sequence": None, "usage": usage,
                }})  # fmt: skip
                # Opus 5.5 always thinks; the thinking comes back empty (display omitted).
                yield ev({"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}})
                yield ev({"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig"}})
                yield ev({"type": "content_block_stop", "index": 0})
                yield ev({"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}})
                words = text.split(" ") if text else []
                for k, w in enumerate(words):
                    yield ev({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": w if k == 0 else " " + w}})
                    if self.hold is not None:
                        while not self.hold.is_set():
                            await asyncio.sleep(0.01)
                if isinstance(step, Fail):
                    yield ev({"type": "error", "error": {"type": step.type, "message": step.message}})
                    return
                yield ev({"type": "content_block_stop", "index": 1})
                out = 10 * len(words) + 25  # its thinking counts too
                refused = isinstance(step, Refuse)
                delta = {"stop_reason": "refusal" if refused else "end_turn", "stop_sequence": None}
                if refused:
                    delta["stop_details"] = {"type": "refusal", "category": "cyber", "explanation": None}
                yield ev({"type": "message_delta", "delta": delta, "usage": {"output_tokens": out}})
                self.usages.append(usage | {"output_tokens": out})
                yield ev({"type": "message_stop"})
            finally:
                self.flying -= 1

        return httpx2.Response(200, headers={"content-type": "text/event-stream", "request-id": rid}, content=gen())


@pytest.fixture
def api():
    fake = FakeAPI()
    yield fake
    assert not fake.broken, fake.broken


# ---------------------------------------------------------------------- the book


@pytest.fixture(scope="module")
def built_home(tmp_path_factory):
    """The fixture book mapped once for this module, chapter 2 laid out in the Reader (as
    conftest's graph_book builds it); each test works on a copy. (book id, chapter 2 id, home)."""
    from margin.ingest.structure import add_book
    from margin.jobs import create_job
    from margin.pipeline.build import run_job
    from tests.conftest import Scripted, make_pdf

    root = tmp_path_factory.mktemp("chat-book")
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("MARGIN_HOME", str(root / "home"))
        mp.delenv("MARGIN_AUTH_MODE", raising=False)
        s = _fresh_settings()
        db_mod.set_db(None)
        db = db_mod.get_db()
        llm_mod.set_llm(llm_mod.FakeLLM(Scripted()))
        try:
            book_id, _ = add_book(make_pdf(root / "tiny.pdf"))
            ch2 = db.val("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])
            asyncio.run(run_job(create_job(db, "chapter", book_id, chapter_ids=[ch2], baseline=False)))
            asyncio.run(run_job(create_job(db, "graph", book_id, chapter_ids=[])))
            # Run here rather than by a JobRunner, which marks them done: otherwise each test's app
            # would take them for interrupted and run them again behind its back.
            db.run("UPDATE jobs SET status = 'done', stage = 'done' WHERE status IN ('queued', 'running')")
        finally:
            llm_mod.set_llm(None)
            db_mod.set_db(None)
            config_mod.reset_settings_cache()
        assert s.home == root / "home"
    return book_id, ch2, root / "home"


def _fresh_settings():
    config_mod.reset_settings_cache()
    s = config_mod.get_settings()
    s.transcribe = "none"
    s.sealed_delays_days = [7]
    s.prepare_auto = False
    return s


@pytest.fixture
def book(built_home, api, tmp_path, monkeypatch):
    """A copy of the built book, with an API key saved from the Settings page and chats answered
    by the FakeAPI. Yields (client, db, book_id, chapter 2 id, the first unit of chapter 2, api)."""
    from fastapi.testclient import TestClient

    from margin import util
    from margin.api.app import create_app
    from tests.conftest import Scripted

    book_id, ch2, built = built_home
    shutil.copytree(built, tmp_path / "home")
    monkeypatch.setenv("MARGIN_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("MARGIN_AUTH_MODE", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    config_mod._ENV_KEY.clear()
    s = _fresh_settings()
    config_mod.store_api_key(s, KEY)
    db_mod.set_db(None)
    db = db_mod.get_db()
    llm_mod.set_llm(llm_mod.FakeLLM(Scripted()))  # builds and grading: scripted; chats never use it
    llm_mod.set_chat_api(llm_mod.ChatAPI(make_client=api.client))
    unit = db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])
    try:
        with TestClient(create_app()) as client:
            yield client, db, book_id, ch2, unit, api
    finally:
        util.shift_clock(None)
        llm_mod.set_llm(None)
        llm_mod.set_chat_api(None)
        db_mod.set_db(None)
        config_mod._ENV_KEY.clear()
        config_mod.reset_settings_cache()


def stream(client, url: str, body: dict | None = None, *, method: str = "POST", on=None) -> list[dict]:
    """The events of a reply, up to "end"."""
    out = []
    with client.stream(method, url, json=body) as r:
        assert r.status_code == 200, r.read()
        for line in r.iter_lines():
            if line.startswith("data: "):
                ev = json.loads(line[6:])
                out.append(ev)
                if on:
                    on(ev)
                if ev["type"] == "end":
                    break
    return out


def kinds(events) -> list[str]:
    out = []
    for e in events:
        if e["type"] == "delta":
            if out and out[-1] == "delta":
                continue
        out.append(e["type"])
    return out


def block_md(unit, i: int) -> str:
    return next(b["md"] for b in jload(unit["blocks"], []) if b["i"] == i)


def first_text(unit) -> tuple[int, str]:
    """A visible paragraph of the unit: (block, its text)."""
    hidden = chat.hidden_now(_db(), unit["id"])
    b = next(b for b in jload(unit["blocks"], []) if b["type"] == "para" and b["i"] not in hidden and len(b["md"]) > 40)
    return b["i"], b["md"]


def _db():
    from margin.db import get_db

    return get_db()


def passage(unit, quote: str) -> dict:
    return {"kind": "text", "unit_id": unit["id"], "quote": quote, "page": None}


def predict_stop(db, unit):
    return db.one("SELECT * FROM reader_stops WHERE unit_id = ? AND kind = 'predict'", [unit["id"]])


# ---------------------------------------------------------------------- the database


@pytest.mark.parametrize("made_by", ["d0d1544", "28856a6"])
def test_a_database_made_before_chats_keeps_its_rows(tmp_path, made_by):
    """A database made by the schema before live chats (imported chats in it), or before chats
    kept their bases, opens, gains the new columns and tables, and keeps every row."""
    old = subprocess.run(["git", "show", f"{made_by}:src/margin/schema.sql"], capture_output=True, text=True, check=True).stdout
    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.executescript(old)
    con.execute("INSERT INTO books (id, title, format, source_path, sha256, n_pages, created_at) VALUES (1, 'B', 'pdf', '/b.pdf', 'h', 3, 't')")
    con.execute("INSERT INTO chats (id, book_id, title, source_ref, created_at, updated_at) VALUES (1, 1, 'Imported', 'study-reader:chat:1', 't', 't')")
    con.execute("INSERT INTO messages (id, chat_id, role, text, source_ref, created_at) VALUES (1, 1, 'user', 'Why?', 'study-reader:message:1', 't')")
    con.execute("INSERT INTO messages (id, chat_id, role, text, created_at) VALUES (2, 1, 'assistant', 'Because.', 't')")
    con.execute("INSERT INTO notes (id, book_id, body, quote, page, created_at, updated_at) VALUES (1, 1, 'mine', 'a quote', 2, 't', 't')")
    con.commit()
    con.close()

    d = DB(path)
    assert [dict(r) for r in d.all("SELECT id, title, source_ref, session_id FROM chats")] == [{"id": 1, "title": "Imported", "source_ref": "study-reader:chat:1", "session_id": None}]
    assert [(r["id"], r["text"], r["session_id"], r["session_uuid"], r["context"]) for r in d.all("SELECT * FROM messages ORDER BY id")] == [
        (1, "Why?", None, None, None), (2, "Because.", None, None, None),
    ]  # fmt: skip
    assert d.val("SELECT body FROM notes WHERE id = 1") == "mine"
    assert d.val("SELECT COUNT(*) FROM chat_bases") == 0 and d.val("SELECT COUNT(*) FROM chat_base_texts") == 0
    assert d.val("SELECT base_id FROM chats WHERE id = 1") is None
    DB(path)  # and again: nothing to do the second time


def test_chat_turns_already_metered_are_priced_again_from_their_tokens(tmp_path):
    """Rows written while a chat turn was metered at Claude Code's running total for the session
    (the first live chat on the server: priming a base, a fork, two resumes) are priced again from
    their own tokens when the database opens, once; other calls are left alone."""
    path = tmp_path / "m.db"
    d = DB(path)
    rows = [  # key, role, cost as recorded, in, out, cache read, cache write, usage
        ("chat:a", "chat", 0.4298, 2, 6, 0, 53713, {"turns": 1, "resumed": False, "forked": False}),
        ("chat:b", "chat", 0.4547, 4, 142, 53382, 1415, {"turns": 1, "resumed": True, "forked": True}),
        ("chat:c", "chat", 0.4785, 4, 194, 54797, 1116, {"turns": 1, "resumed": True, "forked": False}),
        ("chat:d", "chat", 0.5041, 4, 254, 55913, 1170, {"turns": 1, "resumed": True, "forked": False}),
        ("chat:e", "chat", 0.0, 0, 0, 0, 0, {"stopped": True}),
        ("k1", "smith", 0.75, 1000, 2000, 0, 0, {}),
    ]
    for key, role, cost, i, o, cr, cw, usage in rows:
        d.run(
            """INSERT INTO llm_calls (key, role, model, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms, usage, ts)
               VALUES (?, ?, 'claude-opus-5-5', ?, ?, ?, ?, ?, 1, ?, 't')""",
            [key, role, cost, i, o, cr, cw, json.dumps(usage)],
        )
    d = DB(path)
    cost = dict(d.all("SELECT key, cost_usd FROM llm_calls"))
    # $4 / $20 a million, cache reads $0.20, one-hour cache writes $8 (pricing.py).
    assert cost["chat:a"] == pytest.approx((2 * 4 + 6 * 20 + 53713 * 8) / 1e6) and round(cost["chat:a"], 4) == 0.4298  # Claude Code's own figure
    assert cost["chat:b"] == pytest.approx((4 * 4 + 142 * 20 + 53382 * 0.2 + 1415 * 8) / 1e6)
    assert cost["chat:c"] == pytest.approx((4 * 4 + 194 * 20 + 54797 * 0.2 + 1116 * 8) / 1e6)
    assert cost["chat:d"] == pytest.approx((4 * 4 + 254 * 20 + 55913 * 0.2 + 1170 * 8) / 1e6)
    # The turns add up to the lineage's running total that Claude Code reported last.
    assert round(cost["chat:a"] + cost["chat:b"] + cost["chat:c"] + cost["chat:d"], 4) == 0.5041
    assert (cost["chat:e"], cost["k1"]) == (0.0, 0.75)
    meta = jload(d.val("SELECT usage FROM llm_calls WHERE key = 'chat:d'"))
    assert meta == {"turns": 1, "resumed": True, "forked": False, "priced": "tokens", "sdk_total_usd": 0.5041}
    before = [dict(r) for r in d.all("SELECT * FROM llm_calls ORDER BY id")]
    assert [dict(r) for r in DB(path).all("SELECT * FROM llm_calls ORDER BY id")] == before  # once only


def test_prices_by_model():
    assert pricing.priced_as("claude-opus-5-5") == "claude-opus-5-5"
    assert pricing.priced_as("claude-opus-5") == "claude-opus-5" and pricing.priced_as("claude-opus-5-20260101") == "claude-opus-5"
    assert pricing.priced_as("claude-sonnet-5-5[1m]") == "claude-sonnet-5-5"
    assert pricing.priced_as("claude-opus-9") == "claude-opus-5-5"  # unknown: its family's current model
    assert pricing.priced_as("gpt") is None and pricing.turn_cost("gpt", {"input_tokens": 5}) is None
    # Five-minute and one-hour cache writes, when the usage says which.
    split = {"cache_creation_input_tokens": 1000, "cache_creation": {"ephemeral_5m_input_tokens": 600, "ephemeral_1h_input_tokens": 400}}
    assert pricing.turn_cost("claude-opus-5-5", split) == pytest.approx((600 * 5 + 400 * 8) / 1e6)
    # Haiku 5.5 over 100K prompt tokens is charged its long-prompt prices.
    assert pricing.turn_cost("claude-haiku-5-5", {"input_tokens": 1000, "output_tokens": 100}) == pytest.approx((1000 * 0.1 + 100 * 0.5) / 1e6)
    assert pricing.turn_cost("claude-haiku-5-5", {"input_tokens": 200_000, "output_tokens": 100}) == pytest.approx((200_000 * 0.5 + 100 * 2.5) / 1e6)


# ---------------------------------------------------------------------- what a base holds


async def test_the_base_holds_the_chapter_without_its_held_back_passages(book):
    client, db, book_id, ch2, unit, _api = book
    stop = predict_stop(db, unit)
    held = [block_md(unit, i) for i in range(stop["after_block"] + 1, stop["reveal_to"] + 1)]
    base, chapter_id = chat.base_text(db, book_id, ch2)
    assert chapter_id == ch2 and "<chapter>" in base and "[[page " in base and chat.HELD_BACK in base
    assert first_text(unit)[1] in base
    assert held and not any(h in base for h in held)
    # The concept map in brief: every chapter, the chapter's own concepts with their descriptions.
    node = db.one("SELECT name, description FROM nodes WHERE chapter_id = ? AND status = 'active' LIMIT 1", [ch2])
    assert node["name"] in base and " ".join(node["description"].split()) in base
    # Answering the question does not change the base (so no base ever holds a held-back passage).
    assert client.post(f"/api/reader/items/{stop['item_id']}/answer", json={"unknown": True}).status_code == 200
    assert chat.base_text(db, book_id, ch2)[0] == base
    # A chat with no chapter has the book's base: contents and concepts only.
    small, none = chat.base_text(db, book_id, None)
    assert none is None and "<chapter>" not in small and node["name"] in small


# ---------------------------------------------------------------------- a turn on the API


async def test_a_chat_sends_the_cached_chapter_then_its_transcript(book):
    client, db, book_id, ch2, unit, api = book
    _i, text = first_text(unit)
    quote = text[:60]
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    assert (c["book_id"], c["chapter_id"], c["context"], c["title"]) == (book_id, ch2, "chapter", "New chat")

    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "", "passages": [passage(unit, quote)]})
    assert kinds(ev) == ["user", "delta", "done", "title", "end"]
    assert ev[0]["message"]["text"] == chat.DEFAULT_MESSAGE and ev[0]["message"]["passages"][0]["quote"] == quote
    assert ev[0]["message"]["passages"][0]["unit_id"] == unit["id"] and ev[0]["message"]["passages"][0]["start_block"] is not None
    assert ev[-3]["message"]["text"] == "Reply 1." and ev[-2]["title"] == api.title
    first, titled = api.requests
    b = first.body
    assert (b["model"], b["output_config"], b["fallbacks"], b["max_tokens"]) == ("claude-opus-5-5", {"effort": "medium"}, "default", chat.CHAT_MAX_TOKENS)
    assert "thinking" not in b and first.headers["anthropic-beta"] == llm_mod.FALLBACK_BETA and first.headers["x-api-key"] == KEY
    # The cached prefix: the instructions, then the chapter, its breakpoint an hour long.
    assert [x["text"] for x in b["system"]] == [chat.SYSTEM_PROMPT, chat.base_text(db, book_id, ch2)[0]]
    assert "cache_control" not in b["system"][0] and b["system"][1]["cache_control"] == {"type": "ephemeral", "ttl": "1h"}
    # Then the message, the conversation's breakpoint on its last block.
    assert first.turns == [("user", f"Selected passage:\n<passage>\n{quote}\n</passage>\n{chat.DEFAULT_MESSAGE}")]
    assert b["messages"][-1]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    # The title: Haiku at low effort, with no fallbacks.
    assert titled.titling and (titled.body["model"], titled.body["output_config"]) == ("claude-haiku-5-5", {"effort": "low"})
    assert quote in titled.last and "Reply 1." in titled.last

    # A follow-up sends the whole transcript, the first message exactly as before (so it is read
    # from the cache), and the same system prompt.
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "And then?"})
    follow = api.chats()[-1]
    assert follow.turns == [*first.turns, ("assistant", "Reply 1."), ("user", "And then?")]
    assert _clean(follow.body["messages"][0]["content"][-1]) == _clean(b["messages"][0]["content"][-1])
    assert follow.body["messages"][0]["content"][:-1] == b["messages"][0]["content"][:-1] and follow.body["system"] == b["system"]
    assert sum("cache_control" in x for m in follow.body["messages"] for x in m["content"]) == 1
    assert [m["role"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["user", "assistant", "user", "assistant"]

    # A second chat on the chapter has the same prefix: its first turn reads the chapter from the cache.
    c2 = client.post("/api/chats", json={"unit_id": unit["id"], "title": "Second"}).json()
    ev = stream(client, f"/api/chats/{c2['id']}/messages", {"text": "Hello"})
    assert "title" not in kinds(ev)  # named by the page: kept
    assert api.chats()[-1].body["system"] == b["system"]

    # Metered: one row a request, without its text, priced from the usage the API reported, with
    # its request id and its cache writes split by duration.
    rows = db.all("SELECT * FROM llm_calls WHERE role IN ('chat', 'titler') ORDER BY id")
    assert [r["role"] for r in rows] == ["chat", "titler", "chat", "chat"] and all(r["response"] is None for r in rows)
    assert [r["cost_usd"] for r in rows] == pytest.approx([pricing.turn_cost(r["model"], u) for r, u in zip(rows, api.usages, strict=True)])
    meta = [jload(r["usage"]) for r in rows]
    assert [m["request_id"] for m in meta] == ["req_1", "req_2", "req_3", "req_4"] and all(m["api"] == "messages" and m["priced"] == "tokens" for m in meta)
    assert meta[0]["cache_creation"]["ephemeral_1h_input_tokens"] > 1000 and rows[0]["cache_read_tokens"] == 0
    assert rows[2]["cache_read_tokens"] > meta[0]["cache_creation"]["ephemeral_1h_input_tokens"]  # the chapter and the first exchange
    assert rows[3]["cache_read_tokens"] >= meta[0]["cache_creation"]["ephemeral_1h_input_tokens"] and meta[3]["cache_creation"]["ephemeral_1h_input_tokens"] == 0
    assert rows[3]["cost_usd"] < rows[0]["cost_usd"] / 2
    assert [x["id"] for x in client.get("/api/chats", params={"book_id": book_id}).json()["chats"]] == [c2["id"], c["id"]]


async def test_regenerate_and_edit_send_the_transcript_cut_before_the_reply(book):
    client, db, _book_id, _ch2, unit, api = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "One"})
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Two"})
    msgs = client.get(f"/api/chats/{c['id']}").json()["messages"]

    # Regenerate the second reply: the transcript up to "Two", its old reply gone.
    ev = stream(client, f"/api/chats/{c['id']}/messages/{msgs[3]['id']}/regenerate")
    assert api.chats()[-1].turns == [("user", "One"), ("assistant", "Reply 1."), ("user", "Two")]
    assert [m["text"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["One", "Reply 1.", "Two", "Reply 3."]
    assert msgs[3]["text"] == "Reply 2." and ev[-2]["type"] == "done"

    # Edit the first message: everything after it goes.
    stream(client, f"/api/chats/{c['id']}/messages/{msgs[0]['id']}/edit", {"text": "One, again"})
    assert api.chats()[-1].turns == [("user", "One, again")]
    assert [m["text"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["One, again", "Reply 4."]
    # Only replies regenerate, only one's own messages are edited.
    assert client.post(f"/api/chats/{c['id']}/messages/{msgs[0]['id']}/regenerate").status_code in (404, 422)


async def test_an_imported_chat_simply_continues(book):
    client, db, book_id, ch2, unit, api = book
    import pymupdf

    _i, text = first_text(unit)
    cid = db.insert("chats", book_id=book_id, chapter_id=ch2, title="From Study Reader", source_ref="study-reader:chat:9", created_at="t", updated_at="t")
    m1 = db.insert("messages", chat_id=cid, role="user", text="Why this formula?", source_ref="study-reader:message:1", created_at="t")
    db.insert("passages", message_id=m1, book_id=book_id, kind="text", quote=text[:50], page=3, created_at="t")
    media = config_mod.get_settings().home / "media"
    media.mkdir(exist_ok=True)
    (media / "snip.png").write_bytes(pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 4, 4), False).tobytes("png"))
    db.insert("passages", message_id=m1, book_id=book_id, kind="image", image="snip.png", page=4, created_at="t")
    db.insert("messages", chat_id=cid, role="assistant", text="Because of symmetry.", source_ref="study-reader:message:2", created_at="t")
    c = client.get(f"/api/chats/{cid}").json()
    assert c["imported"] and [m["role"] for m in c["messages"]] == ["user", "assistant"]

    ev = stream(client, f"/api/chats/{cid}/messages", {"text": "And the converse?"})
    assert "title" not in kinds(ev)  # it has its title
    sent = api.chats()[-1]
    assert sent.turns == [
        ("user", f"Selected passage from page 3:\n<passage>\n{text[:50]}\n</passage>\nA picture I cut from the book from page 4:\nWhy this formula?"),
        ("assistant", "Because of symmetry."),
        ("user", "And the converse?"),
    ]  # fmt: skip
    image = next(x for x in sent.body["messages"][0]["content"] if x["type"] == "image")
    assert image["source"]["media_type"] == "image/png" and image["source"]["data"]
    assert [jload(r["context"]) for r in db.all("SELECT context FROM messages WHERE chat_id = ? AND id <= ?", [cid, m1])] == [None]  # nothing rewritten
    stream(client, f"/api/chats/{cid}/messages", {"text": "Thanks"})
    assert api.chats()[-1].turns[:3] == sent.turns


async def test_chats_with_no_chapter_or_no_book(book):
    client, db, book_id, _ch2, _unit, api = book
    # A card with a book but no page: the book's base (contents and concept map).
    deck_cards = quiz_cards(db, book_id)
    db.run("UPDATE cards SET page = NULL WHERE id = ?", [deck_cards[0]])
    c = client.post("/api/chats", json={"card_id": deck_cards[0]}).json()
    assert (c["book_id"], c["chapter_id"], c["context"]) == (book_id, None, "book")
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hint?", "question": {"card_id": deck_cards[0], "answered": False}})
    system = api.chats()[-1].body["system"]
    assert len(system) == 2 and "<book_map>" in system[1]["text"] and "<chapter>" not in system[1]["text"]
    # A card of no book: the instructions alone, still the cached prefix.
    loose = quiz_cards(db, None, deck="Loose")[0]
    c = client.post("/api/chats", json={"card_id": loose}).json()
    assert c["context"] == "none"
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hint?", "question": {"card_id": loose, "answered": False}})
    sent = api.chats()[-1]
    assert sent.body["system"] == [{"type": "text", "text": chat.SYSTEM_PROMPT, "cache_control": {"type": "ephemeral", "ttl": "1h"}}]
    assert "How many legs?" in sent.last


# ---------------------------------------------------------------------- which base a chat has


def units_of(db, chapter_id: int) -> list:
    return db.all("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord", [chapter_id])


def paras(db, unit_id: int) -> list[str]:
    """The paragraphs of a section no stop holds back."""
    unit = db.one("SELECT * FROM reader_units WHERE id = ?", [unit_id])
    held = {i for (u, i) in chat.held_back(db, unit["chapter_id"]) if u == unit_id}
    return [b["md"] for b in jload(unit["blocks"], []) if b["type"] == "para" and len(b["md"]) > 40 and b["i"] not in held]


def add_section(db, chapter_id: int, title: str = "A further section", n: int = 2) -> dict:
    """A further section of the chapter (the fixture's chapter 2 is laid out as one), laid out as
    the chapter job writes one, with n paragraphs of its own and no stops."""
    ch = db.one("SELECT book_id, page_end FROM chapters WHERE id = ?", [chapter_id])
    words = "words this section alone holds, about conditioning and what is known " * 2
    blocks = [{"i": 0, "type": "heading", "level": 2, "md": title, "page": ch["page_end"]}] + [
        {"i": k, "type": "para", "md": f"{title}, paragraph {k}: {words.strip()}.", "page": ch["page_end"]} for k in range(1, n + 1)
    ]  # fmt: skip
    uid = db.insert(
        "reader_units", book_id=ch["book_id"], chapter_id=chapter_id, ord=db.val("SELECT MAX(ord) FROM reader_units WHERE chapter_id = ?", [chapter_id]) + 1,
        title=title, blocks=json.dumps(blocks), status="ready", n_words=40, created_at="t",
    )  # fmt: skip
    return db.one("SELECT * FROM reader_units WHERE id = ?", [uid])


def not_reached(db, unit_id: int) -> None:
    """Make a section one ahead of the reading: still plain text, never opened or read."""
    db.run("UPDATE reader_units SET status = 'text', opened_at = NULL, read_at = NULL WHERE id = ?", [unit_id])


def system_of(sent) -> str:
    return sent.body["system"][1]["text"]


def chat_rows(db) -> list:
    return db.all("SELECT * FROM llm_calls WHERE role = 'chat' ORDER BY id")


def rewrite_a_concept(db, chapter_id: int, words: str) -> None:
    """Change what a base written now would say (the concept map), as a later build may."""
    db.run("UPDATE nodes SET description = ? WHERE id = (SELECT id FROM nodes WHERE chapter_id = ? AND status = 'active' ORDER BY ord, id LIMIT 1)", [words, chapter_id])


async def test_a_base_holds_only_what_the_learner_could_read(book):
    client, db, book_id, ch2, unit, _api = book
    stop = predict_stop(db, unit)
    held = [block_md(unit, i) for i in range(stop["after_block"] + 1, stop["reveal_to"] + 1)]
    ahead = add_section(db, ch2)
    units = units_of(db, ch2)
    assert len(units) >= 2 and ahead["id"] != unit["id"] and paras(db, ahead["id"])
    # Laid out: in, its held-back passages marked.
    base = chat.base_text(db, book_id, ch2)[0]
    assert chat.NOT_REACHED not in base and chat.HELD_BACK in base and not any(h in base for h in held)
    assert all(p in base for p in paras(db, ahead["id"]))
    # Still plain text and not reached (its stops, and what they hold back, not written yet): out.
    not_reached(db, ahead["id"])
    base = chat.base_text(db, book_id, ch2)[0]
    assert chat.NOT_REACHED in base and not any(p in base for p in paras(db, ahead["id"]))
    assert f'<section title="{ahead["title"]}">' in base and first_text(unit)[1] in base
    # Opened, or read: in.
    client.get(f"/api/reader/units/{ahead['id']}")
    assert all(p in chat.base_text(db, book_id, ch2)[0] for p in paras(db, ahead["id"]))
    not_reached(db, ahead["id"])
    db.run("UPDATE reader_units SET read_at = 't' WHERE id = ?", [ahead["id"]])
    assert all(p in chat.base_text(db, book_id, ch2)[0] for p in paras(db, ahead["id"]))
    # A chapter with nothing reached shares nothing of its text: the book's base serves.
    for u in units:
        not_reached(db, u["id"])
    assert chat.chapter_text(db, ch2) is None and chat.base_text(db, book_id, ch2)[1] is None
    # A Read-only book holds nothing back: its bases have the whole text, sent as they are.
    assert client.put(f"/api/books/{book_id}/mode", json={"mode": "read"}).status_code == 200
    whole = chat.base_text(db, book_id, ch2)[0]
    assert chat.NOT_REACHED not in whole and chat.HELD_BACK not in whole
    assert all(h in whole for h in held) and all(p in whole for p in paras(db, ahead["id"]))
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hi", "unit_id": unit["id"]})
    assert system_of(_api.chats()[-1]) == whole


async def test_a_chat_keeps_its_base_and_new_chats_share_the_latest(book):
    """A chat keeps the base it started with, byte for byte, stored once; a chat started within
    the hour on the same chapter shares it, so its first turn reads the chapter from the cache."""
    client, db, book_id, ch2, unit, api = book
    c1 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "One", "unit_id": unit["id"]})
    first = system_of(api.chats()[-1])
    assert first == chat.base_text(db, book_id, ch2)[0]
    stored = db.all("SELECT * FROM chat_base_texts")
    assert [(r["book_id"], r["chapter_id"], r["text"]) for r in stored] == [(book_id, ch2, first)]
    assert db.val("SELECT base_id FROM chats WHERE id = ?", [c1["id"]]) == stored[0]["id"]

    # What a base written now would hold changes; the chat's does not.
    rewrite_a_concept(db, ch2, "Rewritten after the chat began.")
    assert chat.base_text(db, book_id, ch2)[0] != first
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "Two", "unit_id": unit["id"]})
    assert system_of(api.chats()[-1]) == first

    # A second chat on the chapter shares it: its first turn writes nothing to the cache an hour long.
    c2 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "Three", "unit_id": unit["id"]})
    assert system_of(api.chats()[-1]) == first and db.val("SELECT COUNT(*) FROM chat_base_texts") == 1
    last = chat_rows(db)[-1]
    assert jload(last["usage"])["cache_creation"]["ephemeral_1h_input_tokens"] == 0 and last["cache_read_tokens"] > len(first) // 8
    # So does a chat from a card on the chapter (no section to come from).
    card = quiz_cards(db, book_id)[0]
    db.run("UPDATE cards SET page = (SELECT page_start - 1 FROM chapters WHERE id = ?) WHERE id = ?", [ch2, card])
    c3 = client.post("/api/chats", json={"card_id": card}).json()
    assert c3["chapter_id"] == ch2
    stream(client, f"/api/chats/{c3['id']}/messages", {"text": "Hint?", "question": {"card_id": card, "answered": False}})
    assert system_of(api.chats()[-1]) == first


def reached_chars(db, chapter_id: int, base: str) -> tuple[int, int]:
    """What was reached since a base (characters, as it would be sent), and its chapter text."""
    row = db.one("SELECT * FROM chat_base_texts WHERE text = ?", [base])
    return sum(len(chat.section_text(db, u)) for u in chat.reached_since(db, chapter_id, row)), chat._chapter_chars(base)


async def test_a_new_chat_takes_the_warm_base_with_what_was_reached_since(book):
    """Reading moves past the latest base: a new chat still shares it (no new cache write an
    hour long), and its first message carries every section reached since, in reading order, as
    the learner sees them; a section still not reached stays out. Continued chats are as before."""
    client, db, book_id, ch2, unit, api = book
    two, three, four = (add_section(db, ch2, t, n=1) for t in ("Section two", "Section three", "Section four"))
    for u in (two, three, four):
        not_reached(db, u["id"])
    c1 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "One", "unit_id": unit["id"]})
    b1 = system_of(api.chats()[-1])
    assert b1.count(chat.NOT_REACHED) == 3

    # Coming from a section not reached (a page that sends one anyway): nothing of it.
    c2 = client.post("/api/chats", json={"unit_id": two["id"]}).json()
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "Two", "unit_id": two["id"]})
    assert system_of(api.chats()[-1]) == b1 and "<sections>" not in api.chats()[-1].everything

    # The learner reads on through sections two and three, and starts a chat in three.
    for u in (two, three):
        client.get(f"/api/reader/units/{u['id']}")
    extra, size = reached_chars(db, ch2, b1)
    assert 0 < extra <= chat.BASE_REWRITE_SHARE * size  # under the share: the base serves
    c3 = client.post("/api/chats", json={"unit_id": three["id"]}).json()
    stream(client, f"/api/chats/{c3['id']}/messages", {"text": "Three", "unit_id": three["id"]})
    sent = api.chats()[-1]
    assert system_of(sent) == b1 and db.val("SELECT COUNT(*) FROM chat_base_texts") == 1
    usage = jload(chat_rows(db)[-1]["usage"])
    assert usage["cache_creation"]["ephemeral_1h_input_tokens"] == 0 and chat_rows(db)[-1]["cache_read_tokens"] > len(b1) // 8
    p2, p3 = paras(db, two["id"])[0], paras(db, three["id"])[0]
    assert "<sections>" in sent.last and sent.last.index(p2) < sent.last.index(p3)  # both, in reading order
    assert not any(p in sent.everything for p in paras(db, four["id"]))
    assert jload(db.val("SELECT context FROM messages WHERE chat_id = ? AND role = 'user'", [c3["id"]]))["sections"] == [two["id"], three["id"]]
    # Once: the next turn has them only in the transcript.
    stream(client, f"/api/chats/{c3['id']}/messages", {"text": "Next", "unit_id": three["id"]})
    again = api.chats()[-1]
    assert "<sections>" not in again.last and again.everything.count(p2) == 1 and again.everything.count(p3) == 1
    # A second new chat, from a section the base has, shares it too, and gets the same.
    c4 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c4['id']}/messages", {"text": "Four", "unit_id": unit["id"]})
    sent = api.chats()[-1]
    assert system_of(sent) == b1 and db.val("SELECT COUNT(*) FROM chat_base_texts") == 1
    assert sent.last.index(p2) < sent.last.index(p3)
    # A chat that had begun gets only the section it is continued from.
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "Five", "unit_id": three["id"]})
    sent = api.chats()[-1]
    assert system_of(sent) == b1 and p3 in sent.last and p2 not in sent.everything


async def test_a_new_base_when_much_was_reached_since_or_the_latest_idles(book):
    client, db, book_id, ch2, unit, api = book
    long = add_section(db, ch2, "A long section", n=12)
    not_reached(db, long["id"])
    c1 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "One", "unit_id": unit["id"]})
    b1 = system_of(api.chats()[-1])
    assert chat.NOT_REACHED in b1 and not any(p in b1 for p in paras(db, long["id"]))

    # Reading moves past it by more than half its chapter text: a new chat gets a new base.
    client.get(f"/api/reader/units/{long['id']}")
    extra, size = reached_chars(db, ch2, b1)
    assert extra > chat.BASE_REWRITE_SHARE * size
    c2 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "Two", "unit_id": unit["id"]})
    sent = api.chats()[-1]
    b2 = system_of(sent)
    assert b2 != b1 and chat.NOT_REACHED not in b2 and all(p in b2 for p in paras(db, long["id"])) and "<sections>" not in sent.last
    assert jload(chat_rows(db)[-1]["usage"])["cache_creation"]["ephemeral_1h_input_tokens"] > 0
    # New chats share that one; the older chat keeps its own.
    c3 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c3['id']}/messages", {"text": "Three", "unit_id": unit["id"]})
    assert system_of(api.chats()[-1]) == b2
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "Four"})
    assert system_of(api.chats()[-1]) == b1
    assert db.val("SELECT COUNT(*) FROM chat_base_texts") == 2

    # Idle: within the hour of its last use the latest serves, whatever a new one would say...
    rewrite_a_concept(db, ch2, "Rewritten while the base was warm.")
    util.shift_clock(timedelta(minutes=59))
    c4 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c4['id']}/messages", {"text": "Five", "unit_id": unit["id"]})
    assert system_of(api.chats()[-1]) == b2  # and this turn used it: an hour from now
    util.shift_clock(timedelta(minutes=59))
    c5 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c5['id']}/messages", {"text": "Six", "unit_id": unit["id"]})
    assert system_of(api.chats()[-1]) == b2
    # ...unused for over an hour, its cache has expired: the next new chat gets a base written now.
    util.shift_clock(timedelta(minutes=61))
    c6 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c6['id']}/messages", {"text": "Seven", "unit_id": unit["id"]})
    b3 = system_of(api.chats()[-1])
    assert b3 != b2 and "Rewritten while the base was warm." in b3 and b3 == chat.base_text(db, book_id, ch2)[0]
    # A base no chat holds any more goes when a new one is written.
    for c in (c1, c2, c3, c4, c5):
        assert client.delete(f"/api/chats/{c['id']}").status_code == 200
    util.shift_clock(timedelta(minutes=61))
    rewrite_a_concept(db, ch2, "Rewritten once more.")
    c7 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c7['id']}/messages", {"text": "Eight", "unit_id": unit["id"]})
    assert [r["text"] for r in db.all("SELECT text FROM chat_base_texts ORDER BY id")] == [b3, system_of(api.chats()[-1])]


async def test_a_section_reached_later_goes_with_a_turn_once(book, monkeypatch):
    """A section a chat is continued from that its base lacks goes with that turn, once, as the
    learner sees it (held-back passages still marked); the base never changes. So with a new
    chat's first message when it shares a base written before the section was reached."""
    client, db, book_id, ch2, unit, api = book
    stop = predict_stop(db, unit)
    held = block_md(unit, stop["after_block"] + 1)
    start = add_section(db, ch2)
    not_reached(db, unit["id"])  # the section with the stop is ahead of the chats, as if it came after
    c1 = client.post("/api/chats", json={"unit_id": start["id"]}).json()
    c2 = client.post("/api/chats", json={"unit_id": start["id"]}).json()
    for c in (c1, c2):
        stream(client, f"/api/chats/{c['id']}/messages", {"text": "Before", "unit_id": start["id"]})
    base = system_of(api.chats()[-1])
    visible = paras(db, unit["id"])
    assert chat.NOT_REACHED in base and visible and not any(p in base for p in visible)

    # The learner opens it and asks from there: the section goes with that message.
    client.get(f"/api/reader/units/{unit['id']}")
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "Here now", "unit_id": unit["id"]})
    sent = api.chats()[-1]
    assert system_of(sent) == base and "<sections>" in sent.last and all(p in sent.last for p in visible)
    assert chat.HELD_BACK in sent.last and held not in sent.everything
    # Once: the next turn has it only in the transcript, sent again byte for byte.
    stream(client, f"/api/chats/{c1['id']}/messages", {"text": "And?", "unit_id": unit["id"]})
    again = api.chats()[-1]
    assert "<sections>" not in again.last and again.everything.count(visible[0]) == 1
    assert [_clean(x) for x in again.body["messages"][2]["content"]] == [_clean(x) for x in sent.body["messages"][2]["content"]]
    # Regenerating that reply sends it with that message again (the conversation's first to have it).
    msgs = client.get(f"/api/chats/{c1['id']}").json()["messages"]
    stream(client, f"/api/chats/{c1['id']}/messages/{msgs[3]['id']}/regenerate")
    assert "<sections>" in api.chats()[-1].last and all(p in api.chats()[-1].last for p in visible)
    # A passage quoted from it does the same, without the open section.
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "", "passages": [passage(unit, visible[0][:60])]})
    sent = api.chats()[-1]
    assert system_of(sent) == base and "<sections>" in sent.last and all(p in sent.last for p in visible)
    # Its held-back passage, once unlocked, goes with the next turn once, as any unlocked one does.
    assert client.post(f"/api/reader/items/{stop['item_id']}/answer", json={"unknown": True}).status_code == 200
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "After", "unit_id": unit["id"]})
    last = api.chats()[-1]
    assert "<unlocked>" in last.last and held in last.last and "<sections>" not in last.last and last.everything.count(held) == 1
    assert system_of(last) == base

    # A new chat sharing the base (here past the share, raised so it does): the section goes with
    # its first message, its held-back passage still marked, though now unlocked (that goes on its
    # own); a section still not reached does not go at all.
    later = add_section(db, ch2, "Not reached yet")
    not_reached(db, later["id"])
    monkeypatch.setattr(chat, "BASE_REWRITE_SHARE", 100.0)
    c3 = client.post("/api/chats", json={"unit_id": start["id"]}).json()
    stream(client, f"/api/chats/{c3['id']}/messages", {"text": "New", "unit_id": start["id"]})
    sent = api.chats()[-1]
    assert system_of(sent) == base and "<sections>" in sent.last and all(p in sent.last for p in visible)
    section = sent.last[sent.last.index("<sections>") : sent.last.index("</sections>")]
    assert chat.HELD_BACK in section and held not in section and "<unlocked>" in sent.last and sent.last.count(held) == 1
    assert not any(p in sent.everything for p in paras(db, later["id"]))


# ---------------------------------------------------------------------- what a turn may carry


async def test_a_held_back_passage_reaches_the_chat_only_once_unlocked_and_once(book):
    client, db, _book_id, _ch2, unit, api = book
    stop = predict_stop(db, unit)
    held = block_md(unit, stop["after_block"] + 1)
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Before"})
    assert all(held not in r.everything for r in api.requests)

    assert client.post(f"/api/reader/items/{stop['item_id']}/answer", json={"unknown": True}).status_code == 200
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "After"})
    assert "<unlocked>" in api.chats()[-1].last and held in api.chats()[-1].last
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Again"})
    again = api.chats()[-1]
    assert held not in again.last and again.everything.count(held) == 1  # in the transcript, with "After"
    # Regenerating "After" sends it again with that message (it is the conversation's first to have it).
    msgs = client.get(f"/api/chats/{c['id']}").json()["messages"]
    stream(client, f"/api/chats/{c['id']}/messages/{msgs[3]['id']}/regenerate")
    assert held in api.chats()[-1].last
    # A chat started afterwards gets it with its first message (the base never has it).
    c2 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "New"})
    assert held in api.chats()[-1].last and held not in text_of(api.chats()[-1].body["system"])


async def test_a_problems_answer_reaches_the_chat_only_after_an_attempt(book):
    client, db, _book_id, _ch2, _unit, api = book
    row = db.one("SELECT * FROM items WHERE role = 'variant' AND status = 'verified' AND kind = 'numeric' AND sealed = 0 LIMIT 1")
    p = jload(row["payload"], {})
    solution = p.get("solution_md") or p.get("why_md")
    assert solution
    c = client.post("/api/chats", json={"item_id": row["id"]}).json()
    assert c["item_id"] == row["id"] and c["chapter_id"] == row["chapter_id"]
    q = {"item_id": row["id"], "answered": True}  # the page claims an answer: the server checks
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Help", "question": q})
    before = api.chats()[-1].last
    assert p["question_md"].strip()[:40] in before and solution not in before and "\nAnswer:" not in before and "haven't answered it yet" in before

    r = client.post(f"/api/items/{row['id']}/answer", json={"text": "0.01234", "confidence": 2})
    assert r.status_code == 200, r.text
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": {"item_id": row["id"], "answered": False}})
    assert solution not in api.chats()[-1].last  # shown again, not answered in this showing
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": q})
    after = api.chats()[-1]
    assert solution in after.last and "\nAnswer: " in after.last and "I answered 0.01234 (wrong)" in after.last
    # The first message is sent as it was, its question unanswered then: the transcript is not rewritten.
    assert after.turns[0] == api.chats()[0].turns[0] and solution not in after.turns[0][1]
    # The message keeps which question went with it, for the page's chip.
    assert client.get(f"/api/chats/{c['id']}").json()["messages"][0]["question"] == q


async def test_a_cards_answer_reaches_the_chat_only_after_it_is_answered(book):
    from margin.cards import store, variants

    client, db, book_id, _ch2, _unit, api = book
    card = quiz_cards(db, book_id)[0]  # "How many legs?", Seven, "Page 1 says seven."
    shown = client.get("/api/cards/practice/next", params={"card": card}).json()["card"]
    c = client.post("/api/chats", json={"card_id": card}).json()
    q = {"card_id": card, "answered": True, "version": shown["version"]}
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Help", "question": q})
    before = api.chats()[-1].last
    assert "How many legs?" in before and "- Seven" in before and "Page 1 says seven" not in before and "Answer:" not in before
    r = client.post(f"/api/cards/{card}/answer", json={"response": {"choice": 0}, "confidence": 2, "version": shown["version"]})
    assert r.status_code == 200
    # Answering wrote the card's next version, which practice shows next time; the chat describes
    # the version answered, never the new one (its answer is not the learner's to know yet).
    new = variants.shown(store.card(db, card))
    assert variants.is_varied(store.card(db, card)) and new["explanation"] not in before
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": q})
    after = api.chats()[-1].last
    assert "Answer: Seven" in after and "Page 1 says seven" in after and "I answered: Six (wrong)" in after and new["explanation"] not in after
    assert client.get(f"/api/chats/{c['id']}").json()["messages"][-2]["question"] == q
    # A page that names no version: once answered, the card as written.
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Again?", "question": {"card_id": card, "answered": True}})
    assert "Page 1 says seven" in api.chats()[-1].last and new["explanation"] not in api.chats()[-1].last


async def test_unseen_test_and_placement_questions_cannot_be_discussed(book):
    client, db, _book_id, _ch2, _unit, api = book
    row = db.one("SELECT * FROM items WHERE role = 'variant' AND status = 'verified' LIMIT 1")
    db.run("UPDATE items SET sealed = 1 WHERE id = ?", [row["id"]])
    assert client.post("/api/chats", json={"item_id": row["id"]}).status_code == 403
    c = client.post("/api/chats", json={}).json()
    r = client.post(f"/api/chats/{c['id']}/messages", json={"text": "Help", "question": {"item_id": row["id"]}})
    assert r.status_code == 403 and not api.requests
    assert db.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [c["id"]]) == 0
    db.run("UPDATE items SET sealed = 0, role = 'diagnostic' WHERE id = ?", [row["id"]])
    assert client.post("/api/chats", json={"item_id": row["id"]}).status_code == 403


async def test_asking_about_a_figure(book):
    client, db, _book_id, _ch2, unit, api = book
    stop = predict_stop(db, unit)
    blocks = jload(unit["blocks"], [])
    hidden_i, shown_i = stop["after_block"] + 1, first_text(unit)[0]
    for b in blocks:  # one held-back block and one shown block become figures: the shown one cut from page 1
        if b["i"] in (hidden_i, shown_i):
            b.update(type="figure", label=f"Figure {b['i']}", md="A tree of outcomes.")
        if b["i"] == shown_i:
            b["figure"] = {"page": 1, "clip": [50, 50, 300, 200]}
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [json.dumps(blocks), unit["id"]])
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    r = client.post(f"/api/chats/{c['id']}/messages", json={"passages": [{"kind": "figure", "unit_id": unit["id"], "block": hidden_i}]})
    assert r.status_code == 403
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"passages": [{"kind": "figure", "unit_id": unit["id"], "block": shown_i}]})
    assert ev[0]["message"]["passages"][0] | {"kind": "figure", "quote": f"Figure {shown_i}"} == ev[0]["message"]["passages"][0]
    assert ev[0]["message"]["passages"][0]["image_url"] == f"/api/reader/units/{unit['id']}/figures/{shown_i}"
    sent = api.chats()[-1]
    assert f"The figure I mean: Figure {shown_i}" in sent.last and "(its picture follows)" in sent.last and "A tree of outcomes." in sent.last
    image = [x for x in sent.body["messages"][-1]["content"] if x["type"] == "image"]
    assert len(image) == 1 and image[0]["source"]["media_type"] == "image/png" and len(image[0]["source"]["data"]) > 100
    assert client.get(f"/api/chats/{c['id']}").json()["title"] == api.title
    # The figure goes again, the same, with the transcript.
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "More?"})
    assert [x for x in api.chats()[-1].body["messages"][0]["content"] if x["type"] == "image"] == image


# ---------------------------------------------------------------------- stop, errors, throwaway


async def test_stop_keeps_what_arrived_and_it_stays_in_the_transcript(book):
    client, db, _book_id, _ch2, unit, api = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    api.hold = threading.Event()
    api.script = ["A long answer that goes on"]
    seen: list[dict] = []

    def on(ev):
        if ev["type"] == "delta" and len([e for e in seen if e["type"] == "delta"]) == 0:
            assert client.get(f"/api/chats/{c['id']}").json()["streaming"]
            assert client.get(f"/api/chats/{c['id']}").json()["reply"] == {"text": "A"}
            assert client.post(f"/api/chats/{c['id']}/messages", json={"text": "x"}).status_code == 409
            assert client.post(f"/api/chats/{c['id']}/stop").json() == {"stopped": True}
        seen.append(ev)

    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Tell me everything"}, on=on)
    assert kinds(ev) == ["user", "delta", "stopped", "end"]
    stopped = ev[-2]["message"]
    assert stopped["stopped"] and stopped["text"] == "A"
    # Metered from what message_start reported, the output estimated from what arrived.
    row = db.one("SELECT * FROM llm_calls WHERE role = 'chat' ORDER BY id DESC LIMIT 1")
    meta = jload(row["usage"])
    assert (meta["cut_off"], meta["output_estimated"], meta["request_id"]) == ("stopped", True, "req_1")
    assert row["cache_write_tokens"] > 1000 and row["output_tokens"] >= 1 and row["cost_usd"] > 0
    assert stream(client, f"/api/chats/{c['id']}/stream", method="GET")[-1]["type"] == "end"
    api.hold = None
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Go on"})
    sent = api.chats()[-1]
    assert sent.turns == [("user", "Tell me everything"), ("assistant", "A"), ("user", f"{chat.STOPPED_NOTE}\nGo on")]
    assert client.post(f"/api/chats/{c['id']}/stop").json() == {"stopped": False}


ERRORS = {
    "auth": Fail(401, "authentication_error", "invalid x-api-key"),
    "credits": Fail(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."),
    "billing": Fail(402, "billing_error", "Payment required."),
    "spend_cap": Fail(429, "rate_limit_error", "Monthly spend limit reached.", details={"error_code": "enforced_spend_limit_reached"}),
    "rate_limit": Fail(429, "rate_limit_error", "Too many requests.", headers={"retry-after": "30"}),
    "overloaded": Fail(529, "overloaded_error", "Overloaded"),
    "server": Fail(500, "api_error", "Internal server error"),
    "mid_stream": Fail(200, "overloaded_error", "Overloaded", mid_stream=True),
    "connection": Fail(connect=True),
    "model": Fail(404, "not_found_error", "model: claude-opus-9"),
    "refusal": Refuse(partial="Here is how"),
}
SAYS = {
    "auth": ("auth", "did not accept the API key"),
    "credits": ("credits", "API credits that come with the Claude plan are spent"),
    "billing": ("credits", "no credit left"),
    "spend_cap": ("spend_cap", "monthly spend limit"),
    "rate_limit": ("rate_limit", "limiting how many requests"),
    "overloaded": ("overloaded", "overloaded or had an error"),
    "server": ("overloaded", "overloaded or had an error"),
    "mid_stream": ("overloaded", "overloaded or had an error"),
    "connection": ("connection", "could not reach Claude's API"),
    "model": ("model", "not available to the API key's organization"),
    "refusal": ("refusal", "Claude declined to answer this"),
}


@pytest.mark.parametrize("case", list(ERRORS))
async def test_each_error_is_said_in_the_chat(book, case):
    client, db, _book_id, _ch2, unit, api = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    api.script = [ERRORS[case]]
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hello"})
    err = next(e for e in ev if e["type"] == "error")
    reason, words = SAYS[case]
    assert err["reason"] == reason and words in err["message"]["text"] and err["message"]["role"] == "error", err
    assert (err["resets_at"] is not None) == (case == "rate_limit")
    if case == "credits":
        assert "Your credit balance is too low" in err["message"]["text"]
    assert [m["role"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["user", "error"]
    # Metered when the request got as far as being billed: a refusal, or an error after the reply began.
    metered = db.all("SELECT usage FROM llm_calls WHERE role = 'chat'")
    assert len(metered) == (1 if case in ("refusal", "mid_stream") else 0)
    # "Try again" asks again, with the transcript as it was (the error is not part of it).
    ev = stream(client, f"/api/chats/{c['id']}/messages/{err['message']['id']}/regenerate")
    assert ev[-2]["type"] in ("done", "title") and api.chats()[-1].turns == [("user", "Hello")]
    assert [m["role"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["user", "assistant"]


async def test_without_an_api_key_chats_say_where_to_put_one(book, monkeypatch):
    client, db, _book_id, _ch2, unit, api = book
    s = config_mod.get_settings()
    config_mod.store_api_key(s, None)
    assert client.get("/api/chats/usage").json()["has_key"] is False
    health = {x["name"]: x for x in client.get("/api/health").json()["checks"]}
    assert not health["chats"]["ok"] and "Settings, on the Claude tab" in health["chats"]["detail"]
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hello"})
    err = next(e for e in ev if e["type"] == "error")
    assert err["reason"] == "key" and "Chats need an API key" in err["message"]["text"] and "Settings, on the Claude tab" in err["message"]["text"]
    assert not api.requests

    # A key pasted on the Settings page in subscription mode: chats use it; builds keep the plan.
    r = client.put("/api/config", json={"api_key": KEY})
    assert r.status_code == 200 and r.json()["fields"]["auth.mode"]["value"] == "subscription"
    stream(client, f"/api/chats/{c['id']}/messages/{err['message']['id']}/regenerate")
    assert api.requests[-1].headers["x-api-key"] == KEY
    u = client.get("/api/chats/usage").json()
    assert (u["has_key"], u["key_source"]) == (True, "stored")


async def test_the_key_never_reaches_claude_code_in_subscription_mode(book, monkeypatch):
    client, db, _book_id, _ch2, unit, api = book
    import os

    env_key = "sk-ant-api03-env-" + "e" * 30
    config_mod.store_api_key(config_mod.get_settings(), None)
    monkeypatch.setenv("ANTHROPIC_API_KEY", env_key)
    builds = llm_mod.AgentSDKLLM()  # subscription mode: the environment's key is taken away from Claude Code
    assert "ANTHROPIC_API_KEY" not in os.environ and builds._env == {}
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hello"})
    assert api.requests[-1].headers["x-api-key"] == env_key  # chats still have it, passed to the client
    assert "ANTHROPIC_API_KEY" not in os.environ and builds._env == {}
    health = {x["name"]: x for x in client.get("/api/health").json()["checks"]}
    assert health["chats"]["ok"] and "ANTHROPIC_API_KEY" in health["chats"]["detail"] and "kept from them" in health["auth"]["detail"]


async def test_the_monthly_limit_refuses_a_new_message_before_any_request(book):
    from margin import util
    from margin.api.learn import user_settings

    client, db, _book_id, _ch2, unit, api = book
    assert client.put("/api/settings", json={"timezone": "Pacific/Auckland"}).status_code == 200
    assert user_settings()["timezone"] == "Pacific/Auckland"
    # 20:00 on 31 December in London is already 1 January in Auckland: a new month there.
    now = datetime(2026, 12, 31, 20, 0, tzinfo=timezone.utc)
    util.shift_clock(now - datetime.now(timezone.utc))
    start, end = chat.month_bounds()
    assert start == datetime(2026, 12, 31, 11, 0, tzinfo=timezone.utc) and end == datetime(2027, 1, 31, 11, 0, tzinfo=timezone.utc)

    def spent(cost: float, ts: str, api_row: bool = True, role: str = "chat") -> None:
        usage = json.dumps({"api": "messages"} if api_row else {"turns": 1})
        db.run("INSERT INTO llm_calls (key, role, model, cost_usd, duration_ms, usage, ts) VALUES (?, ?, 'claude-opus-5-5', ?, 1, ?, ?)", [f"x{ts}{cost}{role}", role, cost, usage, ts])

    spent(30.0, "2026-12-31T10:59:00+00:00")  # last month, in Auckland
    spent(30.0, "2026-12-31T12:00:00+00:00", api_row=False)  # a Claude Code chat: on the plan, not the key
    spent(45.0, "2026-12-31T12:00:00+00:00")
    spent(5.5, "2026-12-31T13:00:00+00:00", role="titler")
    u = client.get("/api/chats/usage").json()
    assert (u["spent_usd"], u["limit_usd"], u["over"], u["resets_at"]) == (50.5, 50.0, True, "2027-01-31T11:00:00+00:00")
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hello"})
    err = next(e for e in ev if e["type"] == "error")
    assert err["reason"] == "limit" and err["resets_at"].startswith("2027-01-31T11:00")
    text = err["message"]["text"]
    assert "$50.50" in text and "$50.00" in text and "1 February" in text and "Settings, on the Claude tab" in text
    assert not api.requests and "!" not in text
    health = {x["name"]: x for x in client.get("/api/health").json()["checks"]}
    assert "reached" in health["chats"]["detail"]

    # Raised in Settings: the message goes, and the chat is named again as usual.
    assert client.put("/api/config", json={"values": {"chat.monthly_usd": 80}}).json()["fields"]["chat.monthly_usd"]["value"] == 80
    ev = stream(client, f"/api/chats/{c['id']}/messages/{err['message']['id']}/regenerate")
    assert ev[-3]["type"] == "done" and ev[-2]["type"] == "title"
    assert client.put("/api/config", json={"values": {"chat.monthly_usd": -1}}).status_code == 422


async def test_a_throwaway_chat_is_not_kept_unless_saved(book):
    client, db, book_id, _ch2, unit, api = book
    c = client.post("/api/chats", json={"unit_id": unit["id"], "throwaway": True}).json()
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Quick one"})
    assert "title" not in kinds(ev) and not [r for r in api.requests if r.titling]  # not named while throwaway
    assert client.get("/api/chats", params={"book_id": book_id}).json()["chats"] == []
    saved = client.patch(f"/api/chats/{c['id']}", json={"throwaway": False}).json()
    assert not saved["throwaway"] and saved["title"] == api.title
    assert [x["id"] for x in client.get("/api/chats").json()["chats"]] == [c["id"]]

    # Left without saving: deleted.
    t = client.post("/api/chats", json={"unit_id": unit["id"], "throwaway": True}).json()
    stream(client, f"/api/chats/{t['id']}/messages", {"text": "Gone soon"})
    assert client.delete(f"/api/chats/{t['id']}").json() == {"deleted": True}
    assert client.get(f"/api/chats/{t['id']}").status_code == 404
    # One a stopped server left behind is dropped when it starts.
    db.insert("chats", book_id=book_id, title="Left", throwaway=1, created_at="t", updated_at="t")
    assert await chat.ChatService().drop_throwaway(db) == 1
    assert db.val("SELECT COUNT(*) FROM chats WHERE throwaway = 1") == 0


async def test_rename_and_delete(book):
    client, db, _book_id, _ch2, unit, api = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    assert client.patch(f"/api/chats/{c['id']}", json={"title": "  My   chat "}).json()["title"] == "My chat"
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hi"})
    assert "title" not in kinds(ev)  # renamed before its first reply: the titler is not asked
    assert client.patch(f"/api/chats/{c['id']}", json={"title": ""}).status_code == 422
    assert client.delete(f"/api/chats/{c['id']}").json() == {"deleted": True}
    assert db.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [c["id"]]) == 0


# ---------------------------------------------------------------------- the chat lane


async def test_chats_have_their_own_small_lane(env, api, monkeypatch):
    """With every build slot taken by calls still running, a chat's reply still comes; and no more
    than CHAT_LANE chat requests are in flight at once."""
    s, _db_, _script = env
    s.concurrency = 1
    config_mod.store_api_key(s, KEY)
    builds_llm = llm_mod.AgentSDKLLM()
    release = asyncio.Event()

    def query(*, prompt, options):
        from claude_agent_sdk import ResultMessage

        async def slow():
            await release.wait()
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="b", total_cost_usd=0.0, usage={}, result="built")

        return slow()

    import claude_agent_sdk

    monkeypatch.setattr(claude_agent_sdk, "query", query)
    chats = llm_mod.ChatAPI(make_client=api.client)
    builds = [asyncio.create_task(builds_llm.text("smith", "sys", f"build {k}", use_cache=False)) for k in range(3)]
    await asyncio.sleep(0.05)

    def ask(k: int):
        return chats.stream(role="chat", model="claude-opus-5-5", effort="medium", system=[{"type": "text", "text": "s"}], messages=[{"role": "user", "content": [{"type": "text", "text": f"hi {k}"}]}], max_tokens=100)

    reply = await asyncio.wait_for(ask(0), timeout=5)
    assert reply.text == "Reply 1." and reply.request_id == "req_1" and not any(b.done() for b in builds)
    api.hold = threading.Event()
    many = [asyncio.create_task(ask(k)) for k in range(1, 6)]
    await asyncio.sleep(0.2)
    assert api.flying == llm_mod.CHAT_LANE == 3
    api.hold.set()
    assert len(await asyncio.gather(*many)) == 5 and api.most_flying == 3
    release.set()
    assert await asyncio.gather(*builds) == ["built"] * 3
    config_mod._ENV_KEY.clear()


# ---------------------------------------------------------------------- notes and highlights


async def test_notes_in_reading_order_unplaced_apart_and_exported(book):
    client, db, book_id, _ch2, unit, _sdk = book
    i, text = first_text(unit)
    paras = [b for b in jload(unit["blocks"], []) if b["type"] == "para" and b["i"] > i and b["i"] not in chat.hidden_now(db, unit["id"])]
    later = paras[0]["md"]
    n2 = client.post("/api/notes", json={"unit_id": unit["id"], "quote": later[:40], "body": "Second"}).json()
    n1 = client.post("/api/notes", json={"unit_id": unit["id"], "quote": text[:40], "body": "First, with $x^2$"}).json()
    lost = client.post("/api/notes", json={"unit_id": unit["id"], "quote": "words that are nowhere in this book at all", "page": 9, "body": "Lost"}).json()
    assert n1["unit_id"] == unit["id"] and n1["start_block"] == i and lost["unit_id"] is None
    got = client.get(f"/api/books/{book_id}/notes").json()
    assert [n["id"] for n in got["notes"]] == [n1["id"], n2["id"]] and [n["id"] for n in got["unplaced"]] == [lost["id"]]
    assert got["notes"][0]["chapter_title"] and got["notes"][0]["unit_title"] == unit["title"]
    assert client.patch(f"/api/notes/{n2['id']}", json={"body": "Second, edited"}).json()["body"] == "Second, edited"

    r = client.get(f"/api/books/{book_id}/notes/export")
    assert r.headers["content-type"].startswith("text/markdown") and "attachment" in r.headers["content-disposition"]
    md = r.text
    assert md.startswith("# Notes on ") and md.index("First, with $x^2$") < md.index("Second, edited") < md.index("## Not placed in the text") < md.index("Lost")
    assert f"> {' '.join(text[:40].split())}" in md

    # The unit's highlights: notes, and the passages chats asked about (each with its chat).
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "?", "passages": [passage(unit, later[:50])]})
    marks = client.get(f"/api/reader/units/{unit['id']}/marks").json()
    assert [n["id"] for n in marks["notes"]] == [n1["id"], n2["id"]]
    assert [(p["chat_id"], p["start_block"]) for p in marks["passages"]] == [(c["id"], paras[0]["i"])]
    assert client.delete(f"/api/notes/{n1['id']}").json() == {"deleted": True}
    assert len(client.get(f"/api/books/{book_id}/notes").json()["notes"]) == 1
    assert client.post("/api/notes", json={"unit_id": unit["id"], "quote": "a"}).status_code == 422


async def test_misprint_notes_show_only_where_the_learner_can_read(book):
    """A misprint the transcriber suspected becomes a note on its quote, written once; it is shown
    only placed, in a section reached, on no block a stop still holds back, and it is not reading."""
    from margin import notes
    from margin.learner import ahead

    client, db, book_id, _ch2, unit, _api = book
    i, text = first_text(unit)
    hidden = chat.hidden_now(db, unit["id"])
    held = next(b for b in jload(unit["blocks"], []) if b["i"] in hidden and len(b["md"]) > 40)
    page = unit["page_start"]
    before = ahead.last_read_at(db, book_id)
    typo = {"quote": text[:60], "note": "Probably $(dQ/dp)(p/Q)$."}
    added = notes.flag_typos(db, book_id, page, [typo, {"quote": held["md"][:60], "note": "Held."}, {"quote": "words that are nowhere in this book at all", "note": "Lost."}])
    assert added == 3 and notes.flag_typos(db, book_id, page, [typo]) == 0
    assert ahead.last_read_at(db, book_id) == before

    got = client.get(f"/api/books/{book_id}/notes").json()
    assert [n["body"] for n in got["notes"]] == [f"{notes.TYPO_LABEL} Probably $(dQ/dp)(p/Q)$."] and got["unplaced"] == []
    assert got["notes"][0]["start_block"] == i
    assert [n["body"] for n in client.get(f"/api/reader/units/{unit['id']}/marks").json()["notes"]] == [got["notes"][0]["body"]]

    db.run("UPDATE reader_units SET status = 'text', opened_at = NULL, read_at = NULL WHERE id = ?", [unit["id"]])
    assert client.get(f"/api/books/{book_id}/notes").json()["notes"] == []
    assert client.get(f"/api/reader/units/{unit['id']}/marks").json()["notes"] == []
