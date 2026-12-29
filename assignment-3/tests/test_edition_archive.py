from datetime import datetime
from unittest.mock import Mock

import pytest

from digest_engine import edition_archive, semantic_search
from digest_engine.briefing_tools import CachedPost, GroupInfo, ReadGroup
from digest_engine.state import LocalStore, State


def edition(day, *posts, aliases=None):
    sources = []
    for ident, platform, title in posts:
        sources.append({"sourceId": platform, "platform": platform, "items": [
            {"itemId": ident, "title": title, "url": f"https://example.org/{ident}",
             "publishedAt": f"2026-12-{day:02}T06:00:00Z"},
        ]})
    return {"builtAt": f"2026-12-{day:02}T12:00:00Z", "itemAliases": aliases or {},
            "groups": [{"groupId": "avb", "sources": sources}]}


def test_archive_retains_older_editions_and_resolves_edits(tmp_path):
    state = State(LocalStore(tmp_path / "git"), bytes(32))
    path = tmp_path / edition_archive.FILENAME
    old_path = "editions/2026-12-25.json.enc"
    state.write_json(old_path, edition(25, ("old", "x", "LLM"), ("gone", "x", "Earlier post")))
    assert edition_archive.sync(state, path) == 1
    state.store.delete(old_path, "", "")
    latest = edition(26, ("new", "x", "Updated LLM"), ("video", "youtube", "Video"), aliases={"old": "new"})
    state.write_json("editions/latest.json.enc", latest)
    state.write_json("editions/2026-12-26.json.enc", latest)
    assert edition_archive.sync(state, path) == 1
    assert edition_archive.sync(state, path) == 0
    group = GroupInfo(id="avb", name="AVB")
    assert [p.id for p in edition_archive.read(path, group, ReadGroup(group_id="avb", platforms=["x"])).posts] == ["new"]
    query = ReadGroup(group_id="avb", platforms=["x"], since=datetime.fromisoformat("2026-12-25T00:00:00+00:00"))
    assert [p.id for p in edition_archive.read(path, group, query).posts] == ["new", "gone"]
    query.until = datetime.fromisoformat("2026-12-26T00:00:00+00:00")
    assert {p.id for p in edition_archive.read(path, group, query).posts} == {"old", "gone"}
    query = ReadGroup(group_id="avb", post_ids=["old"])
    assert [p.id for p in edition_archive.read(path, group, query).posts] == ["new"]


def test_hybrid_weights_change_order_and_allow_single_paths(monkeypatch):
    lexical, vector = ["literal", "both"], ["paraphrase", "both"]
    assert semantic_search.fuse(lexical, vector, (0.5, 0.5))[0] == "both"
    assert semantic_search.fuse(lexical, vector, (0.7, 0.3))[1] == "literal"
    assert semantic_search.fuse(lexical, vector, (0.3, 0.7))[1] == "paraphrase"
    assert semantic_search.fuse(lexical, vector, (1, 0)) == lexical
    assert semantic_search.fuse(lexical, vector, (0, 1)) == vector
    monkeypatch.setenv("DIGEST_SEARCH_BM25_WEIGHT", "70")
    monkeypatch.setenv("DIGEST_SEARCH_VECTOR_WEIGHT", "30")
    assert semantic_search.weights() == (0.7, 0.3)
    monkeypatch.setenv("DIGEST_SEARCH_VECTOR_WEIGHT", "nan")
    with pytest.raises(ValueError):
        semantic_search.weights()


def test_backfill_skips_bad_snapshot_and_preserves_historical_source_membership(tmp_path):
    state = State(LocalStore(tmp_path / "git"), bytes(32))
    path = tmp_path / edition_archive.FILENAME
    state.write_json("editions/latest.json.enc", edition(27, ("x1", "x", "Latest"), ("v1", "youtube", "Video")))
    broken = edition(26, ("partial", "x", "Partial"), ("broken", "x", "Broken"))
    del broken["groups"][0]["sources"][1]["items"][0]["url"]
    state.write_json("editions/2026-12-26.json.enc", broken)
    state.write_json("editions/2026-12-25.json.enc", edition(25, ("older", "x", "Older")))
    assert edition_archive.sync(state, path) == 2
    assert edition_archive.sync(state, path) == 0
    group = GroupInfo(id="avb", name="AVB")
    current = ReadGroup(group_id="avb")
    assert [p.id for p in edition_archive.read(path, group, current, current_sources={"youtube"}).posts] == ["v1"]
    historical = ReadGroup(group_id="avb", since=datetime.fromisoformat("2026-12-25T00:00:00+00:00"))
    assert {p.id for p in edition_archive.read(path, group, historical, current_sources={"youtube"}).posts} == {
        "older", "x1", "v1",
    }


def test_vector_only_rejects_partial_index_and_bm25_ignores_stop_words(monkeypatch, tmp_path):
    posts = [CachedPost(id=f"x{i}", title="Football in London", platform="x",
                        url="https://example.org", excerpt="Sports") for i in range(2)]
    assert semantic_search._bm25(posts, "quantum computing in medicine") == []
    monkeypatch.setenv("DIGEST_SEARCH_BM25_WEIGHT", "0")
    monkeypatch.setenv("DIGEST_SEARCH_VECTOR_WEIGHT", "1")
    monkeypatch.setattr(semantic_search, "_vector", Mock(return_value=([], 1)))
    with pytest.raises(edition_archive.BriefingToolError, match="1/2 posts ready"):
        semantic_search.search(tmp_path / "test.db", posts, "Topic")


def test_archived_post_embedding_and_search(monkeypatch, tmp_path):
    monkeypatch.setenv("DIGEST_SEARCH_BM25_WEIGHT", "0.5")
    monkeypatch.setenv("DIGEST_SEARCH_VECTOR_WEIGHT", "0.5")
    match = [1.0] + [0.0] * 383
    unrelated = [0.0, 1.0] + [0.0] * 382
    model = Mock()
    model.passage_embed.side_effect = lambda texts, **_: [
        unrelated if text == "Football" else match for text in texts
    ]
    model.query_embed.return_value = iter([match])
    monkeypatch.setattr(semantic_search, "_encoder", Mock(return_value=model))
    state = State(LocalStore(tmp_path / "git"), bytes(32))
    state.write_json("editions/latest.json.enc", edition(
        26, ("literal", "x", "LLM release"), ("paraphrase", "x", "New language model"), ("sports", "x", "Football"),
    ))
    path = tmp_path / edition_archive.FILENAME
    assert edition_archive.sync(state, path) == 1
    assert semantic_search.fill_embeddings(path) == 3
    assert semantic_search.fill_embeddings(path) == 0
    group = GroupInfo(id="avb", name="AVB")
    posts = edition_archive.read(path, group, ReadGroup(group_id="avb")).posts
    result, info = semantic_search.search(path, posts, "LLM")
    assert [post.id for post in result] == ["literal", "paraphrase"]
    assert info["vector_coverage"] == 3
    assert semantic_search._bm25([CachedPost(id="x", title="Football", platform="x", url="https://example.org",
                                             excerpt="Sports")], "LLM") == []


def test_latest_ungrouped_uses_current_sources_and_history_uses_published_membership(tmp_path):
    state = State(LocalStore(tmp_path / "git"), bytes(32))
    path = tmp_path / edition_archive.FILENAME
    earlier = edition(25, ("earlier", "x", "Originally ungrouped"))
    earlier["groups"][0]["groupId"] = "ungrouped"
    state.write_json("editions/2026-12-25.json.enc", earlier)
    state.write_json("editions/latest.json.enc", edition(27, ("tweet", "x", "Moved source"),
                                                        ("video", "youtube", "Still grouped")))
    assert edition_archive.sync(state, path) == 2
    group = GroupInfo(id="ungrouped", name="Ungrouped")
    query = ReadGroup(group_id=group.id)
    current = edition_archive.read(path, group, query, current_sources={"x"})
    assert [post.id for post in current.posts] == ["tweet"]
    indexed = query.model_copy(update={"post_ids": ["tweet", "video"]})
    assert [post.id for post in edition_archive.read(path, group, indexed, current_sources={"x"}).posts] == ["tweet"]
    historical = edition_archive.read(path, group, query.model_copy(update={
        "since": datetime.fromisoformat("2026-12-25T00:00:00+00:00"),
    }))
    assert [post.id for post in historical.posts] == ["earlier"]


def test_account_archive_scope_filters_source_across_edition_buckets(tmp_path):
    state = State(LocalStore(tmp_path / "git"), bytes(32))
    path = tmp_path / edition_archive.FILENAME
    state.write_json("editions/2026-12-25.json.enc", edition(25, ("one", "x", "Old post")))
    latest = edition(27, ("two", "x", "New post"), ("other", "youtube", "Other source"))
    latest["groups"][0]["groupId"] = "ungrouped"
    state.write_json("editions/latest.json.enc", latest)
    assert edition_archive.sync(state, path) == 2
    group = GroupInfo(id="x-source-x", name="@example")
    query = ReadGroup(group_id=group.id)
    assert [post.id for post in edition_archive.read(path, group, query, current_sources={"x"}).posts] == ["two"]
    historical = query.model_copy(update={"since": datetime.fromisoformat("2026-12-25T00:00:00+00:00")})
    fetched = edition_archive.read(path, group, historical, current_sources={"x"})
    assert [post.id for post in fetched.posts] == ["two", "one"]
