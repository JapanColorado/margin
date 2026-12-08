package dev.russell.margin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LogicTest {
    @Test
    fun wordingMatchesTheServiceWorker() {
        assertEquals(Ping("1 question is waiting in Practice", "/practice", "margin-reminder"), wording("reminder", 1))
        assertEquals("12 questions are waiting in Practice", wording("reminder", 12).body)
        assertEquals(Ping("Test notification", "/today", "margin-test"), wording("test", 0))
    }

    @Test
    fun serverAddresses() {
        assertEquals(ServerInput.Ok("https://box.tail1.ts.net"), parseServer("box.tail1.ts.net", false))
        assertEquals(ServerInput.Ok("https://box.tail1.ts.net"), parseServer(" https://Box.tail1.ts.net/today ", false))
        assertEquals(ServerInput.Ok("https://box.tail1.ts.net:8443"), parseServer("https://box.tail1.ts.net:8443/", false))
        assertEquals(ServerInput.Ok("https://box.tail1.ts.net"), parseServer("https://box.tail1.ts.net:443", false))
        assertTrue(parseServer("http://10.0.2.2:8011", false) is ServerInput.Bad)
        assertEquals(ServerInput.Ok("http://10.0.2.2:8011"), parseServer("http://10.0.2.2:8011", true))
        assertTrue(parseServer("", true) is ServerInput.Bad)
        assertTrue(parseServer("ftp://x", true) is ServerInput.Bad)
        assertTrue(parseServer("https://", true) is ServerInput.Bad)
    }

    @Test
    fun origins() {
        assertEquals("https://box.ts.net", originOf("https://box.ts.net/books/1/today?x=1"))
        assertEquals("https://box.ts.net", originOf("https://BOX.ts.net:443/"))
        assertEquals("http://10.0.2.2:8011", originOf("http://10.0.2.2:8011/"))
        assertEquals("https://evil.example", originOf("https://evil.example/box.ts.net"))
        assertNull(originOf("about:srcdoc"))
        assertNull(originOf("mailto:someone@example.com"))
    }

    @Test
    fun pathsFromNotifications() {
        assertEquals("/practice", safePath("/practice"))
        assertEquals("/books/3/graph", safePath("/books/3/graph"))
        assertNull(safePath("//evil.example/x"))
        assertNull(safePath("https://evil.example"))
        assertNull(safePath(null))
        assertNull(safePath("/a b"))
    }

    @Test
    fun books() {
        assertTrue(isBookName("Intro to Probability.PDF"))
        assertTrue(isBookName("x.epub"))
        assertFalse(isBookName("x.pdf.zip"))
        assertFalse(isBookName(null))
    }

    @Test
    fun alarmsAndSlots() {
        assertEquals(1_000_000L + 30_000L, alarmAt(1_000_000L, 0L))
        assertEquals(2_000_000L + 60_000L, alarmAt(1_000_000L, 2_000_000L))
        assertEquals(listOf("a", "c", "b"), rememberSlot(listOf("a", "b", "c"), "b"))
        assertEquals(listOf("b", "c", "d"), rememberSlot(listOf("a", "b", "c"), "d", keep = 3))
    }

    @Test
    fun cloudflareAccess() {
        assertTrue(isAccessLogin("https://team.cloudflareaccess.com/cdn-cgi/access/login/margin.russelldwhite.com?redirect_url=%2Ftoday"))
        assertFalse("only over https", isAccessLogin("http://team.cloudflareaccess.com/"))
        assertFalse(isAccessLogin("https://cloudflareaccess.com.evil.example/"))
        assertFalse(isAccessLogin("https://evil.example/team.cloudflareaccess.com"))
        assertFalse(isAccessLogin("not a url"))

        assertTrue(isUnreachableStatus(502) && isUnreachableStatus(504) && isUnreachableStatus(530))
        assertFalse(isUnreachableStatus(404) || isUnreachableStatus(500) || isUnreachableStatus(403))

        val login = "https://team.cloudflareaccess.com/cdn-cgi/access/login/margin.russelldwhite.com"
        assertTrue(isAccessRefusal(302, login, "text/html"))
        assertTrue(isAccessRefusal(302, "/cdn-cgi/access/login?x=1", null))
        assertFalse("the server's own redirect", isAccessRefusal(307, "/api/books", "application/json"))
        assertTrue(isAccessRefusal(403, null, "text/html; charset=UTF-8"))
        assertTrue(isAccessRefusal(401, null, null))
        assertFalse("the server's access token, not Access", isAccessRefusal(401, null, "application/json"))
        assertFalse(isAccessRefusal(200, null, "text/html"))
    }

    @Test
    fun accessCookie() {
        assertEquals("abc.def.ghi", cookieValue("margin_token=x; CF_Authorization=abc.def.ghi; other=1", "CF_Authorization"))
        assertNull(cookieValue("CF_Authorization=; a=b", "CF_Authorization"))
        assertNull(cookieValue(null, "CF_Authorization"))
        val payload = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString("""{"aud":["x"],"exp":1767225600,"iat":1764633600}""".toByteArray())
        assertEquals(1767225600L, jwtExpiry("eyJhbGciOiJSUzI1NiJ9.$payload.c2ln"))
        assertNull(jwtExpiry("not-a-jwt"))
        assertNull(jwtExpiry("a.!!!.c"))
    }

    @Test
    fun mediaStateFromThePage() {
        // As JSONObject.opt gives them: Integer, Long or Double for numbers.
        val m = mapOf<String, Any?>(
            "playing" to true, "title" to " 6.1 Conditional probability ", "subtitle" to "Odds & Ends",
            "position_ms" to 61_500, "duration_ms" to 300_000L, "rate" to 1.77, "can_next" to true, "can_previous" to false,
        )
        assertEquals(MediaState(true, "6.1 Conditional probability", "Odds & Ends", 61_500L, 300_000L, 1.77f, canNext = true, canPrevious = false), mediaState { m[it] })
        // Missing or ill-typed: not playing, a title, no timeline, normal rate.
        val bad = mapOf<String, Any?>("playing" to "yes", "position_ms" to "12", "duration_ms" to -5, "rate" to 0, "title" to 3)
        assertEquals(MediaState(false, "Reading aloud", "", 0L, 0L, 1f, canNext = false, canPrevious = false), mediaState { bad[it] })
        // A position past the end is the end; with no duration (speech) it stands.
        assertEquals(1_000L, mediaState { mapOf("position_ms" to 5_000, "duration_ms" to 1_000)[it] }.positionMs)
        assertEquals(5_000L, mediaState { mapOf("position_ms" to 5_000.4)[it] }.positionMs)
        assertEquals(1f, mediaState { mapOf("rate" to Double.NaN)[it] }.rate, 0f)
    }

    @Test
    fun mediaButtonsShowWhereThereIsSomewhereToGo() {
        val s = MediaState(true, "t", "b", 0, 0, 1f, canNext = true, canPrevious = true)
        assertEquals(listOf(MediaButton.PREVIOUS, MediaButton.PAUSE, MediaButton.NEXT), mediaButtons(s))
        assertEquals(listOf(MediaButton.PLAY, MediaButton.NEXT), mediaButtons(s.copy(playing = false, canPrevious = false)))
        assertEquals(listOf(MediaButton.PAUSE), mediaButtons(s.copy(canNext = false, canPrevious = false)))
        assertEquals(listOf("previous", "play", "pause", "next"), MediaButton.entries.map { it.command })
    }

    @Test
    fun speechRateAndLanguage() {
        assertEquals(1f, speechRate(null), 0f)
        assertEquals(2.3f, speechRate(2.3), 0.0001f)
        assertEquals(4f, speechRate(9.0), 0f)
        assertEquals(0.25f, speechRate(0.1), 0f)
        assertEquals(1f, speechRate(-2.0), 0f)
        assertEquals(1f, speechRate(Double.NaN), 0f)
        assertEquals(java.util.Locale.UK, speechLanguage(java.util.Locale.UK))
        assertEquals(java.util.Locale.US, speechLanguage(java.util.Locale.GERMANY))
    }
}
