"""The only place Margin talks to Claude.

Calls go through the Claude Agent SDK so that, on your own machine, they can draw on the
Claude plan you are signed in to (auth mode "subscription"), or on a Console API key
(auth mode "api_key"). Switching is one switch on the Settings page, or one line of
config; see config.py.

Every call is:
  * tool-less and settings-less (no built-in tools, no user/project settings, no MCP),
  * structured (JSON schema) unless plain text is asked for,
  * cached by a hash of its full input, so re-running or resuming a job costs nothing,
  * metered (list-price-equivalent cost and tokens land in the llm_calls table).

Chats (chat.py) are the one exception to the first three: `chat()` is one streamed, free-text turn
of a Claude Code session that is kept on disk (so it can be resumed or forked), never cached by
hash, but metered like every other call.

Calls wait in one of three lanes, so that what the learner waits for never queues behind a build:
builds and background work share `limits.concurrency` processes; grading and the apprentice have
their own three (INTERACTIVE_ROLES); chats have their own CHAT_LANE (CHAT_ROLES).
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import os
import shutil
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

from . import pricing
from .config import Settings, api_key, get_settings, stash_env_api_key
from .db import DB, get_db
from .util import fix_strings, now_iso, sha

log = logging.getLogger("margin.llm")


INTERACTIVE_ROLES = {"grader", "examiner", "apprentice"}  # answered while the learner waits
CHAT_ROLES = {"chat", "titler"}  # the chat lane: a reply, a chapter being primed, a chat's title
# Claude Code processes the chat lane may run at once (each one 200-400 MB). Two lets a title or a
# second chat go on beside a reply; a third waits its turn.
CHAT_LANE = 2


class LLMError(RuntimeError):
    """The model call failed for a reason retrying won't fix."""


class RateLimited(LLMError):
    """The plan's usage window (or the API rate limit) is exhausted."""

    def __init__(self, message: str, resets_at: datetime | None = None):
        super().__init__(message)
        self.resets_at = resets_at


class BudgetExceeded(LLMError):
    """A job passed limits.max_job_usd."""


@dataclass
class ChatTurn:
    """One turn of a chat's Claude Code session (LLM.chat)."""

    session_id: str
    text: str
    # The reply's last transcript entry: resuming there (resume_at, with fork) drops what came after.
    message_uuid: str | None = None


@dataclass
class Doc:
    """A binary attachment: a PDF (pages go to the model as text + image) or an image."""

    data: bytes
    media_type: str = "application/pdf"


class LLM:
    """Interface. `structured` returns the parsed JSON object; `text` returns a string."""

    async def structured(
        self,
        role: str,
        system: str,
        prompt: str,
        schema: dict,
        *,
        job_id: int | None = None,
        docs: list[Doc] | None = None,
        use_cache: bool = True,
        salt: str = "",
    ) -> dict:
        raise NotImplementedError

    async def text(self, role: str, system: str, prompt: str, *, job_id: int | None = None, use_cache: bool = True) -> str:
        raise NotImplementedError

    async def chat(
        self,
        *,
        model: str,
        effort: str | None,
        system: str,
        content: list[dict],
        cwd: Path,
        resume: str | None = None,
        fork: bool = False,
        resume_at: str | None = None,
        on_delta: Callable[[str], None] | None = None,
        role: str = "chat",
    ) -> ChatTurn:
        """One user message (Messages-API content blocks) to a Claude Code session kept on disk
        under `cwd`'s project: a new session (resume None), the session `resume` continued, or
        (fork) a copy of it, cut after its entry `resume_at` if given. The reply streams through
        on_delta. Not cached; metered. Cancelling the task ends the process at once."""
        raise NotImplementedError

    def session_exists(self, session_id: str | None, cwd: Path) -> bool:
        return False

    def forget_session(self, session_id: str | None, cwd: Path) -> None:
        """Delete a session's transcript, if it is there."""


class AgentSDKLLM(LLM):
    def __init__(self, settings: Settings | None = None, db: DB | None = None):
        self.s = settings or get_settings()
        self.db = db or get_db()
        self._sem = asyncio.Semaphore(self.s.concurrency)
        # In-session calls (grading, the apprentice) must not wait behind a build's queue of generation calls.
        self._sem_interactive = asyncio.Semaphore(3)
        # Nor must a chat, whose reply the learner watches arrive.
        self._sem_chat = asyncio.Semaphore(CHAT_LANE)
        self._cwd = self.s.home / "sdk_cwd"
        self._cwd.mkdir(parents=True, exist_ok=True)
        self._apply_auth_mode()

    # ------------------------------------------------------------------ auth

    def _apply_auth_mode(self) -> None:
        """Make the configured auth mode the one that is actually used.

        The Claude Code credential order puts ANTHROPIC_API_KEY ahead of the subscription
        login, so a stray key in the environment would silently bill the API. In
        subscription mode we therefore drop it from this process's environment.
        """
        if self.s.auth_mode == "subscription":
            stash_env_api_key()  # kept aside, so switching to api_key later needs no restart
            for var in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
                if os.environ.pop(var, None):
                    log.warning("auth.mode=subscription: ignoring %s from the environment", var)
            self._env: dict[str, str] = {}
        else:
            key, _source = api_key(self.s)
            if not key:
                raise LLMError("auth.mode=api_key but there is no API key: set ANTHROPIC_API_KEY, or paste one on the Settings page")
            self._env = {"ANTHROPIC_API_KEY": key}

    def reconfigure(self, settings: Settings) -> None:
        """Take up settings changed at run time (the Settings page): models, effort, limits and
        the auth mode. Calls already in flight finish as they started."""
        old = self.s
        self.s = settings
        if settings.concurrency != old.concurrency:
            self._sem = asyncio.Semaphore(settings.concurrency)
        self._apply_auth_mode()

    # ------------------------------------------------------------------ public

    async def structured(self, role, system, prompt, schema, *, job_id=None, docs=None, use_cache=True, salt=""):
        out = await self._call(role, system, prompt, schema, job_id, docs, use_cache, salt)
        if not isinstance(out, dict):
            raise LLMError(f"{role}: expected a JSON object, got {type(out).__name__}")
        return fix_strings(out)  # undo the occasional double-escaped field (see util.fix_text)

    async def text(self, role, system, prompt, *, job_id=None, use_cache=True):
        out = await self._call(role, system, prompt, None, job_id, None, use_cache, "")
        return out if isinstance(out, str) else json.dumps(out)

    async def chat(self, *, model, effort, system, content, cwd, resume=None, fork=False, resume_at=None, on_delta=None, role="chat"):
        from claude_agent_sdk import AssistantMessage, ClaudeAgentOptions, ProcessError, RateLimitEvent, ResultMessage, StreamEvent, TextBlock, query

        Path(cwd).mkdir(parents=True, exist_ok=True)
        opts = ClaudeAgentOptions(
            model=model,
            effort=effort,
            system_prompt=system,  # short: the chapter itself travels in the base session's first message
            tools=[],
            mcp_servers={},
            strict_mcp_config=True,
            setting_sources=[],
            permission_mode="dontAsk",
            cwd=str(cwd),
            resume=resume,
            fork_session=fork,
            resume_session_at=resume_at,
            include_partial_messages=True,
            max_turns=1,
            # claude.ai connectors would otherwise load from the account (tens of thousands of tokens of schemas).
            env={**self._env, "ENABLE_CLAUDEAI_MCP_SERVERS": "false"},
        )  # session persistence stays on: the transcript is what a follow-up resumes

        async def prompt():
            yield {"type": "user", "message": {"role": "user", "content": content}, "parent_tool_use_id": None}

        key = f"chat:{uuid.uuid4().hex}"  # never looked up: a chat is not cached
        streamed: list[str] = []
        final: list[str] = []
        result: Any = None
        limit: Any = None
        last_uuid: str | None = None
        t0 = time.time()
        async with self._sem_chat:
            try:
                # aclosing: a stopped reply (the task cancelled) ends the process right away.
                async with contextlib.aclosing(query(prompt=prompt(), options=opts)) as messages:
                    async for msg in messages:
                        if isinstance(msg, StreamEvent):
                            ev = msg.event or {}
                            if ev.get("type") == "content_block_delta" and (ev.get("delta") or {}).get("type") == "text_delta":
                                piece = ev["delta"].get("text") or ""
                                if piece:
                                    streamed.append(piece)
                                    if on_delta:
                                        on_delta(piece)
                        elif isinstance(msg, AssistantMessage):
                            final.extend(b.text for b in msg.content if isinstance(b, TextBlock))
                            last_uuid = msg.uuid or last_uuid
                        elif isinstance(msg, RateLimitEvent):
                            limit = msg.rate_limit_info
                        elif isinstance(msg, ResultMessage):
                            result = msg
            except asyncio.CancelledError:
                # Stopped: Claude Code reports no usage for a cut-off turn, so it is metered at nothing.
                self._meter(key, role, model, {"cost": 0.0, "ms": int((time.time() - t0) * 1000), "usage": {"stopped": True, "priced": "tokens"}})
                raise
            except ProcessError as e:
                if result is None:
                    raise LLMError(f"the Claude process failed: {e}") from e
            except LLMError:
                raise
            except Exception as e:  # CLI missing, not logged in, a broken pipe
                raise LLMError(str(e) or type(e).__name__) from e
        if result is None:
            raise LLMError("Claude returned no result")
        if result.is_error:
            err = _failure(result, limit)
            raise err if not isinstance(err, _Transient) else LLMError(str(err))
        usage = result.usage or {}
        # The turn's own cost: Claude Code's total for a resumed or forked session includes the
        # turns before it (pricing.py). Only a model the table cannot price keeps that total.
        sdk_total = float(result.total_cost_usd or 0.0)
        cost = pricing.turn_cost(model, usage)
        self._meter(key, role, model, {
            "cost": sdk_total if cost is None else cost, "in": int(usage.get("input_tokens") or 0), "out": int(usage.get("output_tokens") or 0),
            "cache_read": int(usage.get("cache_read_input_tokens") or 0), "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
            "ms": int((time.time() - t0) * 1000),
            "usage": {"turns": result.num_turns, "session_id": result.session_id, "resumed": bool(resume), "forked": bool(fork),
                      "priced": "sdk" if cost is None else "tokens", "sdk_total_usd": sdk_total, "cache_creation": usage.get("cache_creation")},
        })  # fmt: skip
        text = "".join(final) or "".join(streamed) or (result.result or "")
        return ChatTurn(session_id=result.session_id, text=text, message_uuid=last_uuid)

    def session_exists(self, session_id, cwd) -> bool:
        if not session_id:
            return False
        try:
            from claude_agent_sdk import get_session_info

            return get_session_info(session_id, directory=str(cwd)) is not None
        except Exception:
            return False

    def forget_session(self, session_id, cwd) -> None:
        if not session_id:
            return
        try:
            from claude_agent_sdk import delete_session

            delete_session(session_id, directory=str(cwd))
        except Exception:  # already gone, or never written
            pass

    # ------------------------------------------------------------------ internals

    def _lane(self, role: str) -> asyncio.Semaphore:
        if role in CHAT_ROLES:
            return self._sem_chat
        return self._sem_interactive if role in INTERACTIVE_ROLES else self._sem

    def _check_budget(self, job_id: int | None) -> None:
        if job_id is None:
            return
        spent = self.db.val("SELECT COALESCE(SUM(cost_usd), 0) FROM llm_calls WHERE job_id = ?", [job_id], 0.0)
        if spent >= self.s.max_job_usd:
            raise BudgetExceeded(
                f"job {job_id} has used ${spent:.2f} (list-price equivalent), over limits.max_job_usd = "
                f"${self.s.max_job_usd:.2f}. Raise the limit in config.toml and resume the job."
            )

    async def _call(self, role, system, prompt, schema, job_id, docs, use_cache, salt):
        model = self.s.models[role]
        effort = self.s.effort.get(role)
        key = sha(model, effort, system, prompt, schema, [sha(d.data) for d in docs or []], salt)
        if use_cache:
            row = self.db.one("SELECT response FROM llm_calls WHERE key = ?", [key])
            if row and row["response"] is not None:
                return json.loads(row["response"])
        self._check_budget(job_id)

        last: Exception | None = None
        for attempt in range(3):
            try:
                async with self._lane(role):
                    out, meta = await asyncio.wait_for(self._query(model, effort, system, prompt, schema, docs), timeout=900)
                self._record(key, role, model, job_id, out, meta)
                return out
            except RateLimited:
                raise
            except _Transient as e:
                last = e
                await asyncio.sleep(4 * (attempt + 1) ** 2)
            except asyncio.TimeoutError as e:
                last = e
        raise LLMError(f"{role}: model call failed after retries: {last}")

    def _record(self, key, role, model, job_id, out, meta) -> None:
        self.db.run(
            """INSERT INTO llm_calls (key, role, model, job_id, response, cost_usd, input_tokens, output_tokens,
                                       cache_read_tokens, cache_write_tokens, duration_ms, usage, ts)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET response = excluded.response, cost_usd = llm_calls.cost_usd + excluded.cost_usd,
                   ts = excluded.ts""",
            [
                key, role, model, job_id, json.dumps(out), meta["cost"], meta["in"], meta["out"],
                meta["cache_read"], meta["cache_write"], meta["ms"], json.dumps(meta.get("usage")), now_iso(),
            ],
        )

    def _meter(self, key: str, role: str, model: str, meta: dict) -> None:
        """A chat turn's cost and tokens, without its text (the messages table has that)."""
        self.db.run(
            """INSERT INTO llm_calls (key, role, model, job_id, response, cost_usd, input_tokens, output_tokens,
                                       cache_read_tokens, cache_write_tokens, duration_ms, usage, ts)
               VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [key, role, model, meta["cost"], meta.get("in", 0), meta.get("out", 0), meta.get("cache_read", 0), meta.get("cache_write", 0), meta["ms"], json.dumps(meta.get("usage")), now_iso()],
        )

    def _system_file(self, system: str) -> str:
        """The system prompt, as a file. It carries a whole chapter, and a long chapter does not
        fit in a command-line argument (Linux caps one argument at 128 KB), which is how the SDK
        would otherwise pass it. Content-addressed, so identical prompts share one file."""
        d = self._cwd / "system_prompts"
        d.mkdir(parents=True, exist_ok=True)
        path = d / f"{sha(system)[:24]}.txt"
        if not path.exists():
            path.write_text(system, encoding="utf-8")
        return str(path)

    async def _query(self, model, effort, system, prompt, schema, docs):
        from claude_agent_sdk import ClaudeAgentOptions, ProcessError, RateLimitEvent, ResultMessage, query

        opts = ClaudeAgentOptions(
            model=model,
            effort=effort,
            system_prompt={"type": "file", "path": self._system_file(system)},
            tools=[],  # pure generation: no file, shell or web tools
            setting_sources=[],  # ignore user/project settings, CLAUDE.md, skills
            strict_mcp_config=True,
            permission_mode="dontAsk",
            max_turns=6,
            cwd=str(self._cwd),
            output_format={"type": "json_schema", "schema": schema} if schema else None,
            env=dict(self._env),  # api_key mode: the key, from the environment or the Settings page
            # Claude Code would otherwise keep a transcript of every call under ~/.claude/projects
            # (hundreds of MB for one book); llm_calls already records what each call cost.
            extra_args={"no-session-persistence": None},
        )

        if docs:
            content: list[dict[str, Any]] = []
            for d in docs:
                kind = "document" if d.media_type == "application/pdf" else "image"
                content.append(
                    {"type": kind, "source": {"type": "base64", "media_type": d.media_type, "data": base64.b64encode(d.data).decode()}}
                )
            content.append({"type": "text", "text": prompt})

            async def stream():
                yield {"type": "user", "message": {"role": "user", "content": content}, "parent_tool_use_id": None}

            source: Any = stream()
        else:
            source = prompt

        t0 = time.time()
        result: Any = None
        limit: Any = None
        try:
            async for msg in query(prompt=source, options=opts):
                if isinstance(msg, RateLimitEvent):
                    limit = msg.rate_limit_info
                elif isinstance(msg, ResultMessage):
                    result = msg
        except ProcessError as e:
            if result is None:
                raise _Transient(f"claude process failed: {e}") from e
        if result is None:
            raise _Transient("no result message from the model")

        if result.is_error:
            raise _failure(result, limit)

        usage = result.usage or {}
        meta = {
            "cost": float(result.total_cost_usd or 0.0),
            "in": int(usage.get("input_tokens") or 0),
            "out": int(usage.get("output_tokens") or 0),
            "cache_read": int(usage.get("cache_read_input_tokens") or 0),
            "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
            "ms": int((time.time() - t0) * 1000),
            "usage": {"iterations": usage.get("iterations"), "turns": result.num_turns},
        }
        if schema:
            out = result.structured_output
            if out is None and result.result:
                try:
                    out = json.loads(result.result)
                except json.JSONDecodeError:
                    out = None
            if out is None:
                raise _Transient(f"model returned no structured output (stop_reason={result.stop_reason})")
            return out, meta
        return result.result or "", meta


class _Transient(Exception):
    pass


def _failure(result: Any, limit: Any) -> Exception:
    """What a ResultMessage with is_error means: a usage or rate limit (RateLimited, with when it
    resets if the CLI said), an API hiccup worth retrying (_Transient), or a failure (LLMError)."""
    status = result.api_error_status
    text = (result.result or "") + " " + " ".join(result.errors or [])
    rejected = limit is not None and limit.status == "rejected"
    if rejected or status == 429 or "usage limit" in text.lower() or "rate limit" in text.lower():
        resets = None
        if limit is not None and limit.resets_at:
            resets = datetime.fromtimestamp(limit.resets_at, tz=timezone.utc)
        return RateLimited(f"rate limited: {text.strip()[:300]}", resets)
    if status in (500, 502, 503, 504, 529) or result.terminal_reason == "api_error":
        return _Transient(f"API error {status}: {text.strip()[:300]}")
    return LLMError(f"model call failed ({result.subtype}, status {status}): {text.strip()[:500]}")


class FakeLLM(LLM):
    """Deterministic stand-in for tests: `handler(role, system, prompt, schema, docs)` returns
    the object the model would have produced."""

    def __init__(self, handler: Callable[..., Any]):
        self.handler = handler
        self.calls: list[tuple[str, str]] = []

    async def structured(self, role, system, prompt, schema, *, job_id=None, docs=None, use_cache=True, salt=""):
        self.calls.append((role, prompt))
        out = self.handler(role, system, prompt, schema, docs)
        if isinstance(out, Awaitable):
            out = await out
        return fix_strings(out)

    async def text(self, role, system, prompt, *, job_id=None, use_cache=True):
        self.calls.append((role, prompt))
        out = self.handler(role, system, prompt, None, None)
        if isinstance(out, Awaitable):
            out = await out
        return out


_llm: LLM | None = None


def get_llm() -> LLM:
    global _llm
    if _llm is None:
        _llm = AgentSDKLLM()
    return _llm


def reload_settings() -> None:
    """After config.toml changed: the live model client takes up the new settings."""
    from .config import get_settings as fresh

    if isinstance(_llm, AgentSDKLLM):
        _llm.reconfigure(fresh())


def set_llm(llm: LLM | None) -> None:
    global _llm
    _llm = llm


def claude_cli_available() -> tuple[bool, str]:
    """The SDK bundles its own Claude Code binary; a `claude` on PATH is only needed to log in."""
    try:
        import claude_agent_sdk

        ver = getattr(claude_agent_sdk, "__version__", "?")
    except Exception as e:  # pragma: no cover
        return False, f"claude-agent-sdk not importable: {e}"
    path = shutil.which("claude")
    return True, f"claude-agent-sdk {ver}" + (f"; claude CLI at {path}" if path else "; no `claude` on PATH (needed once for `claude` login in subscription mode)")
