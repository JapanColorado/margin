"""Configuration: defaults <- $CRUCIBLE_HOME/config.toml <- environment.

The one switch that matters most is the auth mode:

    [auth]
    mode = "subscription"      # or "api_key"

or, for a single run, ``CRUCIBLE_AUTH_MODE=api_key``.
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

# Role -> model. The design doc routes offline generation to Opus; the build moved the author
# roles to Sonnet and transcription to Haiku on 29 November 2026 because Opus authoring was about
# 85% of the measured cost. The Verifier still gates everything, and the blind solver moved to
# Opus so that it stays a different model from the author.
DEFAULT_MODELS = {
    "structure": "claude-haiku-5-5",  # chapter detection when a PDF has no bookmarks
    "transcribe": "claude-haiku-5-5",  # page -> Markdown + LaTeX
    "cartographer": "claude-sonnet-5-5",  # knowledge components + edges
    "smith": "claude-sonnet-5-5",  # scenarios, sims, items
    "solver": "claude-opus-5-5",  # independent blind solve (must differ from smith's model)
    "tutor": "claude-sonnet-5-5",  # in-session bridge text
    "grader": "claude-haiku-5-5",  # short free-text answers against a rubric
    "examiner": "claude-sonnet-5-5",  # oral explanations, capstones, arguments put to the apprentice
    "apprentice": "claude-sonnet-5-5",  # the Flawed Apprentice's in-character replies
    "profiler": "claude-sonnet-5-5",  # interests and prior knowledge from a (redacted) chat export
    "adjudicator": "claude-fable-5-2",  # author vs independent solver, on scene / quantum items only
}

DEFAULT_EFFORT = {
    "structure": "low",
    "transcribe": "low",
    "cartographer": "high",
    "smith": "high",
    "solver": "medium",
    "tutor": "low",
    "grader": "low",
    "examiner": "medium",
    "apprentice": "low",
    "profiler": "low",
    "adjudicator": "high",
}

DEFAULT_CONFIG_TOML = """\
# Crucible configuration. Delete any line to fall back to the built-in default.

[auth]
# "subscription": use the Claude plan you are signed in to with `claude` (personal use on
#                 your own machine). Any ANTHROPIC_API_KEY in the environment is ignored.
# "api_key":      bill a Console API key instead; reads ANTHROPIC_API_KEY.
mode = "subscription"

[limits]
concurrency = 3          # parallel model calls during ingestion
max_job_usd = 40.0       # stop a job once its list-price-equivalent cost passes this
transcribe = "auto"      # "auto": only pages with math/tables/little text go to the model
                         # "all": every page; "none": local text extraction only

[stage0]
target_concepts = 15     # concepts per chapter
variants_per_concept = 3
sealed_fraction = 0.25   # share of end-of-chapter problems held out
sealed_delays_days = [7] # one disjoint sealed form per delay; the full protocol uses [1, 7, 28]

[diagnostic]
time_budget_min = 30
max_items = 40
items_per_node = 2       # 1 diagnostic item + 1 sealed check item

[review]
target_retention = 0.9   # a concept comes up for review when predicted recall falls below this
warm_recall = 5          # retrieval items that open a session
stock = 2                # fresh, never-seen items kept in reserve for each concept you have studied

[session]
minutes = 45
days_per_week = 5

[prepare]
auto = true              # write tomorrow's material after a session ends, when stock runs low
max_usd_per_day = 3.0    # cap on that background generation (list-price equivalent)
lookahead_days = 3

[apprentice]
clean_share = 0.25       # share of apprentice solutions that contain no bug
max_turns = 3

[calibration]
levels = [0.4, 0.7, 0.95] # the probability each confidence tap stands for (low, medium, high)

[verify]
adjudicate = "rich"      # "rich": a third model adjudicates author-vs-solver disputes on scene and
                         # quantum scenarios; "all": on every item; "off"

[server]
token = ""               # set this before exposing the server beyond 127.0.0.1 (e.g. over Tailscale)

# [models]               # override any role's model
# smith = "claude-opus-5-5"   # if you move smith, keep solver on a different model
# [effort]
# smith = "high"
"""


@dataclass
class Settings:
    home: Path
    auth_mode: str = "subscription"
    models: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_MODELS))
    effort: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_EFFORT))
    concurrency: int = 3
    max_job_usd: float = 40.0
    transcribe: str = "auto"
    target_concepts: int = 15
    variants_per_concept: int = 3
    sealed_fraction: float = 0.25
    sealed_delays_days: list[int] = field(default_factory=lambda: [7])
    diag_time_budget_min: int = 30
    diag_max_items: int = 40
    diag_items_per_node: int = 2
    # Stage 2+
    target_retention: float = 0.9
    warm_recall: int = 5
    review_stock: int = 2
    session_minutes: int = 45
    days_per_week: int = 5
    prepare_auto: bool = True
    prepare_max_usd_per_day: float = 3.0
    prepare_lookahead_days: int = 3
    apprentice_clean_share: float = 0.25
    apprentice_max_turns: int = 3
    calibration_levels: list[float] = field(default_factory=lambda: [0.4, 0.7, 0.95])
    adjudicate: str = "rich"
    server_token: str = ""

    @property
    def db_path(self) -> Path:
        return self.home / "crucible.db"

    @property
    def books_dir(self) -> Path:
        return self.home / "books"

    @property
    def config_path(self) -> Path:
        return self.home / "config.toml"


def default_home() -> Path:
    if os.environ.get("CRUCIBLE_HOME"):
        return Path(os.environ["CRUCIBLE_HOME"]).expanduser()
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "crucible"


def load_settings(home: Path | None = None) -> Settings:
    home = home or default_home()
    s = Settings(home=home)
    raw: dict = {}
    if s.config_path.exists():
        raw = tomllib.loads(s.config_path.read_text())
    s.auth_mode = raw.get("auth", {}).get("mode", s.auth_mode)
    s.models.update(raw.get("models", {}))
    s.effort.update(raw.get("effort", {}))
    lim = raw.get("limits", {})
    s.concurrency = int(lim.get("concurrency", s.concurrency))
    s.max_job_usd = float(lim.get("max_job_usd", s.max_job_usd))
    s.transcribe = lim.get("transcribe", s.transcribe)
    st0 = raw.get("stage0", {})
    s.target_concepts = int(st0.get("target_concepts", s.target_concepts))
    s.variants_per_concept = int(st0.get("variants_per_concept", s.variants_per_concept))
    s.sealed_fraction = float(st0.get("sealed_fraction", s.sealed_fraction))
    s.sealed_delays_days = [int(d) for d in st0.get("sealed_delays_days", s.sealed_delays_days)]
    dg = raw.get("diagnostic", {})
    s.diag_time_budget_min = int(dg.get("time_budget_min", s.diag_time_budget_min))
    s.diag_max_items = int(dg.get("max_items", s.diag_max_items))
    s.diag_items_per_node = int(dg.get("items_per_node", s.diag_items_per_node))

    rv = raw.get("review", {})
    s.target_retention = float(rv.get("target_retention", s.target_retention))
    s.warm_recall = int(rv.get("warm_recall", s.warm_recall))
    s.review_stock = int(rv.get("stock", s.review_stock))
    se = raw.get("session", {})
    s.session_minutes = int(se.get("minutes", s.session_minutes))
    s.days_per_week = int(se.get("days_per_week", s.days_per_week))
    pr = raw.get("prepare", {})
    s.prepare_auto = bool(pr.get("auto", s.prepare_auto))
    s.prepare_max_usd_per_day = float(pr.get("max_usd_per_day", s.prepare_max_usd_per_day))
    s.prepare_lookahead_days = int(pr.get("lookahead_days", s.prepare_lookahead_days))
    ap = raw.get("apprentice", {})
    s.apprentice_clean_share = float(ap.get("clean_share", s.apprentice_clean_share))
    s.apprentice_max_turns = int(ap.get("max_turns", s.apprentice_max_turns))
    levels = [float(x) for x in raw.get("calibration", {}).get("levels", s.calibration_levels)]
    if len(levels) == 3 and all(0 < x < 1 for x in levels) and levels == sorted(levels):
        s.calibration_levels = levels
    s.adjudicate = raw.get("verify", {}).get("adjudicate", s.adjudicate)
    s.server_token = str(raw.get("server", {}).get("token", s.server_token) or "")

    # Environment wins over the file.
    if os.environ.get("CRUCIBLE_TOKEN"):
        s.server_token = os.environ["CRUCIBLE_TOKEN"]
    if os.environ.get("CRUCIBLE_PREPARE_AUTO"):
        s.prepare_auto = os.environ["CRUCIBLE_PREPARE_AUTO"].lower() in ("1", "true", "yes", "on")
    if os.environ.get("CRUCIBLE_AUTH_MODE"):
        s.auth_mode = os.environ["CRUCIBLE_AUTH_MODE"]
    if os.environ.get("CRUCIBLE_CONCURRENCY"):
        s.concurrency = int(os.environ["CRUCIBLE_CONCURRENCY"])
    if os.environ.get("CRUCIBLE_MAX_JOB_USD"):
        s.max_job_usd = float(os.environ["CRUCIBLE_MAX_JOB_USD"])
    for role in list(s.models):  # e.g. CRUCIBLE_EFFORT_SMITH=medium, CRUCIBLE_MODEL_SOLVER=claude-haiku-5-5
        if os.environ.get(f"CRUCIBLE_MODEL_{role.upper()}"):
            s.models[role] = os.environ[f"CRUCIBLE_MODEL_{role.upper()}"]
        if os.environ.get(f"CRUCIBLE_EFFORT_{role.upper()}"):
            s.effort[role] = os.environ[f"CRUCIBLE_EFFORT_{role.upper()}"]
    if s.auth_mode not in ("subscription", "api_key"):
        raise ValueError(f"auth.mode must be 'subscription' or 'api_key', got {s.auth_mode!r}")
    if s.adjudicate not in ("off", "rich", "all"):
        raise ValueError(f"verify.adjudicate must be off|rich|all, got {s.adjudicate!r}")
    if not 0.7 <= s.target_retention <= 0.97:
        raise ValueError("review.target_retention must be between 0.7 and 0.97")
    if s.transcribe not in ("auto", "all", "none"):
        raise ValueError(f"limits.transcribe must be auto|all|none, got {s.transcribe!r}")
    return s


def ensure_home(s: Settings) -> None:
    s.home.mkdir(parents=True, exist_ok=True)
    s.books_dir.mkdir(parents=True, exist_ok=True)
    if not s.config_path.exists():
        s.config_path.write_text(DEFAULT_CONFIG_TOML)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    s = load_settings()
    ensure_home(s)
    return s


def reset_settings_cache() -> None:
    get_settings.cache_clear()
