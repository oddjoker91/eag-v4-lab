"""RSS/Atom fetching with conditional GET."""
from __future__ import annotations

from typing import Any

import feedparser

from ..db import DB
from ..net import Fetcher
from . import RawItem, struct_time_iso

MAX_ENTRIES = 30


def parse_feed(source_id: str, content: bytes, limit: int | None = MAX_ENTRIES) -> list[RawItem]:
    feed = feedparser.parse(content)
    out: list[RawItem] = []
    for e in feed.entries[:limit]:
        link = e.get("link")
        if not link or not str(link).startswith(("http://", "https://")):
            continue
        text = ""
        if e.get("summary"):
            text = str(e.get("summary"))
        elif e.get("content"):
            text = str(e["content"][0].get("value", ""))
        out.append(RawItem(sourceId=source_id, url=str(link), title=str(e.get("title") or link)[:300],
                           text=text[:6000],
                           publishedAt=struct_time_iso(e.get("published_parsed") or e.get("updated_parsed"))))
    return out


def fetch_rss(source: dict[str, Any], fetcher: Fetcher, db: DB, *, full_feed: bool = False) -> list[RawItem]:
    url = source.get("feedUrl") or source["url"]
    etag, lm = db.feed_headers(url)
    headers = {}
    if etag and not full_feed:
        headers["If-None-Match"] = etag
    if lm and not full_feed:
        headers["If-Modified-Since"] = lm
    r = fetcher.get(url, headers)
    if r.status == 304:
        return []
    if r.status >= 400:
        raise RuntimeError(f"HTTP {r.status}")
    db.set_feed_headers(url, r.headers.get("etag"), r.headers.get("last-modified"))
    return parse_feed(source["id"], r.content, None if full_feed else MAX_ENTRIES)
