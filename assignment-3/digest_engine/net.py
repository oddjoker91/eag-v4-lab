"""Polite, SSRF-guarded HTTP fetching."""
from __future__ import annotations

import ipaddress
import socket
import threading
import time
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

import requests
from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.exceptions import ConnectTimeoutError, NameResolutionError, NewConnectionError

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


def check_url(url: str) -> None:
    """Validate the URL shape before the connection checks its resolved address."""
    p = urlsplit(url)
    if p.scheme not in ("http", "https") or not p.hostname or p.username is not None or p.password is not None:
        raise BlockedURL("Expected an HTTP or HTTPS URL without credentials.")
    host = p.hostname.rstrip(".").lower()
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise BlockedURL("Private destination blocked.")


class _PublicConnection:
    def _new_conn(self):
        """Connect directly to a validated socket address; keep the original TLS hostname."""
        try:
            addresses = socket.getaddrinfo(self.host, self.port, type=socket.SOCK_STREAM)
        except socket.gaierror as error:
            raise NameResolutionError(self.host, self, error) from error
        if not addresses or any(_ip_blocked(address[0]) for _, _, _, _, address in addresses):
            raise NewConnectionError(self, "Private destination blocked.")

        last_error = None
        for family, kind, proto, _, address in addresses:
            connection = None
            try:
                connection = socket.socket(family, kind, proto)
                connection.settimeout(self.timeout)
                for option in self.socket_options or ():
                    connection.setsockopt(*option)
                if self.source_address:
                    connection.bind(self.source_address)
                connection.connect(address)
                return connection
            except OSError as error:
                if connection:
                    connection.close()
                last_error = error
        if isinstance(last_error, TimeoutError):
            raise ConnectTimeoutError(self, "Source connection timed out.") from last_error
        raise NewConnectionError(self, "Could not connect to the source.") from last_error


class _PublicHTTPConnection(_PublicConnection, HTTPConnection):
    pass


class _PublicHTTPSConnection(_PublicConnection, HTTPSConnection):
    pass


class _PublicHTTPPool(HTTPConnectionPool):
    ConnectionCls = _PublicHTTPConnection


class _PublicHTTPSPool(HTTPSConnectionPool):
    ConnectionCls = _PublicHTTPSConnection


class _PublicAdapter(HTTPAdapter):
    def init_poolmanager(self, *args, **kwargs):
        super().init_poolmanager(*args, **kwargs)
        self.poolmanager.pool_classes_by_scheme = {"http": _PublicHTTPPool, "https": _PublicHTTPSPool}


def _source_session() -> requests.Session:
    session = requests.Session()
    session.trust_env = False
    adapter = _PublicAdapter()
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    return session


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
    session: requests.Session = field(default_factory=_source_session)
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
            check_url(url)
            self._space(urlsplit(url).hostname or "")
            with self.session.get(url, headers=hdrs, timeout=TIMEOUT, stream=True, allow_redirects=False) as r:
                if r.is_redirect and "location" in r.headers:
                    url = urljoin(url, r.headers["location"])
                    continue
                buf = bytearray()
                for chunk in r.iter_content(65536):
                    buf.extend(chunk)
                    if len(buf) > MAX_BYTES:
                        raise ValueError(f"response exceeds {MAX_BYTES} bytes")
                return Response(url, r.status_code, {k.lower(): v for k, v in r.headers.items()}, bytes(buf))
        raise ValueError("too many redirects")
