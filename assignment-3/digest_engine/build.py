"""The engine run contract."""
from __future__ import annotations

import logging
import os
import re
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from . import agents, summary
from .canon import canonical_url, item_id
from .db import DB, ReleaseDB, now_iso, release_from_env
from .fetch import RawItem
from .fetch.captured import capture_times, ingest_captures
from .fetch.rss import fetch_rss
from .fetch.web import fetch_web
from .fetch.x_api import fetch_x, monthly_post_limit
from .fetch.youtube import fetch_youtube
from .llm import LLM, CapReached, ProviderError
from .net import Fetcher
from .simhash import is_near_dup, simhash
from .state import State, open_state, store_from_env

log = logging.getLogger("digest")
KEEP_DAYS = 30
FETCHERS = {"youtube": fetch_youtube, "rss": fetch_rss, "web": fetch_web}


@dataclass
class RunResult:
    status: str
    date: str = ""
    items: int = 0
    cost: float = 0.0
    errors: list[str] = field(default_factory=list)


def _status(st: State, state: str, error: str | None = None, *, window_end: str | None = None) -> None:
    st.write_json("meta/run-status.json", {"state": state, "at": now_iso(), "error": error, "windowEnd": window_end},
                  f"engine: run {state}")


def _record_run(st: State, reason: str, scope: str | None, dry_run: bool) -> None:
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    if dry_run or not run_id.isascii() or not run_id.isdigit():
        return
    details = {"reason": reason, "scope": scope}
    if scope and (target := re.fullmatch(r"(source|group)/([A-Za-z0-9_-]{1,64})", scope)):
        kind, ident = target.groups()
        try:
            doc = st.read_json(f"{kind}s/{ident}.json.enc") or {}
            details["name"] = doc.get("name" if kind == "group" else "title") or doc.get("handle") or doc.get("url")
        except Exception:
            log.warning("Could not read the target name for run history.")
    try:
        st.write_json(f"meta/engine-runs/{run_id}.json.enc", details, "engine: record run details")
    except Exception:
        log.warning("Could not save run history details.")


def _tz(settings: dict[str, Any]) -> ZoneInfo:
    for name in (settings.get("timezone"), os.environ.get("TZ"), "UTC"):
        try:
            if name:
                return ZoneInfo(name)
        except Exception:  # noqa: BLE001
            continue
    return ZoneInfo("UTC")


def _live(docs: list[tuple[str, Any]]) -> list[dict[str, Any]]:
    return [d for _, d in docs if isinstance(d, dict) and not d.get("deleted")]


def _source_identity(source: dict[str, Any]) -> tuple[str, str] | None:
    platform = source.get("platform")
    handle = source.get("handle")
    if platform == "x" and handle:
        return platform, handle.lower()
    url = source.get("feedUrl") or source.get("url")
    return (platform, url) if platform and url else None


def _restore_refollowed_cache(db: DB, source_docs: list[tuple[str, Any]],
                             sources: dict[str, Any], targets: dict[str, Any]) -> None:
    live_by_identity = defaultdict(list)
    for sid, source in sources.items():
        if identity := _source_identity(source):
            live_by_identity[identity].append(sid)
    deleted = sorted(
        (doc for _, doc in source_docs if isinstance(doc, dict) and doc.get("deleted") and doc.get("id")),
        key=lambda doc: doc.get("updatedAt") or "", reverse=True,
    )
    for old in deleted:
        matches = live_by_identity.get(_source_identity(old), [])
        if len(matches) == 1 and matches[0] in targets:
            db.restore_source_cache(old["id"], matches[0])


def should_skip(st: State, today: str, reason: str) -> bool:
    if reason in ("refresh", "summary"):
        return False
    latest = st.read_json("editions/latest.json.enc")
    if not latest or latest.get("date") != today:
        return False
    # The engine deletes capture files after ingest, so any remaining file is newer than builtAt.
    return not capture_times(st)


def _x_token(reason: str, manual: bool, dry_run: bool) -> str:
    mode = os.environ.get("X_API_ENABLED")
    enabled = mode == "true" or (mode == "manual" and reason == "refresh" and manual)
    return os.environ.get("X_TOKEN", "") if enabled and not dry_run else ""


def run(reason: str = "cron", dry_run: bool = False, window_end: str | None = None,
        request_at: str | None = None, source_id: str | None = None) -> RunResult:
    end = _parse_ts(window_end)
    if window_end and (reason != "refresh" or end is None):
        raise ValueError("The window end must be an ISO timestamp for a manual refresh.")
    group_id = None
    if source_id is not None:
        # The existing relay forwards an opaque target through source_id.
        if reason != "refresh" or end is None or not re.fullmatch(r"(?:group/)?[A-Za-z0-9_-]{1,64}", source_id):
            raise ValueError("Refresh needs a valid source or group and refresh window.")
        if source_id.startswith("group/"):
            group_id = source_id.removeprefix("group/")
            source_id = None
    store = store_from_env(dry_run)
    st = open_state(store, os.environ["DIGEST_PASSPHRASE"])
    settings = st.read_json("settings.json.enc") or {}
    tz = _tz(settings)
    now_local = datetime.now(tz)
    today = now_local.date().isoformat()
    if reason in ("refresh", "collect"):
        scope = f"group/{group_id}" if group_id else f"source/{source_id}" if source_id else None
        _record_run(st, reason, scope, dry_run)
    if should_skip(st, today, reason):
        log.info("skip: edition for %s exists and nothing new", today)
        return RunResult("skipped", today)

    if reason == "summary":
        return _run_summary(st, settings, request_at, dry_run)
    _status(st, "running", window_end=window_end)
    db_path = Path(os.environ.get("DIGEST_DB_PATH", "digest.db"))
    release = None if dry_run else release_from_env(st.key)
    try:
        if release:
            try:
                release.download(db_path)
            except Exception as e:
                raise RuntimeError("Could not load the saved item cache.") from e
        db = DB(db_path)
        try:
            x_token = _x_token(reason, end is not None, dry_run)
            res = _build(st, db, settings, now_local, today, end, x_token, release=release, source_id=source_id, group_id=group_id)
        finally:
            db.close()
    except Exception as e:
        _status(st, "failed", str(e)[:200], window_end=window_end)
        raise
    _status(st, "done", window_end=window_end)
    return res


def _run_summary(st: State, settings: dict[str, Any], request_at: str | None, dry_run: bool) -> RunResult:
    if not request_at or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", request_at):
        raise ValueError("Missing summary request time.")
    request_path = f"summary-requests/{re.sub(r'[^0-9]', '', request_at)}.json.enc"
    request = st.read_json(request_path) or {}
    if request.get("at") != request_at:
        raise ValueError("Could not find the selected posts. Request a new summary in Digest.")
    result: dict[str, Any] = {"at": request_at, "scope": request.get("scope", "home"), "state": "running", "steps": []}
    _record_run(st, "summary", result["scope"], dry_run)
    path = "meta/ai-summary.json.enc"
    previous = st.read_json(path)
    if previous and previous.get("state") == "done":
        previous_path = summary.scope_path(previous.get("scope", ""))
        if previous_path and st.read_json(previous_path) is None:
            st.write_json(previous_path, previous, "engine: retain previous summary")
    st.write_json(path, result, "engine: summary started")
    try:
        if settings.get("aiEnabled") is not True:
            raise ValueError("Turn on AI Summary in Digest first.")
        release = None if dry_run else release_from_env(st.key)
        db_path = Path(os.environ.get("DIGEST_DB_PATH", "digest.db"))
        if release:
            release.download(db_path)
        db = DB(db_path)
        try:
            llm = LLM.from_env(db, settings)
            if llm.state != "ready":
                raise ValueError(llm.message)
            db.mark_interrupted_uncertain()
            try:
                summary.generate(st, db, llm, request, result)
            finally:
                if release:
                    release.upload(db_path)
                result["spendMonthUsd"] = round(db.spend_month(), 6)
                result["month"] = now_iso()[:7]
        finally:
            db.close()
    except (ValueError, CapReached, ProviderError) as exc:
        result.pop("draft", None)
        result.update(state="failed", error=str(exc) or "AI monthly budget reached.")
        st.write_json(path, result, "engine: summary failed")
        return RunResult("failed", errors=[result["error"]])
    except Exception:
        result.pop("draft", None)
        result.update(state="failed", error="Could not complete the summary. Check the engine run in GitHub Actions.")
        st.write_json(path, result, "engine: summary failed")
        raise
    finally:
        try:
            request_file = st.store.get(request_path)
            if request_file:
                st.store.delete(request_path, request_file[1], "engine: processed summary request")
        except Exception:
            log.warning("Could not remove the completed summary request file.")
    result["state"] = "done"
    scoped_path = summary.scope_path(result["scope"])
    if scoped_path:
        st.write_json(scoped_path, result, "engine: save summary for this view")
    st.write_json(path, result, "engine: summary completed")
    return RunResult("done", items=len(result["sources"]), cost=llm.spent_run)


DEFAULT_LOOKBACK_DAYS = 7


def lookback_days(source: dict[str, Any] | None, settings: dict[str, Any]) -> int:
    """Per-source override, else settings, else 7; clamped to 1..30."""
    for v in ((source or {}).get("lookbackDays"), settings.get("lookbackDays")):
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return max(1, min(30, int(v)))
    return DEFAULT_LOOKBACK_DAYS


def _parse_ts(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def within_window(published_at: str | None, first_seen: str | None, days: int, now: datetime) -> bool:
    """Keep items whose publishedAt (or first-seen time when unknown) is within the last `days` days."""
    ts = _parse_ts(published_at) or _parse_ts(first_seen)
    if ts is None:
        return True  # no time at all: treat as just seen
    return ts >= now - timedelta(days=days)


def _build(st: State, db: DB, settings: dict[str, Any], now_local: datetime, today: str,
           window_end: datetime | None = None, x_token: str = "", *, release: ReleaseDB | None = None,
           source_id: str | None = None, group_id: str | None = None) -> RunResult:
    db.mark_interrupted_uncertain()
    source_docs = st.read_dir_docs("sources")
    sources = {s["id"]: s for s in _live(source_docs)}
    groups = sorted(_live(st.read_dir_docs("groups")), key=lambda g: (g.get("order", 0), g.get("name", "")))
    result = RunResult("done", today)

    scoped = source_id is not None or group_id is not None
    if group_id is not None:
        group = next((g for g in groups if g["id"] == group_id), None)
        if group is None:
            raise ValueError("This group no longer exists.")
        targets = {sid: sources[sid] for sid in group.get("sourceIds", []) if sid in sources}
        if not targets:
            raise ValueError("This group has no followed sources.")
    elif source_id is not None:
        if source_id not in sources:
            raise ValueError("This source is no longer followed.")
        targets = {source_id: sources[source_id]}
    else:
        targets = sources

    _restore_refollowed_cache(db, source_docs, sources, targets)

    # 1. fetch
    fetcher = Fetcher()
    raw: list[RawItem] = []
    for s in targets.values():
        fn = FETCHERS.get(s.get("platform", ""))
        if fn is None:
            continue  # X API and browser captures are handled separately.
        try:
            if window_end is not None and s.get("platform") == "rss":
                raw.extend(fetch_rss(s, fetcher, db, full_feed=True))
            else:
                raw.extend(fn(s, fetcher, db))
            db.record_health(s["id"], True, None)
        except Exception as e:  # noqa: BLE001
            message = str(e) if re.fullmatch(r"HTTP [1-5][0-9]{2}", str(e)) else type(e).__name__
            db.record_health(s["id"], False, message)
            result.errors.append(f"{s['id']}: {message}")
    cap_items, cap_files = [], []
    if not scoped or any(src.get("platform") == "reddit" for src in targets.values()):
        cap_items, cap_files = ingest_captures(st, targets)
        if scoped:
            # Mixed batches may also contain posts for other sources. Leave them for the next general run.
            cap_files = []
    raw.extend(cap_items)
    x_status = None
    x_progress = {}
    if x_token and any(src.get("platform") == "x" for src in targets.values()):
        try:
            x_items, x_status, x_progress = fetch_x(st, db, x_token, list(targets.values()), window_end,
                                                     lookback={sid: lookback_days(src, settings) for sid, src in targets.items()},
                                                     post_limit=monthly_post_limit(settings.get("xMonthlyLimitUsd")))
            raw.extend(x_items)
        except Exception:  # An unreadable or unwritable budget blocks paid calls.
            log.warning("X sync could not use its saved state.")
            x_status = {"message": "X sync unavailable. Using cached posts."}

    # 2. dedup (item id + simhash)
    hashes = db.recent_simhashes()
    now_utc = datetime.now(timezone.utc)
    for r in raw:
        source = sources.get(r["sourceId"])
        days = lookback_days(source, settings)
        if not within_window(r.get("publishedAt"), None, days, window_end or now_utc):
            continue
        url = canonical_url(r["url"])
        iid = item_id(url)
        edits = r.get("xEditHistory", [])
        body = f"{r['title']} {r.get('text', '')}"
        if len(edits) > 1:
            # Text similarity must never suppress a newer version of the same X post.
            versions = list(dict.fromkeys(item_id(f"{url.rsplit('/', 1)[0]}/{edit}") for edit in edits))
            db.add_item({**r, "itemId": iid, "url": url}, simhash(body))
            db.link_x_edits(versions)
            continue
        if db.has_item(iid):
            continue
        h = simhash(body)
        if len(body.split()) >= 8 and is_near_dup(h, hashes):
            continue
        hashes.append(h)
        db.add_item({**r, "itemId": iid, "url": url}, h)
    for (sid, handle), progress in x_progress.items():
        db.save_x_sync(sid, handle, progress)

    # 3. assemble groups
    llm = LLM.from_env(db, {**settings, "aiEnabled": False})
    is_sunday = now_local.weekday() == 6
    grouped_ids = {sid for g in groups for sid in g.get("sourceIds", [])}
    ungrouped = [sid for sid in sources if sid not in grouped_ids]
    plan: list[dict[str, Any]] = list(groups)
    if ungrouped:
        plan.append({"id": "ungrouped", "name": "Ungrouped", "emoji": "ðŸ“¥", "sourceIds": ungrouped,
                     "settings": {"length": "short", "frequency": "daily"}})

    group_items: dict[str, dict[str, list[dict[str, Any]]]] = {}
    cached_items: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for g in plan:
        weekly = (g.get("settings") or {}).get("frequency") == "weekly"
        if weekly and not is_sunday and window_end is None:
            continue
        pending_limit = 0 if window_end is not None else (60 if weekly else 30)
        source_items = {}
        for sid in g.get("sourceIds", []):
            if sid not in sources:
                continue
            query = (sid, pending_limit)
            if query not in cached_items:
                days = lookback_days(sources[sid], settings)
                if window_end is not None:
                    cached_items[query] = db.items_in_window(sid, window_end - timedelta(days=days), window_end)
                else:
                    cached_items[query] = [it for it in db.pending_items(sid, today, pending_limit)
                                           if within_window(it.get("published_at"), it.get("fetched_at"), days, now_utc)]
            source_items[sid] = cached_items[query]
        group_items[g["id"]] = source_items

    # 4. source agent: each unique item once, batched per source
    bullets: dict[str, str] = {}
    by_source: dict[str, dict[str, dict[str, Any]]] = {}
    for srcmap in group_items.values():
        for sid, its in srcmap.items():
            for it in its:
                by_source.setdefault(sid, {})[it["item_id"]] = it
    for sid, its in by_source.items():
        if llm.state != "ready":
            break
        try:
            bullets.update(agents.summarise_items(llm, list(its.values())))
        except (CapReached, ProviderError):
            pass
        except Exception as e:  # noqa: BLE001
            result.errors.append(f"llm {sid}: {e}")

    # 5. group editor + edition
    ed_groups: list[dict[str, Any]] = []
    candidates: list[tuple[str, str, str, str]] = []
    meta_items: dict[str, list[str]] = {}
    for g in plan:
        weekly = (g.get("settings") or {}).get("frequency") == "weekly"
        eg: dict[str, Any] = {"groupId": g["id"], "name": g.get("name", ""), "emoji": g.get("emoji", ""),
                              "summary": None, "sources": []}
        if g["id"] not in group_items:
            eg["note"] = "weekly Â· next Sun" if weekly else None
            ed_groups.append(eg)
            continue
        lines: list[tuple[str, str, str]] = []
        for sid in g.get("sourceIds", []):
            s = sources.get(sid)
            if not s:
                continue
            items_out = []
            for it in group_items[g["id"]].get(sid, []):
                b = bullets.get(it["item_id"])
                entry = {"itemId": it["item_id"], "title": it["title"], "bullet": b, "url": it["url"],
                         "publishedAt": it["published_at"], "seenAt": it["fetched_at"], "summarised": b is not None}
                if s.get("platform") == "x" and it["text"]:
                    entry["text"] = it["text"]
                items_out.append(entry)
                meta_items.setdefault(it["item_id"], [])
                if g["id"] not in meta_items[it["item_id"]]:
                    meta_items[it["item_id"]].append(g["id"])
                if b:
                    lines.append((it["item_id"], it["title"], b))
                    candidates.append((it["item_id"], g["id"], it["title"], b))
            eg["sources"].append({"sourceId": sid, "title": s.get("title", ""), "platform": s.get("platform", ""),
                                  "items": items_out})
        if lines and llm.state == "ready" and (not weekly or is_sunday):
            try:
                eg["summary"] = agents.group_summary(llm, g, lines[:40])
            except (CapReached, ProviderError):
                pass
            except Exception as e:  # noqa: BLE001
                result.errors.append(f"group {g['id']}: {e}")
        ed_groups.append(eg)

    top: list[dict[str, str]] = []
    seen_c: set[str] = set()
    uniq = [c for c in candidates if not (c[0] in seen_c or seen_c.add(c[0]))]  # type: ignore[func-returns-value]
    if uniq and llm.state == "ready":
        try:
            top = agents.front_page(llm, uniq)
        except (CapReached, ProviderError):
            pass
        except Exception as e:  # noqa: BLE001
            result.errors.append(f"front: {e}")

    built = now_iso()
    edition = {"v": 1, "date": today, "builtAt": built, "model": llm.model, "top": top,
               "groups": ed_groups, "costUsd": round(llm.spent_run, 6)}
    if window_end is not None:
        edition["window"] = {"days": lookback_days(sources.get(source_id), settings), "end": window_end.isoformat()}
    edition["ai"] = {"provider": llm.provider, "state": llm.state, "message": llm.message}
    if x_status is not None:
        edition["xApi"] = x_status
    meta = {"v": 1, "date": today, "builtAt": built,
            "items": [{"itemId": i, "groupIds": gids} for i, gids in meta_items.items()]}
    aliases = db.x_edit_aliases()
    if aliases:
        edition["itemAliases"] = aliases
        meta["itemAliases"] = aliases
    health = {"v": 1, "at": built, "sources": [
        {"sourceId": h["source_id"], "ok": bool(h["ok"]), "lastOkAt": h["last_ok_at"], "error": h["error"],
         "consecutiveFailures": h["consecutive_failures"]} for h in db.health_rows() if h["source_id"] in sources],
        "spendMonthUsd": round(db.spend_month(), 6), "capUsd": llm.cap_usd}

    # Persist collected items and cursors before exposing the edition or deleting captures.
    db.mark_edition(list(meta_items), today)
    if release:
        try:
            release.upload(db.path)
        except Exception as e:
            raise RuntimeError("Could not save the updated item cache. The previous edition is still available.") from e

    # 6. commit
    st.write_json(f"editions/{today}.json.enc", edition, f"engine: edition {today}")
    st.write_json("editions/latest.json.enc", edition, "engine: latest edition")
    st.write_json("meta/health.json.enc", health, "engine: health")
    st.write_json("meta/latest.json.enc", meta, "engine: meta")
    for path, sha in cap_files:
        st.store.delete(path, sha, "engine: ingested capture")
    prune_editions(st, date.fromisoformat(today))

    result.items = len(meta_items)
    result.cost = llm.spent_run
    return result


def prune_editions(st: State, today: date) -> list[str]:
    cutoff = today - timedelta(days=KEEP_DAYS)
    removed = []
    for e in st.store.list_dir("editions"):
        stem = e["name"].removesuffix(".json.enc")
        try:
            d = date.fromisoformat(stem)
        except ValueError:
            continue
        if d < cutoff:
            st.store.delete(e["path"], e["sha"], "engine: prune old edition")
            removed.append(e["path"])
    return removed
