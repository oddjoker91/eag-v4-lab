"""Telegram delivery and a manual setup check for a private bot chat."""
from __future__ import annotations

import argparse
import os
import re
from pathlib import Path
from time import sleep
from typing import Literal
from urllib.parse import urlsplit

import requests
from pydantic import BaseModel, Field, field_validator


class TelegramError(Exception):
    """A Telegram failure safe to display in workflow logs."""


class TelegramRateLimit(TelegramError):
    def __init__(self, retry_after: int | None) -> None:
        super().__init__("Telegram reported a rate limit (HTTP 429).")
        self.retry_after = retry_after


class TelegramRichRejected(TelegramError):
    """Telegram explicitly rejected a rich message, so a plain fallback is safe."""


class ReplyLink(BaseModel):
    label: str = Field(min_length=1, max_length=120, description="Short label displayed for the original link.")
    url: str = Field(description="Original HTTP or HTTPS URL from the cached post.")
    kind: Literal["X", "YouTube", "Source"] = Field(description="Source type shown next to the link.")

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        url = urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password:
            raise ValueError("Use a public HTTP or HTTPS link to the original post.")
        return value


class ReplyInput(BaseModel):
    heading: str = Field(min_length=1, max_length=120, description="Group name or reply title.")
    body: str = Field(min_length=1, max_length=1600, description="Short briefing, status, or stats in plain text.")
    links: list[ReplyLink] = Field(default_factory=list, description="Every original link to include.")
    why_it_matters: str = Field(default="", max_length=220)
    picks: list[ReplyLink] = Field(default_factory=list, max_length=10)


class SourceSection(BaseModel):
    topic: str = Field(min_length=1, max_length=60)
    links: list[ReplyLink]
    post_ids: list[str] = Field(default_factory=list)


class SourceIndex(BaseModel):
    group: str = Field(min_length=1, max_length=120)
    sections: list[SourceSection]
    group_id: str | None = None


class ReplyEntity(BaseModel):
    type: Literal["bold", "text_link"]
    offset: int
    length: int
    url: str | None = None


class FormattedReply(BaseModel):
    text: str = Field(description="Telegram message text.")
    entities: list[ReplyEntity] = Field(description="Formatting and links positioned in UTF-16 code units.")


def _units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def format_telegram_reply(data: ReplyInput) -> list[FormattedReply]:
    """Format one briefing or stats reply, splitting long link lists without dropping links."""
    heading = " ".join(data.heading.split())
    body = data.body.strip()
    if data.why_it_matters and not data.picks:
        body += f"\n\nWhy it matters · {data.why_it_matters}"
    if not heading or not body:
        raise TelegramError("Give the Telegram reply a title and a short message.")
    replies = [FormattedReply(text=f"{heading}\n\n{body}", entities=[
        ReplyEntity(type="bold", offset=0, length=_units(heading)),
    ])]
    for link in data.picks or data.links:
        label = " ".join(link.label.split())
        if not label:
            raise TelegramError("Give each Telegram link a short label.")
        prefix = f"\n{link.kind} · "
        reply = replies[-1]
        if _units(reply.text + prefix + label) > 4096:
            continued = f"{heading} (continued)"
            reply = FormattedReply(text=continued, entities=[
                ReplyEntity(type="bold", offset=0, length=_units(continued)),
            ])
            replies.append(reply)
        offset = _units(reply.text + prefix)
        reply.text += prefix + label
        reply.entities.append(ReplyEntity(type="text_link", offset=offset, length=_units(label), url=link.url))
    return replies


def format_source_index(data: SourceIndex) -> list[FormattedReply]:
    """Format numbered links in compact topic rows, retaining all links."""
    count = sum(len(section.links) for section in data.sections)
    if not count:
        return []
    heading = f"{data.group} · Sources"
    title = f"{heading}\n\n{count} original {'link' if count == 1 else 'links'}"
    pages = [FormattedReply(text=title, entities=[ReplyEntity(type="bold", offset=0, length=_units(heading))])]
    number = 0
    for section in data.sections:
        prefix = f"\n{' '.join(section.topic.split())} · "
        for link in section.links:
            number += 1
            label = str(number)
            page = pages[-1]
            if len(page.entities) >= 75 or _units(page.text + prefix + label) > 4096:
                page = FormattedReply(text=heading, entities=[ReplyEntity(type="bold", offset=0, length=_units(heading))])
                pages.append(page)
                prefix = f"\n{' '.join(section.topic.split())} · "
            page.entities.append(ReplyEntity(type="text_link", offset=_units(page.text + prefix),
                                             length=len(label), url=link.url))
            page.text += prefix + label
            prefix = " · "
    return pages


def _call(token: str, method: str, payload: dict, *, timeout: int = 15):
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
        raise TelegramError("Set TELEGRAM_BOT_TOKEN to the token supplied by BotFather.")
    try:
        response = requests.post(f"https://api.telegram.org/bot{token}/{method}",
                                 json=payload, timeout=timeout, allow_redirects=False)
        if method in {"sendRichMessage", "sendRichMessageDraft"} and response.status_code in (400, 404):
            raise TelegramRichRejected(f"Telegram rejected {method} (HTTP {response.status_code}).")
        if response.status_code >= 500:
            raise TelegramError(f"Telegram {method} returned HTTP {response.status_code}.")
        data = response.json()
    except (requests.RequestException, ValueError):
        raise TelegramError(f"Could not get a response from Telegram for {method}.") from None
    if response.ok and isinstance(data, dict) and data.get("ok") is True:
        return data.get("result")
    if response.status_code == 429:
        parameters = data.get("parameters") if isinstance(data, dict) else None
        retry_after = parameters.get("retry_after") if isinstance(parameters, dict) else None
        raise TelegramRateLimit(retry_after if type(retry_after) is int else None)
    if response.status_code == 401:
        raise TelegramError("Telegram rejected the bot token. Check the TELEGRAM_BOT_TOKEN secret.")
    if response.status_code == 409 and method == "getUpdates":
        raise TelegramError("This bot is already receiving updates elsewhere. Use a new bot for Digest.")
    if response.status_code in (400, 403) and method == "sendMessage":
        raise TelegramError("Check TELEGRAM_CHAT_ID and tap Start in your private chat with the bot.")
    raise TelegramError(f"Telegram rejected the request (HTTP {response.status_code}).")


def get_updates(token: str, offset: int | None = None, wait: int = 0) -> list[dict]:
    payload = {"allowed_updates": ["message"], "timeout": wait}
    if offset is not None:
        payload["offset"] = offset
    result = _call(token, "getUpdates", payload, timeout=wait + 15) if wait else _call(token, "getUpdates", payload)
    if not isinstance(result, list):
        raise TelegramError("Telegram did not return a list of updates.")
    return result


def private_chat_ids(token: str) -> list[int]:
    updates = get_updates(token)
    ids = set()
    for update in updates if isinstance(updates, list) else []:
        message = update.get("message") or {}
        chat = message.get("chat") or {}
        if chat.get("type") == "private" and isinstance(chat.get("id"), int):
            ids.add(chat["id"])
    return sorted(ids)


def _message_payload(chat_id: str, message: str, entities: list[ReplyEntity] | None) -> dict:
    if not re.fullmatch(r"[1-9][0-9]*", chat_id):
        raise TelegramError("Set TELEGRAM_CHAT_ID to the number for your private bot chat.")
    if not message.strip() or _units(message) > 4096:
        raise TelegramError("Telegram messages must contain between 1 and 4096 characters.")
    payload = {"chat_id": chat_id, "text": message, "link_preview_options": {"is_disabled": True}}
    if entities:
        payload["entities"] = [entity.model_dump(exclude_none=True) for entity in entities]
    return payload


def send_message(token: str, chat_id: str, message: str, *, entities: list[ReplyEntity] | None = None,
                 reply_to: int | None = None) -> int:
    payload = _message_payload(chat_id, message, entities)
    if reply_to is not None:
        payload["reply_parameters"] = {"message_id": reply_to}
    return _message_id(_send_with_rate_retry(token, "sendMessage", payload))


def _send_with_rate_retry(token: str, method: str, payload: dict):
    try:
        return _call(token, method, payload)
    except TelegramRateLimit as error:
        if error.retry_after is None or not 1 <= error.retry_after <= 5:
            raise
        # Telegram explicitly rejected this send. A timeout would leave delivery uncertain.
        sleep(error.retry_after)
        return _call(token, method, payload)


def _message_id(sent) -> int:
    if not isinstance(sent, dict) or not isinstance(sent.get("message_id"), int):
        raise TelegramError("Telegram did not return a message ID. Check your chat before retrying.")
    return sent["message_id"]


def send_rich_message(token: str, chat_id: str, html: str) -> int:
    return _message_id(_send_with_rate_retry(token, "sendRichMessage",
                                           {"chat_id": chat_id, "rich_message": {"html": html}}))


def send_rich_progress(token: str, chat_id: str, draft_id: int, html: str) -> None:
    _call(token, "sendRichMessageDraft",
          {"chat_id": int(chat_id), "draft_id": draft_id, "rich_message": {"html": html}})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["find-chat", "send-test"])
    args = parser.parse_args()
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    try:
        if args.action == "find-chat":
            ids = private_chat_ids(token)
            if len(ids) != 1:
                raise TelegramError("Open your bot's private chat, tap Start, and send it a message. "
                                    "Use a dedicated bot with only your chat, then run Find chat ID again.")
            result = f"Private chat ID: `{ids[0]}`"
        else:
            reply, = format_telegram_reply(ReplyInput(
                heading="Digest test message",
                body="Your Telegram connection is working. This is a formatting test.",
                links=[ReplyLink(kind="Source", label="Telegram Bot API", url="https://core.telegram.org/bots/api")],
            ))
            send_message(token, os.environ.get("TELEGRAM_CHAT_ID", "").strip(), reply.text, entities=reply.entities)
            result = "Telegram accepted the Digest test message."
    except TelegramError as error:
        raise SystemExit(str(error)) from None
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with Path(summary).open("a", encoding="utf-8") as handle:
            handle.write(result + "\n")
    else:
        print(result)


if __name__ == "__main__":
    main()
