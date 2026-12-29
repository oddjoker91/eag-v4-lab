// Full-page Digest (app.html): tiles/list home, group/source pages, unread, saved, search, settings.
// All data logic and sheets come from ui/core.js (shared with the side panel).
import { h, put, seg, platformIcon } from './ui/dom.js';
import { getUsage, renderSettings, xMonthlyLimit } from './ui/settings.js';
import { logsView } from './ui/logs.js';
import { agoText, relTime } from './lib/time.js';
import { clearOriginalX, parkOriginalX, showOriginalX } from './ui/x-embed.js';
import { groupMembers, homeLayout, parseRoute, searchAll, unreadFlat, allItems } from './lib/layout.js';
import { getConfig, getSession, lock, unlock } from './lib/store.js';
import {
  hooks, st, send, applyTheme, getPrefs, setPrefs, loadAll, unreadCount, uniqItems, edSources, sourceTitle, groupMeta, markRead, openItem,
  appCtx, groupMenu, sourceSheet, groupSheet, openFollow, refreshNow, markRefreshingTile, refreshFailure, xBudgetNotice, reload, groupRow, sourceRow, itemRow, caughtUp,
  latestLine, sourceLink, sourceWindowNote, windowDaysLabel, openGroup, openSource, sourcePlatform as platOf, sourceGroup, sourcesByPlatform, visibleEdition,
} from './ui/core.js';

const PLAT = { x: 'X', reddit: 'Reddit', youtube: 'YouTube', rss: 'RSS', web: 'Web' };
const CARD_ITEMS = 6;
const X_PREVIEW_ITEMS = 3;

let route = parseRoute(location.hash);
let mode = 'tiles';
/** items in the current main view, in order, for j/k/o/m */
let kbItems = [];
let kbIndex = -1;
/** window to open the side panel in (for first-time setup) */
let myWindowId = null;

const $page = () => document.getElementById('page');
const els = {};

hooks.render = () => render();
hooks.onPoll = () => refreshUsage();
hooks.open = (kind, id, groupId) => {
  location.hash = kind === 'source' && groupId ? `#group/${groupId}/source/${id}` : `#${kind}/${id}`;
};
hooks.go = (v) => { location.hash = v === 'home' ? '' : `#${v}`; };
hooks.lockNow = () => lockNow();
hooks.restart = () => { st.s = null; st.settings = null; start(); };
hooks.leave = (kind, id) => { if (route.view === kind && route.id === id) location.hash = ''; };

/* ---------- skeleton (built once so the search box keeps focus) ---------- */
function skeleton() {
  els.search = h('input', { class: 'in', type: 'search', placeholder: '🔍 Search posts and sources', autocomplete: 'off' });
  let t = 0;
  els.search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const q = els.search.value.trim();
      if (q) location.replace(`#search/${encodeURIComponent(q)}`);
      else if (route.view === 'search') location.replace('#');
    }, 250);
  });
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { els.search.value = ''; els.search.blur(); if (route.view === 'search') location.hash = ''; }
  });
  els.mode = h('span');
  els.side = h('nav', { class: 'fp-side' });
  els.usage = {
    run: h('span', { text: '—' }), engineRuns: h('span', { text: '—' }), relayRuns: h('span', { text: '—' }),
    requests: h('span', { text: '—' }), returned: h('span', { text: '—' }), spend: h('span', { text: '—' }),
  };
  els.usageAt = 0;
  els.main = h('main', { class: 'fp-main' });
  put($page(), h('div', { class: 'fp' },
    h('header', { class: 'fp-top' },
      h('button', { class: 'fp-logo', text: 'Digest', onclick: () => { location.hash = ''; } }),
      h('div', { class: 'fp-search' }, els.search),
      h('span', { class: 'fp-sp' }),
      els.mode,
      h('button', { class: 'fp-ib', text: '↻', title: 'Refresh', onclick: refreshNow }),
      h('button', { class: 'fp-ib', text: '⚙', title: 'Settings', onclick: () => { location.hash = '#settings'; } }),
      h('button', { class: 'btn', text: '+ Follow', onclick: () => openFollow() })),
    h('div', { class: 'fp-wrap' }, els.side, els.main)));
}

/* ---------- helpers ---------- */
function members(g) {
  const es = edSources();
  return groupMembers(g, st.sources).map((id) => ({ id, es: es.get(id), n: unreadCount(es.get(id)?.items || []) }))
    .sort((a, b) => (b.n - a.n) || sourceTitle(a.id, a.es).localeCompare(sourceTitle(b.id, b.es)));
}
const groupUnread = (g) => unreadCount(uniqItems(members(g).flatMap((m) => m.es?.items || [])));
const icon = (p, cls = 'fp-ic') => h('div', { class: `${cls} p-${p}`, text: p === 'reddit' ? 'r/' : platformIcon(p) });
const dots = (fn) => h('button', { class: 'fp-dots', text: '⋯', title: 'Options', onclick: (e) => { e.stopPropagation(); fn(); } });
const row = (it) => { kbItems.push(it); return itemRow(it); };
function xRow(item, embeds) {
  kbItems.push(item);
  const card = itemRow(item, true);
  if (embeds) showOriginalX(card, item.url);
  return card;
}

const box = (msg, action) => h('div', { class: 'empty' }, h('p', { text: msg }), action || null);


/* ---------- side rail ---------- */
function statusLine(label, value) {
  return h('div', { class: 'fp-status-line' }, h('span', { text: label }),
    typeof value === 'string' ? h('span', { text: value }) : value);
}

const usageSignature = () => [st.edition?.builtAt, st.refreshWatch?.at, st.run?.at, st.run?.state,
  st.job?.id, st.job?.state, st.summary?.at, st.summary?.state].join('|');
const usageActive = () => Boolean(st.refreshWatch || st.job?.state === 'running' || st.run?.state === 'running');
let usageInFlight = false;
function refreshUsage() {
  const session = st.s;
  const usage = els.usage;
  if (!session || !usage || document.hidden || usageInFlight) return;
  const signature = usageSignature();
  const now = Date.now();
  if (els.usageSignature === signature && now - els.usageAt < (usageActive() ? 15_000 : 60_000)) return;
  els.usageSignature = signature;
  els.usageAt = now;
  usageInFlight = true;
  getUsage(session).then(data => {
    if (st.s !== session || els.usage !== usage) return;
    for (const key of ['engineRuns', 'relayRuns', 'requests', 'returned', 'spend']) {
      if (data[key] !== '—' || !usage[key].textContent) usage[key].textContent = String(data[key]);
    }
    usage.requests.title = usage.returned.title = data.partialHistory ? 'Since X usage tracking began' : '';
    usage.spend.title = 'Estimate from X post reads and reservations';
  }).catch(() => {}).finally(() => {
    usageInFlight = false;
    // A run may have started or finished while this request was in flight.
    if (usageSignature() !== signature || els.usage !== usage) refreshUsage();
  });
}
setInterval(() => { if (usageActive()) refreshUsage(); }, 15_000);
document.addEventListener('visibilitychange', refreshUsage);

function drawSide() {
  const items = allItems(visibleEdition());
  const unread = items.filter((i) => !st.read.has(i.itemId)).length;
  const nav = (label, hash, n, on) => h('button', { class: 'fp-nav' + (on ? ' on' : ''), onclick: () => { location.hash = hash; } },
    h('span', { text: label }), n != null ? h('b', { text: String(n) }) : null);
  const ed = st.edition;
  const built = ed?.builtAt ? new Date(ed.builtAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const job = st.job?.state === 'running' ? st.job : null;
  const collected = relTime(st.lastCollect?.at);
  const usage = els.usage;
  refreshUsage();
  const run = st.run;
  usage.run.textContent = st.refreshWatch?.reason !== 'summary' && st.refreshWatch && run?.windowEnd !== st.refreshWatch.at ? 'Queued…'
    : ({ done: 'Complete', failed: 'Failed', running: 'Running…', queued: 'Queued' }[run?.state] || '—');
  usage.run.className = run?.state === 'failed' && !st.refreshWatch ? 'err' : '';
  usage.run.title = st.refreshWatch?.reason !== 'summary' && st.refreshWatch && run?.windowEnd !== st.refreshWatch.at ? 'Refresh requested' : (run?.error || '');
  put(els.side,
    nav('All', '#', items.length, route.view === 'home'),
    nav('Unread', '#unread', unread, route.view === 'unread'),
    nav('Saved', '#saved', st.saved.size, route.view === 'saved'),
    st.groups.length ? h('div', { class: 'lab', text: 'GROUPS' }) : null,
    ...st.groups.map((g) => nav(`${g.emoji || '📁'} ${g.name || 'Group'}`, `#group/${g.id}`, groupUnread(g) || null,
      route.view === 'group' && route.id === g.id || route.groupId === g.id && g.sourceIds?.includes(route.id))),
    h('div', { class: 'lab', text: 'STATUS' }),
    h('div', { class: 'fp-status' },
      statusLine('Last run', usage.run),
      statusLine('Edition', built || '—'),
      statusLine('Refresh window', windowDaysLabel()),
      job ? statusLine('Collect', `${job.index + 1}/${job.sources.length}…`)
        : collected ? statusLine('Collect', h('span', {
          text: `${agoText(collected.label)} · ${st.lastCollect.count || 0} new`, title: collected.title,
        })) : null,
      refreshFailure(),
      h('button', { class: 'link fp-ai-link', text: 'Logs ›', onclick: () => { location.hash = '#logs'; } })),
    h('div', { class: 'lab', text: 'USAGE THIS MONTH', title: 'UTC calendar month' }),
    h('div', { class: 'fp-status' },
      statusLine('Engine runs', usage.engineRuns),
      statusLine('Relay runs', usage.relayRuns),
      statusLine('X requests', usage.requests),
      statusLine('X posts', usage.returned),
      statusLine('X spend', usage.spend),
      statusLine('X budget', `$${Number(xMonthlyLimit(st.settings)).toFixed(2)}`)));
}

/* ---------- views ---------- */
function groupTile(g) {
  const ms = members(g);
  const n = groupUnread(g);
  return markRefreshingTile(h('div', { class: 'fp-tile grp', attrs: { role: 'button', tabindex: '0' }, onclick: () => { location.hash = `#group/${g.id}`; } },
    n ? h('span', { class: 'pill', text: String(n) }) : null,
    h('div', { class: 'fp-ic', text: g.emoji || '📁' }),
    h('div', { class: 'fp-nm', text: g.name || 'Group' }),
    h('div', { class: 'm', text: `${ms.length} source${ms.length === 1 ? '' : 's'}` }),
    latestLine(uniqItems(ms.flatMap((m) => m.es?.items || [])), n),
    h('div', { class: 'fp-stack' }, ...ms.slice(0, 5).map((m) => { const p = platOf(m.id, m.es); return h('span', { class: `p-${p}`, text: p === 'reddit' ? 'r/' : platformIcon(p) }); })),
    dots(() => groupMenu(g))), null, g.id);
}

function sourceTile(id, es, n, groupId = null) {
  const doc = st.sources.find((x) => x.id === id);
  const p = platOf(id, es);
  const its = es?.items || [];
  return markRefreshingTile(h('div', { class: 'fp-tile' + (n ? '' : ' read'), attrs: { role: 'button', tabindex: '0' }, onclick: () => openSource(id, groupId) },
    n ? h('span', { class: 'pill', text: String(n) }) : null,
    icon(p),
    h('div', { class: 'fp-nm', text: sourceTitle(id, es) }),
    h('div', { class: 'm', text: PLAT[p] || p }),
    its.length ? latestLine(its, n) : h('div', { class: 'm', text: 'nothing new' }),
    doc ? dots(() => sourceSheet(doc, groupId)) : null), id);
}

function platformSections(sources, layout, renderSource) {
  return sourcesByPlatform(sources).map(({ label, sources }) => h('section', { class: 'fp-platform' },
    h('h3', { class: 'lab', text: label }), label === 'X' ? xBudgetNotice() : null, h('div', { class: layout }, ...sources.map(renderSource))));
}

function viewHome() {
  const body = [];
  if (st.error) body.push(h('div', { class: 'banner err', text: st.error }));
  if (!st.edition) body.push(box('No edition yet.', h('button', { class: 'btn', text: 'Build one now', onclick: refreshNow })));
  const es = edSources();
  const layout = homeLayout(st.groups, st.sources, es, st.read);
  const groups = layout.groups.map(groupMeta).filter(Boolean);
  const loose = layout.loose.map((x) => ({ ...x, es: es.get(x.id) }))
    .sort((a, b) => (b.n - a.n) || sourceTitle(a.id, a.es).localeCompare(sourceTitle(b.id, b.es)));
  body.push(h('div', { class: 'fp-h' }, h('h2', { text: 'Groups' }), h('span', { class: 'm', text: 'collective unread' })));
  if (mode === 'tiles') {
    body.push(h('div', { class: 'fp-tiles' }, ...groups.map(groupTile),
      h('button', { class: 'fp-tile new', text: '+ New group', onclick: () => groupSheet(null) })));
  } else {
    body.push(h('div', { class: 'fp-list' }, ...groups.map((g) => groupRow(g)),
      h('button', { class: 'link new', text: '+ New group', onclick: () => groupSheet(null) })));
  }
  body.push(h('div', { class: 'fp-h fp-sec' }, h('h2', { text: 'Sources' }), h('span', { class: 'm', text: 'not in a group' }),
    loose.length ? h('button', { class: 'link', text: 'Group sources', onclick: () => groupSheet(null, loose.map((x) => x.id)) }) : null));
  if (!loose.length) body.push(h('p', { class: 'm', text: st.sources.length ? 'Every source is in a group.' : 'Nothing followed yet. Click + Follow.' }));
  else if (mode === 'tiles') body.push(...platformSections(loose, 'fp-tiles', (x) => sourceTile(x.id, x.es, x.n)));
  else body.push(...platformSections(loose, 'fp-list', (x) => sourceRow(x.id, x.es, x.n)));
  return body;
}

function crumb(title, n, group, ...right) {
  const separator = () => h('span', { text: '›', attrs: { 'aria-hidden': 'true' } });
  return h('div', { class: 'fp-bc' }, h('nav', { class: 'fp-path', attrs: { 'aria-label': 'Breadcrumb' } },
    h('button', { class: 'link', text: 'Digest', onclick: () => { location.hash = ''; } }), separator(),
    group ? h('button', { class: 'link', text: group.name || 'Group', onclick: () => openGroup(group.id) }) : null,
    group ? separator() : null, h('b', { text: title, attrs: { 'aria-current': 'page' } })),
    n ? h('span', { class: 'pill', text: `${n} unread` }) : null,
    h('span', { class: 'fp-sp' }), ...right);
}

function groupSourceCard({ id, es, n }, groupId) {
  const doc = st.sources.find((source) => source.id === id);
  const x = platOf(id, es) === 'x';
  const items = es?.items || [];
  const count = x ? X_PREVIEW_ITEMS : CARD_ITEMS;
  const preview = items.slice(0, count).map((it) => x ? xRow(it, true) : row(it));
  if (!preview.length) preview.push(h('div', { class: 'm', text: 'Nothing new.' }));
  return markRefreshingTile(h('div', { class: x ? 'fp-card fp-x-source' : 'fp-card' },
    h('div', { class: 'fp-ch' }, icon(platOf(id, es)),
      h('button', { class: 'fp-title', text: sourceTitle(id, es), onclick: () => openSource(id, groupId) }),
      latestLine(items, n),
      n ? h('span', { class: 'pill', text: String(n) }) : null,
        doc ? h('button', { class: 'fp-ib', text: '⋯', title: 'Source options', onclick: () => sourceSheet(doc, groupId) }) : null),
    ...(x && items.length ? [h('div', { class: 'fp-cols fp-posts fp-x-posts' }, ...preview)] : preview),
    items.length > count ? h('button', { class: 'link fp-more', text: `${items.length - count} more ›`, onclick: () => openSource(id, groupId) }) : null), id);
}

function viewGroup() {
  const g = groupMeta(route.id);
  if (!g) return [box('This group no longer exists.', h('button', { class: 'btn', text: 'Back to Digest', onclick: () => { location.hash = ''; } }))];
  const ms = members(g);
  const items = uniqItems(ms.flatMap((m) => m.es?.items || []));
  const ids = items.map((i) => i.itemId);
  const body = [crumb(`${g.emoji || '📁'} ${g.name || 'Group'}`, unreadCount(items), null,
    h('button', { class: 'fp-ib', text: '✓', title: 'Mark all read', onclick: () => markRead(ids, true) }),
    h('button', { class: 'fp-ib', text: '⋯', title: 'Group options', onclick: () => groupMenu(g) }))];
  if (!ms.length) { body.push(box('No sources in this group yet.')); return body; }
  if (mode === 'list') {
    body.push(...platformSections(ms, 'fp-list', (m) => sourceRow(m.id, m.es, m.n, g.id)));
  } else {
    body.push(...platformSections(ms, 'fp-cols', (m) => groupSourceCard(m, g.id)));
  }
  body.push(caughtUp(ids));
  return body;
}

function viewSource() {
  const es = edSources().get(route.id);
  const doc = st.sources.find((x) => x.id === route.id);
  if (!doc && !es) return [box('This source no longer exists.')];
  const group = sourceGroup(route.id, route.groupId);
  const xPost = platOf(route.id, es) === 'x';
  const its = es?.items || [];
  const ids = its.map((i) => i.itemId);
  const body = [crumb(`${platformIcon(platOf(route.id, es))} ${sourceTitle(route.id, es)}`, unreadCount(its), group,
    h('button', { class: 'fp-ib', text: '✓', title: 'Mark all read', onclick: () => markRead(ids, true) }),
    doc ? h('button', { class: 'fp-ib', text: '⋯', title: 'Source options', onclick: () => sourceSheet(doc, group?.id) }) : null), sourceLink(doc), sourceWindowNote(doc || es)];
  if (xPost) body.push(xBudgetNotice());
  if (!its.length) body.push(box("Nothing from this source in today's edition."));
  else body.push(h('div', { class: mode === 'tiles' ? (xPost ? 'fp-cols fp-posts fp-x-posts' : 'fp-cols fp-posts') : 'fp-list' },
    ...its.map((it) => xPost ? xRow(it, mode === 'tiles') : row(it))), caughtUp(ids));
  return body;
}

function viewUnread() {
  const its = unreadFlat(visibleEdition(), st.read);
  const es = edSources();
  const body = [h('div', { class: 'fp-h' }, h('h2', { text: 'Unread' }), h('span', { class: 'm', text: 'newest first' }),
    its.length ? h('button', { class: 'link', text: 'Mark all read', onclick: () => markRead(its.map((i) => i.itemId), true) }) : null)];
  if (!its.length) { body.push(h('div', { class: 'done', text: "You're all caught up ✓" })); return body; }
  const list = h('div', { class: 'fp-list' });
  for (const it of its) list.append(h('div', { class: 'fp-src', text: `${platformIcon(platOf(it.sourceId, es.get(it.sourceId)))} ${sourceTitle(it.sourceId, es.get(it.sourceId))}` }), row(it));
  body.push(list);
  return body;
}

async function viewSaved() {
  const { savedMeta = {} } = await chrome.storage.local.get('savedMeta');
  const all = new Map(allItems(st.edition).map((i) => [i.itemId, i]));
  const ids = [...st.saved].reverse();
  const body = [h('div', { class: 'fp-h' }, h('h2', { text: 'Saved' }))];
  if (!ids.length) body.push(box('Nothing saved yet. Click ☆ on any item.'));
  else body.push(h('div', { class: 'fp-list' }, ...ids.map((id) => row(all.get(id) || { itemId: id, title: savedMeta[id]?.title || id, url: savedMeta[id]?.url }))));
  return body;
}

function viewSearch() {
  const r = searchAll(route.q, st.edition, st.sources, st.groups);
  const es = edSources();
  const body = [h('div', { class: 'fp-h' }, h('h2', { text: `Results for “${route.q}”` }))];
  if (!r.items.length && !r.sources.length && !r.groups.length) { body.push(box('No matches.')); return body; }
  if (r.groups.length) body.push(h('div', { class: 'lab', text: 'GROUPS' }), h('div', { class: 'fp-list' }, ...r.groups.map((id) => groupRow(groupMeta(id)))));
  if (r.sources.length) body.push(h('div', { class: 'lab', text: 'SOURCES' }), h('div', { class: 'fp-list' }, ...r.sources.map((id) => sourceRow(id, es.get(id), unreadCount(es.get(id)?.items || [])))));
  if (r.items.length) body.push(h('div', { class: 'lab', text: 'POSTS' }), h('div', { class: 'fp-list' }, ...r.items.map(row)));
  return body;
}

function viewSettings() {
  const holder = h('div', { class: 'fp-settings' });
  if (!st.settings) return [h('p', { class: 'm', text: 'Loading…' })];
  const header = (title, left, right) => h('div', { class: 'hd' }, left, h('b', { text: title }), ...(right || []));
  renderSettings(appCtx(), (head, body) => put(holder, head, ...body), header);
  return [holder];
}

/* ---------- render ---------- */
let renderSeq = 0;
async function render() {
  if (!st.s) return;
  if (!els.main) skeleton();
  const seq = ++renderSeq;
  put(els.mode, seg([{ value: 'tiles', label: '▦ Tiles' }, { value: 'list', label: '☰ List' }], mode, (v) => {
    mode = v;
    setPrefs({ pageMode: v });
    render();
  }));
  if (route.view !== 'search' && document.activeElement !== els.search) els.search.value = '';
  if (route.view === 'search' && document.activeElement !== els.search) els.search.value = route.q || '';
  if (st.loading && !st.settings) { parkOriginalX(); put(els.main, box('Loading…')); return; }
  drawSide();
  parkOriginalX();
  kbItems = [];
  let body;
  if (route.view === 'group') body = viewGroup();
  else if (route.view === 'source') body = viewSource();
  else if (route.view === 'unread') body = viewUnread();
  else if (route.view === 'saved') body = await viewSaved();
  else if (route.view === 'search') body = viewSearch();
  else if (route.view === 'settings') body = viewSettings();
  else if (route.view === 'logs') body = [crumb('Logs'), logsView(st)];
  else body = viewHome();
  if (seq !== renderSeq) return;
  put(els.main, ...body);
  const title = route.view === 'group' ? groupMeta(route.id)?.name : route.view === 'source' ? sourceTitle(route.id, edSources().get(route.id)) : null;
  document.title = title ? `${title} · Digest` : 'Digest';
  if (kbIndex >= kbItems.length) kbIndex = kbItems.length - 1;
  markKb();
}

/* ---------- keyboard: / search, j/k move, o open, m mark read, Esc ---------- */
function markKb() {
  const rows = els.main?.querySelectorAll('.it') || [];
  rows.forEach((r, i) => r.classList.toggle('kb-focus', i === kbIndex));
  if (kbIndex >= 0) rows[kbIndex]?.scrollIntoView({ block: 'nearest' });
}

addEventListener('keydown', (e) => {
  if (!st.s || e.ctrlKey || e.metaKey || e.altKey) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  const sheetOpen = !document.getElementById('sheet').hidden;
  if (e.key === 'Escape') {
    if (sheetOpen) { document.querySelector('#sheet .scrim')?.click(); return; }
    if (typing) { document.activeElement.blur(); return; }
    if (kbIndex >= 0) { kbIndex = -1; markKb(); return; }
    if (route.view !== 'home') location.hash = '';
    return;
  }
  if (typing || sheetOpen) return;
  if (e.key === '/') { e.preventDefault(); els.search?.focus(); els.search?.select(); return; }
  if (!kbItems.length) return;
  if (e.key === 'j') { kbIndex = Math.min(kbItems.length - 1, kbIndex + 1); markKb(); }
  else if (e.key === 'k') { kbIndex = Math.max(0, kbIndex - 1); markKb(); }
  else if (e.key === 'o' && kbIndex >= 0) openItem(kbItems[kbIndex]);
  else if (e.key === 'm' && kbIndex >= 0) markRead([kbItems[kbIndex].itemId], true);
});

addEventListener('hashchange', () => {
  route = parseRoute(location.hash);
  kbIndex = -1;
  render();
  if (route.view !== 'search') scrollTo(0, 0);
});

/* ---------- locked / not set up ---------- */
function viewLocked() {
  clearOriginalX();
  els.main = null;
  const pass = h('input', { class: 'in', type: 'password', placeholder: 'Passphrase', autocomplete: 'off' });
  const msg = h('div', { class: 'm' });
  const go = async () => {
    msg.textContent = 'Unlocking…';
    try { await unlock(pass.value); await start(); } catch (e) { msg.textContent = String(e?.message || e); }
  };
  pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  put($page(), h('div', { class: 'fp-center' },
    h('div', { class: 'lockicon', text: '🔒' }), h('h2', { text: 'Digest is locked' }), pass,
    h('button', { class: 'btn', text: 'Unlock', onclick: go }), msg));
  pass.focus();
}

function viewNotSetUp() {
  clearOriginalX();
  els.main = null;
  put($page(), h('div', { class: 'fp-center' },
    h('h2', { text: 'Set up Digest first' }),
    h('p', { class: 'm', text: 'First-time setup (Connect to GitHub) runs in the side panel. Open it, finish setup, then come back here.' }),
    h('button', { class: 'btn', text: 'Open the side panel', onclick: () => {
      // Must run inside the click (user gesture), so the window id is fetched beforehand.
      if (myWindowId != null) chrome.sidePanel.open({ windowId: myWindowId }).catch(() => {});
    } }),
    h('button', { class: 'link', text: "I've finished setup", onclick: () => start() })));
}

async function lockNow() {
  await send('flushReads');
  await lock();
  st.s = null;
  send('locked');
  viewLocked();
}

async function start() {
  const [cfg, local] = await Promise.all([getConfig(), getPrefs()]);
  applyTheme(local.theme);
  mode = local.pageMode === 'list' ? 'list' : 'tiles';
  myWindowId = (await chrome.windows.getCurrent().catch(() => null))?.id ?? null;
  if (!cfg.pairing || !cfg.wrappedToken) { viewNotSetUp(); return; }
  st.s = await getSession();
  if (!st.s) { viewLocked(); return; }
  send('collectStatus').then((r) => { st.job = r?.result || st.job || null; if (st.s && els.side) drawSide(); });
  els.main = null;
  render();
  await loadAll();
  render();
  send('panelOpened');
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.collectJob) { st.job = changes.collectJob.newValue || null; if (st.s && els.side) drawSide(); }
  if (area === 'local' && changes.lastCollect) { st.lastCollect = changes.lastCollect.newValue || null; if (st.s && els.side) drawSide(); }
  if (area === 'session' && changes.rawKey) {
    if (!changes.rawKey.newValue && st.s) { st.s = null; viewLocked(); }
    else if (changes.rawKey.newValue && !st.s) start(); // unlocked in the side panel
  }
});

const flush = () => { send('flushReads'); };
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
  else if (st.s) reload(); // pick up group/source edits made in the side panel
});
addEventListener('pagehide', flush);
addEventListener('online', () => st.s && reload());
let lastFocusSync = 0;
addEventListener('focus', () => { if (st.s && Date.now() - lastFocusSync > 30_000) { lastFocusSync = Date.now(); reload(); } });

start();
