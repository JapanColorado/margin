"""Health checks and usage reporting (shared by the API and `margin doctor`)."""

from __future__ import annotations

import os
import subprocess

from .. import access
from ..config import api_key, get_settings
from ..db import get_db
from ..llm import claude_cli_available
from ..sandbox import jsrunner, launch


def health_checks() -> list[dict]:
    s = get_settings()
    checks: list[dict] = []

    ok, detail = claude_cli_available()
    checks.append({"name": "Claude Agent SDK", "ok": ok, "detail": detail})

    if s.auth_mode == "api_key":
        _key, source = api_key(s)
        detail = {"env": "api_key mode: ANTHROPIC_API_KEY is set", "stored": "api_key mode: using the key saved from the Settings page"}.get(
            source or "", "api_key mode but there is no API key (set ANTHROPIC_API_KEY, or paste one on the Settings page)"
        )
        checks.append({"name": "auth", "ok": source is not None, "detail": detail})
    else:
        stray = api_key(s)[1] == "env"
        checks.append(
            {
                "name": "auth",
                "ok": True,
                "detail": "subscription mode: builds use the plan you are signed in to with `claude`"
                + (", through CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`)" if os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") else "")
                + ("; the environment's ANTHROPIC_API_KEY is kept from them (chats use it)" if stray else ""),
            }
        )
    checks.append(chat_check())

    node = jsrunner.node_path()
    if node:
        try:
            ver = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
        except Exception:
            ver = "?"
        perm = "with Node's permission model" if jsrunner._permission_flags() else "without Node's permission model (older Node)"
        old = ver[1:].split(".")[0].isdigit() and int(ver[1:].split(".")[0]) < 20
        note = "; older than Node 20, which building the web UI (`npm run build`) needs" if old else ""
        checks.append({"name": "node", "ok": True, "detail": f"{ver} at {node}; figures are drawn {perm}{note}"})
    else:
        checks.append({"name": "node", "ok": False, "detail": "node not found: figures cannot be drawn, so no problem with a figure or a graph question will pass"})

    checks.append({"name": "sandbox", "ok": launch.service_ok(), "detail": launch.describe()})

    try:
        import pymupdf

        checks.append({"name": "pdf", "ok": True, "detail": f"PyMuPDF {pymupdf.__version__}"})
    except Exception as e:  # pragma: no cover
        checks.append({"name": "pdf", "ok": False, "detail": str(e)})

    try:
        import fsrs  # noqa: F401
        from importlib.metadata import version

        from ..learner.model import fitted_parameters

        fitted = fitted_parameters(get_db())
        params = (
            f"parameters fitted {(fitted.get('fitted_at') or '')[:10]} to {fitted.get('reviews')} of your reviews"
            if fitted
            else "default parameters, not yet fitted to your reviews"
        )
        checks.append({"name": "memory model", "ok": True, "detail": f"fsrs {version('fsrs')} ({params}, target retention {s.target_retention:.0%})"})
    except Exception as e:  # pragma: no cover
        checks.append({"name": "memory model", "ok": False, "detail": str(e)})
    db = get_db()
    n_dev = db.val("SELECT COUNT(*) FROM push_subscriptions", default=0)
    checks.append(
        {
            "name": "prepare",
            "ok": True,
            "detail": (f"automatic, {s.prepare_ahead_units} section(s) ahead of the reading, up to ${s.prepare_max_usd_per_day:.2f} a day (list-price equivalent)" if s.prepare_auto else "manual only (`margin prepare`, or the Prepare button)"),
        }
    )
    checks.append({"name": "push", "ok": True, "detail": f"{n_dev} device(s) subscribed" + ("" if n_dev else "; subscribe from the installed app on your phone (needs HTTPS)")})
    checks.append(
        {
            "name": "access token",
            "ok": True,
            "detail": "set: every API call needs it"
            if s.server_token
            else "not set: fine on 127.0.0.1 or behind Cloudflare Access; otherwise set [server] token before serving beyond this machine",
        }
    )
    checks.append({"name": "Cloudflare Access", "ok": not access.half_set(), "detail": access.describe()})
    return checks


def chat_check() -> dict:
    """Chats run on the Messages API with the API key, in either auth mode."""
    from ..chat import month_usage

    u = month_usage(get_db())
    if not u["has_key"]:
        return {
            "name": "chats",
            "ok": False,
            "detail": "no API key: chats need one (builds do not). Paste a key from the Claude Console organization linked to your plan "
            "in Settings, on the Claude tab, or set ANTHROPIC_API_KEY where Margin is started",
        }
    where = {"env": "ANTHROPIC_API_KEY", "stored": "the key saved from the Settings page"}[u["key_source"]]
    return {
        "name": "chats",
        "ok": True,
        "detail": f"on the Messages API with {where}; this month ${u['spent_usd']:.2f} of the ${u['limit_usd']:.2f} limit ([chat] monthly_usd)"
        + (": reached, new messages are refused until the month turns" if u["over"] else ""),
    }


def usage_report() -> dict:
    db = get_db()
    by_role = [
        {
            "role": r["role"],
            "model": r["model"],
            "calls": r["n"],
            "cost_usd": round(r["cost"] or 0.0, 4),
            "input_tokens": int(r["inp"] or 0),
            "output_tokens": int(r["out"] or 0),
            "cache_read_tokens": int(r["cr"] or 0),
        }
        for r in db.all(
            """SELECT role, model, COUNT(*) n, SUM(cost_usd) cost, SUM(input_tokens + cache_write_tokens) inp,
                      SUM(output_tokens) out, SUM(cache_read_tokens) cr
               FROM llm_calls GROUP BY role, model ORDER BY cost DESC"""
        )
    ]
    by_job = [
        {"job_id": r["id"], "kind": r["kind"], "cost_usd": round(r["cost"] or 0.0, 4), "calls": r["n"]}
        for r in db.all(
            """SELECT j.id, j.kind, COUNT(c.id) n, SUM(c.cost_usd) cost FROM jobs j
               LEFT JOIN llm_calls c ON c.job_id = j.id GROUP BY j.id ORDER BY j.id DESC"""
        )
    ]
    return {
        "total_cost_usd": round(sum(r["cost_usd"] for r in by_role), 4),
        "calls": sum(r["calls"] for r in by_role),
        "by_role": by_role,
        "by_job": by_job,
    }
