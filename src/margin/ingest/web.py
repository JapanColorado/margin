"""Web pages as books: LessWrong, the Alignment Forum and the EA Forum
through the sites' GraphQL API (posts, sequences, wiki pages), any other page through readability.

`fetch_article` gives an `Article`: chapters of cleaned HTML. `to_markdown` turns one part into
the Markdown the Reader's blocks are cut from (ingest/webbook.py stores it as the book's "pages"),
with MathJax, KaTeX and MathML back to `$…$`, and each image fetched into the book's folder and
left as a block of its own, `![alt](img:<file>)` (pipeline/reader.web_units makes it a figure).

How a page is laid out as a book:
- a post: one chapter, the post; its sections (its own headings) give the Reader's units as any
  book's do, and its 30 best comments (with the comments they answer) are a last unit of their own;
- a sequence: one chapter per post, laid out as a post is (so a post with headings of its own is
  read in several units, and a short one in one), each with its comments as its last unit; the
  sequence's description, and a part of the sequence that has a description, are chapters too;
- a wiki page: one chapter, or one per tab ("lens") when it has tabs;
- any other page: one chapter, the article readability finds.

Every request goes through ingest/fetch.py, which refuses addresses that are not on the public
web. Tests answer through `fetch.TRANSPORT` (tests/webfake.py).
"""

from __future__ import annotations

import hashlib
import html as html_mod
import re
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path

import lxml.html
from bs4 import BeautifulSoup, NavigableString, Tag

from . import fetch
from .epub import html_to_markdown

MAX_COMMENTS = 30  # the best comments kept under a post (the comments they answer come along)
FETCH_COMMENTS = 500
MAX_IMAGES = 200  # per book

# ForumMagnum sites share one GraphQL API; GreaterWrong mirrors LessWrong.
FORUMS = {
    "lesswrong.com": "https://www.lesswrong.com",
    "greaterwrong.com": "https://www.lesswrong.com",
    "alignmentforum.org": "https://www.alignmentforum.org",
    "forum.effectivealtruism.org": "https://forum.effectivealtruism.org",
}
IMAGE_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif"}
_MARK = re.compile(r"!\[([^\]\n]*)\]\(img:([0-9a-f]{16}\.[a-z]+)\)")


class WebError(Exception):
    """The page could not be made into a book; the message is for the owner."""


@dataclass
class Part:
    """One stretch of a chapter: a post's text, its comments, a tab of a wiki page."""

    title: str  # a heading over it ("" for a post's own text: the chapter's title heads it)
    html: str
    byline: str = ""
    comments: bool = False


@dataclass
class Chapter:
    title: str
    parts: list[Part] = field(default_factory=list)
    url: str | None = None


@dataclass
class Article:
    title: str
    url: str
    author: str = ""
    chapters: list[Chapter] = field(default_factory=list)
    kind: str = "page"  # post | sequence | wiki | page


# ---------------------------------------------------------------------- addresses


def normalize_url(url: str) -> str:
    url = (url or "").strip()
    if not re.match(r"^[a-z][a-z0-9+.-]*://", url, re.I):
        url = "https://" + url
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise WebError(f"Not a web address: {url}")
    site = FORUMS.get(_host(url))
    if site:  # one address for a forum page: the site's own host, and no query (?lens=, ?commentId=)
        return site + parts.path
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc.lower(), parts.path, parts.query, ""))


def _host(url: str) -> str:
    return (urllib.parse.urlsplit(url).hostname or "").lower().removeprefix("www.")


def forum_target(url: str) -> tuple[str, str] | None:
    """What a forum address points at: ("post", id), ("post-slug", slug), ("sequence", id),
    ("wiki", slug), or None for pages that are not articles (front page, users, …)."""
    parts = [p for p in urllib.parse.urlsplit(url).path.split("/") if p]
    if len(parts) >= 4 and parts[0] in ("s", "sequences") and parts[2] == "p":
        return ("post", parts[3])
    if len(parts) >= 2 and parts[0] == "posts":
        return ("post", parts[1])
    if len(parts) >= 2 and parts[0] in ("s", "sequences"):
        return ("sequence", parts[1])
    if len(parts) >= 2 and parts[0] in ("w", "tag", "tags", "topics", "wiki"):
        return ("wiki", parts[1])
    if len(parts) == 2 and parts[0] in ("rationality", "codex", "hpmor", "highlights"):
        return ("post-slug", parts[1])
    return None


# ---------------------------------------------------------------------- fetching


def fetch_article(url: str) -> Article:
    url = normalize_url(url)
    site = FORUMS.get(_host(url))
    target = forum_target(url) if site else None
    try:
        if site and target:
            return _forum(site, url, target)
        r = fetch.get(url)
    except fetch.Refused as e:
        raise WebError(str(e)) from e
    if r.content_type in ("application/pdf", "application/epub+zip") or r.body[:5] == b"%PDF-":
        raise WebError("That address is a PDF or EPUB file: download it and add it as a book.")
    if r.content_type and "html" not in r.content_type and "xml" not in r.content_type:
        raise WebError(f"That address is not a web page ({r.content_type}).")
    return _generic(r.url, r.body, r.charset)


def _gql(site: str, query: str) -> dict:
    out = fetch.post_json(f"{site}/graphql", {"query": query})
    if out.get("errors"):
        raise WebError(f"The site said: {out['errors'][0].get('message', 'an error')}")
    return out.get("data") or {}


def _q(s: str) -> str:
    import json

    return json.dumps(s)


POST_FIELDS = "_id title slug postedAt pageUrl user { displayName } coauthors { displayName } contents { html }"


def _forum(site: str, url: str, target: tuple[str, str]) -> Article:
    kind, key = target
    if kind == "sequence":
        return _sequence(site, url, key)
    if kind == "wiki":
        return _wiki(site, url, key)
    if kind == "post":
        post = _gql(site, f"{{ post(input: {{selector: {{_id: {_q(key)}}}}}) {{ result {{ {POST_FIELDS} }} }} }}")
        post = (post.get("post") or {}).get("result")
    else:
        found = _gql(site, f'{{ posts(input: {{terms: {{view: "slugPost", slug: {_q(key)}}}}}) {{ results {{ {POST_FIELDS} }} }} }}')
        post = ((found.get("posts") or {}).get("results") or [None])[0]
    if not post:
        raise WebError("That post was not found.")
    names, _ = _byline(post)
    return Article(post["title"], url, names, [_post_chapter(site, post)], kind="post")


def _post_chapter(site: str, post: dict) -> Chapter:
    ch = Chapter(post["title"], [Part("", _clean_forum_html((post.get("contents") or {}).get("html") or "", site), _byline(post)[1])], post.get("pageUrl"))
    comments = _top_comments(site, post["_id"])
    if comments:
        ch.parts.append(Part("Comments", comments, comments=True))
    return ch


def _sequence(site: str, url: str, seq_id: str) -> Article:
    data = _gql(
        site,
        f"""{{ sequence(input: {{selector: {{_id: {_q(seq_id)}}}}}) {{ result {{
        title user {{ displayName }} contents {{ html }}
        chapters {{ title subtitle contents {{ html }} posts {{ {POST_FIELDS} }} }} }} }} }}""",
    )
    seq = (data.get("sequence") or {}).get("result")
    if not seq:
        raise WebError("That sequence was not found.")
    art = Article(seq["title"], url, (seq.get("user") or {}).get("displayName") or "", kind="sequence")
    intro = _clean_forum_html((seq.get("contents") or {}).get("html") or "", site)
    if _has_text(intro):
        art.chapters.append(Chapter("Introduction", [Part("", intro)]))
    for part in seq.get("chapters") or []:
        text = _clean_forum_html((part.get("contents") or {}).get("html") or "", site)
        if _has_text(text):
            sub = f"<p><em>{html_mod.escape(part['subtitle'])}</em></p>" if part.get("subtitle") else ""
            art.chapters.append(Chapter(part.get("title") or "Introduction", [Part("", sub + text)]))
        for post in part.get("posts") or []:
            art.chapters.append(_post_chapter(site, post))
    if not art.chapters:
        raise WebError("That sequence has no posts.")
    return art


def _wiki(site: str, url: str, slug: str) -> Article:
    """A wiki page's main text and each of its tabs ("lenses")."""
    data = _gql(
        site,
        f"""{{ tags(input: {{terms: {{view: "tagBySlug", slug: {_q(slug)}}}}}) {{ results {{
        name subtitle description {{ html }}
        lenses {{ title tabTitle tabSubtitle index contents {{ html }} }} }} }} }}""",
    )
    tags = (data.get("tags") or {}).get("results") or []
    if not tags:
        raise WebError("That wiki page was not found.")
    tag = tags[0]
    main = _clean_forum_html((tag.get("description") or {}).get("html") or "", site)
    lenses = sorted(tag.get("lenses") or [], key=lambda x: x.get("index") or 0)
    art = Article(tag["name"], url, "", kind="wiki")
    sub = f"<p><em>{html_mod.escape(tag['subtitle'])}</em></p>" if tag.get("subtitle") else ""
    if not lenses:
        art.chapters.append(Chapter(tag["name"], [Part("", sub + main)]))
        return art
    art.chapters.append(Chapter(f"{tag['name']}: Main", [Part("", sub + main)]))
    for lens in lenses:
        title = lens.get("tabTitle") or lens.get("title") or "Tab"
        if lens.get("tabSubtitle"):
            title += f" ({lens['tabSubtitle']})"
        body = _clean_forum_html((lens.get("contents") or {}).get("html") or "", site)
        lead = f"<p><em>{html_mod.escape(lens['title'])}</em></p>" if lens.get("title") and lens["title"] != tag["name"] and lens["title"] != title else ""
        art.chapters.append(Chapter(title, [Part("", lead + body)]))
    return art


def _top_comments(site: str, post_id: str) -> str:
    """The best comments in their threads, each with the comments it answers."""
    data = _gql(
        site,
        f"""{{ comments(input: {{terms: {{view: "postCommentsTop", postId: {_q(post_id)},
        limit: {FETCH_COMMENTS}}}}}) {{ results {{ _id parentCommentId baseScore postedAt deleted
        user {{ displayName }} contents {{ html }} }} }} }}""",
    )
    comments = {c["_id"]: c for c in (data.get("comments") or {}).get("results") or [] if not c.get("deleted")}
    keep: set[str] = set()
    for c in sorted(comments.values(), key=lambda c: -(c.get("baseScore") or 0))[:MAX_COMMENTS]:
        while c and c["_id"] not in keep:
            keep.add(c["_id"])
            c = comments.get(c.get("parentCommentId") or "")
    children: dict[str | None, list[dict]] = {}
    for cid in keep:
        c = comments[cid]
        parent = c.get("parentCommentId") if c.get("parentCommentId") in keep else None
        children.setdefault(parent, []).append(c)
    best: dict[str, int] = {}

    def best_in(c: dict) -> int:
        """A thread ranks by its best comment, so a good reply lifts the comment it answers."""
        if c["_id"] not in best:
            best[c["_id"]] = max([c.get("baseScore") or 0, *map(best_in, children.get(c["_id"], []))])
        return best[c["_id"]]

    out: list[str] = []

    def render(parent: dict | None) -> None:
        for c in sorted(children.get(parent["_id"] if parent else None, []), key=lambda c: -best_in(c)):
            who = html_mod.escape((c.get("user") or {}).get("displayName") or "[deleted]")
            to = f" (replying to {html_mod.escape((parent.get('user') or {}).get('displayName') or '[deleted]')})" if parent else ""
            meta = f"<p><strong>{who}</strong>{to} · {c.get('baseScore') or 0} karma · {(c.get('postedAt') or '')[:10]}</p>"
            out.append(meta + _clean_forum_html((c.get("contents") or {}).get("html") or "", site))
            render(c)

    render(None)
    return "".join(out)


def _byline(post: dict) -> tuple[str, str]:
    """(the authors, "authors · date")."""
    names = ", ".join(a["displayName"] for a in [post.get("user") or {}, *(post.get("coauthors") or [])] if a.get("displayName"))
    date = (post.get("postedAt") or "")[:10]
    return names, " · ".join(x for x in (names, date) if x)


def _has_text(fragment: str) -> bool:
    return bool(fragment.strip()) and bool(lxml.html.fragment_fromstring(fragment, create_parent="div").text_content().strip())


def _clean_forum_html(fragment: str, site: str) -> str:
    if not fragment.strip():
        return ""
    root = lxml.html.fragment_fromstring(fragment, create_parent="div")
    _absolute_links(root, site + "/")
    _normalize_math(root)
    _tidy(root)
    return _inner(root)


def _generic(url: str, body: bytes, charset: str | None) -> Article:
    from readability import Document as Readability

    text = body.decode(charset or "utf-8", errors="replace")
    try:
        page = lxml.html.document_fromstring(text, base_url=url)
    except (ValueError, lxml.etree.ParserError) as e:
        raise WebError("That page could not be read.") from e
    _normalize_math(page)  # before readability drops the scripts some sites keep TeX in
    title = _meta(page, "og:title") or (page.findtext(".//title") or "").strip()
    m = re.match(r"^(.{8,}?)\s+[-|–—·]\s+(\S+(?:\s\S+){0,2})$", title)  # "Article - Site Name"
    if m:
        title = m.group(1)
    author = _meta(page, "author") or _meta(page, "article:author")
    doc = Readability(lxml.html.tostring(page, encoding="unicode"), url=url)
    content = lxml.html.fragment_fromstring(doc.summary(html_partial=True), create_parent="div")
    _absolute_links(content, url)
    _tidy(content)
    body_html = _inner(content)
    if not _has_text(body_html or "<p></p>"):
        raise WebError("No article text was found on that page.")
    title = title or doc.short_title() or url
    return Article(title, url, author if not author.startswith("http") else "", [Chapter(title, [Part("", body_html)], url)], kind="page")


def _meta(page, name: str) -> str:
    for attr in ("property", "name"):
        el = page.find(f'.//meta[@{attr}="{name}"]')
        if el is not None and el.get("content"):
            return el.get("content").strip()
    return ""


# ---------------------------------------------------------------------- cleaning HTML


def _math_span(tex: str, display: bool):
    el = lxml.html.Element("span", {"class": "math", "data-tex": tex.strip()})
    if display:
        el.set("data-display", "")
    return el


def _replace(old, new) -> None:
    new.tail = old.tail
    old.getparent().replace(old, new)


def _normalize_math(root) -> None:
    """Typeset maths (MathJax CHTML, KaTeX, MathML, MathJax 2 scripts) back to its TeX, in
    `<span class="math" data-tex>` (`data-display` for display maths)."""
    for el in root.xpath('//span[contains(concat(" ", @class, " "), " math-tex ")]'):
        label = el.xpath('.//*[contains(@class, "mjx-math")]/@aria-label')
        if label:
            display = bool(el.xpath('.//*[contains(@class, "MJXc-display") or contains(@class, "mjpage__block")]'))
            _replace(el, _math_span(label[0], display))
    for el in root.xpath(
        '//*[contains(concat(" ", @class, " "), " katex-display ")] | //*[contains(concat(" ", @class, " "), " katex ")][not(ancestor::*[contains(@class, "katex")])]'
    ):
        if el.getparent() is None:
            continue
        tex = el.xpath('.//annotation[@encoding="application/x-tex"]/text()')
        if tex:
            _replace(el, _math_span(tex[0], "katex-display" in el.get("class", "")))
    for el in root.xpath("//math"):
        if el.getparent() is None:
            continue
        tex = el.xpath('.//annotation[@encoding="application/x-tex"]/text()') or el.xpath("@alttext")
        if tex:
            wrapper = el.xpath('ancestor::*[contains(concat(" ", @class, " "), " mwe-math-element ")]')  # Wikipedia's picture of it too
            _replace(wrapper[0] if wrapper else el, _math_span(tex[0], el.get("display") == "block"))
    for el in root.xpath('//script[starts-with(@type, "math/tex")]'):
        for prev in el.itersiblings(preceding=True):
            if "MathJax" not in prev.get("class", "") and "MathJax" not in prev.get("id", ""):
                break
            prev.drop_tree()
        _replace(el, _math_span(el.text or "", "mode=display" in el.get("type", "")))


def _absolute_links(root, base: str) -> None:
    def resolve(link: str) -> str:
        return link if link.startswith("#") else urllib.parse.urljoin(base, link)

    root.rewrite_links(resolve, resolve_base_href=False)


DROP_CLASSES = ("mw-editsection", "noprint", "share", "social", "related-posts", "newsletter")
DROP = ("script", "style", "noscript", "iframe", "form", "button", "input", "select", "textarea", "link", "meta")


def _tidy(root) -> None:
    for el in root.xpath("|".join(f"//{t}" for t in DROP)):
        el.drop_tree()
    for cls in DROP_CLASSES:
        for el in root.xpath(f'//*[contains(concat(" ", @class, " "), " {cls} ")]'):
            el.drop_tree()
    for el in root.xpath("//img"):
        src = el.get("data-src") or el.get("src") or ""
        if not src or src.startswith("data:"):
            srcset = el.get("data-srcset") or el.get("srcset") or ""  # a lazy-loading placeholder: the real image is in the srcset
            src = srcset.split(",")[-1].strip().split(" ")[0] if srcset else ""
        if not src or src.startswith("data:"):
            el.drop_tree()
            continue
        el.set("src", src)
        for attr in ("srcset", "data-srcset", "sizes", "loading", "width", "height", "style"):
            el.attrib.pop(attr, None)
    for el in root.xpath("//picture/source"):
        el.drop_tree()


def _inner(root) -> str:
    return (html_mod.escape(root.text) if root.text else "") + "".join(lxml.html.tostring(c, encoding="unicode") for c in root)


# ---------------------------------------------------------------------- HTML -> Markdown


class Images:
    """Images fetched into a book's folder, named by their content (so a fresh copy of the page
    reuses the files it already has)."""

    def __init__(self, folder: Path):
        self.folder = Path(folder)
        self.files: set[str] = set()
        self._by_url: dict[str, str | None] = {}

    def get(self, url: str) -> str | None:
        if url in self._by_url:
            return self._by_url[url]
        name = None
        if len(self._by_url) < MAX_IMAGES and url.startswith(("http://", "https://")):
            r = fetch.get_image(url)
            if r is not None:
                name = f"{hashlib.sha1(r.body).hexdigest()[:16]}.{IMAGE_EXT[r.content_type]}"
                self.folder.mkdir(parents=True, exist_ok=True)
                if not (self.folder / name).exists():
                    (self.folder / name).write_bytes(r.body)
        self._by_url[url] = name
        if name:
            self.files.add(name)
        return name


def _escape_dollars(soup: Tag) -> None:
    """A dollar sign in the text (a price) must not open a formula in the Reader."""
    for s in list(soup.find_all(string=True)):
        if s.find_parent(["code", "pre"]) is None and "$" in s:
            s.replace_with(re.sub(r"\$(?=[\d\s.,])", r"\\$", str(s)))


def to_markdown(fragment: str, images: Images | None, *, title: str = "", shift_headings: bool = True) -> str:
    """Cleaned HTML -> Markdown: maths as $…$, each image a block of its own. A first heading that
    repeats `title` (an article's own title) goes, and the rest are shifted so the highest is a
    level 2 (a section of the chapter)."""
    soup = BeautifulSoup(f"<div>{fragment}</div>", "lxml").div
    if soup is None:
        return ""
    first = soup.find(re.compile(r"^h[1-6]$"))
    if first is not None and title and _same(first.get_text(" "), title):
        first.decompose()
    _escape_dollars(soup)
    for el in soup.select("span.math[data-tex]"):
        tex = (el.get("data-tex") or "").strip()
        if not tex:
            el.decompose()
        elif el.has_attr("data-display"):
            p = soup.new_tag("p")
            p.string = f"$${tex}$$"
            el.replace_with(p)
        else:
            el.replace_with(NavigableString(f"${tex}$"))
    for fig in soup.find_all("figure"):
        cap = fig.find("figcaption")
        caption = " ".join(cap.get_text(" ").split()) if cap else ""
        if cap:
            cap.decompose()
        img = fig.find("img")
        if img is not None and caption and not img.get("alt"):
            img["alt"] = caption
    for img in soup.find_all("img"):
        alt = " ".join((img.get("alt") or "").split()).replace("]", ")").replace("[", "(")
        name = images.get(img.get("src") or "") if images is not None and img.find_parent("table") is None else None
        img.replace_with(NavigableString(f" ![{alt}](img:{name}) " if name else (f" {alt} " if alt else "")))
    if shift_headings:
        levels = [int(h.name[1]) for h in soup.find_all(re.compile(r"^h[1-6]$"))]
        if levels:
            by = 2 - min(levels)
            for h in soup.find_all(re.compile(r"^h[1-6]$")):
                h.name = f"h{max(2, min(6, int(h.name[1]) + by))}"
    md = html_to_markdown(soup)
    md = re.sub(r"[ \t]*" + _MARK.pattern + r"[ \t]*", lambda m: f"\n\n{m.group(0).strip()}\n\n", md)
    return re.sub(r"\n{3,}", "\n\n", md).strip()


def _same(a: str, b: str) -> bool:
    return re.sub(r"\W+", " ", a).strip().lower() == re.sub(r"\W+", " ", b).strip().lower()


def image_block(md: str) -> tuple[str, str] | None:
    """(alt text, file) when a block is an image left by to_markdown."""
    m = _MARK.fullmatch(md.strip())
    return (m.group(1), m.group(2)) if m else None


def part_markdown(part: Part, images: Images | None) -> str:
    head = f"# {part.title}\n\n" if part.title else ""
    byline = f"*{part.byline}*\n\n" if part.byline else ""
    return (head + byline + to_markdown(part.html, images, title=part.title)).strip()
