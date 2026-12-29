"""New-link detection for sites without a feed."""
from __future__ import annotations

import re
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urljoin, urlsplit

from ..canon import canonical_url
from ..db import DB
from ..net import Fetcher
from . import RawItem

MAX_NEW = 8
_SKIP = re.compile(r"/(tag|tags|category|categories|author|authors|page|search|login|signup|about|contact|"
                   r"privacy|terms|feed|rss)(/|$)", re.I)
_ASSET = re.compile(r"\.(png|jpe?g|gif|svg|webp|css|js|pdf|zip|mp4|mp3|xml)$", re.I)


class _Links(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[tuple[str, str]] = []
        self._href: str | None = None
        self._text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "a":
            self._href = dict(attrs).get("href")
            self._text = []

    def handle_data(self, data: str) -> None:
        if self._href is not None:
            self._text.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._href:
            self.links.append((self._href, " ".join("".join(self._text).split())))
            self._href = None


def article_links(page_url: str, html: str) -> list[tuple[str, str]]:
    p = _Links()
    p.feed(html)
    base_host = (urlsplit(page_url).hostname or "").removeprefix("www.")
    base_path = urlsplit(page_url).path.rstrip("/")
    out: dict[str, str] = {}
    for href, text in p.links:
        u = urljoin(page_url, href)
        s = urlsplit(u)
        if s.scheme not in ("http", "https") or (s.hostname or "").removeprefix("www.") != base_host:
            continue
        path = s.path.rstrip("/")
        if not path or path == base_path or _SKIP.search(path) or _ASSET.search(path):
            continue
        segs = [x for x in path.split("/") if x]
        last = segs[-1] if segs else ""
        # article-like: slug with hyphens, or dated path, or numeric id, plus some link text
        if not (("-" in last and len(last) > 12) or re.search(r"/20\d\d/", path) or re.fullmatch(r"\d{4,}", last)):
            continue
        if len(text) < 12:
            continue
        cu = canonical_url(u)
        out.setdefault(cu, text[:300])
    return list(out.items())


def extract(html: str, url: str) -> str:
    import trafilatura
    return (trafilatura.extract(html, url=url, include_comments=False) or "")[:6000]


def fetch_web(source: dict[str, Any], fetcher: Fetcher, db: DB) -> list[RawItem]:
    r = fetcher.get(source["url"])
    if r.status >= 400:
        raise RuntimeError(f"HTTP {r.status}")
    links = article_links(r.url, r.text)
    first_run = not db.has_any_seen(source["id"])
    new = [(u, t) for u, t in links if not db.seen(source["id"], u)]
    for u, _ in new:
        db.mark_seen(source["id"], u)
    if first_run:
        new = new[:3]  # baseline: don't flood the first edition
    out: list[RawItem] = []
    for u, title in new[:MAX_NEW]:
        text = ""
        try:
            a = fetcher.get(u)
            if a.status < 400:
                text = extract(a.text, u)
        except Exception:  # noqa: BLE001 - keep the link even if extraction fails
            pass
        out.append(RawItem(sourceId=source["id"], url=u, title=title, text=text, publishedAt=None))
    return out
