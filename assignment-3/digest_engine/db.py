"""SQLite working DB, persisted as versioned release assets on tag `state-db`."""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

import requests

from .crypto import decrypt_bytes, encrypt_bytes

SCHEMA = """
CREATE TABLE IF NOT EXISTS items(
  item_id TEXT PRIMARY KEY, source_id TEXT, url TEXT, title TEXT, text TEXT,
  published_at TEXT, fetched_at TEXT, simhash INTEGER, edition_date TEXT);
CREATE INDEX IF NOT EXISTS items_src ON items(source_id, fetched_at);
CREATE TABLE IF NOT EXISTS seen_urls(source_id TEXT, url TEXT, first_seen TEXT, PRIMARY KEY(source_id, url));
CREATE TABLE IF NOT EXISTS summary_cache(key TEXT PRIMARY KEY, value TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS feed_cache(url TEXT PRIMARY KEY, etag TEXT, last_modified TEXT);
CREATE TABLE IF NOT EXISTS x_edit_aliases(old_id TEXT PRIMARY KEY, latest_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS x_sync(source_id TEXT PRIMARY KEY, handle TEXT, progress TEXT);
CREATE TABLE IF NOT EXISTS llm_calls(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, kind TEXT, model TEXT, cache_key TEXT,
  tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL, status TEXT);
CREATE TABLE IF NOT EXISTS source_health(
  source_id TEXT PRIMARY KEY, ok INTEGER, last_ok_at TEXT, error TEXT, consecutive_failures INTEGER);
CREATE TABLE IF NOT EXISTS telegram_briefings(
  chat_id TEXT, message_id INTEGER, context TEXT NOT NULL, PRIMARY KEY(chat_id, message_id));
"""


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class DB:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.conn = sqlite3.connect(self.path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    def close(self) -> None:
        self.conn.commit()
        self.conn.close()

    def x(self, sql: str, args: tuple[Any, ...] = ()) -> sqlite3.Cursor:
        cur = self.conn.execute(sql, args)
        self.conn.commit()
        return cur

    # items / seen
    def has_item(self, item_id: str) -> bool:
        return self.x("SELECT 1 FROM items WHERE item_id=?", (item_id,)).fetchone() is not None

    def add_item(self, it: dict[str, Any], simhash: int) -> None:
        self.x("INSERT OR IGNORE INTO items VALUES(?,?,?,?,?,?,?,?,NULL)",
               (it["itemId"], it["sourceId"], it["url"], it["title"], it.get("text", ""),
                it.get("publishedAt"), now_iso(), _to_signed(simhash)))

    def restore_source_cache(self, old_id: str, source_id: str) -> None:
        """Keep cached posts and reuse X progress when a source is followed again."""
        with self.conn:
            self.conn.execute("UPDATE items SET source_id=? WHERE source_id=?", (source_id, old_id))
            self.conn.execute(
                "INSERT OR IGNORE INTO x_sync SELECT ?, handle, progress FROM x_sync WHERE source_id=?",
                (source_id, old_id),
            )

    def link_x_edits(self, versions: list[str]) -> None:
        # Select the latest version with real content. A cached mapping can be newer than a partial response.
        latest = None
        for ident in reversed(versions):
            known = self.x("SELECT latest_id FROM x_edit_aliases WHERE old_id=?", (ident,)).fetchone()
            if known and (known[0] not in versions or versions.index(known[0]) > versions.index(ident)):
                latest = known[0]
                break
            if self.has_item(ident):
                latest = ident
                break
        if latest is None:
            return
        older = versions[:versions.index(latest)] if latest in versions else versions
        with self.conn:
            self.conn.executemany(
                "UPDATE x_edit_aliases SET latest_id=? WHERE latest_id=?",
                [(latest, ident) for ident in older],
            )
            self.conn.executemany(
                "INSERT OR REPLACE INTO x_edit_aliases VALUES(?,?)",
                [(ident, latest) for ident in older],
            )
            self.conn.execute("DELETE FROM x_edit_aliases WHERE old_id=?", (latest,))

    def x_edit_aliases(self) -> dict[str, str]:
        return dict(self.x("SELECT old_id, latest_id FROM x_edit_aliases").fetchall())

    def mark_edition(self, item_ids: list[str], date: str) -> None:
        self.conn.executemany("UPDATE items SET edition_date=? WHERE item_id=? AND edition_date IS NULL",
                              [(date, i) for i in item_ids])
        self.conn.commit()

    def recent_simhashes(self, days: int = 14) -> list[int]:
        rows = self.x("SELECT simhash FROM items WHERE fetched_at >= datetime('now', ?)", (f"-{days} days",))
        return [_to_unsigned(r[0]) for r in rows if r[0] is not None]

    def pending_items(self, source_id: str, date: str, limit: int = 30) -> list[dict[str, Any]]:
        """Items not yet published in an edition (or published in today's), newest first."""
        rows = self.x("SELECT * FROM items WHERE source_id=? AND (edition_date IS NULL OR edition_date=?) AND item_id NOT IN (SELECT old_id FROM x_edit_aliases) "
                      "ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT ?",
                      (source_id, date, limit)).fetchall()
        return [dict(r) for r in rows]

    def items_in_window(self, source_id: str, start: datetime, end: datetime) -> list[dict[str, Any]]:
        """All cached items in a refresh window, including previously published items."""
        rows = self.x(
            "SELECT * FROM items WHERE source_id=? "
            "AND item_id NOT IN (SELECT old_id FROM x_edit_aliases) "
            "AND COALESCE(julianday(published_at), julianday(fetched_at)) >= julianday(?) "
            "AND (julianday(published_at) IS NULL OR julianday(published_at) <= julianday(?)) "
            "ORDER BY COALESCE(julianday(published_at), julianday(fetched_at)) DESC, item_id",
            (source_id, start.isoformat(), end.isoformat()),
        ).fetchall()
        return [dict(row) for row in rows]

    def items_for_edition(self, date: str) -> list[dict[str, Any]]:
        return [dict(r) for r in self.x("SELECT * FROM items WHERE edition_date=?", (date,))]

    def seen(self, source_id: str, url: str) -> bool:
        return self.x("SELECT 1 FROM seen_urls WHERE source_id=? AND url=?", (source_id, url)).fetchone() is not None

    def has_any_seen(self, source_id: str) -> bool:
        return self.x("SELECT 1 FROM seen_urls WHERE source_id=? LIMIT 1", (source_id,)).fetchone() is not None

    def mark_seen(self, source_id: str, url: str) -> None:
        self.x("INSERT OR IGNORE INTO seen_urls VALUES(?,?,?)", (source_id, url, now_iso()))

    # Telegram replies
    def save_telegram_briefing(self, chat_id: str, message_ids: list[int], context: dict) -> None:
        data = json.dumps(context)
        with self.conn:
            self.conn.executemany(
                "INSERT OR REPLACE INTO telegram_briefings VALUES(?,?,?)",
                [(chat_id, message_id, data) for message_id in message_ids],
            )
            self.conn.execute(
                "DELETE FROM telegram_briefings WHERE chat_id=? AND message_id IN "
                "(SELECT message_id FROM telegram_briefings WHERE chat_id=? ORDER BY message_id DESC LIMIT -1 OFFSET 500)",
                (chat_id, chat_id),
            )

    def telegram_briefing(self, chat_id: str, message_id: int) -> dict | None:
        row = self.x("SELECT context FROM telegram_briefings WHERE chat_id=? AND message_id=?",
                     (chat_id, message_id)).fetchone()
        return json.loads(row[0]) if row else None

    def consume_handle_confirmation(self, chat_id: str, message_id: int) -> str | None:
        with self.conn:
            row = self.conn.execute(
                "DELETE FROM telegram_briefings WHERE chat_id=? AND message_id=? "
                "AND json_type(context, '$.handle_confirmation')='text' "
                "RETURNING json_extract(context, '$.handle_confirmation')",
                (chat_id, message_id),
            ).fetchone()
        return row[0] if row else None

    # caches
    def cache_get(self, key: str) -> str | None:
        r = self.x("SELECT value FROM summary_cache WHERE key=?", (key,)).fetchone()
        return r[0] if r else None

    def cache_put(self, key: str, value: str) -> None:
        self.x("INSERT OR REPLACE INTO summary_cache VALUES(?,?,?)", (key, value, now_iso()))

    def feed_headers(self, url: str) -> tuple[str | None, str | None]:
        r = self.x("SELECT etag, last_modified FROM feed_cache WHERE url=?", (url,)).fetchone()
        return (r[0], r[1]) if r else (None, None)

    def set_feed_headers(self, url: str, etag: str | None, lm: str | None) -> None:
        self.x("INSERT OR REPLACE INTO feed_cache VALUES(?,?,?)", (url, etag, lm))

    def x_sync(self, source_id: str, handle: str) -> dict[str, Any]:
        row = self.x("SELECT progress FROM x_sync WHERE source_id=? AND handle=?", (source_id, handle.lower())).fetchone()
        return json.loads(row[0]) if row else {}

    def save_x_sync(self, source_id: str, handle: str, progress: dict[str, Any]) -> None:
        self.x("INSERT OR REPLACE INTO x_sync VALUES(?,?,?)", (source_id, handle.lower(), json.dumps(progress)))

    # llm accounting
    def llm_start(self, kind: str, model: str, cache_key: str) -> int:
        cur = self.x("INSERT INTO llm_calls(at,kind,model,cache_key,tokens_in,tokens_out,cost_usd,status) "
                     "VALUES(?,?,?,?,0,0,0,'started')", (now_iso(), kind, model, cache_key))
        return int(cur.lastrowid or 0)

    def llm_finish(self, call_id: int, tin: int, tout: int, cost: float, status: str = "ok") -> None:
        self.x("UPDATE llm_calls SET tokens_in=?, tokens_out=?, cost_usd=?, status=? WHERE id=?",
               (tin, tout, cost, status, call_id))

    def mark_interrupted_uncertain(self) -> list[str]:
        """Calls left 'started' by a killed run become 'uncertain'; returns their cache keys."""
        keys = [r[0] for r in self.x("SELECT cache_key FROM llm_calls WHERE status='started'")]
        self.x("UPDATE llm_calls SET status='uncertain' WHERE status='started'")
        return keys

    def uncertain_retry_allowed(self, cache_key: str) -> bool:
        n = self.x("SELECT COUNT(*) FROM llm_calls WHERE cache_key=? AND status='uncertain'", (cache_key,)).fetchone()[0]
        return n <= 1

    def spend_month(self) -> float:
        month = datetime.now(timezone.utc).strftime("%Y-%m")
        r = self.x("SELECT COALESCE(SUM(cost_usd),0) FROM llm_calls WHERE substr(at,1,7)=?", (month,)).fetchone()
        return float(r[0])

    # health
    def record_health(self, source_id: str, ok: bool, error: str | None) -> None:
        r = self.x("SELECT last_ok_at, consecutive_failures FROM source_health WHERE source_id=?", (source_id,)).fetchone()
        last_ok, fails = (r[0], r[1]) if r else (None, 0)
        if ok:
            last_ok, fails = now_iso(), 0
        else:
            fails += 1
        self.x("INSERT OR REPLACE INTO source_health VALUES(?,?,?,?,?)",
               (source_id, int(ok), last_ok, (error or "")[:300] or None, fails))

    def health_rows(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self.x("SELECT * FROM source_health")]


def _to_signed(v: int) -> int:
    return v - (1 << 64) if v >= (1 << 63) else v


def _to_unsigned(v: int) -> int:
    return v + (1 << 64) if v < 0 else v


# ---- release asset persistence ----
TAG = "state-db"
ASSET = "digest.db"
VERSIONED_ASSET = re.compile(r"digest-[0-9]{20}-[0-9a-f]{32}\.db")
CACHE_AAD = "release/state-db/"
SQLITE_HEADER = b"SQLite format 3\x00"
log = logging.getLogger("digest")


class ReleaseDB:
    def __init__(self, repo: str, token: str, key: bytes) -> None:
        self.repo = repo
        self.key = key
        self.s = requests.Session()
        self.s.headers.update({"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                               "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "digest-engine"})

    def _release(self) -> dict[str, Any]:
        repo = self.s.get(f"https://api.github.com/repos/{self.repo}", timeout=30)
        repo.raise_for_status()
        if repo.json().get("private") is not True:
            raise RuntimeError("The engine repository must be private to store the item cache.")
        r = self.s.get(f"https://api.github.com/repos/{self.repo}/releases/tags/{TAG}", timeout=30)
        if r.status_code == 404:
            r = self.s.post(f"https://api.github.com/repos/{self.repo}/releases", timeout=30,
                            json={"tag_name": TAG, "name": TAG, "body": "Engine working DB. Do not delete.",
                                  "prerelease": True})
        r.raise_for_status()
        return dict(r.json())

    @staticmethod
    def _snapshots(release: dict[str, Any]) -> list[dict[str, Any]]:
        snapshots = []
        for asset in release.get("assets", []):
            name = asset["name"].removesuffix(".enc")
            if asset.get("state") == "uploaded" and asset.get("size", 0) > 0 and (
                name == ASSET or VERSIONED_ASSET.fullmatch(name)
            ):
                snapshots.append(asset)
        return sorted(snapshots, key=lambda asset: (
            asset["name"].removesuffix(".enc") != ASSET, asset["name"],
        ), reverse=True)

    def _read_asset(self, asset: dict[str, Any]) -> bytes:
        response = self.s.get(asset["url"], headers={"Accept": "application/octet-stream"}, timeout=120)
        response.raise_for_status()
        data = response.content
        if len(data) != asset["size"]:
            raise RuntimeError("GitHub returned an incomplete item cache.")
        name = asset["name"]
        if name.endswith(".enc"):
            data = decrypt_bytes(self.key, CACHE_AAD + name, data)
        if not data.startswith(SQLITE_HEADER):
            raise RuntimeError("GitHub returned an invalid item cache.")
        return data

    def download(self, dest: Path) -> bool:
        snapshots = self._snapshots(self._release())
        if not snapshots:
            return False
        data = self._read_asset(snapshots[0])
        with os.fdopen(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
            os.chmod(dest, 0o600)
            handle.write(data)
        return True

    def _upload_asset(self, release: dict[str, Any], name: str, cache: bytes) -> dict[str, Any]:
        data = encrypt_bytes(self.key, CACHE_AAD + name, cache).encode("utf-8")
        upload_url = release["upload_url"].split("{")[0]
        response = self.s.post(upload_url, params={"name": name}, data=data, timeout=300,
                               headers={"Content-Type": "application/octet-stream"})
        response.raise_for_status()
        asset = response.json()
        if asset.get("name") != name or asset.get("state") != "uploaded" or asset.get("size") != len(data):
            raise RuntimeError("GitHub did not confirm the item cache upload.")
        return asset

    def migrate_plaintext(self) -> int:
        """Replace legacy assets only after their encrypted replacements are read and verified."""
        release = self._release()
        snapshots = {asset["name"]: asset for asset in self._snapshots(release)}
        migrated = 0
        for name, asset in snapshots.items():
            if name.endswith(".enc"):
                continue
            data = self._read_asset(asset)
            replacement = snapshots.get(name + ".enc") or self._upload_asset(release, name + ".enc", data)
            if self._read_asset(replacement) != data:
                raise RuntimeError("The encrypted item cache did not match the legacy snapshot.")
            self.s.delete(asset["url"], timeout=30).raise_for_status()
            migrated += 1
        return migrated

    def upload(self, src: Path) -> None:
        release = self._release()
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S%f")
        name = f"digest-{stamp}-{uuid4().hex}.db.enc"
        self._upload_asset(release, name, src.read_bytes())
        # Keep the latest previous encrypted snapshot for rollback. The migration handles plaintext.
        previous = [asset for asset in self._snapshots(release)
                    if asset["name"].endswith(".enc") and asset["name"] != ASSET + ".enc"]
        for old in previous[1:]:
            try:
                self.s.delete(old["url"], timeout=30).raise_for_status()
            except requests.RequestException:
                log.warning("Could not remove an older item cache snapshot.")


def release_from_env(key: bytes) -> ReleaseDB | None:
    repo, tok = os.environ.get("ENGINE_REPO"), os.environ.get("GITHUB_TOKEN")
    return ReleaseDB(repo, tok, key) if repo and tok else None
