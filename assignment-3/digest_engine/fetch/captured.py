"""Capture batch ingestion (Personal Collect / passive capture)."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from . import RawItem

MAX_ITEMS = 500
MAX_TEXT = 2000
PLATFORM_HOSTS = {"x": ("x.com", "twitter.com"), "reddit": ("reddit.com",)}


class CaptureItem(BaseModel):
    model_config = ConfigDict(extra="ignore")
    sourceId: str = Field(pattern=r"^[0-9a-f]{12}$")
    platform: Literal["x", "reddit", "web"]
    externalId: str = Field(max_length=200)
    url: str = Field(max_length=2000)
    author: str = Field(default="", max_length=200)
    text: str = ""
    publishedAt: str | None = None

    @field_validator("text")
    @classmethod
    def _cap(cls, v: str) -> str:
        return v[:MAX_TEXT]

    @field_validator("publishedAt")
    @classmethod
    def _iso(cls, v: str | None) -> str | None:
        if v is None:
            return None
        try:
            datetime.fromisoformat(v.replace("Z", "+00:00"))
            return v
        except ValueError:
            return None


class CaptureBatch(BaseModel):
    model_config = ConfigDict(extra="ignore")
    v: Literal[1]
    deviceId: str = Field(pattern=r"^[0-9a-f]{8}$")
    capturedAt: str
    items: list[dict[str, Any]]


def _host_ok(url: str, platform: str, source_url: str | None) -> bool:
    s = urlsplit(url)
    if s.scheme not in ("http", "https") or not s.hostname:
        return False
    host = s.hostname.lower()
    if platform in PLATFORM_HOSTS:
        allowed = PLATFORM_HOSTS[platform]
    else:
        src = (urlsplit(source_url or "").hostname or "").lower()
        if not src:
            return False
        allowed = (src.removeprefix("www."),)
    return any(host == a or host.endswith("." + a) for a in allowed)


def validate_batch(doc: Any, sources: dict[str, dict[str, Any]]) -> list[RawItem]:
    """Return accepted items; invalid batches yield []; invalid items are dropped."""
    try:
        batch = CaptureBatch.model_validate(doc)
    except ValidationError:
        return []
    out: list[RawItem] = []
    for raw in batch.items[:MAX_ITEMS]:
        try:
            it = CaptureItem.model_validate(raw)
        except ValidationError:
            continue
        src = sources.get(it.sourceId)
        if not src or src.get("deleted"):
            continue
        if not _host_ok(it.url, it.platform, src.get("url")):
            continue
        title = (it.text.split("\n", 1)[0] or it.url)[:200]
        if it.author:
            title = f"{it.author}: {title}"[:220]
        out.append(RawItem(sourceId=it.sourceId, url=it.url, title=title, text=it.text,
                           publishedAt=it.publishedAt))
    return out


def ingest_captures(state: Any, sources: dict[str, dict[str, Any]]) -> tuple[list[RawItem], list[tuple[str, str]]]:
    """Read all capture files. Returns items and (path, sha) of files to delete after a successful build."""
    items: list[RawItem] = []
    done: list[tuple[str, str]] = []
    for dev in state.store.list_dir("captured"):
        if dev["type"] != "dir":
            continue
        for f in state.store.list_dir(dev["path"]):
            if f["type"] != "file" or not f["name"].endswith(".json.enc"):
                continue
            try:
                doc = state.read_json(f["path"])
                items.extend(validate_batch(doc, sources))
            except Exception:  # noqa: BLE001 - undecryptable/corrupt files are dropped
                pass
            done.append((f["path"], f["sha"]))
    return items, done


def capture_times(state: Any) -> list[str]:
    """Timestamps (file-name stems) of pending capture files."""
    out = []
    for dev in state.store.list_dir("captured"):
        if dev["type"] == "dir":
            out += [f["name"].removesuffix(".json.enc") for f in state.store.list_dir(dev["path"])
                    if f["name"].endswith(".json.enc")]
    return out
