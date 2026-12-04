package dev.russell.margin

import java.net.URI
import java.util.Base64
import java.util.Locale

// The app's decisions that need no Android: unit-tested on the JVM (src/test).

/** What a notification says and where a tap goes. */
data class Ping(val body: String, val path: String, val tag: String)

/**
 * The fixed words for a ping, exactly as web/public/sw.js's `wording()`: only its kind and a
 * count are known, and only they are used. Keep the two in step. The one kind sent is the daily
 * reminder (src/margin/push.py), set in the web UI's Settings; "test" is the test button's.
 */
fun wording(kind: String, n: Int): Ping = when (kind) {
    "reminder" -> Ping(
        if (n == 1) "1 question is waiting in Practice" else "$n questions are waiting in Practice",
        "/practice",
        "margin-reminder",
    )
    else -> Ping("Test notification", "/today", "margin-test")
}

sealed class ServerInput {
    data class Ok(val origin: String) : ServerInput()
    data class Bad(val why: String) : ServerInput()
}

/**
 * The server's origin from what was typed: "machine.tailnet.ts.net" → "https://machine.tailnet.ts.net".
 * Margin is served at the root of its origin, so any path is dropped. Plain http only where
 * the build allows it (debug builds, for a test server).
 */
fun parseServer(input: String, allowHttp: Boolean): ServerInput {
    val text = input.trim()
    if (text.isEmpty()) return ServerInput.Bad("Enter the server's address.")
    val withScheme = if ("://" in text) text else "https://$text"
    val uri = try {
        URI(withScheme)
    } catch (_: Exception) {
        return ServerInput.Bad("That is not a web address.")
    }
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if (host.isNullOrEmpty()) return ServerInput.Bad("That is not a web address.")
    if (scheme != "https" && !(scheme == "http" && allowHttp)) {
        return ServerInput.Bad(
            if (scheme == "http") "Use the server's https:// address." else "Use an https:// address.",
        )
    }
    return ServerInput.Ok(origin(scheme, host, uri.port))
}

private fun origin(scheme: String, host: String, port: Int): String {
    val default = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
    return "$scheme://${host.lowercase()}" + if (port == -1 || default) "" else ":$port"
}

/** The origin of a URL ("scheme://host[:port]"), or null for one without a host. */
fun originOf(url: String): String? = try {
    val uri = URI(url)
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if (scheme == null || host.isNullOrEmpty()) null else origin(scheme, host, uri.port)
} catch (_: Exception) {
    null
}

/** A path inside the app to navigate to ("/practice"), or null for anything else. */
fun safePath(path: String?): String? =
    path?.takeIf { it.startsWith("/") && !it.startsWith("//") && !it.contains('\\') && it.none { c -> c.isWhitespace() } }

/** Whether a file is something the server takes as a book (its upload route checks the extension). */
fun isBookName(name: String?): Boolean = name != null && Regex("""\.(pdf|epub)$""", RegexOption.IGNORE_CASE).containsMatchIn(name)

/**
 * When to wake for the next slot. A little after the server's `next_at`, so that a phone clock
 * slightly ahead of the server's still finds the slot due; never sooner than a minute from now,
 * so a clock far ahead cannot make the app poll in a loop.
 */
fun alarmAt(nextAtMillis: Long, nowMillis: Long): Long = maxOf(nextAtMillis + 30_000L, nowMillis + 60_000L)

/** The record of slots already shown on this device (each slot is shown once), newest last, bounded. */
fun rememberSlot(shown: List<String>, slot: String, keep: Int = 40): List<String> =
    (shown.filter { it != slot } + slot).takeLast(keep)

// ---- Cloudflare Access (the login in front of the release server)

/** The Access login page (on the team domain), which must open inside the WebView, not the browser. */
fun isAccessLogin(url: String): Boolean = try {
    val uri = URI(url)
    uri.scheme.equals("https", ignoreCase = true) && uri.host.orEmpty().lowercase().endsWith(".cloudflareaccess.com")
} catch (_: Exception) {
    false
}

/**
 * A main-frame status that means the server is out of reach rather than that a page is missing:
 * 502-504 from a proxy (or the service worker's 503 with no copy of the page yet), and 520-530,
 * Cloudflare's own when the tunnel or the server behind it is down.
 */
fun isUnreachableStatus(code: Int): Boolean = code in 502..504 || code in 520..530

/**
 * Whether an answer to one of the app's own calls came from Access rather than the server, i.e.
 * the login has expired: a redirect to the login page, or a refusal that is not the server's JSON.
 */
fun isAccessRefusal(code: Int, location: String?, contentType: String?): Boolean = when {
    code in 300..399 -> location != null && (isAccessLogin(location) || location.contains("/cdn-cgi/access/"))
    code == 401 || code == 403 -> contentType?.contains("json", ignoreCase = true) != true
    else -> false
}

/** One cookie's value from a Cookie header ("a=1; b=2"), or null. */
fun cookieValue(header: String?, name: String): String? =
    header?.split(';')?.map { it.trim() }?.firstOrNull { it.startsWith("$name=") }?.substringAfter('=')?.takeIf { it.isNotEmpty() }

/** A JWT's `exp` (seconds since the epoch), read without checking its signature (the server does that), or null. */
fun jwtExpiry(token: String): Long? = try {
    val payload = token.split('.').getOrNull(1) ?: throw IllegalArgumentException()
    val json = String(Base64.getUrlDecoder().decode(payload.trimEnd('=')))
    Regex(""""exp"\s*:\s*(\d+)""").find(json)?.groupValues?.get(1)?.toLong()
} catch (_: Exception) {
    null
}

// ---- reading aloud (ReadAloud.kt, Speech.kt)

/** What the page's read-aloud player says it is doing (`media.state`): times in the audio's own milliseconds. */
data class MediaState(
    val playing: Boolean,
    val title: String,
    val subtitle: String,
    val positionMs: Long,
    val durationMs: Long,
    val rate: Float,
    val canNext: Boolean,
    val canPrevious: Boolean,
)

/**
 * A `media.state` message as a MediaState, its fields read through `field` (JSONObject.opt in
 * the Bridge). A missing or ill-typed field takes a harmless value: not playing, no duration (no
 * seek bar), normal rate, no next or previous.
 */
fun mediaState(field: (String) -> Any?): MediaState {
    fun num(k: String) = (field(k) as? Number)?.toDouble()?.takeIf { it.isFinite() }
    fun str(k: String) = (field(k) as? String)?.trim().orEmpty()
    fun bool(k: String) = field(k) as? Boolean ?: false
    val duration = (num("duration_ms")?.toLong() ?: 0L).coerceAtLeast(0L)
    val position = (num("position_ms")?.toLong() ?: 0L).coerceAtLeast(0L).let { if (duration > 0) it.coerceAtMost(duration) else it }
    return MediaState(
        playing = bool("playing"),
        title = str("title").ifEmpty { "Reading aloud" },
        subtitle = str("subtitle"),
        positionMs = position,
        durationMs = duration,
        rate = num("rate")?.takeIf { it > 0 }?.toFloat() ?: 1f,
        canNext = bool("can_next"),
        canPrevious = bool("can_previous"),
    )
}

/** A button on the read-aloud notification, and the `media.command` action it sends. */
enum class MediaButton(val command: String) { PREVIOUS("previous"), PLAY("play"), PAUSE("pause"), NEXT("next") }

/** The notification's buttons in order (all of them shown when it is folded): previous and next only where there is a section to go to. */
fun mediaButtons(s: MediaState): List<MediaButton> = buildList {
    if (s.canPrevious) add(MediaButton.PREVIOUS)
    add(if (s.playing) MediaButton.PAUSE else MediaButton.PLAY)
    if (s.canNext) add(MediaButton.NEXT)
}

/** TextToSpeech's rate for the page's (1.0 normal), kept within what engines say clearly. */
fun speechRate(rate: Double?): Float = (rate?.takeIf { it.isFinite() && it > 0 } ?: 1.0).coerceIn(0.25, 4.0).toFloat()

/** The speech fallback's language: the phone's when it is English (what Margin reads aloud is English), else US English. */
fun speechLanguage(phone: Locale): Locale = if (phone.language == "en") phone else Locale.US
