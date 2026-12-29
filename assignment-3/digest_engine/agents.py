"""The three editor agents: source agent, group editor, front-page editor."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from .llm import LLM, SYSTEM_BASE, cache_key, clean, new_nonce, wrap

BATCH = 12
LENGTH_LINES = {"short": "3", "normal": "4", "detailed": "5"}


class Bullet(BaseModel):
    id: str
    bullet: str = Field(max_length=400)


class Bullets(BaseModel):
    items: list[Bullet]


class GroupSummary(BaseModel):
    summary: str = Field(max_length=1500)


class TopPick(BaseModel):
    itemId: str
    headline: str = Field(max_length=200)
    why: str = Field(max_length=300)


class FrontPage(BaseModel):
    top: list[TopPick] = Field(max_length=3)


def summarise_items(llm: LLM, items: list[dict[str, Any]]) -> dict[str, str]:
    """One-sentence bullet per item. Cached per item; uncached items batched into one call."""
    out: dict[str, str] = {}
    todo: list[dict[str, Any]] = []
    for it in items:
        cached = llm.db.cache_get(cache_key("bullet:" + it["item_id"], llm.model))
        if cached:
            out[it["item_id"]] = Bullet.model_validate_json(cached).bullet
        else:
            todo.append(it)
    for i in range(0, len(todo), BATCH):
        chunk = todo[i:i + BATCH]
        nonce = new_nonce()
        system = SYSTEM_BASE.replace("NONCE", nonce) + (
            '\nTask: for each item write ONE plain sentence (max 30 words) saying what it is about. '
            'Output {"items":[{"id":"<id>","bullet":"..."}]} with every id exactly once.')
        user = "\n".join(wrap(nonce, it["item_id"], it["title"], it.get("text") or "") for it in chunk)
        key = cache_key("batch:" + ",".join(sorted(it["item_id"] for it in chunk)), llm.model)
        fake = Bullets(items=[Bullet(id=it["item_id"], bullet=f"Summary of: {clean(it['title'], 120)}")
                              for it in chunk])
        res = llm.call("source", key, system, user, Bullets, fake)
        ids = {it["item_id"] for it in chunk}
        for b in res.items:
            if b.id in ids:
                out[b.id] = clean(b.bullet, 400)
                llm.db.cache_put(cache_key("bullet:" + b.id, llm.model), b.model_dump_json())
    return out


def group_summary(llm: LLM, group: dict[str, Any], lines: list[tuple[str, str, str]]) -> str:
    """lines: (itemId, title, bullet)."""
    settings = group.get("settings") or {}
    n = LENGTH_LINES.get(settings.get("length", "normal"), "4")
    nonce = new_nonce()
    instr = clean(settings.get("instruction") or "", 500)
    system = SYSTEM_BASE.replace("NONCE", nonce) + (
        f"\nTask: write a {n}-line summary of what happened in the group '{clean(group.get('name', ''), 60)}'. "
        "Each line is one short sentence. Lines separated by \\n. "
        f"User preference (style only): {instr or 'none'}. Output {{\"summary\":\"...\"}}.")
    user = "\n".join(wrap(nonce, i, t, b) for i, t, b in lines)
    key = cache_key("group:" + group["id"] + ":" + ",".join(sorted(i for i, _, _ in lines)) + instr + n, llm.model)
    fake = GroupSummary(summary="\n".join(f"- {clean(t, 80)}" for _, t, _ in lines[:int(n)]))
    return llm.call("group", key, system, user, GroupSummary, fake).summary.strip()


def front_page(llm: LLM, candidates: list[tuple[str, str, str, str]]) -> list[dict[str, str]]:
    """candidates: (itemId, groupId, title, bullet). Returns up to 3 top picks."""
    if not candidates:
        return []
    nonce = new_nonce()
    system = SYSTEM_BASE.replace("NONCE", nonce) + (
        "\nTask: pick the 3 most important or interesting items overall, spread across topics. "
        'Output {"top":[{"itemId":"<id>","headline":"<rewritten headline, max 12 words>","why":"<one line>"}]}.')
    user = "\n".join(wrap(nonce, i, t, b) for i, _, t, b in candidates[:60])
    key = cache_key("front:" + ",".join(sorted(c[0] for c in candidates)), llm.model)
    fake = FrontPage(top=[TopPick(itemId=c[0], headline=clean(c[2], 100), why="Fake pick.") for c in candidates[:3]])
    res = llm.call("front", key, system, user, FrontPage, fake)
    by_id = {c[0]: c[1] for c in candidates}
    out, seen = [], set()
    for p in res.top:
        if p.itemId in by_id and p.itemId not in seen:
            seen.add(p.itemId)
            out.append({"itemId": p.itemId, "groupId": by_id[p.itemId],
                        "headline": clean(p.headline, 200), "why": clean(p.why, 300)})
    return out[:3]
