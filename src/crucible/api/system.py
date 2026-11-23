"""Health checks and usage reporting (shared by the API and `crucible doctor`)."""

from __future__ import annotations

import os
import subprocess

from ..config import get_settings
from ..db import get_db
from ..llm import claude_cli_available
from ..sandbox import jsrunner, launch


def health_checks() -> list[dict]:
    s = get_settings()
    checks: list[dict] = []

    ok, detail = claude_cli_available()
    checks.append({"name": "Claude Agent SDK", "ok": ok, "detail": detail})

    if s.auth_mode == "api_key":
        has = bool(os.environ.get("ANTHROPIC_API_KEY"))
        checks.append({"name": "auth", "ok": has, "detail": "api_key mode: ANTHROPIC_API_KEY is set" if has else "api_key mode but ANTHROPIC_API_KEY is not set"})
    else:
        stray = bool(os.environ.get("ANTHROPIC_API_KEY"))
        checks.append(
            {
                "name": "auth",
                "ok": True,
                "detail": "subscription mode: uses the plan you are signed in to with `claude`"
                + ("; an ANTHROPIC_API_KEY is present in the environment and will be ignored" if stray else ""),
            }
        )

    node = jsrunner.node_path()
    if node:
        try:
            ver = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
        except Exception:
            ver = "?"
        perm = "with Node's permission model" if jsrunner._permission_flags() else "without Node's permission model (older Node)"
        checks.append({"name": "node", "ok": True, "detail": f"{ver} at {node}; simulations are verified {perm}"})
    else:
        checks.append({"name": "node", "ok": False, "detail": "node not found: simulations cannot be verified, so no Predict-then-Run scenario will pass"})

    checks.append({"name": "sandbox", "ok": True, "detail": launch.describe()})

    try:
        import pymupdf

        checks.append({"name": "pdf", "ok": True, "detail": f"PyMuPDF {pymupdf.__version__}"})
    except Exception as e:  # pragma: no cover
        checks.append({"name": "pdf", "ok": False, "detail": str(e)})
    return checks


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
