# CLAUDE.md

Margin for Android (`dev.russell.margin`): a Kotlin shell around the Margin server's web UI
(the parent directory). One WebView loads the server's own origin, so the web UI, its cookie, service
worker, offline practice (IndexedDB) and sandboxed simulation frames work exactly as in Chrome. The app
adds only what a browser tab cannot: setup, the daily reminder as a notification, books shared from
other apps, and reading aloud with the screen off (lock-screen controls, and Android's text-to-speech for
the speech fallback).

A release build talks only to `https://margin.russelldwhite.com` (`BuildConfig.SERVER`), the VPS behind
Cloudflare Access (`../docs/reference.md`, section 5). Access's login page, on the team's `*.cloudflareaccess.com`
domain, opens inside the WebView, and signing in is by the one-time code Cloudflare emails (passkeys cannot
work in an app's WebView). The login lasts a month. A debug build has no fixed server: setup asks for a
throwaway one.

## Commands

All through pixi (never run `./gradlew` with the system JDK):

```sh
pixi run test         # JVM unit tests (Logic.kt)
pixi run check        # what CI runs: lintDebug + unit tests
pixi run build-debug  # debug APK (.debug appId, plain http allowed); build = release
pixi run run-debug    # install the debug build on the adb device and launch it
pixi run logs         # logcat for the running app
```

Android SDK: `~/Android/Sdk`.

@~/Projects/Android-Apps/CLAUDE.md

## Testing against a throwaway server

Never point a test build at a real Margin home, and never start build/map/prepare jobs (they call
models). From the repository root, with a fresh home:

```sh
MARGIN_HOME=<fresh dir> MARGIN_TOKEN=<token> MARGIN_PREPARE_AUTO=0 pixi run margin serve --port 8011
```

The emulator reaches it at `http://10.0.2.2:8011` (debug builds allow http). That is not a secure
context, so the service worker (offline start) does not run there; for that, `adb reverse tcp:8011 tcp:8011`
and use `http://localhost:8011`. Debug builds enable WebView remote debugging: `adb forward
tcp:9333 localabstract:webview_devtools_remote_$(adb shell pidof -s dev.russell.margin.debug)`, then the
DevTools protocol at `127.0.0.1:9333` can evaluate JS in the page (e.g. post bridge messages).

## Releases

Every push to `main` that changes `android/` and passes `../.github/workflows/android.yml` (the same checks as
`pixi run check`) publishes a signed APK as a GitHub release tagged `android-v<versionName>`. `versionCode` is
the repository's commit count and `versionName` is `<base>.<count>`: bump the base in `app/build.gradle.kts`
by hand, never hard-code `versionCode`, never rewrite `main`'s history.

## Architecture (`app/src/main/kotlin/dev/russell/margin/`)

- `MainActivity`: Compose root holding the one WebView (kept across screens, hidden under the native ones).
  Main-frame navigation stays on the configured origin or Access's login; other links open in the browser.
  After each page load on the origin, `keepAccessCookie()` sets the `CF_Authorization` cookie again with
  the expiry of the token inside it, so the login outlives the WebView's session. A test server's access
  token goes in as the web UI's own `margin_token` cookie. A main-frame load failure (or 502-504, 520-530)
  shows the native "Cannot reach Margin" screen; when the service worker serves the shell offline, that
  never happens. Also: back = WebView history, the file chooser (`onShowFileChooser`, Storage Access Framework),
  and books from the share sheet / "open with" (confirm, then a multipart `POST /api/books`).
- `Bridge`: `window.MarginNative` through `WebViewCompat.addWebMessageListener`, injected only into
  frames of the configured origin and answering only the top frame (the simulation frames are sandboxed
  `srcdoc` frames with an opaque origin). The page's side and the message list: `../web/src/lib/native.ts`.
  Page → app: `notifications.state`, `notifications.test`, `open-settings`, `media.state` {playing, title,
  subtitle, position_ms, duration_ms, rate, can_next, can_previous}, `media.stop`, `tts.check`, `tts.speak`
  {id, text, rate}, `tts.stop`. App → page: `notifications.state`, `media.command` {action: play | pause | next
  | previous | stop | seek, position_ms?}, `tts.ready` {ok, voices}, `tts.event` {id, kind: start | range | done
  | error, start?, end?}.
- `ReadAloud`: the Reader's read-aloud bar plays in the page (its `<audio>`, or the speech fallback), and
  reports what it does (`media.state`, on each change and every few seconds while playing). While it plays,
  `ReadAloudService` runs in the foreground (type mediaPlayback) with a partial wake lock that each report
  renews (10 minutes), so the app and the WebView's renderer keep going with the screen off; it holds a
  platform `MediaSession` (title, book, position and rate, so the lock screen moves the position on) and its
  MediaStyle notification (previous, play/pause, next; stop when unfolded; dismissing it stops). Buttons
  pressed there, on the lock screen or a headset, and headphones unplugged (pause), go to the page as
  `media.command` (`ReadAloudReceiver` for the notification's buttons). Paused, the service leaves the
  foreground and the notification stays; `media.stop`, a new page loading in the WebView, or the activity
  going away release everything. `mediaPlaybackRequiresUserGesture` is off so the page can start its audio
  after such a press, or turn to the next section by itself, with no tap in the page.
- `Speech`: the speech fallback (a section with no rendered audio), since a WebView has no `speechSynthesis`:
  Android's `TextToSpeech`, a sentence at a time (`tts.speak`, `QUEUE_FLUSH`, rate 0.25-4), English, on the
  media stream; its progress (`onStart`, `onRangeStart` word offsets, `onDone`, `onError`) comes back as
  `tts.event`. The manifest's `<queries>` for `TTS_SERVICE` lets it find the engine on Android 11+.
- `Reminders`: the daily reminder ("12 questions are waiting in Practice", at the time set in the web UI's
  Settings; none on a day whose goal is met or with nothing waiting) instead of Web Push. Polls
  `GET /api/push/due` (`src/margin/push.py::due`) at each slot's `next_at` (inexact alarm, 5-minute window),
  every 30 minutes as a safety net (WorkManager), on resume and after boot; shows each slot once with
  `wording()` (`Logic.kt`), which must stay in step with `wording()` in `../web/public/sw.js`. A tap opens the path in the WebView. When the Access login has
  expired, polls are refused: one notification says reminders are paused, until a poll gets through.
- `Config`: server origin (fixed in release), a test server's token (AES-GCM with an Android Keystore key),
  notify switch, shown slots, whether setup is done.
- `ServerApi`: health check, `push/due`, upload, each carrying the WebView's cookies for the origin (the
  Access login) and a test server's token as a Bearer header. An answer from Access instead of the server
  (`isAccessRefusal`) is `SignedOut`. `Logic.kt`: pure decisions, unit-tested.
- `ui/`: setup / settings, unreachable, upload dialog. Colours live only in `res/values(-night)/colors.xml`.
