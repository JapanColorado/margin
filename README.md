# Margin

Margin is a single-user tool for learning from textbooks: it shows a PDF, EPUB or web page's own
text a section at a time with questions between its paragraphs, then serves verified practice
problems and flashcards in one review queue. It runs on your own machine or server, on your
Claude plan or API key.

<p align="center">
  <img src="docs/img/today.png" alt="The Today screen: questions waiting with Start practice and Continue reading, the level, streak and daily goal, a line for each book with its next section, and the decks" width="820">
</p>

[two or three sentences on why Margin is different from a flashcard app or a chat tutor]

<p align="center">
  <img src="docs/img/reading.png" alt="A section of the book in the app: the author's text, a question on what was just read, and a prediction to make before reading on" width="46%">
  &nbsp;
  <img src="docs/img/practice.png" alt="A practice question answered: the exact value, the working, and the book's own sentence with its page" width="46%">
</p>

How it is used (objects, screens, flows, the rules the server enforces):
[`docs/overview.md`](docs/overview.md).

## Quick start

You need Linux, [pixi](https://pixi.sh) and Claude access: a Claude plan you are signed in to
with Claude Code (`claude`, then `/login`), or an API key. Chats always need an API key.
`bubblewrap` is recommended; it isolates the model-written code the Verifier runs.

```bash
git clone https://github.com/JapanColorado/margin.git && cd margin
pixi install                                  # Python 3.13, Node and every dependency
pixi run web-install && pixi run web-build    # build the UI
pixi run margin doctor                        # checks Claude access, Node and the sandbox
pixi run margin serve                         # http://127.0.0.1:8000
```

Open http://127.0.0.1:8000 and add a book: an upload, a web page, or one of five openly licensed
starter textbooks that ship with their concept maps and some verified chapters
([`starters/README.md`](starters/README.md)). Your own books cost model usage to prepare, within
per-job and daily caps ([`docs/reference.md`](docs/reference.md)).

## On your phone

The UI is an installable web app that can practise offline. The owner's copy runs on a VPS behind
a Cloudflare Access login (`Dockerfile`, `compose.yml`); a laptop server can also be reached over
Tailscale with an access token. [`android/`](android) is a small Android app around the same UI
that adds the daily reminder, playback with the screen off and sharing a book from another app.
Setup: [`docs/reference.md`](docs/reference.md), section 5.

## Documentation

| | |
|---|---|
| [`docs/overview.md`](docs/overview.md) | What Margin is and how it is used: the source of truth |
| [`docs/reference.md`](docs/reference.md) | Command line, Claude access, models and cost, configuration, hosting, privacy |
| [`docs/status.md`](docs/status.md) | What is unverified, known weaknesses, what is left to clean up |
| [`docs/api.md`](docs/api.md) | The HTTP endpoints |
| [`web/README.md`](web/README.md) | The UI's internals: routes, the mock, smoke tests, offline, the calculator |
| [`starters/README.md`](starters/README.md) | The starter textbooks, their licences, how to build one |
| [`CLAUDE.md`](CLAUDE.md) | Orientation for working on the code |

## Development

```
src/margin/   Python backend: ingest → pipeline (authoring + the Verifier) → learner → api
web/          React + Vite + TypeScript UI
android/      Kotlin shell around the web UI
kindle/       Native app for a jailbroken Kindle Scribe (Go)
starters/     bundled builds of openly licensed textbooks
tests/        offline suite: a generated fixture book and a scripted model
```

```bash
pixi run test        # the Python suite, no model calls, in parallel: about 10 minutes
pixi run e2e         # browser smoke tests against in-memory fixtures: about 5 minutes
pixi run web-mock    # the UI on fixtures, no backend
```

Your books, database and generated material live in `~/.local/share/margin/`, never in the
repository.

## Licence

Margin's code is under the GNU Affero General Public License, version 3 ([`LICENSE`](LICENSE)). The
bundles in `starters/` are adaptations of openly licensed textbooks and keep those books' Creative
Commons licences, four of them non-commercial: see [`starters/README.md`](starters/README.md).
