from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest

from digest_engine import build
from digest_engine.db import DB


def test_manual_refresh_rebuilds_the_seven_day_window_from_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_FAKE", "1")
    end = datetime(2026, 12, 25, 16, 48, 42, tzinfo=timezone.utc)
    start = end - timedelta(days=7)
    source = {"id": "channel", "title": "Channel", "platform": "youtube"}
    social = {"id": "profile", "title": "Profile", "platform": "x"}
    group = {"id": "group", "name": "Group", "sourceIds": ["channel", "profile"],
             "settings": {"frequency": "weekly"}}
    other_group = {"id": "other", "name": "Other", "sourceIds": ["channel"]}
    state = Mock()
    state.read_dir_docs.side_effect = lambda directory: (
        [("channel", source), ("profile", social)] if directory == "sources" else [("group", group), ("other", other_group)]
    )
    state.store.list_dir.return_value = []
    db = DB(tmp_path / "digest.db")

    def item(name, published, source_id="channel"):
        return {"itemId": name, "sourceId": source_id, "url": f"https://example.com/{name}",
                "title": name, "text": "", "publishedAt": published.isoformat()}

    cached = [item(f"old-edition-{i}", start + timedelta(hours=i)) for i in range(35)]
    cached.append(item("cached-x", end - timedelta(days=4), "profile"))
    expired = item("expired", start - timedelta(seconds=1))
    for post in [*cached, expired]:
        db.add_item(post, 0)
    db.mark_edition([post["itemId"] for post in cached], "2026-12-23")
    fetched = [item("at-click", end), item("after-click", end + timedelta(seconds=1))]
    monkeypatch.setitem(build.FETCHERS, "youtube", lambda *_: fetched)

    monkeypatch.setattr(db, "items_in_window", Mock(wraps=db.items_in_window))
    try:
        result = build._build(state, db, {}, end + timedelta(minutes=2), "2026-12-25", end)
        edition = next(call.args[1] for call in state.write_json.call_args_list
                       if call.args[0] == "editions/latest.json.enc")
        assert edition["window"] == {"days": 7, "end": end.isoformat()}
        assert edition["ai"]["state"] == "off"
        assert not edition["top"]
        posts = [post for source in edition["groups"][0]["sources"] for post in source["items"]]
        assert {post["title"] for post in posts} == {post["title"] for post in cached} | {"at-click"}
        assert result.items == len(posts) == 37
        assert [group["groupId"] for group in edition["groups"]] == ["group", "other"]
        assert len(edition["groups"][1]["sources"][0]["items"]) == 36
        assert db.items_in_window.call_count == 2
        assert "after-click" in {post["title"] for post in db.pending_items("channel", "2026-12-25")}
        assert len(db.items_for_edition("2026-12-23")) == len(cached)
    finally:
        db.close()


def test_cache_upload_failure_leaves_previous_edition_and_captures_in_place(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_FAKE", "1")
    monkeypatch.setenv("DIGEST_PASSPHRASE", "test")
    monkeypatch.setenv("DIGEST_DB_PATH", str(tmp_path / "digest.db"))
    state = Mock()
    state.read_json.return_value = {}
    state.read_dir_docs.return_value = []
    monkeypatch.setattr(build, "store_from_env", Mock())
    monkeypatch.setattr(build, "open_state", lambda *_: state)
    monkeypatch.setattr(build, "ingest_captures", lambda *_: ([], [("captures/device.json.enc", "sha")]))
    release = Mock()
    release.upload.side_effect = RuntimeError("upload failed")
    monkeypatch.setattr(build, "release_from_env", lambda _: release)

    window_end = "2026-12-25T16:48:42.123Z"
    with pytest.raises(RuntimeError, match="previous edition is still available"):
        build.run("refresh", window_end=window_end)
    statuses = [call.args[1] for call in state.write_json.call_args_list if call.args[0] == "meta/run-status.json"]
    assert [status["state"] for status in statuses] == ["running", "failed"]
    assert all(status["windowEnd"] == window_end for status in statuses)
    assert not any(call.args[0].startswith("editions/") for call in state.write_json.call_args_list)
    state.store.delete.assert_not_called()


@pytest.mark.parametrize("target", ["youtube", "x-one", "group/avb"])
def test_scoped_refresh_only_pulls_requested_sources_and_keeps_other_cached_posts(tmp_path, monkeypatch, target):
    monkeypatch.setenv("LLM_FAKE", "1")
    end = datetime(2026, 12, 25, 16, 48, 42, tzinfo=timezone.utc)
    sources = [
        {"id": "youtube", "platform": "youtube"},
        {"id": "x-one", "platform": "x"},
        {"id": "x-two", "platform": "x"},
    ]
    group = {"id": "avb", "name": "AVB", "sourceIds": ["youtube", "x-one"]}
    state = Mock()
    state.read_json.side_effect = {"settings.json.enc": {}, "groups/avb.json.enc": group}.get
    state.read_dir_docs.side_effect = lambda path: (
        [(s["id"], s) for s in sources] if path == "sources" else [("avb", group)]
    )
    state.store.list_dir.return_value = []
    youtube = Mock(return_value=[])
    x = Mock(return_value=([], {"message": ""}, {}))
    collect = Mock()
    monkeypatch.setitem(build.FETCHERS, "youtube", youtube)
    monkeypatch.setattr(build, "fetch_x", x)
    monkeypatch.setattr(build, "ingest_captures", collect)
    db = DB(tmp_path / "digest.db")
    db.add_item({"itemId": "cached", "sourceId": "x-two", "url": "https://example.com/cached",
                 "title": "Cached item", "publishedAt": (end - timedelta(days=5)).isoformat()}, 0)
    db.close()
    monkeypatch.setenv("DIGEST_PASSPHRASE", "test")
    monkeypatch.setenv("DIGEST_DB_PATH", str(db.path))
    monkeypatch.setenv("GITHUB_RUN_ID", "123")
    monkeypatch.setenv("X_API_ENABLED", "manual")
    monkeypatch.setenv("X_TOKEN", "test-token")
    monkeypatch.setattr(build, "store_from_env", Mock())
    monkeypatch.setattr(build, "open_state", lambda *_: state)
    monkeypatch.setattr(build, "release_from_env", lambda _: None)

    result = build.run("refresh", window_end=end.isoformat(), source_id=target)

    assert result.items == 1
    collect.assert_not_called()
    if target == "x-one":
        youtube.assert_not_called()
    else:
        assert youtube.call_args.args[0] == sources[0]
    if target == "youtube":
        x.assert_not_called()
    else:
        assert x.call_args.args[3] == (sources[:2] if target == "group/avb" else [sources[1]])
    if target == "group/avb":
        state.write_json.assert_any_call("meta/engine-runs/123.json.enc",
                                        {"reason": "refresh", "scope": target, "name": "AVB"},
                                        "engine: record run details")


def test_manual_refresh_uses_default_and_source_override(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_FAKE", "1")
    end = datetime(2026, 12, 25, 16, 48, 42, tzinfo=timezone.utc)
    sources = [{"id": "default", "platform": "x"}, {"id": "short", "platform": "x", "lookbackDays": 3}]
    state = Mock()
    state.read_dir_docs.side_effect = lambda path: [(s["id"], s) for s in sources] if path == "sources" else []
    state.store.list_dir.return_value = []
    db = DB(tmp_path / "digest.db")
    for name, source, days in [("eight", "default", 8), ("eleven", "default", 11),
                               ("four", "short", 4), ("two", "short", 2)]:
        db.add_item({"itemId": name, "sourceId": source, "title": name, "url": f"https://example.com/{name}",
                     "publishedAt": (end - timedelta(days=days)).isoformat()}, 0)
    try:
        build._build(state, db, {"lookbackDays": 10}, end, "2026-12-25", end, source_id="short")
    finally:
        db.close()
    edition = next(call.args[1] for call in state.write_json.call_args_list
                   if call.args[0] == "editions/latest.json.enc")
    assert {item["itemId"] for source in edition["groups"][0]["sources"] for item in source["items"]} == {"eight", "two"}
    assert edition["window"]["days"] == 3


def test_x_edit_replaces_older_cached_versions_even_when_text_repeats(tmp_path, monkeypatch):
    from digest_engine.canon import item_id

    end = datetime(2026, 12, 25, 16, 48, 42, tzinfo=timezone.utc)
    published = (end - timedelta(hours=1)).isoformat()
    source = {"id": "profile", "platform": "x", "handle": "example"}
    state = Mock()
    state.read_dir_docs.side_effect = lambda path: [("profile", source)] if path == "sources" else []
    state.read_json.return_value = None
    state.store.list_dir.return_value = []
    db = DB(tmp_path / "digest.db")

    def post(version, title):
        return {"sourceId": "profile", "url": f"https://x.com/example/status/{version}", "title": title,
                "text": title, "publishedAt": published}

    original = post("11", "This is a long text that is broadly the same in the edit")
    second = post("12", original["text"])
    latest = {**post("13", original["text"] + " but updated"), "xEditHistory": ["11", "12", "13"]}
    old_ids = [item_id(original["url"]), item_id(second["url"])]
    latest_id = item_id(latest["url"])
    for item in (original, second):
        db.add_item({**item, "itemId": item_id(item["url"])}, 0)
    monkeypatch.setattr(build, "fetch_x", Mock(return_value=([latest, {**second, "xEditHistory": ["11", "12"]}], {}, {})))
    try:
        result = build._build(state, db, {"aiEnabled": False}, end, "2026-12-25", end, "token")
        assert result.items == 1
        edition = next(call.args[1] for call in state.write_json.call_args_list if call.args[0] == "editions/latest.json.enc")
        items = edition["groups"][0]["sources"][0]["items"]
        assert [item["url"] for item in items] == [latest["url"]]
        assert items[0]["text"] == latest["text"]
        assert edition["itemAliases"] == {ident: latest_id for ident in old_ids}
    finally:
        db.close()


def test_refollow_refresh_restores_cached_posts_under_current_source(tmp_path, monkeypatch):
    from digest_engine.canon import item_id

    end = datetime(2026, 12, 29, 10, 30, tzinfo=timezone.utc)
    original = {"id": "old", "platform": "x", "handle": "Example", "url": "https://x.com/Example",
                "deleted": True}
    source = {"id": "new", "platform": "x", "handle": "example", "url": "https://x.com/example"}
    group = {"id": "group", "sourceIds": ["new"]}
    state = Mock()
    state.read_dir_docs.side_effect = lambda path: (
        [("old", original), ("new", source)] if path == "sources" else [("group", group)]
    )
    state.store.list_dir.return_value = []
    db = DB(tmp_path / "digest.db")
    url = "https://x.com/example/status/123"
    post = {"itemId": item_id(url), "sourceId": "old", "url": url, "title": "Known post",
            "publishedAt": (end - timedelta(hours=1)).isoformat()}
    db.add_item(post, 0)
    progress = {"through": (end - timedelta(minutes=10)).isoformat(), "days": 7, "editHistory": True}
    db.save_x_sync("old", "example", progress)
    fresh_url = "https://x.com/example/status/124"
    fresh = {**post, "sourceId": "new", "url": fresh_url, "title": "Fresh post",
             "publishedAt": (end - timedelta(minutes=2)).isoformat()}

    def fetch_x(_state, cache, *_args, **_kwargs):
        assert cache.x_sync("new", "example") == progress
        return [fresh], {}, {}

    monkeypatch.setattr(build, "fetch_x", fetch_x)
    try:
        build._build(state, db, {}, end, "2026-12-29", end, "token", source_id="new")
        edition = next(call.args[1] for call in state.write_json.call_args_list
                       if call.args[0] == "editions/latest.json.enc")
        posts = edition["groups"][0]["sources"][0]["items"]
        assert [item["url"] for item in posts] == [fresh_url, url]
        assert db.x_sync("new", "example") == progress
    finally:
        db.close()
