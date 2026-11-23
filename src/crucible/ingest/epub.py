"""Local EPUB handling: spine documents -> Markdown + LaTeX, chapters from the navigation.

An EPUB has no pages, so each spine document plays the role of a "page" (page_no = its
1-based position in the spine) and chapters span one or more of them.

Maths: MathML with a TeX annotation (what pandoc/bookdown emit) is used verbatim; plain
MathML goes through a small converter covering the common elements; TeX left in the text as
\\(..\\) / \\[..\\] is re-delimited. Equations shipped as images cannot be read locally and are
kept as `[Image: alt text]`.
"""

from __future__ import annotations

import posixpath
import re
import warnings
import zipfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

from bs4 import BeautifulSoup, NavigableString, Tag, XMLParsedAsHTMLWarning

from .pdf import ChapterSpan

# EPUB content is XHTML, but real books are often not well-formed; the lenient HTML parser is deliberate.
warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)


@dataclass
class EpubDoc:
    href: str
    markdown: str
    title: str | None


@dataclass
class EpubInfo:
    title: str
    author: str | None
    docs: list[EpubDoc]
    chapters: list[ChapterSpan]


def read_epub(path: str | Path) -> EpubInfo:
    with zipfile.ZipFile(path) as z:
        container = BeautifulSoup(z.read("META-INF/container.xml"), "xml")
        opf_path = container.find("rootfile")["full-path"]
        opf = BeautifulSoup(z.read(opf_path), "xml")
        base = posixpath.dirname(opf_path)

        def resolve(href: str) -> str:
            return posixpath.normpath(posixpath.join(base, unquote(href.split("#")[0])))

        title = (opf.find("dc:title") or opf.find("title"))
        author = (opf.find("dc:creator") or opf.find("creator"))
        manifest = {it["id"]: it for it in opf.find("manifest").find_all("item")}
        spine_ids = [it["idref"] for it in opf.find("spine").find_all("itemref")]
        nav_item = next((it for it in manifest.values() if "nav" in (it.get("properties") or "").split()), None)

        docs: list[EpubDoc] = []
        index_of: dict[str, int] = {}
        for idref in spine_ids:
            item = manifest.get(idref)
            if item is None or "html" not in (item.get("media-type") or ""):
                continue
            if nav_item is not None and item is nav_item:
                continue
            full = resolve(item["href"])
            soup = BeautifulSoup(z.read(full), "lxml")
            body = soup.body or soup
            md = html_to_markdown(body)
            h = body.find(["h1", "h2"])
            docs.append(EpubDoc(full, md, h.get_text(" ", strip=True) if h else None))
            index_of[full] = len(docs)  # 1-based

        # Chapter starts from the navigation document (EPUB 3) or the NCX (EPUB 2).
        starts: list[tuple[str, int]] = []
        if nav_item is not None:
            nav_path = resolve(nav_item["href"])
            nav = BeautifulSoup(z.read(nav_path), "lxml")
            toc = nav.find("nav", attrs={"epub:type": "toc"}) or nav.find("nav")
            top = toc.find("ol") if toc else None
            if top:
                nav_base = posixpath.dirname(nav_path)
                for li in top.find_all("li", recursive=False):
                    a = li.find("a")
                    if a and a.get("href"):
                        target = posixpath.normpath(posixpath.join(nav_base, unquote(a["href"].split("#")[0])))
                        if target in index_of:
                            starts.append((a.get_text(" ", strip=True), index_of[target]))
        else:
            ncx_item = next((it for it in manifest.values() if (it.get("media-type") or "") == "application/x-dtbncx+xml"), None)
            if ncx_item is not None:
                ncx = BeautifulSoup(z.read(resolve(ncx_item["href"])), "xml")
                nav_map = ncx.find("navMap")
                for np_ in nav_map.find_all("navPoint", recursive=False) if nav_map else []:
                    label = np_.find("text")
                    src = np_.find("content")
                    if label and src and src.get("src"):
                        target = resolve(src["src"])
                        if target in index_of:
                            starts.append((label.get_text(" ", strip=True), index_of[target]))
        if not starts:  # no usable navigation: one chapter per spine document that has a heading
            starts = [(d.title, i + 1) for i, d in enumerate(docs) if d.title]

    # Several nav entries can point into the same document; keep the first per document.
    seen: set[int] = set()
    uniq = []
    for t, i in sorted(starts, key=lambda x: x[1]):
        if i not in seen:
            seen.add(i)
            uniq.append((t, i))
    chapters: list[ChapterSpan] = []
    for k, (t, i) in enumerate(uniq):
        end = uniq[k + 1][1] - 1 if k + 1 < len(uniq) else len(docs)
        m = re.match(r"^\s*(?:chapter\s+)?(\d{1,3})[\s.:\-–—]+(.*\S)\s*$", t, re.I)
        chapters.append(ChapterSpan(int(m.group(1)) if m else None, m.group(2) if m else t, i, max(i, end)))
    return EpubInfo(
        title=title.get_text(strip=True) if title else Path(path).stem,
        author=author.get_text(strip=True) if author else None,
        docs=docs,
        chapters=chapters,
    )


# ------------------------------------------------------------------ HTML -> Markdown

_BLOCK = {"p", "div", "section", "article", "figure", "figcaption", "aside", "header", "footer", "main", "body", "dd", "dt", "dl"}
_SKIP = {"script", "style", "nav", "head", "svg"}


def html_to_markdown(root: Tag) -> str:
    out = _block(root).strip()
    return re.sub(r"\n{3,}", "\n\n", out)


def _inline(node) -> str:
    if isinstance(node, NavigableString):
        return re.sub(r"\s+", " ", str(node))
    if not isinstance(node, Tag) or node.name in _SKIP:
        return ""
    name = node.name
    if name == "math":
        return _math(node)
    if name == "br":
        return "\n"
    if name == "img":
        alt = (node.get("alt") or "").strip()
        return f"[Image: {alt}]" if alt else "[Image]"
    inner = "".join(_inline(c) for c in node.children)
    cls = " ".join(node.get("class") or [])
    if name == "span" and "math" in cls:
        return _retex(inner, display="display" in cls)
    if name in ("em", "i") and inner.strip():
        return f"*{inner.strip()}*"
    if name in ("strong", "b") and inner.strip():
        return f"**{inner.strip()}**"
    if name == "code":
        return f"`{inner}`"
    if name == "sup" and inner.strip():
        return f"^{inner.strip()}"
    if name == "sub" and inner.strip():
        return f"_{inner.strip()}"
    return inner


def _block(node: Tag, depth: int = 0) -> str:
    parts: list[str] = []
    run: list[str] = []

    def flush() -> None:
        text = _retex("".join(run)).strip()
        run.clear()
        if text:
            parts.append(text)

    for c in node.children:
        if isinstance(c, NavigableString):
            run.append(re.sub(r"\s+", " ", str(c)))
            continue
        if not isinstance(c, Tag) or c.name in _SKIP:
            continue
        name = c.name
        if re.fullmatch(r"h[1-6]", name):
            flush()
            parts.append("#" * int(name[1]) + " " + "".join(_inline(x) for x in c.children).strip())
        elif name in ("ul", "ol"):
            flush()
            items = []
            for n, li in enumerate(c.find_all("li", recursive=False), 1):
                bullet = f"{n}." if name == "ol" else "-"
                body = _block(li, depth + 1).strip().replace("\n\n", "\n")
                items.append(f"{'  ' * depth}{bullet} " + body.replace("\n", "\n" + "  " * (depth + 1)))
            parts.append("\n".join(items))
        elif name == "blockquote":
            flush()
            parts.append("\n".join("> " + ln for ln in _block(c, depth).strip().splitlines()))
        elif name == "pre":
            flush()
            parts.append("```\n" + c.get_text() + "\n```")
        elif name == "table":
            flush()
            parts.append(_table(c))
        elif name == "math" and (c.get("display") == "block"):
            flush()
            parts.append(_math(c))
        elif name in _BLOCK or name == "li":
            flush()
            inner = _block(c, depth).strip()
            if inner:
                parts.append(inner)
        else:
            run.append(_inline(c))
    flush()
    return "\n\n".join(parts)


def _table(t: Tag) -> str:
    rows = []
    for tr in t.find_all("tr"):
        cells = ["".join(_inline(x) for x in td.children).strip().replace("|", "\\|") for td in tr.find_all(["th", "td"])]
        if cells:
            rows.append(cells)
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    rows = [r + [""] * (width - len(r)) for r in rows]
    lines = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join("---" for _ in range(width)) + " |"]
    lines += ["| " + " | ".join(r) + " |" for r in rows[1:]]
    return "\n".join(lines)


def _retex(text: str, display: bool = False) -> str:
    r"""Re-delimit TeX that the EPUB left in the text: \( \) -> $ $, \[ \] -> $$ $$."""
    text = re.sub(r"\\\((.+?)\\\)", lambda m: f"${m.group(1).strip()}$", text, flags=re.S)
    text = re.sub(r"\\\[(.+?)\\\]", lambda m: f"\n\n$${m.group(1).strip()}$$\n\n", text, flags=re.S)
    return text


# ------------------------------------------------------------------ MathML -> LaTeX

_MO = {
    "×": r"\times", "⋅": r"\cdot", "·": r"\cdot", "÷": r"\div", "±": r"\pm", "≤": r"\le", "≥": r"\ge", "≠": r"\ne",
    "≈": r"\approx", "∣": r"\mid", "|": r"\mid", "∩": r"\cap", "∪": r"\cup", "∈": r"\in", "∉": r"\notin", "⊂": r"\subset",
    "⊆": r"\subseteq", "→": r"\to", "⇒": r"\Rightarrow", "∞": r"\infty", "∑": r"\sum", "∏": r"\prod", "∫": r"\int",
    "−": "-", "¬": r"\neg", "∧": r"\wedge", "∨": r"\vee", "∼": r"\sim", "&": r"\&", "%": r"\%", "…": r"\dots",
}
_MI = {
    "α": r"\alpha", "β": r"\beta", "γ": r"\gamma", "δ": r"\delta", "ε": r"\epsilon", "θ": r"\theta", "λ": r"\lambda",
    "μ": r"\mu", "π": r"\pi", "ρ": r"\rho", "σ": r"\sigma", "τ": r"\tau", "φ": r"\phi", "χ": r"\chi", "ω": r"\omega",
    "Γ": r"\Gamma", "Δ": r"\Delta", "Σ": r"\Sigma", "Ω": r"\Omega", "Φ": r"\Phi",
}


def _math(node: Tag) -> str:
    display = node.get("display") == "block"
    ann = node.find("annotation", attrs={"encoding": re.compile("tex", re.I)})
    tex = ann.get_text().strip() if ann else _mml(node).strip()
    return f"\n\n$${tex}$$\n\n" if display else f"${tex}$"


def _kids(node: Tag) -> list[Tag]:
    return [c for c in node.children if isinstance(c, Tag) and c.name not in ("annotation", "annotation-xml")]


def _mml(node: Tag) -> str:
    name = node.name
    k = _kids(node)
    txt = node.get_text().strip()
    if name in ("math", "mrow", "mstyle", "semantics", "mpadded", "mphantom"):
        return " ".join(_mml(c) for c in k) if k else txt
    if name == "mi":
        return _MI.get(txt, txt if len(txt) == 1 else rf"\mathrm{{{txt}}}")
    if name == "mn":
        return txt
    if name == "mo":
        return _MO.get(txt, txt)
    if name == "mtext":
        return rf"\text{{{txt}}}"
    if name == "mfrac" and len(k) == 2:
        return rf"\frac{{{_mml(k[0])}}}{{{_mml(k[1])}}}"
    if name == "msup" and len(k) == 2:
        return rf"{{{_mml(k[0])}}}^{{{_mml(k[1])}}}"
    if name == "msub" and len(k) == 2:
        return rf"{{{_mml(k[0])}}}_{{{_mml(k[1])}}}"
    if name == "msubsup" and len(k) == 3:
        return rf"{{{_mml(k[0])}}}_{{{_mml(k[1])}}}^{{{_mml(k[2])}}}"
    if name == "msqrt":
        return rf"\sqrt{{{' '.join(_mml(c) for c in k)}}}"
    if name == "mroot" and len(k) == 2:
        return rf"\sqrt[{_mml(k[1])}]{{{_mml(k[0])}}}"
    if name == "mover" and len(k) == 2:
        over = _mml(k[1])
        return rf"\bar{{{_mml(k[0])}}}" if over in ("¯", "-", "‾") else rf"\overset{{{over}}}{{{_mml(k[0])}}}"
    if name == "munder" and len(k) == 2:
        return rf"\underset{{{_mml(k[1])}}}{{{_mml(k[0])}}}"
    if name == "munderover" and len(k) == 3:
        return rf"{_mml(k[0])}_{{{_mml(k[1])}}}^{{{_mml(k[2])}}}"
    if name == "mfenced":
        o, c = node.get("open", "("), node.get("close", ")")
        return rf"\left{o}{', '.join(_mml(x) for x in k)}\right{c}"
    if name == "mtable":
        rows = [" & ".join(_mml(td) for td in _kids(tr)) for tr in k]
        return r"\begin{matrix}" + r" \\ ".join(rows) + r"\end{matrix}"
    if name in ("mtr", "mtd"):
        return " ".join(_mml(c) for c in k)
    if name == "mspace":
        return r"\ "
    return " ".join(_mml(c) for c in k) if k else txt
