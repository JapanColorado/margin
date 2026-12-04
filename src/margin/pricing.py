"""List prices of Claude models, for the cost of a model call worked out from its own tokens.

Chats and their titles run on the Messages API (llm.ChatAPI), billed to the API key's Console
organization: each request is priced here from the usage the API reports (with a refusal
fallback, each attempt at its own model's price). Builds run through Claude Code in fresh
sessions, whose `total_cost_usd` is the call's own, and keep Claude Code's figure. Chat turns
metered when chats still ran on Claude Code (whose total for a resumed session carried every turn
before) were priced again from their tokens when the database opened (db.py).

Prices are dollars per million tokens. Cache writes cost 1.25 times the input price for the
five-minute duration and twice it for the one-hour duration; a usage that does not split its
writes by duration is charged the one-hour price (Claude Code wrote chapters for an hour).
Update this table when the models or their prices change."""

from __future__ import annotations

from typing import Any

# model: (input, output, cache read)
PRICES: dict[str, tuple[float, float, float]] = {
    "claude-fable-5-2": (8.0, 40.0, 0.20),
    "claude-mythos-5-2": (8.0, 40.0, 0.20),
    "claude-fable-5-1": (10.0, 50.0, 0.25),
    "claude-mythos-5-1": (10.0, 50.0, 0.25),
    "claude-fable-5": (10.0, 50.0, 1.00),
    "claude-mythos-5": (10.0, 50.0, 1.00),
    "claude-opus-5-5": (4.0, 20.0, 0.20),
    "claude-opus-5": (5.0, 25.0, 0.50),
    "claude-opus-4-8": (5.0, 25.0, 0.50),
    "claude-opus-4-7": (5.0, 25.0, 0.50),
    "claude-opus-4-6": (5.0, 25.0, 0.50),
    "claude-sonnet-5-5": (2.0, 10.0, 0.10),
    "claude-sonnet-5": (2.0, 10.0, 0.20),
    "claude-sonnet-4-6": (3.0, 15.0, 0.30),
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-haiku-4-5": (1.0, 5.0, 0.10),
}
# Above this many prompt tokens a model is charged its long-prompt prices.
LONG_PROMPT: dict[str, tuple[int, tuple[float, float, float]]] = {
    "claude-haiku-5-5": (100_000, (0.50, 2.50, 0.05)),
}
# A model not in the table is charged as the current model of its family.
FAMILIES = {"fable": "claude-fable-5-2", "mythos": "claude-mythos-5-2", "opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5", "haiku": "claude-haiku-5-5"}


def priced_as(model: str) -> str | None:
    """The table's entry for a model id (a dated or `[1m]` variant reads as its model), or None."""
    m = model.split("[")[0].strip().lower()
    for name in sorted(PRICES, key=len, reverse=True):
        if m == name or m.startswith(name + "-"):
            return name
    return next((v for k, v in FAMILIES.items() if k in m), None)


def turn_cost(model: str, usage: dict[str, Any]) -> float | None:
    """A model call's list-price cost from its usage (the Messages API's fields), or None for a
    model this table cannot price."""
    name = priced_as(model)
    if name is None:
        return None

    def n(key: str) -> int:
        return int(usage.get(key) or 0)

    fresh, out, read, write = n("input_tokens"), n("output_tokens"), n("cache_read_input_tokens"), n("cache_creation_input_tokens")
    split = usage.get("cache_creation") or {}
    short = int(split.get("ephemeral_5m_input_tokens") or 0) if isinstance(split, dict) else 0
    hour = int(split.get("ephemeral_1h_input_tokens") or 0) if isinstance(split, dict) else 0
    if short + hour != write:  # no breakdown: Claude Code's one-hour writes
        short, hour = 0, write
    inp, outp, readp = PRICES[name]
    if name in LONG_PROMPT and fresh + read + write > LONG_PROMPT[name][0]:
        inp, outp, readp = LONG_PROMPT[name][1]
    return (fresh * inp + out * outp + read * readp + short * inp * 1.25 + hour * inp * 2.0) / 1_000_000
