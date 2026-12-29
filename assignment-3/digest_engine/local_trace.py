"""Serve the latest Telegram trace encrypted for the local Digest extension."""
from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Thread

from .crypto import decrypt_json, encrypt_json

PORT = 18791
PATH = "/telegram/trace"
AAD = "local/telegram-trace.json.enc"
MAX_TRACE_BYTES = 2_700_000
LATEST_TRACE = "latest-trace.json.enc"


def write_trace(path: Path, key: bytes, events: list[dict]) -> None:
    payload = encrypt_json(key, AAD, events)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as pending:
        try:
            pending.write(payload)
            pending.close()
            os.replace(pending.name, path)
        finally:
            Path(pending.name).unlink(missing_ok=True)


def migrate_trace(path: Path, key: bytes) -> None:
    legacy = path.with_suffix("")
    pending = legacy.with_suffix(".tmp")
    if not path.exists():
        candidate = legacy if legacy.exists() else pending
        if not candidate.exists():
            return
        events = json.loads(candidate.read_text(encoding="utf-8"))
        if not isinstance(events, list):
            raise ValueError("Invalid legacy trace.")
        write_trace(path, key, events)
    legacy.unlink(missing_ok=True)
    pending.unlink(missing_ok=True)


def start_trace_server(trace_file: Path, *, host: str = "127.0.0.1", port: int = PORT) -> ThreadingHTTPServer:
    class TraceHandler(BaseHTTPRequestHandler):
        def setup(self) -> None:
            self.request.settimeout(5)
            super().setup()

        def log_message(self, *args) -> None:
            pass

        def do_GET(self) -> None:
            if (self.path != PATH or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
                    or self.headers.get("X-Digest-Trace") != "1"):
                self.send_error(404)
                return
            try:
                with trace_file.open("rb") as handle:
                    data = handle.read(MAX_TRACE_BYTES + 1)
            except FileNotFoundError:
                self.send_error(404)
                return
            except OSError:
                self.send_error(503)
                return
            if len(data) > MAX_TRACE_BYTES:
                self.send_error(413)
                return
            if not data.startswith(b'{"v":1,"alg":"AES-256-GCM",'):
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer((host, port), TraceHandler)
    Thread(target=server.serve_forever, name="digest-trace", daemon=True).start()
    return server


def main() -> None:
    from .state import open_state, store_from_env

    cursor = Path(os.environ.get("DIGEST_TELEGRAM_CURSOR", "/var/lib/digest/offset"))
    path = cursor.with_name(LATEST_TRACE)
    if not path.exists():
        print("No briefing trace yet. Run /digest AVB first.")
        return
    state = open_state(store_from_env(False), os.environ["DIGEST_PASSPHRASE"])
    print(json.dumps(decrypt_json(state.key, AAD, path.read_bytes()), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
