import json

import requests

from digest_engine.crypto import decrypt_json
from digest_engine.local_trace import AAD, LATEST_TRACE, PATH, migrate_trace, start_trace_server, write_trace


def test_trace_endpoint_serves_the_encrypted_file(tmp_path):
    trace = tmp_path / LATEST_TRACE
    key = b"a" * 32
    server = start_trace_server(trace, port=0)
    try:
        url = f"http://127.0.0.1:{server.server_port}{PATH}"
        headers = {"X-Digest-Trace": "1"}
        assert requests.get(url, timeout=2).status_code == 404
        assert requests.get(url, headers=headers, timeout=2).status_code == 404
        events = [{"event": "request", "text": "private briefing contents"}]
        write_trace(trace, key, events)
        denied = requests.get(url, headers={**headers, "Host": "example.com"}, timeout=2)
        assert denied.status_code == 404
        response = requests.get(url, headers=headers, timeout=2)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert response.content == trace.read_bytes()
        assert "private briefing contents" not in response.text
        assert decrypt_json(key, AAD, response.content) == events
        assert trace.stat().st_mode & 0o777 == 0o600
    finally:
        server.shutdown()
        server.server_close()


def test_migrate_trace_preserves_the_last_request(tmp_path):
    legacy = tmp_path / "latest-trace.json"
    path = tmp_path / LATEST_TRACE
    events = [{"event": "request", "text": "old briefing"}]
    legacy.write_text(json.dumps(events))
    key = b"a" * 32
    migrate_trace(path, key)
    assert not legacy.exists()
    assert decrypt_json(key, AAD, path.read_bytes()) == events
    migrate_trace(path, key)
    assert decrypt_json(key, AAD, path.read_bytes()) == events
