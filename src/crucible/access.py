"""Cloudflare Access check, for a server published behind Cloudflare Access (as at crucible.rdwhite.fyi).

Cloudflare Access puts a login in front of the hostname and adds a signed token (a JWT, header
Cf-Access-Jwt-Assertion) to every request it lets through. Verifying it here means the server refuses anything
that did not pass the login, even if the Access policy is later loosened by mistake or something reaches the
container another way (another container on the same Docker network, say).

On when CRUCIBLE_ACCESS_TEAM (the team domain, e.g. example.cloudflareaccess.com) and CRUCIBLE_ACCESS_AUD (the
Access application's audience tag) are set; a server on 127.0.0.1 or a tailnet needs neither. One without the other
is a mistake, answered by refusing every request rather than by letting every request through.
CRUCIBLE_ACCESS_EMAILS, comma separated, optionally narrows it to those accounts. These are read from the
environment only, never from config.toml: the Settings page edits that file, and a check the page could switch
off would protect nothing.
"""

from __future__ import annotations

import os
from functools import lru_cache

HEADER = "Cf-Access-Jwt-Assertion"


def team_url() -> str | None:
    team = (os.environ.get("CRUCIBLE_ACCESS_TEAM") or "").strip().lower().removeprefix("https://").strip("/")
    if not team:
        return None
    return f"https://{team if '.' in team else team + '.cloudflareaccess.com'}"


def audience() -> str:
    return (os.environ.get("CRUCIBLE_ACCESS_AUD") or "").strip()


def configured() -> bool:
    """Whether the check is on: when either variable is set (only one of them refuses everything)."""
    return bool(team_url() or audience())


def half_set() -> bool:
    return configured() and not (team_url() and audience())


def allowed_emails() -> set[str]:
    return {e.strip().lower() for e in (os.environ.get("CRUCIBLE_ACCESS_EMAILS") or "").split(",") if e.strip()}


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
        return "Cloudflare Access is half set up (CRUCIBLE_ACCESS_TEAM and CRUCIBLE_ACCESS_AUD go together)"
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
        return "HALF SET UP: CRUCIBLE_ACCESS_TEAM and CRUCIBLE_ACCESS_AUD go together; until both are set every request is refused"
    emails = allowed_emails()
    return f"on: every request needs a valid Cloudflare Access token from {team_url()}" + (f", for {len(emails)} allowed account(s)" if emails else "")
