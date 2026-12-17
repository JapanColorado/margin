"""The configuration as the Settings page edits it: config.toml changed in place with its
comments kept, validation before anything is written, environment variables shown as locks,
the API key, the access token, and the plan / API switch taking effect without a restart."""

from __future__ import annotations

import os
import stat

import pytest
from fastapi.testclient import TestClient

from margin import config as cfg
from margin import llm as llm_mod
from margin.api.app import create_app


@pytest.fixture
def client(env, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    for var in ("MARGIN_TOKEN", "MARGIN_MAX_JOB_USD", "MARGIN_CONCURRENCY", "MARGIN_PREPARE_AUTO", "MARGIN_MODEL_SOLVER"):
        monkeypatch.delenv(var, raising=False)
    cfg._ENV_KEY.clear()
    with TestClient(create_app()) as c:
        yield c
    cfg._ENV_KEY.clear()


def test_view_lists_values_defaults_and_roles(client):
    v = client.get("/api/config").json()
    assert v["path"].endswith("config.toml")
    f = v["fields"]["limits.max_job_usd"]
    assert f["value"] == 40.0 and f["default"] == 40.0 and f["locked"] is None and f["kind"] == "float"
    assert v["fields"]["auth.mode"]["value"] == "subscription" and v["fields"]["auth.mode"]["choices"] == ["subscription", "api_key"]
    assert "server.token" not in v["fields"], "the token's value is never sent"
    assert v["token"] == {"set": False, "locked": None}
    assert v["api_key"] == {"source": None, "hint": None}
    smith = next(r for r in v["roles"] if r["role"] == "smith")
    assert smith["model"] == cfg.DEFAULT_MODELS["smith"] and smith["effort"] == cfg.DEFAULT_EFFORT["smith"]
    assert set(cfg.KNOWN_MODELS) <= set(v["models"]) and "max" in v["efforts"]


def test_edit_keeps_comments_and_takes_effect(client, env):
    s, _db, _ = env
    r = client.put("/api/config", json={"values": {"limits.max_job_usd": 55, "review.target_retention": 0.85, "calibration.levels": [0.5, 0.75, 0.9], "models.grader": "claude-sonnet-5-5"}})
    assert r.status_code == 200, r.text
    text = s.config_path.read_text()
    assert "max_job_usd = 55.0       # stop a job once its list-price-equivalent cost passes this" in text
    assert "# Margin configuration." in text and '# smith = "claude-opus-5-5"' in text, "comments are kept"
    now = cfg.get_settings()
    assert now.max_job_usd == 55.0 and now.target_retention == 0.85 and now.calibration_levels == [0.5, 0.75, 0.9] and now.models["grader"] == "claude-sonnet-5-5"
    assert client.get("/api/settings").json()["target_retention"] == 0.85, "the learner settings see the change at once"
    # None removes the line: the default applies again
    client.put("/api/config", json={"values": {"limits.max_job_usd": None, "models.grader": None}})
    assert cfg.get_settings().max_job_usd == 40.0 and cfg.get_settings().models["grader"] == cfg.DEFAULT_MODELS["grader"]
    assert "max_job_usd" not in s.config_path.read_text()


@pytest.mark.parametrize(
    "values",
    [
        {"limits.max_job_usd": "lots"},
        {"limits.concurrency": 99},
        {"review.target_retention": 0.5},
        {"calibration.levels": [0.9, 0.5, 0.7]},
        {"limits.transcribe": "some"},
        {"tests.chapters_per_test": 0},
        {"stage0.max_concepts": 0},  # below 1
        {"models.solver": cfg.DEFAULT_MODELS["smith"]},  # the blind solver must differ from the author
        {"server.port": 1},
        {"models.nobody": "claude-opus-5-5"},
    ],
)
def test_bad_values_are_refused_and_nothing_is_written(client, env, values):
    s, _db, _ = env
    before = s.config_path.read_text()
    r = client.put("/api/config", json={"values": values})
    assert r.status_code == 422, r.text
    assert s.config_path.read_text() == before


def test_environment_variables_lock_their_fields(client, monkeypatch):
    monkeypatch.setenv("MARGIN_MAX_JOB_USD", "12")
    cfg.reset_settings_cache()
    v = client.get("/api/config").json()
    assert v["fields"]["limits.max_job_usd"] == {**v["fields"]["limits.max_job_usd"], "value": 12.0, "locked": "MARGIN_MAX_JOB_USD"}
    r = client.put("/api/config", json={"values": {"limits.max_job_usd": 30}})
    assert r.status_code == 422 and "MARGIN_MAX_JOB_USD" in r.json()["detail"]


def test_api_mode_needs_a_key_and_a_pasted_key_is_private(client, env):
    s, _db, _ = env
    r = client.put("/api/config", json={"values": {"auth.mode": "api_key"}})
    assert r.status_code == 422 and "no API key" in r.json()["detail"]
    assert cfg.get_settings().auth_mode == "subscription"
    assert client.put("/api/config", json={"api_key": "short"}).status_code == 422

    key = "sk-ant-api03-" + "x" * 30 + "WXYZ"
    v = client.put("/api/config", json={"values": {"auth.mode": "api_key"}, "api_key": key}).json()
    assert v["fields"]["auth.mode"]["value"] == "api_key"
    assert v["api_key"] == {"source": "stored", "hint": "…WXYZ"} and key not in str(v)
    path = cfg.api_key_path(cfg.get_settings())
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    health = {c["name"]: c for c in client.get("/api/health").json()["checks"]}
    assert health["auth"]["ok"] and "Settings page" in health["auth"]["detail"]
    # The saved key cannot be forgotten while it is the only one in use ...
    assert client.put("/api/config", json={"api_key": ""}).status_code == 422
    # ... but can after switching back to the plan.
    v = client.put("/api/config", json={"values": {"auth.mode": "subscription"}, "api_key": ""}).json()
    assert v["fields"]["auth.mode"]["value"] == "subscription" and v["api_key"]["source"] is None and not path.exists()


def test_switching_reconfigures_the_live_client(env, monkeypatch):
    """The real client takes the switch without a restart, and an environment key removed in
    subscription mode is still there for api_key mode."""
    s, _db, _ = env
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-env-" + "k" * 30)
    cfg._ENV_KEY.clear()
    real = llm_mod.AgentSDKLLM(settings=s)
    assert "ANTHROPIC_API_KEY" not in os.environ and real._env == {}, "subscription mode drops the key"
    llm_mod.set_llm(real)
    try:
        cfg.write_config({"auth.mode": "api_key"}, s.home)
        llm_mod.reload_settings()
        assert real.s.auth_mode == "api_key" and real._env["ANTHROPIC_API_KEY"].startswith("sk-ant-env-")
        assert cfg.api_key()[1] == "env"
        cfg.write_config({"auth.mode": "subscription", "limits.concurrency": 5}, s.home)
        llm_mod.reload_settings()
        assert real._env == {} and real._sem._value == 5
    finally:
        cfg._ENV_KEY.clear()


def test_access_token_set_from_the_page_keeps_this_browser_in(client):
    r = client.put("/api/config", json={"values": {"server.token": "s3cret-token"}})
    assert r.status_code == 200 and r.json()["token"]["set"] is True
    assert client.cookies.get("margin_token") == "s3cret-token" or any(c.value == "s3cret-token" for c in client.cookies.jar)
    assert client.get("/api/config").status_code == 200, "the cookie it was given lets it in"
    client.cookies.clear()
    assert client.get("/api/config").status_code == 401
    assert client.put("/api/config", json={"values": {"server.token": None}}, headers={"Authorization": "Bearer s3cret-token"}).json()["token"]["set"] is False


def test_concepts_asked_of_a_chapter_follow_its_length():
    s = cfg.Settings(home=None, words_per_concept=1200, max_concepts=30)
    assert cfg.concept_target(0, s) == 1  # an aim; the Cartographer may still find none
    assert cfg.concept_target(1100, s) == 1
    assert cfg.concept_target(2500, s) == 2
    assert cfg.concept_target(12_000, s) == 10
    assert cfg.concept_target(24_000, s) == 20
    assert cfg.concept_target(100_000, s) == 30
