"""Web pages as books (ingest/web.py, ingest/webbook.py) and the guard on fetching
(ingest/fetch.py), against recorded answers: no network."""

from __future__ import annotations

import pytest

from margin.ingest import fetch, web, webbook
from margin.util import jload

from .webfake import PNG, FakeWeb, comment, forum_post, post


@pytest.fixture
def fweb(monkeypatch):
    return FakeWeb(monkeypatch)


# ---------------------------------------------------------------------- the guard


def test_forum_addresses():
    t = web.forum_target
    assert t("https://www.lesswrong.com/posts/abc123/some-slug") == ("post", "abc123")
    assert t("https://www.lesswrong.com/s/seq1/p/post9") == ("post", "post9")
    assert t("https://www.lesswrong.com/s/seq1") == ("sequence", "seq1")
    assert t("https://www.lesswrong.com/sequences/seq1") == ("sequence", "seq1")
    assert t("https://www.lesswrong.com/sequences/seq1/p/post9") == ("post", "post9")
    assert t("https://www.lesswrong.com/w/bayes-rule?lens=guide") == ("wiki", "bayes-rule")
    assert t("https://www.lesswrong.com/tag/ai") == ("wiki", "ai")
    assert t("https://www.lesswrong.com/") is None
    assert web.normalize_url("lesswrong.com/w/x?lens=guide#section") == "https://www.lesswrong.com/w/x"
    assert web.normalize_url("https://www.greaterwrong.com/posts/x") == "https://www.lesswrong.com/posts/x"
    assert web.normalize_url("https://Example.com/a?id=3") == "https://example.com/a?id=3"
    with pytest.raises(web.WebError):
        web.normalize_url("ftp://example.com/x")


@pytest.mark.parametrize(
    "ip, why",
    [
        ("127.0.0.1", "loopback"),
        ("10.1.2.3", "private"),
        ("192.168.1.10", "private"),
        ("172.18.0.5", "private"),  # a Docker network
        ("169.254.169.254", "link-local"),  # cloud metadata
        ("100.64.0.1", "private"),  # shared address space (Tailscale)
        ("::1", "loopback"),
        ("fd00::1", "private"),
        ("fe80::1", "link-local"),
        ("::ffff:127.0.0.1", "loopback"),
        ("0.0.0.0", "private"),  # "this network"
        ("224.0.0.1", "not on the public internet"),
    ],
)
def test_guard_refuses_addresses_off_the_public_web(fweb, ip, why):
    fweb.dns["evil.example"] = ip
    with pytest.raises(fetch.Refused, match=why):
        fetch.get("https://evil.example/page")
    assert fweb.asked == []  # nothing was sent


def test_guard_refuses_literal_addresses_schemes_and_names(fweb):
    for url in ("http://127.0.0.1:8000/api/books", "http://[::1]/", "http://169.254.169.254/latest/meta-data"):
        with pytest.raises(fetch.Refused):
            fetch.get(url)
    for url in ("file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/"):
        with pytest.raises(fetch.Refused, match="http and https"):
            fetch.get(url)
    with pytest.raises(fetch.Refused, match="not on the public internet"):
        fetch.get("http://localhost:8000/")
    with pytest.raises(fetch.Refused, match="user name or password"):
        fetch.get("https://user:pw@example.com/")
    fweb.dns["gone.example"] = "none"
    with pytest.raises(fetch.Refused, match="Could not find"):
        fetch.get("https://gone.example/")
    assert fweb.asked == []


def test_guard_checks_every_redirect(fweb):
    fweb.page("https://good.example/start", "", status=302, location="https://inner.example/admin")
    fweb.dns["inner.example"] = "10.0.0.7"
    with pytest.raises(fetch.Refused, match="private"):
        fetch.get("https://good.example/start")
    assert [a[1] for a in fweb.asked] == ["good.example/start"]  # the inner address was never asked
    # A redirect to a public page is followed; too many are refused.
    fweb.page("https://good.example/a", "", status=301, location="/b")
    fweb.page("https://good.example/b", "<p>here</p>")
    assert fetch.get("https://good.example/a").url == "https://good.example/b"
    fweb.page("https://good.example/loop", "", status=302, location="/loop")
    with pytest.raises(fetch.Refused, match="too many"):
        fetch.get("https://good.example/loop")


def test_guard_caps_sizes_and_takes_images_only_as_images(fweb, monkeypatch):
    monkeypatch.setattr(fetch, "PAGE_BYTES", 1000)
    fweb.page("https://big.example/", "x" * 5000)
    with pytest.raises(fetch.Refused, match="more than"):
        fetch.get("https://big.example/", cap=fetch.PAGE_BYTES)
    fweb.page("https://img.example/a.png", PNG, "image/png")
    fweb.page("https://img.example/fake.png", "<script>alert(1)</script>" * 4, "text/html")
    fweb.page("https://img.example/huge.png", PNG * 10, "image/png")
    monkeypatch.setattr(fetch, "IMAGE_BYTES", 300)
    assert fetch.get_image("https://img.example/a.png").body == PNG
    assert fetch.get_image("https://img.example/fake.png") is None  # not an image type
    assert fetch.get_image("https://img.example/huge.png") is None  # over the cap
    fweb.dns["inner.example"] = "192.168.0.2"
    assert fetch.get_image("https://inner.example/x.png") is None  # refused, quietly: the page goes on without it


def test_a_timeout_is_a_plain_refusal(fweb, monkeypatch):
    import httpx

    def slow(request):
        raise httpx.ReadTimeout("slow", request=request)

    monkeypatch.setattr(fetch, "TRANSPORT", httpx.MockTransport(slow))
    with pytest.raises(fetch.Refused, match="too long"):
        fetch.get("https://slow.example/")


# ---------------------------------------------------------------------- articles


def test_post_with_mathjax_images_and_top_comments(env, fweb, monkeypatch):
    monkeypatch.setattr(web, "MAX_COMMENTS", 2)
    forum_post(fweb)
    s, db, script = env
    book_id, existed = webbook.open_page("https://www.lesswrong.com/posts/p1/a-post?commentId=x")
    assert not existed
    b = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    assert (b["format"], b["mode"], b["title"], b["author"]) == ("web", "read", "A Post About Zorblatts", "Author, Co")
    assert b["source_url"] == "https://www.lesswrong.com/posts/p1/a-post"
    chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    assert [c["title"] for c in chapters] == ["A Post About Zorblatts"]
    pages = db.all("SELECT * FROM pages WHERE book_id = ? ORDER BY page_no", [book_id])
    assert [p["source"] for p in pages] == ["web", "web-comments"]
    body = pages[0]["markdown"]
    assert body.startswith("# A Post About Zorblatts\n\n*Author, Co · 2024-01-01*")
    assert "The area is $x^2$ square feet, and it costs \\$5 a week." in body  # maths back to TeX; a price stays a price
    assert "$$\\frac{a}{b} = c$$" in body
    assert "## Part one" in body and "## Part two" in body  # the post's own headings are sections of the chapter
    # The image was fetched into the book's folder and is a figure block of its own.
    units = db.all("SELECT * FROM reader_units WHERE book_id = ? ORDER BY ord", [book_id])
    blocks = [b for u in units for b in jload(u["blocks"], [])]
    fig = next(b for b in blocks if b["type"] == "figure")
    assert fig["md"] == "A zorblatt in its teapot" and fig["figure"]["file"].endswith(".png")
    assert (webbook.folder_for(s, b["sha256"]) / fig["figure"]["file"]).read_bytes() == PNG
    # Units: the post cut at its headings, then its comments as a last unit of their own.
    assert [u["title"] for u in units] == ["A Post About Zorblatts", "Part two", "Comments"]  # the title runs into the first section
    comments = " ".join(b["md"] for b in jload(units[-1]["blocks"], []))
    assert "Comment text low" not in comments  # only the best two, with the comment the best one answers
    assert comments.index("Comment text root") < comments.index("Comment text reply") < comments.index("Comment text other")
    assert "**user-reply** (replying to user-root) · 50 karma · 2024-01-02" in comments
    # Comments are read, not mapped: they are not in the chunks a concept map is made from.
    assert all("Comment text" not in c["text"] for c in db.all("SELECT text FROM chunks WHERE book_id = ?", [book_id]))
    assert script.calls == []  # no model
    # The same address again is the same book.
    assert webbook.open_page("lesswrong.com/posts/p1/a-post") == (book_id, True)


def test_wiki_page_with_tabs(env, fweb):
    fweb.gql["tagBySlug"] = {
        "tags": {
            "results": [
                {
                    "name": "Bayes' rule", "subtitle": "How to update",
                    "description": {"html": '<h2>Intro</h2><p>See <a href="/w/odds">odds</a>. The rule is <span class="math" data-tex="P(A|B)"></span>.</p>'},
                    "lenses": [
                        {"title": "Bayes' rule: Guide", "tabTitle": "Guide", "tabSubtitle": None, "index": 1, "contents": {"html": "<p>The guide says this.</p>"}},
                        {"title": "Bayes' rule", "tabTitle": "Definition", "tabSubtitle": "formal", "index": 0, "contents": {"html": "<p>The definition.</p>"}},
                    ],
                }
            ]
        }
    }  # fmt: skip
    s, db, _ = env
    book_id, _ = webbook.open_page("https://www.lesswrong.com/w/bayes-rule?lens=guide")
    chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    assert [c["title"] for c in chapters] == ["Bayes' rule: Main", "Definition (formal)", "Guide"]
    main = db.val("SELECT markdown FROM pages WHERE book_id = ? AND page_no = 1", [book_id])
    assert "*How to update*" in main and "The rule is $P(A|B)$." in main
    guide = db.val("SELECT markdown FROM pages WHERE book_id = ? AND page_no = 3", [book_id])
    assert guide.startswith("# Guide\n\n*Bayes' rule: Guide*")
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE book_id = ?", [book_id]) == 3


def test_sequence_is_one_book_with_a_chapter_per_post(env, fweb):
    long_post = post("p2", "Post Two", "<h2>First</h2>" + "<p>" + "Word " * 400 + "</p><h2>Second</h2><p>" + "Word " * 400 + "</p>")
    fweb.gql["sequence(input"] = {
        "sequence": {
            "result": {
                "title": "A Sequence", "user": {"displayName": "EY"}, "contents": {"html": "<p>About it.</p>"},
                "chapters": [
                    {"title": None, "subtitle": None, "contents": None, "posts": [post("p1", "Post One", "<p>Short post.</p>")]},
                    {"title": "Part II", "subtitle": "Later", "contents": {"html": "<p>Part two begins.</p>"}, "posts": [long_post]},
                ],
            }
        }
    }  # fmt: skip
    fweb.gql["postCommentsTop"] = {"comments": {"results": [comment("c1", None, 3)]}}
    s, db, _ = env
    book_id, _ = webbook.open_page("https://www.lesswrong.com/s/seq1")
    assert db.val("SELECT title FROM books WHERE id = ?", [book_id]) == "A Sequence"
    chapters = db.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [book_id])
    assert [c["title"] for c in chapters] == ["Introduction", "Post One", "Part II", "Post Two"]
    units = {c["title"]: [u["title"] for u in db.all("SELECT title FROM reader_units WHERE chapter_id = ? ORDER BY ord", [c["id"]])] for c in chapters}
    # A short post is one unit; a post with headings of its own is cut at them; each ends with its comments.
    assert units["Post One"] == ["Post One", "Comments"]
    assert units["Post Two"] == ["Post Two", "Second", "Comments"]  # (its title runs into the first section)
    assert units["Part II"] == ["Part II"]


def test_generic_page_through_readability(env, fweb):
    para = "<p>" + "A sentence about zorblatts, with commas, that goes on. " * 12 + "</p>"
    fweb.page(
        "https://zorb.example/care",
        f"""<html><head><title>Zorblatt Care - Marmalade Weekly</title><meta name="author" content="Pat Q"></head><body>
        <nav><a href="/">Home</a><a href="/about">About</a></nav>
        <article><h1>Zorblatt Care</h1>{para}<p><img src="/img/z.png" srcset="/img/z2.png 2x" loading="lazy" alt="A zorblatt"></p>
        <h2>Rinsing<span class="mw-editsection">[edit]</span></h2>{para}<script>track()</script>
        <table><tr><th>Day</th><th>Tea</th></tr><tr><td>Monday</td><td>Cold</td></tr></table></article>
        <footer>Copyright</footer></body></html>""",
    )
    fweb.image("https://zorb.example/img/z.png")
    s, db, _ = env
    book_id, _ = webbook.open_page("https://zorb.example/care")
    b = db.one("SELECT * FROM books WHERE id = ?", [book_id])
    assert (b["title"], b["author"]) == ("Zorblatt Care", "Pat Q")
    md = db.val("SELECT markdown FROM pages WHERE book_id = ?", [book_id])
    assert "track()" not in md and "[edit]" not in md and "Copyright" not in md and "Home" not in md
    assert "## Rinsing" in md and md.count("Zorblatt Care") == 1  # (readability leaves out a table this small)
    blocks = [x for u in db.all("SELECT blocks FROM reader_units WHERE book_id = ?", [book_id]) for x in jload(u["blocks"], [])]
    assert any(x["type"] == "figure" and x["md"] == "A zorblatt" for x in blocks)


def test_pages_that_are_not_articles(env, fweb):
    fweb.page("https://zorb.example/file.pdf", b"%PDF-1.4 ...", "application/pdf")
    with pytest.raises(web.WebError, match="PDF or EPUB"):
        webbook.open_page("https://zorb.example/file.pdf")
    fweb.page("https://zorb.example/empty", "<html><head><title>Empty page</title></head><body><script>app()</script></body></html>")
    with pytest.raises(web.WebError, match="No article text"):
        webbook.open_page("https://zorb.example/empty")
    fweb.dns["intranet.example"] = "10.0.0.1"
    with pytest.raises(web.WebError, match="private"):
        webbook.open_page("https://intranet.example/wiki")


def test_web_images_are_served_with_the_book(env, fweb):
    from fastapi.testclient import TestClient

    from margin.api.app import create_app

    forum_post(fweb)
    s, db, _ = env
    with TestClient(create_app()) as client:
        r = client.post("/api/books/web", json={"url": "https://www.lesswrong.com/posts/p1/a-post"})
        assert r.status_code == 200, r.text
        book = r.json()["book"]
        assert book["format"] == "web" and book["mode"] == "read" and book["source_url"].endswith("/posts/p1/a-post")
        u = db.one("SELECT id, blocks FROM reader_units WHERE book_id = ? AND blocks LIKE '%\"figure\"%'", [book["id"]])
        fig = next(b for b in jload(u["blocks"], []) if b["type"] == "figure")
        view = client.get(f"/api/reader/units/{u['id']}").json()
        shown = next(b for b in view["blocks"] if b.get("i") == fig["i"])
        assert shown["image"] is True and view["paged"] is False
        img = client.get(f"/api/reader/units/{u['id']}/figures/{fig['i']}")
        assert img.status_code == 200 and img.content == PNG and img.headers["content-type"] == "image/png"
        assert "sandbox" in img.headers["content-security-policy"]
        assert client.post("/api/books/web", json={"url": "http://127.0.0.1:8000/"}).status_code == 400
