"""Configuration: defaults <- $MARGIN_HOME/config.toml <- environment.

The one switch that matters most is the auth mode:

    [auth]
    mode = "subscription"      # or "api_key"

or, for a single run, ``MARGIN_AUTH_MODE=api_key``.
"""

from __future__ import annotations

import os
import re
import tomllib
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

# Role -> model (docs/reference.md, section 3). Authoring is on Sonnet and transcription on Haiku
# for cost; the blind solver is on Opus so that it stays a different model from the author.
DEFAULT_MODELS = {
    "structure": "claude-haiku-5-5",  # chapter detection when a PDF has no bookmarks
    "transcribe": "claude-haiku-5-5",  # page -> Markdown + LaTeX
    "cartographer": "claude-sonnet-5-5",  # knowledge components + edges
    "smith": "claude-sonnet-5-5",  # practice problems, review stock, Reader stops, unseen tests
    "solver": "claude-opus-5-5",  # independent blind solve (must differ from smith's model)
    "grader": "claude-haiku-5-5",  # short free-text answers against a rubric
    "varier": "claude-sonnet-5-5",  # a card's new version after an attempt (cards/variants.py), checked by the solver
    "maker": "claude-sonnet-5-5",  # Make a deck / Improve with Claude: drafts of cards (cards/maker.py), calculation and choice cards checked by the solver
    # Chats (chat.py), on Opus as Study Reader's were.
    "chat": "claude-opus-5-5",  # the chat beside the Reader and Practice (a chat may pick its own)
    "titler": "claude-haiku-5-5",  # a chat's title, from its first exchange
    "narrator": "claude-haiku-5-5",  # read-aloud: a table or dense formula put into words (audio/narrate.py)
}

DEFAULT_EFFORT = {
    "structure": "low",
    "transcribe": "low",
    "cartographer": "high",
    "smith": "high",
    "solver": "medium",
    "grader": "low",
    "varier": "medium",
    "maker": "medium",
    "chat": "medium",
    "titler": "low",
    "narrator": "low",
}

# Read-aloud (audio/): Kokoro's voices on Colab (audio/colab.py), as Study Reader offered them.
KOKORO_VOICES = {
    "af_heart": "Heart (US)", "af_bella": "Bella (US)", "af_nicole": "Nicole (US)", "af_sarah": "Sarah (US)",
    "am_michael": "Michael (US)", "am_fenrir": "Fenrir (US)", "am_puck": "Puck (US)", "bf_emma": "Emma (UK)",
    "bf_isabella": "Isabella (UK)", "bm_george": "George (UK)", "bm_fable": "Fable (UK)",
}  # fmt: skip
COLAB_GPUS = ("T4", "L4", "G4", "A100")


def concept_target(words: int, s: "Settings") -> int:
    """How many concepts to aim for in a chapter with this many words of reading: one per
    `words_per_concept`, at least 1 and at most `max_concepts`. Only an aim: the Cartographer is
    told a chapter that develops nothing (an introduction, a preview) has none, so a short chapter
    is never padded out to a count (prompts.CARTOGRAPHER_TASK)."""
    return max(1, min(s.max_concepts, round(words / max(s.words_per_concept, 1))))


DEFAULT_CONFIG_TOML = """\
# Margin configuration. Delete any line to fall back to the built-in default.

[auth]
# How builds (and everything but chats) reach Claude:
# "subscription": use the Claude plan you are signed in to with `claude` (personal use on
#                 your own machine). Any ANTHROPIC_API_KEY in the environment is kept from it.
# "api_key":      bill a Console API key instead; reads ANTHROPIC_API_KEY.
# Chats always use the API key (ANTHROPIC_API_KEY, or the key saved on the Settings page).
mode = "subscription"

[chat]
# Chats and their titles call the Messages API with the API key, billed to its Console
# organization, whatever the auth mode.
monthly_usd = 50.0       # a new chat message is refused once this calendar month's chats cost this much

[limits]
concurrency = 3          # parallel model calls during ingestion
max_job_usd = 40.0       # stop a job once its list-price-equivalent cost passes this
transcribe = "auto"      # "auto": only pages with math/tables/little text go to the model
                         # "all": every page; "none": local text extraction only

[stage0]
words_per_concept = 1200 # concepts to find in a chapter: about one per this many words of its reading
max_concepts = 30        # and never more than this many
variants_per_concept = 3
sealed_fraction = 0.25   # share of end-of-chapter problems held out for the unseen tests

[tests]
chapters_per_test = 5    # an unseen test once this many chapters of a book are read since its last one
delay_days = 7           # it opens this many days after the last of those chapters is read

[diagnostic]
time_budget_min = 30
max_items = 40
items_per_node = 2       # 1 diagnostic item + 1 sealed check item

[review]
target_retention = 0.9   # a concept comes up for review when predicted recall falls below this
stock = 2                # fresh, never-seen items kept in reserve for each concept you have studied
new_concepts_per_day = 5 # concepts read (or left borderline by the placement quiz) that start in Practice a day
max_reviews_per_day = 50 # due reviews (concepts and cards) a day, least remembered first; the rest wait for later days

[session]
minutes = 45             # a new plan's minutes a day, and days a week
days_per_week = 5

[prepare]
auto = true              # write upcoming material as you read (the next sections), and review stock when it runs low
max_usd_per_day = 3.0    # cap on that background generation (list-price equivalent)
lookahead_days = 3       # review stock is written for concepts due within this many days
ahead_units = 2          # sections after the one being read whose questions and practice are written ahead
formula_cards = true     # a card for each concept read whose key formula the book states (deck Formulas::<book>)

[calibration]
levels = [0.4, 0.7, 0.95] # the probability each confidence tap stands for (low, medium, high)

[cards]
new_per_day = 20         # new cards introduced a day, across all decks
desired_retention = 0.9  # a card comes back when its chance of being recalled falls to this
variants = true          # after an attempt, a verified new version (new numbers, new choices)

[rewards]
enabled = true           # XP, streaks, the daily goal and achievements (kept either way; this shows them)
daily_goal = 20          # attempts a day

[server]
token = ""               # set this before exposing the server beyond 127.0.0.1 (e.g. over Tailscale)

[read_aloud]
voice = "af_heart"       # Kokoro's voice for audio rendered on Colab
speed = 2.3              # reading speed (1 is Kokoro's own; audio is made at up to 1.3 and played faster)
skip_silence = true      # shorten the pauses inside rendered sentences
gpu = "T4"               # the Colab GPU rendering uses: T4, L4, G4 or A100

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
    words_per_concept: int = 1200
    max_concepts: int = 30
    variants_per_concept: int = 3
    sealed_fraction: float = 0.25
    tests_chapters_per_test: int = 5
    tests_delay_days: int = 7
    diag_time_budget_min: int = 30
    diag_max_items: int = 40
    diag_items_per_node: int = 2
    # Stage 2+
    target_retention: float = 0.9
    review_stock: int = 2
    new_concepts_per_day: int = 5
    max_reviews_per_day: int = 50
    session_minutes: int = 45
    days_per_week: int = 5
    prepare_auto: bool = True
    prepare_max_usd_per_day: float = 3.0
    prepare_lookahead_days: int = 3
    prepare_ahead_units: int = 2
    prepare_formula_cards: bool = True
    calibration_levels: list[float] = field(default_factory=lambda: [0.4, 0.7, 0.95])
    server_token: str = ""
    # Cards (cards/) and rewards (rewards.py)
    cards_new_per_day: int = 20
    cards_desired_retention: float = 0.9
    cards_variants: bool = True
    rewards_enabled: bool = True
    rewards_daily_goal: int = 20
    # Chats (chat.py): what they may cost a calendar month, in the learner's time zone
    chat_monthly_usd: float = 50.0
    # Read-aloud (audio/)
    read_voice: str = "af_heart"
    read_speed: float = 2.3
    read_skip_silence: bool = True
    read_gpu: str = "T4"

    @property
    def db_path(self) -> Path:
        return self.home / "margin.db"

    @property
    def books_dir(self) -> Path:
        return self.home / "books"

    @property
    def config_path(self) -> Path:
        return self.home / "config.toml"


def default_home() -> Path:
    if os.environ.get("MARGIN_HOME"):
        return Path(os.environ["MARGIN_HOME"]).expanduser()
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "margin"


def load_settings(home: Path | None = None, raw: dict | None = None) -> Settings:
    """`raw`: an already parsed config.toml to use instead of the file (the editor validates a
    change this way before writing it)."""
    home = home or default_home()
    s = Settings(home=home)
    if raw is None:
        raw = tomllib.loads(s.config_path.read_text()) if s.config_path.exists() else {}
    s.auth_mode = raw.get("auth", {}).get("mode", s.auth_mode)
    # Roles the code no longer has (an old file's adjudicator, profiler, examiner, apprentice) are
    # ignored, as are sections it no longer reads ([apprentice]).
    s.models.update({k: v for k, v in raw.get("models", {}).items() if k in DEFAULT_MODELS})
    s.effort.update({k: v for k, v in raw.get("effort", {}).items() if k in DEFAULT_EFFORT})
    lim = raw.get("limits", {})
    s.concurrency = int(lim.get("concurrency", s.concurrency))
    s.max_job_usd = float(lim.get("max_job_usd", s.max_job_usd))
    s.transcribe = lim.get("transcribe", s.transcribe)
    st0 = raw.get("stage0", {})
    s.words_per_concept = int(st0.get("words_per_concept", s.words_per_concept))
    s.max_concepts = int(st0.get("max_concepts", s.max_concepts))
    s.variants_per_concept = int(st0.get("variants_per_concept", s.variants_per_concept))
    s.sealed_fraction = float(st0.get("sealed_fraction", s.sealed_fraction))
    # (An old file's stage0.sealed_delays_days, one test per chapter per delay, is ignored, and so is
    # its stage0.target_concepts, one count for every chapter, now words_per_concept and max_concepts.)
    ts = raw.get("tests", {})
    s.tests_chapters_per_test = int(ts.get("chapters_per_test", s.tests_chapters_per_test))
    s.tests_delay_days = int(ts.get("delay_days", s.tests_delay_days))
    dg = raw.get("diagnostic", {})
    s.diag_time_budget_min = int(dg.get("time_budget_min", s.diag_time_budget_min))
    s.diag_max_items = int(dg.get("max_items", s.diag_max_items))
    s.diag_items_per_node = int(dg.get("items_per_node", s.diag_items_per_node))

    rv = raw.get("review", {})
    s.target_retention = float(rv.get("target_retention", s.target_retention))
    s.review_stock = int(rv.get("stock", s.review_stock))
    s.new_concepts_per_day = int(rv.get("new_concepts_per_day", s.new_concepts_per_day))
    s.max_reviews_per_day = int(rv.get("max_reviews_per_day", s.max_reviews_per_day))
    se = raw.get("session", {})
    s.session_minutes = int(se.get("minutes", s.session_minutes))
    s.days_per_week = int(se.get("days_per_week", s.days_per_week))
    pr = raw.get("prepare", {})
    s.prepare_auto = bool(pr.get("auto", s.prepare_auto))
    s.prepare_max_usd_per_day = float(pr.get("max_usd_per_day", s.prepare_max_usd_per_day))
    s.prepare_lookahead_days = int(pr.get("lookahead_days", s.prepare_lookahead_days))
    s.prepare_ahead_units = int(pr.get("ahead_units", s.prepare_ahead_units))
    s.prepare_formula_cards = bool(pr.get("formula_cards", s.prepare_formula_cards))
    levels = [float(x) for x in raw.get("calibration", {}).get("levels", s.calibration_levels)]
    if len(levels) == 3 and all(0 < x < 1 for x in levels) and levels == sorted(levels):
        s.calibration_levels = levels
    s.server_token = str(raw.get("server", {}).get("token", s.server_token) or "")
    cd = raw.get("cards", {})
    s.cards_new_per_day = int(cd.get("new_per_day", s.cards_new_per_day))
    s.cards_desired_retention = float(cd.get("desired_retention", s.cards_desired_retention))
    s.cards_variants = bool(cd.get("variants", s.cards_variants))
    rw = raw.get("rewards", {})
    s.rewards_enabled = bool(rw.get("enabled", s.rewards_enabled))
    s.rewards_daily_goal = int(rw.get("daily_goal", s.rewards_daily_goal))
    s.chat_monthly_usd = float(raw.get("chat", {}).get("monthly_usd", s.chat_monthly_usd))
    ra = raw.get("read_aloud", {})
    s.read_voice = str(ra.get("voice", s.read_voice))
    s.read_speed = float(ra.get("speed", s.read_speed))
    s.read_skip_silence = bool(ra.get("skip_silence", s.read_skip_silence))
    s.read_gpu = str(ra.get("gpu", s.read_gpu))

    # Environment wins over the file.
    if os.environ.get("MARGIN_TOKEN"):
        s.server_token = os.environ["MARGIN_TOKEN"]
    if os.environ.get("MARGIN_PREPARE_AUTO"):
        s.prepare_auto = os.environ["MARGIN_PREPARE_AUTO"].lower() in ("1", "true", "yes", "on")
    if os.environ.get("MARGIN_AUTH_MODE"):
        s.auth_mode = os.environ["MARGIN_AUTH_MODE"]
    if os.environ.get("MARGIN_CONCURRENCY"):
        s.concurrency = int(os.environ["MARGIN_CONCURRENCY"])
    if os.environ.get("MARGIN_MAX_JOB_USD"):
        s.max_job_usd = float(os.environ["MARGIN_MAX_JOB_USD"])
    for role in list(s.models):  # e.g. MARGIN_EFFORT_SMITH=medium, MARGIN_MODEL_SOLVER=claude-haiku-5-5
        if os.environ.get(f"MARGIN_MODEL_{role.upper()}"):
            s.models[role] = os.environ[f"MARGIN_MODEL_{role.upper()}"]
        if os.environ.get(f"MARGIN_EFFORT_{role.upper()}"):
            s.effort[role] = os.environ[f"MARGIN_EFFORT_{role.upper()}"]
    if s.auth_mode not in ("subscription", "api_key"):
        raise ValueError(f"auth.mode must be 'subscription' or 'api_key', got {s.auth_mode!r}")
    if not 0.7 <= s.target_retention <= 0.97:
        raise ValueError("review.target_retention must be between 0.7 and 0.97")
    if s.transcribe not in ("auto", "all", "none"):
        raise ValueError(f"limits.transcribe must be auto|all|none, got {s.transcribe!r}")
    if not 0.7 <= s.cards_desired_retention <= 0.99:
        raise ValueError("cards.desired_retention must be between 0.7 and 0.99")
    if s.chat_monthly_usd < 0:
        raise ValueError("chat.monthly_usd must be 0 or more")
    if s.read_voice not in KOKORO_VOICES or s.read_gpu not in COLAB_GPUS or not 0.5 <= s.read_speed <= 3.0:
        raise ValueError("read_aloud: voice must be one of Kokoro's, gpu one of T4, L4, G4, A100, and speed between 0.5 and 3")
    if s.words_per_concept < 1 or s.max_concepts < 1:
        raise ValueError("stage0.words_per_concept and stage0.max_concepts must be 1 or more")
    if s.new_concepts_per_day < 0 or s.max_reviews_per_day < 0:
        raise ValueError("review.new_concepts_per_day and review.max_reviews_per_day must be 0 or more")
    if s.tests_chapters_per_test < 1 or s.tests_delay_days < 0:
        raise ValueError("tests.chapters_per_test must be 1 or more, and tests.delay_days 0 or more")
    if s.cards_new_per_day < 0 or s.rewards_daily_goal < 1:
        raise ValueError("cards.new_per_day must be 0 or more, and rewards.daily_goal 1 or more")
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


# ---------------------------------------------------------------------- the API key

# In subscription mode the LLM layer removes ANTHROPIC_API_KEY from this process's environment
# (so Claude Code, which would put it ahead of the plan's login, never sees it). It is kept here:
# chats use it in either mode (llm.ChatAPI passes it to the SDK client, never through the
# environment), and switching to api_key mode from the Settings page works without a restart.
_ENV_KEY: dict[str, str] = {}


def stash_env_api_key() -> None:
    """Remember the environment's ANTHROPIC_API_KEY, if any, before it is removed."""
    if os.environ.get("ANTHROPIC_API_KEY"):
        _ENV_KEY["key"] = os.environ["ANTHROPIC_API_KEY"]


def api_key_path(s: Settings) -> Path:
    return s.home / "api_key"


def api_key(s: Settings | None = None) -> tuple[str | None, str | None]:
    """(key, source): the environment's ANTHROPIC_API_KEY first, then a key saved from the
    Settings page (`$MARGIN_HOME/api_key`, mode 0600). (None, None) when there is neither."""
    s = s or get_settings()
    key = os.environ.get("ANTHROPIC_API_KEY") or _ENV_KEY.get("key")
    if key:
        return key, "env"
    p = api_key_path(s)
    if p.exists():
        key = p.read_text(encoding="utf-8").strip()
        if key:
            return key, "stored"
    return None, None


def store_api_key(s: Settings, key: str | None) -> None:
    """Save a key pasted on the Settings page (readable by this user only), or forget it."""
    p = api_key_path(s)
    if not key:
        p.unlink(missing_ok=True)
        return
    s.home.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(key.strip() + "\n")
    os.chmod(p, 0o600)


# ---------------------------------------------------------------------- editing config.toml

KNOWN_MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
EFFORTS = ["low", "medium", "high", "xhigh", "max"]


@dataclass(frozen=True)
class Field:
    """One value the Settings page may change: its place in config.toml, the Settings attribute
    it lands in, its type and bounds, and the environment variable that overrides it."""

    key: str  # "section.name" in config.toml
    attr: str
    kind: str  # int | float | bool | enum | str | floats | ints
    lo: float | None = None
    hi: float | None = None
    choices: tuple[str, ...] = ()
    env: str | None = None
    min_len: int = 0
    max_len: int = 0


FIELDS: list[Field] = [
    Field("auth.mode", "auth_mode", "enum", choices=("subscription", "api_key"), env="MARGIN_AUTH_MODE"),
    Field("server.token", "server_token", "str", env="MARGIN_TOKEN"),
    Field("limits.max_job_usd", "max_job_usd", "float", 0.5, 1000, env="MARGIN_MAX_JOB_USD"),
    Field("limits.concurrency", "concurrency", "int", 1, 8, env="MARGIN_CONCURRENCY"),
    Field("limits.transcribe", "transcribe", "enum", choices=("auto", "all", "none")),
    Field("chat.monthly_usd", "chat_monthly_usd", "float", 0, 1000),
    Field("prepare.auto", "prepare_auto", "bool", env="MARGIN_PREPARE_AUTO"),
    Field("prepare.max_usd_per_day", "prepare_max_usd_per_day", "float", 0, 100),
    Field("prepare.lookahead_days", "prepare_lookahead_days", "int", 1, 14),
    Field("prepare.ahead_units", "prepare_ahead_units", "int", 1, 4),
    Field("prepare.formula_cards", "prepare_formula_cards", "bool"),
    Field("review.target_retention", "target_retention", "float", 0.7, 0.97),
    Field("review.stock", "review_stock", "int", 0, 6),
    Field("review.new_concepts_per_day", "new_concepts_per_day", "int", 0, 100),
    Field("review.max_reviews_per_day", "max_reviews_per_day", "int", 0, 9999),
    Field("calibration.levels", "calibration_levels", "floats", 0.01, 0.99, min_len=3, max_len=3),
    Field("session.minutes", "session_minutes", "int", 10, 240),
    Field("diagnostic.time_budget_min", "diag_time_budget_min", "int", 5, 120),
    Field("diagnostic.max_items", "diag_max_items", "int", 5, 120),
    Field("stage0.words_per_concept", "words_per_concept", "int", 300, 5000),
    Field("stage0.max_concepts", "max_concepts", "int", 1, 60),
    Field("stage0.variants_per_concept", "variants_per_concept", "int", 1, 6),
    Field("stage0.sealed_fraction", "sealed_fraction", "float", 0, 0.5),
    Field("tests.chapters_per_test", "tests_chapters_per_test", "int", 1, 30),
    Field("tests.delay_days", "tests_delay_days", "int", 0, 90),
    Field("cards.new_per_day", "cards_new_per_day", "int", 0, 500),
    Field("cards.desired_retention", "cards_desired_retention", "float", 0.7, 0.99),
    Field("cards.variants", "cards_variants", "bool"),
    Field("rewards.enabled", "rewards_enabled", "bool"),
    Field("rewards.daily_goal", "rewards_daily_goal", "int", 1, 500),
    Field("read_aloud.voice", "read_voice", "enum", choices=tuple(KOKORO_VOICES)),
    Field("read_aloud.speed", "read_speed", "float", 0.5, 3.0),
    Field("read_aloud.skip_silence", "read_skip_silence", "bool"),
    Field("read_aloud.gpu", "read_gpu", "enum", choices=COLAB_GPUS),
]
FIELD_BY_KEY = {f.key: f for f in FIELDS}


def role_field(key: str) -> Field | None:
    """`models.<role>` and `effort.<role>` for the roles the code knows."""
    table, _, role = key.partition(".")
    if role not in DEFAULT_MODELS:
        return None
    if table == "models":
        return Field(key, "", "model", env=f"MARGIN_MODEL_{role.upper()}")
    if table == "effort":
        return Field(key, "", "enum", choices=tuple(EFFORTS), env=f"MARGIN_EFFORT_{role.upper()}")
    return None


def check_value(f: Field, v):
    """The value coerced to the field's type, or ValueError in words the page can show."""
    def num(x, integer: bool):
        if isinstance(x, bool) or not isinstance(x, (int, float)):
            raise ValueError(f"{f.key} must be a number")
        if integer and float(x) != int(x):
            raise ValueError(f"{f.key} must be a whole number")
        x = int(x) if integer else float(x)
        if (f.lo is not None and x < f.lo) or (f.hi is not None and x > f.hi):
            raise ValueError(f"{f.key} must be between {f.lo:g} and {f.hi:g}")
        return x

    if f.kind in ("int", "float"):
        return num(v, f.kind == "int")
    if f.kind == "bool":
        if not isinstance(v, bool):
            raise ValueError(f"{f.key} must be true or false")
        return v
    if f.kind == "enum":
        if v not in f.choices:
            raise ValueError(f"{f.key} must be one of {', '.join(f.choices)}")
        return v
    if f.kind == "str":
        if not isinstance(v, str) or not 8 <= len(v.strip()) <= 200 or any(c.isspace() for c in v.strip()):
            raise ValueError(f"{f.key} must be 8 to 200 characters, without spaces")
        return v.strip()
    if f.kind == "model":
        if not isinstance(v, str) or not re.fullmatch(r"[a-z0-9][a-z0-9.\-]{2,80}", v):
            raise ValueError(f"{f.key} must be a model id such as claude-sonnet-5-5")
        return v
    if f.kind in ("floats", "ints"):
        if not isinstance(v, list) or not f.min_len <= len(v) <= f.max_len:
            raise ValueError(f"{f.key} must be a list of {f.min_len}" + (f" to {f.max_len}" if f.max_len != f.min_len else "") + " numbers")
        xs = [num(x, f.kind == "ints") for x in v]
        if f.key == "calibration.levels" and xs != sorted(xs):
            raise ValueError("calibration.levels must go up from low to high")
        if f.kind == "ints":
            xs = sorted(set(xs))
        return xs
    raise ValueError(f"{f.key}: unknown kind {f.kind}")


def env_lock(f: Field) -> str | None:
    """The environment variable currently overriding this field, if any."""
    return f.env if f.env and os.environ.get(f.env) else None


def write_config(changes: dict, home: Path | None = None) -> Settings:
    """Apply {"section.name": value or None} to config.toml and reload. None removes the line,
    so the built-in default applies again. Comments and untouched lines are kept as written.
    The result is validated as a whole before anything is written (ValueError otherwise)."""
    import tomlkit

    home = home or get_settings().home
    path = home / "config.toml"
    text = path.read_text(encoding="utf-8") if path.exists() else DEFAULT_CONFIG_TOML
    doc = tomlkit.parse(text)
    for key, value in changes.items():
        f = FIELD_BY_KEY.get(key) or role_field(key)
        if f is None:
            raise ValueError(f"{key} cannot be changed from the Settings page")
        table, name = key.split(".", 1)
        if value is None:
            if table in doc and name in doc[table]:
                del doc[table][name]
            continue
        value = check_value(f, value)
        if table not in doc:
            doc[table] = tomlkit.table()
        new = tomlkit.item(value)
        old = doc[table].get(name)
        if old is not None and hasattr(old, "trivia") and old.trivia.comment:  # keep the line's own comment
            new.trivia.comment_ws = old.trivia.comment_ws
            new.trivia.comment = old.trivia.comment
        doc[table][name] = new
    out = tomlkit.dumps(doc)
    s = load_settings(home, raw=tomllib.loads(out))  # raises ValueError on a bad combination
    if s.models.get("smith") == s.models.get("solver"):
        raise ValueError("The blind solver must be a different model from the author (smith), or the check stops being independent.")
    home.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".toml.tmp")
    tmp.write_text(out, encoding="utf-8")
    os.replace(tmp, path)
    reset_settings_cache()
    return get_settings()
