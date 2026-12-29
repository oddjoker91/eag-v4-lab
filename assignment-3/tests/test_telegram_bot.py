import json
from contextlib import closing
from datetime import datetime
from pathlib import Path
from threading import Event
from unittest.mock import Mock

import pytest
from cryptography.exceptions import InvalidTag

from digest_engine import briefing_agent, telegram_bot, telegram_history
from digest_engine.briefing_tools import CachedPost, GroupInfo, GroupPosts
from digest_engine.crypto import decrypt_json
from digest_engine.db import DB
from digest_engine.llm import TemporaryProviderError


@pytest.fixture
def digest_state():
    state = Mock()
    group = {"id": "avb", "name": "AVB", "sourceIds": ["x", "yt"]}
    state.read_dir_docs.side_effect = {
        "groups": [("avb", group)],
        "sources": [("x", {"id": "x"}), ("yt", {"id": "yt"})],
    }.get
    state.read_json.side_effect = {
        "groups/avb.json.enc": group,
        "editions/latest.json.enc": {
            "builtAt": "2026-12-27T06:30:00Z",
            "groups": [{"sources": [
                {"sourceId": "x", "platform": "x", "items": [
                    {"itemId": "x1", "title": "X update", "url": "https://x.com/avb/status/1"},
                    {"itemId": "x2", "title": "Another X update", "url": "https://x.com/avb/status/2"},
                ]},
                {"sourceId": "yt", "platform": "youtube", "items": [
                    {"itemId": "v1", "title": "Video", "url": "https://youtu.be/example"},
                ]},
            ]}],
        },
    }.get
    return state


@pytest.mark.parametrize("x_only", [False, True])
def test_plain_language_request_uses_cached_group_and_all_source_links(x_only, digest_state):
    state = digest_state
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], platforms=["x"] if x_only else [],
                                 cite_sources=x_only),
        *([briefing_agent.InvalidModelResponse("Invalid summary")] if x_only else []),
        briefing_agent.Draft(
            tool="send_group_briefing", headline="Inside Qwen", synopsis="AVB explains a model feature.",
            topics=[briefing_agent.Topic(title="How models work", posts=[1, 1, 999])],
            citations=[1, 999] if x_only else [],
        ),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    trace = Mock()
    progress = Mock()
    request = "Summarize AVB X posts and cite them" if x_only else "From Digest get me the latest updates from AVB"
    briefing_agent.run_briefing(state, llm, request, "Asia/Kolkata", send, trace=trace, progress=progress)
    send.assert_called_once()
    reply, index = send.call_args.args
    assert reply.heading == "AVB · Inside Qwen"
    assert "12:00 PM IST" in reply.body
    assert [link.kind for link in reply.links] == (["X"] if x_only else ["YouTube"])
    assert index.group == "AVB"
    assert index.sections[0].topic == "How models work"
    assert [link.url for link in index.sections[0].links] == ["https://x.com/avb/status/1"]
    assert any(call.args[0].get("tool") == "read_group_posts" and call.args[0].get("result", {}).get("posts")
               for call in trace.call_args_list)
    prompts = [json.loads(call.args[3])["history"] for call in llm.call.call_args_list]
    assert prompts[1][:2] == prompts[0]
    assert prompts[-1][-1] == {
        "tool": "send_group_briefing", "result": {"status": "sent", "message_ids": [41, 42]},
    }

    updates = [call.args[0] for call in progress.call_args_list]
    assert updates[0].startswith("Step 1/… · Finding")
    assert updates[1].startswith("Step 2/… · Interpreting")
    assert updates[2].startswith("Step 2.1/6 · What I’ll do")
    assert updates[3].startswith("Step 3/6 · Reading cached")
    assert updates[-1] == "Step 6/6 · Briefing complete"
    tool_result = next(call.args[0] for call in trace.call_args_list
                       if call.args[0].get("tool") == "read_group_posts" and call.args[0]["event"] == "tool_result")
    if x_only:
        assert [post["platform"] for post in tool_result["result"]["posts"]] == ["x", "x"]
        assert len(prompts) == 4
        assert "/youtu" not in reply.model_dump_json()


def test_topic_follow_up_uses_only_saved_ids_and_retries_503(monkeypatch, digest_state):
    monkeypatch.setattr(briefing_agent, "sleep", Mock())
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        TemporaryProviderError("AI provider returned HTTP 503."),
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], platforms=["x"], topic="model updates"),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="A model feature was released."),
        briefing_agent.Receipt(status="sent"),
    ]
    trace = Mock()
    send = Mock(return_value=[51, 52])
    briefing_agent.run_briefing(
        digest_state, llm, "Summarize the tweets under Model Updates", "UTC", send, trace=trace,
        reply_context={"group_id": "avb", "topics": {"Model Updates": ["x2", "v1"]}},
    )
    index = send.call_args.args[1]
    assert index.sections[0].post_ids == ["x2"]
    events = [call.args[0] for call in trace.call_args_list]
    assert [entry["event"] for entry in events].count("model_retry") == 1
    assert any(entry["event"] == "plan" and "model updates" in entry["steps"][0] for entry in events)
    assert events[-1]["event"] == "briefing_complete"
    history = json.loads(llm.call.call_args_list[2].args[3])["history"]
    assert history[-1]["result"]["posts"][0]["number"] == 1
    assert len(history[-1]["result"]["posts"]) == 1


def test_unknown_reply_topic_does_not_send_whole_group(digest_state):
    llm = Mock(model="test", provider="gemini")
    llm.call.return_value = briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], topic="Unknown",
                                                      use_source_index=True)
    send = Mock()
    with pytest.raises(briefing_agent.BriefingToolError, match="couldn't match that topic"):
        briefing_agent.run_briefing(digest_state, llm, "Summarize Unknown", "UTC", send,
                                    reply_context={"group_id": "avb", "topics": {"Models": ["x1"]}})
    send.assert_not_called()
    assert llm.call.call_count == 1


def test_invalid_summary_retries_five_distinct_ways(digest_state):
    llm = Mock(model="test", provider="gemini")
    invalid = briefing_agent.InvalidModelResponse("Invalid summary")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"]),
        *([invalid] * 5),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Recovered summary."),
        briefing_agent.Receipt(status="sent"),
    ]
    progress = Mock()
    send = Mock(return_value=[7, 8])
    briefing_agent.run_briefing(digest_state, llm, "Summarize AVB", "UTC", send, progress=progress)
    retries = [call.args[0] for call in progress.call_args_list if "Retry-" in call.args[0]]
    assert [line.split(" · ", 2)[:2] for line in retries] == [
        [f"Step 4.{n}/6", f"Retry-{n}"] for n in range(1, 6)
    ]
    draft_prompts = [call.args[3] for call in llm.call.call_args_list if call.args[4] is briefing_agent.Draft]
    assert len(set(draft_prompts)) == 6
    send.assert_called_once()


def test_large_briefing_uses_numbered_batches(digest_state):
    edition = digest_state.read_json("editions/latest.json.enc")
    source = edition["groups"][0]["sources"][0]
    source["items"] = [{"itemId": f"x{n}", "title": f"Update {n}", "url": f"https://x.com/avb/status/{n}"}
                       for n in range(1, 29)]
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], platforms=["x"]),
        briefing_agent.BatchNotes(notes="First batch."),
        briefing_agent.BatchNotes(notes="Second batch."),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Combined summary."),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[7, 8])
    briefing_agent.run_briefing(digest_state, llm, "Summarize AVB tweets", "UTC", send)
    batches = [json.loads(call.args[3])["history"][-1]["result"]["posts"]
               for call in llm.call.call_args_list if call.args[4] is briefing_agent.BatchNotes]
    assert [[post["number"] for post in batch] for batch in batches] == [list(range(1, 21)), list(range(21, 29))]
    assert sum(len(section.links) for section in send.call_args.args[1].sections) == 28


@pytest.mark.parametrize("group_id, name, topic", [("avb", "AVB", "LLMs"), ("g42", "City News", "bus routes")])
def test_plain_language_topic_filters_cached_posts_without_a_reply(digest_state, group_id, name, topic):
    read_docs = digest_state.read_dir_docs.side_effect
    read_json = digest_state.read_json.side_effect
    group = {**read_json("groups/avb.json.enc"), "id": group_id, "name": name}
    digest_state.read_dir_docs.side_effect = lambda path: (
        [("other", {"id": "other", "name": "Other"}), (group_id, group)] if path == "groups" else read_docs(path)
    )
    digest_state.read_json.side_effect = lambda path: group if path == f"groups/{group_id}.json.enc" else read_json(path)
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=[group_id], platforms=["x"], topic=topic),
        briefing_agent.TopicMatches(post_numbers=[2, 2, 999]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="One post discusses LLMs."),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[7, 8])
    request = f"Summarize tweets about {topic} from {name}"
    briefing_agent.run_briefing(digest_state, llm, request, "UTC", send)
    _, index = send.call_args.args
    assert index.group_id == group_id
    assert index.sections[0].post_ids == ["x2"]
    calls = llm.call.call_args_list
    assert [call.args[4] for call in calls].count(briefing_agent.Selection) == 1
    selection = json.loads(calls[0].args[3])
    assert selection["history"][0] == {"user": request}
    assert {"id": group_id, "name": name} in selection["history"][1]["result"]
    assert {"id": "other", "name": "Other"} in selection["history"][1]["result"]
    assert "AVB" not in selection["instruction"]
    draft_history = json.loads(llm.call.call_args_list[2].args[3])["history"]
    assert draft_history[-1]["result"]["post_ids"] == ["x2"]


def test_listener_ignores_other_chats_and_formats_groups(monkeypatch, tmp_path):
    state = Mock(key=bytes(32))
    trace = tmp_path / "latest-trace.json.enc"
    history = tmp_path / telegram_history.FILENAME
    state.read_dir_docs.return_value = [("avb", {"id": "avb", "name": "AVB"})]
    send = Mock(return_value=20)
    monkeypatch.setattr(telegram_bot, "send_message", send)
    for update_id, chat in [(1, {"id": 999, "type": "private"}), (2, {"id": 123, "type": "group"})]:
        telegram_bot.handle_update(state, "test", "123", {
            "update_id": update_id, "message": {"chat": chat, "text": "/groups"},
        }, Mock(), trace)
    send.assert_not_called()
    assert not history.exists()
    telegram_bot.handle_update(state, "test", "123", {
        "update_id": 3, "message": {"chat": {"id": 123, "type": "private"}, "text": "/groups"},
    }, Mock(), trace)
    assert [row["update_id"] for row in telegram_history.read(history)] == [3]
    assert telegram_history.read(history, update_id=3, key=state.key)["request"] == "/groups"
    assert "AVB" in send.call_args.args[2]
    assert send.call_args.kwargs["entities"][0].type == "bold"


def test_listener_reuses_saved_offset_and_persists_new_one(monkeypatch, tmp_path):
    cursor = Path(tmp_path) / "offset"
    cursor.write_text("11")
    stop = Event()
    poll_count = 0

    def updates(token, offset, wait):
        nonlocal poll_count
        poll_count += 1
        if poll_count == 1:
            assert offset == 11
            return [{"update_id": 10}, {"update_id": 11}]
        assert offset == 12
        stop.set()
        return []

    handled = Mock()
    monkeypatch.setattr(telegram_bot, "get_updates", updates)
    monkeypatch.setattr(telegram_bot, "handle_update", handled)
    telegram_bot.poll(Mock(), "test", "123", cursor, stop, Mock())
    assert cursor.read_text() == "12"
    assert handled.call_args.args[3]["update_id"] == 11


def test_bot_posts_progress_and_final_briefing_separately(monkeypatch, tmp_path):
    state = Mock()
    state.read_json.return_value = {}
    state.key = bytes(32)
    llm = Mock(state="ready", provider="gemini", model="test")
    monkeypatch.setattr(telegram_bot.LLM, "from_env", Mock(return_value=llm))
    sent = Mock(side_effect=[4, 5, 6, 7, 8, 9])
    monkeypatch.setattr(telegram_bot, "send_message", sent)

    def run(state, llm, text, zone, send, *, trace, progress):
        progress("Finding group…")
        progress("Reading posts…")
        link = briefing_agent.ReplyLink(kind="X", label="Post", url="https://x.com/avb/status/1")
        index = briefing_agent.SourceIndex(group="AVB", group_id="avb", sections=[
            briefing_agent.SourceSection(topic="Models", links=[link], post_ids=["x1"]),
        ])
        assert send(briefing_agent.ReplyInput(heading="AVB", body="Story."), index) == [7, 8]
        trace({"event": "briefing_complete"})

    monkeypatch.setattr(telegram_bot, "run_briefing", run)
    db = DB(tmp_path / "bot.db")
    telegram_bot.handle_update(state, "token", "123", {
        "update_id": 25, "message": {"chat": {"id": 123, "type": "private"}, "text": "Summarize AVB tweets",
                                     "date": 1798370400},
    }, db, tmp_path / "latest-trace.json.enc")
    assert [call.args[2] for call in sent.call_args_list[:4]] == [
        "Step 0/… · Telegram message received", "Finding group…", "Reading posts…", "AVB\n\nStory.",
    ]
    assert sent.call_args_list[-1].kwargs["reply_to"] == 7
    archive = tmp_path / "telegram-traces" / "25.json.enc"
    saved = decrypt_json(state.key, "local/telegram-traces/25.json.enc", archive.read_text())
    assert saved[0]["step"] == "0"
    assert saved[0]["sent_at"] == 1798370400
    assert saved[-1]["event"] == "briefing_complete"
    db.close()
    db = DB(tmp_path / "bot.db")
    context = {"group_id": "avb", "topics": {"Models": ["x1"]}}
    assert db.telegram_briefing("123", 7) == context
    assert db.telegram_briefing("123", 5) is None
    assert db.telegram_briefing("999", 8) is None
    run_again = Mock()
    monkeypatch.setattr(telegram_bot, "run_briefing", run_again)
    telegram_bot.handle_update(state, "token", "123", {
        "message": {"chat": {"id": 123, "type": "private"}, "text": "Tell me about Models",
                    "reply_to_message": {"message_id": 8}},
    }, db)
    assert run_again.call_args.kwargs["reply_context"] == context
    db.close()


@pytest.mark.parametrize("outcome", ["briefing_complete", "delivery_uncertain"])
def test_encrypted_history_keeps_exact_request_and_confirmed_pages(monkeypatch, tmp_path, digest_state, outcome):
    digest_state.key = bytes(32)
    llm = Mock(state="ready", provider="gemini", model="test")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], platforms=["x"]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="A private briefing 🗞️."),
        briefing_agent.Receipt(status="sent"),
    ]
    monkeypatch.setattr(telegram_bot.LLM, "from_env", Mock(return_value=llm))
    pages = []

    def send(token, chat_id, text, *, entities=None, reply_to=None):
        if entities is None:
            return 10  # Progress message
        pages.append({"text": text, "reply_to_message_id": reply_to,
                      "entities": [entity.model_dump(mode="json") for entity in entities]})
        if reply_to is not None and outcome == "delivery_uncertain":
            raise telegram_bot.TelegramError("Source delivery timed out")
        return 40 + len(pages)

    monkeypatch.setattr(telegram_bot, "send_message", send)
    request = "  Summarize AVB tweets\n  in हिन्दी 🗞️  "
    update = {
        "update_id": 25,
        "message": {"chat": {"id": 123, "type": "private"}, "text": request,
                    "date": 1798370400, "reply_to_message": {"message_id": 17}},
    }
    with closing(DB(tmp_path / "bot.db")) as db:
        telegram_bot.handle_update(digest_state, "token", "123", update, db, tmp_path / "latest-trace.json.enc")
        assert db.x("SELECT name FROM sqlite_master WHERE name='requests'").fetchone() is None

    path = tmp_path / "telegram-history.db"
    raw = path.read_bytes()
    for private_text in ("Summarize AVB", "A private briefing", "https://x.com/avb/status/1"):
        assert private_text.encode() not in raw
    with pytest.raises(ValueError):
        telegram_history.read(path, update_id=25)
    with pytest.raises(InvalidTag):
        telegram_history.read(path, update_id=25, key=b"x" * 32)

    entry = telegram_history.read(path, update_id=25, key=digest_state.key)
    assert telegram_history.read(path) == [{"update_id": 25, "received_at": entry["received_at"], "outcome": outcome}]
    assert entry["update_id"] == 25
    assert entry["request"] == request
    assert entry["sent_at"] == 1798370400
    assert entry["reply_to_message_id"] == 17
    assert entry["provider"] == "gemini"
    assert entry["model"] == "test"
    assert entry["outcome"] == outcome
    assert datetime.fromisoformat(entry["received_at"]) <= datetime.fromisoformat(entry["finished_at"])

    reply, sources = pages
    assert "A private briefing 🗞️." in reply["text"]
    assert sources["reply_to_message_id"] == 41
    assert any(entity["url"] == "https://x.com/avb/status/1" for entity in sources["entities"])
    confirmed = [{"message_id": 41, "kind": "reply", **reply}]
    if outcome == "briefing_complete":
        confirmed.append({"message_id": 42, "kind": "sources", **sources})
    assert entry["replies"] == confirmed
    assert entry["pending_reply"] == (None if outcome == "briefing_complete" else {"kind": "sources", **sources})


def test_history_preserves_prior_attempt_for_replayed_update(tmp_path):
    path = tmp_path / telegram_history.FILENAME
    key = bytes(32)
    first = {"attempt_id": "first", "received_at": "2026-12-27T01:00:00Z",
             "outcome": "briefing_complete", "replies": [{"text": "First reply"}]}
    second = {"attempt_id": "second", "received_at": "2026-12-27T02:00:00Z",
              "outcome": "delivery_uncertain", "replies": []}
    telegram_history.save(path, key, 25, first)
    telegram_history.save(path, key, 25, second)
    assert telegram_history.read(path, update_id=25, key=key, all_attempts=True) == [second, first]
    assert path.stat().st_mode & 0o777 == 0o600


def test_failed_receipt_does_not_block_next_group(digest_state):
    read_json = digest_state.read_json.side_effect
    read_docs = digest_state.read_dir_docs.side_effect
    avb = read_json("groups/avb.json.enc")
    second = {**avb, "id": "second", "name": "Second"}
    digest_state.read_dir_docs.side_effect = lambda path: (
        [("avb", avb), ("second", second)] if path == "groups" else read_docs(path)
    )
    digest_state.read_json.side_effect = lambda path: second if path == "groups/second.json.enc" else read_json(path)
    llm = Mock(model="test", provider="gemini", state="ready")

    def call(_kind, _key, _system, _prompt, schema, _fallback):
        assert llm.state == "ready"
        if schema is briefing_agent.Selection:
            return schema(tool="read_group_posts", group_ids=["avb", "second"])
        if schema is briefing_agent.Draft:
            return schema(tool="send_group_briefing", synopsis="A short update.")
        assert schema is briefing_agent.Receipt
        llm.state = "error"
        raise TemporaryProviderError("AI provider returned HTTP 503.")

    llm.call.side_effect = call
    send = Mock(return_value=[41, 42])
    briefing_agent.run_briefing(digest_state, llm, "/digest", "UTC", send)
    assert [entry.args[1].group_id for entry in send.call_args_list] == ["avb", "second"]


def test_archive_draft_uses_only_newly_numbered_reranked_posts(monkeypatch, tmp_path, digest_state):
    monkeypatch.setenv("DIGEST_SEARCH_RERANK", "1")
    group = GroupInfo(id="avb", name="AVB")
    posts = [CachedPost(id=ident, title=title, platform="x", url=f"https://x.com/avb/status/{number}",
                        excerpt=title, archive_version=ident)
             for number, (ident, title) in enumerate([("discarded", "Discarded text"), ("kept", "Kept text")], 1)]
    reader = Mock(return_value=GroupPosts(group=group, edition_at=None, posts=posts))
    monkeypatch.setattr(briefing_agent.edition_archive, "read", reader)
    monkeypatch.setattr(briefing_agent.semantic_search, "search", Mock(return_value=(posts, {
        "keyword_hits": 2, "vector_hits": 2, "vector_coverage": 2, "eligible": 2,
        "per_path_top_k": 20, "fusion_top_k": 20, "bm25_weight": 0.5, "vector_weight": 0.5, "shortlisted": 2,
    })))
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], topic="Models", cite_sources=True,
                                  summary_format="bullets", bullet_count=2),
        briefing_agent.TopicMatches(post_numbers=[2]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="• First insight\n• Second insight", citations=[1]),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    progress = Mock()
    request = "Summarize models from AVB in two bullets"
    briefing_agent.run_briefing(digest_state, llm, request, "UTC", send,
                                archive_path=tmp_path / "archive.db", progress=progress)
    assert reader.call_args.kwargs["current_sources"] == {"x", "yt"}
    prompt = llm.call.call_args_list[2].args[3]
    assert "Discarded text" not in prompt
    draft_request = json.loads(prompt)
    assert draft_request["history"][0] == {"user": request}
    assert "up to 2 short bullet points" in draft_request["instruction"]
    final_posts = draft_request["history"][-1]["result"]["posts"]
    assert [item["number"] for item in final_posts] == [1]
    assert "Kept text" in final_posts[0]["excerpt"]
    assert send.call_args.args[0].links[0].url == "https://x.com/avb/status/2"
    assert send.call_args.args[0].body.endswith("• First insight\n• Second insight")
    updates = [call.args[0] for call in progress.call_args_list]
    assert any("BM25 · 2 candidates / top 20" in message and "Semantic · 2 candidates" in message for message in updates)
    assert any("Draft evidence 1 of 2 shortlisted posts / top 10" in message for message in updates)


def test_count_by_source_combines_groups_and_preserves_all_matching_links(monkeypatch):
    state = Mock()
    avb = GroupInfo(id="avb", name="AVB")
    t3 = GroupInfo(id="t3", name="T3 Code")
    monkeypatch.setattr(briefing_agent, "list_briefing_scopes", Mock(return_value=([avb, t3], set(), [])))
    shared = CachedPost(id="1", title="Small model", platform="x", url="https://x.com/alex/status/1",
                        excerpt="One post appears in both groups.")
    edited = shared.model_copy(update={"id": "old", "canonical_id": "1", "url": "https://x.com/alex/status/0"})
    second = CachedPost(id="2", title="Model test", platform="x", url="https://x.com/sam/status/2",
                        excerpt="A test compares model performance.")
    unrelated = CachedPost(id="3", title="Unrelated news", platform="x", url="https://x.com/alex/status/3",
                           excerpt="A football score.")
    monkeypatch.setattr(briefing_agent, "read_group_posts", Mock(side_effect=[
        GroupPosts(group=avb, edition_at=None, posts=[edited, unrelated]),
        GroupPosts(group=t3, edition_at=None, posts=[shared, second]),
    ]))
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb", "t3"], platforms=["x"],
                                  topic="LLMs", count_by_source=True),
        briefing_agent.TopicMatches(post_numbers=[1, 3]),
        briefing_agent.Draft(tool="send_group_briefing", headline="What smaller models can do",
                             synopsis="The tweets show a smaller model and a way to compare its output.",
                             citations=[2]),
    ]
    send = Mock(return_value=[41, 42])
    trace = Mock()
    briefing_agent.run_briefing(state, llm, "from all groups pick llm tweets cont them by source and summarise them",
                                "UTC", send, trace=trace)
    send.assert_called_once()
    reply, index = send.call_args.args
    assert reply.heading == "All groups · What smaller models can do"
    assert "2 unique matching tweets from 2 sources · 3 checked" in reply.body
    assert "@alex · 1" in reply.body and "@sam · 1" in reply.body
    assert [section.topic for section in index.sections] == ["@alex (1)", "@sam (1)"]
    assert [link.url for section in index.sections for link in section.links] == [
        "https://x.com/alex/status/1", "https://x.com/sam/status/2",
    ]
    prompt = llm.call.call_args_list[-1].args[3]
    assert "Unrelated news" not in prompt and "what they can learn" in prompt
    assert trace.call_args.args[0]["step"] == "9"


def test_unconfirmed_step_is_repeated_as_context_in_next_progress_update(monkeypatch):
    state = Mock()
    state.read_json.return_value = {}
    monkeypatch.setattr(telegram_bot.LLM, "from_env", Mock(return_value=Mock(state="ready")))
    output = Mock(side_effect=[1, telegram_bot.TelegramError("Telegram missed a step"), 3, 4])
    monkeypatch.setattr(telegram_bot, "send_message", output)

    def run(state, llm, text, zone, send, *, trace, progress):
        progress("Step 3/11 · Reading cached posts for AVB")
        progress("Step 4/11 · Reading cached posts for T3 Code")
        progress("Step 5/11 · Reading cached posts for GPU")

    monkeypatch.setattr(telegram_bot, "run_briefing", run)
    telegram_bot.handle_update(state, "token", "123", {
        "message": {"chat": {"id": 123, "type": "private"}, "text": "Summarize all groups"},
    }, Mock())
    assert output.call_args_list[2].args[2] == (
        "Earlier progress · delivery unconfirmed\n"
        "Step 3/11 · Reading cached posts for AVB\n\nStep 4/11 · Reading cached posts for T3 Code"
    )
    assert output.call_args_list[3].args[2] == "Step 5/11 · Reading cached posts for GPU"


def test_requested_synthesis_pools_archived_groups_and_preserves_filters(monkeypatch, tmp_path):
    groups = [GroupInfo(id="a", name="Research"), GroupInfo(id="b", name="Videos")]
    monkeypatch.setattr(briefing_agent, "list_briefing_scopes", Mock(return_value=(groups, set(), [])))
    tweet = CachedPost(id="tweet", title="Language model update", platform="x",
                       url="https://x.com/example/status/1", excerpt="A small language model.", archive_version="t")
    video = CachedPost(id="video", title="Language model demo", platform="youtube",
                       url="https://youtu.be/example", excerpt="A short demo.", archive_version="v")
    reader = Mock(side_effect=[GroupPosts(group=groups[0], edition_at=None, posts=[tweet]),
                               GroupPosts(group=groups[1], edition_at=None, posts=[tweet, video])])
    monkeypatch.setattr(briefing_agent.edition_archive, "read", reader)
    ranker = Mock(return_value=([tweet, video], {
        "eligible": 2, "keyword_hits": 1, "vector_hits": 2, "vector_coverage": 2,
        "per_path_top_k": 20, "fusion_top_k": 20, "bm25_weight": 0.5, "vector_weight": 0.5, "shortlisted": 2,
    }))
    monkeypatch.setattr(briefing_agent.semantic_search, "search", ranker)
    llm = Mock(model="test", provider="gemini")
    selection = briefing_agent.Selection.model_validate({
        "tool": "read_group_posts", "group_ids": ["a", "b"], "platforms": ["x", "youtube"],
        "since": "2026-12-26T00:05:00+05:30", "until": "2026-12-28T00:05:00+05:30",
        "topic": "language models", "combine_groups": True,
    })
    llm.call.side_effect = [
        selection, briefing_agent.TopicMatches(post_numbers=[2, 1]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="See how a small model works.", citations=[1]),
    ]
    send, progress = Mock(return_value=[41, 42]), Mock()
    request = "Summarize LLM-related X posts and YouTube videos across all groups from the last two days"
    briefing_agent.run_briefing(Mock(), llm, request, "Asia/Kolkata", send, progress=progress,
                                archive_path=tmp_path / "archive.db")
    ranker.assert_called_once()
    assert [post.id for post in ranker.call_args.args[1]] == ["tweet", "video"]
    for call in reader.call_args_list:
        query = call.args[2]
        assert query.platforms == selection.platforms
        assert query.since == selection.since and query.until == selection.until
    send.assert_called_once()
    reply, index = send.call_args.args
    assert reply.heading.startswith("All groups")
    assert {link.url for section in index.sections for link in section.links} == {tweet.url, video.url}
    assert "Resources · Local edition archive, Digest Semantic Search, Gemini drafting" in progress.call_args_list[2].args[0]
    assert "One combined briefing" in progress.call_args_list[2].args[0]
    assert progress.call_args.args[0] == "Step 8/8 · Briefing complete"
    prompt = json.loads(llm.call.call_args_list[0].args[3])
    assert "Return the structured plan only." in prompt["instruction"]
    assert prompt["history"][0] == {"user": request}


@pytest.mark.parametrize("reject_rich_result", [False, True])
def test_rich_telegram_cards_keep_source_links_and_plain_fallback(monkeypatch, reject_rich_result):
    state = Mock()
    state.read_json.return_value = {}
    monkeypatch.setattr(telegram_bot.LLM, "from_env",
                        Mock(return_value=Mock(state="ready", provider="gemini", model="test")))
    rich = Mock(side_effect=[21, telegram_bot.TelegramRichRejected("Unsupported") if reject_rich_result else 22])
    draft = Mock()
    plain = Mock(side_effect=[31, 32])
    monkeypatch.setattr(telegram_bot, "send_rich_message", rich)
    monkeypatch.setattr(telegram_bot, "send_rich_progress", draft)
    monkeypatch.setattr(telegram_bot, "send_message", plain)

    def run(state, llm, text, zone, send, *, trace, progress):
        trace({"event": "plan", "groups": [{"id": "a", "name": "A < B"}, {"id": "b", "name": "Videos"}],
               "platforms": "X", "topic": "models", "resources": ["Local edition archive"], "combine_groups": True})
        trace({"event": "step", "step": "3", "total": 8, "message": "Reading cached posts"})
        progress("Step 3/8 · Reading cached posts")
        url = "https://example.org/post?a=1&b=2"
        post = {"id": "1", "canonical_id": "1", "platform": "x", "url": url}
        trace({"event": "tool_result", "tool": "read_group_posts", "arguments": {"group_id": "a"},
               "result": {"posts": [post]}})
        trace({"event": "tool_result", "tool": "read_group_posts", "arguments": {"group_id": "b"},
               "result": {"posts": []}})
        trace({"event": "tool_call", "tool": "send_group_briefing", "arguments": {"group_ids": ["a", "b"]}})
        index = briefing_agent.SourceIndex(group="All groups", group_id="a", sections=[
            briefing_agent.SourceSection(topic="Read & try", post_ids=["1"], links=[
                briefing_agent.ReplyLink(kind="X", label="Original post", url=url),
            ]),
        ])
        send(briefing_agent.ReplyInput(heading="All groups · Digest", body="A < B\n\nDigest updated · Today"), index)

    monkeypatch.setattr(telegram_bot, "run_briefing", run)
    db = Mock()
    telegram_bot.handle_update(state, "test", "123", {
        "update_id": 8, "message": {"chat": {"id": 123, "type": "private"}, "text": "Summarize both groups"},
    }, db, rich_delivery=True)
    assert "Processing digest" in draft.call_args_list[0].args[3]
    assert "Preparing your digest" in rich.call_args_list[0].args[2]
    html = rich.call_args_list[1].args[2]
    assert "<th>Posts selected</th>" in html and "<td>2</td><td>1</td><td>1</td>" in html
    assert "Videos · No cached posts" in html
    assert "A &lt; B" in html and "https://example.org/post?a=1&amp;b=2" in html
    if reject_rich_result:
        assert plain.call_count == 2
        assert plain.call_args_list[1].kwargs["reply_to"] == 31
        assert db.save_telegram_briefing.call_args_list[0].args[1][0] == 31
        assert db.save_telegram_briefing.call_args_list[1].args[1] == [32]
    else:
        plain.assert_not_called()
        assert db.save_telegram_briefing.call_args.args[1] == [22]


def test_per_post_request_checks_coverage_and_links_originals(digest_state, monkeypatch):
    monkeypatch.setattr(briefing_agent, "sleep", Mock())
    llm = Mock(provider="gemini", model="test", state="ready")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"], platforms=["x"], summary_format="per_post"),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="A partial list.",
                             quick_picks=[briefing_agent.DraftPick(post=1, takeaway="One idea.")]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Two topics.",
                             quick_picks=[briefing_agent.DraftPick(post=2, takeaway="Read the second update."),
                                          briefing_agent.DraftPick(post=1, takeaway="Read the first update.")]),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    briefing_agent.run_briefing(digest_state, llm, "Summarize each tweet from AVB", "UTC", send)
    send.assert_called_once()
    reply = send.call_args.args[0]
    assert [pick.url for pick in reply.picks] == ["https://x.com/avb/status/2", "https://x.com/avb/status/1"]
    assert "exactly one quick_picks entry per post" in llm.call.call_args_list[2].args[3]


def test_briefing_can_read_ungrouped_posts_without_groups(digest_state):
    digest_state.read_dir_docs.side_effect = {
        "groups": [("avb", {"id": "avb", "name": "AVB", "deleted": True, "sourceIds": ["x"]})],
        "sources": [("x", {"id": "x"}), ("yt", {"id": "yt", "deleted": True})],
    }.get
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["ungrouped"]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Two updates from X."),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    briefing_agent.run_briefing(digest_state, llm, "/digest Ungrouped", "UTC", send)
    selection = json.loads(llm.call.call_args_list[0].args[3])
    assert selection["history"][1]["result"] == [{"id": "ungrouped", "name": "Ungrouped"}]
    reply, index = send.call_args.args
    assert reply.heading.startswith("Ungrouped")
    assert index.group_id == "ungrouped"
    assert {ident for section in index.sections for ident in section.post_ids} == {"x1", "x2"}


@pytest.mark.parametrize("greeting", ["hi", "Hello!", " Hey 🙂 "])
def test_greetings_get_one_reply_without_loading_state_or_ai(monkeypatch, greeting):
    state = Mock()
    model = Mock(side_effect=AssertionError("A greeting must not start an AI briefing"))
    send = Mock(return_value=20)
    monkeypatch.setattr(telegram_bot.LLM, "from_env", model)
    monkeypatch.setattr(telegram_bot, "send_message", send)
    telegram_bot.handle_update(state, "token", "123", {
        "message": {"chat": {"id": 123, "type": "private"}, "text": greeting},
    }, Mock())
    assert not state.mock_calls
    model.assert_not_called()
    send.assert_called_once()
    assert "/digest" in send.call_args.args[2]


def test_explicit_handle_limits_briefing_to_one_currently_followed_x_source(digest_state):
    saved = digest_state.read_json.side_effect
    source = {"id": "x", "platform": "x", "handle": "Example"}
    digest_state.read_dir_docs.side_effect = {
        "sources": [("x", source), ("yt", {"id": "yt"})],
        "groups": [("avb", {"id": "avb", "name": "AVB", "sourceIds": ["yt"]})],
    }.get
    digest_state.read_json.side_effect = lambda path: source if path == "sources/x.json.enc" else saved(path)
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["avb"]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Two X updates."),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    briefing_agent.run_briefing(digest_state, llm, "/digest @example", "UTC", send)
    reply, index = send.call_args.args
    assert reply.heading.startswith("@Example")
    assert index.group_id == "x-source-x"
    assert {ident for section in index.sections for ident in section.post_ids} == {"x1", "x2"}

    source["deleted"] = True
    llm.reset_mock()
    with pytest.raises(briefing_agent.BriefingToolError, match="Follow @example"):
        briefing_agent.run_briefing(digest_state, llm, "/digest @example", "UTC", send)
    llm.call.assert_not_called()


@pytest.mark.parametrize("answer", ["Yes", "No"])
def test_x_handle_typo_waits_for_a_single_confirmation(monkeypatch, tmp_path, answer):
    source = {"id": "x", "platform": "x", "handle": "karpathy", "title": "Andrej Karpathy"}
    state = Mock(key=bytes(32))
    state.read_dir_docs.side_effect = {"groups": [], "sources": [("x", source)]}.get
    state.read_json.side_effect = {
        "settings.json.enc": {}, "sources/x.json.enc": source,
        "editions/latest.json.enc": {
            "groups": [{"sources": [{"sourceId": "x", "platform": "x", "items": [
                {"itemId": "x1", "title": "Recent update", "url": "https://x.com/karpathy/status/1",
                 "publishedAt": "2026-12-28T00:00:00Z"},
            ]}]}],
        },
    }.get
    model = Mock(state="ready", provider="gemini", model="test")
    model.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", since="2026-12-27T00:00:00Z"),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="One recent update."),
        briefing_agent.Receipt(status="sent"),
    ]
    monkeypatch.setattr(telegram_bot.LLM, "from_env", Mock(return_value=model))
    sent = Mock(side_effect=range(10, 100))
    monkeypatch.setattr(telegram_bot, "send_message", sent)
    with closing(DB(tmp_path / "bot.db")) as db:
        chat = {"id": 123, "type": "private"}
        telegram_bot.handle_update(state, "token", "123", {
            "message": {"chat": chat, "text": "Summarize @karpthy from the last two days"},
        }, db)
        model.call.assert_not_called()
        prompt_id = 10 + sent.call_count - 1
        assert "Did you mean @karpathy?" in sent.call_args.args[2]
        update = {"message": {"chat": chat, "text": answer, "reply_to_message": {"message_id": prompt_id}}}
        telegram_bot.handle_update(state, "token", "123", update, db)
        if answer == "Yes":
            first_call = json.loads(model.call.call_args_list[0].args[3])
            assert first_call["history"][0]["user"] == "Summarize @karpathy from the last two days"
            assert any(entity.url == "https://x.com/karpathy/status/1"
                       for call in sent.call_args_list for entity in (call.kwargs.get("entities") or []))
            assert model.call.call_count == 3
        else:
            model.call.assert_not_called()
            assert "Cancelled" in sent.call_args.args[2]
        model.call.reset_mock()
        telegram_bot.handle_update(state, "token", "123", update, db)
        model.call.assert_not_called()
        assert "No pending confirmation" in sent.call_args.args[2]


@pytest.mark.parametrize("name", ["Karpathy", "Andrej Karpathy"])
def test_plain_name_can_select_a_followed_x_source(name, digest_state):
    source = {"id": "x", "platform": "x", "handle": "karpathy", "title": "Andrej Karpathy"}
    read = digest_state.read_json.side_effect
    digest_state.read_dir_docs.side_effect = {"groups": [], "sources": [("x", source), ("yt", {"id": "yt"})]}.get
    digest_state.read_json.side_effect = lambda path: source if path == "sources/x.json.enc" else read(path)
    llm = Mock(model="test", provider="gemini")
    llm.call.side_effect = [
        briefing_agent.Selection(tool="read_group_posts", group_ids=["x-source-x"], platforms=["x"]),
        briefing_agent.Draft(tool="send_group_briefing", synopsis="Two posts from X."),
        briefing_agent.Receipt(status="sent"),
    ]
    send = Mock(return_value=[41, 42])
    briefing_agent.run_briefing(digest_state, llm, f"Summarize posts by {name}", "UTC", send)
    _, index = send.call_args.args
    assert index.group_id == "x-source-x"
    assert {ident for section in index.sections for ident in section.post_ids} == {"x1", "x2"}
