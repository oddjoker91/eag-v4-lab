import json

import requests

from digest_engine.crypto import decrypt_json
from digest_engine.local_trace import AAD, PATH, start_trace_server


def test_trace_endpoint_requires_header_and_serves_ciphertext_only(tmp_path):
    trace = tmp_path / "trace.json"
    key = b"a" * 32
    server = start_trace_server(trace, key, host="127.0.0.1", port=0)
    try:
        url = f"http://127.0.0.1:{server.server_port}{PATH}"
        headers = {"X-Digest-Trace": "1"}
        assert requests.get(url, timeout=2).status_code == 404
        assert requests.get(url, headers=headers, timeout=2).status_code == 404
        events = [{"event": "request", "text": "private briefing contents"}]
        trace.write_text(json.dumps(events))
        denied = requests.get(url, headers={**headers, "Host": "example.com"}, timeout=2)
        assert denied.status_code == 404
        response = requests.get(url, headers=headers, timeout=2)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert "private briefing contents" not in response.text
        assert decrypt_json(key, AAD, response.content) == events
    finally:
        server.shutdown()
        server.server_close()
