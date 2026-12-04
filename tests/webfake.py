"""The web as tests see it: no network. Names resolve through `dns` (public by default) and
requests are answered from recorded pages and GraphQL answers, through ingest/fetch.py's
TRANSPORT, so the guard (address checks, the pinned connection, redirects, caps) runs for real."""

from __future__ import annotations

import base64
import json
import socket

import httpx

from margin.ingest import fetch

PUBLIC_IP = "93.184.215.14"
# A 1x1 PNG.
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


class FakeWeb:
    def __init__(self, monkeypatch):
        self.pages: dict[str, tuple[int, dict, bytes]] = {}  # "host/path?query" -> (status, headers, body)
        self.gql: dict[str, object] = {}  # a word of the query -> its data
        self.dns: dict[str, str] = {}
        self.asked: list[tuple[str, str, str]] = []  # (method, "host/path", the address connected to)
        self.queries: list[str] = []
        monkeypatch.setattr(fetch, "TRANSPORT", httpx.MockTransport(self.handle))
        monkeypatch.setattr(fetch.socket, "getaddrinfo", self.getaddrinfo)

    def getaddrinfo(self, host, port, *args, **kwargs):
        ip = self.dns.get(host, PUBLIC_IP)
        if ip == "none":
            raise socket.gaierror("no such host")
        fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
        return [(fam, socket.SOCK_STREAM, 6, "", (ip, port))]

    def page(self, url: str, body: bytes | str, ctype: str = "text/html; charset=utf-8", status: int = 200, **headers) -> None:
        key = url.split("://", 1)[1]
        self.pages[key] = (status, {"content-type": ctype, **headers}, body.encode() if isinstance(body, str) else body)

    def image(self, url: str, data: bytes = PNG, ctype: str = "image/png") -> None:
        self.page(url, data, ctype)

    def handle(self, request: httpx.Request) -> httpx.Response:
        host = request.headers["host"]
        key = host + request.url.raw_path.decode()
        self.asked.append((request.method, key, request.url.host))
        assert request.url.host == self.dns.get(host.split(":")[0], PUBLIC_IP), "the request must go to the address that was checked"
        assert request.extensions.get("sni_hostname") == host.split(":")[0]
        if request.url.path == "/graphql":
            query = json.loads(request.content)["query"]
            self.queries.append(query)
            for word, data in self.gql.items():
                if word in query:
                    return httpx.Response(200, headers={"content-type": "application/json"}, content=json.dumps({"data": data}).encode())
            raise AssertionError(f"unexpected query {query}")
        if key in self.pages:
            status, headers, body = self.pages[key]
            return httpx.Response(status, headers=headers, content=body)
        return httpx.Response(404, content=b"not found")


def comment(cid, parent, score, html=None):
    return {
        "_id": cid, "parentCommentId": parent, "baseScore": score, "postedAt": "2024-01-02T00:00:00Z", "deleted": False,
        "user": {"displayName": f"user-{cid}"}, "contents": {"html": html or f"<p>Comment text {cid} goes here.</p>"},
    }  # fmt: skip


MATHJAX_X2 = '<span class="math-tex"><span class="mjpage"><span class="mjx-chtml"><span class="mjx-math" aria-label="x^2"><span>x</span></span></span></span></span>'
MATHJAX_BLOCK = (
    '<span class="math-tex"><span class="mjpage mjpage__block"><span class="mjx-chtml MJXc-display">'
    '<span class="mjx-math" aria-label="\\frac{a}{b} = c"></span></span></span></span>'
)


def post(pid="p1", title="A Post About Zorblatts", body=None):
    para = "<p>" + "Zorblatts are small creatures that live in teapots and sing at dawn. " * 25 + "</p>"
    return {
        "_id": pid, "title": title, "slug": "a-post", "postedAt": "2024-01-01T00:00:00Z", "pageUrl": f"https://www.lesswrong.com/posts/{pid}/a-post",
        "user": {"displayName": "Author"}, "coauthors": [{"displayName": "Co"}],
        "contents": {"html": body or (
            f"<h1>Part one</h1><p>The area is {MATHJAX_X2} square feet, and it costs $5 a week.</p>{para}"
            f'<figure><img src="/images/zorb.png" alt=""><figcaption>A zorblatt in its teapot</figcaption></figure>'
            f"{MATHJAX_BLOCK}<h1>Part two</h1>{para}<p>The second part ends here.</p>"
        )},
    }  # fmt: skip


def forum_post(web: FakeWeb, pid="p1", **kw) -> None:
    web.gql["post(input"] = {"post": {"result": post(pid, **kw)}}
    web.gql["postCommentsTop"] = {"comments": {"results": [comment("root", None, 5), comment("reply", "root", 50), comment("other", None, 20), comment("low", None, 1)]}}
    web.image("https://www.lesswrong.com/images/zorb.png")
