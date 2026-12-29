"""Read-only tools for an agent preparing a Telegram briefing."""
from __future__ import annotations

import re
from datetime import datetime, timezone
from difflib import get_close_matches
from typing import Literal

from pydantic import AwareDatetime, BaseModel, Field

from .db import DB
from .fetch.x_api import BUDGET_PATH, POST_COST_USD
from .state import State


class BriefingToolError(ValueError):
    """An actionable error for the agent or Telegram user."""


class ConfirmXHandle(BriefingToolError):
    def __init__(self, typed: str, suggested: str):
        self.typed = typed
        self.suggested = suggested
        super().__init__(f"Did you mean {suggested}? Reply to this message with Yes or No.")


class FindGroup(BaseModel):
    name: str = Field(min_length=1, max_length=120, description="Group name, such as AVB or T3 Code.")


Platform = Literal["x", "youtube", "reddit", "rss", "web"]


class ReadGroup(BaseModel):
    group_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$", description="ID returned by the group lookup.")
    platforms: list[Platform] = Field(default_factory=list, description="Source types to include. Empty means all.")
    since: AwareDatetime | None = Field(default=None, description="Optional inclusive cutoff with a timezone.")
    until: AwareDatetime | None = Field(default=None, description="Optional exclusive cutoff with a timezone.")
    post_ids: list[str] | None = Field(default=None, description="Exact cached post IDs from a previous source index.")


class GroupInfo(BaseModel):
    id: str
    name: str


UNGROUPED = GroupInfo(id="ungrouped", name="Ungrouped")
X_SCOPE_PREFIX = "x-source-"
X_HANDLE_MENTION = re.compile(r"(?<![\w@])@([A-Za-z0-9_]{1,15})(?![\w@])")

class CachedPost(BaseModel):
    id: str
    title: str
    platform: str
    url: str
    excerpt: str
    at: str | None = None
    archive_version: str | None = None
    source_id: str | None = None
    canonical_id: str | None = None


class GroupPosts(BaseModel):
    group: GroupInfo
    edition_at: str | None
    posts: list[CachedPost]
    first_edition_at: str | None = None


class DigestStats(BaseModel):
    month_utc: str
    refresh_status: str | None
    refresh_at: str | None
    x_requests: int | None
    x_posts_returned: int | None
    x_estimated_spend_usd: float | None
    x_budget_usd: float
    ai_estimated_spend_usd: float | None


def _groups(state: State) -> list[dict]:
    return [doc for _, doc in state.read_dir_docs("groups")
            if isinstance(doc, dict) and not doc.get("deleted") and isinstance(doc.get("name"), str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", str(doc.get("id", "")))]


def _info(doc: dict) -> GroupInfo:
    return GroupInfo(id=doc["id"], name=doc["name"])


def list_digest_groups(state: State) -> list[GroupInfo]:
    """List current group names and IDs in Digest order."""
    return _ordered_groups(_groups(state))


def _ordered_groups(groups: list[dict]) -> list[GroupInfo]:
    return [_info(doc) for doc in sorted(groups, key=lambda group: (
        not group.get("pinned"), group.get("order") or 0, group["name"].casefold(),
    ))]


def find_digest_group(state: State, query: FindGroup) -> GroupInfo:
    """Resolve an exact group name, ignoring case and repeated whitespace."""
    name = " ".join(query.name.split()).casefold()
    matches = [group for group in list_digest_groups(state) if " ".join(group.name.split()).casefold() == name]
    if len(matches) != 1:
        message = "More than one group has that name. Use /groups to check the group names." if matches else (
            "That group could not be found. Use /groups to see the available names."
        )
        raise BriefingToolError(message)
    return matches[0]


def _timestamp(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def read_group_posts(state: State, query: ReadGroup) -> GroupPosts:
    """Read cached posts from a group's currently followed sources. No source refresh is performed."""
    group, members = current_group_sources(state, query.group_id)
    edition = state.read_json("editions/latest.json.enc")
    if not edition:
        raise BriefingToolError("There is no saved edition yet. Refresh Digest to build one.")
    return _read_edition_posts(group, members, edition, query)


def _source_docs(state: State) -> list[dict]:
    return [doc for _, doc in state.read_dir_docs("sources")
            if isinstance(doc, dict) and doc.get("id") and not doc.get("deleted")]


def _ungrouped_sources(groups: list[dict], sources: list[dict]) -> set[str]:
    grouped = {sid for group in groups for sid in group.get("sourceIds") or []}
    return {doc["id"] for doc in sources} - grouped


def list_briefing_scopes(state: State) -> tuple[list[GroupInfo], set[str], list[dict]]:
    groups = _groups(state)
    sources = _source_docs(state)
    loose = _ungrouped_sources(groups, sources)
    scopes = _ordered_groups(groups)
    if loose:
        scopes.append(UNGROUPED)
    return scopes, loose, sources


def _x_scope(doc: dict) -> GroupInfo | None:
    sid = doc.get("id") or ""
    handle = doc.get("handle") or ""
    if (doc.get("deleted") or doc.get("platform") != "x"
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,55}", sid)
            or not re.fullmatch(r"[A-Za-z0-9_]{1,15}", handle)):
        return None
    return GroupInfo(id=X_SCOPE_PREFIX + sid, name="@" + handle)


def find_followed_x_source(sources: list[dict], handle: str) -> GroupInfo:
    accounts = {scope.name[1:].casefold(): scope for doc in sources if (scope := _x_scope(doc))}
    handle = handle.casefold()
    if handle in accounts:
        return accounts[handle]
    matches = get_close_matches(handle, accounts, n=2, cutoff=0.85) if len(handle) >= 4 else []
    if len(matches) == 1:
        raise ConfirmXHandle(handle, accounts[matches[0]].name)
    raise BriefingToolError(f"Follow @{handle} in Digest or check the spelling of the X handle.")


def named_x_sources(sources: list[dict], request: str) -> list[dict]:
    matches = []
    for doc in sources:
        scope = _x_scope(doc)
        if not scope:
            continue
        title = " ".join((doc.get("title") or "").split())
        names = [scope.name[1:], title.lstrip("@")]
        if any(name and re.search(rf"(?<![\w@]){re.escape(name)}(?!\w)", request, re.IGNORECASE) for name in names):
            matches.append({**scope.model_dump(), "title": title or scope.name})
    return matches


def current_group_sources(state: State, group_id: str) -> tuple[dict, set[str]]:
    if group_id.startswith(X_SCOPE_PREFIX):
        sid = group_id.removeprefix(X_SCOPE_PREFIX)
        doc = state.read_json(f"sources/{sid}.json.enc") or {}
        scope = _x_scope(doc)
        if not scope or scope.id != group_id:
            raise BriefingToolError("This X account is no longer followed in Digest.")
        return scope.model_dump(), {sid}
    if group_id == UNGROUPED.id:
        return UNGROUPED.model_dump(), _ungrouped_sources(_groups(state), _source_docs(state))
    group = state.read_json(f"groups/{group_id}.json.enc")
    if not group or group.get("deleted"):
        raise BriefingToolError("This group is gone. Use /groups to pick a current group.")
    return group, {doc["id"] for doc in _source_docs(state)}.intersection(group.get("sourceIds") or [])


def _read_edition_posts(group: dict, members: set[str], edition: dict, query: ReadGroup) -> GroupPosts:
    aliases = edition.get("itemAliases") or {}
    requested = None if query.post_ids is None else {aliases.get(ident, ident) for ident in query.post_ids}
    posts = {}
    for bucket in edition.get("groups") or []:
        for source in bucket.get("sources") or []:
            platform = source.get("platform") or "web"
            if source.get("sourceId") not in members or (query.platforms and platform not in query.platforms):
                continue
            for item in source.get("items") or []:
                ident = item.get("itemId")
                url = item.get("url")
                if not ident or not url or aliases.get(ident, ident) != ident or ident in posts:
                    continue
                if requested is not None and ident not in requested:
                    continue
                at = item.get("publishedAt") or item.get("seenAt")
                stamp = _timestamp(at)
                if query.since and (stamp is None or stamp < query.since):
                    continue
                if query.until and (stamp is None or stamp >= query.until):
                    continue
                title = item.get("title") or url
                posts[ident] = CachedPost(id=ident, title=title, url=url, platform=platform,
                                          excerpt=item.get("text") or title, at=at, source_id=source.get("sourceId"))
    ordered = sorted(posts.values(), key=lambda post: _timestamp(post.at) or datetime.min.replace(tzinfo=timezone.utc),
                     reverse=True)
    return GroupPosts(group=_info(group), edition_at=edition.get("builtAt"), posts=ordered)


def get_digest_stats(state: State, db: DB | None = None) -> DigestStats:
    """Read the latest refresh status and UTC-month usage estimates from Digest's records."""
    month = datetime.now(timezone.utc).strftime("%Y-%m")
    run = state.read_json("meta/run-status.json") or {}
    budget = state.read_json(BUDGET_PATH) or {}
    settings = state.read_json("settings.json.enc") or {}
    same_month = budget.get("month") == month
    x_spend = (budget["posts"] * budget.get("postCostUsd", POST_COST_USD)
               if same_month and isinstance(budget.get("posts"), int) else None)
    return DigestStats(
        month_utc=month, refresh_status=run.get("state"), refresh_at=run.get("at"),
        x_requests=budget.get("requests") if same_month else None,
        x_posts_returned=budget.get("returned") if same_month else None,
        x_estimated_spend_usd=round(x_spend, 6) if x_spend is not None else None,
        x_budget_usd=settings.get("xMonthlyLimitUsd") if settings.get("xMonthlyLimitUsd") is not None else 7.5,
        ai_estimated_spend_usd=round(db.spend_month(), 6) if db is not None else None,
    )
