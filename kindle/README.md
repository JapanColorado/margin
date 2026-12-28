# Margin for Kindle

A native app for a jailbroken Kindle Scribe (2022, firmware 5.20, `kindlehf`): reading sections with their questions,
highlights and notes, Practice, chats with Claude, and the calculator. It is one static Go program that draws its own window, or a page inside
KOReader. There is no browser engine in it. A second program,
`filter/`, is the device's web filter and has nothing to do with the app.

## Commands

Run in this folder. `web/node_modules` must exist (`pixi run web-install` in the repository).

```bash
pixi run test                           # vet, then the Go tests: the app is walked through against the web app's mock
pixi run build-app                      # build/margin, for the Kindle
pixi run install-app root@<address>     # build, copy to the Kindle over SSH, add it to the library
pixi run build-filter                   # build/margin-filter
SHOTS=/some/folder pixi run test        # also save a picture of every page the walk shows
LIVE=https://<server> pixi run go test ./app -run Live   # the real sign-in page still has the form the app fills in
```

`FONTS=<folder>` makes the tests draw with other fonts. The app reads the Kindle's own (Bookerly, Amazon Ember) where they
are; they are Amazon's, so never commit them.

## How it works

- `core/`: the text rules (`web/src/lib/markdown.ts`) and the calculator (`web/src/calc/`) shared with the web app, bundled as `app/core.js` and run by goja, a
  JavaScript interpreter in Go. It turns Markdown into flat blocks and TeX into outlines (MathJax). Both are slow on
  the device (up to 250 ms a formula), so results are kept in the cache folder.
- `app/layout.go`: everything on a screen is a *row* that draws itself and says what a tap does. Rows are cut into pages.
- `app/app.go`: the stack of screens and the loop. Whatever waits runs beside the loop, through `work` or `open`.
- `app/views.go`, `question.go`, `figure.go`: the screens, questions and cards, and graph questions.
- `app/words.go`: finds each word laid out in its block's Markdown, reducing text as the server's `anchors.py` does, so
  that notes and passages kept as places in the Markdown show on the page.
- `app/notes.go`: choosing a passage (hold a word, then drag; a tap afterwards moves an end), highlights and notes. A
  drag repaints the page as it was last laid out (`paint`), without laying it out again (`render`).
- `app/chat.go`: chats. A reply is read as it streams and shown a paragraph at a time; one that breaks off is picked up
  again from the server.
- `app/calc.go`: the calculator, under the question while the page above stays in use. Each book has its own variables and
  history, kept until the app is closed.
- `app/scope.go`: what to practise, reporting a question, suspending a card.
- `app/controls.go`: buttons, text fields and the on-screen keyboard.
- `app/screen.go`: the X11 window. Its title tells the Kindle's window manager how to treat it. Only what changed is sent.
- `app/embed.go` and `koreader/margin.koplugin/`: Margin inside KOReader, with nothing of the Kindle's own interface. The
  plugin adds the action "Open Margin" (for a gesture or a ZenOS button) and an entry in the tools menu. It starts the
  program with `-embed`, shows its pages from memory both share, and sends touches back over a pipe. KOReader reports a
  finger's movement only once it is some way from where it went down. Settings, login and log are the same as in a window.
- `app/api.go`: the server, and signing in to Cloudflare Access with an emailed code by filling in its two web forms. The
  login lasts as long as the Access session and is kept in `/var/local/margin/login`.

## Keep in step

- The answers' rules are the server's. The app sends answers and shows what comes back; it grades nothing itself.
- A chat says whether the question was answered in this showing (`answered`) and which version of a card was shown. The
  server decides from that what Claude is given: send neither from anywhere but the question's own screen.
- The calculator's level is the question's (`calculator`), and it is offered only until the question is answered.
- `types.go` follows `web/src/api/types.ts`; `question.go` and `views.go` follow `components/answer.tsx`,
  `reader/UnitView.tsx` and `practice/CardAnswer.tsx`, `chat.go` and `notes.go` follow `web/src/chat/`, wording included. `core/mock.ts` lists the endpoints used.

## Not in it

Offline use, handwriting, read-aloud, editing a card, unseen tests, the calculator's plots, taking a formula from the question
into the calculator, choosing a chat's model, editing or regenerating a message, throwaway chats, and the interactive drawings
a reply may hold (a line says where one is).

## Testing the KOReader plugin

KOReader's desktop build (`koreader-linux-x86_64` in its releases) runs the plugin on this computer: link
`koreader/margin.koplugin` into its `plugins/`, build the app for this machine (`go build -o build/margin-host ./app`), and
start `reader.lua` with `EMULATE_READER_W=1860 EMULATE_READER_H=2480 EMULATE_READER_DPI=300`, `MARGIN_BIN` set to the app and
`MARGIN_ARGS` to its flags (`-home`, `-private`, `-fonts`).

## Testing on the device

Fake taps with X's XTEST extension only. Writing touch events to `/dev/input` crashed the Kindle's X server and took the home
screen down with it (`cd / && start lab126_gui` brings it back).
