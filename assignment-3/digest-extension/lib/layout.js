// Pure layout helpers for Today / Group views (no DOM, no chrome.*), so they can be tested in Node.

import { itemMs } from './time.js';

export const uniqItems = (items) => [...new Map(items.map((i) => [i.itemId, i])).values()];
export const X_SOURCE_LIMITS = [5, 10, 15, 20, 25];
export const xSourceLimit = (settings) => X_SOURCE_LIMITS.includes(settings?.xSourceLimit) ? settings.xSourceLimit : 10;

/** sourceId -> {sourceId,title,platform,items} merged across all edition groups (incl. the engine's "ungrouped" bucket). */
export function edSources(edition) {
  const m = new Map();
  for (const eg of edition?.groups || []) for (const src of eg.sources || []) {
    if (!src?.sourceId) continue;
    const cur = m.get(src.sourceId) || { sourceId: src.sourceId, title: src.title, platform: src.platform, items: [] };
    cur.items = uniqItems([...cur.items, ...(src.items || [])]);
    m.set(src.sourceId, cur);
  }
  // newest first within each source
  for (const v of m.values()) v.items.sort((a, b) => itemMs(b, edition) - itemMs(a, edition));
  return m;
}

/** Apply the display limit and current follows to a copy of the cached edition. */
export function limitEdition(edition, settings, sources = null) {
  if (!edition) return edition;
  const followed = sources && new Set(sources.filter(source => !source.deleted).map(source => source.id));
  const limit = xSourceLimit(settings);
  const limited = new Map();
  for (const [id, source] of edSources(edition)) {
    if (source.platform === 'x' && source.items.length > limit) {
      limited.set(id, new Set(source.items.slice(0, limit).map(item => item.itemId)));
    }
  }
  if (!limited.size && !followed) return edition;
  const groups = (edition.groups || []).map(group => ({
    ...group,
    sources: (group.sources || []).filter(source => !followed || followed.has(source.sourceId)).map(source => {
      const available = limited.get(source.sourceId);
      return available ? { ...source, items: (source.items || []).filter(item => available.has(item.itemId)) } : source;
    }),
  }));
  const shown = new Set(allItems({ groups }).map(item => item.itemId));
  return { ...edition, groups, top: edition.top?.filter(item => shown.has(item.itemId)) };
}

/**
 * Which groups and loose sources Today shows. Groups come only from the live (non-deleted) group docs:
 * edition buckets of deleted/unknown groups are ignored, so their sources fall back to the Sources list.
 * @param {any[]} groups live group docs @param {any[]} sources live source docs @param {Map<string,any>} es
 * @param {Set<string>} read
 */
export function homeLayout(groups, sources, es, read) {
  const live = groups.filter((g) => g && !g.deleted);
  const liveSrc = new Set(sources.filter((s) => !s.deleted).map((s) => s.id));
  const grouped = new Set(live.flatMap((g) => (g.sourceIds || []).filter((id) => liveSrc.has(id))));
  const unread = (id) => new Set((es.get(id)?.items || []).map((i) => i.itemId).filter((x) => !read.has(x))).size;
  const loose = [...liveSrc].filter((id) => !grouped.has(id)).map((id) => ({ id, n: unread(id) }));
  return { groups: live.map((g) => g.id), loose };
}

/** Followed source IDs in a group. */
export function groupMembers(group, sources) {
  const live = new Set(sources.filter((s) => !s.deleted).map((s) => s.id));
  return (group?.sourceIds || []).filter((id) => live.has(id));
}

/** Apply an old→new id-list change to a live Set (adds new ids, removes dropped ones). @returns {boolean} changed */
export function applyIdDiff(set, oldArr, newArr) {
  const was = new Set(oldArr || []);
  const now = new Set(newArr || []);
  let changed = false;
  for (const id of now) if (!was.has(id) && !set.has(id)) { set.add(id); changed = true; }
  for (const id of was) if (!now.has(id) && set.has(id)) { set.delete(id); changed = true; }
  return changed;
}

/** Every item in the edition once, with its source id. */
export function allItems(edition, sourceIds = null) {
  const out = new Map();
  for (const group of edition?.groups || []) for (const source of group.sources || []) {
    if (sourceIds && !sourceIds.has(source.sourceId)) continue;
    for (const item of source.items || []) {
      if (item?.itemId && !out.has(item.itemId)) out.set(item.itemId, { ...item, sourceId: source.sourceId });
    }
  }
  return [...out.values()];
}

/** Newest item time (ms) in a list, or null. */
export function newestMs(items, edition) {
  let best = -Infinity;
  for (const i of items || []) best = Math.max(best, itemMs(i, edition));
  return Number.isFinite(best) ? best : null;
}

/** Unread items, newest first (publishedAt; unknown dates last, stable). */
export function unreadFlat(edition, read) {
  return allItems(edition).filter((i) => !read.has(i.itemId)).sort((a, b) => itemMs(b, edition) - itemMs(a, edition));
}

/**
 * Case-insensitive search over item title, source title/handle/url and group names.
 * @returns {{items:any[], sources:string[], groups:string[]}}
 */
export function searchAll(q, edition, sources, groups) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return { items: [], sources: [], groups: [] };
  const hit = (...xs) => xs.some((x) => typeof x === 'string' && x.toLowerCase().includes(needle));
  const es = edSources(edition);
  const srcIds = new Set(sources.filter((s) => !s.deleted).map((s) => s.id));
  const doc = (id) => sources.find((s) => s.id === id);
  return {
    items: allItems(edition, srcIds).filter((i) => hit(i.title, i.url)),
    sources: [...srcIds].filter((id) => hit(doc(id)?.title, doc(id)?.handle, doc(id)?.url, es.get(id)?.title)),
    groups: groups.filter((g) => !g.deleted && hit(g.name)).map((g) => g.id),
  };
}

/** Full-page hash routes. @param {string} hash @returns {{view:string, id?:string, groupId?:string, q?:string}} */
export function parseRoute(hash) {
  const h = String(hash || '').replace(/^#\/?/, '');
  const nested = /^group\/([\w-]{1,64})\/source\/([\w-]{1,64})$/.exec(h);
  if (nested) return { view: 'source', id: nested[2], groupId: nested[1] };
  const [view, ...rest] = h.split('/');
  const arg = rest.join('/');
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  if ((view === 'group' || view === 'source') && /^[\w-]{1,64}$/.test(arg)) return { view, id: arg };
  if (view === 'search' && arg) return { view, q: dec(arg).slice(0, 200) };
  if (['unread', 'saved', 'settings', 'logs'].includes(view)) return { view };
  return { view: 'home' };
}
