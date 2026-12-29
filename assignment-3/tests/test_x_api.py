from datetime import datetime, timezone
from unittest.mock import Mock

import pytest

from digest_engine.db import DB
from digest_engine.fetch import x_api


SOURCE = {"id": "profile", "platform": "x", "handle": "example"}
NOW = datetime(2026, 12, 25, 16, 0, tzinfo=timezone.utc)


def post(identifier):
    return {"id": str(identifier), "created_at": "2026-12-25T15:00:00Z", "text": "A public post"}


def response(ids, more=False):
    return Mock(status_code=200, json=Mock(return_value={
        "data": [post(identifier) for identifier in ids],
        "meta": {"result_count": len(ids), **({"next_token": "more"} if more else {})},
    }))


def test_connection_reserves_at_most_ten_posts_and_releases_unused_reads(monkeypatch):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    state = Mock()
    state.read_json.return_value = {"month": "2026-12", "posts": 30}

    def search(url, *, params, **kwargs):
        assert state.write_json.call_args.args[1]["posts"] == 40
        assert params["max_results"] == 10
        assert params["query"] == "from:example -is:retweet -is:reply"
        return response([45, 44])

    monkeypatch.setattr(x_api.requests, "get", search)
    assert x_api.test_connection(state, "test-token", [SOURCE]) == 2
    assert state.write_json.call_args.args[1]["posts"] == 32
    assert state.write_json.call_args.args[1]["requests"] == 1
    assert state.write_json.call_args.args[1]["returned"] == 2
    assert state.write_json.call_args.args[1]["partialHistory"] is True


def test_request_is_blocked_when_fewer_than_ten_reads_remain(monkeypatch):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    network = Mock()
    monkeypatch.setattr(x_api.requests, "get", network)
    state = Mock()
    state.read_json.return_value = {"month": "2026-12", "posts": 1491}
    with pytest.raises(ValueError, match="too small"):
        x_api.test_connection(state, "test-token", [SOURCE])
    network.assert_not_called()
    state.write_json.assert_not_called()


def test_resumes_a_budget_limited_search_without_rereading_the_newest_page(tmp_path, monkeypatch):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    monkeypatch.setattr(x_api, "RUN_POST_LIMIT", 10)
    state = Mock()
    state.read_json.return_value = None
    network = Mock(side_effect=[response(list(range(20, 10, -1)), more=True), response([10, 9])])
    monkeypatch.setattr(x_api.requests, "get", network)
    db = DB(tmp_path / "digest.db")
    try:
        first, status, progress = x_api.fetch_x(state, db, "test-token", [SOURCE], None)
        assert len(first) == 10
        assert status["postsThisMonth"] == 10
        key = ("profile", "example")
        assert progress[key]["before"] == "11"
        db.save_x_sync(*key, progress[key])
        state.read_json.return_value = {"month": "2026-12", "posts": 10, "requests": 1, "returned": 10}
        later, status, progress = x_api.fetch_x(state, db, "test-token", [SOURCE], None)
        assert len(later) == 2
        params = network.call_args.kwargs["params"]
        assert params["until_id"] == "11"
        assert "end_time" not in params
        assert status["postsThisMonth"] == 12
        assert state.write_json.call_args.args[1]["requests"] == 2
        assert state.write_json.call_args.args[1]["returned"] == 12
        assert "through" in progress[key] and "before" not in progress[key]
    finally:
        db.close()


@pytest.mark.parametrize("status_code, reads_other_profile", [(400, True), (401, False), (402, False), (403, False), (429, False)])
def test_rejected_profile_does_not_stop_other_profiles(tmp_path, monkeypatch, status_code, reads_other_profile):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    state = Mock()
    state.read_json.return_value = None
    network = Mock(side_effect=[Mock(status_code=status_code), response([45])])
    monkeypatch.setattr(x_api.requests, "get", network)
    other = {**SOURCE, "id": "other", "handle": "other"}
    db = DB(tmp_path / "digest.db")
    try:
        items, status, progress = x_api.fetch_x(state, db, "test-token", [SOURCE, other], None)
    finally:
        db.close()
    assert ("profile", "example") not in progress
    assert network.call_count == (2 if reads_other_profile else 1)
    if reads_other_profile:
        assert [item["sourceId"] for item in items] == ["other"]
        assert ("other", "other") in progress
        assert status["rejectedProfiles"] == ["example"]
        assert "Cached posts kept" in status["message"]
    else:
        assert not items and not progress
        assert status["rejectedProfiles"] == []


def test_recent_search_respects_shorter_setting_and_can_expand_it(tmp_path, monkeypatch):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    state = Mock()
    state.read_json.return_value = None
    search = Mock(return_value=response([]))
    monkeypatch.setattr(x_api.requests, "get", search)
    db = DB(tmp_path / "digest.db")
    try:
        _, _, scans = x_api.fetch_x(state, db, "test-token", [SOURCE], NOW, lookback={"profile": 1})
        assert search.call_args.kwargs["params"]["start_time"] == "2026-12-24T15:59:30Z"
        db.save_x_sync("profile", "example", scans["profile", "example"])
        x_api.fetch_x(state, db, "test-token", [SOURCE], NOW, lookback={"profile": 14})
        assert search.call_args.kwargs["params"]["start_time"] == "2026-12-18T16:01:00Z"
    finally:
        db.close()


@pytest.mark.parametrize("amount, previous, expected", [(0, 0, 0), (0.55, 110, 0), (10, 1991, 0), (10, 1990, 1)])
def test_digest_monthly_limit_blocks_paid_reads_when_budget_is_exhausted(tmp_path, monkeypatch, amount, previous, expected):
    monkeypatch.setattr(x_api, "_utc", lambda: NOW)
    state = Mock()
    state.read_json.return_value = {"month": "2026-12", "posts": previous, "requests": 0, "returned": 0}
    network = Mock(return_value=response([]))
    monkeypatch.setattr(x_api.requests, "get", network)
    db = DB(tmp_path / "digest.db")
    try:
        _, status, _ = x_api.fetch_x(state, db, "test-token", [SOURCE], None,
                                   post_limit=x_api.monthly_post_limit(amount))
    finally:
        db.close()
    assert network.call_count == expected
    if expected:
        assert network.call_args.kwargs["params"]["max_results"] == 10
    else:
        assert "Showing saved posts" in status["message"]
