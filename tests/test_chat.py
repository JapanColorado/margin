"""Chats (chat.py, api/chat.py) and notes (notes.py), run through the real AgentSDKLLM against a
stand-in Claude Agent SDK that keeps sessions in memory: forks, resumes, branching at a reply,
replay when a session is gone, what each turn sends (nothing of an answer before an attempt),
Stop, throwaway chats, the chat lane, metering."""

from __future__ import annotations

import asyncio
import json
import shutil
import sqlite3
import subprocess
import threading
import uuid
from dataclasses import dataclass, field

import pytest
from claude_agent_sdk import AssistantMessage, RateLimitEvent, ResultMessage, StreamEvent, TextBlock

from margin import chat
from margin import config as config_mod
from margin import db as db_mod
from margin import llm as llm_mod
from margin import pricing
from margin.db import DB
from margin.util import jload
from tests.cards_util import quiz_cards


# ---------------------------------------------------------------------- the stand-in SDK


@dataclass
class Call:
    kind: str  # chat | text (a one-shot call through _query, e.g. the titler)
    resume: str | None
    fork: bool
    resume_at: str | None
    cwd: str
    content: list = field(default_factory=list)
    session_id: str = ""

    @property
    def text(self) -> str:
        return "\n".join(b.get("text", "") for b in self.content if b.get("type") == "text")


class FakeSDK:
    """Claude Code as far as chats see it: sessions are lists of entries with uuids; a fork copies
    its source (up to resume_at); a resume continues it; replies stream in a few pieces."""

    def __init__(self):
        self.sessions: dict[str, tuple[str, list[dict]]] = {}  # id -> (directory, entries)
        self.calls: list[Call] = []
        self.replies: list[str] = []  # scripted chat replies, in order; then "Reply n."
        self.title = "Conditioning on what is known"
        self.hold: threading.Event | None = None  # set: a chat reply waits after its first piece until it is set
        self.limit = False  # the next chat call hits the usage limit
        self.deleted: list[str] = []
        self.n = 0
        # Claude Code's running cost per session: a resume or a fork starts from the total of the
        # session it resumes, as the CLI restores it, so total_cost_usd includes the turns before.
        self.totals: dict[str, float] = {}
        self.turn_costs: list[float] = []  # each chat turn's own cost, in order

    def chats(self) -> list[Call]:
        return [c for c in self.calls if c.kind == "chat"]

    def get_session_info(self, session_id, directory=None):
        s = self.sessions.get(session_id)
        return {"session_id": session_id} if s is not None and (directory is None or s[0] == directory) else None

    def delete_session(self, session_id, directory=None):
        self.deleted.append(session_id)
        self.sessions.pop(session_id, None)

    def query(self, *, prompt, options):
        return self._chat(prompt, options) if options.include_partial_messages else self._text(prompt, options)

    async def _text(self, prompt, options):
        self.calls.append(Call("text", None, False, None, str(options.cwd), [{"type": "text", "text": prompt}]))
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="t", total_cost_usd=0.001, usage={}, result=self.title)

    async def _chat(self, prompt, options):
        msgs = [m async for m in prompt]
        content = msgs[0]["message"]["content"]
        cwd = str(options.cwd)
        call = Call("chat", options.resume, bool(options.fork_session), options.resume_session_at, cwd, content)
        self.calls.append(call)
        if self.limit:
            self.limit = False
            yield RateLimitEvent(rate_limit_info=_Limit(), uuid="x", session_id="x")
            yield ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1, is_error=True, num_turns=1, session_id="x", result="Claude AI usage limit reached")
            return
        entries: list[dict] = []
        if options.resume:
            if options.resume not in self.sessions:
                yield ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1, is_error=True, num_turns=0, session_id="x", result="No conversation found")
                return
            entries = list(self.sessions[options.resume][1])
            if options.resume_session_at:
                k = next(i for i, e in enumerate(entries) if e["uuid"] == options.resume_session_at)
                entries = entries[: k + 1]
        sid = str(uuid.uuid4()) if (not options.resume or options.fork_session) else options.resume
        call.session_id = sid
        self.n += 1
        reply = self.replies.pop(0) if self.replies else ("Ready." if "Reply with just: Ready." in call.text else f"Reply {self.n}.")
        entries.append({"uuid": str(uuid.uuid4()), "role": "user", "text": call.text})
        self.sessions[sid] = (cwd, entries)  # the CLI writes the user's turn first
        words = reply.split(" ")
        for k, w in enumerate(words):
            piece = w if k == 0 else " " + w
            yield StreamEvent(uuid="e", session_id=sid, event={"type": "content_block_delta", "delta": {"type": "text_delta", "text": piece}})
            if self.hold is not None:
                while not self.hold.is_set():
                    await asyncio.sleep(0.01)
        a = str(uuid.uuid4())
        entries.append({"uuid": a, "role": "assistant", "text": reply})
        yield AssistantMessage(content=[TextBlock(text=reply)], model="m", uuid=a)
        # The turn's own usage: a fresh session writes the prompt to the cache, a resumed one reads it.
        usage = {"input_tokens": 4, "output_tokens": 10 * len(words)}
        usage |= {"cache_read_input_tokens": 0, "cache_creation_input_tokens": 50_000} if not options.resume else {"cache_read_input_tokens": 50_000 + 200 * len(entries), "cache_creation_input_tokens": 300}
        own = pricing.turn_cost(options.model, usage) or 0.0
        self.turn_costs.append(own)
        self.totals[sid] = (self.totals.get(options.resume, 0.0) if options.resume else 0.0) + own
        yield ResultMessage(
            subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id=sid, total_cost_usd=self.totals[sid],
            usage=usage, result=reply,
        )  # fmt: skip

    def history(self, sid: str) -> list[dict]:
        return self.sessions[sid][1]


@dataclass
class _Limit:
    status: str = "rejected"
    resets_at: int = 1_900_000_000


@pytest.fixture
def sdk(monkeypatch):
    import claude_agent_sdk

    fake = FakeSDK()
    monkeypatch.setattr(claude_agent_sdk, "query", fake.query)
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", fake.get_session_info)
    monkeypatch.setattr(claude_agent_sdk, "delete_session", fake.delete_session)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    return fake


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
def book(built_home, sdk, tmp_path, monkeypatch):
    """A copy of the built book, with chats answered by the stand-in SDK through the real
    AgentSDKLLM. Yields (client, db, book_id, chapter 2 id, the first unit of chapter 2, sdk)."""
    from fastapi.testclient import TestClient

    from margin import util
    from margin.api.app import create_app

    book_id, ch2, built = built_home
    shutil.copytree(built, tmp_path / "home")
    monkeypatch.setenv("MARGIN_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("MARGIN_AUTH_MODE", raising=False)
    _fresh_settings()
    db_mod.set_db(None)
    db = db_mod.get_db()
    llm_mod.set_llm(llm_mod.AgentSDKLLM())
    unit = db.one("SELECT * FROM reader_units WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])
    try:
        with TestClient(create_app()) as client:
            yield client, db, book_id, ch2, unit, sdk
    finally:
        util.shift_clock(None)
        llm_mod.set_llm(None)
        db_mod.set_db(None)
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


def test_a_database_made_before_chats_keeps_its_rows(tmp_path):
    """A database made by the schema before live chats (imported chats in it) opens, gains the new
    columns and table, and keeps every row."""
    old = subprocess.run(["git", "show", "d0d1544:src/margin/schema.sql"], capture_output=True, text=True, check=True).stdout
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
    assert d.val("SELECT COUNT(*) FROM chat_bases") == 0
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
    client, db, book_id, ch2, unit, _sdk = book
    stop = predict_stop(db, unit)
    held = [block_md(unit, i) for i in range(stop["after_block"] + 1, stop["reveal_to"] + 1)]
    prompt, chapter_id = chat.base_prompt(db, book_id, ch2)
    assert chapter_id == ch2 and "<chapter>" in prompt and "[[page " in prompt and chat.HELD_BACK in prompt
    assert first_text(unit)[1] in prompt
    assert held and not any(h in prompt for h in held)
    # The concept map in brief: every chapter, the chapter's own concepts with their descriptions.
    node = db.one("SELECT name, description FROM nodes WHERE chapter_id = ? AND status = 'active' LIMIT 1", [ch2])
    assert node["name"] in prompt and " ".join(node["description"].split()) in prompt
    # Answering the question does not change the base (so no base ever holds a held-back passage).
    assert client.post(f"/api/reader/items/{stop['item_id']}/answer", json={"unknown": True}).status_code == 200
    assert chat.base_prompt(db, book_id, ch2)[0] == prompt
    # A chat with no chapter has the book's base: contents and concepts only.
    small, none = chat.base_prompt(db, book_id, None)
    assert none is None and "<chapter>" not in small and node["name"] in small


# ---------------------------------------------------------------------- sessions


async def test_a_new_chat_forks_the_chapters_base_and_follow_ups_resume_it(book):
    client, db, book_id, ch2, unit, sdk = book
    _i, text = first_text(unit)
    quote = text[:60]
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    assert (c["book_id"], c["chapter_id"], c["context"], c["title"]) == (book_id, ch2, "chapter", "New chat")

    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "", "passages": [passage(unit, quote)]})
    assert kinds(ev) == ["user", "status", "status", "delta", "done", "title", "end"]
    assert ev[0]["message"]["text"] == chat.DEFAULT_MESSAGE and ev[0]["message"]["passages"][0]["quote"] == quote
    assert ev[0]["message"]["passages"][0]["unit_id"] == unit["id"] and ev[0]["message"]["passages"][0]["start_block"] is not None
    prime, first = sdk.chats()
    assert prime.resume is None and "<chapter>" in prime.text and prime.cwd.endswith(f"sessions/book-{book_id}")
    assert (first.resume, first.fork, first.resume_at) == (prime.session_id, True, None)
    assert first.content[0]["text"] == chat.READER_INSTRUCTIONS and quote in first.text and "<transcript>" not in first.text
    assert ev[-3]["message"]["text"] == "Reply 2." and ev[-2]["title"] == sdk.title
    assert db.val("SELECT COUNT(*) FROM chat_bases WHERE chapter_id = ?", [ch2]) == 1

    # A follow-up resumes the chat's own session; the instructions travel again.
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "And then?"})
    follow = sdk.chats()[-1]
    assert (follow.resume, follow.fork) == (first.session_id, False) and follow.content[0]["text"] == chat.READER_INSTRUCTIONS
    assert [m["role"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["user", "assistant", "user", "assistant"]

    # A second chat on the chapter forks the same base: nothing is primed again.
    c2 = client.post("/api/chats", json={"unit_id": unit["id"], "title": "Second"}).json()
    ev = stream(client, f"/api/chats/{c2['id']}/messages", {"text": "Hello"})
    assert "status" not in kinds(ev) and "title" not in kinds(ev)  # named by the page: kept
    assert sdk.chats()[-1].resume == prime.session_id and sdk.chats()[-1].fork

    # Metered: every chat turn and the title, without their text; each turn at its own cost,
    # though Claude Code's total for a resumed or forked session includes the turns before it.
    rows = db.all("SELECT role, response, cost_usd, input_tokens, usage FROM llm_calls WHERE role IN ('chat', 'titler') ORDER BY id")
    assert [r["role"] for r in rows] == ["chat", "chat", "titler", "chat", "chat"]
    turns = [r for r in rows if r["role"] == "chat"]
    assert all(r["response"] is None for r in turns)
    assert [r["cost_usd"] for r in turns] == pytest.approx(sdk.turn_costs) and all(c > 0 for c in sdk.turn_costs)
    assert [jload(r["usage"])["sdk_total_usd"] for r in turns] == pytest.approx(
        [sdk.turn_costs[0], sum(sdk.turn_costs[:2]), sum(sdk.turn_costs[:3]), sdk.turn_costs[0] + sdk.turn_costs[3]]
    )  # cumulative along each lineage: base, its fork, the fork resumed; the second chat forked from the base
    assert sum(r["cost_usd"] for r in turns[:3]) == pytest.approx(sdk.totals[first.session_id])
    assert [x["id"] for x in client.get("/api/chats", params={"book_id": book_id}).json()["chats"]] == [c2["id"], c["id"]]


async def test_regenerate_and_edit_branch_at_the_reply_before(book):
    client, db, _book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "One"})
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Two"})
    msgs = client.get(f"/api/chats/{c['id']}").json()["messages"]
    first_reply = db.one("SELECT * FROM messages WHERE id = ?", [msgs[1]["id"]])

    # Regenerate the second reply: forked at the first reply, so "Two"'s old reply drops out.
    ev = stream(client, f"/api/chats/{c['id']}/messages/{msgs[3]['id']}/regenerate")
    call = sdk.chats()[-1]
    assert (call.resume, call.fork, call.resume_at) == (first_reply["session_id"], True, first_reply["session_uuid"])
    assert call.text.endswith("Two") and "<transcript>" not in call.text
    assert [e["text"] for e in sdk.history(call.session_id) if e["role"] == "assistant"][-2:] == ["Reply 2.", ev[-2]["message"]["text"]]
    after = client.get(f"/api/chats/{c['id']}").json()["messages"]
    assert [m["text"] for m in after] == ["One", "Reply 2.", "Two", "Reply 4."] and msgs[3]["text"] == "Reply 3."
    assert db.val("SELECT session_id FROM chats WHERE id = ?", [c["id"]]) == call.session_id

    # Edit the first message: back to the base, and everything after it goes.
    base = db.val("SELECT session_id FROM chat_bases")
    stream(client, f"/api/chats/{c['id']}/messages/{msgs[0]['id']}/edit", {"text": "One, again"})
    call = sdk.chats()[-1]
    assert (call.resume, call.fork, call.resume_at) == (base, True, None) and call.text.endswith("One, again")
    assert [m["text"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["One, again", f"Reply {sdk.n}."]
    # Only replies regenerate, only one's own messages are edited.
    assert client.post(f"/api/chats/{c['id']}/messages/{msgs[0]['id']}/regenerate").status_code in (404, 422)


async def test_a_chat_whose_session_is_gone_replays_its_transcript(book):
    client, db, _book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "What is conditioning?"})
    own = db.val("SELECT session_id FROM chats WHERE id = ?", [c["id"]])
    sdk.sessions.pop(own)  # pruned by Claude Code after cleanupPeriodDays
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Say more"})
    call = sdk.chats()[-1]
    base = db.val("SELECT session_id FROM chat_bases")
    assert (call.resume, call.fork) == (base, True)
    assert "<transcript>" in call.text and "Me: What is conditioning?" in call.text and "You: Reply 2." in call.text
    assert call.text.index("<transcript>") < call.text.index("Say more")


async def test_an_imported_chats_first_message_replays_it_and_it_continues_live(book):
    client, db, book_id, ch2, unit, sdk = book
    _i, text = first_text(unit)
    cid = db.insert("chats", book_id=book_id, chapter_id=ch2, title="From Study Reader", source_ref="study-reader:chat:9", created_at="t", updated_at="t")
    m1 = db.insert("messages", chat_id=cid, role="user", text="Why this formula?", source_ref="study-reader:message:1", created_at="t")
    db.insert("passages", message_id=m1, book_id=book_id, kind="text", quote=text[:50], page=3, created_at="t")
    db.insert("messages", chat_id=cid, role="assistant", text="Because of symmetry.", source_ref="study-reader:message:2", created_at="t")
    c = client.get(f"/api/chats/{cid}").json()
    assert c["imported"] and [m["role"] for m in c["messages"]] == ["user", "assistant"]

    ev = stream(client, f"/api/chats/{cid}/messages", {"text": "And the converse?"})
    assert "title" not in kinds(ev)  # it has its title
    call = sdk.chats()[-1]
    assert call.fork and call.resume == db.val("SELECT session_id FROM chat_bases WHERE chapter_id = ?", [ch2])
    assert f"Me: [the passage on page 3: «{' '.join(text[:50].split())}»] Why this formula?" in call.text and "You: Because of symmetry." in call.text
    # From then on it is a live chat: the next message resumes its own session.
    stream(client, f"/api/chats/{cid}/messages", {"text": "Thanks"})
    assert sdk.chats()[-1].resume == call.session_id and "<transcript>" not in sdk.chats()[-1].text


async def test_chats_with_no_chapter_or_no_book(book):
    client, db, book_id, _ch2, _unit, sdk = book
    # A card with a book but no page: the book's base (contents and concept map).
    deck_cards = quiz_cards(db, book_id)
    db.run("UPDATE cards SET page = NULL WHERE id = ?", [deck_cards[0]])
    c = client.post("/api/chats", json={"card_id": deck_cards[0]}).json()
    assert (c["book_id"], c["chapter_id"], c["context"]) == (book_id, None, "book")
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hint?", "question": {"card_id": deck_cards[0], "answered": False}})
    prime = sdk.chats()[-2]
    assert "<book_map>" in prime.text and "<chapter>" not in prime.text
    # A card of no book: no base, a fresh session in the cards folder.
    loose = quiz_cards(db, None, deck="Loose")[0]
    c = client.post("/api/chats", json={"card_id": loose}).json()
    assert c["context"] == "none"
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hint?", "question": {"card_id": loose, "answered": False}})
    call = sdk.chats()[-1]
    assert call.resume is None and call.cwd.endswith("sessions/cards") and "How many legs?" in call.text


# ---------------------------------------------------------------------- what a turn may carry


async def test_a_held_back_passage_reaches_the_chat_only_once_unlocked_and_once(book):
    client, db, _book_id, _ch2, unit, sdk = book
    stop = predict_stop(db, unit)
    held = block_md(unit, stop["after_block"] + 1)
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Before"})
    assert all(held not in call.text for call in sdk.chats())

    item = db.one("SELECT id FROM items WHERE id = ?", [stop["item_id"]])
    assert client.post(f"/api/reader/items/{item['id']}/answer", json={"unknown": True}).status_code == 200
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "After"})
    assert "<unlocked>" in sdk.chats()[-1].text and held in sdk.chats()[-1].text
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Again"})
    assert held not in sdk.chats()[-1].text  # the session has it
    # A chat started afterwards gets it with its first message (the base never has it).
    c2 = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c2['id']}/messages", {"text": "New"})
    assert held in sdk.chats()[-1].text


async def test_a_problems_answer_reaches_the_chat_only_after_an_attempt(book):
    client, db, _book_id, _ch2, _unit, sdk = book
    row = db.one("SELECT * FROM items WHERE role = 'variant' AND status = 'verified' AND kind = 'numeric' AND sealed = 0 LIMIT 1")
    p = jload(row["payload"], {})
    solution = p.get("solution_md") or p.get("why_md")
    assert solution
    c = client.post("/api/chats", json={"item_id": row["id"]}).json()
    assert c["item_id"] == row["id"] and c["chapter_id"] == row["chapter_id"]
    q = {"item_id": row["id"], "answered": True}  # the page claims an answer: the server checks
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Help", "question": q})
    before = sdk.chats()[-1].text
    assert p["question_md"].strip()[:40] in before and solution not in before and "\nAnswer:" not in before and "haven't answered it yet" in before

    r = client.post(f"/api/items/{row['id']}/answer", json={"text": "0.01234", "confidence": 2})
    assert r.status_code == 200, r.text
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": {"item_id": row["id"], "answered": False}})
    assert solution not in sdk.chats()[-1].text  # shown again, not answered in this showing
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": q})
    after = sdk.chats()[-1].text
    assert solution in after and "\nAnswer: " in after and "I answered 0.01234 (wrong)" in after
    # The message keeps which question went with it, for the page's chip.
    assert client.get(f"/api/chats/{c['id']}").json()["messages"][0]["question"] == q


async def test_a_cards_answer_reaches_the_chat_only_after_it_is_answered(book):
    client, db, book_id, _ch2, _unit, sdk = book
    card = quiz_cards(db, book_id)[0]  # "How many legs?", Seven, "Page 1 says seven."
    c = client.post("/api/chats", json={"card_id": card}).json()
    q = {"card_id": card, "answered": True}
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Help", "question": q})
    before = sdk.chats()[-1].text
    assert "How many legs?" in before and "- Seven" in before and "Page 1 says seven" not in before and "Answer:" not in before
    assert client.post(f"/api/cards/{card}/answer", json={"response": {"choice": 0}, "confidence": 2}).status_code == 200
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Why?", "question": q})
    after = sdk.chats()[-1].text
    assert "Answer: Seven" in after and "Page 1 says seven" in after and "I answered: Six (wrong)" in after


async def test_unseen_test_and_placement_questions_cannot_be_discussed(book):
    client, db, _book_id, _ch2, _unit, sdk = book
    row = db.one("SELECT * FROM items WHERE role = 'variant' AND status = 'verified' LIMIT 1")
    db.run("UPDATE items SET sealed = 1 WHERE id = ?", [row["id"]])
    assert client.post("/api/chats", json={"item_id": row["id"]}).status_code == 403
    c = client.post("/api/chats", json={}).json()
    r = client.post(f"/api/chats/{c['id']}/messages", json={"text": "Help", "question": {"item_id": row["id"]}})
    assert r.status_code == 403 and not sdk.chats()
    assert db.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [c["id"]]) == 0
    db.run("UPDATE items SET sealed = 0, role = 'diagnostic' WHERE id = ?", [row["id"]])
    assert client.post("/api/chats", json={"item_id": row["id"]}).status_code == 403


async def test_asking_about_a_figure(book):
    client, db, _book_id, _ch2, unit, sdk = book
    stop = predict_stop(db, unit)
    blocks = jload(unit["blocks"], [])
    hidden_i, shown_i = stop["after_block"] + 1, first_text(unit)[0]
    for b in blocks:  # make one held-back block and one shown block figures, described in words
        if b["i"] in (hidden_i, shown_i):
            b.update(type="figure", label=f"Figure {b['i']}", md="A tree of outcomes.")
    db.run("UPDATE reader_units SET blocks = ? WHERE id = ?", [json.dumps(blocks), unit["id"]])
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    r = client.post(f"/api/chats/{c['id']}/messages", json={"passages": [{"kind": "figure", "unit_id": unit["id"], "block": hidden_i}]})
    assert r.status_code == 403
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"passages": [{"kind": "figure", "unit_id": unit["id"], "block": shown_i}]})
    assert ev[0]["message"]["passages"][0] | {"kind": "figure", "quote": f"Figure {shown_i}"} == ev[0]["message"]["passages"][0]
    assert ev[0]["message"]["passages"][0]["image_url"] == f"/api/reader/units/{unit['id']}/figures/{shown_i}"
    assert f"The figure I mean: Figure {shown_i}" in sdk.chats()[-1].text and "A tree of outcomes." in sdk.chats()[-1].text
    assert client.get(f"/api/chats/{c['id']}").json()["title"] == sdk.title


# ---------------------------------------------------------------------- stop, errors, throwaway


async def test_stop_keeps_what_arrived_and_the_next_message_says_so(book):
    client, db, _book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Warm up"})  # the base is primed
    sdk.hold = threading.Event()
    sdk.replies = ["A long answer that goes on"]
    seen: list[dict] = []

    def on(ev):
        if ev["type"] == "delta" and len([e for e in seen if e["type"] == "delta"]) == 0:
            assert client.get(f"/api/chats/{c['id']}").json()["streaming"]
            assert client.post(f"/api/chats/{c['id']}/messages", json={"text": "x"}).status_code == 409
            assert client.post(f"/api/chats/{c['id']}/stop").json() == {"stopped": True}
        seen.append(ev)

    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Tell me everything"}, on=on)
    assert kinds(ev) == ["user", "delta", "stopped", "end"]
    stopped = ev[-2]["message"]
    assert stopped["stopped"] and stopped["text"] == "A"
    assert db.val("SELECT usage FROM llm_calls WHERE role = 'chat' ORDER BY id DESC LIMIT 1") == json.dumps({"stopped": True, "priced": "tokens"})
    assert stream(client, f"/api/chats/{c['id']}/stream", method="GET")[-1]["type"] == "end"
    sdk.hold = None
    stream(client, f"/api/chats/{c['id']}/messages", {"text": "Go on"})
    call = sdk.chats()[-1]
    assert "<stopped_reply>\nA\n</stopped_reply>" in call.text and "Tell me everything" in call.text
    assert client.post(f"/api/chats/{c['id']}/stop").json() == {"stopped": False}


async def test_a_usage_limit_is_said_in_the_chat(book):
    client, db, _book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={}).json()
    sdk.limit = True
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hello"})
    err = next(e for e in ev if e["type"] == "error")
    assert err["message"]["role"] == "error" and "usage limit" in err["message"]["text"] and err["resets_at"]
    # Regenerate after an error asks again.
    ev = stream(client, f"/api/chats/{c['id']}/messages/{err['message']['id']}/regenerate")
    assert ev[-2]["type"] in ("done", "title") and [m["role"] for m in client.get(f"/api/chats/{c['id']}").json()["messages"]] == ["user", "assistant"]


async def test_a_throwaway_chat_is_not_kept_unless_saved(book):
    client, db, book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={"unit_id": unit["id"], "throwaway": True}).json()
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Quick one"})
    assert "title" not in kinds(ev) and not [x for x in sdk.calls if x.kind == "text"]  # not named while throwaway
    assert client.get("/api/chats", params={"book_id": book_id}).json()["chats"] == []
    saved = client.patch(f"/api/chats/{c['id']}", json={"throwaway": False}).json()
    assert not saved["throwaway"] and saved["title"] == sdk.title
    assert [x["id"] for x in client.get("/api/chats").json()["chats"]] == [c["id"]]

    # Left without saving: deleted, with its session (never the base's).
    t = client.post("/api/chats", json={"unit_id": unit["id"], "throwaway": True}).json()
    stream(client, f"/api/chats/{t['id']}/messages", {"text": "Gone soon"})
    own = db.val("SELECT session_id FROM chats WHERE id = ?", [t["id"]])
    assert client.delete(f"/api/chats/{t['id']}").json() == {"deleted": True}
    base = db.val("SELECT session_id FROM chat_bases")
    assert own in sdk.deleted and base not in sdk.deleted and base in sdk.sessions
    assert client.get(f"/api/chats/{t['id']}").status_code == 404
    # One a stopped server left behind is dropped when it starts.
    db.insert("chats", book_id=book_id, title="Left", throwaway=1, created_at="t", updated_at="t")
    assert await chat.ChatService().drop_throwaway(db) == 1
    assert db.val("SELECT COUNT(*) FROM chats WHERE throwaway = 1") == 0


async def test_rename_and_delete(book):
    client, db, _book_id, _ch2, unit, sdk = book
    c = client.post("/api/chats", json={"unit_id": unit["id"]}).json()
    assert client.patch(f"/api/chats/{c['id']}", json={"title": "  My   chat "}).json()["title"] == "My chat"
    ev = stream(client, f"/api/chats/{c['id']}/messages", {"text": "Hi"})
    assert "title" not in kinds(ev)  # renamed before its first reply: the titler is not asked
    assert client.patch(f"/api/chats/{c['id']}", json={"title": ""}).status_code == 422
    assert client.delete(f"/api/chats/{c['id']}").json() == {"deleted": True}
    assert db.val("SELECT COUNT(*) FROM messages WHERE chat_id = ?", [c["id"]]) == 0


# ---------------------------------------------------------------------- the chat lane


async def test_a_chat_does_not_wait_behind_a_build(env, sdk, monkeypatch):
    """With every build slot taken by calls still running, a chat's reply still comes."""
    s, _db_, _script = env
    s.concurrency = 1
    llm = llm_mod.AgentSDKLLM()
    release = asyncio.Event()
    original = sdk.query

    def query(*, prompt, options):
        if options.include_partial_messages:
            return original(prompt=prompt, options=options)

        async def slow():
            await release.wait()
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="b", total_cost_usd=0.0, usage={}, result="built")

        return slow()

    import claude_agent_sdk

    monkeypatch.setattr(claude_agent_sdk, "query", query)
    builds = [asyncio.create_task(llm.text("smith", "sys", f"build {k}", use_cache=False)) for k in range(3)]
    await asyncio.sleep(0.05)
    turn = await asyncio.wait_for(llm.chat(model="m", effort="low", system="s", content=[{"type": "text", "text": "hi"}], cwd=s.home / "sessions" / "x"), timeout=5)
    assert turn.text == "Reply 1." and not any(b.done() for b in builds)
    release.set()
    assert await asyncio.gather(*builds) == ["built"] * 3
    assert llm_mod.CHAT_LANE == 2 and llm._lane("chat") is llm._lane("titler") is llm._sem_chat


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
