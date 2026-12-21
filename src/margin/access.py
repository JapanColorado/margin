"""Cloudflare Access check, for a server published behind Cloudflare Access (as at margin.russelldwhite.com).

Cloudflare Access puts a login in front of the hostname and adds a signed token (a JWT, header
Cf-Access-Jwt-Assertion) to every request it lets through. Verifying it here means the server refuses anything
that did not pass the login, even if the Access policy is later loosened by mistake or something reaches the
container another way (another container on the same Docker network, say).

On when MARGIN_ACCESS_TEAM (the team domain, e.g. example.cloudflareaccess.com) and MARGIN_ACCESS_AUD (the
Access application's audience tag) are set; a server on 127.0.0.1 or a tailnet needs neither. One without the other
is a mistake, answered by refusing every request rather than by letting every request through.
MARGIN_ACCESS_EMAILS, comma separated, optionally narrows it to those accounts. These are read from the
environment only, never from config.toml: the Settings page edits that file, and a check the page could switch
off would protect nothing.

MARGIN_INTERNAL_TOKEN (at least 32 characters; environment only too) lets in a request whose
X-Margin-Internal-Token header carries it, past this check and past `server.token`: Claude's MCP container
(mcp-home, on the same Docker network `edge`; its tools/margin.py) calls the API this way. A request from outside
still passes the Access login at Cloudflare first, since the hostname's Access application stays in front. It gets
no more than the page does: the API's own rules (no answer before an attempt, unseen tests only inside their test)
hold for it as for any client.
"""

from __future__ import annotations

import hmac
import os
from functools import lru_cache

HEADER = "Cf-Access-Jwt-Assertion"
INTERNAL_HEADER = "X-Margin-Internal-Token"


def internal_token() -> str | None:
    """MARGIN_INTERNAL_TOKEN when it is long enough to count; a short one is ignored, never a way in."""
    token = (os.environ.get("MARGIN_INTERNAL_TOKEN") or "").strip()
    return token if len(token) >= 32 else None


def internal(headers) -> bool:
    """Whether the request carries the internal token (Claude's MCP container on the Docker network)."""
    token = internal_token()
    return bool(token) and hmac.compare_digest((headers.get(INTERNAL_HEADER) or "").encode(), token.encode())


def team_url() -> str | None:
    team = (os.environ.get("MARGIN_ACCESS_TEAM") or "").strip().lower().removeprefix("https://").strip("/")
    if not team:
        return None
    return f"https://{team if '.' in team else team + '.cloudflareaccess.com'}"


def audience() -> str:
    return (os.environ.get("MARGIN_ACCESS_AUD") or "").strip()


def configured() -> bool:
    """Whether the check is on: when either variable is set (only one of them refuses everything)."""
    return bool(team_url() or audience())


def half_set() -> bool:
    return configured() and not (team_url() and audience())


def allowed_emails() -> set[str]:
    return {e.strip().lower() for e in (os.environ.get("MARGIN_ACCESS_EMAILS") or "").split(",") if e.strip()}


@lru_cache(maxsize=2)
def _jwks(url: str):
    import jwt

    # Cloudflare rotates its signing keys; the client fetches them again when it meets an unknown key id.
    return jwt.PyJWKClient(url, cache_keys=True, lifespan=3600, timeout=10)


def _signing_key(token: str):
    """The public key the token names (a seam for the tests)."""
    return _jwks(f"{team_url()}/cdn-cgi/access/certs").get_signing_key_from_jwt(token).key


def check(headers) -> str | None:
    """None when the request may proceed, else why it is refused. Fails closed. Blocking (the first
    call, and one an hour after, fetches Cloudflare's keys): run it in a thread from async code."""
    if not configured():
        return None
    if half_set():
        return "Cloudflare Access is half set up (MARGIN_ACCESS_TEAM and MARGIN_ACCESS_AUD go together)"
    if internal(headers):
        return None
    token = headers.get(HEADER)
    if not token:
        return "missing Cloudflare Access token"
    import jwt

    try:
        claims = jwt.decode(
            token,
            _signing_key(token),
            algorithms=["RS256"],
            audience=audience(),
            issuer=team_url(),
            options={"require": ["exp", "iat", "aud", "iss"]},
        )
    except Exception as e:  # noqa: BLE001 - bad signature, expired, wrong audience, or the keys could not be fetched
        return f"invalid Cloudflare Access token ({type(e).__name__})"
    emails = allowed_emails()
    if emails and (claims.get("email") or "").lower() not in emails:
        return "this account is not allowed"
    return None


def describe() -> str:
    if not configured():
        return "off (no Cloudflare Access in front of this server)"
    if half_set():
        return "HALF SET UP: MARGIN_ACCESS_TEAM and MARGIN_ACCESS_AUD go together; until both are set every request is refused"
    emails = allowed_emails()
    return (f"on: every request needs a valid Cloudflare Access token from {team_url()}" + (f", for {len(emails)} allowed account(s)" if emails else "")
            + ("; Claude's MCP container may call past it with MARGIN_INTERNAL_TOKEN" if internal_token() else ""))
