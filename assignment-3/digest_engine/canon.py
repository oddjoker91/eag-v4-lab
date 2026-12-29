"""Canonical URLs and item IDs per CONTRACT.md."""
from __future__ import annotations

import hashlib
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

_DROP_PARAMS = {"fbclid", "gclid", "si", "ref"}
_HOST_MAP = {"twitter.com": "x.com", "old.reddit.com": "reddit.com", "www.reddit.com": "reddit.com"}


def canonical_url(url: str) -> str:
    parts = urlsplit(url.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    netloc = host
    if parts.port:
        netloc = f"{host}:{parts.port}"
    if parts.username:
        netloc = f"{parts.username}{':' + parts.password if parts.password else ''}@{netloc}"
    path = parts.path
    query = parts.query

    if host == "youtu.be":
        vid = path.strip("/").split("/")[0]
        scheme, netloc, path = "https", "www.youtube.com", "/watch"
        rest = [(k, v) for k, v in parse_qsl(query, keep_blank_values=True)]
        query = urlencode([("v", vid)] + rest)
    elif host in _HOST_MAP:
        netloc = netloc.replace(host, _HOST_MAP[host], 1)

    params = [(k, v) for k, v in parse_qsl(query, keep_blank_values=True)
              if not k.lower().startswith("utm_") and k.lower() not in _DROP_PARAMS]
    query = urlencode(params)
    if path.endswith("/"):
        path = path.rstrip("/")
    return urlunsplit((scheme, netloc, path, query, ""))


def item_id(url: str) -> str:
    return hashlib.sha256(canonical_url(url).encode("utf-8")).hexdigest()[:16]
