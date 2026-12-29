"""Native Telegram rich-message layouts using the briefing's public trace."""
from __future__ import annotations

from datetime import datetime
from html import escape

from .telegram import ReplyInput, SourceIndex

INLINE_SOURCE_LIMIT = 20


def _text(value) -> str:
    return escape(str(value))


def _p(value) -> str:
    return f"<p>{_text(value)}</p>"


def _date(value: str | None) -> str | None:
    return datetime.fromisoformat(value).strftime("%d %b, %H:%M %Z").strip() if value else None


def preparation(plan: dict) -> str:
    names = " · ".join(group["name"] for group in plan["groups"])
    since, until = _date(plan.get("since")), _date(plan.get("until"))
    dates = f"{since} to {until}" if since and until else f"Since {since}" if since else f"Before {until}" if until else "Latest cached edition"
    resources = ", ".join(plan["resources"])
    return (
        "<h3>🔎 Preparing your digest</h3>" + _p(dates) + _p(names)
        + _p(f"Platforms · {plan['platforms']}")
        + (_p(f"Topic · {plan['topic']}") if plan.get("topic") else "")
        + _p("I’ll prepare one combined briefing." if plan.get("combine_groups") else "I’ll prepare a briefing per group.")
        + _p(f"Resources · {resources}")
    )


def processing(events: list[dict]) -> str:
    steps = [event for event in events if event["event"] == "step"]
    current = steps[-1]
    total = current.get("total")
    number = int(str(current.get("step") or "0").split(".", 1)[0])
    completed = min(10, 10 * max(number - 1, 0) // total) if total else 0
    meter = f"<p><code>{'■' * completed}{'□' * (10 - completed)}</code> Step {number}/{total or '…'}</p>"
    recent = [event for event in steps if str(event["step"]).split(".", 1)[0] not in {"0", "1", "2"}][-4:]
    if not recent:
        recent = steps[-1:]
    checklist = "".join(f"<li>{'◉' if event is recent[-1] else '✓'} {_text(event['message'].splitlines()[0])}</li>"
                        for event in recent)
    search = next((event["result"] for event in reversed(events)
                   if event["event"] == "tool_result" and event.get("tool") == "digest_semantic_search"), None)
    metrics = ""
    if search:
        metrics = _p(f"BM25 {search['keyword_hits']} · Semantic {search['vector_hits']} · "
                     f"Fusion {search['shortlisted']}/{search['fusion_top_k']} · "
                     f"{search['vector_coverage']}/{search['eligible']} embedded")
    return f"<h3>⚙ Processing digest</h3>{meter}<ul>{checklist}</ul>{metrics}"


def digest(reply: ReplyInput, sources: SourceIndex | None, events: list[dict]) -> tuple[str, bool]:
    plan = next((event for event in events if event["event"] == "plan"), {})
    names = {group["id"]: group["name"] for group in plan.get("groups", [])}
    send_call = next((event for event in reversed(events)
                      if event["event"] == "tool_call" and event.get("tool") == "send_group_briefing"), {})
    group_id = send_call.get("arguments", {}).get("group_id")
    by_group: dict[str, list[dict]] = {}
    for event in events:
        if event["event"] == "tool_result" and event.get("tool") == "read_group_posts":
            ident = event["arguments"]["group_id"]
            if group_id is None or group_id == ident:
                by_group[ident] = event["result"]["posts"]
    scanned = {(post.get("platform"), post.get("canonical_id") or post["id"])
               for posts in by_group.values() for post in posts}
    linked = {link.url for section in sources.sections for link in section.links} if sources else set()
    linked.update(link.url for link in reply.picks or reply.links)
    html = [f"<h2>{_text(reply.heading)}</h2>"]
    if by_group:
        html.append(
            "<table><tr><th>Groups</th><th>Posts scanned</th><th>Posts selected</th></tr>"
            f"<tr><td>{len(by_group)}</td><td>{len(scanned)}</td><td>{len(linked)}</td></tr></table>"
        )
    footer_prefixes = ("Digest updated", "Digest update time unavailable", "Imported editions", "Results cover imported")
    footer = []
    for line in reply.body.splitlines():
        if line.startswith(footer_prefixes):
            footer.append(line)
        elif line.strip():
            html.append(_p(line))
    def links(items):
        return "".join(f'<p><a href="{_text(link.url)}">{_text(link.label)} ↗</a></p>' for link in items)

    if reply.picks:
        html.append(f"<h4>{len(reply.picks)} quick picks</h4>")
        html.append(links(reply.picks[:3]))
        if len(reply.picks) > 3:
            html.append(f"<details><summary>Show {len(reply.picks) - 3} more</summary>"
                        f"{links(reply.picks[3:])}</details>")
    else:
        html.append(links(reply.links))
        if reply.why_it_matters:
            html.append(f"<p><b>Why it matters</b> · {_text(reply.why_it_matters)}</p>")
    inline = bool(sources and sum(len(section.links) for section in sources.sections) <= INLINE_SOURCE_LIMIT)
    if sources and inline:
        html.append("<details><summary>Source links</summary>")
        number = 0
        for section in sources.sections:
            links = []
            for link in section.links:
                number += 1
                links.append(f'<a href="{_text(link.url)}">{number}</a>')
            html.append(f"<p><b>{_text(section.topic)}</b> · {' · '.join(links)}</p>")
        html.append("</details>")
    if len(by_group) > 1:
        html.append("<h4>Group coverage</h4>")
        for ident, posts in by_group.items():
            selected = len({post["url"] for post in posts if post["url"] in linked})
            label = f"{len(posts)} scanned · {selected} selected" if posts else "No cached posts"
            html.append(_p(f"{names.get(ident, ident)} · {label}"))
    if footer:
        html.append("<hr>")
        html.extend(_p(line) for line in footer)
    if by_group:
        html.append(_p("✓ Digest complete" if group_id is None or len(plan.get("groups", [])) <= 1 else "✓ Group complete"))
    return "".join(html), inline
