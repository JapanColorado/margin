package dev.russell.crucible

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LogicTest {
    @Test
    fun wordingMatchesTheServiceWorker() {
        assertEquals(Ping("1 quick question is due", "/books/3/micro", "crucible-micro"), wording("micro", 1, 3))
        assertEquals("3 quick questions are due", wording("micro", 3, 3).body)
        assertEquals(Ping("Quick questions are due", "/today", "crucible-micro"), wording("micro", 0, null))
        assertEquals(Ping("Tonight's five are ready", "/books/2/presleep", "crucible-presleep"), wording("presleep", 5, 2))
        assertEquals("Tonight's 3 are ready", wording("presleep", 3, 2).body)
        assertEquals("Tonight's five are ready", wording("presleep", 0, 2).body)
        assertEquals(Ping("Test notification", "/today", "crucible-test"), wording("test", 0, null))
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
        assertEquals("/books/3/micro", safePath("/books/3/micro"))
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
        assertTrue(isAccessLogin("https://team.cloudflareaccess.com/cdn-cgi/access/login/crucible.rdwhite.fyi?redirect_url=%2Ftoday"))
        assertFalse("only over https", isAccessLogin("http://team.cloudflareaccess.com/"))
        assertFalse(isAccessLogin("https://cloudflareaccess.com.evil.example/"))
        assertFalse(isAccessLogin("https://evil.example/team.cloudflareaccess.com"))
        assertFalse(isAccessLogin("not a url"))

        assertTrue(isUnreachableStatus(502) && isUnreachableStatus(504) && isUnreachableStatus(530))
        assertFalse(isUnreachableStatus(404) || isUnreachableStatus(500) || isUnreachableStatus(403))

        val login = "https://team.cloudflareaccess.com/cdn-cgi/access/login/crucible.rdwhite.fyi"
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
        assertEquals("abc.def.ghi", cookieValue("crucible_token=x; CF_Authorization=abc.def.ghi; other=1", "CF_Authorization"))
        assertNull(cookieValue("CF_Authorization=; a=b", "CF_Authorization"))
        assertNull(cookieValue(null, "CF_Authorization"))
        val payload = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString("""{"aud":["x"],"exp":1767225600,"iat":1764633600}""".toByteArray())
        assertEquals(1767225600L, jwtExpiry("eyJhbGciOiJSUzI1NiJ9.$payload.c2ln"))
        assertNull(jwtExpiry("not-a-jwt"))
        assertNull(jwtExpiry("a.!!!.c"))
    }
}
