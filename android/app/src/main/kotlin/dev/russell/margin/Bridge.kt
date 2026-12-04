package dev.russell.margin

import android.net.Uri
import android.util.Log
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

/**
 * `window.MarginNative` for the web UI (web/src/lib/native.ts has the page's side and the
 * message list). It is WebViewCompat.addWebMessageListener, not addJavascriptInterface: the
 * object is injected only into frames whose origin is the configured server's, and messages are
 * taken only from the top frame. The simulation frames are sandboxed `srcdoc` frames with an
 * opaque origin, so model-written code there never gets the object.
 */
class Bridge(private val handler: Handler) {
    interface Handler {
        fun notificationsState(): Map<String, Any?>
        fun notificationsTest()
        fun openSettings()

        // Reading aloud (ReadAloud.kt, Speech.kt).
        fun mediaState(state: MediaState)
        fun mediaStop()
        fun ttsCheck()
        fun ttsSpeak(id: String, text: String, rate: Float)
        fun ttsStop()
    }

    private var reply: JavaScriptReplyProxy? = null
    private var installedOn: String? = null

    /** (Re)install for this origin; returns false when the WebView is too old to offer it. */
    fun install(webView: WebView, origin: String): Boolean {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false
        if (installedOn == origin) return true
        if (installedOn != null) WebViewCompat.removeWebMessageListener(webView, NAME)
        WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin)) { _, message, sourceOrigin, isMainFrame, replyProxy ->
            receive(message, sourceOrigin, isMainFrame, replyProxy, origin)
        }
        installedOn = origin
        return true
    }

    private fun receive(message: WebMessageCompat, source: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy, origin: String) {
        if (!isMainFrame || originOf(source.toString()) != origin) return
        reply = proxy
        val m = try {
            JSONObject(message.data ?: return)
        } catch (_: Exception) {
            return
        }
        when (m.optString("type")) {
            "notifications.state" -> send("notifications.state", handler.notificationsState())
            "notifications.test" -> handler.notificationsTest()
            "open-settings" -> handler.openSettings()
            "media.state" -> handler.mediaState(mediaState { m.opt(it) })
            "media.stop" -> handler.mediaStop()
            "tts.check" -> handler.ttsCheck()
            "tts.speak" -> handler.ttsSpeak(m.optString("id"), m.optString("text"), speechRate((m.opt("rate") as? Number)?.toDouble()))
            "tts.stop" -> handler.ttsStop()
            else -> Log.i("MarginBridge", "unknown message ${m.optString("type")}")
        }
    }

    /** To the page that last spoke (main thread). */
    fun send(type: String, fields: Map<String, Any?>) {
        val o = JSONObject().put("type", type)
        for ((k, v) in fields) o.put(k, v ?: JSONObject.NULL)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        try {
            reply?.postMessage(o.toString())
        } catch (e: Exception) {
            Log.i("MarginBridge", "page gone: $e")
        }
    }

    companion object {
        const val NAME = "MarginNative"
    }
}
