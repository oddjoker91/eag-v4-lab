// Personal Collect: one inactive tab at a time, read-only, Reddit only.
import { extractRedditDom } from './content/readers.js';
import { getSession, nowIso, readDir, readEnc, writeEnc, writePlain } from './lib/store.js';
import { SHARED_GAP_MS, listDevices, recentlyCollected, touchDevice } from './lib/devices.js';

const TIMEOUT_MS = 20_000;
const MIN_INTERVAL_MS = 60 * 60 * 1000;
const PAUSE_MS = 24 * 60 * 60 * 1000;
const MAX_ITEMS = 500;
const PASSIVE_BATCH = 50;
const PASSIVE_FLUSH_MIN = 15;
const REFRESH_GAP_MS = 60 * 60 * 1000;
const HOSTS = {
  reddit: new Set(['reddit.com', 'www.reddit.com', 'old.reddit.com']),
};
const ORIGINS = { reddit: 'https://www.reddit.com/*' };
const NAMES = { reddit: 'Reddit' };

/**
 * @typedef {{id:string, platform:'x'|'reddit', handle:string, title:string, status:string, detail:string, count:number}} JobSource
 * @typedef {{id:string, state:'running'|'done'|'cancelled'|'failed', startedAt:string, finishedAt?:string,
 *   index:number, sources:JobSource[], items:any[], tabId:number|null, message:string}} Job
 * @typedef {{externalId:string, url:string, author:string, text:string, publishedAt:string|null}} Post
 */

/** @returns {Promise<Job|null>} */
export async function getJob() {
  return (await chrome.storage.local.get('collectJob')).collectJob || null;
}

let collectRun = null;
let passiveSession = new AbortController();
let jobWrites = Promise.resolve();

function updateJob(write) {
  const pending = jobWrites.then(write);
  jobWrites = pending.catch(() => {});
  return pending;
}

/** @param {Job} job */
function saveJob(job, signal) {
  const snapshot = structuredClone(job);
  return updateJob(() => {
    signal?.throwIfAborted();
    return chrome.storage.local.set({ collectJob: snapshot });
  });
}

async function checkUnlocked(signal) {
  const { rawKey } = await chrome.storage.session.get('rawKey');
  signal?.throwIfAborted();
  if (!rawKey) throw new DOMException('Digest is locked', 'AbortError');
}

/** Build the only URL Collect may open for a source. @returns {string|null} */
export function collectUrl(platform, handle) {
  if (platform === 'reddit') {
    const m = handle.match(/^(r|u)\/([A-Za-z0-9_-]{2,30})$/);
    if (m) return m[1] === 'r' ? `https://www.reddit.com/r/${m[2]}/new/` : `https://www.reddit.com/user/${m[2]}/submitted/`;
  }
  return null;
}

/** @param {string} url @param {'reddit'} platform */
export function hostAllowed(url, platform) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && HOSTS[platform].has(u.hostname);
  } catch { return false; }
}

/**
 * Validate an untrusted reader payload into clean posts.
 * @param {unknown} r @param {'reddit'} platform @returns {{status:string, posts:Post[]}}
 */
export function validatePayload(r, platform) {
  const STATUSES = ['ok', 'login', 'challenge', 'ratelimit', 'layout', 'empty'];
  if (!r || typeof r !== 'object' || r.kind !== platform || !STATUSES.includes(r.status) || !Array.isArray(r.posts)) {
    return { status: 'layout', posts: [] };
  }
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  const posts = [];
  for (const p of r.posts.slice(0, 100)) {
    if (!p || typeof p !== 'object') continue;
    const externalId = str(p.externalId, 40);
    const url = str(p.url, 500);
    if (!/^[A-Za-z0-9_-]+$/.test(externalId) || !hostAllowed(url, platform)) continue;
    let publishedAt = null;
    if (typeof p.publishedAt === 'string' && !Number.isNaN(Date.parse(p.publishedAt))) publishedAt = new Date(p.publishedAt).toISOString();
    posts.push({ externalId, url, author: str(p.author, 100), text: str(p.text, 2000), publishedAt });
  }
  return { status: r.status, posts };
}

async function getPauses() {
  return (await chrome.storage.local.get('collectPause')).collectPause || {};
}

/** @param {'reddit'} platform */
async function pausePlatform(platform) {
  const p = await getPauses();
  p[platform] = new Date(Date.now() + PAUSE_MS).toISOString();
  await chrome.storage.local.set({ collectPause: p });
  return p[platform];
}

export const REFRESH_WINDOWS = [1, 3, 7, 10, 14, 30];

/** Per-source override, else settings, else 7; clamped to 1..30 (CONTRACT: lookbackDays). */
export function lookbackDays(src, settings) {
  for (const v of [src?.lookbackDays, settings?.lookbackDays]) if (Number.isFinite(v)) return Math.max(1, Math.min(30, Math.trunc(v)));
  return 7;
}

/** Platforms that may be collected now: Collect mode, risk acknowledged, host permission granted, not paused. */
export async function eligiblePlatforms(settings) {
  const pauses = await getPauses();
  const out = [];
  for (const p of ['reddit']) {
    if (settings?.modes?.[p] !== 'collect' || !settings?.collectAck?.[p]) continue;
    if (pauses[p] && Date.parse(pauses[p]) > Date.now()) continue;
    const origin = ORIGINS[p];
    if (!(await chrome.permissions.contains({ origins: [origin] }).catch(() => false))) continue;
    out.push(p);
  }
  return out;
}

/**
 * Start a run. Throws with a user-facing message if not allowed.
 * @param {{force?:boolean, minIntervalMs?:number, auto?:boolean, sourceIds?:string[], refreshAt?:string}} [opts]
 */
export async function startCollect(opts = {}) {
  const cur = await getJob();
  if (collectRun || cur?.state === 'running') throw new Error('Collect is already running');
  const { lastCollectAt } = await chrome.storage.local.get('lastCollectAt');
  const gap = opts.minIntervalMs ?? MIN_INTERVAL_MS;
  if (!opts.force && !opts.auto && lastCollectAt && Date.now() - Date.parse(lastCollectAt) < gap) {
    throw new Error('Collect runs at most once an hour');
  }
  const s = await getSession();
  if (!s) throw new Error('Unlock first');
  const settings = (await readEnc(s, 'settings.json.enc')) || {};
  let ok = await eligiblePlatforms(settings);
  if (opts.auto) {
    // Shared 6 h rule: skip a platform any device (incl. passive capture) collected recently.
    const devices = await listDevices(s).catch(() => []);
    ok = ok.filter((p) => !recentlyCollected(devices, p, Date.now(), SHARED_GAP_MS));
    if (!ok.length) throw new Error('Collected recently on some device');
  }
  const sources = (await readDir(s, 'sources')).filter(
    (src) => !src.deleted && src.platform === 'reddit' && ok.includes(src.platform)
      && (!opts.sourceIds || opts.sourceIds.includes(src.id))
  );
  if (opts.sourceIds && !sources.length) throw new Error('This source can\'t be collected now (Collect off, not acknowledged, no site permission, or paused)');
  if (!sources.length) throw new Error('No Reddit sources ready to Collect (needs Collect mode, your OK and site permission)');
  const refreshAt = opts.sourceIds?.length === 1 && typeof opts.refreshAt === 'string' && Number.isFinite(Date.parse(opts.refreshAt))
    ? opts.refreshAt : null;
  /** @type {Job} */
  const job = {
    id: Date.now().toString(36),
    state: 'running',
    startedAt: nowIso(),
    index: 0,
    auto: !!opts.auto,
    refreshAt,
    sources: sources.map((src) => ({ id: src.id, platform: src.platform, handle: src.handle || '', title: src.title || src.handle || '', status: 'queued', detail: '', count: 0, lookbackDays: lookbackDays(src, settings) })),
    items: [],
    tabId: null,
    message: '',
  };
  await updateJob(async () => {
    await checkUnlocked();
    if (collectRun || (await getJob())?.state === 'running') throw new Error('Collect is already running');
    await chrome.storage.local.set({ lastCollectAt: job.startedAt, collectJob: job });
  });
  runJob().catch(() => {});
  return { jobId: job.id };
}

export async function cancelCollect() {
  collectRun?.abort();
  const job = await updateJob(async () => {
    const job = await getJob();
    if (job?.state !== 'running') return null;
    await chrome.storage.local.set({ collectJob: {
      ...job, state: 'cancelled', finishedAt: nowIso(), message: 'Cancelled', items: [], tabId: null, windowId: null,
    } });
    return job;
  });
  if (job) await closeTab(job);
}

export function lockCollect() {
  passiveSession.abort();
  passiveSession = new AbortController();
  return cancelCollect();
}

/** Called on worker start: close orphan tabs and resume an unfinished run. */
export async function resumeCollect() {
  const job = await getJob();
  if (collectRun || job?.state !== 'running') return;
  await closeTab(job);
  return runJob();
}

/** @param {Job} job */
async function closeTab(job) {
  if (job.windowId != null) {
    try { await chrome.windows.remove(job.windowId); } catch { /* already gone */ }
    job.windowId = null;
    job.tabId = null;
  }
  if (job.tabId != null) {
    try { await chrome.tabs.remove(job.tabId); } catch { /* already gone */ }
    job.tabId = null;
  }
}

async function runJob() {
  if (collectRun) return;
  collectRun = new AbortController();
  const { signal } = collectRun;
  let job;
  try {
    const s = await getSession();
    job = await getJob();
    if (!job || job.state !== 'running') return;
    if (!s) {
      job.items = [];
      job.state = 'failed'; job.message = 'Locked: unlock and try again'; job.finishedAt = nowIso();
      await saveJob(job, signal);
      return;
    }
    while (job.index < job.sources.length) {
      const fresh = await getJob();
      if (fresh?.state !== 'running' || fresh.id !== job.id) return; // cancelled
      const src = job.sources[job.index];
      // Automatic runs stay light: 20-40 s (jittered) between sources.
      if (job.auto && job.index > 0) await new Promise((r) => setTimeout(r, 20_000 + Math.random() * 20_000));
      await checkUnlocked(signal);
      src.status = 'running';
      await saveJob(job, signal);
      await collectOne(job, src, signal);
      await closeTab(job); // one source at a time, closed as soon as it's read
      job.index++;
      await saveJob(job, signal);
    }
    await closeTab(job);
    await checkUnlocked(signal);
    const items = job.items.slice(0, MAX_ITEMS);
    if (items.length) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      await writeEnc(s, `captured/${s.deviceId}/${ts}.json.enc`, { v: 1, deviceId: s.deviceId, capturedAt: nowIso(), items }, signal);
    }
    if (job.refreshAt || items.length) {
      const request = job.refreshAt
        ? { at: job.refreshAt, by: s.deviceId, reason: 'refresh', manual: true, sourceId: job.sources[0].id }
        : { at: nowIso(), by: s.deviceId, reason: 'collect' };
      await checkUnlocked(signal);
      await writePlain(s, 'refresh-request.json', request, signal);
      await chrome.storage.local.set({ lastRefreshRequestAt: nowIso() });
      if (job.refreshAt && !(await chrome.storage.session.get('refreshWatch')).refreshWatch) {
        await chrome.storage.session.set({ refreshWatch: { at: job.refreshAt, reason: 'refresh', sourceId: job.sources[0].id } });
        await chrome.alarms.create('refreshWatch', { periodInMinutes: 1 });
      }
    }
    job.items = [];
    job.state = 'done';
    job.finishedAt = nowIso();
    job.message = items.length ? `Uploaded ${items.length} posts` : 'No new posts';
    await saveJob(job, signal);
    await chrome.storage.local.set({ lastCollect: { at: job.finishedAt, count: items.length } });
    const done = [...new Set(job.sources.filter((x) => x.status === 'done').map((x) => x.platform))];
    if (done.length) await touchDevice(s, { lastCollectAt: Object.fromEntries(done.map((p) => [p, job.finishedAt])) }).catch(() => {});
  } catch (e) {
    if (signal.aborted || e?.name === 'AbortError') {
      await cancelCollect();
    } else if (job?.state === 'running') {
      job.items = [];
      await closeTab(job);
      job.state = 'failed'; job.finishedAt = nowIso(); job.message = String(e?.message || e).slice(0, 200);
      await saveJob(job, signal);
    }
  } finally {
    if (job) await closeTab(job);
    collectRun = null;
  }
}

export { HOSTS };

/** @param {Job} job @param {JobSource} src */
async function collectOne(job, src, signal) {
  const platform = src.platform;
  if (platform !== 'reddit') {
    src.status = 'error'; src.detail = 'X posts are fetched through the API. Use Refresh in Digest.';
    return;
  }
  const pauses = await getPauses();
  if (pauses[platform] && Date.parse(pauses[platform]) > Date.now()) {
    src.status = 'paused'; src.detail = `${NAMES[platform]} paused until ${new Date(pauses[platform]).toLocaleString()}`;
    return;
  }
  if (!(await chrome.permissions.contains({ origins: [ORIGINS[platform]] }))) {
    src.status = 'error'; src.detail = `No permission for ${NAMES[platform]}`;
    return;
  }
  const url = collectUrl(platform, src.handle);
  if (!url || !hostAllowed(url, platform)) { src.status = 'error'; src.detail = 'Invalid handle'; return; }

  await checkUnlocked(signal);
  let result = await redditJson(src.handle, signal);
  signal.throwIfAborted();
  if (!result) result = await readInTab(job, url, platform, signal);
  signal.throwIfAborted();

  const { status, posts } = result;
  if (status === 'login' || status === 'challenge' || status === 'ratelimit') {
    const until = await pausePlatform(platform);
    const when = new Date(until).toLocaleString();
    src.status = 'paused';
    src.detail = status === 'login' ? `Sign in to ${NAMES[platform]} (paused until ${when})`
      : status === 'ratelimit' ? `Rate-limited, paused until ${when}`
      : `Challenge page, paused until ${when}`;
    return;
  }
  if (status === 'layout') { src.status = 'error'; src.detail = `${NAMES[platform]} layout changed: reader needs update`; return; }
  // Skip posts older than the time window when their time is visible (X time[datetime], Reddit created_utc).
  const minTs = (job.refreshAt ? Date.parse(job.refreshAt) : Date.now()) - (src.lookbackDays || 7) * 86400000;
  const fresh = posts.filter((p) => { const t = Date.parse(p.publishedAt || ''); return Number.isNaN(t) || t >= minTs; });
  src.count = fresh.length;
  src.status = 'done';
  src.detail = fresh.length ? `${fresh.length} posts` : 'No new posts';
  for (const p of fresh) job.items.push({ sourceId: src.id, platform, ...p });
}

/** Reddit listing JSON with the user's session. Returns null to fall back to the page reader. */
async function redditJson(handle, signal) {
  const m = handle.match(/^(r|u)\/([A-Za-z0-9_-]{2,30})$/);
  if (!m) return null;
  const url = m[1] === 'r'
    ? `https://www.reddit.com/r/${m[2]}/new.json?limit=25`
    : `https://www.reddit.com/user/${m[2]}/submitted.json?limit=25`;
  try {
    const res = await fetch(url, { credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    if (res.status === 429) return { status: 'ratelimit', posts: [] };
    if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return null;
    const j = await res.json();
    const children = j?.data?.children;
    if (!Array.isArray(children)) return null;
    const raw = {
      kind: 'reddit', status: children.length ? 'ok' : 'empty',
      posts: children.map((c) => c?.data || {}).map((d) => ({
        externalId: d.id,
        url: typeof d.permalink === 'string' ? 'https://www.reddit.com' + d.permalink : '',
        author: d.author,
        text: `${d.title || ''}${d.selftext ? '\n\n' + d.selftext : ''}`,
        publishedAt: typeof d.created_utc === 'number' ? new Date(d.created_utc * 1000).toISOString() : null,
      })),
    };
    return validatePayload(raw, 'reddit');
  } catch {
    return null;
  }
}

/**
 * Read one page without ever activating or focusing anything. First an inactive, muted tab in the collapsed
 * "Digest" group; if the page renders nothing there (never-visible tabs may not render), a minimized,
 * unfocused window. The approach that works is remembered per platform.
 * @param {Job} job @param {string} url @param {'reddit'} platform
 */
async function readInTab(job, url, platform, signal) {
  const { collectMethod = {} } = await chrome.storage.local.get('collectMethod');
  const order = collectMethod[platform] === 'window' ? ['window', 'tab'] : ['tab', 'window'];
  let last = { status: 'layout', posts: [] };
  for (const method of order) {
    await checkUnlocked(signal);
    last = await readWith(job, url, platform, method, signal);
    await closeTab(job);
    signal.throwIfAborted();
    if (last.status !== 'layout') {
      if (collectMethod[platform] !== method) await chrome.storage.local.set({ collectMethod: { ...collectMethod, [platform]: method } });
      return last;
    }
  }
  return last;
}

/** @param {Job} job @param {string} url @param {'reddit'} platform @param {'tab'|'window'} method */
async function readWith(job, url, platform, method, signal) {
  const deadline = Date.now() + TIMEOUT_MS;
  try {
    if (method === 'window') {
      const win = await chrome.windows.create({ url, state: 'minimized', focused: false, type: 'normal' });
      job.windowId = win.id;
      job.tabId = win.tabs?.[0]?.id ?? null;
      await saveJob(job, signal);
      if (job.tabId == null) return { status: 'layout', posts: [] };
      await chrome.tabs.update(job.tabId, { autoDiscardable: false, muted: true });
    } else {
      const tab = await chrome.tabs.create({ url, active: false });
      job.tabId = tab.id;
      await saveJob(job, signal);
      await chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true });
      const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(groupId, { title: 'Digest', collapsed: true });
    }
    await new Promise((r) => setTimeout(r, 300)); // let the navigation start before checking status
    await waitComplete(job.tabId, deadline - Date.now());
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab.url || !hostAllowed(tab.url, platform)) return { status: 'layout', posts: [] };
    await checkUnlocked(signal);
    const exec = chrome.scripting.executeScript({
      target: { tabId: job.tabId },
      func: extractRedditDom,
      world: 'ISOLATED',
    });
    const res = await withTimeout(exec, Math.max(1000, deadline - Date.now()));
    return validatePayload(res?.[0]?.result, platform);
  } catch (e) {
    return { status: 'layout', posts: [], error: String(e) };
  }
}

/* ---------- passive capture (posts the user sees while browsing) ---------- */

/** Followed handles for the passive content script: lowercased key -> sourceId, or null if not allowed. */
export async function passiveTargets(platform) {
  const { passiveOn = true } = await chrome.storage.local.get('passiveOn');
  if (!passiveOn || platform !== 'reddit') return null;
  const s = await getSession();
  if (!s) return null;
  const settings = (await readEnc(s, 'settings.json.enc')) || {};
  if (!(await eligiblePlatforms(settings)).includes(platform)) return null;
  const out = {};
  for (const src of await readDir(s, 'sources')) {
    if (src.deleted || src.platform !== platform || !src.handle) continue;
    out[String(src.handle).toLowerCase()] = src.id;
  }
  return out;
}

/** Validate and queue posts from the passive script; flush at 50 items or after 15 min. */
export async function queuePassive(platform, posts) {
  const { signal } = passiveSession;
  const targets = await passiveTargets(platform);
  if (!targets) return 0;
  const ids = new Set(Object.values(targets));
  const raw = (Array.isArray(posts) ? posts : []).slice(0, 100);
  const clean = validatePayload({ kind: platform, status: 'ok', posts: raw }, platform).posts;
  const bySid = new Map(raw.map((p) => [String(p?.externalId), p?.sourceId]));
  const items = clean.map((p) => ({ sourceId: bySid.get(p.externalId), platform, ...p })).filter((p) => ids.has(p.sourceId));
  if (!items.length) return 0;
  const { passiveQueue = [] } = await chrome.storage.local.get('passiveQueue');
  const have = new Set(passiveQueue.map((x) => x.platform + ':' + x.externalId));
  const merged = [...passiveQueue, ...items.filter((x) => !have.has(x.platform + ':' + x.externalId))].slice(-MAX_ITEMS);
  await checkUnlocked(signal);
  await chrome.storage.local.set({ passiveQueue: merged });
  if (merged.length >= PASSIVE_BATCH) await flushPassive();
  else if (!(await chrome.alarms.get('passiveFlush'))) chrome.alarms.create('passiveFlush', { delayInMinutes: PASSIVE_FLUSH_MIN });
  return items.length;
}

export async function flushPassive() {
  const { signal } = passiveSession;
  const { passiveQueue = [] } = await chrome.storage.local.get('passiveQueue');
  if (!passiveQueue.length) return 0;
  const s = await getSession();
  if (!s) return 0;
  const items = passiveQueue.slice(0, MAX_ITEMS);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  await checkUnlocked(signal);
  await writeEnc(s, `captured/${s.deviceId}/${ts}-p.json.enc`, { v: 1, deviceId: s.deviceId, capturedAt: nowIso(), items }, signal);
  await chrome.storage.local.set({ passiveQueue: passiveQueue.slice(items.length) });
  const at = nowIso();
  await chrome.storage.local.set({ lastCollect: { at, count: items.length, passive: true } });
  const plats = [...new Set(items.map((x) => x.platform))];
  await touchDevice(s, { lastCollectAt: Object.fromEntries(plats.map((p) => [p, at])) }).catch(() => {});
  const { lastRefreshRequestAt } = await chrome.storage.local.get('lastRefreshRequestAt');
  if (!lastRefreshRequestAt || Date.now() - Date.parse(lastRefreshRequestAt) > REFRESH_GAP_MS) {
    await checkUnlocked(signal);
    await writePlain(s, 'refresh-request.json', { at, by: s.deviceId, reason: 'collect' }, signal);
    await chrome.storage.local.set({ lastRefreshRequestAt: at });
  }
  return items.length;
}

/** Register/unregister the passive content scripts to match settings + permissions. */
export async function syncPassive() {
  if (!chrome.scripting?.registerContentScripts) return;
  // Remove the old registration even when an updated installation is locked.
  await chrome.scripting.unregisterContentScripts({ ids: ['digest-passive-x'] }).catch(() => {});
  const { passiveOn = true } = await chrome.storage.local.get('passiveOn');
  const s = await getSession();
  if (!s) return; // keep the current registration while locked; the script asks before doing anything
  const settings = (await readEnc(s, 'settings.json.enc').catch(() => null)) || {};
  const ok = passiveOn ? await eligiblePlatforms(settings) : [];
  const want = {
    reddit: { id: 'digest-passive-reddit', matches: ['https://www.reddit.com/*'] },
  };
  const have = new Set((await chrome.scripting.getRegisteredContentScripts().catch(() => [])).map((c) => c.id));
  for (const [p, c] of Object.entries(want)) {
    if (ok.includes(p) && !have.has(c.id)) {
      await chrome.scripting.registerContentScripts([{ id: c.id, matches: c.matches, js: ['content/parse.js', 'content/passive.js'], runAt: 'document_idle', persistAcrossSessions: true }]).catch(() => {});
    } else if (!ok.includes(p) && have.has(c.id)) {
      await chrome.scripting.unregisterContentScripts({ ids: [c.id] }).catch(() => {});
    }
  }
}

/** @template T @param {Promise<T>} p @param {number} ms @returns {Promise<T>} */
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

/** @param {number} tabId @param {number} ms */
function waitComplete(tabId, ms) {
  return new Promise((resolve, reject) => {
    const done = (fn) => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpd); fn(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(resolve); };
    const timer = setTimeout(() => done(() => reject(new Error('timeout'))), Math.max(1000, ms));
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') done(resolve); }, () => done(() => reject(new Error('tab closed'))));
  });
}
