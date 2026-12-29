// Settings view: edition time, Reddit modes (+ risk acknowledgement), model, cap, sources, theme, status.
import { ask, h, put, seg, sheet, platformIcon, openTab } from './dom.js';
import { readEnc, readPlain, writeEnc, nowIso, disconnect, replaceToken, getSession } from '../lib/store.js';
import { api } from '../lib/github.js';
import { X_SOURCE_LIMITS, xSourceLimit } from '../lib/layout.js';
import { deviceFlowBox, TOKEN_NOTE, workflowTokenInputs } from './connect.js';
import { STEPS, checkRepos, setRuntimeSecrets } from '../lib/setup.js';
import { lookbackDays, REFRESH_WINDOWS } from '../collect.js';
import { defaultDeviceName, listDevices, removeDevice, touchDevice } from '../lib/devices.js';
import { agoText, relTime } from '../lib/time.js';

const ORIGINS = { reddit: 'https://www.reddit.com/*' };
const NAMES = { reddit: 'Reddit' };
const RISK_TEXT = {
  reddit: "Personal Collect reads posts from subreddits and users you follow using your own logged-in browser session. This is against Reddit's Responsible Builder Policy (approval required). Possible account suspension.",
};
const RULES = 'It only reads: it never clicks, posts or submits, and never touches messages, notifications or search. One quiet background tab at a time (never focused), every few hours at most; it skips platforms any of your computers collected in the last 6 hours. While you browse Reddit yourself, posts already on screen from accounts you follow can be saved too. A login wall, challenge page or rate limit pauses that platform for 24 hours.';

/**
 * @param {any} app context from sidepanel.js
 * @param {(head:Node, body:Node[]) => void} shell
 * @param {(title:string, left?:Node|null, right?:Node[]) => Node} header
 */
export async function renderSettings(app, shell, header) {
  const { st } = app;
  const set = st.settings;
  const row = (label, ...right) => h('div', { class: 'row' }, h('span', { text: label }), h('span', { class: 'rt' }, ...right));
  const guarded = async (fn) => { try { await fn(); } catch (e) { app.toast(String(e?.message || e)); } };

  const schedule = h('span', { class: 'm' });
  const { owner, engine = 'digest-engine' } = st.s.pairing;
  const workflowRepo = `${encodeURIComponent(owner)}/${encodeURIComponent(engine)}`;
  loadSchedule(st.s, workflowRepo, schedule);
  const workflow = h('a', { class: 'link', text: 'GitHub Actions ↗',
    attrs: { href: `https://github.com/${workflowRepo}/actions/workflows/digest.yml`, target: '_blank', rel: 'noopener noreferrer' } });
  const time = h('input', { class: 'in sm', type: 'time', value: set.editionTime || '05:30',
    attrs: { 'aria-label': 'Browser Collect time' } });
  time.addEventListener('change', () => guarded(async () => { await app.saveSettings({ editionTime: time.value }); app.toast('Browser Collect time saved.'); }));

  const modeSeg = (p) => seg([{ value: 'links', label: 'Links' }, { value: 'collect', label: 'Collect' }], app.effMode(p), (v) => setMode(app, p, v));
  const limit = h('select', { class: 'in sm', attrs: { 'aria-label': 'Latest X posts per source' },
    onchange: () => guarded(async () => { await app.saveSettings({ xSourceLimit: Number(limit.value) }); app.render(); app.send('poll'); }) },
    ...X_SOURCE_LIMITS.map(n => h('option', { value: String(n), text: String(n) })));
  limit.value = String(xSourceLimit(set));

  const windowSelect = h('select', { class: 'in sm', attrs: { 'aria-label': 'Refresh window' },
    onchange: () => guarded(async () => { await app.saveSettings({ lookbackDays: Number(windowSelect.value) }); app.render(); }) },
    ...REFRESH_WINDOWS.map(days => h('option', { value: String(days), text: days === 1 ? '1 day' : days + ' days' })));
  windowSelect.value = String(lookbackDays(null, set));

  const xLimit = h('input', { class: 'in sm num', type: 'number', min: 0, step: 0.01, value: xMonthlyLimit(set),
    attrs: { 'aria-label': 'Digest X monthly limit in USD' } });
  xLimit.onchange = () => guarded(async () => {
    const value = xLimit.valueAsNumber;
    if (!Number.isFinite(value) || !xLimit.checkValidity()) { xLimit.value = xMonthlyLimit(set); return; }
    await app.saveSettings({ xMonthlyLimitUsd: value });
    app.render();
  });

  const { collectOnOpen = true, passiveOn = true, tokenExpiry, collectPause = {}, authKind = 'pat', lastCollect } = await chrome.storage.local.get(['collectOnOpen', 'passiveOn', 'tokenExpiry', 'collectPause', 'authKind', 'lastCollect']);
  const passive = h('input', { type: 'checkbox', checked: passiveOn, attrs: { 'aria-label': 'Save posts while I browse Reddit' } });
  passive.addEventListener('change', async () => { await chrome.storage.local.set({ passiveOn: passive.checked }); app.send('passiveSync'); });
  const onOpen = h('input', { type: 'checkbox', checked: collectOnOpen });
  onOpen.addEventListener('change', () => chrome.storage.local.set({ collectOnOpen: onOpen.checked }));

  const statusEl = h('span', { class: 'm', text: 'Checking…' });
  const workflowEl = h('span', { class: 'h', text: '…' });
  const xReadsEl = h('span', { class: 'h', text: '…' });
  const xSpendEl = h('span', { class: 'h', text: '…', title: 'Estimate includes reserved reads. X Developer Console shows billed spend.' });
  loadStatus(app, statusEl);
  loadUsage(st.s, workflowEl, xReadsEl, xSpendEl);

  const anyCollect = app.effMode('reddit') === 'collect';
  const needsOk = ['reddit'].filter((p) => app.effMode(p) === 'collect' && !set.collectAck?.[p]);
  const job = app.getJob();
  const pauses = Object.entries(collectPause).filter(([platform, until]) => platform === 'reddit' && Date.parse(until) > Date.now());

  const body = [];
  if (tokenExpiry) {
    const days = (Date.parse(tokenExpiry) - Date.now()) / 86400000;
    if (days < 7) body.push(h('div', { class: 'banner err', text: days < 0 ? 'Your GitHub token has expired. Create a new one and reset this device.' : `Your GitHub token expires in ${Math.ceil(days)} day(s).` }));
  }
  body.push(
    row('Scheduled edition', h('div', { class: 'schedule' }, schedule, workflow)),
    row('X collection', h('span', { class: 'm', text: 'API via Refresh' })),
    row('X posts shown per source', limit),
    row('Reddit', modeSeg('reddit')),
  );
  if (anyCollect) {
    body.push(
      row('Refresh Reddit', h('button', { class: 'btn sm', text: job?.state === 'running' ? 'Running…' : 'Start', disabled: job?.state === 'running', onclick: async () => {
        const r = await app.send('collectStart');
        if (!r?.ok) app.toast(r?.error || 'Could not start');
      } })),
      ...needsOk.map((p) => row(`${NAMES[p]}: Collect needs your OK`, h('button', { class: 'btn sm', text: 'Review', onclick: () => collectAckSheet(app, p) }))),
      row('Collect automatically', onOpen),
      row('Browser Collect time', time),
      row('Save posts while I browse Reddit', passive),
      lastCollect?.at ? h('div', { class: 'm', text: collectLine(lastCollect) }) : null,
      ...pauses.map(([p, until]) => h('div', { class: 'm', text: `${NAMES[p] || p} paused until ${new Date(until).toLocaleString()}` })),
    );
    if (job) body.push(jobView(app, job));
  }
  body.push(
    row('Refresh window', windowSelect),
    h('div', { class: 'lab', text: 'Usage this month (UTC)' }),
    row('GitHub Actions runs', workflowEl),
    row('X API requests and posts', xReadsEl),
    row('X spend this month', xSpendEl),
    row('X monthly limit in Digest ($)', xLimit),
    h('button', { class: 'row rowbtn', onclick: () => sourcesSheet(app) }, h('span', { text: 'Sources' }), h('span', { class: 'h', text: `${st.sources.length} ›` })),
    row('Theme', seg([{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }, { value: 'auto', label: 'Auto' }], set.theme || 'auto', (v) => guarded(async () => { await app.saveSettings({ theme: v }); app.render(); }))),
    row('Status', statusEl),
    h('button', { class: 'row rowbtn', onclick: () => devicesSheet(app) }, h('span', { text: 'Devices' }), h('span', { class: 'h', text: '›' })),
    row('GitHub', h('span', { class: 'm', text: authKind === 'app' ? 'Digest app (2 repos only)' : 'Fine-grained token' })),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', text: 'Reconnect', onclick: () => reconnectSheet(app) }),
      h('button', { class: 'btn ghost', text: 'Workflow tokens', onclick: () => workflowTokensSheet(app) }),
      h('button', { class: 'btn ghost', text: 'Update engine', onclick: async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = 'Updating…';
        try {
          const s = app.st.s;
          const note = await STEPS.find((x) => x.id === 'engine').run({ token: s.gh.cfg.token, owner: s.pairing.owner });
          app.toast(`Engine updated (${note || 'done'}). Takes effect on the next run.`);
        } catch (e) { app.toast(`Update failed: ${e?.message || e}`); }
        btn.disabled = false; btn.textContent = 'Update engine';
      } }),
      h('button', { class: 'btn ghost', text: 'Disconnect GitHub', onclick: async () => {
        if (!(await ask('Disconnect GitHub?', 'Remove the GitHub sign-in from this device? Your repos and data stay on GitHub. To fully revoke access, also revoke it at github.com/settings/apps/authorizations.', 'Disconnect', true))) return;
        await app.send('flushReads');
        await disconnect();
        app.restart();
      } })),
    h('button', { class: 'link', text: 'Revoke the app sign-in on GitHub', onclick: () => openTab('https://github.com/settings/apps/authorizations') }),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', text: 'Export groups JSON', onclick: () => exportGroups(st) }),
      h('button', { class: 'btn ghost', text: 'Lock now', onclick: () => app.lockNow() })),
    h('p', { class: 'm', text: `Device ${st.s.deviceId} · ${st.s.pairing.owner}/${st.s.pairing.repo}` }),
  );
  shell(header('Settings'), body);
}

function workflowTokensSheet(app) {
  const { gh, pairing } = app.st.s;
  const { owner, engine = 'digest-engine', repo } = pairing;
  const fields = workflowTokenInputs(engine, repo);
  const message = h('p', { class: 'm', attrs: { role: 'status' } });
  const save = h('button', { class: 'btn', text: 'Save workflow tokens', onclick: async () => {
    save.disabled = true;
    try {
      const { stateToken, dispatchToken } = fields.values();
      await setRuntimeSecrets(gh.cfg.token, owner, engine, repo, stateToken, dispatchToken);
      close();
      app.toast('Workflow tokens saved');
    } catch (error) {
      message.textContent = error?.message || String(error);
      message.className = 'err';
      save.disabled = false;
    }
  } });
  const close = sheet('Workflow tokens', [fields.node, message, save]);
}

/** Re-run the device flow and swap the browser token. @param {any} app */
export function reconnectSheet(app) {
  const s = app.st.s;
  const close = sheet('Reconnect GitHub', [
    h('p', { class: 'm', text: 'Sign in again to renew the browser’s connection.' }),
    deviceFlowBox(async (token) => {
      try {
        await checkRepos(token, s.pairing.owner, s.pairing.engine, s.pairing.repo);
        await replaceToken(s.key, token, 'app');
        app.st.s = await getSession();
        close();
        app.toast('Reconnected');
        app.render();
      } catch (e) { app.toast(String(e?.message || e)); }
    }, 'Reconnect'),
    h('p', { class: 'm', text: TOKEN_NOTE }),
  ]);
}

/** @param {any} app @param {any} job */
function jobView(app, job) {
  const label = job.state === 'running' ? 'Collecting' : job.state === 'done' ? 'Last Collect' : `Collect ${job.state}`;
  return h('div', { class: 'prev' },
    h('div', { class: 'h', text: `${label}${job.message ? ': ' + job.message : ''}` }),
    ...job.sources.map((s) => h('div', { class: 'm', text: `${platformIcon(s.platform)} ${s.title} — ${s.detail || s.status}` })),
    job.state === 'running' ? h('button', { class: 'link', text: 'Cancel', onclick: () => app.send('collectCancel') }) : null);
}

/** "Collected 12 posts · 2h ago" @param {{at:string,count:number}} c */
export function collectLine(c, now = Date.now()) {
  const r = relTime(c.at, now);
  const t = r ? agoText(r.label) : '';
  return c.count ? `Collected ${c.count} posts · ${t}` : `Collect ran · ${t}: no new posts`;
}

/** Settings → Devices: every computer signed in to this digest. @param {any} app */
export async function devicesSheet(app) {
  const s = app.st.s;
  const list = h('div', { class: 'devs' }, h('p', { class: 'm', text: 'Loading…' }));
  sheet('Devices', [
    list,
    h('p', { class: 'm', text: 'Removing a device deletes its device and read-state files; it has to enter the passphrase again. Its GitHub sign-in can\'t be revoked from here: revoke it at github.com/settings/apps/authorizations.' }),
    h('button', { class: 'link', text: 'Open GitHub app authorizations', onclick: () => openTab('https://github.com/settings/apps/authorizations') }),
  ]);
  const draw = async () => {
    let devs = [];
    try { devs = await listDevices(s); } catch (e) { put(list, h('p', { class: 'err', text: String(e?.message || e) })); return; }
    if (!devs.some((d) => d.deviceId === s.deviceId)) devs.push({ deviceId: s.deviceId, name: defaultDeviceName(s.deviceId), lastSeen: nowIso() });
    devs.sort((a, b) => (b.deviceId === s.deviceId) - (a.deviceId === s.deviceId) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
    put(list, ...devs.map((d) => {
      const me = d.deviceId === s.deviceId;
      const seen = relTime(d.lastSeen);
      const name = h('div', { class: 'h', text: `${d.name || defaultDeviceName(d.deviceId)}${me ? ' (this device)' : ''}` });
      const actions = me
        ? h('button', { class: 'link', text: 'Rename', onclick: (ev) => {
          const box = h('input', { class: 'in sm', value: d.name || '', attrs: { 'aria-label': 'Device name' } });
          const save = async () => {
            const v = box.value.trim().slice(0, 60);
            if (!v) return;
            try { await touchDevice(s, { name: v }); await draw(); } catch (e) { app.toast(String(e?.message || e)); }
          };
          box.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
          ev.currentTarget.replaceWith(box, h('button', { class: 'btn sm', text: 'Save', onclick: save }));
          box.focus();
        } })
        : h('button', { class: 'link danger', text: 'Remove', onclick: async () => {
          const yes = await ask('Remove device?', `Remove ${d.name || d.deviceId}? It will need the passphrase again. Its GitHub sign-in stays valid until you revoke it on GitHub.`, 'Remove', true);
          if (yes) {
            try { await removeDevice(s, d.deviceId); app.toast('Device removed'); } catch (e) { app.toast(String(e?.message || e)); }
          }
          devicesSheet(app); // the confirm replaced this sheet
        } });
      return h('div', { class: 'row dev', attrs: { 'data-device': d.deviceId } },
        h('span', { class: 'f1' }, name, h('div', { class: 'm', text: `Last seen ${seen ? agoText(seen.label) : 'unknown'}` })),
        actions);
    }));
  };
  draw();
}

/** @param {any} app @param {'x'|'reddit'} p @param {'links'|'collect'} v */
async function setMode(app, p, v) {
  if (app.effMode(p) === v && (v === 'links' || app.st.settings.collectAck?.[p])) return;
  if (v === 'links') {
    await setLinks(app, p);
    app.render();
    return;
  }
  collectAckSheet(app, p);
}

/** Record an explicit Links choice so the Collect default isn't applied again. */
async function setLinks(app, p) {
  const set = app.st.settings;
  const { collectChoice = {} } = await chrome.storage.local.get('collectChoice');
  await chrome.storage.local.set({ collectChoice: { ...collectChoice, [p]: 'links' } });
  await app.saveSettings({ modes: { ...set.modes, [p]: 'links' } });
  chrome.permissions.remove({ origins: [ORIGINS[p]] }).catch(() => {});
}

/**
 * The one-time risk acknowledgement for Collect. Ticking + Enable records collectAck and requests the host permission
 * (inside the click). Declining falls back to Links.
 * @param {any} app @param {'x'|'reddit'} p @param {() => void} [onDone]
 */
export function collectAckSheet(app, p, onDone) {
  const ack = h('input', { type: 'checkbox', checked: false });
  const btn = h('button', { class: 'btn danger', text: `Enable Collect for ${NAMES[p]}`, disabled: true });
  ack.addEventListener('change', () => { btn.disabled = !ack.checked; });
  const links = async (msg) => {
    try { await setLinks(app, p); } catch (e) { app.toast(String(e?.message || e)); return; }
    close();
    app.toast(msg);
    app.render();
    onDone?.();
  };
  const close = sheet(`Collect from ${NAMES[p]}?`, [
    h('p', { class: 'm', text: `Collect is recommended for ${NAMES[p]}: it reads new posts with your own browser session so they show up in your digest.` }),
    h('p', { class: 'warn', text: RISK_TEXT[p] }),
    h('p', { class: 'm', text: RULES }),
    h('label', { class: 'ack' }, ack, h('span', { text: 'I understand the risk to my account and want to enable it.' })),
    btn,
    h('button', { class: 'link', text: 'Use Links only', onclick: () => links(`${NAMES[p]} uses Links only.`) }),
  ]);
  btn.addEventListener('click', async () => {
    if (!ack.checked) return;
    const granted = await chrome.permissions.request({ origins: [ORIGINS[p]] }); // first await: keeps the user gesture
    if (!granted) { await links(`Permission declined: ${NAMES[p]} falls back to Links only.`); return; }
    try {
      const set = app.st.settings;
      await app.saveSettings({ modes: { ...set.modes, [p]: 'collect' }, collectAck: { ...(set.collectAck || {}), [p]: nowIso() } });
      close();
      app.render();
      onDone?.();
    } catch (e) { app.toast(String(e?.message || e)); }
  });
}

async function loadSchedule(session, repo, el) {
  try {
    const file = await api(session.gh.cfg.token, 'GET', `/repos/${repo}/contents/.github/workflows/digest.yml`);
    if (file?.encoding !== 'base64') return;
    const yaml = atob(file.content.replace(/\s/g, ''));
    const crons = [...yaml.matchAll(/^\s*-\s+cron:\s*["']?(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*["']?\s*(?:#.*)?$/gm)];
    const formatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    if ((yaml.match(/^\s*-\s+cron:/gm) || []).length !== crons.length || /^\s+timezone:/m.test(yaml)) return;
    const times = crons.map(([, minute, hour]) => {
      if (Number(hour) > 23 || Number(minute) > 59) return null;
      const scheduled = new Date();
      scheduled.setUTCHours(Number(hour), Number(minute), 0, 0);
      return formatter.format(scheduled);
    }).filter(Boolean);
    if (times.length) {
      el.textContent = times.join(' · ');
      el.title = 'Daily start times in this browser’s time zone. GitHub can delay scheduled runs.';
    }
  } catch { /* The workflow link remains available if this token cannot read it. */ }
}

/** @param {any} app @param {HTMLElement} statusEl */
async function loadStatus(app, statusEl) {
  try {
    const [run, health] = await Promise.all([readPlain(app.st.s, 'meta/run-status.json'), readEnc(app.st.s, 'meta/health.json.enc')]);
    const at = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
    const bad = (health?.sources || []).filter((x) => !x.ok);
    if (run?.state === 'failed') { statusEl.textContent = `✗ Last run failed ${at(run.at)}${run.error ? ': ' + run.error : ''}`; statusEl.className = 'err'; }
    else if (run?.state === 'running' || run?.state === 'queued') statusEl.textContent = `⟳ ${run.state} since ${at(run.at)}`;
    else if (bad.length) { statusEl.textContent = `⚠ ${bad.length} source(s) failing`; statusEl.className = 'warn'; statusEl.title = bad.map((b) => b.error || b.sourceId).join('\n'); }
    else if (run) { statusEl.textContent = `● Complete · ${at(run.at)}`; statusEl.className = 'ok'; }
    else statusEl.textContent = 'No runs yet';
  } catch (e) {
    statusEl.textContent = navigator.onLine ? 'Status unavailable' : 'Offline';
  }
}

export const xMonthlyLimit = settings => settings?.xMonthlyLimitUsd ?? 7.5;

export async function getUsage(session) {
  const month = nowIso().slice(0, 7);
  const { owner, repo, engine = 'digest-engine' } = session.pairing;
  const params = new URLSearchParams({ created: `>=${month}-01`, per_page: '1' });
  const countRuns = (name, file) => api(session.gh.cfg.token, 'GET',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/workflows/${file}/runs?${params}`)
    .then(data => data?.total_count ?? '—', () => '—');
  const [engineRuns, relayRuns, saved] = await Promise.all([
    countRuns(engine, 'digest.yml'), countRuns(repo, 'relay.yml'),
    readEnc(session, 'meta/x-api-budget.json.enc').catch(() => null),
  ]);
  if (!saved) return { engineRuns, relayRuns, requests: '—', returned: '—', spend: '—' };
  const current = saved.month === month ? saved : { requests: 0, returned: 0, posts: 0 };
  const price = saved.postCostUsd ?? 0.005;
  const requests = current.requests ?? '—';
  const returned = current.returned ?? (current.posts === 0 ? 0 : '—');
  const amount = current.posts * price;
  const spend = `$${amount.toFixed(3).replace(/(\.\d{2})0$/, '$1')}`;
  return { engineRuns, relayRuns, requests, returned, spend, partialHistory: current.partialHistory };
}

async function loadUsage(session, workflowEl, xReadsEl, xSpendEl) {
  const { engineRuns, relayRuns, requests, returned, spend, partialHistory } = await getUsage(session);
  workflowEl.textContent = `${engineRuns} engine · ${relayRuns} relay`;
  xReadsEl.textContent = requests === '—' && returned === '—' ? '—'
    : `${requests} requests · ${returned} posts${partialHistory ? ' (since tracking began)' : ''}`;
  xSpendEl.textContent = spend;
}

/** @param {any} app */
function sourcesSheet(app) {
  const { st } = app;
  const list = h('div');
  const draw = () => put(list, ...(st.sources.length ? st.sources : []).map((src) => h('div', { class: 'row' },
    h('span', { class: 'f1' }, h('div', { text: `${platformIcon(src.platform)} ${src.title || src.url}` }), h('div', { class: 'm', text: src.handle || src.url })),
    h('button', { class: 'link danger', text: 'Delete', onclick: async () => {
      if (!(await ask('Unfollow?', `Stop following ${src.title || src.url}?`, 'Unfollow', true))) return;
      try {
        await app.saveSource({ ...src, deleted: true });
        for (const g of st.groups.filter((x) => (x.sourceIds || []).includes(src.id))) {
          await writeEnc(st.s, `groups/${g.id}.json.enc`, { ...g, sourceIds: g.sourceIds.filter((id) => id !== src.id), updatedAt: nowIso() });
        }
        await app.reload();
        draw();
      } catch (e) { app.toast(String(e?.message || e)); }
    } }))));
  draw();
  if (!st.sources.length) list.append(h('p', { class: 'm', text: 'No sources yet.' }));
  sheet('Sources', [list]);
}

/** @param {any} st */
function exportGroups(st) {
  const data = st.groups.map((g) => ({
    name: g.name, emoji: g.emoji, pinned: g.pinned, settings: g.settings,
    sources: (g.sourceIds || []).map((id) => st.sources.find((s) => s.id === id)).filter(Boolean).map((s) => ({ url: s.url, platform: s.platform, title: s.title, handle: s.handle, feedUrl: s.feedUrl })),
  }));
  const blob = new Blob([JSON.stringify({ v: 1, exportedAt: new Date().toISOString(), groups: data }, null, 2)], { type: 'application/json' });
  const a = h('a', { attrs: { download: 'digest-groups.json' } });
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
