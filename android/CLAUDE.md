# CLAUDE.md

Crucible for Android (`dev.russell.crucible`): a Kotlin shell around the Crucible server's web UI
(the parent directory). One WebView loads the server's own origin, so the web UI, its cookie, service
worker, IndexedDB offline sessions and sandboxed simulation frames work exactly as in Chrome. The app
adds only what a browser tab cannot: setup, notifications, speech input and books shared from other apps.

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

Never point a test build at a real Crucible home, and never start build/map/prepare jobs (they call
models). From the repository root, with a fresh home:

```sh
CRUCIBLE_HOME=<fresh dir> CRUCIBLE_TOKEN=<token> CRUCIBLE_PREPARE_AUTO=0 pixi run crucible serve --port 8011
```

The emulator reaches it at `http://10.0.2.2:8011` (debug builds allow http). That is not a secure
context, so the service worker (offline start) does not run there; for that, `adb reverse tcp:8011 tcp:8011`
and use `http://localhost:8011`. Debug builds enable WebView remote debugging: `adb forward
tcp:9333 localabstract:webview_devtools_remote_$(adb shell pidof -s dev.russell.crucible.debug)`, then the
DevTools protocol at `127.0.0.1:9333` can evaluate JS in the page (e.g. post bridge messages).

## Releases

Every push to `main` that changes `android/` and passes `../.github/workflows/android.yml` (the same checks as
`pixi run check`) publishes a signed APK as a GitHub release tagged `android-v<versionName>`. `versionCode` is
the repository's commit count and `versionName` is `<base>.<count>`: bump the base in `app/build.gradle.kts`
by hand, never hard-code `versionCode`, never rewrite `main`'s history.

## Architecture (`app/src/main/kotlin/dev/russell/crucible/`)

- `MainActivity`: Compose root holding the one WebView (kept across screens, hidden under the native ones).
  Signs in by setting the web UI's own `crucible_token` cookie for the origin. Main-frame navigation stays on
  the configured origin; other links open in the browser. A main-frame load failure (or 502-504) shows the
  native "Cannot reach Crucible" screen; when the service worker serves the shell offline, that never
  happens. Also: back = WebView history, the file chooser (`onShowFileChooser`, Storage Access Framework),
  and books from the share sheet / "open with" (confirm, then a multipart `POST /api/books` with the Bearer token).
- `Bridge`: `window.CrucibleNative` through `WebViewCompat.addWebMessageListener`, injected only into
  frames of the configured origin and answering only the top frame (the simulation frames are sandboxed
  `srcdoc` frames with an opaque origin). The page's side and the message list: `../web/src/lib/native.ts`.
- `Speech`: Android `SpeechRecognizer` behind `NativeRecognition` (native.ts), continuous until stopped,
  errors in the Web Speech API's codes. RECORD_AUDIO is asked for on first use.
- `Reminders`: notifications instead of Web Push. Polls `GET /api/push/due` (`src/crucible/push.py::due`) at
  each slot's `next_at` (inexact alarm, 5-minute window), every 30 minutes as a safety net (WorkManager),
  on resume and after boot; shows each slot once with `wording()` (`Logic.kt`), which must stay in step
  with `wording()` in `../web/public/sw.js`. A tap opens the path in the WebView.
- `Config`: server origin, token (AES-GCM with an Android Keystore key), notify switch, shown slots.
- `ServerApi`: health check, `push/due`, upload. `Logic.kt`: pure decisions, unit-tested.
- `ui/`: setup / settings, unreachable, upload dialog. Colours live only in `res/values(-night)/colors.xml`.
