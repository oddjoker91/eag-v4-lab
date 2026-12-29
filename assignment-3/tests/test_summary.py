from copy import deepcopy
import json
from unittest.mock import Mock

import pytest

from digest_engine import build, summary
from digest_engine.db import DB


@pytest.mark.parametrize("chosen", [["one"], ["one", "three"]])
def test_summary_uses_exact_selection_and_carries_tool_results_in_each_query(tmp_path, monkeypatch, chosen):
    edition = {
        "builtAt": "2026-12-25T17:00:00Z",
        "groups": [{"sources": [{"sourceId": "channel", "title": "Channel", "items": [
            {"itemId": tag, "title": tag.title(), "url": f"https://example.com/{tag}"}
            for tag in ("one", "two", "three")
        ]}]}],
    }
    state = Mock()
    state.read_json.side_effect = {"editions/latest.json.enc": edition}.get
    queries = []

    def respond(kind, key, instruction, payload, schema, fake):
        queries.append(json.loads(payload))
        return fake

    client = Mock(model="test-model", call=Mock(side_effect=respond))
    db = DB(tmp_path / "digest.db")
    db.add_item({"itemId": "one", "sourceId": "channel", "url": "https://example.com/one",
                 "title": "One", "text": "Context from the saved post."}, 0)
    result = {"steps": []}
    try:
        summary.generate(state, db, client, {"edition": edition["builtAt"], "ids": chosen}, result)
    finally:
        db.close()
    assert [source["id"] for source in result["sources"]] == chosen
    assert [step["tool"] for step in result["steps"]] == list(summary.TOOLS)
    assert result["steps"][1]["result"][0]["excerpt"] == "Context from the saved post."
    assert len(queries) == 4
    assert [len(query["history"]) for query in queries[:3]] == [1, 3, 5]
    assert [entry["toolResult"] for entry in queries[3] if "toolResult" in entry] == result["steps"]
    assert state.write_json.call_count == 3


def test_summary_workflow_keeps_edition_and_skips_all_collection(tmp_path, monkeypatch):
    monkeypatch.setenv("DIGEST_PASSPHRASE", "test")
    monkeypatch.setenv("DIGEST_DB_PATH", str(tmp_path / "digest.db"))
    monkeypatch.setenv("LLM_FAKE", "1")
    at = "2026-12-25T18:00:00.000Z"
    old = "2026-12-25T17:00:00Z"
    docs = {
        "summary-requests/20261225180000000.json.enc": {"edition": old, "at": at, "ids": ["one"]},
        "settings.json.enc": {"aiEnabled": True},
        "editions/latest.json.enc": {"builtAt": old, "groups": [{"sources": [{"sourceId": "s", "items": [
            {"itemId": "one", "title": "One", "url": "https://example.com/one"}
        ]}]}]},
    }
    writes = {}

    def write(path, doc, _):
        writes[path] = deepcopy(doc)

    state = Mock(read_json=Mock(side_effect=docs.get), write_json=Mock(side_effect=write))
    state.store.get.return_value = None
    monkeypatch.setattr(build, "store_from_env", Mock())
    monkeypatch.setattr(build, "open_state", Mock(return_value=state))
    fetch = Mock(side_effect=AssertionError("Summary requested collection"))
    monkeypatch.setattr(build, "_build", fetch)
    result = build.run("summary", dry_run=True, request_at=at)
    assert result.status == "done"
    assert result.items == 1
    fetch.assert_not_called()
    assert set(writes) == {"meta/ai-summary.json.enc"}
    assert writes["meta/ai-summary.json.enc"]["state"] == "done"

    docs["settings.json.enc"]["aiEnabled"] = False
    assert build.run("summary", dry_run=True, request_at=at).status == "failed"
    assert writes["meta/ai-summary.json.enc"]["error"] == "Turn on AI Summary in Digest first."
    fetch.assert_not_called()


def test_group_synopsis_covers_all_current_members_instead_of_the_visible_subset(tmp_path):
    built_at = "2026-12-25T17:00:00Z"

    def source(name, *post_ids):
        return {"sourceId": name, "title": name, "items": [
            {"itemId": item_id, "title": item_id, "url": f"https://example.com/{item_id}"}
            for item_id in post_ids
        ]}

    docs = {
        "editions/latest.json.enc": {
            "builtAt": built_at,
            "groups": [
                {"sources": [source("x", "first", "hidden")]},
                {"sources": [source("youtube", "video"), source("outside", "unrelated")]},
            ],
        },
        "groups/research.json.enc": {"sourceIds": ["x", "youtube"]},
    }
    state = Mock(read_json=Mock(side_effect=docs.get))
    client = Mock(model="test-model", call=Mock(side_effect=lambda *args: args[-1]))
    db = DB(tmp_path / "digest.db")
    result = {"steps": []}
    try:
        summary.generate(state, db, client, {"edition": built_at, "scope": "group/research", "ids": ["first"]}, result)
    finally:
        db.close()

    assert [source["id"] for source in result["sources"]] == ["first", "hidden", "video"]
    assert {source["source"] for source in result["steps"][-1]["result"]} == {"x", "youtube"}
    assert "headlines" not in result
    assert client.call.call_args.args[-2] is summary.GroupSynopsis
    assert "across the whole group" in client.call.call_args.args[2]


def test_each_summary_has_its_own_saved_result_and_keeps_the_previous_one(tmp_path, monkeypatch):
    monkeypatch.setenv("DIGEST_PASSPHRASE", "test")
    monkeypatch.setenv("DIGEST_DB_PATH", str(tmp_path / "digest.db"))
    monkeypatch.setenv("LLM_FAKE", "1")
    at = "2026-12-25T18:00:00.000Z"
    built = "2026-12-25T17:00:00Z"
    latest = "meta/ai-summary.json.enc"
    docs = {
        "summary-requests/20261225180000000.json.enc": {
            "edition": built, "at": at, "ids": ["x-1"], "scope": "source/x",
        },
        "settings.json.enc": {"aiEnabled": True},
        "editions/latest.json.enc": {"builtAt": built, "groups": [{"sources": [{"sourceId": "x", "items": [
            {"itemId": "x-1", "title": "Source post", "url": "https://example.com/x"},
        ]}]}]},
        latest: {"state": "done", "scope": "group/avb", "summary": "Previous synopsis"},
    }

    def write(path, doc, _):
        docs[path] = deepcopy(doc)

    state = Mock(read_json=Mock(side_effect=docs.get), write_json=Mock(side_effect=write))
    state.store.get.return_value = None
    monkeypatch.setattr(build, "store_from_env", Mock())
    monkeypatch.setattr(build, "open_state", Mock(return_value=state))
    assert build.run("summary", dry_run=True, request_at=at).status == "done"
    assert docs["meta/ai-summaries/group/avb.json.enc"]["summary"] == "Previous synopsis"
    assert [post["id"] for post in docs["meta/ai-summaries/source/x.json.enc"]["sources"]] == ["x-1"]
    assert docs[latest] == docs["meta/ai-summaries/source/x.json.enc"]
