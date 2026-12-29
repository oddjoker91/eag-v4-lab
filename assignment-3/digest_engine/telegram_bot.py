"""Run the private Digest Telegram listener with outbound HTTPS only."""
from __future__ import annotations

import logging
import os
from pathlib import Path
import re
import signal
import sqlite3
import time
from datetime import datetime, timezone
from threading import Event, Thread
from uuid import uuid4

from . import edition_archive, semantic_search, telegram_cards, telegram_history
from .briefing_agent import run_briefing
from .briefing_tools import X_HANDLE_MENTION, BriefingToolError, ConfirmXHandle, get_digest_stats, list_digest_groups
from .crypto import decrypt_json, encrypt_json
from .db import DB
from .llm import CapReached, LLM, ProviderError
from .local_trace import LATEST_TRACE, migrate_trace, start_trace_server, write_trace
from .state import State, open_state, store_from_env
from .telegram import (
    ReplyInput, SourceIndex, TelegramError, TelegramRichRejected, format_source_index, format_telegram_reply,
    get_updates, send_message, send_rich_message, send_rich_progress,
)

log = logging.getLogger("digest.telegram")
COMMAND_HELP = (
    "/groups — List groups\n"
    "/stats — Show usage\n"
    "/digest AVB — Get a group briefing\n"
    "/digest Ungrouped — Cover sources outside groups\n"
    "/digest @handle — Summarize a followed X account"
)


def reply_for_command(state: State, text: str, db: DB | None = None) -> ReplyInput | None:
    if re.fullmatch(r"(?:hi|hello|hey)(?: there)?[\s.!?👋🙂]*", text.strip(), re.IGNORECASE):
        return ReplyInput(heading="Hi! I’m Digest.", body=COMMAND_HELP)
    parts = text.split(maxsplit=1)
    if not parts or not parts[0].startswith("/"):
        return None
    command = parts[0].split("@", 1)[0].casefold()
    if command == "/groups":
        groups = list_digest_groups(state)
        return ReplyInput(heading="Digest groups",
                          body="\n".join(f"• {group.name}" for group in groups) or "No groups yet.")
    if command == "/stats":
        stats = get_digest_stats(state, db)
        x = stats.x_estimated_spend_usd
        return ReplyInput(heading="Digest stats", body="\n".join([
            f"Latest refresh · {stats.refresh_status or 'Unknown'}",
            f"Usage month (UTC) · {stats.month_utc}",
            f"X requests · {stats.x_requests if stats.x_requests is not None else 'Unavailable'}",
            f"X posts · {stats.x_posts_returned if stats.x_posts_returned is not None else 'Unavailable'}",
            f"X estimated spend · {f'${x:.3f}' if x is not None else 'Unavailable'}",
            f"X budget · ${stats.x_budget_usd:.2f}",
            f"AI estimated spend on this Mac · "
            f"{f'${stats.ai_estimated_spend_usd:.4f}' if stats.ai_estimated_spend_usd is not None else 'Unavailable'}",
        ]))
    if command == "/digest":
        return None
    return ReplyInput(heading="Digest commands", body=COMMAND_HELP)


def handle_update(state: State, token: str, chat_id: str, update: dict, db: DB, trace_file: Path | None = None,
                  *, archive_path: Path | None = None, rich_delivery: bool = False) -> None:
    message = update.get("message") or {}
    chat = message.get("chat") or {}
    text = message.get("text")
    if chat.get("type") != "private" or str(chat.get("id")) != chat_id or not isinstance(text, str) or not text.strip():
        return

    progress_text = None
    unconfirmed_steps = []
    reply_to = (message.get("reply_to_message") or {}).get("message_id")
    run_id = update.get("update_id")
    draft_id = (run_id % 2_147_483_646) + 1 if type(run_id) is int else 1
    prep_attempted = False
    drafts_enabled = rich_delivery
    last_draft_at = float("-inf")
    history = {
        "update_id": run_id, "attempt_id": uuid4().hex,
        "received_at": datetime.now(timezone.utc).isoformat(timespec="microseconds"),
        "sent_at": message.get("date"), "request": text, "reply_to_message_id": reply_to,
        "request_message_id": message.get("message_id"),
        "outcome": "in_progress", "replies": [], "pending_reply": None,
    }

    def save_history() -> None:
        if trace_file is not None and type(run_id) is int:
            try:
                telegram_history.save(trace_file.with_name(telegram_history.FILENAME), state.key, run_id, history)
            except (OSError, ValueError, TypeError, sqlite3.Error):
                log.warning("Could not save the Telegram request history.")

    def post_page(page, *, kind: str, reply_to: int | None = None, html: str | None = None) -> int:
        outgoing = {**page.model_dump(mode="json"), "reply_to_message_id": reply_to, "kind": kind}
        if html:
            outgoing["rich_html"] = html
        history["pending_reply"] = outgoing
        save_history()
        message_id = (send_rich_message(token, chat_id, html) if html else
                      send_message(token, chat_id, page.text, entities=page.entities, reply_to=reply_to))
        history["replies"].append({**outgoing, "message_id": message_id})
        history["pending_reply"] = None
        save_history()
        return message_id

    def progress(message: str) -> None:
        nonlocal progress_text, prep_attempted, drafts_enabled, rich_delivery, last_draft_at
        if message == progress_text:
            return
        if rich_delivery and not prep_attempted:
            plan = next((event for event in trace_events if event["event"] == "plan"), None)
            if plan and plan.get("groups"):
                prep_attempted = True
                try:
                    send_rich_message(token, chat_id, telegram_cards.preparation(plan))
                except TelegramRichRejected:
                    rich_delivery = drafts_enabled = False
                except TelegramError as error:
                    log.warning("Could not confirm Telegram preparation card delivery. %s", error)
        if drafts_enabled:
            now = time.monotonic()
            if now - last_draft_at < 1:
                return
            last_draft_at = now
            try:
                send_rich_progress(token, chat_id, draft_id, telegram_cards.processing(trace_events))
            except TelegramRichRejected:
                drafts_enabled = False
            except TelegramError as error:
                record({"event": "progress_delivery_unconfirmed", "message": str(error)})
                return
            else:
                progress_text = message
                return
        earlier = "\n\n".join(unconfirmed_steps[-3:])
        outgoing = f"Earlier progress · delivery unconfirmed\n{earlier}\n\n{message}" if earlier else message
        try:
            send_message(token, chat_id, outgoing)
            progress_text = message
            unconfirmed_steps.clear()
        except TelegramError as error:
            unconfirmed_steps.append(message)
            record({"event": "progress_delivery_unconfirmed", "message": str(error)})
            log.warning("Could not confirm Telegram progress delivery. %s", error)

    def send(reply: ReplyInput, sources: SourceIndex | None = None) -> list[int]:
        nonlocal rich_delivery, drafts_enabled
        pages = format_telegram_reply(reply)
        log.info("format_telegram_reply returned %d message(s) with %d source link(s)", len(pages), len(reply.links))
        inline_sources = False
        messages = []
        if rich_delivery and len(pages) == 1 and trace_events[-1].get("tool") == "send_group_briefing":
            html, inline_sources = telegram_cards.digest(reply, sources, trace_events)
            try:
                messages = [post_page(pages[0], kind="reply", html=html)]
            except TelegramRichRejected:
                rich_delivery = drafts_enabled = inline_sources = False
        if not messages:
            messages = [post_page(page, kind="reply") for page in pages]
        if sources:
            topics = {}
            for section in sources.sections:
                topics.setdefault(section.topic, []).extend(section.post_ids)
            context = {"group_id": sources.group_id, "topics": topics}

            def remember(ids: list[int]) -> None:
                if sources.group_id:
                    db.save_telegram_briefing(chat_id, ids, context)

            remember(messages)
            if inline_sources:
                return messages
            index = format_source_index(sources)
            log.info("format_source_index returned %d reply message(s) with %d source link(s)",
                     len(index), sum(len(section.links) for section in sources.sections))
            for page in index:
                message_id = post_page(page, kind="sources", reply_to=messages[0])
                messages.append(message_id)
                remember([message_id])
        return messages

    trace_events = []

    def record(event: dict) -> None:
        previous = trace_events[-1] if trace_events else {}
        event = {"step": previous.get("step", "0"), "total": previous.get("total"),
                 "at": datetime.now(timezone.utc).isoformat(), **event}
        trace_events.append(event)
        if trace_file is not None:
            try:
                write_trace(trace_file, state.key, trace_events)
            except OSError:
                log.warning("Could not save the local briefing trace.")

    record({"event": "step", "step": "0", "message": "Telegram message received",
            "sent_at": message.get("date")})
    save_history()
    try:
        reply = None
        answer = text.strip().casefold().rstrip(".!")
        if isinstance(reply_to, int) and answer in {"yes", "no"}:
            envelope = db.consume_handle_confirmation(chat_id, reply_to)
            if not envelope:
                reply = ReplyInput(heading="No pending confirmation", body="Send your request again to pick an X account.")
            else:
                payload = decrypt_json(state.key, f"local/handle-confirmation/{chat_id}/{reply_to}", envelope)
                if payload["expires_at"] <= time.time():
                    reply = ReplyInput(heading="Confirmation expired", body="Send your original request again.")
                elif answer == "no":
                    reply = ReplyInput(heading="Cancelled", body="Send a new request whenever you’re ready.")
                else:
                    text, reply_to = payload["request"], payload["reply_to"]
                    history["confirmed_request"] = text
                    record({"event": "decision", "message": "User confirmed the corrected X handle"})
        reply = reply or reply_for_command(state, text, db)
        if reply:
            record({"event": "step", "step": "1", "total": 1, "message": "Sending a direct reply"})
            send(reply)
            record({"event": "briefing_complete"})
            history["outcome"] = "briefing_complete"
            return
        progress("Step 0/… · Telegram message received")
        settings = state.read_json("settings.json.enc") or {}
        provider = os.environ.get("DIGEST_AI_PROVIDER") or settings.get("aiProvider", "gemini")
        llm = LLM.from_env(db, {**settings, "aiEnabled": True, "aiProvider": provider})
        history.update(provider=llm.provider, model=llm.model)
        save_history()
        if llm.state != "ready":
            raise BriefingToolError(llm.message.replace("the engine’s GitHub Actions secrets", "the Mac’s .env.telegram file"))
        context = {}
        if isinstance(reply_to, int):
            context["reply_context"] = db.telegram_briefing(chat_id, reply_to) or {}
        if archive_path:
            context["archive_path"] = archive_path
        run_briefing(state, llm, text, settings.get("timezone") or "Asia/Kolkata", send,
                     trace=record, progress=progress, **context)
        history["outcome"] = "briefing_complete"
    except TelegramError as error:
        history.update(outcome="delivery_uncertain", delivery_error=str(error))
        if trace_events:
            record({"event": "delivery_uncertain", "message": str(error)})
        # A timeout can occur after Telegram accepts a send. Avoid an automatic duplicate.
        log.warning("Reply delivery could not be confirmed. %s", error)
    except ConfirmXHandle as correction:
        corrected = X_HANDLE_MENTION.sub(
            lambda match: correction.suggested if match[1].casefold() == correction.typed else match[0], text,
        )
        try:
            prompt = ReplyInput(heading=f"Did you mean {correction.suggested}?",
                                body="Reply to this message with Yes or No within 10 minutes.")
            prompt_id = send(prompt)[0]
            payload = {"request": corrected, "reply_to": reply_to, "expires_at": time.time() + 600}
            sealed = encrypt_json(state.key, f"local/handle-confirmation/{chat_id}/{prompt_id}", payload)
            db.save_telegram_briefing(chat_id, [prompt_id], {"handle_confirmation": sealed})
            history["outcome"] = "confirmation_requested"
            record({"event": "confirmation_requested", "message": str(correction)})
        except TelegramError as delivery:
            history.update(outcome="delivery_uncertain", delivery_error=str(delivery))
            record({"event": "delivery_uncertain", "message": str(delivery)})
            log.warning("Could not confirm Telegram prompt delivery. %s", delivery)
        except (OSError, ValueError, sqlite3.Error):
            history["outcome"] = "briefing_failed"
            record({"event": "briefing_failed", "message": "Could not save the handle confirmation. Try again."})
            log.warning("Could not save the Telegram handle confirmation.")
    except (BriefingToolError, ProviderError, CapReached) as error:
        history.update(outcome="briefing_failed", error=str(error) or "The monthly AI budget has been reached.")
        if trace_events:
            record({"event": "briefing_failed", "error_type": type(error).__name__,
                    "message": str(error) or "The monthly AI budget has been reached."})
        try:
            send(ReplyInput(heading="Digest briefing", body=str(error) or "The monthly AI budget has been reached."))
        except TelegramError as delivery:
            history["delivery_error"] = str(delivery)
            record({"event": "delivery_uncertain", "message": str(delivery)})
            log.warning("Reply delivery could not be confirmed. %s", delivery)
    except Exception as error:
        history.update(outcome="briefing_failed", error=f"Request failed ({type(error).__name__}).")
        record({"event": "briefing_failed"})
        log.warning("Could not process a Digest command. Check GitHub access and bot configuration.")
        try:
            send(ReplyInput(heading="Digest unavailable", body="Could not complete the request. Check the bot logs and try again."))
        except TelegramError as delivery:
            history["delivery_error"] = str(delivery)
            record({"event": "delivery_uncertain", "message": str(delivery)})
            log.warning("Reply delivery could not be confirmed. %s", delivery)
    finally:
        if history["outcome"] == "in_progress":
            history["outcome"] = "interrupted"
        history["finished_at"] = datetime.now(timezone.utc).isoformat()
        save_history()
        if trace_file is not None:
            try:
                archive = trace_file.parent / "telegram-traces"
                archive.mkdir(mode=0o700, exist_ok=True)
                if isinstance(run_id, int):
                    name = f"{run_id}.json.enc"
                    path = archive / name
                    pending = path.with_suffix(".tmp")
                    pending.write_text(encrypt_json(state.key, f"local/telegram-traces/{name}", trace_events),
                                       encoding="utf-8")
                    pending.replace(path)
                    for old in sorted(archive.glob("*.json.enc"), key=lambda file: file.stat().st_mtime,
                                      reverse=True)[100:]:
                        old.unlink()
            except (OSError, ValueError, TypeError):
                log.warning("Could not archive the Telegram request trace.")


def poll(state: State, token: str, chat_id: str, cursor: Path, stop: Event, db: DB) -> None:
    try:
        offset = int(cursor.read_text(encoding="ascii"))
    except FileNotFoundError:
        offset = None
    started = int(time.time()) if offset is None else 0
    while not stop.is_set():
        try:
            updates = get_updates(token, offset, wait=25)
        except TelegramError as error:
            log.warning("Telegram polling failed. %s", error)
            stop.wait(10)
            continue
        for update in sorted(updates, key=lambda entry: entry["update_id"]):
            if stop.is_set():
                return
            update_id = update["update_id"]
            if offset is not None and update_id < offset:
                continue
            # A new install ignores the backlog from before the bot started.
            if (update.get("message") or {}).get("date", 0) >= started:
                archive = cursor.with_name(edition_archive.FILENAME) if os.getenv("DIGEST_EDITION_ARCHIVE", "1") != "0" else None
                handle_update(state, token, chat_id, update, db, cursor.with_name(LATEST_TRACE),
                              archive_path=archive, rich_delivery=os.getenv("DIGEST_TELEGRAM_RICH", "1") != "0")
            offset = update_id + 1
            pending = cursor.with_suffix(".tmp")
            pending.write_text(str(offset), encoding="ascii")
            pending.replace(cursor)


def sync_archive(state: State, path: Path, stop: Event) -> None:
    while not stop.is_set():
        try:
            imported = edition_archive.sync(state, path)
            if imported:
                log.info("Imported %d Digest editions into the local archive.", imported)
        except Exception as error:
            log.warning("Digest archive import failed (%s). Will retry.", type(error).__name__)
        try:
            while not stop.is_set() and semantic_search.fill_embeddings(path):
                pass
        except Exception as error:
            log.warning("Local embedding indexing unavailable (%s). Will retry.", type(error).__name__)
        stop.wait(300)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    required = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "STATE_REPO", "STATE_TOKEN", "DIGEST_PASSPHRASE"]
    missing = [name for name in required if not os.environ.get(name, "").strip()]
    if missing:
        raise SystemExit("Missing bot settings: " + ", ".join(missing))
    token = os.environ["TELEGRAM_BOT_TOKEN"].strip()
    chat_id = os.environ["TELEGRAM_CHAT_ID"].strip()
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token) or not re.fullmatch(r"[1-9][0-9]*", chat_id):
        raise SystemExit("Check the bot token and numeric private chat ID.")
    try:
        state = open_state(store_from_env(False), os.environ["DIGEST_PASSPHRASE"])
    except Exception:
        raise SystemExit("Could not unlock Digest state. Check STATE_REPO, STATE_TOKEN, and DIGEST_PASSPHRASE.") from None
    cursor = Path(os.environ.get("DIGEST_TELEGRAM_CURSOR", "/var/lib/digest/offset"))
    cursor.parent.mkdir(parents=True, exist_ok=True)
    stop = Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    db = DB(cursor.parent / "bot.db")
    dashboard = None
    try:
        if os.getenv("DIGEST_EDITION_ARCHIVE", "1") != "0":
            archive_state = State(store_from_env(False), state.key)
            Thread(target=sync_archive, args=(archive_state, cursor.with_name(edition_archive.FILENAME), stop),
                   name="digest-edition-archive", daemon=True).start()
        try:
            trace_path = cursor.with_name(LATEST_TRACE)
            migrate_trace(trace_path, state.key)
            dashboard = start_trace_server(trace_path, host=os.getenv("DIGEST_TRACE_HOST", "127.0.0.1"))
        except (OSError, ValueError):
            log.warning("Could not start the local trace dashboard. Telegram commands are still available.")
        log.info("Listening for private Telegram commands.")
        db.mark_interrupted_uncertain()
        poll(state, token, chat_id, cursor, stop, db)
    finally:
        if dashboard is not None:
            dashboard.shutdown()
            dashboard.server_close()
        db.close()


if __name__ == "__main__":
    main()
