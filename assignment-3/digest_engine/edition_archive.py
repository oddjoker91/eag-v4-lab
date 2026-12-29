"""Incremental local archive of published Digest editions."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from datetime import timezone
from pathlib import Path

import requests
from cryptography.exceptions import InvalidTag

from .briefing_tools import UNGROUPED, X_SCOPE_PREFIX, BriefingToolError, CachedPost, GroupInfo, GroupPosts, ReadGroup, _timestamp
from .crypto import decrypt_json
from .state import State

FILENAME = "edition-history.db"
EDITION_PATH = re.compile(r"editions/(?:\d{4}-\d{2}-\d{2}|latest)\.json\.enc")
MAX_POSTS = 500
log = logging.getLogger("digest.edition_archive")

SCHEMA = """
CREATE TABLE IF NOT EXISTS editions(id TEXT PRIMARY KEY, built_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS imports(path TEXT, sha TEXT, PRIMARY KEY(path, sha));
CREATE TABLE IF NOT EXISTS versions(
  id TEXT PRIMARY KEY, post_id TEXT, source_id TEXT, platform TEXT,
  title TEXT, excerpt TEXT, url TEXT, published_at TEXT, seen_at TEXT, embedding_model TEXT, embedding BLOB);
CREATE TABLE IF NOT EXISTS membership(
  edition_id TEXT, group_id TEXT, version_id TEXT, PRIMARY KEY(edition_id, group_id, version_id));
CREATE INDEX IF NOT EXISTS membership_group ON membership(group_id, edition_id);
CREATE TABLE IF NOT EXISTS aliases(
  edition_id TEXT, old TEXT, new TEXT, PRIMARY KEY(edition_id, old));
"""


def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def _utc(value: str | None) -> str | None:
    stamp = _timestamp(value)
    return stamp.astimezone(timezone.utc).isoformat(timespec="microseconds") if stamp else None


def sync(state: State, path: Path) -> int:
    """Download changed encrypted snapshots and commit each complete edition once."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
    imported = 0
    with closing(sqlite3.connect(path)) as db:
        db.executescript(SCHEMA)
        for entry in sorted(state.store.list_dir("editions"), key=lambda item: item["path"], reverse=True):
            name, sha = entry.get("path", ""), entry.get("sha")
            if not EDITION_PATH.fullmatch(name) or not sha or _imported(db, name, sha):
                continue
            try:
                imported += _sync_edition(state, db, name)
            except (InvalidTag, ValueError, KeyError, AttributeError, TypeError, requests.RequestException) as error:
                log.warning("Skipped unreadable Digest snapshot %s (%s). It will be retried.", name, type(error).__name__)
    return imported


def _sync_edition(state: State, db: sqlite3.Connection, path: str) -> bool:
    found = state.store.get(path)
    if found is None or _imported(db, path, found[1]):
        return False
    edition = decrypt_json(state.key, path, found[0])
    if not isinstance(edition, dict) or not isinstance(edition.get("groups"), list):
        raise ValueError("Invalid Digest edition")
    built = _utc(edition.get("builtAt"))
    if not built:
        raise ValueError("Digest edition has no build time")
    ident = _digest(edition)
    with db:
        new = db.execute("INSERT OR IGNORE INTO editions VALUES (?,?)", (ident, built)).rowcount == 1
        if new:
            _import_edition(db, ident, edition)
        db.execute("INSERT OR IGNORE INTO imports VALUES (?,?)", (path, found[1]))
    return new


def _imported(db, path: str, sha: str) -> bool:
    return db.execute("SELECT 1 FROM imports WHERE path=? AND sha=?", (path, sha)).fetchone() is not None


def _import_edition(db, ident: str, edition: dict) -> None:
    db.executemany("INSERT INTO aliases VALUES (?,?,?)",
                   [(ident, old, new) for old, new in (edition.get("itemAliases") or {}).items()])
    for group in edition["groups"]:
        for source in group.get("sources") or []:
            for item in source.get("items") or []:
                if not item.get("itemId") or not item.get("url"):
                    raise ValueError("A Digest post has no ID or source URL")
                title = item.get("title") or item["url"]
                version = (item["itemId"], source["sourceId"], source.get("platform") or "web",
                           title, item.get("text") or title, item["url"], _utc(item.get("publishedAt")),
                           _utc(item.get("seenAt")))
                version_id = _digest(version[:-1])
                db.execute(
                    "INSERT INTO versions "
                    "(id, post_id, source_id, platform, title, excerpt, url, published_at, seen_at) VALUES (?,?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET seen_at=COALESCE(MIN(versions.seen_at, excluded.seen_at), "
                    "versions.seen_at, excluded.seen_at) WHERE excluded.seen_at IS NOT NULL "
                    "AND (versions.seen_at IS NULL OR excluded.seen_at < versions.seen_at)",
                    (version_id, *version),
                )
                db.execute("INSERT OR IGNORE INTO membership VALUES (?,?,?)", (ident, group["groupId"], version_id))


def read(path: Path, group: GroupInfo, query: ReadGroup, *, current_sources: set[str] | None = None) -> GroupPosts | None:
    if not path.exists():
        return None
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as db:
        latest = db.execute("SELECT id, built_at FROM editions ORDER BY built_at DESC, rowid DESC LIMIT 1").fetchone()
        if latest is None:
            return None
        first_edition_at = db.execute("SELECT MIN(built_at) FROM editions").fetchone()[0]
        latest_only = not query.since and not query.until and query.post_ids is None
        predicates, args = [], []
        # Current ungrouped sources may still be in a group bucket in the latest published edition.
        current_ungrouped = group.id == UNGROUPED.id and current_sources is not None
        source_scope = group.id.startswith(X_SCOPE_PREFIX)
        if source_scope:
            sid = group.id.removeprefix(X_SCOPE_PREFIX)
            if current_sources is None or sid not in current_sources:
                return GroupPosts(group=group, edition_at=latest[1], first_edition_at=first_edition_at, posts=[])
            predicates.append("v.source_id=?")
            args.append(sid)
        elif not (current_ungrouped and latest_only):
            membership = "m.group_id=?"
            args.append(group.id)
            if current_ungrouped and current_sources and query.post_ids is not None:
                placeholders = ",".join("?" for _ in current_sources)
                membership = f"({membership} OR v.source_id IN ({placeholders}))"
                args.extend(sorted(current_sources))
            predicates.append(membership)
        if latest_only:
            predicates.append("m.edition_id=?")
            args.append(latest[0])
            if not source_scope and current_sources is not None:
                if not current_sources:
                    return GroupPosts(group=group, edition_at=latest[1], first_edition_at=first_edition_at, posts=[])
                predicates.append("v.source_id IN (" + ",".join("?" for _ in current_sources) + ")")
                args.extend(sorted(current_sources))
        if query.platforms:
            predicates.append("v.platform IN (" + ",".join("?" for _ in query.platforms) + ")")
            args.extend(query.platforms)
        for value, operator in ((query.since, ">="), (query.until, "<")):
            if value:
                predicates.append(f"COALESCE(v.published_at, v.seen_at) {operator} ?")
                args.append(value.astimezone(timezone.utc).isoformat(timespec="microseconds"))
        rows = db.execute(
            "SELECT v.post_id, v.title, v.platform, v.url, v.excerpt, COALESCE(v.published_at,v.seen_at), v.id, v.source_id "
            "FROM membership m JOIN versions v ON v.id=m.version_id JOIN editions e ON e.id=m.edition_id "
            "WHERE " + " AND ".join(predicates) + " ORDER BY e.built_at DESC, e.rowid DESC, v.id", args,
        )
        aliases = dict(db.execute(
            "SELECT a.old, a.new FROM aliases a JOIN editions e ON e.id=a.edition_id ORDER BY e.built_at, e.rowid"
        ))

        def canonical(post_id: str) -> str:
            seen = set()
            while post_id in aliases and post_id not in seen:
                seen.add(post_id)
                post_id = aliases[post_id]
            return post_id

        requested = None if query.post_ids is None else {canonical(ident) for ident in query.post_ids}
        posts = {}
        for ident, title, platform, url, excerpt, at, version_id, source_id in rows:
            root = canonical(ident)
            if (requested is not None and root not in requested) or (root in posts and posts[root].id == root):
                continue
            if root not in posts or ident == root:
                posts[root] = CachedPost(id=ident, title=title, platform=platform, url=url, excerpt=excerpt, at=at,
                                         archive_version=version_id, canonical_id=root, source_id=source_id)
            if not latest_only and len(posts) > MAX_POSTS:
                raise BriefingToolError("This archive search matches more than 500 posts. Try a shorter date range.")
        ordered = sorted(posts.values(), key=lambda post: post.at or "", reverse=True)
        return GroupPosts(group=group, edition_at=latest[1], first_edition_at=first_edition_at, posts=ordered)
