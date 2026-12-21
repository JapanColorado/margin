"""Cloudflare Access: the server's own check of the token Access adds to each request (access.py)."""

from __future__ import annotations

import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from margin import access

TEAM = "example.cloudflareaccess.com"
AUD = "aud-tag-123"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def token(key=KEY, **over) -> str:
    now = int(time.time())
    claims = {"aud": [AUD], "iss": f"https://{TEAM}", "iat": now, "exp": now + 3600, "email": "owner@example.org", "sub": "u1"}
    claims.update(over)
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, key, algorithm="RS256", headers={"kid": "k1"})


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setenv("MARGIN_ACCESS_TEAM", TEAM)
    monkeypatch.setenv("MARGIN_ACCESS_AUD", AUD)
    monkeypatch.delenv("MARGIN_ACCESS_EMAILS", raising=False)
    # Cloudflare's published keys, without the network.
    monkeypatch.setattr(access, "_signing_key", lambda _t: KEY.public_key())


def test_off_when_neither_is_set_and_closed_when_only_one_is(monkeypatch):
    monkeypatch.delenv("MARGIN_ACCESS_TEAM", raising=False)
    monkeypatch.delenv("MARGIN_ACCESS_AUD", raising=False)
    assert not access.configured() and access.check({}) is None
    for name, value in (("MARGIN_ACCESS_TEAM", TEAM), ("MARGIN_ACCESS_AUD", AUD)):
        monkeypatch.delenv("MARGIN_ACCESS_TEAM", raising=False)
        monkeypatch.delenv("MARGIN_ACCESS_AUD", raising=False)
        monkeypatch.setenv(name, value)
        assert access.configured() and access.half_set(), name
        assert "half set up" in access.check({access.HEADER: token()}), f"only {name}: every request refused"
        assert access.describe().startswith("HALF SET UP")
    monkeypatch.setenv("MARGIN_ACCESS_TEAM", "example")
    assert access.configured() and not access.half_set() and access.team_url() == "https://example.cloudflareaccess.com", "a bare team name is completed"


def test_check_accepts_only_a_valid_token_for_this_application(on, monkeypatch):
    H = access.HEADER
    assert access.check({H: token()}) is None
    assert access.check({}) == "missing Cloudflare Access token"
    assert "InvalidSignatureError" in access.check({H: token(OTHER_KEY)})
    assert "InvalidAudienceError" in access.check({H: token(aud=["someone-elses-app"])})
    assert "InvalidIssuerError" in access.check({H: token(iss="https://evil.cloudflareaccess.com")})
    assert "ExpiredSignatureError" in access.check({H: token(exp=int(time.time()) - 60)})
    assert "MissingRequiredClaimError" in access.check({H: token(exp=None)})
    assert "DecodeError" in access.check({H: "not-a-jwt"})
    unsigned = jwt.encode({"aud": [AUD], "iss": f"https://{TEAM}", "iat": 1, "exp": 2**40}, None, algorithm="none")
    assert access.check({H: unsigned}) is not None, "alg=none is never accepted"

    monkeypatch.setenv("MARGIN_ACCESS_EMAILS", "Owner@Example.org, second@example.org")
    assert access.check({H: token()}) is None, "emails are compared without case"
    assert access.check({H: token(email="stranger@example.org")}) == "this account is not allowed"
    assert access.check({H: token(email=None)}) == "this account is not allowed", "a token without an email (a service token) is not an allowed account"


def test_keys_that_cannot_be_fetched_refuse(on, monkeypatch):
    def unreachable(_t):
        raise jwt.PyJWKClientConnectionError("no route to host")

    monkeypatch.setattr(access, "_signing_key", unreachable)
    assert access.check({access.HEADER: token()}) == "invalid Cloudflare Access token (PyJWKClientConnectionError)", "fails closed"


def test_the_server_refuses_every_request_without_a_valid_token(env, on):
    s = env[0]
    from margin.api.app import create_app

    with TestClient(create_app()) as client:
        r = client.get("/api/books")
        assert r.status_code == 403 and "missing Cloudflare Access token" in r.json()["detail"]
        assert client.get("/").status_code == 403, "the page shell too"
        assert client.get("/api/auth").status_code == 403, "even the one route the access token leaves open"
        good = {access.HEADER: token()}
        assert client.get("/api/books", headers=good).status_code == 200
        assert client.get("/api/books", headers={access.HEADER: token(OTHER_KEY)}).status_code == 403

        # With a Margin token as well, Access is checked first, and both are then required.
        s.server_token = "s3cret-token"
        assert client.get("/api/books").status_code == 403
        assert client.get("/api/books", headers=good).status_code == 401
        assert client.get("/api/books", headers={**good, "Authorization": "Bearer s3cret-token"}).status_code == 200


def test_health_reports_access(env, on, monkeypatch):
    from margin.api.system import health_checks

    check = {c["name"]: c for c in health_checks()}["Cloudflare Access"]
    assert check["detail"].startswith("on:") and TEAM in check["detail"]
    assert check["ok"]
    monkeypatch.delenv("MARGIN_ACCESS_AUD")
    half = {c["name"]: c for c in health_checks()}["Cloudflare Access"]
    assert not half["ok"] and half["detail"].startswith("HALF SET UP")
    monkeypatch.delenv("MARGIN_ACCESS_TEAM")
    assert {c["name"]: c for c in health_checks()}["Cloudflare Access"]["detail"].startswith("off")


INTERNAL = "i" * 40


def test_the_internal_token_lets_claudes_mcp_container_in(env, on, monkeypatch):
    s = env[0]
    from margin.api.app import create_app

    H = access.INTERNAL_HEADER
    with TestClient(create_app()) as client:
        assert client.get("/api/books", headers={H: INTERNAL}).status_code == 403, "unset: the header means nothing"
        monkeypatch.setenv("MARGIN_INTERNAL_TOKEN", "short")
        assert client.get("/api/books", headers={H: "short"}).status_code == 403, "too short to count"
        monkeypatch.setenv("MARGIN_INTERNAL_TOKEN", INTERNAL)
        assert client.get("/api/books", headers={H: INTERNAL}).status_code == 200
        assert client.get("/api/books", headers={H: INTERNAL[:-1] + "j"}).status_code == 403
        assert client.get("/api/books", headers={H: ""}).status_code == 403
        s.server_token = "s3cret-token"
        assert client.get("/api/books", headers={H: INTERNAL}).status_code == 200, "past server.token too"
        assert client.get("/api/books", headers={access.HEADER: token()}).status_code == 401
        assert "MARGIN_INTERNAL_TOKEN" in access.describe()
        monkeypatch.delenv("MARGIN_ACCESS_AUD")
        assert client.get("/api/books", headers={H: INTERNAL}).status_code == 403, "half set up still refuses everything"
