package dev.russell.crucible

import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.time.OffsetDateTime
import javax.net.ssl.SSLException

/**
 * The few calls the app makes itself, with the access token as a Bearer header (the server takes
 * it as well as the cookie the web UI uses). Blocking: call from a background thread.
 */
class ServerApi(private val origin: String, private val token: String) {

    sealed class Check {
        data class Ok(val version: String) : Check()
        data object BadToken : Check()
        data class NotCrucible(val detail: String) : Check()
        data class Unreachable(val detail: String) : Check()
    }

    class HttpError(val status: Int, message: String) : IOException(message)

    private fun open(path: String, method: String = "GET", readTimeoutMs: Int = 20_000): HttpURLConnection =
        (URL(origin + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 10_000
            readTimeout = readTimeoutMs
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            if (token.isNotEmpty()) setRequestProperty("Authorization", "Bearer $token")
        }

    private fun HttpURLConnection.body(): String {
        val stream = if (responseCode in 200..299) inputStream else errorStream
        return stream?.use { it.readBytes().decodeToString() } ?: ""
    }

    private fun json(path: String): JSONObject {
        val c = open(path)
        try {
            val code = c.responseCode
            val text = c.body()
            if (code !in 200..299) throw HttpError(code, detail(text) ?: "HTTP $code")
            return JSONObject(text)
        } finally {
            c.disconnect()
        }
    }

    private fun detail(text: String): String? = try {
        JSONObject(text).optString("detail").takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
        null
    }

    /** The connection check of the setup screen: GET /api/health. */
    fun check(): Check = try {
        val c = open("/api/health", readTimeoutMs = 30_000)
        try {
            val code = c.responseCode
            val text = c.body()
            when {
                code == 401 -> Check.BadToken
                code in 200..299 -> {
                    val version = try { JSONObject(text).takeIf { it.has("version") }?.getString("version") } catch (_: Exception) { null }
                    if (version == null) Check.NotCrucible("The address answered, but not as Crucible does.") else Check.Ok(version)
                }
                code in 502..504 -> Check.Unreachable("The address answered (HTTP $code), but Crucible behind it did not. Is `crucible serve` running?")
                else -> Check.NotCrucible("The address answered with HTTP $code.")
            }
        } finally {
            c.disconnect()
        }
    } catch (e: SSLException) {
        Check.Unreachable("The secure connection failed: ${e.message}")
    } catch (e: IOException) {
        Check.Unreachable(e.message ?: e.javaClass.simpleName)
    }

    data class DueSlot(val kind: String, val slot: String, val n: Int, val bookId: Int?)
    data class Due(val due: List<DueSlot>, val nextAtMillis: Long?)

    /** GET /api/push/due: which notification slots have come, and when the next one starts. */
    fun due(): Due {
        val o = json("/api/push/due")
        val arr = o.getJSONArray("due")
        val slots = (0 until arr.length()).map { i ->
            val d = arr.getJSONObject(i)
            DueSlot(d.getString("kind"), d.getString("slot"), d.optInt("n", 0), if (d.isNull("book_id")) null else d.getInt("book_id"))
        }
        val next = if (o.isNull("next_at")) null else OffsetDateTime.parse(o.getString("next_at")).toInstant().toEpochMilli()
        return Due(slots, next)
    }

    data class Uploaded(val title: String, val bookId: Int, val structuring: Boolean)

    /**
     * POST /api/books (multipart, field "file"), as the Library's upload does. `size` is the
     * file's length when known (then the body is streamed with a fixed length), else -1.
     */
    fun upload(name: String, mime: String, size: Long, input: InputStream, progress: (Long) -> Unit): Uploaded {
        val boundary = "----crucible" + System.nanoTime()
        val safeName = name.replace("\"", "").replace("\r", "").replace("\n", "")
        val head = ("--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$safeName\"\r\n" +
            "Content-Type: $mime\r\n\r\n").toByteArray()
        val tail = "\r\n--$boundary--\r\n".toByteArray()
        val c = open("/api/books", "POST", readTimeoutMs = 300_000)
        try {
            c.doOutput = true
            c.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
            if (size >= 0) c.setFixedLengthStreamingMode(head.size + size + tail.size) else c.setChunkedStreamingMode(64 * 1024)
            c.outputStream.use { out ->
                out.write(head)
                val buf = ByteArray(64 * 1024)
                var sent = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    sent += n
                    progress(sent)
                }
                out.write(tail)
            }
            val code = c.responseCode
            val text = c.body()
            if (code !in 200..299) throw HttpError(code, detail(text) ?: "HTTP $code")
            val o = JSONObject(text)
            val book = o.getJSONObject("book")
            return Uploaded(book.optString("title", name), book.getInt("id"), !o.isNull("job_id"))
        } finally {
            c.disconnect()
        }
    }
}
