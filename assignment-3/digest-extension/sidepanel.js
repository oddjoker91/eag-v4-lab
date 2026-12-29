// Side panel app: setup/unlock, Home, Group, Saved, Follow, Settings. Shared logic lives in ui/core.js.
import { ask, h, openTab, put, platformIcon } from './ui/dom.js';
import { collectLine, renderSettings } from './ui/settings.js';
import { logsView } from './ui/logs.js';
import { renderConnect } from './ui/connect.js';
import { groupMembers, homeLayout } from './lib/layout.js';
import { getConfig, getSession, lock, parsePairing, resetDevice, setup, unlock } from './lib/store.js';
import {
  hooks, st, send, applyTheme, getPrefs, loadAll, groupItems, uniqItems, unreadCount, edSources, sourceTitle,
  findItem, groupMeta, markRead, appCtx, groupMenu, addSourcesSheet, sourceSheet, groupSheet,
  openFollow, refreshNow, refreshFailure, xBudgetNotice, reload, groupRow, sourceRow, caughtUp, itemRow, openGroup, openFullPage, sourceLink, sourceWindowNote, windowDaysLabel, sourceGroup, sourcesByPlatform, visibleEdition,
} from './ui/core.js';

const $main = () => document.getElementById('app');

hooks.render = () => render();
hooks.go = (v) => go(v);
hooks.lockNow = () => lockNow();
hooks.restart = () => { st.s = null; st.settings = null; start(); };
hooks.open = (kind, id, groupId) => {
  if (kind === 'group') st.groupId = id;
  else {
    st.sourceId = id;
    st.sourceGroupId = groupId;
  }
  st.view = kind;
  render();
};
hooks.leave = (kind, id) => {
  if ((kind === 'group' && st.view === 'group' && st.groupId === id) || (kind === 'source' && st.view === 'source' && st.sourceId === id)) st.view = 'home';
};

/* ---------- views ---------- */
function header(title, left, right) {
  return h('div', { class: 'hd' }, left, h('b', { text: title }), ...(right || []));
}

function tabs() {
  const t = (view, label) => h('button', { class: st.view === view || (view === 'home' && (st.view === 'group' || st.view === 'source')) ? 'on' : '', text: label, onclick: () => go(view) });
  return h('nav', { class: 'tabs' }, t('home', 'Today'), t('saved', 'Saved'), t('logs', 'Logs'), t('settings', 'Settings'));
}

function shell(head, body, withTabs = true) {
  put($main(), head, h('main', { class: 'main' }, ...body), collectBanner(), withTabs ? tabs() : null);
}

function stateBox(msg, action) {
  return h('div', { class: 'empty' }, h('p', { text: msg }), action || null);
}

function platformRows(sources, groupId = null) {
  return sourcesByPlatform(sources).map(({ label, sources }) => h('section', null,
    h('h3', { class: 'lab', text: label }), label === 'X' ? xBudgetNotice() : null, ...sources.map((x) => sourceRow(x.id, x.es, x.n, groupId))));
}

function viewHome() {
  const ed = visibleEdition();
  const total = ed ? new Set((ed.groups || []).flatMap(groupItems).map((i) => i.itemId).filter((id) => !st.read.has(id))).size : 0;
  const head = header('Digest', null, [
    h('button', { class: 'ic full', title: 'Open full page', text: 'Full page ↗', onclick: () => openFullPage() }),
    h('button', { class: 'ic', title: 'Refresh', text: '↻', onclick: refreshNow }),
    h('button', { class: 'plus', title: 'Follow', text: '+', onclick: () => openFollow() }),
  ]);
  const body = [];
  if (st.refreshWatch && st.refreshWatch.reason !== 'summary') body.push(h('div', { class: 'date', text: 'Refreshing…' }));
  body.push(h('div', { class: 'date', text: 'Refresh window · Last ' + windowDaysLabel() }), refreshFailure());
  if (st.error) body.push(h('div', { class: 'banner err', text: st.error }));
  if (!ed) {
    body.push(stateBox('No edition yet.', h('button', { class: 'btn', text: 'Build one now', onclick: refreshNow })));
  } else {
    const date = new Date((ed.date || '') + 'T12:00:00');
    const when = Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
    body.push(h('div', { class: 'date', text: [when, `${total} unread`].filter(Boolean).join(' · ') }));
    if (st.lastCollect?.at && Date.now() - Date.parse(st.lastCollect.at) < 86400000) body.push(h('div', { class: 'date', text: collectLine(st.lastCollect) }));
  }
  const es = edSources();
  const layout = homeLayout(st.groups, st.sources, es, st.read);
  const groupRows = layout.groups.map((id) => groupRow(groupMeta(id)));
  const loose = layout.loose.map((x) => ({ ...x, es: es.get(x.id) }))
    .sort((a, b) => (b.n - a.n) || sourceTitle(a.id, a.es).localeCompare(sourceTitle(b.id, b.es)));
  if (groupRows.length) body.push(h('div', { class: 'lab', text: 'GROUPS' }), ...groupRows);
  if (loose.length) body.push(h('div', { class: 'lab', text: 'SOURCES' }), ...platformRows(loose));
  if (!groupRows.length && !loose.length) body.push(stateBox('Nothing followed yet. Tap + to follow a source.'));
  body.push(h('div', { class: 'actions' },
    h('button', { class: 'link new', text: '+ New group', onclick: () => groupSheet(null) }),
    loose.length ? h('button', { class: 'link new', text: 'Group sources', onclick: () => groupSheet(null, loose.map((x) => x.id)) }) : null));
  shell(head, body);
}






function backBtn(group = null) {
  return h('button', { class: 'ic', text: '‹', title: group ? `Back to ${group.name || 'group'}` : 'Back',
    onclick: () => group ? openGroup(group.id) : go('home') });
}


function viewGroup() {
  const g = groupMeta(st.groupId);
  if (!g) { st.view = 'home'; viewHome(); return; }
  const es = edSources();
  const members = groupMembers(g, st.sources)
    .map((id) => ({ id, es: es.get(id), n: unreadCount(es.get(id)?.items || []) }))
    .sort((a, b) => (b.n - a.n) || sourceTitle(a.id, a.es).localeCompare(sourceTitle(b.id, b.es)));
  const ids = uniqItems(members.flatMap((x) => x.es?.items || [])).map((i) => i.itemId);
  const total = unreadCount(members.flatMap((x) => x.es?.items || []));
  const head = header(`${g.emoji || '📁'} ${g.name || 'Group'}`, backBtn(), [
    total ? h('span', { class: 'pill', text: String(total) }) : null,
    h('button', { class: 'ic', text: '✓', title: 'Mark all read', onclick: () => markRead(ids, true) }),
    h('button', { class: 'ic', text: '⋯', title: 'Group options', onclick: () => groupMenu(g) }),
  ]);
  const body = [];
  if (!members.length) body.push(stateBox('No sources in this group yet.', h('button', { class: 'btn', text: 'Add sources', onclick: () => addSourcesSheet(g) })));
  body.push(...platformRows(members, g.id));
  body.push(caughtUp(ids));
  shell(head, body);
}

function viewSource() {
  const es = edSources().get(st.sourceId);
  const doc = st.sources.find((x) => x.id === st.sourceId);
  const group = sourceGroup(st.sourceId, st.sourceGroupId);
  const xPost = (doc?.platform || es?.platform) === 'x';
  const shown = es?.items || [];
  const ids = shown.map((i) => i.itemId);
  const title = `${platformIcon(doc?.platform || es?.platform)} ${sourceTitle(st.sourceId, es)}`;
  const head = header(group ? `${group.name || 'Group'} › ${title}` : title, backBtn(group), [
    doc ? h('button', { class: 'ic', text: '⋯', title: 'Source options', onclick: () => sourceSheet(doc, group?.id) }) : null,
    h('button', { class: 'ic', text: '✓', title: 'Mark all read', onclick: () => markRead(ids, true) }),
  ]);
  const body = [sourceLink(doc), sourceWindowNote(doc || es), xPost ? xBudgetNotice() : null];
  if (!ids.length) body.push(stateBox('Nothing from this source in today\'s edition.'));
  else {
    for (const it of shown) body.push(itemRow(it, xPost));
    body.push(caughtUp(ids));
  }
  shell(head, body);
}


async function viewSaved() {
  const { savedMeta = {} } = await chrome.storage.local.get('savedMeta');
  const body = [];
  const ids = [...st.saved].reverse();
  if (!ids.length) body.push(stateBox('Nothing saved yet. Tap ☆ on any item.'));
  for (const id of ids) {
    const f = findItem(id);
    const it = f?.it || { itemId: id, title: savedMeta[id]?.title || id, url: savedMeta[id]?.url };
    body.push(itemRow(it));
  }
  shell(header('Saved'), body);
}


/* ---------- collect banner ---------- */
function collectBanner() {
  if (!st.job || st.job.state !== 'running') return null;
  const done = st.job.sources.filter((x) => x.status !== 'queued' && x.status !== 'running').length;
  return h('div', { class: 'banner' }, h('span', { text: `Collecting ${Math.min(done + 1, st.job.sources.length)}/${st.job.sources.length}…` }),
    h('button', { class: 'link', text: 'Cancel', onclick: () => send('collectCancel') }));
}

/* ---------- setup / locked ---------- */
function viewSetup() {
  renderConnect((...nodes) => put($main(), ...nodes), (t) => header(t), { onDone: start, onAdvanced: viewPasteSetup });
}

function viewPasteSetup() {
  const code = h('textarea', { class: 'in', placeholder: 'Pairing code from the bootstrap', rows: 3 });
  const token = h('input', { class: 'in', type: 'password', placeholder: 'Fine-grained token (github_pat_…)', autocomplete: 'off' });
  const pass = h('input', { class: 'in', type: 'password', placeholder: 'Passphrase', autocomplete: 'off' });
  const pass2 = h('input', { class: 'in', type: 'password', placeholder: 'Confirm new passphrase', autocomplete: 'off' });
  const createBox = h('div', { class: 'hidden' }, h('p', { class: 'm', text: 'No kdf.json in the state repo. Create a new encryption setup with this passphrase? The engine needs the same passphrase in its secrets.' }), pass2);
  let create = false;
  const msg = h('div', { class: 'm' });
  const btn = h('button', {
    class: 'btn', text: 'Connect', onclick: async () => {
      msg.textContent = 'Checking… (key derivation takes a moment)';
      btn.disabled = true;
      try {
        const pairing = parsePairing(code.value);
        if (!/^(github_pat_|ghp_)[A-Za-z0-9_]+$/.test(token.value.trim())) throw new Error('That does not look like a GitHub token');
        if (pass.value.length < 10) throw new Error('Use a passphrase of at least 10 characters');
        if (create && pass.value !== pass2.value) throw new Error('Passphrases do not match');
        await setup({ pairing, token: token.value.trim(), passphrase: pass.value, create });
        await start();
      } catch (e) {
        if (e?.code === 'NO_KDF') { create = true; createBox.className = ''; msg.textContent = ''; }
        else msg.textContent = String(e?.message || e);
      } finally { btn.disabled = false; }
    },
  });
  put($main(), header('Set up Digest', h('button', { class: 'ic', text: '‹', title: 'Back', onclick: viewSetup })), h('main', { class: 'main' },
    h('p', { class: 'm', text: '1. Paste the pairing code printed by the bootstrap.' }), code,
    h('p', { class: 'm' }, '2. Create a fine-grained token with Contents: read & write on your digest-state repo only, 30-day expiry. ',
      h('button', { class: 'link', text: 'Open GitHub token page', onclick: () => openTab('https://github.com/settings/personal-access-tokens/new') })),
    token,
    h('p', { class: 'm', text: '3. Enter your passphrase. It never leaves this device.' }), pass, createBox, btn, msg));
}

function viewLocked() {
  const pass = h('input', { class: 'in', type: 'password', placeholder: 'Passphrase', autocomplete: 'off' });
  const msg = h('div', { class: 'm' });
  const go = async () => {
    msg.textContent = 'Unlocking…';
    try { await unlock(pass.value); await start(); } catch (e) { msg.textContent = String(e?.message || e); }
  };
  pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  put($main(), header('Digest'), h('main', { class: 'main center' },
    h('div', { class: 'lockicon', text: '🔒' }), h('p', { text: 'Locked' }), pass, h('button', { class: 'btn', text: 'Unlock', onclick: go }), msg,
    h('button', { class: 'link', text: 'Reset this device', onclick: async () => { if (await ask('Reset this device?', 'Forget the pairing and token on this device?', 'Reset', true)) { await resetDevice(); viewSetup(); } } })));
  pass.focus();
}



function go(view) {
  st.view = view;
  render();
}

function render() {
  if (!st.s) return;
  if (st.loading && !st.settings) { put($main(), header('Digest'), h('main', { class: 'main' }, stateBox('Loading…'))); return; }
  const app = appCtx();
  if (st.view === 'group') viewGroup();
  else if (st.view === 'source') viewSource();
  else if (st.view === 'saved') viewSaved();
  else if (st.view === 'settings') renderSettings(app, shell, header);
  else if (st.view === 'logs') shell(header('Logs', backBtn()), [logsView(st)]);
  else viewHome();
}

async function lockNow() {
  await send('flushReads');
  await lock();
  st.s = null;
  send('locked');
  viewLocked();
}

async function start() {
  const cfg = await getConfig();
  applyTheme((await getPrefs()).theme);
  if (!cfg.pairing || !cfg.wrappedToken) { viewSetup(); return; }
  st.s = await getSession();
  if (!st.s) { viewLocked(); return; }
  // Don't block the first paint on the service worker (it may be waking up).
  send('collectStatus').then((r) => { st.job = r?.result || st.job || null; if (st.s) render(); });
  render();
  await loadAll();
  render();
  send('panelOpened');
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.collectJob) { st.job = changes.collectJob.newValue || null; if (st.s) render(); }
  if (area === 'local' && changes.lastCollect) { st.lastCollect = changes.lastCollect.newValue || null; if (st.s && st.view === 'home') render(); }
  if (area === 'session' && changes.rawKey && !changes.rawKey.newValue && st.s) { st.s = null; viewLocked(); }
});

const flush = () => { send('flushReads'); };
// Cheap (ETag) refresh when the panel is shown again or regains focus.
let lastFocusSync = Date.now();
const focusSync = () => { if (st.s && Date.now() - lastFocusSync > 30_000) { lastFocusSync = Date.now(); reload(); } };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); else focusSync(); });
addEventListener('focus', focusSync);
addEventListener('pagehide', flush);
addEventListener('online', () => st.s && reload());

start();
