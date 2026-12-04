"""Fetching from an address the owner typed (web books: ingest/web.py), guarded.

The server makes these requests from inside the owner's network, so an address must not reach
anything that is not the public web:
- http and https only, on any port;
- the host is resolved here, and refused when any of its addresses is loopback, private (which
  covers Docker's networks, 172.16.0.0/12 and the rest), link-local, shared (100.64.0.0/10),
  multicast, reserved or unspecified; the request then goes to the address that was checked
  (the URL's host kept for the Host header and TLS), so a name cannot resolve somewhere else
  between the check and the connection;
- redirects are followed by hand, at most MAX_REDIRECTS, each new address checked the same way;
- every request has a timeout, and a body is read only up to its cap (pages, API answers and
  images have their own), with images accepted only when the server says they are images.

`get`, `post_json` and `get_image` are the only ways out. Tests answer through TRANSPORT (an
httpx.MockTransport) and their own `socket.getaddrinfo`: no network in tests.
"""

from __future__ import annotations

import ipaddress
import json
import socket
import urllib.parse
from dataclasses import dataclass

import httpx

USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Margin"
TIMEOUT = httpx.Timeout(30.0, connect=10.0)
MAX_REDIRECTS = 5
PAGE_BYTES = 8 * 1024 * 1024  # a page, or an API answer (a sequence with its posts is a few MB)
API_BYTES = 32 * 1024 * 1024
IMAGE_BYTES = 10 * 1024 * 1024
IMAGE_TYPES = ("image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/avif")
TRANSPORT: httpx.BaseTransport | None = None  # tests: an httpx.MockTransport


class Refused(Exception):
    """The address is not one the server will fetch, or the answer broke a limit. The message is
    for the owner."""


@dataclass
class Response:
    url: str  # where it came from in the end (after redirects)
    status: int
    content_type: str  # lower case, without parameters
    charset: str | None
    body: bytes


def _bad(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str | None:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback:
        return "a loopback address"
    if ip.is_link_local:
        return "a link-local address"
    if ip.is_private or (isinstance(ip, ipaddress.IPv4Address) and ip in ipaddress.ip_network("100.64.0.0/10")):
        return "a private address"
    if ip.is_multicast or ip.is_reserved or ip.is_unspecified or not ip.is_global:
        return "an address that is not on the public internet"
    return None


def resolve(host: str, port: int) -> str:
    """The address to connect to for `host`, after checking every address it resolves to."""
    try:
        literal = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        literal = None
    if literal is not None:
        addrs = [literal]
    else:
        if host.lower() in ("localhost",) or host.lower().endswith((".localhost", ".local", ".internal")):
            raise Refused(f"{host} is not on the public internet.")
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except (socket.gaierror, UnicodeError) as e:
            raise Refused(f"Could not find {host}: {e}.") from e
        addrs = [ipaddress.ip_address(i[4][0].split("%")[0]) for i in infos]
    if not addrs:
        raise Refused(f"Could not find {host}.")
    for ip in addrs:
        why = _bad(ip)
        if why:
            raise Refused(f"{host} leads to {why}, which Margin does not fetch from.")
    return str(addrs[0])


def check_url(url: str) -> urllib.parse.SplitResult:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https"):
        raise Refused("Only http and https addresses can be opened.")
    if not parts.hostname:
        raise Refused(f"Not a web address: {url}")
    if parts.username or parts.password:
        raise Refused("Addresses with a user name or password in them are not opened.")
    return parts


def _send(method: str, url: str, ip: str, headers: dict, body: bytes | None, cap: int) -> tuple[int, dict, bytes]:
    """One request to `url`, connecting to `ip`; (status, headers lower-cased, body up to cap)."""
    parts = urllib.parse.urlsplit(url)
    host = parts.hostname or ""
    netloc = (f"[{ip}]" if ":" in ip else ip) + (f":{parts.port}" if parts.port else "")
    target = urllib.parse.urlunsplit((parts.scheme, netloc, parts.path or "/", parts.query, ""))
    hdrs = {"User-Agent": USER_AGENT, "Host": parts.netloc.rsplit("@", 1)[-1], **headers}
    with httpx.Client(timeout=TIMEOUT, follow_redirects=False, trust_env=False, transport=TRANSPORT) as client:
        req = client.build_request(method, target, headers=hdrs, content=body, extensions={"sni_hostname": host})
        r = client.send(req, stream=True)
        try:
            data = bytearray()
            declared = r.headers.get("content-length")
            if declared and declared.isdigit() and int(declared) > cap:
                raise Refused(f"{host} sent more than {cap // (1024 * 1024)} MB.")
            for chunk in r.iter_bytes():
                data += chunk
                if len(data) > cap:
                    raise Refused(f"{host} sent more than {cap // (1024 * 1024)} MB.")
            return r.status_code, {k.lower(): v for k, v in r.headers.items()}, bytes(data)
        finally:
            r.close()


def request(method: str, url: str, *, headers: dict | None = None, body: bytes | None = None, cap: int = PAGE_BYTES) -> Response:
    for _ in range(MAX_REDIRECTS + 1):
        parts = check_url(url)
        ip = resolve(parts.hostname or "", parts.port or (443 if parts.scheme == "https" else 80))
        try:
            status, hdrs, data = _send(method, url, ip, headers or {}, body, cap)
        except httpx.TimeoutException as e:
            raise Refused(f"{parts.hostname} took too long to answer.") from e
        except httpx.HTTPError as e:
            raise Refused(f"Could not reach {parts.hostname}: {e}.") from e
        if status in (301, 302, 303, 307, 308) and hdrs.get("location"):
            url = urllib.parse.urljoin(url, hdrs["location"])
            if status == 303 or (status in (301, 302) and method == "POST"):
                method, body = "GET", None
            continue
        ctype = hdrs.get("content-type", "")
        charset = None
        if "charset=" in ctype:
            charset = ctype.split("charset=", 1)[1].split(";")[0].strip().strip('"') or None
        return Response(url, status, ctype.split(";")[0].strip().lower(), charset, data)
    raise Refused("The address redirected too many times.")


def get(url: str, *, cap: int = PAGE_BYTES) -> Response:
    r = request("GET", url, cap=cap)
    if r.status >= 400:
        raise Refused(f"{urllib.parse.urlsplit(r.url).hostname} answered {r.status}.")
    return r


def post_json(url: str, payload: dict, *, cap: int = API_BYTES) -> dict:
    r = request("POST", url, headers={"Content-Type": "application/json"}, body=json.dumps(payload).encode(), cap=cap)
    if r.status >= 400:
        raise Refused(f"{urllib.parse.urlsplit(r.url).hostname} answered {r.status}.")
    try:
        return json.loads(r.body)
    except ValueError as e:
        raise Refused("The site's answer was not readable.") from e


def get_image(url: str) -> Response | None:
    """An image, or None when it is refused, too big or not an image (a page goes on without it)."""
    try:
        r = request("GET", url, cap=IMAGE_BYTES)
    except Refused:
        return None
    if r.status >= 400 or r.content_type not in IMAGE_TYPES or len(r.body) < 64:
        return None
    return r
