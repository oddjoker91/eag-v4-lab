"""CLI: python -m digest_engine run|init-state|pairing-code."""
from __future__ import annotations

import argparse
import base64
import getpass
import json
import logging
import os
import sys
from pathlib import Path

from . import crypto


def _passphrase(from_stdin: bool) -> str:
    if from_stdin:
        p = sys.stdin.buffer.readline().decode("utf-8-sig").rstrip("\r\n")
    else:
        p = getpass.getpass("Passphrase: ")
    if len(p) < 12:
        raise SystemExit("passphrase must be at least 12 characters")
    return p


def init_state(out_dir: Path, passphrase: str) -> None:
    """Write kdf.json and meta/check.enc into out_dir (a checkout of the state repo)."""
    kdf_path = out_dir / "kdf.json"
    if kdf_path.exists():
        raise SystemExit(f"{kdf_path} already exists; refusing to overwrite")
    kdf = crypto.new_kdf_doc()
    key = crypto.key_from_kdf_doc(passphrase, kdf)
    kdf_path.parent.mkdir(parents=True, exist_ok=True)
    kdf_path.write_text(json.dumps(kdf) + "\n", encoding="utf-8")
    (out_dir / "meta").mkdir(exist_ok=True)
    (out_dir / "meta/check.enc").write_text(crypto.encrypt_json(key, "meta/check.enc", {"ok": True}), encoding="utf-8")


def pairing_code(owner: str, repo: str, engine: str) -> str:
    raw = json.dumps({"owner": owner, "repo": repo, "engine": engine}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="digest_engine")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--reason", choices=["refresh", "cron", "collect", "summary"], default="cron")
    r.add_argument("--window-end", help="ISO timestamp anchoring a manual refresh")
    r.add_argument("--source-id", help="Limit the pull to a source ID or group/<id>")
    r.add_argument("--request-at", help="ISO timestamp of the summary request")
    r.add_argument("--dry-run", action="store_true")
    i = sub.add_parser("init-state")
    i.add_argument("--dir", default=".")
    i.add_argument("--passphrase-stdin", action="store_true")
    sub.add_parser("protect-cache", help="Encrypt and verify existing GitHub release cache files")
    sub.add_parser("test-x", help="Verify recent search with a single request for up to ten posts")
    p = sub.add_parser("pairing-code")
    p.add_argument("owner")
    p.add_argument("repo", nargs="?", default="digest-state")
    p.add_argument("engine", nargs="?", default="digest-engine")
    a = ap.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    if a.cmd == "init-state":
        init_state(Path(a.dir), _passphrase(a.passphrase_stdin))
        print("wrote kdf.json and meta/check.enc")
        return 0
    if a.cmd == "pairing-code":
        print(pairing_code(a.owner, a.repo, a.engine))
        return 0

    if a.cmd == "protect-cache":
        from .db import release_from_env
        from .state import open_state, store_from_env

        state = open_state(store_from_env(False), os.environ["DIGEST_PASSPHRASE"])
        release = release_from_env(state.key)
        if release is None:
            raise SystemExit("Set ENGINE_REPO and GITHUB_TOKEN to migrate the release cache.")
        print(json.dumps({"encrypted_snapshots": release.migrate_plaintext()}))
        return 0

    if a.cmd == "test-x":
        from .fetch.x_api import monthly_post_limit, test_connection
        from .state import open_state, store_from_env

        token = os.environ.get("X_TOKEN")
        if not token:
            raise SystemExit("Set the X_TOKEN Actions secret first.")
        state = open_state(store_from_env(False), os.environ["DIGEST_PASSPHRASE"])
        sources = [value for _, value in state.read_dir_docs("sources") if isinstance(value, dict)]
        try:
            settings = state.read_json("settings.json.enc") or {}
            count = test_connection(state, token, sources, post_limit=monthly_post_limit(settings.get("xMonthlyLimitUsd")))
        except (ValueError, KeyError) as error:
            raise SystemExit(str(error)) from None
        print(json.dumps({"status": "connected", "posts": count}))
        return 0

    from .build import run
    if a.dry_run:
        os.environ.setdefault("LLM_FAKE", "1")
        os.environ.setdefault("LOCAL_STATE_DIR", "./local-state")
    res = run(a.reason, a.dry_run, a.window_end, a.request_at, a.source_id)
    print(json.dumps({"status": res.status, "date": res.date, "items": res.items,
                      "costUsd": round(res.cost, 6), "errors": res.errors[:20]}))
    return 1 if res.status == "failed" else 0


if __name__ == "__main__":
    raise SystemExit(main())
