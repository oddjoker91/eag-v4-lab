from unittest.mock import Mock

import pytest
from pydantic import BaseModel

from digest_engine import llm
from digest_engine.db import DB


class Summary(BaseModel):
    summary: str


CONTENT = '{"summary": "A digest summary."}'


@pytest.fixture()
def db(tmp_path, monkeypatch):
    for key in ("LLM_FAKE", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "HARD_CAP_USD"):
        monkeypatch.delenv(key, raising=False)
    database = DB(tmp_path / "test.db")
    yield database
    database.close()


@pytest.mark.parametrize("settings, state", [
    ({}, "off"),
    ({"aiEnabled": False, "aiProvider": "openai"}, "off"),
    ({"aiEnabled": True, "aiProvider": "claude"}, "setup"),
    ({"aiEnabled": True, "aiProvider": "gemini", "monthlyCapUsd": 0}, "limited"),
])
def test_off_missing_selected_key_and_zero_budget_make_no_provider_calls(db, monkeypatch, settings, state):
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test")
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-test")
    post = Mock()
    monkeypatch.setattr(llm.requests, "post", post)
    client = llm.LLM.from_env(db, settings)
    with pytest.raises((llm.ProviderError, llm.CapReached)):
        client.call("source", "summary-1", "Write JSON.", "A post.", Summary, Summary(summary="Fake"))
    assert client.state == state
    post.assert_not_called()


@pytest.mark.parametrize("provider, url, header, response, output_tokens", [
    ("gemini", "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
     {"x-goog-api-key": "selected-key"},
     {"candidates": [{"content": {"parts": [{"text": "ignored", "thought": True}, {"text": CONTENT}]}}],
      "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10, "thoughtsTokenCount": 5}}, 15),
    ("openai", "https://api.openai.com/v1/chat/completions",
     {"Authorization": "Bearer selected-key"},
     {"choices": [{"message": {"content": CONTENT}}], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}, 10),
    ("claude", "https://api.anthropic.com/v1/messages",
     {"x-api-key": "selected-key", "anthropic-version": "2023-06-01"},
     {"content": [{"type": "text", "text": CONTENT}], "usage": {"input_tokens": 100, "output_tokens": 10}}, 10),
])
def test_provider_request_parses_response_and_reuses_summary(db, monkeypatch, provider, url, header, response, output_tokens):
    for _, key, _, _ in llm.PRESETS.values():
        monkeypatch.setenv(key, "unused-key")
    monkeypatch.setenv(llm.PRESETS[provider][1], "selected-key")
    post = Mock(return_value=Mock(status_code=200, json=Mock(return_value=response)))
    monkeypatch.setattr(llm.requests, "post", post)
    client = llm.LLM.from_env(db, {"aiEnabled": True, "aiProvider": provider})
    for _ in range(2):
        output = client.call("source", "summary-1", "Write JSON.", "A post.", Summary, Summary(summary="Fake"))
        assert output.summary == "A digest summary."
    assert post.call_count == 1
    assert post.call_args.args == (url,)
    assert post.call_args.kwargs["headers"] == header
    assert post.call_args.kwargs["allow_redirects"] is False
    row = db.x("SELECT tokens_in, tokens_out FROM llm_calls").fetchone()
    assert tuple(row) == (100, output_tokens)
    assert db.spend_month() > 0


def test_invalid_summary_keeps_estimated_spend_and_stops_further_calls(db, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    response = {"choices": [{"message": {"content": "{}"}}], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}
    post = Mock(return_value=Mock(status_code=200, json=Mock(return_value=response)))
    monkeypatch.setattr(llm.requests, "post", post)
    client = llm.LLM.from_env(db, {"aiEnabled": True, "aiProvider": "openai"})
    for key in ["one", "two"]:
        with pytest.raises(llm.ProviderError, match="invalid summary"):
            client.call("source", key, "Write JSON.", "A post.", Summary, Summary(summary="Fake"))
    assert client.state == "error"
    assert db.spend_month() > 0
    assert post.call_count == 1


def test_gemini_stream_previews_text_and_records_final_usage(db, monkeypatch):
    import json
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    frames = [
        {"candidates": [{"content": {"parts": [{"text": "hidden", "thought": True},
                                               {"text": '{"summary":"A digest'}]}}]},
        {"candidates": [{"content": {"parts": [{"text": ' summary."}'}]}}],
         "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10, "thoughtsTokenCount": 2}},
    ]
    response = Mock(status_code=200)
    response.iter_lines.return_value = [b"", *(b"data: " + json.dumps(frame).encode() for frame in frames)]
    context = Mock()
    context.__enter__ = Mock(return_value=response)
    context.__exit__ = Mock(return_value=False)
    post = Mock(return_value=context)
    monkeypatch.setattr(llm.requests, "post", post)
    client = llm.LLM.from_env(db, {"aiEnabled": True, "aiProvider": "gemini"})
    previews = []
    out = client.call("summary-brief", "stream", "Write JSON.", "A post.", Summary, Summary(summary="Fake"),
                      on_text=previews.append)
    assert out.summary == "A digest summary."
    assert previews == ['{"summary":"A digest', '{"summary":"A digest summary."}']
    assert post.call_args.args[0].endswith(":streamGenerateContent")
    assert post.call_args.kwargs["params"] == {"alt": "sse"}
    assert post.call_args.kwargs["json"]["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "MINIMAL"}
    assert tuple(db.x("SELECT tokens_in, tokens_out FROM llm_calls").fetchone()) == (100, 12)
