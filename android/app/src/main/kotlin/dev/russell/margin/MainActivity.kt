package dev.russell.margin

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import androidx.lifecycle.lifecycleScope
import dev.russell.margin.ui.MarginTheme
import dev.russell.margin.ui.SetupScreen
import dev.russell.margin.ui.UnreachableScreen
import dev.russell.margin.ui.UploadDialog
import dev.russell.margin.ui.UploadState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * One WebView on the configured server's own origin, so the web UI, its cookie, service worker,
 * offline practice and sandboxed simulations work as they do in a browser, plus what a browser
 * tab cannot do: setup, the daily reminder (Reminders), books shared from other apps, and reading
 * aloud with the screen off (ReadAloud, Speech).
 *
 * A release build talks to BuildConfig.SERVER, behind Cloudflare Access. Its login page (on the
 * team's cloudflareaccess.com domain) opens in this WebView, and signing in is by a code emailed to
 * the owner (a passkey cannot work in an app's WebView). The cookie it leaves is what the app's own
 * calls carry too (ServerApi), and keepAccessCookie() makes it last its whole month.
 */
class MainActivity : ComponentActivity(), Bridge.Handler {
    companion object {
        const val ACTION_OPEN = "dev.russell.margin.OPEN"
        const val ACTION_SETTINGS = "dev.russell.margin.SETTINGS"
        const val EXTRA_PATH = "path"
        private const val TAG = "Margin"
    }

    private sealed interface Screen {
        data object Web : Screen
        data class Setup(val first: Boolean) : Screen
        data class Unreachable(val detail: String) : Screen
    }

    private lateinit var config: Config
    private lateinit var webView: WebView
    private val bridge = Bridge(this)
    private lateinit var speech: Speech // the read-aloud fallback's voice (Speech.kt)

    private var screen by mutableStateOf<Screen>(Screen.Web)
    private var upload by mutableStateOf<UploadState?>(null)
    private var shared: Triple<Uri, String, String>? = null // uri, name, mime of a book waiting to be sent
    private var pageLoaded = false // the server's page has finished loading at least once
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data))
        fileCallback = null
    }
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        Reminders.start(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        config = Config(this)
        webView = makeWebView()
        speech = Speech(this) { type, fields -> bridge.send(type, fields) }
        // The read-aloud notification's and lock screen's buttons, to the page (ReadAloud.kt).
        ReadAloud.onCommand = { action, position ->
            bridge.send("media.command", if (position != null) mapOf("action" to action, "position_ms" to position) else mapOf("action" to action))
        }

        setContent { MarginTheme { Root() } }

        if (!config.configured) screen = Screen.Setup(first = true)
        else openServer(savedInstanceState?.getString("url"))

        onBackPressedDispatcher.addCallback(this) {
            when {
                screen is Screen.Setup && !(screen as Screen.Setup).first && config.configured -> screen = Screen.Web
                screen == Screen.Web && webView.canGoBack() -> webView.goBack()
                else -> {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    isEnabled = true
                }
            }
        }
        ShortcutManagerCompat.setDynamicShortcuts(
            this,
            listOf(
                ShortcutInfoCompat.Builder(this, "settings")
                    .setShortLabel("App settings")
                    .setIcon(IconCompat.createWithResource(this, R.mipmap.ic_launcher))
                    .setIntent(Intent(this, MainActivity::class.java).setAction(ACTION_SETTINGS))
                    .build(),
            ),
        )
        if (savedInstanceState == null) handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        Reminders.start(this) // the times may have been changed in the web UI
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.url?.let { outState.putString("url", it) }
    }

    override fun onDestroy() {
        // The page goes with the WebView: nothing is reading aloud any more.
        ReadAloud.onCommand = null
        ReadAloud.stop(this)
        speech.shutdown()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ UI

    @androidx.compose.runtime.Composable
    private fun Root() {
        Box(
            Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.safeDrawing),
        ) {
            AndroidView(
                factory = { webView.also { (it.parent as? ViewGroup)?.removeView(it) } },
                update = { it.visibility = if (screen == Screen.Web) View.VISIBLE else View.INVISIBLE },
                modifier = Modifier.fillMaxSize(),
            )
            when (val s = screen) {
                is Screen.Setup -> SetupScreen(
                    first = s.first,
                    server = config.server ?: "",
                    fixedServer = BuildConfig.SERVER.isNotEmpty(),
                    token = config.token,
                    notify = config.notify,
                    allowHttp = BuildConfig.DEBUG,
                    version = BuildConfig.VERSION_NAME,
                    check = { origin, token -> withContext(Dispatchers.IO) { ServerApi(origin, token).check() } },
                    onSave = ::saveSetup,
                    onCancel = { if (pageLoaded) screen = Screen.Web else retry() },
                )
                is Screen.Unreachable -> UnreachableScreen(
                    config.server ?: "",
                    s.detail,
                    fixedServer = BuildConfig.SERVER.isNotEmpty(),
                    onRetry = { retry() },
                    onSettings = { screen = Screen.Setup(first = false) },
                )
                Screen.Web -> {}
            }
            upload?.let { UploadDialog(it, onConfirm = ::sendBook, onDismiss = ::closeUpload) }
        }
    }

    private fun saveSetup(origin: String, token: String, notify: Boolean) {
        val changed = origin != config.server || token != config.token
        if (BuildConfig.SERVER.isEmpty()) config.server = origin
        config.token = token
        config.notify = notify
        config.setUp = true
        if (notify && Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS) // just after the learner said yes to them
        } else {
            Reminders.start(this)
        }
        if (changed || !pageLoaded) openServer(null) else screen = Screen.Web
        shared?.let { (uri, name, mime) -> offerBook(uri, name, mime) }
    }

    // ------------------------------------------------------------------ the WebView

    @SuppressLint("SetJavaScriptEnabled")
    private fun makeWebView(): WebView {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        return WebView(this).apply {
            setBackgroundColor(ContextCompat.getColor(context, R.color.bg))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true // localStorage and IndexedDB: offline practice
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // Reading aloud starts its <audio> after a press on the lock screen or the notification
            // (media.command), and turns to the next section by itself with the screen off: neither is
            // a tap in the page, which a WebView otherwise requires before media may play.
            settings.mediaPlaybackRequiresUserGesture = false
            // Android's default, stated because reading aloud relies on it: the renderer keeps the
            // app's priority while the WebView is hidden (the screen off), so it is not killed mid-section.
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            CookieManager.getInstance().setAcceptCookie(true)
            webViewClient = Client()
            webChromeClient = Chrome()
        }
    }

    /** Load the server (or `url` on it), signed in: the access token goes in as the web UI's own cookie. */
    private fun openServer(url: String?) {
        val origin = config.server ?: return
        val secure = origin.startsWith("https://")
        val cookies = CookieManager.getInstance()
        val token = config.token
        cookies.setCookie(
            origin,
            if (token.isEmpty()) "margin_token=; Path=/; Max-Age=0"
            else "margin_token=$token; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly" + if (secure) "; Secure" else "",
        )
        cookies.flush()
        if (!bridge.install(webView, origin)) Log.w(TAG, "WebView has no message listener: no notification bridge")
        pageLoaded = false
        screen = Screen.Web
        webView.loadUrl(url?.takeIf { originOf(it) == origin } ?: "$origin/")
    }

    /**
     * Keep the Cloudflare Access login for its whole session. Access may set its cookie for the
     * browser session only, and a WebView's session ends whenever Android stops the app, which would
     * mean a new emailed code every time. Set again with the expiry of the token it holds, it lasts
     * as long as the login does (a month).
     */
    private fun keepAccessCookie(origin: String) {
        val cookies = CookieManager.getInstance()
        val value = cookieValue(cookies.getCookie(origin), "CF_Authorization") ?: return
        val exp = jwtExpiry(value) ?: return
        if (exp * 1000 <= System.currentTimeMillis()) return
        val expires = DateTimeFormatter.RFC_1123_DATE_TIME.format(Instant.ofEpochSecond(exp).atZone(ZoneOffset.UTC))
        cookies.setCookie(origin, "CF_Authorization=$value; Path=/; Expires=$expires; Secure; HttpOnly; SameSite=Lax")
        cookies.flush()
    }

    private fun retry() {
        val origin = config.server ?: return
        screen = Screen.Web
        val current = webView.url
        if (current != null && originOf(current) == origin) webView.reload() else webView.loadUrl("$origin/")
    }

    /** Go to a path of the web UI: routed in the page when it is up (as the service worker's notification click does), else loaded. */
    private fun navigate(path: String) {
        val origin = config.server ?: return
        if (pageLoaded && screen == Screen.Web && webView.url?.let(::originOf) == origin) {
            webView.evaluateJavascript(
                "(function(u){if(location.pathname+location.search!==u){history.pushState(null,'',u);" +
                    "window.dispatchEvent(new PopStateEvent('popstate'));}})(${JSONObject.quote(path)})",
                null,
            )
        } else {
            screen = Screen.Web
            webView.loadUrl(origin + path)
        }
    }

    private fun openOutside(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "No app can open that link.", Toast.LENGTH_SHORT).show()
        }
    }

    private inner class Client : WebViewClient() {
        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            // A new page in the WebView (a reload, the login, another origin): the one that was reading aloud is gone.
            if (ReadAloud.state != null) ReadAloud.stop(this@MainActivity)
            speech.stop()
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            val scheme = uri.scheme?.lowercase()
            if (!request.isForMainFrame) return scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data"
            if (originOf(uri.toString()) == config.server) return false
            // Cloudflare Access's login (an expired or first sign-in): signed in here, by emailed code.
            if (isAccessLogin(uri.toString())) return false
            // Anything else leaves the app: links to the web open in the browser.
            if (scheme == "http" || scheme == "https" || scheme == "mailto") openOutside(uri)
            return true
        }

        override fun onPageFinished(view: WebView, url: String?) {
            val origin = config.server
            if (url != null && origin != null && originOf(url) == origin) {
                pageLoaded = true
                keepAccessCookie(origin)
                if (config.signedOutNoticeShown) Reminders.start(this@MainActivity) // signed in again: the reminders resume
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            // Only the page itself: with the service worker's copy, an offline start never gets here.
            if (request.isForMainFrame) {
                pageLoaded = false
                screen = Screen.Unreachable("${error.description} (${error.errorCode})")
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            // Cloudflare (or another proxy) is up but Margin behind it is not; 503 also from the
            // service worker when it has no copy of the page yet.
            if (request.isForMainFrame && isUnreachableStatus(response.statusCode)) {
                pageLoaded = false
                screen = Screen.Unreachable("HTTP ${response.statusCode}")
            }
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            screen = Screen.Unreachable("the server's certificate was not accepted")
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "WebView renderer gone; starting again")
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            // The Library's input accepts ".pdf,.epub,application/pdf,application/epub+zip".
            val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }.flatMap {
                when {
                    it == ".pdf" -> listOf("application/pdf")
                    it == ".epub" -> listOf("application/epub+zip", "application/octet-stream")
                    "/" in it -> listOf(it)
                    else -> emptyList()
                }
            }.distinct()
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            if (types.isNotEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            return try {
                pickFile.launch(intent)
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
            if (BuildConfig.DEBUG) Log.d("MarginWeb", "${message.message()} (${message.sourceId()}:${message.lineNumber()})")
            return true
        }
    }

    // ------------------------------------------------------------------ intents

    private fun handleIntent(intent: Intent?) {
        when (intent?.action) {
            ACTION_OPEN -> safePath(intent.getStringExtra(EXTRA_PATH))?.let { if (config.configured) navigate(it) }
            ACTION_SETTINGS -> screen = Screen.Setup(first = !config.configured)
            Intent.ACTION_SEND -> {
                @Suppress("DEPRECATION")
                val uri = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                else intent.getParcelableExtra(Intent.EXTRA_STREAM)
                uri?.let { receiveBook(it, intent.type) }
            }
            Intent.ACTION_VIEW -> intent.data?.let { receiveBook(it, intent.type) }
        }
    }

    /** A file from the share sheet or "open with". */
    private fun receiveBook(uri: Uri, type: String?) {
        var name: String? = null
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) name = c.getString(0)
            }
        } catch (e: Exception) {
            Log.w(TAG, "no name for $uri: $e")
        }
        val mime = type ?: contentResolver.getType(uri) ?: "application/octet-stream"
        var file = name ?: uri.lastPathSegment ?: "book"
        // The server goes by the extension; give a nameless PDF or EPUB one.
        if (!isBookName(file)) {
            when (mime) {
                "application/pdf" -> file += ".pdf"
                "application/epub+zip" -> file += ".epub"
                else -> {
                    Toast.makeText(this, "Margin takes PDF and EPUB files only.", Toast.LENGTH_LONG).show()
                    return
                }
            }
        }
        if (!config.configured) {
            shared = Triple(uri, file, mime)
            Toast.makeText(this, "Finish setting up first; the book is sent after that.", Toast.LENGTH_LONG).show()
            screen = Screen.Setup(first = true)
            return
        }
        offerBook(uri, file, mime)
    }

    private fun offerBook(uri: Uri, name: String, mime: String) {
        shared = Triple(uri, name, mime)
        var size = -1L
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst() && !c.isNull(0)) size = c.getLong(0)
            }
        } catch (_: Exception) {
        }
        upload = UploadState.Confirm(name, size)
    }

    private fun sendBook() {
        val (uri, name, mime) = shared ?: return
        val origin = config.server ?: return
        val size = (upload as? UploadState.Confirm)?.size ?: -1L
        upload = UploadState.Sending(name, 0, size)
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val input = contentResolver.openInputStream(uri) ?: throw java.io.IOException("the file could not be opened")
                    input.use {
                        ServerApi(origin, config.token).upload(name, mime, size, it) { sent ->
                            runOnUiThread { if (upload is UploadState.Sending) upload = UploadState.Sending(name, sent, size) }
                        }
                    }
                } catch (e: Exception) {
                    e
                }
            }
            upload = when (result) {
                is ServerApi.Uploaded -> UploadState.Done(
                    "Added “${result.title}”." + if (result.structuring) " It has no usable table of contents, so Margin is working out where its chapters are." else "",
                )
                is ServerApi.HttpError -> UploadState.Failed(result.message ?: "The server refused it.")
                is ServerApi.SignedOut -> UploadState.Failed("Your sign-in has expired. Open Margin, sign in again, then share the book again.")
                is Exception -> UploadState.Failed("Could not send it: ${result.message ?: result.javaClass.simpleName}. Is this phone online?")
                else -> null
            }
            if (result is ServerApi.Uploaded) {
                shared = null
                navigate("/") // the Library, with the new book
            }
        }
    }

    private fun closeUpload() {
        if (upload is UploadState.Confirm || upload is UploadState.Failed) shared = null
        upload = null
    }

    // ------------------------------------------------------------------ Bridge.Handler

    override fun notificationsState(): Map<String, Any?> =
        mapOf("enabled" to config.notify, "permission" to NotificationManagerCompat.from(this).areNotificationsEnabled())

    override fun notificationsTest() = Reminders.show(this, "test", 0)

    override fun openSettings() {
        screen = Screen.Setup(first = false)
    }

    override fun mediaState(state: MediaState) = ReadAloud.update(this, state)

    override fun mediaStop() = ReadAloud.stop(this)

    override fun ttsCheck() = speech.check()

    override fun ttsSpeak(id: String, text: String, rate: Float) = speech.speak(id, text, rate)

    override fun ttsStop() = speech.stop()
}
