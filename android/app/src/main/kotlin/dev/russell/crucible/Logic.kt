package dev.russell.crucible

import java.net.URI

// The app's decisions that need no Android: unit-tested on the JVM (src/test).

/** What a notification says and where a tap goes. */
data class Ping(val body: String, val path: String, val tag: String)

/**
 * The fixed words for a ping, exactly as web/public/sw.js's `wording()`: only its kind and a
 * count are known, and only they are used. Keep the two in step.
 */
fun wording(kind: String, n: Int, bookId: Int?): Ping {
    val book = bookId ?: 0
    return when (kind) {
        "micro" -> Ping(
            when {
                n == 1 -> "1 quick question is due"
                n > 1 -> "$n quick questions are due"
                else -> "Quick questions are due"
            },
            if (book != 0) "/books/$book/micro" else "/today",
            "crucible-micro",
        )
        "presleep" -> Ping(
            if (n > 0 && n != 5) "Tonight's $n are ready" else "Tonight's five are ready",
            if (book != 0) "/books/$book/presleep" else "/today",
            "crucible-presleep",
        )
        else -> Ping("Test notification", "/today", "crucible-test")
    }
}

sealed class ServerInput {
    data class Ok(val origin: String) : ServerInput()
    data class Bad(val why: String) : ServerInput()
}

/**
 * The server's origin from what was typed: "machine.tailnet.ts.net" → "https://machine.tailnet.ts.net".
 * Crucible is served at the root of its origin, so any path is dropped. Plain http only where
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
            if (scheme == "http") "Use the https:// address (tailscale serve gives the server one)." else "Use an https:// address.",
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

/** A path inside the app to navigate to ("/books/3/micro"), or null for anything else. */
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
