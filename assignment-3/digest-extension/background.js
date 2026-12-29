// Service worker: badge polling, stale-edition refresh, read-state sync, Collect jobs.
import { HOSTS, cancelCollect, flushPassive, getJob, lockCollect, passiveTargets, queuePassive, resumeCollect, startCollect, syncPassive } from './collect.js';
import { touchDevice } from './lib/devices.js';
import { badgeCount, getMyReads, readUnion, todayIn } from './lib/state.js';
import { allItems, limitEdition } from './lib/layout.js';
import { ensureDeviceId, getSession, nowIso, readDir, readEnc, readPlain, writeEnc, writePlain } from './lib/store.js';

const BADGE_COLOR = '#C2410C';
const STALE_MS = 60 * 60 * 1000;
const REFRESH_WATCH = 'refreshWatch';
const WATCH_MS = 20 * 60 * 1000;

chrome.runtime.onInstalled.addListener(() => init());
chrome.runtime.onStartup.addListener(() => {
  init();
  // Collect when the browser opens, a minute later so startup isn't slowed.
  chrome.alarms.create('autoCollect', { delayInMinutes: 1 });
});

// Browser left open past the Collect time: collect once a day on the first window focus.
chrome.windows?.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  dailyFocusCheck().catch(() => {});
});

async function init() {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await ensureDeviceId();
  const a = await chrome.alarms.get('poll');
  if (!a) chrome.alarms.create('poll', { periodInMinutes: 5, delayInMinutes: 0.1 });
  await ensureTopUp();
  await syncPassive().catch(() => {});
  await resumeCollect();
  await poll().catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'poll' || alarm.name === REFRESH_WATCH) poll().catch(() => {});
  if (alarm.name === 'flushReads') flushReads().catch(() => {});
  if (alarm.name === 'autoCollect' || alarm.name === 'topUp') autoCollect().catch(() => {});
  if (alarm.name === 'passiveFlush') flushPassive().catch(() => {});
});

/** @param {string} text */
async function setBadge(text) {
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text });
}

let polling;
function poll() {
  return polling ??= pollOnce().finally(() => { polling = null; });
}

/** Poll the published edition and run status (ETag-cached) and update the badge. */
async function pollOnce() {
  const { refreshWatch } = await chrome.storage.session.get(REFRESH_WATCH);
  const s = await getSession();
  if (!s) { await stopRefreshWatch(refreshWatch); await setBadge(''); await chrome.action.setTitle({ title: 'Digest (locked)' }); return null; }
  const [meta, groups, { read }, edition, settings, engineRun, engineSummary, relay, xBudget, sources] = await Promise.all([
    readEnc(s, 'meta/latest.json.enc').catch(() => null),
    readDir(s, 'groups').catch(() => []),
    readUnion(s),
    readEnc(s, 'editions/latest.json.enc').catch(() => null),
    readEnc(s, 'settings.json.enc').catch(() => null),
    readPlain(s, 'meta/run-status.json').catch(() => null),
    readEnc(s, 'meta/ai-summary.json.enc').catch(() => null),
    readPlain(s, 'meta/relay-status.json').catch(() => null),
    readEnc(s, 'meta/x-api-budget.json.enc').catch(() => null),
    readDir(s, 'sources').catch(() => null),
  ]);
  const relayMatches = relay?.state === 'failed' && relay.requestAt === refreshWatch?.at;
  const isSummary = relay?.reason === 'summary';
  const relayIsLatest = relay?.state === 'failed' && Date.parse(relay.requestAt) >
    (Date.parse(isSummary ? engineSummary?.at : engineRun?.at) || 0);
  const failed = relayMatches || (!refreshWatch && relayIsLatest);
  const run = failed && !isSummary ? { ...relay, windowEnd: relay.requestAt } : engineRun;
  const summary = failed && isSummary ? { ...relay, at: relay.requestAt, scope: refreshWatch?.scope } : engineSummary;
  const builtAt = meta?.builtAt && meta.builtAt === edition?.builtAt ? meta.builtAt : null;
  const shown = builtAt
    ? new Set(allItems(limitEdition(edition, settings, sources)).map(item => item.itemId)) : null;
  const badgeMeta = shown ? { ...meta, items: (meta.items || []).filter(item => shown.has(item.itemId)) } : meta;
  const n = badgeCount(badgeMeta, read, groups.filter((g) => !g.deleted));
  await setBadge(n ? (n > 999 ? '999+' : String(n)) : '');
  await chrome.action.setTitle({ title: n ? `Digest: ${n} unread` : 'Digest' });
  await chrome.storage.session.set({ lastPoll: { at: nowIso(), date: meta?.date || null, count: n, builtAt, run, summary, xBudget } });
  if (refreshWatch) {
    const requested = Date.parse(refreshWatch.at);
    const matches = Date.parse(run?.windowEnd) === requested;
    const published = builtAt && Date.parse(edition.window?.end) === requested;
    const done = refreshWatch.reason === 'summary'
      ? summary?.at === refreshWatch.at && ['done', 'failed'].includes(summary.state)
      : (matches && run.state === 'failed') || (published && (!matches || run.state === 'done'));
    if (done || Date.now() - requested > WATCH_MS) await stopRefreshWatch(refreshWatch);
  } else if (await chrome.alarms.get(REFRESH_WATCH)) {
    await stopRefreshWatch(null);
  }
  return { count: n, date: meta?.date || null };
}

let statusPoll;
function pollRefreshStatus() {
  return statusPoll ??= checkRefreshStatus().finally(() => { statusPoll = null; });
}

async function checkRefreshStatus() {
  const { refreshWatch } = await chrome.storage.session.get(REFRESH_WATCH);
  if (refreshWatch?.reason !== 'refresh') return;
  const s = await getSession();
  if (!s) return;
  const [relay, engine] = await Promise.all([
    readPlain(s, 'meta/relay-status.json').catch(() => null),
    readPlain(s, 'meta/run-status.json').catch(() => null),
  ]);
  const requestAt = refreshWatch.at;
  const relayFailed = relay?.state === 'failed' && relay.requestAt === requestAt;
  const engineMatches = Date.parse(engine?.windowEnd) === Date.parse(requestAt);
  const run = relayFailed ? { ...relay, windowEnd: requestAt } : engineMatches ? engine : null;
  if (!run) return;
  if (run.state === 'done') return poll();
  const current = await chrome.storage.session.get(['lastPoll', REFRESH_WATCH]);
  if (current.refreshWatch?.at !== requestAt) return;
  if (current.lastPoll?.run?.at !== run.at || current.lastPoll?.run?.state !== run.state) {
    await chrome.storage.session.set({ lastPoll: { ...current.lastPoll, run } });
  }
  if (run.state === 'failed') await stopRefreshWatch(refreshWatch);
}

async function stopRefreshWatch(watch) {
  const { refreshWatch } = await chrome.storage.session.get(REFRESH_WATCH);
  if (refreshWatch?.at !== watch?.at) return;
  await chrome.alarms.clear(REFRESH_WATCH);
  await chrome.storage.session.remove(REFRESH_WATCH);
}

/** Write this device's read state to reads/<deviceId>.json.enc if it changed. */
async function flushReads() {
  const { readsDirty } = await chrome.storage.local.get('readsDirty');
  if (!readsDirty) return;
  const s = await getSession();
  if (!s) return;
  const mine = await getMyReads();
  await chrome.storage.local.set({ readsDirty: false });
  try {
    await writeEnc(s, `reads/${s.deviceId}.json.enc`, { v: 1, deviceId: s.deviceId, read: mine.read, saved: mine.saved, updatedAt: nowIso() });
  } catch (e) {
    await chrome.storage.local.set({ readsDirty: true });
    throw e;
  }
}

/** If today's edition is missing, ask the engine for one (at most once an hour). */
async function staleCheck() {
  const s = await getSession();
  if (!s) return;
  const [meta, settings] = await Promise.all([
    readEnc(s, 'meta/latest.json.enc').catch(() => null),
    readEnc(s, 'settings.json.enc').catch(() => null),
  ]);
  const today = todayIn(settings?.timezone);
  if (meta?.date === today) return;
  await requestRefresh(s, 'refresh');
}

/** @param {import('./lib/store.js').Session} s @param {'refresh'|'collect'|'summary'} reason @param {string|null} manualAt */
async function requestRefresh(s, reason, manualAt = null, sourceId = null) {
  const { lastRefreshRequestAt } = await chrome.storage.local.get('lastRefreshRequestAt');
  if (!manualAt && lastRefreshRequestAt && Date.now() - Date.parse(lastRefreshRequestAt) < STALE_MS) return false;
  await writePlain(s, 'refresh-request.json', { at: manualAt || nowIso(), by: s.deviceId, reason, ...(manualAt ? { manual: true } : {}), ...(sourceId ? { sourceId } : {}) });
  await chrome.storage.local.set({ lastRefreshRequestAt: nowIso() });
  return true;
}

let manualRequest;
async function requestManualRefresh(message) {
  const reason = message.type === 'generateSummary' ? 'summary' : 'refresh';
  const { refreshWatch } = await chrome.storage.session.get(REFRESH_WATCH);
  if (refreshWatch) throw new Error('A Digest request is already running.');
  const at = reason === 'refresh' && typeof message.at === 'string' && Number.isFinite(Date.parse(message.at)) ? message.at : nowIso();
  const s = await getSession();
  if (!s) throw new Error('Locked');
  if (reason === 'summary') {
    const settings = await readEnc(s, 'settings.json.enc');
    if (settings?.aiEnabled !== true) throw new Error('Turn on AI Summary first.');
    const { ids, edition, scope } = message;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id))
        || typeof scope !== 'string' || scope.length > 300 || !Number.isFinite(Date.parse(edition))) throw new Error('Open a view with posts from the current edition.');
    await writeEnc(s, `summary-requests/${at.replace(/[^0-9]/g, '')}.json.enc`, { at, ids: [...new Set(ids)], edition, scope });
  }
  const { sourceId, groupId } = message;
  if (reason === 'refresh' && ((sourceId != null && !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId))
      || (groupId != null && !/^[A-Za-z0-9_-]{1,64}$/.test(groupId)) || (sourceId && groupId))) {
    throw new Error('Choose a followed source or group.');
  }
  const watch = { at, reason, ...(reason === 'summary' ? { scope: message.scope } : { sourceId: sourceId || null, groupId: groupId || null }) };
  const target = reason === 'refresh' ? (groupId ? `group/${groupId}` : sourceId) : null;
  await chrome.storage.session.set({ refreshWatch: watch });
  try {
    await chrome.alarms.create(REFRESH_WATCH, { periodInMinutes: 1 });
    await requestRefresh(s, reason, at, target);
  } catch (error) {
    await stopRefreshWatch(watch);
    throw error;
  }
  poll().catch(() => {});
  return true;
}

function requestManual(message) {
  if (manualRequest) throw new Error('A Digest request is already running.');
  manualRequest = requestManualRefresh(message).finally(() => { manualRequest = null; });
  return manualRequest;
}

const AUTO_GAP_MS = 6 * 60 * 60 * 1000;

/** Background top-up every ~3 h while Chrome is open (period jittered once at creation). */
async function ensureTopUp() {
  if (await chrome.alarms.get('topUp')) return;
  chrome.alarms.create('topUp', { delayInMinutes: 30 + Math.random() * 30, periodInMinutes: 170 + Math.random() * 20 });
}

/** Automatic Collect (browser start, daily focus, panel open, top-up). Silent: only the status line shows the result. */
async function autoCollect() {
  const { collectOnOpen: on = true } = await chrome.storage.local.get('collectOnOpen');
  if (on === false) return;
  const s = await getSession();
  if (!s) return;
  // Keep it light: don't start while the user is in a fullscreen window (video, presentation).
  const w = await chrome.windows.getLastFocused().catch(() => null);
  if (w?.state === 'fullscreen') return;
  await chrome.storage.local.set({ lastAutoCollectDay: todayIn() });
  // startCollect checks Collect mode, acknowledgement, host permission, pauses and the 6 h gap.
  await startCollect({ minIntervalMs: AUTO_GAP_MS, auto: true }).catch(() => {});
}

async function dailyFocusCheck() {
  const { lastAutoCollectDay, editionTime } = await chrome.storage.local.get(['lastAutoCollectDay', 'editionTime']);
  if (lastAutoCollectDay === todayIn()) return;
  const [hh, mm] = String(editionTime || '05:30').split(':').map(Number);
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() < (hh || 0) * 60 + (mm || 0)) return;
  if (await chrome.alarms.get('autoCollect')) return;
  chrome.alarms.create('autoCollect', { delayInMinutes: 1 });
}

async function collectOnOpen() {
  const { lastAutoCollectDay } = await chrome.storage.local.get('lastAutoCollectDay');
  if (lastAutoCollectDay === todayIn()) return;
  await autoCollect();
}

const handlers = {
  poll: () => poll(),
  pollRefreshStatus,
  panelOpened: async () => {
    const s = await getSession();
    if (s) {
      const d = await touchDevice(s).catch(() => null);
      if (d?.removed) { await chrome.storage.session.clear(); return { removed: true }; }
    }
    await ensureTopUp();
    await syncPassive().catch(() => {});
    await staleCheck().catch(() => {});
    await collectOnOpen();
    return poll();
  },
  passiveSync: () => syncPassive(),
  passiveFlush: () => flushPassive(),
  readsChanged: async () => {
    await chrome.alarms.create('flushReads', { delayInMinutes: 0.5 });
    return poll();
  },
  flushReads: () => flushReads(),
  refresh: requestManual,
  generateSummary: requestManual,
  locked: async () => { await setBadge(''); },
  collectStart: () => startCollect(),
  collectSource: (msg) => startCollect({ force: true, refreshAt: msg.at, sourceIds: Array.isArray(msg.ids) ? msg.ids.map(String) : [String(msg.id || '')] }),
  collectCancel: () => cancelCollect(),
  collectStatus: () => getJob(),
};

/** Messages from the passive content script on Reddit (only these two types). */
const contentHandlers = {
  passiveTargets: (msg) => passiveTargets(msg.platform),
  passiveCapture: (msg) => queuePassive(msg.platform, msg.posts),
};

function fromPassiveScript(msg, sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab || !contentHandlers[msg?.type]) return false;
  const p = msg.platform;
  if (p !== 'reddit') return false;
  try { return new URL(sender.url).protocol === 'https:' && HOSTS[p].has(new URL(sender.url).hostname); } catch { return false; }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (fromPassiveScript(msg, sender)) {
    Promise.resolve().then(() => contentHandlers[msg.type](msg))
      .then((result) => sendResponse({ ok: true, result }), (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  // Otherwise only our own extension pages may talk to the worker.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  const fn = msg && typeof msg.type === 'string' ? handlers[msg.type] : undefined;
  if (!fn) return false;
  Promise.resolve()
    .then(() => fn(msg))
    .then((result) => sendResponse({ ok: true, result }), (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.rawKey?.oldValue && changes.rawKey.oldValue !== changes.rawKey.newValue) {
    lockCollect().catch(() => {});
  }
});

// Worker may be restarted at any time: make sure a Collect job left running is resumed or cleaned up.
resumeCollect().catch(() => {});
