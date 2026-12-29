"""Source fetchers. Each returns a list of raw item dicts:
{"sourceId","url","title","text","publishedAt"}."""
from __future__ import annotations

from typing import Any, NotRequired, TypedDict


class RawItem(TypedDict):
    sourceId: str
    url: str
    title: str
    text: str
    publishedAt: str | None
    xEditHistory: NotRequired[list[str]]


def struct_time_iso(st: Any) -> str | None:
    if not st:
        return None
    import calendar
    from datetime import datetime, timezone
    return datetime.fromtimestamp(calendar.timegm(st), timezone.utc).isoformat().replace("+00:00", "Z")
