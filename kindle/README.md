# Margin for Kindle

A native app for a jailbroken Kindle Scribe (2022, firmware 5.20, `kindlehf`): reading sections with their questions, and
Practice. It is one static Go program that draws its own window. There is no browser engine in it. A second program,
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

- `core/`: the text rules shared with the web app (`web/src/lib/markdown.ts`), bundled as `app/core.js` and run by goja, a
  JavaScript interpreter in Go. It turns Markdown into flat blocks and TeX into outlines (MathJax). Both are slow on
  the device (up to 250 ms a formula), so results are kept in the cache folder.
- `app/layout.go`: everything on a screen is a *row* that draws itself and says what a tap does. Rows are cut into pages.
- `app/app.go`: the stack of screens and the loop. Whatever waits runs beside the loop, through `work` or `open`.
- `app/views.go`, `question.go`, `figure.go`: the screens, questions and cards, and graph questions.
- `app/controls.go`: buttons, text fields and the on-screen keyboard.
- `app/screen.go`: the X11 window. Its title tells the Kindle's window manager how to treat it. Only what changed is sent.
- `app/api.go`: the server, and signing in to Cloudflare Access with an emailed code by filling in its two web forms. The
  login lasts as long as the Access session and is kept in `/var/local/margin/login`.

## Keep in step

- The answers' rules are the server's. The app sends answers and shows what comes back; it grades nothing itself.
- `types.go` follows `web/src/api/types.ts`; `question.go` and `views.go` follow `components/answer.tsx`,
  `reader/UnitView.tsx` and `practice/CardAnswer.tsx`, wording included. `core/mock.ts` lists the endpoints used.

## Not in it

Offline use, handwriting, chats, notes, read-aloud, reporting or editing a question, unseen tests, and choosing what
Practice covers.

## Testing on the device

Fake taps with X's XTEST extension only. Writing touch events to `/dev/input` crashed the Kindle's X server and took the home
screen down with it (`cd / && start lab126_gui` brings it back).
