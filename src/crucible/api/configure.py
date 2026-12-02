"""The configuration, as the Settings page reads and changes it: config.toml edited in place
(config.write_config keeps its comments), the API key, and the access token. A change takes
effect at once: the settings are reloaded and the live model client takes them up."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from .. import config as cfg
from ..llm import reload_settings
from .stage4 import COOKIE

router = APIRouter(prefix="/api")


def _hint(key: str | None) -> str | None:
    return f"…{key[-4:]}" if key and len(key) >= 8 else None


def config_view() -> dict:
    s = cfg.get_settings()
    base = cfg.Settings(home=s.home)  # the built-in defaults
    fields = {}
    for f in cfg.FIELDS:
        if f.key == "server.token":
            continue
        fields[f.key] = {
            "value": getattr(s, f.attr),
            "default": getattr(base, f.attr),
            "locked": cfg.env_lock(f),
            "kind": f.kind,
            "min": f.lo,
            "max": f.hi,
            "choices": list(f.choices) or None,
        }
    roles = []
    for role in cfg.DEFAULT_MODELS:
        mf, ef = cfg.role_field(f"models.{role}"), cfg.role_field(f"effort.{role}")
        roles.append(
            {
                "role": role,
                "model": s.models.get(role, cfg.DEFAULT_MODELS[role]),
                "effort": s.effort.get(role, cfg.DEFAULT_EFFORT.get(role, "medium")),
                "default_model": cfg.DEFAULT_MODELS[role],
                "default_effort": cfg.DEFAULT_EFFORT.get(role, "medium"),
                "model_locked": cfg.env_lock(mf) if mf else None,
                "effort_locked": cfg.env_lock(ef) if ef else None,
            }
        )
    models = list(cfg.KNOWN_MODELS) + sorted({r["model"] for r in roles} - set(cfg.KNOWN_MODELS))
    key, source = cfg.api_key(s)
    token_field = cfg.FIELD_BY_KEY["server.token"]
    return {
        "path": str(s.config_path),
        "fields": fields,
        "roles": roles,
        "models": models,
        "efforts": list(cfg.EFFORTS),
        "api_key": {"source": source, "hint": _hint(key)},
        "token": {"set": bool(s.server_token), "locked": cfg.env_lock(token_field)},
    }


@router.get("/config")
def get_config() -> dict:
    return config_view()


class ConfigBody(BaseModel):
    values: dict[str, object] = {}
    # A key to save (readable by this user only); "" forgets the saved key; absent changes nothing.
    api_key: str | None = None


@router.put("/config")
def put_config(body: ConfigBody, response: Response, request: Request) -> dict:
    s = cfg.get_settings()
    for key in body.values:
        f = cfg.FIELD_BY_KEY.get(key) or cfg.role_field(key)
        if f is None:
            raise HTTPException(422, f"{key} cannot be changed from the Settings page")
        if cfg.env_lock(f):
            raise HTTPException(422, f"{key} is set by the environment variable {f.env}, which wins over config.toml. Unset it where Crucible is started to change it here.")
    if body.api_key is not None:
        key = body.api_key.strip()
        if key and (len(key) < 20 or any(c.isspace() for c in key)):
            raise HTTPException(422, "That does not look like an API key.")
    # Would the result have a key, if it is in api_key mode?
    mode = body.values.get("auth.mode", s.auth_mode) or "subscription"
    if mode == "api_key":
        have = cfg.api_key(s)[1] is not None
        if body.api_key is not None:
            have = bool(body.api_key.strip()) or cfg.api_key(s)[1] == "env"
        if not have:
            raise HTTPException(422, "There is no API key: paste one first, or set ANTHROPIC_API_KEY where Crucible is started.")
    old_token = s.server_token
    if body.values:
        try:
            s = cfg.write_config(dict(body.values), s.home)
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
    if body.api_key is not None:
        cfg.store_api_key(s, body.api_key.strip() or None)
    try:
        reload_settings()
    except Exception as e:  # e.g. api_key mode with the key just forgotten: say so, the file is written
        raise HTTPException(422, str(e)) from None
    # A new access token: this browser keeps working, with the new one.
    if s.server_token != old_token:
        if s.server_token:
            response.set_cookie(COOKIE, s.server_token, max_age=365 * 86400, httponly=True, samesite="lax", secure=request.url.scheme == "https")
        else:
            response.delete_cookie(COOKIE)
    return config_view()
