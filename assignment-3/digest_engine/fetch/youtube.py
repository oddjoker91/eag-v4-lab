"""YouTube via the UULF playlist feed (long-form uploads, no Shorts)."""
from __future__ import annotations

import re
from typing import Any

import feedparser

from ..db import DB
from ..net import Fetcher
from . import RawItem, struct_time_iso

FEED = "https://www.youtube.com/feeds/videos.xml?playlist_id="


def uulf_feed_url(channel_id: str) -> str:
    if not re.fullmatch(r"UC[\w-]{22}", channel_id):
        raise ValueError("bad channel id")
    return FEED + "UULF" + channel_id[2:]


def fetch_youtube(source: dict[str, Any], fetcher: Fetcher, db: DB) -> list[RawItem]:
    url = source.get("feedUrl")
    if not url:
        raise RuntimeError("youtube source has no feedUrl")
    if not url.startswith(FEED):
        raise RuntimeError("unexpected youtube feedUrl")
    r = fetcher.get(url)
    if r.status >= 400:
        raise RuntimeError(f"HTTP {r.status}")
    feed = feedparser.parse(r.content)
    out: list[RawItem] = []
    for e in feed.entries[:15]:
        link = e.get("link")
        if not link:
            continue
        desc = ""
        mg = e.get("media_group") or e.get("summary") or ""
        desc = str(e.get("summary", mg))
        out.append(RawItem(sourceId=source["id"], url=str(link), title=str(e.get("title") or link)[:300],
                           text=desc[:3000],
                           publishedAt=struct_time_iso(e.get("published_parsed"))))
    return out
