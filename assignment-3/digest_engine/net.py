"""Polite, SSRF-guarded HTTP fetching."""
from __future__ import annotations

import ipaddress
import socket
import threading
import time
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

import requests

TIMEOUT = 15
MAX_BYTES = 5 * 1024 * 1024
HOST_SPACING = 2.0
MAX_REDIRECTS = 5
USER_AGENT = "Mozilla/5.0 (compatible; digest-engine/1.0; personal reader)"


class BlockedURL(Exception):
    pass


def _ip_blocked(ip: str) -> bool:
    a = ipaddress.ip_address(ip)
    if isinstance(a, ipaddress.IPv6Address) and a.ipv4_mapped:
        a = a.ipv4_mapped
    return (a.is_private or a.is_loopback or a.is_link_local or a.is_multicast
            or a.is_reserved or a.is_unspecified or not a.is_global)


def check_url(url: str, resolve: bool = True) -> None:
    """Raise BlockedURL for non-http(s) schemes or hosts resolving to non-public IPs."""
    p = urlsplit(url)
    if p.scheme not in ("http", "https"):
        raise BlockedURL(f"scheme not allowed: {p.scheme!r}")
    host = p.hostname
    if not host:
        raise BlockedURL("no host")
    try:
        if _ip_blocked(host):
            raise BlockedURL(f"blocked ip: {host}")
        return
    except ValueError:
        pass  # not a literal IP
    if host.lower() in ("localhost",) or host.lower().endswith((".localhost", ".local", ".internal")):
        raise BlockedURL(f"blocked host: {host}")
    if not resolve:
        return
    try:
        infos = socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80))
    except socket.gaierror as e:
        raise BlockedURL(f"dns failure: {host}") from e
    for info in infos:
        if _ip_blocked(str(info[4][0])):
            raise BlockedURL(f"{host} resolves to blocked ip {info[4][0]}")


@dataclass
class Response:
    url: str
    status: int
    headers: dict[str, str]
    content: bytes

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", errors="replace")


@dataclass
class Fetcher:
    resolve_dns: bool = True
    session: requests.Session = field(default_factory=requests.Session)
    _last: dict[str, float] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def _space(self, host: str) -> None:
        with self._lock:
            wait = self._last.get(host, 0) + HOST_SPACING - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            self._last[host] = time.monotonic()

    def get(self, url: str, headers: dict[str, str] | None = None) -> Response:
        hdrs = {"User-Agent": USER_AGENT, **(headers or {})}
        for _ in range(MAX_REDIRECTS + 1):
            check_url(url, self.resolve_dns)
            self._space(urlsplit(url).hostname or "")
            r = self.session.get(url, headers=hdrs, timeout=TIMEOUT, stream=True, allow_redirects=False)
            if r.is_redirect and "location" in r.headers:
                url = urljoin(url, r.headers["location"])
                r.close()
                continue
            buf = bytearray()
            for chunk in r.iter_content(65536):
                buf.extend(chunk)
                if len(buf) > MAX_BYTES:
                    r.close()
                    raise ValueError(f"response exceeds {MAX_BYTES} bytes")
            return Response(url, r.status_code, {k.lower(): v for k, v in r.headers.items()}, bytes(buf))
        raise ValueError("too many redirects")
