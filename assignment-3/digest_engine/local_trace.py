"""Serve the latest Telegram trace encrypted for the local Digest extension."""
from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from .crypto import encrypt_json

PORT = 18791
PATH = "/telegram/trace"
AAD = "local/telegram-trace.json.enc"
MAX_TRACE_BYTES = 2_000_000


def start_trace_server(trace_file: Path, key: bytes, *, host: str = "0.0.0.0", port: int = PORT) -> ThreadingHTTPServer:
    class TraceHandler(BaseHTTPRequestHandler):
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
            try:
                trace = json.loads(data)
                payload = encrypt_json(key, AAD, trace).encode("utf-8")
            except (ValueError, TypeError):
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer((host, port), TraceHandler)
    Thread(target=server.serve_forever, name="digest-trace", daemon=True).start()
    return server
