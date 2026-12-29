from unittest.mock import Mock

import pytest
import requests

from digest_engine import telegram, telegram_cards


def test_send_reports_timeout_without_retry_or_token(monkeypatch):
    post = Mock(side_effect=requests.Timeout("https://api.telegram.org/bot123:unit-test/sendMessage"))
    monkeypatch.setattr(telegram.requests, "post", post)

    with pytest.raises(telegram.TelegramError, match="^Could not get a response from Telegram for sendMessage\\.$"):
        telegram.send_message("123:unit-test", "123", "Finished briefing")
    post.assert_called_once()


def test_send_retries_once_after_explicit_short_rate_limit(monkeypatch):
    limited = Mock(status_code=429, ok=False)
    limited.json.return_value = {"ok": False, "parameters": {"retry_after": 2}}
    accepted = Mock(status_code=200, ok=True)
    accepted.json.return_value = {"ok": True, "result": {"message_id": 22}}
    post = Mock(side_effect=[limited, accepted])
    pause = Mock()
    monkeypatch.setattr(telegram.requests, "post", post)
    monkeypatch.setattr(telegram, "sleep", pause)
    assert telegram.send_message("123:unit-test", "123", "Step 3") == 22
    pause.assert_called_once_with(2)
    assert post.call_args_list[0] == post.call_args_list[1]


def test_rich_send_and_draft_use_native_api_methods(monkeypatch):
    call = Mock(side_effect=[{"message_id": 42}, True])
    monkeypatch.setattr(telegram, "_call", call)
    assert telegram.send_rich_message("test", "123", "<h2>Digest</h2>") == 42
    telegram.send_rich_progress("test", "123", 8, "<h3>Processing</h3>")
    assert call.call_args_list[0].args == ("test", "sendRichMessage", {
        "chat_id": "123", "rich_message": {"html": "<h2>Digest</h2>"},
    })
    assert call.call_args_list[1].args == ("test", "sendRichMessageDraft", {
        "chat_id": 123, "draft_id": 8, "rich_message": {"html": "<h3>Processing</h3>"},
    })


def test_only_explicit_rich_rejection_allows_plain_fallback(monkeypatch):
    rejected = Mock(status_code=400)
    monkeypatch.setattr(telegram.requests, "post", Mock(side_effect=[rejected, requests.Timeout()]))
    with pytest.raises(telegram.TelegramRichRejected):
        telegram.send_rich_message("123:unit-test", "123", "<h2>Digest</h2>")
    with pytest.raises(telegram.TelegramError) as failure:
        telegram.send_rich_message("123:unit-test", "123", "<h2>Digest</h2>")
    assert not isinstance(failure.value, telegram.TelegramRichRejected)


def test_ten_quick_picks_expand_after_three_and_keep_all_links():
    picks = [telegram.ReplyLink(kind="X", label=f"Pick {n}", url=f"https://x.com/example/status/{n}")
             for n in range(1, 11)]
    reply = telegram.ReplyInput(heading="AVB", body="Ten different topics.", picks=picks)
    html, _ = telegram_cards.digest(reply, None, [])
    front, expanded = html.split("<details><summary>Show 7 more</summary>")
    assert front.count("<a href=") == 3
    assert expanded.count("<a href=") == 7
    plain = telegram.format_telegram_reply(reply)
    assert {entity.url for page in plain for entity in page.entities if entity.url} == {pick.url for pick in picks}


def test_find_chat_ids_ignores_groups_and_deduplicates(monkeypatch):
    api = Mock(return_value=[
        {"message": {"chat": {"type": "private", "id": 123}}},
        {"message": {"chat": {"type": "private", "id": 123}}},
        {"message": {"chat": {"type": "group", "id": -111}}},
        {"callback_query": {}},
    ])
    monkeypatch.setattr(telegram, "_call", api)
    assert telegram.private_chat_ids("unit-test") == [123]


def test_send_uses_plain_text_and_disables_link_previews(monkeypatch):
    api = Mock(return_value={"message_id": 12})
    monkeypatch.setattr(telegram, "_call", api)
    assert telegram.send_message("unit-test", "123", "Read https://example.com") == 12
    api.assert_called_once_with("unit-test", "sendMessage", {
        "chat_id": "123", "text": "Read https://example.com",
        "link_preview_options": {"is_disabled": True},
    })
    with pytest.raises(telegram.TelegramError, match="private bot chat"):
        telegram.send_message("unit-test", "@someone", "Wrong destination")


def test_transport_failure_does_not_report_bot_url(monkeypatch):
    token = "1234:test_token"
    post = Mock(side_effect=requests.RequestException(f"Request failed for {token}"))
    monkeypatch.setattr(telegram.requests, "post", post)
    with pytest.raises(telegram.TelegramError) as error:
        telegram.send_message(token, "123", "Test")
    assert token not in str(error.value)
    assert post.call_count == 1


def test_format_keeps_all_post_links_and_uses_utf16_offsets():
    links = [telegram.ReplyLink(kind="X", label=f"Post {n}", url=f"https://x.com/avb/status/{n}")
             for n in range(1, 11)]
    reply, = telegram.format_telegram_reply(telegram.ReplyInput(
        heading="📁 AVB", body="A short story about the posts.", links=links,
    ))
    assert reply.entities[0].length == 6
    assert [entity.url for entity in reply.entities[1:]] == [link.url for link in links]
    encoded = reply.text.encode("utf-16-le")
    for label, entity in zip(links, reply.entities[1:], strict=True):
        assert encoded[entity.offset * 2:(entity.offset + entity.length) * 2].decode("utf-16-le") == label.label


def test_format_splits_long_reply_without_losing_links():
    links = [telegram.ReplyLink(kind="X", label="post " * 24, url=f"https://x.com/avb/status/{n}")
             for n in range(50)]
    replies = telegram.format_telegram_reply(telegram.ReplyInput(heading="AVB", body="Briefing.", links=links))
    assert len(replies) > 1
    assert all(len(reply.text.encode("utf-16-le")) // 2 <= 4096 for reply in replies)
    assert [entity.url for reply in replies for entity in reply.entities if entity.url] == [link.url for link in links]


def test_send_formatted_uses_structured_entities(monkeypatch):
    api = Mock(return_value={"message_id": 12})
    monkeypatch.setattr(telegram, "_call", api)
    reply, = telegram.format_telegram_reply(telegram.ReplyInput(heading="Digest stats", body="No spend yet."))
    assert telegram.send_message("unit-test", "123", reply.text, entities=reply.entities) == 12
    assert api.call_args.args[2]["entities"] == [{"type": "bold", "offset": 0, "length": 12}]


def test_source_index_has_numbered_links_and_attaches_to_story(monkeypatch):
    links = [telegram.ReplyLink(kind="X", label=f"Post {i}", url=f"https://x.com/avb/status/{i}")
             for i in range(40)]
    index = telegram.SourceIndex(group="AVB", sections=[
        telegram.SourceSection(topic="Models", links=links[:18]),
        telegram.SourceSection(topic="Training", links=links[18:]),
    ])
    page, = telegram.format_source_index(index)
    assert "40 original links" in page.text
    assert "Models · 1 · 2" in page.text and "Training · 19 · 20" in page.text
    assert [item.url for item in page.entities[1:]] == [link.url for link in links]
    api = Mock(return_value={"message_id": 42})
    monkeypatch.setattr(telegram, "_call", api)
    assert telegram.send_message("test", "123", page.text, entities=page.entities, reply_to=41) == 42
    assert api.call_args.args[2]["reply_parameters"] == {"message_id": 41}
