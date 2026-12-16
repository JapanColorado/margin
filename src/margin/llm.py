"""The only place Margin talks to Claude.

Builds and everything else a job or a page asks of a model go through the Claude Agent SDK, so
that, on your own machine, they can draw on the Claude plan you are signed in to (auth mode
"subscription"), or on a Console API key (auth mode "api_key"). Switching is one switch on the
Settings page, or one line of config; see config.py.

Every such call is:
  * tool-less and settings-less (no built-in tools, no user/project settings, no MCP),
  * structured (JSON schema) unless plain text is asked for,
  * cached by a hash of its full input, so re-running or resuming a job costs nothing,
  * metered (list-price-equivalent cost and tokens land in the llm_calls table).

Chats and their titles (chat.py) are the exception: `ChatAPI` sends them to the Messages API with
the official `anthropic` SDK and the API key (config.api_key), in either auth mode, billed to the
key's Console organization. No Claude Code process runs for a chat; each turn sends the chat's
transcript, after a cached prefix of the instructions and the chapter. They are streamed, never
cached by hash, metered like every other call, and held to the monthly limit `[chat] monthly_usd`.

Calls wait in one of three lanes, so that what the learner waits for never queues behind a build:
builds and background work share `limits.concurrency` processes; grading and the
read-aloud narrator have their own three (INTERACTIVE_ROLES); chats have their own CHAT_LANE requests.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import contextvars
import json
import logging
import math
import os
import shutil
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Awaitable, Callable

from . import pricing
from .config import Settings, api_key, get_settings, stash_env_api_key
from .db import DB, get_db
from .util import fix_strings, now, now_iso, sha

log = logging.getLogger("margin.llm")


INTERACTIVE_ROLES = {"grader", "narrator"}  # answered while the learner waits (or listens)
# Set (by `waiting()`) around a call of another role that the learner is waiting on, e.g. a note
# type designed with Claude under the maker role: it takes the interactive lane too.
_WAITING: contextvars.ContextVar[bool] = contextvars.ContextVar("margin_llm_waiting", default=False)


@contextlib.contextmanager
def waiting():
    """Model calls made inside this block take the interactive lane, whatever their role."""
    token = _WAITING.set(True)
    try:
        yield
    finally:
        _WAITING.reset(token)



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


class AgentSDKLLM(LLM):
    def __init__(self, settings: Settings | None = None, db: DB | None = None):
        self.s = settings or get_settings()
        self.db = db or get_db()
        self._sem = asyncio.Semaphore(self.s.concurrency)
        # In-session calls (grading) must not wait behind a build's queue of generation calls.
        self._sem_interactive = asyncio.Semaphore(3)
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

    # ------------------------------------------------------------------ internals

    def _lane(self, role: str) -> asyncio.Semaphore:
        return self._sem_interactive if role in INTERACTIVE_ROLES or _WAITING.get() else self._sem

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


# ---------------------------------------------------------------------- chats: the Messages API

# Chat requests (replies and titles) in flight at once. They are HTTP streams, not processes, so
# this only keeps a burst of them in bounds; it is apart from the build lanes.
CHAT_LANE = 3
# Refusal fallbacks (server-side): a reply Opus 5.5's safety checks decline is run again, in the
# same request, on the model Anthropic recommends for that kind of refusal.
FALLBACK_BETA = "server-side-fallback-2026-07-01"


class NoAPIKey(LLMError):
    """Chats need an API key, and there is none."""


class ChatAPIError(LLMError):
    """A chat request the API refused or could not serve. `kind` names why (auth, credits,
    spend_cap, rate_limit, overloaded, connection, refusal, permission, model, failed); the
    message is a plain sentence for the chat. `retry_at`: when to try again, if the API said."""

    def __init__(self, kind: str, message: str, *, retry_at: datetime | None = None, request_id: str | None = None):
        super().__init__(message)
        self.kind = kind
        self.retry_at = retry_at
        self.request_id = request_id


@dataclass
class ChatReply:
    """One reply from the Messages API (ChatAPI.stream)."""

    text: str
    model: str  # the model that wrote it (a refusal fallback may have served it)
    stop_reason: str | None
    request_id: str | None
    cost: float


class ChatAPI:
    """Chats (chat.py) and their titles on the Messages API, with the official `anthropic` SDK and
    the API key: the environment's ANTHROPIC_API_KEY (kept aside in subscription mode, so it never
    reaches Claude Code) or the key saved from the Settings page. Each request streams, and is
    metered as one llm_calls row priced from its usage (pricing.py), the request id kept with it."""

    def __init__(self, settings: Settings | None = None, db: DB | None = None, make_client: Callable[[str], Any] | None = None):
        self.s = settings or get_settings()
        self.db = db or get_db()
        self._make = make_client or _anthropic_client
        self._client: Any = None
        self._key: str | None = None
        self._lane = asyncio.Semaphore(CHAT_LANE)

    def reconfigure(self, settings: Settings) -> None:
        self.s = settings

    def has_key(self) -> bool:
        return api_key(self.s)[0] is not None

    def client(self) -> Any:
        """The SDK client for the current key (made again when the key changes), or NoAPIKey."""
        key, _source = api_key(self.s)
        if not key:
            raise NoAPIKey(
                "Chats need an API key, and Margin has none. Paste one in Settings, on the Claude tab, or set "
                "ANTHROPIC_API_KEY where Margin is started. Use a key from the Claude Console organization "
                "linked to your Claude plan."
            )
        if self._client is None or key != self._key:
            self._client, self._key = self._make(key), key
        return self._client

    async def stream(
        self,
        *,
        role: str,
        model: str,
        effort: str | None,
        system: list[dict],
        messages: list[dict],
        max_tokens: int,
        on_delta: Callable[[str], None] | None = None,
    ) -> ChatReply:
        """One request, streamed: the reply's text through on_delta as it comes. Cancelling the
        task closes the stream at once; what was billed so far is metered (output estimated)."""
        import anthropic

        client = self.client()
        params: dict[str, Any] = {"model": model, "max_tokens": max_tokens, "system": system, "messages": messages}
        if effort:
            params["output_config"] = {"effort": effort}
        if role == "chat":
            params["fallbacks"] = "default"
            params["betas"] = [FALLBACK_BETA]
        key = f"{role}:{uuid.uuid4().hex}"  # never looked up: a chat is not cached
        seen: dict[str, Any] = {"model": model, "request_id": None, "chars": 0, "usage": {}}
        t0 = time.time()
        async with self._lane:
            try:
                async with client.beta.messages.stream(**params) as stream:
                    seen["request_id"] = stream.request_id
                    async for ev in stream:
                        if ev.type == "text":
                            if ev.text:
                                seen["chars"] += len(ev.text)
                                if on_delta:
                                    on_delta(ev.text)
                        elif ev.type == "message_start":
                            seen["model"] = ev.message.model or model
                            seen["usage"] = ev.message.usage.model_dump(exclude_none=True)
                        elif ev.type == "message_delta" and ev.usage is not None:
                            seen["usage"].update(ev.usage.model_dump(exclude_none=True))
                    final = await stream.get_final_message()
            except asyncio.CancelledError:
                self._meter_partial(key, role, model, seen, t0, "stopped")
                raise
            except anthropic.APIError as e:
                failure = _api_failure(e, model)
                log.warning("%s request failed (%s, request %s): %s", role, failure.kind, failure.request_id or seen["request_id"], e)
                self._meter_partial(key, role, model, seen, t0, failure.kind)
                raise failure from e
        usage = final.usage.model_dump(exclude_none=True)
        cost, tokens, priced = _price(final.model or model, usage)
        self._meter(key, role, final.model or model, cost, tokens, t0, {
            "api": "messages", "request_id": seen["request_id"], "priced": priced, "stop_reason": final.stop_reason,
            "requested_model": model, "cache_creation": usage.get("cache_creation"), "iterations": usage.get("iterations"),
        })  # fmt: skip
        if final.stop_reason == "refusal":
            raise ChatAPIError("refusal", "Claude declined to answer this. Rephrasing the question, or asking about a different part of it, may help.", request_id=seen["request_id"])
        text = "".join(b.text for b in final.content if b.type == "text")
        return ChatReply(text=text, model=final.model or model, stop_reason=final.stop_reason, request_id=seen["request_id"], cost=cost)

    def _meter_partial(self, key: str, role: str, model: str, seen: dict, t0: float, why: str) -> None:
        """A request cut off (stopped, or failed partway): its input as message_start reported it,
        and its output estimated from the text that arrived (thinking is not seen, so not counted).
        Nothing is metered for a request that never started (nothing is billed)."""
        usage = dict(seen["usage"])
        if not usage:
            return
        usage["output_tokens"] = max(int(usage.get("output_tokens") or 0), math.ceil(seen["chars"] / 4))
        cost, tokens, priced = _price(seen["model"], usage)
        self._meter(key, role, seen["model"], cost, tokens, t0, {
            "api": "messages", "request_id": seen["request_id"], "priced": priced, "cut_off": why, "output_estimated": True,
            "requested_model": model, "cache_creation": usage.get("cache_creation"),
        })  # fmt: skip

    def _meter(self, key: str, role: str, model: str, cost: float, tokens: dict, t0: float, usage: dict) -> None:
        self.db.run(
            """INSERT INTO llm_calls (key, role, model, job_id, response, cost_usd, input_tokens, output_tokens,
                                       cache_read_tokens, cache_write_tokens, duration_ms, usage, ts)
               VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [key, role, model, cost, tokens["in"], tokens["out"], tokens["cache_read"], tokens["cache_write"], int((time.time() - t0) * 1000), json.dumps(usage), now_iso()],
        )


def _anthropic_client(key: str) -> Any:
    import anthropic

    # The SDK retries what retrying can help (429, 5xx, 529, a dropped connection) twice itself.
    return anthropic.AsyncAnthropic(api_key=key, timeout=anthropic.Timeout(600.0, connect=15.0))


def _price(model: str, usage: dict) -> tuple[float, dict, str]:
    """(cost, tokens, how it was priced) of one request's usage. With refusal fallbacks the usage
    lists each attempt (`iterations`, each with its model); the top-level fields cover only the
    attempt that wrote the reply, so the attempts are summed when they are there."""
    parts = [(it.get("model") or model, it) for it in usage.get("iterations") or [] if it.get("type") in ("message", "fallback_message")]
    parts = parts or [(model, usage)]
    tokens = {"in": 0, "out": 0, "cache_read": 0, "cache_write": 0}
    total: float | None = 0.0
    for m, u in parts:
        tokens["in"] += int(u.get("input_tokens") or 0)
        tokens["out"] += int(u.get("output_tokens") or 0)
        tokens["cache_read"] += int(u.get("cache_read_input_tokens") or 0)
        tokens["cache_write"] += int(u.get("cache_creation_input_tokens") or 0)
        c = pricing.turn_cost(m, u)
        total = None if c is None or total is None else total + c
    if total is None:
        log.warning("no price for %s: its chat costs are not counted", model)
        return 0.0, tokens, "unknown"
    return total, tokens, "tokens"


def _retry_at(headers: Any) -> datetime | None:
    """When the API says to try again: retry-after (seconds, or a date)."""
    raw = (headers or {}).get("retry-after") if headers is not None else None
    if not raw:
        return None
    try:
        return now() + timedelta(seconds=float(raw))
    except ValueError:
        try:
            return parsedate_to_datetime(raw).astimezone(timezone.utc)
        except (TypeError, ValueError):
            return None


def _api_failure(e: Exception, model: str) -> ChatAPIError:
    """An SDK exception as a plain sentence for the chat, by its class, status, error type and code
    (an error inside a stream comes with status 200: its type tells)."""
    import anthropic

    if isinstance(e, anthropic.APIConnectionError):  # timeouts included
        return ChatAPIError("connection", "Margin could not reach Claude's API (a network problem, or no answer in time). Try again in a moment.")
    if not isinstance(e, anthropic.APIStatusError):
        return ChatAPIError("failed", f"The request to Claude's API failed: {e}")
    status, kind, rid = e.status_code, e.type, e.request_id
    err = e.body.get("error") if isinstance(e.body, dict) and isinstance(e.body.get("error"), dict) else {}
    said = " ".join(str(err.get("message") or "").split())
    details = err.get("details") if isinstance(err.get("details"), dict) else {}
    code = str(details.get("error_code") or "")
    if status == 401 or kind == "authentication_error":
        return ChatAPIError("auth", "Claude's API did not accept the API key: it may be mistyped, revoked, or from another organization. Check it in Settings, on the Claude tab.", request_id=rid)
    # A spent balance: billing_error (402), or, as the API has long reported it, a 400 whose only
    # mark is its message ("Your credit balance is too low ...").
    if status == 402 or kind == "billing_error" or "credit" in code or (status == 400 and "credit balance" in said.lower()):
        return ChatAPIError(
            "credits",
            "The API key's Console organization has no credit left: this month's API credits that come with the Claude plan are spent, "
            f"or its balance ran out{f' (the API said: {said})' if said else ''}. Chats work again once credits are renewed or added in the Claude Console.",
            request_id=rid,
        )
    if code == "enforced_spend_limit_reached":
        return ChatAPIError("spend_cap", "The Console organization has reached its monthly spend limit. Chats work again when it resets, or once it is raised in the Claude Console.", request_id=rid)
    if status == 429 or kind == "rate_limit_error":
        when = _retry_at(e.response.headers) if status == 429 else None
        return ChatAPIError("rate_limit", "Claude's API is limiting how many requests this key may send just now. Try again in a minute.", retry_at=when, request_id=rid)
    if status == 529 or kind == "overloaded_error" or status >= 500 or kind in ("api_error", "timeout_error"):
        return ChatAPIError("overloaded", "Claude's API is overloaded or had an error just now. Try again in a moment.", request_id=rid)
    if status == 403 or kind == "permission_error":
        return ChatAPIError("permission", f"The API key may not do this{f' (the API said: {said})' if said else ''}. Check the key's organization in the Claude Console.", request_id=rid)
    if status == 404 or kind == "not_found_error":
        return ChatAPIError("model", f"The model {model} is not available to the API key's organization. Choose another model for chats in Settings, on the Claude tab.", request_id=rid)
    return ChatAPIError("failed", f"Claude's API refused the request ({status}{f', {kind}' if kind else ''}){f': {said}' if said else ''}.", request_id=rid)


_chat_api: ChatAPI | None = None


def chat_api() -> ChatAPI:
    global _chat_api
    if _chat_api is None:
        _chat_api = ChatAPI()
    return _chat_api


def set_chat_api(c: ChatAPI | None) -> None:
    """Tests: a ChatAPI on a fake HTTP transport."""
    global _chat_api
    _chat_api = c


_llm: LLM | None = None


def get_llm() -> LLM:
    global _llm
    if _llm is None:
        _llm = AgentSDKLLM()
    return _llm


def reload_settings() -> None:
    """After config.toml changed: the live model client takes up the new settings."""
    from .config import get_settings as fresh

    s = fresh()
    if isinstance(_llm, AgentSDKLLM):
        _llm.reconfigure(s)
    if _chat_api is not None:
        _chat_api.reconfigure(s)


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
