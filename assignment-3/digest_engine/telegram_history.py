"""Local request history for inspecting Digest Telegram responses."""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from cryptography.exceptions import InvalidTag

from .crypto import decrypt_json, encrypt_json
from .state import open_state, store_from_env

FILENAME = "telegram-history.db"


def save(path: Path, key: bytes, update_id: int, entry: dict) -> None:
    attempt_id = entry["attempt_id"]
    payload = encrypt_json(key, f"local/telegram-history/{update_id}/{attempt_id}", entry)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
    with closing(sqlite3.connect(path, timeout=0.5)) as conn, conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS requests ("
            "update_id INTEGER NOT NULL, attempt_id TEXT NOT NULL, received_at TEXT NOT NULL, "
            "outcome TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(update_id, attempt_id))"
        )
        conn.execute(
            "INSERT INTO requests (update_id, attempt_id, received_at, outcome, payload) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(update_id, attempt_id) DO UPDATE SET outcome=excluded.outcome, payload=excluded.payload",
            (update_id, attempt_id, entry["received_at"], entry["outcome"], payload),
        )


def read(path: Path, *, update_id: int | None = None, key: bytes | None = None, limit: int = 20,
         all_attempts: bool = False):
    if not 1 <= limit <= 1000:
        raise ValueError("History limit must be between 1 and 1000.")
    if not path.exists():
        return [] if update_id is None or all_attempts else None
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        if update_id is None:
            return [dict(row) for row in conn.execute(
                "SELECT update_id, received_at, outcome FROM requests ORDER BY received_at DESC, update_id DESC LIMIT ?",
                (limit,),
            )]
        rows = conn.execute(
            "SELECT attempt_id, payload FROM requests WHERE update_id=? ORDER BY received_at DESC LIMIT ?",
            (update_id, limit if all_attempts else 1),
        ).fetchall()
        if rows and key is None:
            raise ValueError("The Digest state key is required to read a request.")
        entries = [decrypt_json(key, f"local/telegram-history/{update_id}/{row['attempt_id']}", row["payload"])
                   for row in rows]
        return entries if all_attempts else next(iter(entries), None)


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect local Digest Telegram history.")
    parser.add_argument("update_id", type=int, nargs="?")
    parser.add_argument("--limit", type=int, default=20)
    args = parser.parse_args()
    if not 1 <= args.limit <= 1000:
        parser.error("--limit must be between 1 and 1000")
    cursor = Path(os.environ.get("DIGEST_TELEGRAM_CURSOR", "/var/lib/digest/offset"))
    path = cursor.with_name(FILENAME)
    key = None
    if args.update_id is not None and path.exists():
        try:
            key = open_state(store_from_env(False), os.environ["DIGEST_PASSPHRASE"]).key
        except Exception:
            raise SystemExit("Could not unlock Digest state to read Telegram history.") from None
    try:
        result = read(path, update_id=args.update_id, key=key, limit=args.limit, all_attempts=args.update_id is not None)
    except (InvalidTag, OSError, ValueError, sqlite3.Error):
        raise SystemExit("Could not read Telegram history. Check the database and Digest state key.") from None
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
