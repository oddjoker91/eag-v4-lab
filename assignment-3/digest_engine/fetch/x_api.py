"""Read public posts from the X accounts followed in Digest."""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

import requests

from ..db import DB
from ..state import State
from . import RawItem

ENDPOINT = "https://api.x.com/2/tweets/search/recent"
BUDGET_PATH = "meta/x-api-budget.json.enc"
MONTHLY_POST_LIMIT = 1500
POST_COST_USD = 0.005
RUN_POST_LIMIT = 400
MIN_PAGE = 10
MAX_PAGE = 50
log = logging.getLogger("digest")


def _utc() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def _followed(sources: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [(source["id"], handle) for source in sources
            if source.get("platform") == "x" and not source.get("deleted")
            and isinstance(handle := source.get("handle"), str) and re.fullmatch(r"[A-Za-z0-9_]{1,15}", handle)]


class XQueryRejected(ValueError):
    """X rejected the request for an individual profile."""


class Budget:
    """Reserve a run's maximum reads in shared state before any paid request."""

    def __init__(self, state: State, run_limit: int, post_limit: int = MONTHLY_POST_LIMIT) -> None:
        self.state = state
        month = _utc().strftime("%Y-%m")
        current = state.read_json(BUDGET_PATH)
        used = 0
        requests_before = None
        returned_before = None
        if current is not None:
            if not isinstance(current, dict) or not isinstance(current.get("month"), str) or (
                type(current.get("posts")) is not int or current["posts"] < 0
            ):
                raise ValueError("The X budget record is invalid.")
            if current["month"] == month:
                used = current["posts"]
                requests_before = current.get("requests")
                returned_before = current.get("returned")
                if any(value is not None and (type(value) is not int or value < 0)
                       for value in (requests_before, returned_before)):
                    raise ValueError("The X usage record is invalid.")
        if current is None or current["month"] != month:
            requests_before = returned_before = 0
        self.month = month
        self.prior = used
        self.post_limit = post_limit
        self.reserved = max(0, min(run_limit, post_limit - used))
        self.used = 0
        self.requests_before = requests_before
        self.returned_before = returned_before
        self.partial_history = bool(current and current["month"] == month and current.get("partialHistory"))
        self.requests = 0
        self.returned = 0
        if self.reserved >= MIN_PAGE:
            self._save(self.prior + self.reserved)

    def _save(self, posts: int) -> None:
        record = {"month": self.month, "posts": posts, "postCostUsd": POST_COST_USD, "postLimit": self.post_limit}
        if self.requests_before is not None or self.requests:
            record["requests"] = (self.requests_before or 0) + self.requests
        if self.returned_before is not None or self.requests:
            record["returned"] = (self.returned_before or 0) + self.returned
        if self.partial_history or (self.requests_before is None and self.requests):
            record["partialHistory"] = True
        self.state.write_json(BUDGET_PATH, record, "engine: record X read budget")

    def finish(self) -> None:
        if self.reserved >= MIN_PAGE and (self.used < self.reserved or self.requests):
            try:
                self._save(self.prior + self.used)
            except Exception:  # The full reservation is still in shared state.
                log.warning("Could not release unused X read budget. The reservation is still counted.")
                self.used = self.reserved

    def search(self, token: str, params: dict[str, Any]) -> dict[str, Any]:
        if _utc().strftime("%Y-%m") != self.month:
            raise ValueError("X sync stopped at the monthly budget reset.")
        size = min(MAX_PAGE, self.reserved - self.used)
        if size < MIN_PAGE:
            raise ValueError("The remaining X budget is too small for another request.")
        self.used += size  # An interrupted or ambiguous request keeps its full reservation.
        self.requests += 1
        response = requests.get(ENDPOINT, params={**params, "max_results": size},
                                headers={"Authorization": f"Bearer {token}"}, timeout=20, allow_redirects=False)
        if response.status_code in (400, 401, 402, 403, 429):
            self.used -= size
        if response.status_code == 400:
            raise XQueryRejected("X search returned HTTP 400.")
        if response.status_code != 200:
            messages = {401: "X rejected the bearer token.", 402: "X credits or spending limit reached.",
                        403: "The X app does not have access to recent search.", 429: "X rate limit reached."}
            raise ValueError(messages.get(response.status_code, f"X search returned HTTP {response.status_code}."))
        body = response.json()
        posts = body.get("data", [])
        count = body.get("meta", {}).get("result_count")
        if not isinstance(posts, list) or type(count) is not int or count != len(posts) or count > size:
            raise ValueError("X returned an unexpected post count.")
        self.used -= size - count
        self.returned += count
        return body


def _query(handle: str, start: str, end: str) -> dict[str, Any]:
    return {"query": f"from:{handle} -is:retweet -is:reply", "start_time": start,
            "end_time": end, "tweet.fields": "created_at,edit_history_tweet_ids", "sort_order": "recency"}


def _item(source_id: str, handle: str, post: dict[str, Any]) -> RawItem:
    post_id, created_at, body = post["id"], post["created_at"], post["text"]
    if not isinstance(post_id, str) or not re.fullmatch(r"\d{1,19}", post_id):
        raise ValueError("X returned an invalid post ID.")
    item = RawItem(sourceId=source_id, url=f"https://x.com/{handle}/status/{post_id}",
                   title=body.strip()[:240] or f"Post from @{handle}", text=body[:6000], publishedAt=created_at)
    edits = post.get("edit_history_tweet_ids")
    if isinstance(edits, list) and post_id in edits and all(
        isinstance(edit, str) and re.fullmatch(r"\d{1,19}", edit) for edit in edits
    ):
        item["xEditHistory"] = edits
    return item


def _bounds(window_end: datetime | None) -> tuple[str, str]:
    now = _utc()
    # X recent search requires a start within its rolling seven days and an end slightly in the past.
    earliest = now - timedelta(days=7) + timedelta(seconds=60)
    latest = now - timedelta(seconds=30)
    return _iso(earliest), _iso(min(window_end, latest) if window_end else latest)


def monthly_post_limit(value: Any) -> int:
    if value is None:
        return MONTHLY_POST_LIMIT
    if type(value) not in (int, float):
        raise ValueError("The X monthly spend limit is invalid.")
    amount = Decimal(str(value))
    if not amount.is_finite() or amount < 0:
        raise ValueError("The X monthly spend limit is invalid.")
    return int(amount / Decimal(str(POST_COST_USD)))


def fetch_x(state: State, db: DB, token: str, sources: list[dict[str, Any]],
            window_end: datetime | None, *, lookback: dict[str, int] | None = None,
            post_limit: int = MONTHLY_POST_LIMIT) -> tuple[list[RawItem], dict[str, Any], dict[tuple[str, str], dict[str, Any]]]:
    targets = _followed(sources)
    if not targets:
        return [], {"message": "No public X profiles followed."}, {}
    budget = Budget(state, RUN_POST_LIMIT, post_limit)
    earliest, end = _bounds(window_end)
    items: list[RawItem] = []
    progress: dict[tuple[str, str], dict[str, Any]] = {}
    message = ""
    rejected: set[str] = set()
    try:
        for source_id, handle in targets:
            days = min(7, (lookback or {}).get(source_id, 7))
            since = _iso(datetime.fromisoformat(end.replace("Z", "+00:00")) - timedelta(days=days))
            sync = db.x_sync(source_id, handle)
            if not sync.get("editHistory") or days > sync.get("days", 7):
                sync = {}
            through = sync.get("through", "")
            start = max(earliest, since, through)
            before = sync.get("before")
            continuation = before and start < sync["end"] <= end
            scan_end = sync["end"] if continuation else end
            if start >= scan_end:
                continue
            params = _query(handle, start, scan_end)
            if continuation:
                del params["end_time"]
                params["until_id"] = before
            while True:
                if budget.reserved - budget.used < MIN_PAGE:
                    message = ("Digest’s X monthly limit reached, or fewer than 10 reads remain. Showing saved posts." if budget.post_limit - (budget.prior + budget.used) < MIN_PAGE
                               else "X sync paused at its per-run limit. The next refresh can continue.")
                    break
                try:
                    body = budget.search(token, params)
                except XQueryRejected:
                    rejected.add(handle.lower())
                    break
                posts = body.get("data", [])
                page = [_item(source_id, handle, post) for post in posts]
                items.extend(page)
                if not body["meta"].get("next_token"):
                    progress[source_id, handle] = {"through": scan_end, "days": days, "editHistory": True}
                    break
                if not posts:
                    raise ValueError("X returned an empty page with a continuation.")
                oldest = min((post["id"] for post in posts), key=int)
                if continuation and int(oldest) >= int(before):
                    raise ValueError("X search did not advance. Using cached posts.")
                progress[source_id, handle] = {"through": through, "before": oldest, "end": scan_end, "days": days, "editHistory": True}
                params.pop("end_time", None)
                params["until_id"] = oldest
                continuation, before = True, oldest
            if message:
                break
    except (requests.RequestException, ValueError, KeyError, TypeError) as exc:
        message = str(exc) if isinstance(exc, ValueError) else "X sync did not complete. Using cached posts."
    finally:
        budget.finish()
    if rejected:
        profiles = "profile" if len(rejected) == 1 else "profiles"
        detail = f"X rejected {len(rejected)} {profiles} (HTTP 400). Cached posts kept."
        message = f"{detail} {message}".strip()
    return items, {"message": message, "postsThisMonth": budget.prior + budget.used,
                   "rejectedProfiles": sorted(rejected), "postLimit": budget.post_limit}, progress


def test_connection(state: State, token: str, sources: list[dict[str, Any]], *,
                    post_limit: int = MONTHLY_POST_LIMIT) -> int:
    targets = _followed(sources)
    if not targets:
        raise ValueError("Follow at least one public X profile in Digest before testing.")
    budget = Budget(state, MIN_PAGE, post_limit)
    try:
        _, end = _bounds(None)
        start = _iso(_utc() - timedelta(days=1))
        return len(budget.search(token, _query(targets[0][1], start, end)).get("data", []))
    finally:
        budget.finish()
