// Read-state and badge logic shared by the worker and the panel.
import { readDir } from './store.js';

export const MAX_IDS = 5000;

/**
 * @typedef {{v:1, deviceId:string, read:string[], saved:string[], updatedAt:string}} ReadState
 * @typedef {{v:1, date:string, builtAt:string, items:{itemId:string, groupIds:string[]}[]}} Meta
 */

/** Local copy of this device's read state. @returns {Promise<{read:string[], saved:string[]}>} */
export async function getMyReads() {
  const { myReads } = await chrome.storage.local.get('myReads');
  return myReads || { read: [], saved: [] };
}

/** @param {{read:string[], saved:string[]}} r */
export async function setMyReads(r) {
  const trim = (a) => [...new Set(a)].slice(-MAX_IDS);
  await chrome.storage.local.set({ myReads: { read: trim(r.read), saved: trim(r.saved) }, readsDirty: true });
}

/**
 * Union of read/saved across all devices plus local unsynced state.
 * @param {import('./store.js').Session} s
 */
export async function readUnion(s) {
  const [docs, mine] = await Promise.all([readDir(s, 'reads'), getMyReads()]);
  const read = new Set(mine.read);
  const saved = new Set(mine.saved);
  for (const d of docs) {
    if (d.deviceId === s.deviceId) continue; // local copy is authoritative for this device
    for (const id of d.read || []) read.add(id);
    for (const id of d.saved || []) saved.add(id);
  }
  return { read, saved };
}

export const canonicalItemId = (id, aliases) => aliases && Object.hasOwn(aliases, id) ? aliases[id] : id;
export const canonicalItemIds = (ids, aliases) => Array.from(ids || [], id => canonicalItemId(id, aliases));

/**
 * Badge = distinct unread itemIds, excluding items whose groups are all muted.
 * @param {Meta|null} meta @param {Set<string>} read @param {any[]} groups
 */
export function badgeCount(meta, read, groups) {
  if (!meta?.items) return 0;
  const now = Date.now();
  const muted = new Set(groups.filter((g) => g.muteUntil && Date.parse(g.muteUntil) > now).map((g) => g.id));
  const ids = new Set();
  const canonicalReads = new Set(canonicalItemIds(read, meta.itemAliases));
  for (const it of meta.items) {
    if (canonicalReads.has(it.itemId)) continue;
    const gs = it.groupIds || [];
    if (gs.length && gs.every((g) => muted.has(g))) continue;
    ids.add(it.itemId);
  }
  return ids.size;
}

/** YYYY-MM-DD in the given IANA timezone. @param {string} [tz] */
export function todayIn(tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('en-CA').format(new Date());
  }
}
