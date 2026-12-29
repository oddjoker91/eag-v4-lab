// Shared app core for the side panel and the full page: state, data loading, writes, read state, and the
// sheets (source, group menu, group settings, follow). Pages plug in their own render/navigation via `hooks`.
import { ask, h, openTab, put, safeUrl, seg, sheet, toast, platformIcon } from './dom.js';
import { detect, preview, requestOrigin } from './follow.js';
import { lookbackDays, REFRESH_WINDOWS } from '../collect.js';
import { collectAckSheet, reconnectSheet, xMonthlyLimit } from './settings.js';
import { groupPicker } from './picker.js';
import { applyIdDiff, groupMembers, edSources as layoutEdSources, limitEdition, newestMs, xSourceLimit } from '../lib/layout.js';
import { agoText, itemWhen, relTime } from '../lib/time.js';
import { canonicalItemId, canonicalItemIds, getMyReads, readUnion, setMyReads } from '../lib/state.js';
import { newId, nowIso, readDir, readEnc, writeEnc } from '../lib/store.js';

export { ask, toast };

/** Page-specific callbacks. leave(kind,id): the open group/source was deleted, navigate away. */
export const hooks = {
  render: () => {},
  onPoll: () => {},
  go: (_view) => {},
  lockNow: () => {},
  restart: () => {},
  leave: (_kind, _id) => {},
  open: (_kind, _id, _groupId = null) => {},
};

export function render() { hooks.render(); }
export function openGroup(id) { hooks.open('group', id); }
export function openSource(id, groupId = null) { hooks.open('source', id, groupId); }

/**
 * @typedef {{s:import('./lib/store.js').Session|null, settings:any, groups:any[], sources:any[], edition:any,
 *   read:Set<string>, saved:Set<string>, view:string, groupId:string|null, sourceId:string|null,
 *   sourceGroupId:string|null, loading:boolean, error:string}} State
 */

/** @type {State} */
export const st = { s: null, settings: null, groups: [], sources: [], edition: null, read: new Set(), saved: new Set(), view: 'home', groupId: null, sourceId: null, sourceGroupId: null, loading: false, error: '' };

export const DEFAULT_SETTINGS = () => ({
  v: 1, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', editionTime: '05:30',
  modes: { reddit: 'collect' }, collectAck: { reddit: null },
  aiEnabled: false, aiProvider: 'gemini', monthlyCapUsd: 2.0, theme: 'auto', lookbackDays: 7, updatedAt: nowIso(),
});

export const $main = () => document.getElementById('app');
export const send = (type) => chrome.runtime.sendMessage({ type }).catch(() => null);
export const sendMsg = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);
export const COLLECT_ORIGINS = { reddit: 'https://www.reddit.com/*' };


/* ---------- theme ---------- */
const mq = matchMedia('(prefers-color-scheme: dark)');
export function applyTheme(theme) {
  const dark = theme === 'dark' || (theme !== 'light' && mq.matches);
  document.documentElement.className = dark ? 'dk' : 'lt';
}
mq.addEventListener('change', () => getPrefs().then((r) => applyTheme(r.theme)));

/* ---------- synced UI prefs (theme, Tiles/List) ---------- */
// chrome.storage.sync only ever holds these two harmless prefs; never the token, passphrase or key.
const SYNC_KEYS = ['theme', 'pageMode'];
export async function getPrefs() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync?.get(SYNC_KEYS).catch(() => ({})) ?? {},
    chrome.storage.local.get(SYNC_KEYS),
  ]);
  return { theme: sync.theme || local.theme || 'auto', pageMode: sync.pageMode || local.pageMode || 'tiles' };
}
/** @param {{theme?:string, pageMode?:string}} p */
export async function setPrefs(p) {
  const clean = Object.fromEntries(Object.entries(p).filter(([k, v]) => SYNC_KEYS.includes(k) && typeof v === 'string'));
  await chrome.storage.local.set(clean);
  await chrome.storage.sync?.set(clean).catch(() => {});
}
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'sync' && ch.theme?.newValue) applyTheme(ch.theme.newValue); });


/* ---------- data ---------- */
let loading = Promise.resolve();
export function loadAll() {
  loading = loading.then(loadDocs);
  return loading;
}

async function loadDocs() {
  if (!st.s) return;
  st.loading = true;
  st.error = '';
  try {
    const s = st.s;
    const [settings, groups, sources, edition, union, worker] = await Promise.all([
      readEnc(s, 'settings.json.enc'),
      readDir(s, 'groups'),
      readDir(s, 'sources'),
      readEnc(s, 'editions/latest.json.enc'),
      readUnion(s),
      chrome.storage.session.get(['lastPoll', 'refreshWatch']),
    ]);
    if (st.s !== s) return;
    st.run ??= worker.lastPoll?.run;
    st.summary ??= worker.lastPoll?.summary;
    st.xBudget ??= worker.lastPoll?.xBudget;
    if (st.refreshWatch === undefined) st.refreshWatch = worker.refreshWatch || null;
    watchRun();
    st.settings = { ...DEFAULT_SETTINGS(), ...(settings || {}) };
    settlePending(groups, 'groups');
    settlePending(sources, 'sources');
    st.groups = groups.filter((g) => !g.deleted).sort((a, b) => (b.pinned - a.pinned) || (a.order - b.order));
    st.sources = sources.filter((x) => !x.deleted);
    applyPending();
    st.edition = edition;
    st.read = new Set(canonicalItemIds(union.read, edition?.itemAliases));
    st.saved = new Set(canonicalItemIds(union.saved, edition?.itemAliases));
    const local = await chrome.storage.local.get(['collectChoice', 'lastCollect', 'groupRecent']);
    st.recentGroups = local.groupRecent || [];
    st.collectChoice = local.collectChoice || {};
    st.lastCollect = local.lastCollect || null;
    await chrome.storage.local.set({ editionTime: st.settings.editionTime });
    await setPrefs({ theme: st.settings.theme || 'auto' });
    applyTheme(st.settings.theme);
  } catch (e) {
    st.error = navigator.onLine ? String(e?.message || e) : 'You are offline';
  } finally {
    st.loading = false;
  }
}

/** All items in an edition group. */
export function groupItems(eg) {
  return (eg?.sources || []).flatMap((src) => src.items || []);
}

export const uniqItems = (items) => [...new Map(items.map((i) => [i.itemId, i])).values()];
export const unreadCount = (items) => new Set(items.map((i) => i.itemId).filter((id) => !st.read.has(id))).size;

/** sourceId -> {sourceId,title,platform,items} merged across all edition groups (incl. the "ungrouped" bucket). */
let editionView;
export function visibleEdition() {
  const limit = xSourceLimit(st.settings);
  if (editionView?.edition !== st.edition || editionView?.limit !== limit || editionView?.sources !== st.sources) {
    editionView = { edition: st.edition, limit, sources: st.sources, visible: limitEdition(st.edition, st.settings, st.sources) };
  }
  return editionView.visible;
}

export function edSources() {
  const edition = visibleEdition();
  editionView.sourcesById ??= layoutEdSources(edition);
  return editionView.sourcesById;
}

export function sourceTitle(id, es) {
  const doc = st.sources.find((x) => x.id === id);
  return doc?.title || es?.title || doc?.url || 'Source';
}

export function sourcePlatform(id, es) {
  return st.sources.find((source) => source.id === id)?.platform || es?.platform || 'web';
}

export function sourcesByPlatform(sources) {
  const sections = new Map([
    ['youtube', { label: 'YouTube', sources: [] }],
    ['x', { label: 'X', sources: [] }],
    ['reddit', { label: 'Reddit', sources: [] }],
    ['web', { label: 'Websites', sources: [] }],
  ]);
  for (const source of sources) {
    const section = sections.get(sourcePlatform(source.id, source.es)) || sections.get('web');
    section.sources.push(source);
  }
  return [...sections.values()].filter((section) => section.sources.length);
}

export function sourceGroup(id, groupId) {
  const group = groupMeta(groupId);
  return group?.sourceIds?.includes(id) ? group : null;
}

export function windowDaysLabel(source = null) {
  const days = lookbackDays(source, st.settings);
  return days === 1 ? '1 day' : days + ' days';
}

export function sourceWindowNote(source) {
  const label = windowDaysLabel(source);
  if (source?.platform !== 'x') return h('p', { class: 'm', text: 'Refresh window · Last ' + label });
  const capped = lookbackDays(source, st.settings) > 7 ? ' · X API covers 7 days. Older posts come from cache.' : '';
  return h('p', { class: 'm', text: 'Last ' + label + ' · Shows up to ' + xSourceLimit(st.settings) + ' posts' + capped });
}

export function sourceLink(source) {
  const url = safeUrl(source?.url);
  if (!url) return null;
  return h('p', { class: 'source-link' }, h('a', {
    class: 'link',
    text: `${url.replace(/^https?:\/\//, '')} ↗`,
    attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' },
  }));
}

/** Edition entries for a group's current members (group docs are the only truth; old edition buckets are ignored). */
export function groupSourceList(gid) {
  const es = edSources();
  return groupMembers(groupMeta(gid), st.sources).map((id) => es.get(id)).filter(Boolean);
}

export function findItem(itemId) {
  for (const eg of st.edition?.groups || []) for (const src of eg.sources || []) for (const it of src.items || []) if (it.itemId === itemId) return { it, eg, src };
  return null;
}

export function groupMeta(id) {
  return st.groups.find((g) => g.id === id);
}

/* ---------- read / saved ---------- */
export async function markRead(ids, undoable = false) {
  const fresh = ids.filter((id) => !st.read.has(id));
  if (!fresh.length) return;
  fresh.forEach((id) => st.read.add(id));
  const mine = await getMyReads();
  await setMyReads({ ...mine, read: [...mine.read, ...fresh] });
  send('readsChanged');
  render();
  if (undoable) {
    toast(`Marked ${fresh.length} read`, {
      label: 'Undo', fn: async () => {
        fresh.forEach((id) => st.read.delete(id));
        const m = await getMyReads();
        const drop = new Set(fresh);
        await setMyReads({ ...m, read: m.read.filter((id) => !drop.has(id)) });
        send('readsChanged');
        render();
      },
    });
  }
}

export async function toggleSaved(it) {
  const mine = await getMyReads();
  const { savedMeta = {} } = await chrome.storage.local.get('savedMeta');
  if (st.saved.has(it.itemId)) {
    st.saved.delete(it.itemId);
    await setMyReads({ ...mine, saved: mine.saved.filter((id) => canonicalItemId(id, st.edition?.itemAliases) !== it.itemId) });
  } else {
    st.saved.add(it.itemId);
    savedMeta[it.itemId] = { title: String(it.title || '').slice(0, 300), url: safeUrl(it.url) };
    await chrome.storage.local.set({ savedMeta });
    await setMyReads({ ...mine, saved: [...mine.saved, it.itemId] });
  }
  send('readsChanged');
  render();
}

export function openItem(it) {
  openTab(it.url);
  markRead([it.itemId]);
}

/* ---------- writes ---------- */
/* Local copies of docs we just wrote, so a reload that reads a not-yet-updated copy from GitHub doesn't undo them. */
export const pending = new Map();
export function remember(path, doc) {
  pending.set(path, structuredClone(doc));
  applyPending();
}
export function applyPending() {
  for (const [path, doc] of pending) {
    const dir = path.split('/')[0];
    if (dir !== 'groups' && dir !== 'sources') continue;
    const list = st[dir].filter((x) => x.id !== doc.id);
    if (!doc.deleted) list.push(doc);
    st[dir] = list;
  }
  st.groups.sort((a, b) => (b.pinned - a.pinned) || (a.order - b.order));
}
/** Drop pending entries once GitHub returns the same or a newer version. @param {any[]} docs @param {string} dir */
export function settlePending(docs, dir) {
  for (const d of docs) {
    const k = `${dir}/${d.id}.json.enc`;
    const p = pending.get(k);
    if (p && Date.parse(d.updatedAt || 0) >= Date.parse(p.updatedAt || 0)) pending.delete(k);
  }
}

export async function saveGroup(g) {
  g.updatedAt = nowIso();
  remember(`groups/${g.id}.json.enc`, g);
  await writeEnc(st.s, `groups/${g.id}.json.enc`, g);
}

let settingsWrite = Promise.resolve();
export function saveSettings(patch) {
  const session = st.s;
  const write = settingsWrite.then(async () => {
    if (!session || st.s !== session) throw new Error('Digest is locked.');
    const next = { ...st.settings, ...patch, updatedAt: nowIso() };
    await writeEnc(session, 'settings.json.enc', next);
    if (st.s !== session) return;
    st.settings = next;
    if (Object.hasOwn(patch, 'lookbackDays') || Object.hasOwn(patch, 'xSourceLimit')) {
      await chrome.storage.session.set({ refreshSettingsChanged: next.updatedAt });
    }
    if (Object.hasOwn(patch, 'editionTime')) await chrome.storage.local.set({ editionTime: next.editionTime });
    if (patch.theme) { await setPrefs({ theme: patch.theme }); applyTheme(patch.theme); }
  });
  settingsWrite = write.catch(() => {});
  return write;
}

/**
 * Collect is the default for Reddit: an untouched "links" (no acknowledgement, no explicit Links choice on this
 * device) counts as "collect". Actual collecting still needs collectAck + host permission.
 * @param {'x'|'reddit'} p
 */
export function effMode(p) {
  if (p !== 'reddit') return 'links';
  const set = st.settings || {};
  if (set.modes?.[p] === 'collect') return 'collect';
  if (!set.collectAck?.[p] && st.collectChoice?.[p] !== 'links') return 'collect';
  return 'links';
}

export function appCtx() {
  return { st, render, reload, saveSettings, saveSource, sendMsg, go: (v) => hooks.go(v), send, toast, getJob: () => st.job, lockNow: () => hooks.lockNow(), effMode, restart: () => hooks.restart() };
}


/* ---------- group menu ---------- */
export async function deleteGroup(g) {
  const snapshot = structuredClone(groupMeta(g.id) || g);
  await saveGroup({ ...snapshot, deleted: true });
  hooks.leave('group', g.id);
  render();
  toast(`Deleted "${snapshot.name || 'group'}"`, { label: 'Undo', fn: () => guarded(async () => {
    await saveGroup({ ...snapshot, deleted: false });
    render();
  }) });
}

function actionRow(label, onclick, right = '›') {
  return h('button', { class: 'row rowbtn', onclick }, h('span', { text: label }), h('span', { class: 'm', text: right }));
}

export function groupMenu(g) {
  if (!g) return;
  const name = g.name || 'Group';
  const items = uniqItems(groupSourceList(g.id).flatMap(source => source.items));
  const close = sheet(`${g.emoji || '📁'} ${name}`, [
    !st.refreshWatch && groupMembers(g, st.sources).length ? actionRow('Refresh group', () => {
      close();
      refreshNow(null, g.id);
    }, '') : null,
    unreadCount(items) ? actionRow('Mark all read', () => {
      close();
      markRead(items.map(item => item.itemId), true);
    }, '') : null,
    actionRow('Manage group', () => { close(); manageGroupMenu(g); }),
  ]);
}

function manageGroupMenu(g) {
  if (!g) return;
  const body = h('div');
  const close = sheet(`${g.emoji || '📁'} ${g.name || 'Group'}`, [body]);
  const back = () => h('button', { class: 'link', text: '‹ Back', onclick: showMain });
  const cur = () => groupMeta(g.id) || g;
  const edit = (field, placeholder, fix) => {
    const input = h('input', { class: 'in', value: cur()[field] || '', placeholder });
    const save = () => guarded(async () => {
      const v = fix(input.value);
      if (!v) { toast('Enter a value'); return; }
      await saveGroup({ ...cur(), [field]: v });
      render();
      showMain();
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    put(body, back(), input, h('button', { class: 'btn', text: 'Save', onclick: save }));
    input.focus();
  };
  const members = () => groupMembers(cur(), st.sources);
  const redditSources = () => members().map((id) => st.sources.find((x) => x.id === id)).filter((x) => x?.platform === 'reddit');
  const refreshReddit = () => {
    if (effMode('reddit') !== 'collect' || !st.settings?.collectAck?.reddit) {
      toast('Enable Reddit collection from a source’s Refresh menu first.');
      return;
    }
    chrome.permissions.request({ origins: [COLLECT_ORIGINS.reddit] }).then(async (ok) => {
      if (!ok) { toast('Site permission declined'); return; }
      const r = await sendMsg({ type: 'collectSource', ids: redditSources().map((x) => x.id) });
      toast(r?.ok ? 'Refreshing Reddit sources in this group…' : (r?.error || 'Could not refresh Reddit'));
    });
  };
  function showMain() {
    put(body,
      actionRow('Rename', () => edit('name', 'Group name', (v) => v.trim().slice(0, 60))),
      actionRow('Change emoji', () => edit('emoji', '📁', (v) => [...v.trim()].slice(0, 2).join(''))),
      actionRow('Add sources', () => { close(); addSourcesSheet(cur()); }),
      redditSources().length ? actionRow('Refresh Reddit sources', () => { close(); refreshReddit(); }, '') : null,
      actionRow('More settings', () => { close(); groupSheet(cur()); }),
      h('button', { class: 'link danger sm', text: 'Delete group', onclick: () => { close(); guarded(() => deleteGroup(cur())); } }));
  }
  showMain();
}

export function addSourcesSheet(g) {
  const chosen = new Set(g.sourceIds || []);
  const list = st.sources.map((x) => {
    const cb = h('input', { type: 'checkbox', checked: chosen.has(x.id) });
    cb.addEventListener('change', () => { cb.checked ? chosen.add(x.id) : chosen.delete(x.id); });
    return h('label', { class: 'check' }, cb, h('span', { text: `${platformIcon(x.platform)} ${x.title || x.url}` }));
  });
  const close = sheet(`Sources in ${g.name || 'group'}`, [
    ...(list.length ? list : [h('p', { class: 'm', text: 'No sources yet.' })]),
    h('button', { class: 'btn', text: 'Save', onclick: () => guarded(async () => {
      await saveGroup({ ...(groupMeta(g.id) || g), sourceIds: st.sources.map((x) => x.id).filter((id) => chosen.has(id)) });
      close();
      render();
    }) }),
  ]);
}


/* ---------- source sheet ---------- */
export async function saveSource(src) {
  src.updatedAt = nowIso();
  const path = `sources/${src.id}.json.enc`;
  await writeEnc(st.s, path, src);
  remember(path, src);
  await chrome.storage.session.set({ sourceChange: { id: src.id, deleted: src.deleted === true, updatedAt: src.updatedAt } });
  if (src.deleted) send('poll');
}

export function newGroupDoc(name, emoji, sourceIds = []) {
  return {
    v: 1, id: newId(), name: name.slice(0, 60), emoji: [...(emoji || '').trim()].slice(0, 2).join('') || '📁',
    order: st.groups.reduce((m, x) => Math.max(m, x.order || 0), -1) + 1, pinned: false, sourceIds,
    settings: { instruction: '', length: 'normal', frequency: 'daily' }, muteUntil: null, updatedAt: nowIso(), deleted: false,
  };
}

/* ---------- group picking ---------- */
export async function touchRecentGroup(id) {
  st.recentGroups = [id, ...(st.recentGroups || []).filter((x) => x !== id)].slice(0, 20);
  await chrome.storage.local.set({ groupRecent: st.recentGroups });
}

/** Stage changes to a saved source's groups until Done. */
function sourceGroupPicker(srcId, done) {
  const original = new Set(st.groups.filter(g => g.sourceIds?.includes(srcId)).map(g => g.id));
  const selected = new Set(original);
  const drafts = [];
  const picker = groupPicker({
    get groups() { return [...st.groups, ...drafts]; },
    recent: st.recentGroups,
    isOn: id => selected.has(id),
    onToggle: (g, on) => { if (on) selected.add(g.id); else selected.delete(g.id); },
    onCreate: name => {
      const group = newGroupDoc(name, '📁', []);
      drafts.push(group);
      selected.add(group.id);
    },
  });
  const save = h('button', { class: 'btn', text: 'Done', onclick: async () => {
    save.disabled = true;
    try {
      for (const id of new Set([...original, ...selected])) {
        if (original.has(id) === selected.has(id)) continue;
        const group = groupMeta(id) || drafts.find(draft => draft.id === id);
        if (!group) continue;
        const sourceIds = new Set(group.sourceIds || []);
        if (selected.has(id)) sourceIds.add(srcId);
        else sourceIds.delete(srcId);
        await saveGroup({ ...group, sourceIds: [...sourceIds] });
        await touchRecentGroup(id);
      }
      done();
      render();
    } catch (error) {
      save.disabled = false;
      toast(String(error?.message || error));
    }
  } });
  return h('div', null, picker, save);
}

/* ---------- source sheet (action list) ---------- */
/** @param {any} src @param {string|null} [groupId] when opened inside a group view */
export function sourceSheet(src, groupId = null) {
  const body = h('div');
  const isReddit = src.platform === 'reddit';
  const handle = src.handle ? (src.platform === 'x' ? '@' + src.handle : src.handle) : (src.title || 'this source');
  const status = h('div', { class: 'm' });
  const close = sheet(src.title || 'Source', [body]);

  let clickedAt;
  const startOne = async () => {
    status.textContent = 'Collecting…';
    const r = await sendMsg({ type: 'collectSource', id: src.id, at: clickedAt });
    if (!r?.ok) { status.textContent = ''; toast(r?.error || 'Could not start Collect'); return; }
    const jobId = r.result?.jobId;
    const onChange = (changes, area) => {
      const j = area === 'local' && changes.collectJob?.newValue;
      if (!j || (jobId && j.id !== jobId)) return;
      const one = j.sources?.[0];
      if (j.state === 'running') { status.textContent = `Collecting… ${one?.detail || one?.status || ''}`.trim(); return; }
      chrome.storage.onChanged.removeListener(onChange);
      status.textContent = '';
      const n = (j.sources || []).reduce((a, x) => a + (x.count || 0), 0);
      if (j.state === 'done') toast(n ? `Collected ${n} posts from ${handle} · edition updating` : `No new posts from ${handle}`);
      else toast(j.message || `Collect ${j.state}`);
    };
    chrome.storage.onChanged.addListener(onChange);
  };

  const collectNow = () => {
    clickedAt = nowIso();
    const p = src.platform;
    if (effMode(p) !== 'collect' || !st.settings?.collectAck?.[p]) {
      // The ack sheet requests the permission inside its own click, then we start.
      collectAckSheet(appCtx(), p, () => { if (st.settings?.modes?.[p] === 'collect' && st.settings?.collectAck?.[p]) { toast('Collecting…'); startOne(); } });
      return;
    }
    // Inside this click: no prompt if already granted.
    chrome.permissions.request({ origins: [COLLECT_ORIGINS[p]] }).then((ok) => {
      if (!ok) { toast(`Site permission declined: can't collect ${handle}`); return; }
      startOne();
    }, () => toast('Permission request failed'));
  };

  const refreshSource = async () => {
    close();
    await refreshNow(src.id);
  };

  const unfollowNow = () => guarded(async () => {
    const before = st.groups.filter((g) => (g.sourceIds || []).includes(src.id)).map((g) => g.id);
    await saveSource({ ...src, deleted: true });
    for (const gid of before) { const g = groupMeta(gid); if (g) await saveGroup({ ...g, sourceIds: g.sourceIds.filter((id) => id !== src.id) }); }
    close();
    hooks.leave('source', src.id);
    render();
    toast(`Unfollowed ${src.title || 'source'}`, { label: 'Undo', fn: () => guarded(async () => {
      await saveSource({ ...src, deleted: false });
      for (const gid of before) { const g = groupMeta(gid); if (g) await saveGroup({ ...g, sourceIds: [...new Set([...(g.sourceIds || []), src.id])] }); }
      render();
    }) });
  });

  const showMain = () => put(body,
    actionRow('Add to group', showGroups),
    actionRow('Refresh', isReddit ? collectNow : refreshSource, ''),
    actionRow('Rename', showRename),
    actionRow('Time window', showWindow, src.lookbackDays ? `${src.lookbackDays} days ›` : 'Default ›'),
    safeUrl(src.url) ? actionRow('Open source', () => openTab(src.url), '↗') : null,
    groupId && groupMeta(groupId) ? actionRow('Remove from this group', () => guarded(async () => {
      const g = groupMeta(groupId);
      await saveGroup({ ...g, sourceIds: (g.sourceIds || []).filter((id) => id !== src.id) });
      close();
      render();
      toast(`Removed from ${g.name || 'group'}`, { label: 'Undo', fn: () => guarded(async () => {
        const g2 = groupMeta(groupId);
        if (g2) await saveGroup({ ...g2, sourceIds: [...new Set([...(g2.sourceIds || []), src.id])] });
        render();
      }) });
    }), '') : null,
    status,
    h('button', { class: 'link danger sm', text: 'Unfollow', onclick: unfollowNow }));

  const back = () => h('button', { class: 'link', text: '‹ Back', onclick: showMain });

  function showGroups() {
    put(body, back(), sourceGroupPicker(src.id, close));
  }

  function showWindow() {
    const def = windowDaysLabel();
    const cur = src.lookbackDays ? String(src.lookbackDays) : 'default';
    const opts = [{ value: 'default', label: `Default (${def})` }, ...REFRESH_WINDOWS.map((d) => ({ value: String(d), label: String(d) }))];
    put(body, back(),
      h('p', { class: 'm', text: 'Choose how many days of posts Refresh includes for this source.' }),
      seg(opts, cur, (v) => guarded(async () => {
        src = { ...src, lookbackDays: v === 'default' ? null : Number(v) };
        await saveSource(src);
        toast('Saved. Applies from the next edition.');
        showMain();
      })));
  }

  function showRename() {
    const title = h('input', { class: 'in', value: src.title || '', placeholder: 'Source name' });
    const save = () => guarded(async () => {
      const t = title.value.trim().slice(0, 200);
      if (!t) { toast('Enter a name'); return; }
      if (t !== src.title) { src = { ...src, title: t }; await saveSource(src); render(); toast('Renamed'); }
      showMain();
    });
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    put(body, back(), title, h('button', { class: 'btn', text: 'Save', onclick: save }));
    title.focus();
    title.select();
  }

  showMain();
}

/* ---------- group settings sheet ---------- */
/** @param {any|null} g existing group or null for new @param {string[]} [preselect] source ids ticked for a new group */
export function groupSheet(g, preselect = []) {
  const isNew = !g;
  const grp = g ? structuredClone(g) : newGroupDoc('', '📁', [...preselect]);
  grp.name = isNew ? '' : grp.name;
  grp.settings = { instruction: '', length: 'normal', frequency: 'daily', ...(grp.settings || {}) };
  const name = h('input', { class: 'in', value: grp.name || '', placeholder: 'Name' });
  const emoji = h('input', { class: 'in emoji', value: grp.emoji || '', placeholder: '🙂' });
  const pinned = h('input', { type: 'checkbox', checked: !!grp.pinned });
  const muted = grp.muteUntil && Date.parse(grp.muteUntil) > Date.now();
  const mute = h('select', { class: 'in' },
    h('option', { value: '', text: muted ? `Muted until ${new Date(grp.muteUntil).toLocaleDateString()}` : 'Not muted' }),
    muted ? h('option', { value: 'off', text: 'Unmute' }) : null,
    h('option', { value: '1', text: 'Mute 1 day' }), h('option', { value: '7', text: 'Mute 1 week' }), h('option', { value: '3650', text: 'Mute until I unmute' }));
  const freqBox = h('span');
  /** @type {Map<string, HTMLInputElement>} */
  const picks = new Map();
  const collect = () => {
    grp.name = name.value.trim().slice(0, 60);
    grp.emoji = [...emoji.value.trim()].slice(0, 2).join('') || '📁';
    grp.pinned = pinned.checked;
    if (mute.value === 'off') grp.muteUntil = null;
    else if (mute.value) grp.muteUntil = new Date(Date.now() + Number(mute.value) * 86400000).toISOString();
    grp.sourceIds = st.sources.filter((x) => picks.get(x.id)?.checked).map((x) => x.id);
  };
  // Existing groups save each change right away (rename, emoji, etc.).
  const autosave = () => {
    if (isNew) return;
    if (!name.value.trim()) { toast('Name the group'); return; }
    collect();
    guarded(async () => { await saveGroup(grp); render(); });
  };
  const drawSegs = () => {
    put(freqBox, seg([{ value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }], grp.settings.frequency, (v) => { grp.settings.frequency = v; drawSegs(); autosave(); }));
  };
  drawSegs();
  const srcList = st.sources.map((x) => {
    const cb = h('input', { type: 'checkbox', checked: (grp.sourceIds || []).includes(x.id) });
    picks.set(x.id, /** @type {HTMLInputElement} */ (cb));
    cb.addEventListener('change', autosave);
    return h('label', { class: 'check' }, cb, h('span', { text: `${platformIcon(x.platform)} ${x.title || x.url}` }));
  });
  for (const el of [name, emoji, pinned, mute]) el.addEventListener('change', autosave);
  const close = sheet(isNew ? 'New group' : 'Group settings', [
    h('div', { class: 'rowin' }, emoji, name),
    h('div', { class: 'row' }, h('span', { text: 'Frequency' }), freqBox),
    h('label', { class: 'row' }, h('span', { text: 'Pin to top' }), pinned),
    isNew ? null : h('div', { class: 'row' }, h('span', { text: 'Mute' }), mute),
    srcList.length ? h('div', { class: 'lab', text: 'SOURCES IN THIS GROUP' }) : null,
    ...srcList,
    isNew ? h('button', {
      class: 'btn', text: 'Create', onclick: async () => {
        if (!name.value.trim()) { toast('Name the group'); return; }
        collect();
        await guarded(async () => { await saveGroup(grp); close(); render(); send('poll'); });
      },
    }) : h('p', { class: 'm', text: 'Changes save automatically.' }),
    isNew ? null : h('button', {
      class: 'link danger sm', text: 'Delete group', onclick: () => { close(); guarded(() => deleteGroup(grp)); },
    }),
  ]);
}

/* ---------- follow ---------- */
export async function openFollow() {
  let current = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.url && /^https?:/.test(tab.url)) current = tab.url;
  } catch { /* no tab access */ }
  const input = h('input', { class: 'in', value: current, placeholder: 'Paste a YouTube, site, X or Reddit link' });
  const prevBox = h('div');
  const chosen = new Set();
  /** groups typed in the picker, created when Follow is clicked */
  const draft = [];
  const allGroups = () => [...st.groups, ...draft];
  const chips = groupPicker({
    get groups() { return allGroups(); },
    recent: st.recentGroups,
    isOn: (gid) => chosen.has(gid),
    onToggle: (g, on) => { on ? chosen.add(g.id) : chosen.delete(g.id); },
    onCreate: (name) => { const g = newGroupDoc(name, '📁', []); draft.push(g); chosen.add(g.id); },
  });
  /** @type {import('./ui/follow.js').Preview|null} */
  let pv = null;
  let previewInput = '';
  let busy = false;
  const followBtn = h('button', { class: 'btn', text: 'Follow' });
  const previewBtn = h('button', { class: 'btn sm ghost', text: 'Preview', onclick: () => doPreview() });
  const updateButtons = () => {
    let valid = false;
    if (input.value.trim()) {
      try { detect(input.value); valid = true; } catch { /* Wait for a valid link. */ }
    }
    followBtn.disabled = previewBtn.disabled = !valid || busy;
  };
  input.addEventListener('input', () => {
    pv = null;
    previewInput = '';
    put(prevBox);
    updateButtons();
  });
  updateButtons();
  const doPreview = async () => {
    if (busy) return null;
    const url = input.value.trim();
    busy = true;
    updateButtons();
    put(prevBox, h('div', { class: 'prev m', text: 'Loading source…' }));
    try {
      const d = detect(url);
      if (d.platform === 'web' && !(await requestOrigin(d.url.origin))) throw new Error('Permission to read this site was declined');
      const result = await preview(url, st.settings?.modes);
      if (input.value.trim() !== url) return null;
      pv = result;
      previewInput = url;
      put(prevBox, h('div', { class: 'prev' },
        h('div', { class: 'h', text: pv.title }),
        h('div', { class: 'm', text: `${platformIcon(pv.platform)} ${pv.note}` }),
        ...pv.latest.slice(0, 3).map((t) => h('div', { class: 'm latest', text: '• ' + t }))));
      return result;
    } catch (e) {
      if (input.value.trim() === url) put(prevBox, h('div', { class: 'prev err', text: String(e?.message || e) }));
      return null;
    } finally {
      busy = false;
      updateButtons();
    }
  };
  followBtn.addEventListener('click', async () => {
    if (busy) return;
    if ((!pv || previewInput !== input.value.trim()) && !(await doPreview())) return;
    const dup = st.sources.find((x) => x.url === pv.url || (pv.feedUrl && x.feedUrl === pv.feedUrl));
    if (dup) { toast('Already following'); return; }
    const now = nowIso();
    const src = { v: 1, id: newId(), url: pv.url, platform: pv.platform, title: pv.title.slice(0, 200), feedUrl: pv.feedUrl, handle: pv.handle, createdAt: now, updatedAt: now, deleted: false };
    await guarded(async () => {
      busy = true;
      followBtn.textContent = 'Following…';
      updateButtons();
      await writeEnc(st.s, `sources/${src.id}.json.enc`, src);
      for (const gid of chosen) {
        const g = groupMeta(gid) || draft.find((d) => d.id === gid);
        if (g) { await saveGroup({ ...g, sourceIds: [...new Set([...(g.sourceIds || []), src.id])] }); await touchRecentGroup(g.id); }
      }
      close();
      toast(`Following ${src.title}. It appears in the next edition.`);
      remember(`sources/${src.id}.json.enc`, src);
      render();
      // First Reddit follow: ask once for the Collect acknowledgement (Collect is the default).
      if (src.platform === 'reddit' && effMode(src.platform) === 'collect' && !st.settings?.collectAck?.[src.platform]) {
        collectAckSheet(appCtx(), src.platform);
      }
    });
    busy = false;
    followBtn.textContent = 'Follow';
    updateButtons();
  });
  const close = sheet('Follow', [
    h('div', { class: 'rowin' }, input, previewBtn),
    prevBox,
    h('div', { class: 'lab', text: 'ADD TO GROUP (OPTIONAL)' }),
    chips,
    followBtn,
  ]);
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !followBtn.disabled) followBtn.click(); });
}


/* ---------- actions ---------- */
export async function guarded(fn) {
  try { await fn(); } catch (e) { toast(String(e?.message || e)); }
}

export function refreshFailure() {
  const error = st.run?.state === 'failed' && !st.refreshWatch ? st.run.error : null;
  if (!error) return null;
  const reconnect = error.includes('choose Reconnect');
  return h('div', { class: 'warn refresh-failure', attrs: { role: 'status' } },
    h('span', { text: reconnect ? 'GitHub sign-in needs renewal.' : error }),
    reconnect ? h('button', { class: 'link', text: 'Reconnect GitHub', onclick: () => reconnectSheet(appCtx()) }) : null);
}

export function xBudgetNotice() {
  const limit = Number(xMonthlyLimit(st.settings));
  const spend = st.xBudget?.month === nowIso().slice(0, 7) ? st.xBudget.posts * (st.xBudget.postCostUsd ?? 0.005) : 0;
  if (spend + 1e-9 < limit) return null;
  return h('div', { class: 'banner err x-limit-notice', attrs: { role: 'status' } },
    h('strong', { text: 'X monthly limit reached' }),
    h('div', { text: 'Showing saved posts. Paid X reads are paused.' }));
}

export function markRefreshingTile(tile, sourceId = null, groupId = null) {
  const request = st.refreshWatch?.reason === 'refresh' ? st.refreshWatch : null;
  const redditSource = st.job?.state === 'running' && st.job.refreshAt ? st.job.sources?.[0]?.id : null;
  const groupTarget = request?.groupId && groupMeta(request.groupId);
  const matchesGroup = groupTarget && (sourceId ? groupTarget.sourceIds?.includes(sourceId) : groupTarget.id === groupId);
  const matchesRequest = request && (request.groupId ? matchesGroup : !request.sourceId || request.sourceId === sourceId);
  const refreshing = matchesRequest || (redditSource && redditSource === sourceId);
  if (refreshing) {
    tile.inert = true;
    tile.dataset.refreshing = 'true';
  }
  return tile;
}

export async function refreshNow(sourceId = null, groupId = null) {
  if (st.refreshWatch || st.refreshSubmitting) return;
  const id = typeof sourceId === 'string' ? sourceId : null;
  const at = nowIso();
  st.refreshSubmitting = true;
  const r = await sendMsg({ type: 'refresh', at, ...(id ? { sourceId: id } : {}), ...(groupId ? { groupId } : {}) });
  st.refreshSubmitting = false;
  const group = groupId && groupMeta(groupId);
  toast(r?.ok ? (group ? `Refresh requested for ${group.name || 'group'}.` : 'Refresh requested.') : `Couldn't request: ${r?.error || 'error'}`);
}

export async function reload() {
  await loadAll();
  render();
}

/* ---------- times ---------- */
/**
 * A muted time label that refreshes every minute (one shared timer per page).
 * @param {string|number|null} when @param {{seen?:boolean, prefix?:string, ago?:boolean, cls?:string}} [o]
 */
export function timeEl(when, o = {}) {
  const el = h('span', { class: o.cls || 'tm' });
  if (when == null) return null;
  el.dataset.ts = String(typeof when === 'number' ? when : Date.parse(when));
  if (o.seen) el.dataset.seen = '1';
  if (o.prefix) el.dataset.prefix = o.prefix;
  if (o.ago) el.dataset.ago = '1';
  paintTime(el);
  return el.dataset.ts === 'NaN' ? null : el;
}

function paintTime(el) {
  const r = relTime(Number(el.dataset.ts));
  if (!r) { el.textContent = ''; return; }
  const label = el.dataset.ago ? agoText(r.label) : r.label;
  const text = `${el.dataset.prefix || ''}${el.dataset.seen ? 'seen ' : ''}${label}`;
  el.textContent = text;
  el.title = (el.dataset.seen ? 'First seen ' : '') + r.title;
  el.setAttribute('aria-label', el.title);
}

setInterval(() => document.querySelectorAll('[data-ts]').forEach(paintTime), 60_000);

/** Newest item time across items, as a "latest 2h ago" / "all read ✓ · 2h" label. */
function latestLine(items, unread) {
  const ms = newestMs(items, st.edition);
  if (ms == null) return null;
  return unread ? timeEl(ms, { prefix: 'latest ', ago: true, cls: 'm tm' }) : timeEl(ms, { prefix: 'all read ✓ · ', cls: 'm tm' });
}

/** Time element for one item. */
export function itemTimeEl(it) {
  const w = itemWhen(it, st.edition);
  return w.iso ? timeEl(w.iso, { seen: w.seen }) : null;
}

export { latestLine };

/* ---------- shared rows ---------- */
/** Click opens; right-click / long-press opens the menu. */
export function pressable(cls, onOpen, onMenu, ...kids) {
  let pressTimer = 0;
  const row = h('button', {
    class: cls,
    onclick: onOpen,
    oncontextmenu: (e) => { e.preventDefault(); onMenu?.(); },
    onpointerdown: () => { if (onMenu) pressTimer = setTimeout(() => { pressTimer = -1; onMenu(); }, 550); },
    onpointerup: () => clearTimeout(pressTimer),
    onpointerleave: () => clearTimeout(pressTimer),
  }, ...kids);
  // swallow the click that follows a long-press
  row.addEventListener('click', (e) => { if (pressTimer === -1) { e.stopImmediatePropagation(); pressTimer = 0; } }, true);
  return row;
}

export function groupRow(g) {
  const items = uniqItems(groupSourceList(g.id).flatMap((x) => x.items));
  const n = unreadCount(items);
  const eg = (st.edition?.groups || []).find((x) => x.groupId === g.id);
  const muted = g.muteUntil && Date.parse(g.muteUntil) > Date.now();
  const menu = () => groupMenu(groupMeta(g.id));
  const main = pressable('srow-main', () => openGroup(g.id), menu,
    h('div', { class: 'e', text: g.emoji || '📁' }),
    h('div', { class: 'f1' }, h('div', { class: 'h', text: g.name || 'Group' }), eg?.note ? h('div', { class: 'm', text: eg.note }) : latestLine(items, n)),
    muted ? h('span', { class: 'm', text: 'muted' }) : null,
    n ? h('span', { class: 'pill', text: String(n) }) : null);
  return markRefreshingTile(h('div', { class: 'g srow' + (muted ? ' muted' : '') }, main,
    h('button', { class: 'ic srow-more', text: '⋯', title: 'Group options', onclick: menu,
      attrs: { 'aria-label': `Options for ${g.name || 'group'}` } })), null, g.id);
}

export function sourceRow(id, es, n, groupId = null) {
  const doc = st.sources.find((x) => x.id === id);
  const menu = doc ? () => sourceSheet(doc, groupId) : null;
  const main = pressable('srow-main', () => openSource(id, groupId), menu,
    h('div', { class: 'e', text: platformIcon(doc?.platform || es?.platform) }),
    h('div', { class: 'f1' }, h('div', { class: 'h', text: sourceTitle(id, es) }), latestLine(es?.items || [], n)),
    n ? h('span', { class: 'pill', text: String(n) }) : null);
  return markRefreshingTile(h('div', { class: 'g srow' }, main,
    menu ? h('button', { class: 'ic srow-more', text: '⋯', title: 'Source options', onclick: menu }) : null), id);
}

export function caughtUp(ids) {
  return ids.length && ids.every((id) => st.read.has(id)) ? h('div', { class: 'done', text: "You're all caught up ✓" }) : null;
}

function postText(text) {
  return text.replaceAll('&amp;', '&').split(/(https?:\/\/[^\s<>"']+)/gi).flatMap((part, index) => {
    if (index % 2 === 0) return [part];
    const url = part.replace(/[.,!?;:)\]]+$/, '');
    const href = safeUrl(url);
    return href ? [h('a', { class: 'link', text: url.replace(/^https?:\/\//i, ''),
      attrs: { href, target: '_blank', rel: 'noopener noreferrer' } }), part.slice(url.length)] : [part];
  });
}

export function itemRow(it, xPost = false) {
  const read = st.read.has(it.itemId);
  const saved = st.saved.has(it.itemId);
  const time = itemTimeEl(it);
  return h('div', { class: 'it' + (read ? ' r' : '') + (xPost ? ' x-post' : '') },
    h('span', { class: 'd' }),
    xPost ? h('div', { class: 'f1 x-message' }, ...postText(it.text || it.title || it.url || ''))
    : h('button', { class: 'f1 itxt', onclick: () => openItem(it), title: safeUrl(it.url) || '' },
      h('div', { text: it.title || it.url })),
    xPost ? h('button', { class: 'x-post-link', title: 'Open original post on X', onclick: () => openItem(it) },
      time || 'Open on X', ' ↗') : time,
    h('button', { class: 'ic star' + (saved ? ' on' : ''), text: saved ? '★' : '☆', title: saved ? 'Unsave' : 'Save', onclick: () => toggleSaved(it) }));
}

/* ---------- full page + live sync ---------- */
/** Open the full-page view, reusing an existing Digest tab. */
export async function openFullPage(hash = '') {
  const url = chrome.runtime.getURL('app.html');
  const [tab] = await chrome.tabs.query({ url: url + '*' }).catch(() => []);
  if (tab?.id != null) {
    await chrome.tabs.update(tab.id, { active: true, ...(hash ? { url: url + hash } : {}) });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } else {
    await chrome.tabs.create({ url: url + hash });
  }
}

/** Apply this device's read/saved changes made in another page (side panel <-> full page) without a reload. */
export function applyMyReadsChange(oldV, newV) {
  const aliases = st.edition?.itemAliases;
  const a = applyIdDiff(st.read, canonicalItemIds(oldV?.read, aliases), canonicalItemIds(newV?.read, aliases));
  const b = applyIdDiff(st.saved, canonicalItemIds(oldV?.saved, aliases), canonicalItemIds(newV?.saved, aliases));
  return a || b;
}

function applySummary(summary) {
  if (!summary) return false;
  const previous = st.summary;
  if (previous) {
    if (Date.parse(summary.at) < Date.parse(previous.at)) return false;
    if (summary.at === previous.at) {
      if (previous.state !== 'running') return false;
      if (summary.state === 'running') {
        const previousSteps = previous.steps?.length || 0;
        const steps = summary.steps?.length || 0;
        if (steps < previousSteps || (steps === previousSteps && (summary.draft?.length || 0) <= (previous.draft?.length || 0))) return false;
      }
    }
  }
  st.summary = summary;
  return true;
}

let runTimer;
function watchRun(delay = 3000) {
  if (runTimer || !st.refreshWatch || !st.s || document.hidden) return;
  const session = st.s;
  const { at: requested, reason } = st.refreshWatch;
  if (reason === 'summary' && st.summary?.at === requested && st.summary.state !== 'running') return;
  runTimer = setTimeout(async () => {
    try {
      if (st.s !== session || st.refreshWatch?.at !== requested || document.hidden) return;
      if (reason === 'refresh') {
        await send('pollRefreshStatus');
        return;
      }
      const result = await readEnc(session, 'meta/ai-summary.json.enc');
      if (st.s === session && result?.at === requested && applySummary(result)) {
        render();
        if (result.state !== 'running') send('poll');
      }
    } catch { /* Retry on the next tick while this request is active. */ }
    finally {
      runTimer = null;
      watchRun();
    }
  }, delay);
}
document.addEventListener('visibilitychange', () => watchRun(0));

chrome.storage.onChanged.addListener((changes, area) => {
  if (!st.s) return;
  if (area === 'session') {
    if (changes.rawKey && !changes.rawKey.newValue) { st.run = null; st.summary = null; st.xBudget = null; st.refreshWatch = null; return; }
    if (changes.refreshWatch) st.refreshWatch = changes.refreshWatch.newValue || null;
    const sourceChange = changes.sourceChange?.newValue;
    if (sourceChange?.deleted) {
      remember(`sources/${sourceChange.id}.json.enc`, sourceChange);
      hooks.leave('source', sourceChange.id);
      render();
    } else if (sourceChange || changes.refreshSettingsChanged) {
      reload();
    }
    const poll = changes.lastPoll?.newValue;
    const runChanged = poll?.run && (poll.run.at !== st.run?.at || poll.run.state !== st.run?.state);
    if (runChanged) st.run = poll.run;
    const summaryChanged = applySummary(poll?.summary);
    const budget = poll?.xBudget;
    const budgetChanged = budget && (budget.month !== st.xBudget?.month || budget.posts !== st.xBudget?.posts
      || budget.postCostUsd !== st.xBudget?.postCostUsd);
    if (budgetChanged) st.xBudget = budget;
    if (changes.refreshWatch) watchRun(0);
    if (poll) hooks.onPoll();
    if (poll?.builtAt && (!st.edition || Date.parse(poll.builtAt) > Date.parse(st.edition.builtAt))) {
      reload();
    } else if (changes.refreshWatch || runChanged || summaryChanged || budgetChanged) {
      render();
    }
  }
  if (area === 'local' && changes.myReads && applyMyReadsChange(changes.myReads.oldValue, changes.myReads.newValue)) render();
});
