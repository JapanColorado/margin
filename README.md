# Margin

**Read a textbook actively, then practise it on verified problems.** Margin reads a PDF or
EPUB and gives you the book's own text a section at a time, with questions, predictions and
faded worked problems between its paragraphs, then practice on verified problems, with reviews
timed for what you are about to forget. From any idea you have read it can also write a flawed
fellow student to argue with, or disguised real-world situations in which you must recognise
the idea.

It runs on your own machine, for one learner, on your own Claude plan or API key.

<p align="center">
  <img src="docs/img/today.png" alt="The Today screen: seven questions waiting and six new cards with Start practice and Continue reading, the level, streak and daily goal in one strip, a line for each book with its next section and what waits for it, and the decks, each with a button that starts it" width="820">
</p>

## Why it is different

- **The book teaches; the app makes you work.** New material is the author's own text, never a
  model's summary of it. The model only decides where you must stop and do something: answer
  from what you just read, predict the result the book is about to state, or finish problems
  modelled on the book's worked example with less and less done for you.
- **You commit before you are told.** No answer, hidden passage or working is served until
  your attempt is recorded ("I have no idea" counts); the server enforces it.
- **Nothing reaches you unverified.** Every numeric question is solved two independent ways
  (exact code, and a second model working blind from the question text alone) and is used only
  when both agree.
- **A review is a new problem.** Spaced repetition here means a fresh verified problem on the
  same concept each time, not a card you have memorised.
- **It measures itself.** Unseen tests are never trained on, and a built-in, pre-registered
  experiment compares chapters studied with Margin against chapters studied from the book alone.
- **No streaks, points or guilt.** A missed day leaves its reviews waiting in Practice.

The choices follow the learning-science evidence (retrieval, spacing, attempting before
instruction, contrasting cases), including the finding that AI which hands out answers makes
learners worse. The honest target is 1.5 to 2.5 times as much learned per hour, and it is
unproven until measured: [`docs/design.md`](docs/design.md) gives the reasoning.

## How it works

<p align="center">
  <img src="docs/img/reading.png" alt="A section of the book in the app: the author's text, a question on what was just read with a note on the answer given, and a prediction to make before reading on" width="46%">
  &nbsp;
  <img src="docs/img/practice.png" alt="A practice question answered wrongly: the exact value, a note on this particular wrong answer, the working, and the book's own sentence with its page" width="46%">
</p>

1. **Add a book.** Margin splits it into chapters and draws a concept map: about 15 concepts
   a chapter, with what each one needs first. You can correct the map.
2. **Prepare a chapter.** The chapter is laid out for reading, and a model writes the
   questions asked along the way, practice problems for each concept, and the tempting wrong
   answer each concept invites. The Verifier rejects whatever it cannot confirm.
3. **Get placed (optional).** A short adaptive quiz finds what you already know, so it is skipped.
4. **Each day, two doors.** **Read** opens the next section of the book with its questions.
   **Practice** asks one question at a time: reviews that are due, then problems on what you
   have just read. Do either, both, or neither; stop whenever you like.
5. **When you want more on an idea.** From a concept you have read, argue with the Flawed
   Apprentice (a worked solution with a planted mistake) or try a transfer mission set in your
   own interests. Each is written the first time you open it. Upcoming material is written in
   the background as you read, within a daily budget.

<p align="center">
  <img src="docs/img/concept-map.png" alt="The concept map of a book: one tile per chapter, coloured by what is known, beside a list of chapters" width="820">
</p>

A learner model per concept (knowledge tracing for mastery, FSRS-6 for memory) decides what
comes next, and a plan gives a forecast finish date.

## Quick start

You need Linux, [pixi](https://pixi.sh) and Claude access: a Claude plan you are signed in to
with Claude Code (`claude`, then `/login`), or an API key. `bubblewrap` is recommended; it
isolates the model-written code the Verifier runs.

```bash
git clone https://github.com/JapanColorado/margin.git && cd margin
pixi install                                  # Python 3.13, Node and every dependency
pixi run web-install && pixi run web-build    # build the UI
pixi run margin doctor                      # checks Claude access, Node and the sandbox
pixi run margin serve                       # http://127.0.0.1:8000
```

Open http://127.0.0.1:8000. The setup guide runs the same checks, then offers a starter
textbook or an upload of your own.

**Starter textbooks.** Five openly licensed books (probability, microeconomics, statistics,
calculus, physics) ship with their concept maps and one or two verified chapters each, so a
first day needs no model call. Their licences and credits are in
[`starters/README.md`](starters/README.md).

**Your own book** costs model usage to prepare: on the order of a dollar a concept at list
prices, drawn from your plan's limits in subscription mode. Every call is cached, jobs pause
and resume at usage limits, and daily and per-job caps are configurable.

## On your phone

The UI is an installable web app that can practise offline. It runs on a small server at
`margin.russelldwhite.com`, behind a Cloudflare Access login (a Docker image, `Dockerfile` and
`compose.yml`); it can also be served to your own devices over Tailscale with an access token.
[`android/`](android) holds a small Android app around the same UI that adds native
notifications and sharing a book from another app. Setup is in
[`docs/design.md`](docs/design.md#35-hosting-and-phones).

## Status

A personal project, built in stages and usable end to end, with caveats worth knowing first:

- Single user, one machine, Linux only. No accounts.
- Checked by 161 offline tests, browser smoke tests of every screen, and live runs with real
  models on one chapter. **Not yet checked by weeks of real study**: whether it teaches faster
  is exactly what the built-in experiment is there to find out.
- Numeric questions are strongly verified; free-text rubrics less so.
- Subscription sign-in is for your own use on your own machine. Do not distribute a build that
  logs in with a subscription; use an API key for anything else.

The full list of what was checked, what was not, and known weaknesses is in
[`docs/design.md`](docs/design.md#4-status).

## Documentation

| | |
|---|---|
| [`docs/design.md`](docs/design.md) | The evidence, the design as built, the Verifier, command line, configuration, cost, privacy, status |
| [`docs/api.md`](docs/api.md) | The HTTP contract between server and UI |
| [`web/README.md`](web/README.md) | UI architecture: Today and Practice, the Reader, figures, offline, the mock, smoke tests |
| [`starters/README.md`](starters/README.md) | The starter textbooks, their licences, how to build one |
| [`CLAUDE.md`](CLAUDE.md) | Orientation for working on the code |

## Development

```
src/margin/   Python backend: ingest → pipeline (authoring + the Verifier) → learner → api
web/            React + Vite + TypeScript UI
android/        Kotlin shell around the web UI
starters/       bundled builds of openly licensed textbooks
tests/          offline suite: a generated fixture book and a scripted model
```

```bash
pixi run pytest tests/test_learner.py   # learner model and scheduler: seconds
pixi run test                           # everything, no model calls, in parallel: about 10 minutes (test-serial: 20)
pixi run e2e                            # browser smoke tests against in-memory fixtures, 6 at a time: about 5 minutes
pixi run web-mock                       # the UI on fixtures, no backend
```

Your books, database and generated material live in `~/.local/share/margin/`, never in the
repository.
