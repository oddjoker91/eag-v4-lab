from datetime import datetime, timezone
from unittest.mock import Mock

import pytest

from digest_engine import briefing_tools as tools


def test_lookup_lists_live_groups_and_reports_unknown_names():
    state = Mock()
    state.read_dir_docs.return_value = [
        ("avb", {"id": "avb", "name": "AVB", "order": 1}),
        ("t3", {"id": "t3", "name": "T3 Code", "pinned": True}),
        ("deleted", {"id": "old", "name": "Old", "deleted": True}),
    ]
    assert [group.name for group in tools.list_digest_groups(state)] == ["T3 Code", "AVB"]
    assert tools.find_digest_group(state, tools.FindGroup(name="  t3  code ")).id == "t3"
    with pytest.raises(tools.BriefingToolError, match="/groups"):
        tools.find_digest_group(state, tools.FindGroup(name="Old"))


def test_cached_posts_keep_latest_edit_and_all_current_source_links():
    state = Mock()
    api_url = "https://x.com/avb/status/"
    items = [{"itemId": str(n), "title": f"Post {n}", "url": api_url + str(n),
              "publishedAt": "2026-12-27T07:00:00Z"} for n in range(11)]
    items.append({"itemId": "older", "url": api_url + "99", "publishedAt": "2026-12-26T07:00:00Z"})
    video = {"itemId": "video", "title": "Video", "url": "https://youtu.be/example", "seenAt": "2026-12-27T08:00:00Z"}
    source = {"sourceId": "avb-x", "platform": "x", "items": items}
    state.read_json.side_effect = {
        "groups/avb.json.enc": {"id": "avb", "name": "AVB", "sourceIds": ["avb-x", "avb-yt", "gone"]},
        "editions/latest.json.enc": {
            "builtAt": "2026-12-27T09:00:00Z", "itemAliases": {"0": "1"},
            "groups": [{"sources": [source, {"sourceId": "avb-yt", "items": [video], "platform": "youtube"},
                                    {"sourceId": "gone", "items": [dict(video, itemId="ghost")]}]},
                       {"sources": [source]}],
        },
    }.get
    state.read_dir_docs.return_value = [
        ("x", {"id": "avb-x"}), ("yt", {"id": "avb-yt"}), ("gone", {"id": "gone", "deleted": True}),
    ]
    value = tools.read_group_posts(state, tools.ReadGroup(group_id="avb", since="2026-12-27T06:00:00Z"))
    assert value.posts[0].url == video["url"]
    assert [post.url for post in value.posts[1:]] == [api_url + str(n) for n in range(1, 11)]


def test_stats_keep_limits_and_distinguish_missing_history_from_zero():
    state = Mock()
    db = Mock()
    db.spend_month.return_value = 0.03
    current_month = datetime.now(timezone.utc).strftime("%Y-%m")
    docs = {
        "meta/x-api-budget.json.enc": {"month": current_month, "posts": 218, "returned": 215, "requests": 24,
                                      "postCostUsd": 0.005},
        "meta/run-status.json": {"state": "done", "at": "2026-12-27T07:00:00Z"},
        "settings.json.enc": {"xMonthlyLimitUsd": 0},
    }
    state.read_json.side_effect = docs.get
    stats = tools.get_digest_stats(state, db)
    assert stats.refresh_status == "done"
    assert (stats.x_requests, stats.x_posts_returned, stats.x_estimated_spend_usd) == (24, 215, 1.09)
    assert stats.x_budget_usd == 0
    assert stats.ai_estimated_spend_usd == 0.03
    docs["meta/x-api-budget.json.enc"]["month"] = "2000-01"
    assert tools.get_digest_stats(state).x_estimated_spend_usd is None
    assert tools.get_digest_stats(state).ai_estimated_spend_usd is None
