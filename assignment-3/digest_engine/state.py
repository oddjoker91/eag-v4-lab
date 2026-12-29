"""State repo access: GitHub Contents API, or a local folder for dry-runs."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path
from typing import Any, Protocol

import requests

from . import crypto

API = "https://api.github.com"


class StateStore(Protocol):
    def list_dir(self, path: str) -> list[dict[str, Any]]: ...
    def get(self, path: str) -> tuple[bytes, str] | None: ...
    def put(self, path: str, content: bytes, message: str, sha: str | None = None) -> str: ...
    def delete(self, path: str, sha: str, message: str) -> None: ...


class GitHubStore:
    """Minimal Contents API client. list_dir entries: {name, path, type, sha}."""

    def __init__(self, repo: str, token: str, session: requests.Session | None = None) -> None:
        self.repo = repo
        self.s = session or requests.Session()
        self.s.headers.update({
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "digest-engine",
        })

    def _url(self, path: str) -> str:
        return f"{API}/repos/{self.repo}/contents/{path.strip('/')}"

    def list_dir(self, path: str) -> list[dict[str, Any]]:
        r = self.s.get(self._url(path), timeout=30)
        if r.status_code == 404:
            return []
        r.raise_for_status()
        data = r.json()
        if not isinstance(data, list):
            return []
        return [{"name": d["name"], "path": d["path"], "type": d["type"], "sha": d["sha"]} for d in data]

    def get(self, path: str) -> tuple[bytes, str] | None:
        r = self.s.get(self._url(path), timeout=30)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        d = r.json()
        if d.get("content") and d.get("encoding") == "base64":
            return base64.b64decode(d["content"]), d["sha"]
        raw = self.s.get(self._url(path), headers={"Accept": "application/vnd.github.raw+json"}, timeout=60)
        raw.raise_for_status()
        return raw.content, d["sha"]

    def put(self, path: str, content: bytes, message: str, sha: str | None = None) -> str:
        for attempt in range(2):
            body: dict[str, Any] = {"message": message, "content": base64.b64encode(content).decode()}
            if sha:
                body["sha"] = sha
            r = self.s.put(self._url(path), json=body, timeout=60)
            if r.status_code in (409, 422) and attempt == 0:
                cur = self.get(path)
                sha = cur[1] if cur else None
                continue
            r.raise_for_status()
            return str(r.json()["content"]["sha"])
        raise RuntimeError(f"put failed: {path}")

    def delete(self, path: str, sha: str, message: str) -> None:
        r = self.s.delete(self._url(path), json={"message": message, "sha": sha}, timeout=30)
        if r.status_code != 404:
            r.raise_for_status()


class LocalStore:
    """Folder-backed store; sha is a content hash."""

    def __init__(self, root: str | Path) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _sha(b: bytes) -> str:
        import hashlib
        return hashlib.sha1(b).hexdigest()

    def list_dir(self, path: str) -> list[dict[str, Any]]:
        p = self.root / path
        if not p.is_dir():
            return []
        out = []
        for c in sorted(p.iterdir()):
            rel = c.relative_to(self.root).as_posix()
            out.append({"name": c.name, "path": rel, "type": "dir" if c.is_dir() else "file",
                        "sha": "" if c.is_dir() else self._sha(c.read_bytes())})
        return out

    def get(self, path: str) -> tuple[bytes, str] | None:
        p = self.root / path
        if not p.is_file():
            return None
        b = p.read_bytes()
        return b, self._sha(b)

    def put(self, path: str, content: bytes, message: str, sha: str | None = None) -> str:
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
        return self._sha(content)

    def delete(self, path: str, sha: str, message: str) -> None:
        p = self.root / path
        if p.exists():
            p.unlink()


class State:
    """Encrypted document helpers on top of a store."""

    def __init__(self, store: StateStore, key: bytes) -> None:
        self.store = store
        self.key = key

    def read_json(self, path: str) -> Any | None:
        got = self.store.get(path)
        if got is None:
            return None
        if path.endswith(".enc"):
            return crypto.decrypt_json(self.key, path, got[0])
        return json.loads(got[0])

    def write_json(self, path: str, doc: Any, message: str | None = None) -> None:
        if path.endswith(".enc"):
            data = crypto.encrypt_json(self.key, path, doc).encode()
        else:
            data = json.dumps(doc, ensure_ascii=False, indent=1).encode()
        cur = self.store.get(path)
        self.store.put(path, data, message or f"engine: update {path}", cur[1] if cur else None)

    def read_dir_docs(self, path: str) -> list[tuple[str, Any]]:
        out = []
        for e in self.store.list_dir(path):
            if e["type"] == "file" and e["name"].endswith(".json.enc"):
                try:
                    out.append((e["path"], self.read_json(e["path"])))
                except Exception:  # noqa: BLE001 - one bad file must not break the run
                    continue
        return out


def store_from_env(dry_run: bool) -> StateStore:
    if dry_run:
        return LocalStore(os.environ.get("LOCAL_STATE_DIR", "./local-state"))
    return GitHubStore(os.environ["STATE_REPO"], os.environ["STATE_TOKEN"])


def open_state(store: StateStore, passphrase: str) -> State:
    got = store.get("kdf.json")
    if got is None:
        raise RuntimeError("kdf.json missing in state repo")
    key = crypto.key_from_kdf_doc(passphrase, json.loads(got[0]))
    st = State(store, key)
    check = st.read_json("meta/check.enc")
    if not check or check.get("ok") is not True:
        raise RuntimeError("passphrase check failed")
    return st
