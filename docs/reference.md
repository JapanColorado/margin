# Margin: running and configuring it

What Margin is and how it is used: [`overview.md`](overview.md), the source of truth. This file is
the reference for running it: the command line, Claude access, models and cost, configuration,
hosting and data. What is unverified or weak: [`status.md`](status.md).

## 1. Command line

```bash
pixi run margin doctor                  # auth mode, Node, sandbox, push, token, chats' API key
pixi run margin serve                   # http://127.0.0.1:8000 (--host, --port, --reload)
pixi run margin add ~/books/micro.pdf   # PDF or EPUB; lists the chapters it found (--detect: a model finds them)
pixi run margin books                   # books and their chapters
pixi run margin build graph 1           # book 1's concept map (or only the chapters named)
pixi run margin build links 1 --dry-run # mapped chapters not linked to those before them; without --dry-run, links them
pixi run margin build diagnostic 1      # placement questions for the chapters the quiz may cover
pixi run margin prepare 1               # run the prepare job now (the next sections, review stock)
pixi run margin recheck-figures 2 --dry-run   # questions that name a figure: link it, or retire them
pixi run margin today 1                 # what is due and what to read next
pixi run margin resume 3                # run a paused or failed job again
pixi run margin usage                   # model usage and cost by role
pixi run margin fit                     # fit the concepts' FSRS to your reviews (--status, --reset)
pixi run margin starter list            # starter textbooks; `starter import <slug>` or --all; `starter export` (maintainers)
pixi run margin study-reader-pack p.tar.gz   # on the laptop: Study Reader's data in one file
pixi run margin import-study-reader p.tar.gz # bring it in (--dry-run first; safe to run again)
pixi run margin web open <address>      # a web page as a Read-only book
pixi run margin web refresh --book 12   # fetch a web book again in place; --imported: Study Reader's web pages
pixi run margin colab sign-in           # once, in a terminal on the server; `colab status`, `colab stop`
```

Each command's `--help` says more. Most have a button in the UI. With `prepare.auto = true` (the
default) the prepare job starts by itself when a section is opened or finished, or Practice runs
out, within `prepare.max_usd_per_day`.

## 2. Claude access

Every model call goes through `src/margin/llm.py`. Builds, grading and Make a deck go
through the Claude Agent SDK (Claude Code); chats and their titles through the Messages API with
the official `anthropic` SDK. The auth mode concerns the first kind:

- **`subscription` (default).** The Claude plan signed in on this machine (`claude`, then `/login`;
  on the server, `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`). `ANTHROPIC_API_KEY` is taken
  out of the process's environment at start, so Claude Code never sees it; only the chats' client
  gets it.
- **`api_key`.** Builds bill a Console API key too.

Chats always use the API key, in either mode: `ANTHROPIC_API_KEY` from the environment, else a key
pasted on the Claude tab of Settings and saved as `$MARGIN_HOME/api_key` (mode 0600; only its last
four characters are shown back). Without a key everything but chats works, and the chat panel,
`margin doctor` and the System tab say so.

Switch modes on the Claude tab of Settings, with `[auth] mode` in config.toml, or with
`MARGIN_AUTH_MODE` for one run (which locks the switch). The switch applies without a restart and
refuses `api_key` mode while there is no key. Subscription mode is for a single user on their own
machine, signed in as themselves: do not distribute a build that logs in with a subscription, and
keep the API-key path working.

## 3. Models, effort and cost

Models are chosen by role (`DEFAULT_MODELS`, `DEFAULT_EFFORT` in `config.py`), changed on the
Claude tab of Settings, under `[models]` / `[effort]`, or by `MARGIN_MODEL_<ROLE>` /
`MARGIN_EFFORT_<ROLE>`.

| Role | Does | Model | Effort |
| --- | --- | --- | --- |
| `structure` | chapter detection for a PDF without bookmarks | Haiku 5.5 | low |
| `transcribe` | page to Markdown + LaTeX; reports suspected misprints | Haiku 5.5 | low |
| `cartographer` | concepts and their links | Sonnet 5.5 | high |
| `smith` | reading layouts and stops, problems, review stock, formula cards | Sonnet 5.5 | high |
| `solver` | the blind solve; must differ from `smith` (Settings refuses them equal) | Opus 5.5 | medium |
| `grader` | short free-text answers against a rubric | Haiku 5.5 | low |
| `varier` | new versions of calculation and choice cards | Sonnet 5.5 | medium |
| `maker` | Make a deck, Improve with Claude; designing, restyling and filling note types | Sonnet 5.5 | medium |
| `chat`, `titler` | chats, their titles | Opus 5.5, Haiku 5.5 | medium, low |
| `narrator` | tables and dense formulas put into words for read-aloud | Haiku 5.5 | low |

Costs are list-price equivalents; on a subscription they draw on the plan's limits instead. Rough
figures (most measured when Opus was still the author, so expect less now):

| What | About |
| --- | --- |
| A concept's practice pool (variants + tempting wrong answer) | $1.30 alone, less in a chapter's batch |
| Fresh review stock for a concept | $0.30 |
| Mapping a starter book's remaining chapters | $2.40 to $5.80 a book |
| A chat: the chapter written to the cache (Opus, ~54k tokens), then each turn | $0.43, then $0.025 |
| A day's live grading | a few cents |

Caps: `limits.max_job_usd` stops a runaway job; `prepare.max_usd_per_day` caps background
preparation; `[chat] monthly_usd` caps chats and titles in a calendar month of the learner's time
zone (checked before each request; the Claude tab shows the month's spend). Chats are not jobs and
count against neither of the first two. A chat's cost is worked out from the usage the API reports,
at the prices in `src/margin/pricing.py` (update it when prices change; a model missing from it is
priced as its family's current model). `margin usage` and the Claude tab show usage by role.

**Setting up the chats' API key.** In the Claude Console, in the organization linked to the Claude
plan, create a key; put it in the server's `.env` as `ANTHROPIC_API_KEY` and restart the container,
or paste it on the Claude tab. `margin doctor` should then say "chats: on the Messages API with …".
When the organization's credits are spent, a chat says so and the rest of Margin carries on.

## 4. Configuration

`$MARGIN_HOME/config.toml` (default `~/.local/share/margin/config.toml`) is created with comments
on first run; `MARGIN_*` environment variables override it. The Settings page (tabs General, Claude,
Studying, Practice, Read aloud, Books, System) edits the file in place through `write_config`: only
the changed line is rewritten, comments stay, the whole file is validated first, and the change
applies without a restart. A value set by an environment variable is shown locked. Editable keys
and their bounds are `FIELDS` in `config.py`.

| Section | Keys (defaults) |
| --- | --- |
| `[auth]` | `mode` (`"subscription"`) |
| `[chat]` | `monthly_usd` (50) |
| `[limits]` | `concurrency` (3, 1-8), `max_job_usd` (40), `transcribe` (`"auto"`: only pages with maths, tables or little text go to the model; `"all"`; `"none"`) |
| `[stage0]` | `words_per_concept` (1200: a chapter's concepts are aimed at one per this many words of its reading, exercises left out; a chapter that only introduces or previews gets none), `max_concepts` (30: and no more than this), `variants_per_concept` (3), `sealed_fraction` (0.25) (an old `sealed_delays_days` or `target_concepts` is ignored) |
| `[tests]` | `chapters_per_test` (5, 1-30: chapters read before an unseen test covering them), `delay_days` (7, 0-90: days after the last of them before it opens) |
| `[diagnostic]` | `time_budget_min` (30), `max_items` (40), `items_per_node` (2) |
| `[review]` | `target_retention` (0.9), `stock` (2 fresh problems kept per studied concept), `new_concepts_per_day` (5: concepts read, or left borderline by the placement quiz, that start in Practice a day), `max_reviews_per_day` (50: due reviews a day, concepts and cards in review together, the least remembered first; the rest wait for later days) |
| `[session]` | `minutes` (45), `days_per_week` (5): a new plan's pace |
| `[prepare]` | `auto` (true), `ahead_units` (2, 1-4), `max_usd_per_day` (3.0), `lookahead_days` (3), `formula_cards` (true) |
| `[calibration]` | `levels` ([0.4, 0.7, 0.95]): what each confidence tap stands for |
| `[cards]` | `new_per_day` (20), `desired_retention` (0.9), `variants` (true) |
| `[rewards]` | `enabled` (true), `daily_goal` (20 answers) |
| `[read_aloud]` | `voice` (`"af_heart"`), `speed` (2.3, 0.5-3), `skip_silence` (true), `gpu` (`"T4"`; L4, G4, A100 use Colab compute units) |
| `[server]` | `token`: required before serving beyond 127.0.0.1, unless Cloudflare Access is in front |
| `[models]`, `[effort]` | per role (section 3) |

Environment only: `MARGIN_HOME`, `MARGIN_TOKEN`, `MARGIN_AUTH_MODE`, `MARGIN_CONCURRENCY`,
`MARGIN_MAX_JOB_USD`, `MARGIN_PREPARE_AUTO`, `MARGIN_ACCESS_TEAM` / `_AUD` / `_EMAILS`,
`MARGIN_SANDBOX_SOCKET`, `MARGIN_NO_BWRAP`, `MARGIN_PUSH_CONTACT`, `MARGIN_COLAB_CLI`,
`MARGIN_WEB_DIST`, `MARGIN_STARTERS`. The time zone and the daily reminder's time are
set in the UI and stored in the database. A book's progress (or some chapters') is reset from the
Books tab (`POST /api/books/{id}/reset`, previewed by a dry run); prepared material is kept.

## 5. Hosting

Margin runs on the OVHcloud VPS (Ubuntu 26.04, 4 vCPU, 7.7 GB RAM, 2 GB swap) at
`https://margin.russelldwhite.com`: two containers from one image (`Dockerfile`, `compose.yml`),
the server (`margin-web`, 3 GB cap) and the sandbox (`margin-sandbox`, 1.5 GB, 128 processes).
Requests arrive only through the Cloudflare Tunnel, behind a Cloudflare Access login. The domain,
tunnel and VPS are described in `../CLAUDE.md` and `../server/README.md`. Deploy: `git push server
main`; the hook checks the code out in `~/margin` and rebuilds and restarts the containers. Secrets
are in the server's `~/margin/.env` (mode 600; see `.env.example`).

- **Sign-in.** With `MARGIN_ACCESS_TEAM` and `MARGIN_ACCESS_AUD` set (environment only, so Settings
  cannot switch the check off), every request, the page included, needs a valid
  `Cf-Access-Jwt-Assertion` for that application (signature, audience, issuer, expiry;
  `MARGIN_ACCESS_EMAILS` narrows it), or gets 403; one of the two set without the other refuses
  everything (`access.py`). `server.token` stays unset there. A browser signs in with the passkey;
  the Android app with the code Cloudflare emails (a passkey cannot work in a WebView). The Access
  session lasts a month; when it ends with a page open, the page offers to reload through the login.
- **Claude's MCP tools.** The `margin_*` tools of Claude's self-hosted "Knowledge" connector
  (`tools/margin.py` in `~/Projects/claude-setup/vps/claude-mcp/claude_mcp/`, container `mcp-home`
  on `edge`) call the API at `http://margin-web:8000` with `MARGIN_INTERNAL_TOKEN` in the header
  `X-Margin-Internal-Token` (`access.py`), past the Access check. That repository's `deploy.sh`
  makes the token in `~/margin/.env` the first time, restarts Margin with it and keeps the same
  value as its secret `margin_token`. The tools see what the page would: no problem's answer before
  an attempt, no unseen-test question, a Study section only once reached; cards are open. They can
  also edit, reschedule and delete cards, edit and delete notes, rename and delete decks, rename books.
- **Claude.** Subscription mode, `CLAUDE_CODE_OAUTH_TOKEN` in `.env`; Claude Code is installed in
  the image (`CLAUDE_CODE_VERSION` in the Dockerfile). Model calls run `limits.concurrency` at a
  time, each a Claude Code process of 200-400 MB. Chats start no process: they are HTTPS streams to
  the Messages API, at most three at once (`CHAT_LANE`). Build calls keep no transcripts.
- **The sandbox.** bubblewrap cannot run inside these containers, so model-written code runs in the
  `sandbox` container: no network, none of the data or secrets, one check per CPU. The server hands
  it each run over a Unix socket on a shared volume (`sandbox/remote.py`, `MARGIN_SANDBOX_SOCKET`).
  If it is unreachable a job stops with an error (`SandboxUnavailable`) instead of rejecting items;
  `margin doctor` and the System tab say so.
- **Push.** `MARGIN_PUSH_CONTACT` is the VAPID contact (compose sets it to the site's address).
- **Colab, for read-aloud.** The `colab` command (`google-colab-cli`, in the environment;
  `MARGIN_COLAB_CLI` names another) renders audio on a Colab GPU in the owner's Google account. Sign
  in once: `ssh rdwhite-vps`, then `docker exec -it margin-web margin colab sign-in`, open the
  address it prints, allow Colab CLI, paste the code back. The sign-in (a refresh token) is kept in
  `$MARGIN_HOME/colab/` (mode 600), never in git, the image or the backup; sign in again after a
  restore. A render that needs it shows "needs sign-in" on the book's page. Rendering is refused
  without the command, without the sign-in, or with under 2 GB of disk free.

**Data and backups.** The Margin home on the VPS is `~/margin/data` (`/app/data` in the container).
The laptop's daily restic job first runs `scripts/pull_server_backup.sh`, which copies the database
(SQLite's online backup), books (web books' images included), `media/`, `audio/` and config.toml
into `server-backup/` (gitignored), not `colab/`. Restoring is in the script's header.
`books.source_path` is absolute, so a home moved to another path needs it rewritten.

**Phones.** Open the address in Chrome and "Add to Home screen", or install the Android app
(`android/`: a Kotlin WebView shell; a signed APK is published as a GitHub release tagged
`android-v<version>` whenever `android/` changes on `main`). A release build always opens
`margin.russelldwhite.com` and asks only whether to notify; a debug build asks for a server address
and token. The app adds the daily reminder without a push service (it polls `GET /api/push/due`),
playback with the screen off, and books shared from other apps.

**Without the VPS**, a laptop server can reach your own devices over a tailnet: set
`[server] token`, keep the server on 127.0.0.1, and `tailscale serve --bg 8000`.

## 6. Data and privacy

Books, the database and all generated material live in `$MARGIN_HOME` (default
`~/.local/share/margin/`), never in the repository. The one exception is `starters/`: builds of
openly licensed books with nothing about a learner (licences in `starters/README.md`).

What leaves the machine:

- Page content to Claude for transcription and generation (subscription mode: the consumer plan's
  data settings; API-key mode and chats: the commercial terms).
- Make a deck sends the pasted material or the book section; Improve with Claude sends the chosen
  cards and their images.
- Read-aloud sends tables and dense formulas to the narrator, and Render on Colab uploads the
  units' narration to a Colab VM in the owner's Google account, deleted with the VM.
- Web Push messages carry only `{kind, n, book_id}` and pass through the browser vendor's push
  service.
- Web pages are fetched by the server, never the browser, and only from public addresses
  (`ingest/fetch.py`).

Anki uploads land in `$MARGIN_HOME/imports/anki/` and are deleted when the import finishes, fails or
is a day old; a file may be up to 4 GiB and needs twice its size free plus 200 MB. Imported images go
to `$MARGIN_HOME/media`. There are no user accounts: on the hosted server Cloudflare's login and TLS
stand in front and the server checks the login itself; over a tailnet, one shared token in a cookie.
