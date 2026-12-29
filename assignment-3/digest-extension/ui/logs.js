import { h, put } from './dom.js';
import { telegramTrace } from './telegram-trace.js';
import { api } from '../lib/github.js';
import { readEnc, readPlain } from '../lib/store.js';

const histories = new WeakMap();
// Digest v0.1.29 introduced Relay-to-Engine linking.
const linkedHistoryFrom = '2026-12-26T08:44:28Z';
const labels = { done: 'Complete', success: 'Complete', failed: 'Failed', failure: 'Failed',
  in_progress: 'Running', running: 'Running', queued: 'Queued', cancelled: 'Cancelled',
  skipped: 'Skipped', timed_out: 'Timed out', startup_failure: 'Couldn’t start',
  action_required: 'Action required', neutral: 'Neutral', completed: 'Finished' };

const dateText = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';

const runTypes = { refresh: 'Refresh', summary: 'Generate summary', collect: 'Collect' };

function runLabel(run) {
  if (run.event === 'repository_dispatch' || run.event === 'push') return 'Digest request';
  if (run.event === 'schedule') return 'Scheduled run';
  return run.event === 'workflow_dispatch' ? 'Manual run' : 'GitHub run';
}

async function relayDetails(session, ref) {
  if (!/^[a-f0-9]{40}$/i.test(ref)) return null;
  const request = await readPlain(session, 'refresh-request.json', ref);
  if (!request || !runTypes[request.reason]) return null;
  const details = {
    reason: request.reason,
    at: request.at,
    stamped: request.reason === 'summary' || (request.reason === 'refresh' && request.manual === true),
  };
  if (request.reason === 'summary' && Number.isFinite(Date.parse(request.at))) {
    const id = request.at.replace(/[^0-9]/g, '');
    const summary = await readEnc(session, `summary-requests/${id}.json.enc`, ref).catch(() => null);
    details.scope = summary?.scope;
  } else if (request.reason === 'refresh' && typeof request.sourceId === 'string') {
    details.scope = request.sourceId.startsWith('group/') ? request.sourceId : `source/${request.sourceId}`;
  }
  const target = /^(source|group)\/([A-Za-z0-9_-]{1,64})$/.exec(details.scope || '');
  if (target) {
    const [, kind, id] = target;
    const doc = await readEnc(session, `${kind}s/${id}.json.enc`, ref).catch(() => null);
    details.name = (kind === 'group' ? doc?.name : doc?.title) || doc?.handle || doc?.url;
  }
  return details;
}

export function logsView(st) {
  const session = st.s;
  let history = histories.get(session);
  if (!history) {
    const health = h('div', { class: 'log-health' });
    const latest = h('div');
    const diagnostics = h('details', { class: 'log-card', ontoggle: event => loadHealth(session, st, event.currentTarget) },
      h('summary', { text: 'Latest details' }), latest, health);
    history = { runs: runHistory(session, diagnostics), diagnostics, latest, builtAt: st.edition?.builtAt };
    histories.set(session, history);
  }
  if (history.builtAt !== st.edition?.builtAt) {
    history.builtAt = st.edition?.builtAt;
    loadHealth(session, st, history.diagnostics);
  }
  const run = st.run;
  const x = st.edition?.xApi;
  put(history.latest,
    ...[run, st.summary && { ...st.summary, reason: 'summary' }].filter(Boolean).map(entry => h('p', {
      text: [runTypes[entry.reason], labels[entry.state] || entry.state, dateText(entry.at), entry.error].filter(Boolean).join(' · '),
    })),
    x?.message ? h('p', { class: 'warn', text: x.message }) : null,
    x?.rejectedProfiles?.length ? h('p', { class: 'm', text: x.rejectedProfiles.map(name => `@${name}`).join(', ') }) : null,
    !run && !st.summary && !x?.message ? h('p', { class: 'm', text: 'No run details yet.' }) : null);
  history.runs.update(st);
  return h('div', { class: 'digest-logs' }, history.runs.element, history.diagnostics);
}

function loadHealth(session, st, panel) {
  const health = panel.querySelector('.log-health');
  if (!panel.open) return;
  const builtAt = st.edition?.builtAt;
  readEnc(session, 'meta/health.json.enc').then(info => {
    const issues = (info?.sources || []).filter(source => !source.ok);
    if (st.edition?.builtAt !== builtAt) return;
    put(health, issues.length ? h('h3', { text: 'Source issues' }) : null, ...issues.map(issue => {
      const name = st.sources.find(source => source.id === issue.sourceId)?.title || issue.sourceId;
      return h('p', { text: `${name} · ${issue.error || 'Refresh failed'}` });
    }));
  }).catch(() => {});
}

function engineTag(run) {
  if (run.event !== 'repository_dispatch') return null;
  const fields = /^Digest request \| (refresh|summary|collect) \| (-|[a-f0-9]{40}|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/i.exec(run.display_title || '');
  if (!fields) return null;
  return { reason: fields[1].toLowerCase(), key: fields[2].toLowerCase() };
}

function pairRuns(relays, engines) {
  const bySha = new Map();
  const byStamp = new Map();
  for (const relay of relays) {
    if (/^[a-f0-9]{40}$/i.test(relay.head_sha)) {
      const sha = relay.head_sha.toLowerCase();
      bySha.set(sha, bySha.has(sha) ? null : relay);
    }
    const record = relay.details;
    if (record?.stamped && typeof record.at === 'string') {
      const stamp = `${record.reason}/${record.at.toLowerCase()}`;
      // Multiple relay runs with the same timestamp cannot be distinguished.
      byStamp.set(stamp, byStamp.has(stamp) ? null : relay);
    }
  }
  const byRelay = new Map();
  const byEngine = new Map();
  for (const engine of engines) {
    const tag = engineTag(engine);
    if (!tag) continue;
    const relay = bySha.get(tag.key) || byStamp.get(`${tag.reason}/${tag.key}`);
    if (!relay) continue;
    if (!byRelay.has(relay.id)) byRelay.set(relay.id, []);
    byRelay.get(relay.id).push(engine);
    byEngine.set(engine.id, relay);
  }
  return { byRelay, byEngine };
}

const tabs = {
  requests: ['Requests', 'One row per request with its status and GitHub logs.'],
  relay: ['Relay', 'See whether GitHub accepted each request.'],
  engine: ['Engine', 'See what Digest ran, including scheduled jobs.'],
  telegram: ['Telegram', 'Follow the briefing plan, model calls, tool results, and delivery.'],
};

const runState = run => run.conclusion || run.status;
const waitingStates = new Set(['queued', 'requested', 'waiting', 'pending']);
const failedStates = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'failed']);

function requestStatus(relay, engine, engineAvailable) {
  if (engine) {
    const state = runState(engine);
    return [waitingStates.has(state) ? 'Waiting to start' : labels[state] || state, state];
  }
  const state = runState(relay);
  if (failedStates.has(state)) return ['Couldn’t send', state];
  if (state !== 'success') return [waitingStates.has(state) ? 'Queued' : state === 'in_progress' ? 'Sending' : labels[state] || state, state];
  const age = Date.now() - Date.parse(relay.created_at);
  return engineAvailable && relay.details?.stamped && age < 20 * 60 * 1000 ? ['Waiting to start', 'queued'] : ['Sent', 'success'];
}

function runLink(run, repo, text) {
  return h('a', { class: 'link', text, attrs: {
    href: `https://github.com/${repo}/actions/runs/${Number(run.id)}`,
    target: '_blank', rel: 'noopener noreferrer',
  } });
}

function runHistory(session, diagnostics) {
  const { owner, engine = 'digest-engine', repo } = session.pairing;
  const path = name => `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const relays = { repo: path(repo), workflow: 'relay.yml', size: 20, page: 1, more: true, runs: new Map() };
  const engines = { repo: path(engine), workflow: 'digest.yml', size: 30, page: 1, more: true, runs: new Map() };
  const detailsCache = new Map();
  let selected = 'requests';
  let showEarlier = false;
  let loading = false;
  const rows = h('div', { class: 'log-runs' });
  const info = h('p', { class: 'm', attrs: { role: 'status' } });
  const intro = h('p', { class: 'm' });
  const pending = h('p', { class: 'm', attrs: { role: 'status', hidden: '' } });
  let watch;
  let signature;
  let timer;
  let lastLoaded = 0;
  const workflowLinks = h('div', { class: 'log-links' });
  const localTrace = telegramTrace(session);
  const runContents = h('div', null, pending, rows, info);
  const pane = h('div', { attrs: { id: 'logs-panel', role: 'tabpanel', tabindex: '0' } }, intro, runContents, localTrace.element);
  const more = h('button', { class: 'link', text: 'Load older runs', onclick: () => load() });
  const reload = h('button', { class: 'link', text: 'Reload', onclick: () => selected === 'telegram' ? localTrace.load() : load('reset') });
  const earlier = h('button', { class: 'link', text: 'Show earlier runs', onclick: () => {
    showEarlier = !showEarlier;
    earlier.textContent = showEarlier ? 'Hide earlier runs' : 'Show earlier runs';
    load('reset');
  } });
  const nav = h('div', { class: 'log-tabs', attrs: { role: 'tablist', 'aria-label': 'Run history' } });
  const tabNames = Object.keys(tabs);
  function select(key, focus = false) {
    selected = key;
    const tab = nav.children[tabNames.indexOf(key)];
    for (const button of nav.children) {
      const active = button === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    pane.setAttribute('aria-labelledby', tab.id);
    if (focus) tab.focus();
    draw();
    if (selected === 'telegram') localTrace.load();
    if (timer != null) {
      document.defaultView.clearTimeout(timer);
      timer = document.defaultView.setTimeout(tick, selected === 'telegram' ? 5000 : 20000);
    }
  }
  for (const [index, key] of tabNames.entries()) {
    nav.append(h('button', { text: tabs[key][0], id: `logs-${key}`, attrs: {
      type: 'button', role: 'tab', 'aria-controls': 'logs-panel',
    }, onclick: () => select(key), onkeydown: event => {
      const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (!offset) return;
      event.preventDefault();
      select(tabNames[(index + offset + tabNames.length) % tabNames.length], true);
    } }));
  }

  function draw() {
    const local = selected === 'telegram';
    intro.textContent = tabs[selected][1];
    localTrace.element.hidden = !local;
    diagnostics.hidden = local;
    runContents.hidden = workflowLinks.hidden = local;
    earlier.hidden = local;
    if (local) {
      more.hidden = true;
      reload.disabled = false;
      return;
    }
    const history = selected === 'engine' ? engines : relays;
    const { byRelay, byEngine } = pairRuns(relays.runs.values(), engines.runs.values());
    const waitingForLog = selected === 'requests' && watch &&
      ![...relays.runs.values()].some(run => run.details?.at === watch.at);
    pending.hidden = !waitingForLog;
    pending.textContent = waitingForLog ? `${runTypes[watch.reason] || 'Digest request'} requested. Waiting for the GitHub log…` : '';
    put(workflowLinks, ...(selected === 'requests' ? [relays, engines] : [history]).map(list => h('a', {
      class: 'link', text: list === relays ? 'Relay on GitHub ↗' : 'Engine on GitHub ↗',
      attrs: { href: `https://github.com/${list.repo}/actions/workflows/${list.workflow}`, target: '_blank', rel: 'noopener noreferrer' },
    })));
    const runs = [...history.runs.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    put(rows, ...runs.map(run => {
      const relay = selected === 'engine' ? byEngine.get(run.id) : run;
      const linked = relay ? byRelay.get(relay.id) || [] : [];
      const attempts = [...linked].sort((a, b) => b.id - a.id);
      const engineRun = selected === 'engine' ? run : attempts[0];
      const scope = engineRun?.details?.scope || relay?.details?.scope;
      const reason = engineRun?.details?.reason || relay?.details?.reason || (engineRun && engineTag(engineRun)?.reason);
      const title = runTypes[reason] || runLabel(run);
      const target = engineRun?.details?.name || relay?.details?.name
        || (scope?.startsWith('group/') ? 'Group' : scope?.startsWith('source/') ? 'Source' : '');
      const state = runState(run);
      const [label, color] = selected === 'requests' ? requestStatus(run, engineRun, !engines.error)
        : [selected === 'relay' && state === 'success' ? 'Sent' : labels[state] || state, state];
      const shownEngines = selected === 'engine' ? [run] : attempts;
      return h('article', { class: 'log-request' },
        h('div', { class: 'log-heading' }, h('strong', { text: [title, target].filter(Boolean).join(' · ') }),
          h('span', { class: 'log-state ' + (failedStates.has(color) ? 'err' : ''), text: label })),
        h('div', { class: 'm', text: dateText(run.created_at) }),
        h('div', { class: 'log-links' },
          relay ? runLink(relay, relays.repo, 'Relay log ↗') : null,
          ...shownEngines.map((attempt, index) => runLink(attempt, engines.repo, attempts.length > 1 && selected !== 'engine' ? `Engine log ${index + 1} ↗` : 'Engine log ↗')),
          selected !== 'engine' && !engineRun && state === 'success'
            ? h('span', { class: 'm', text: label === 'Waiting to start' ? 'Engine link pending' : 'Engine link unavailable' }) : null));
    }));
    info.textContent = loading ? 'Loading runs…' : history.error || (selected !== 'engine' && engines.error ? engines.error : '') || (!runs.length ? (showEarlier ? 'No runs found.' : 'No runs since the Logs update.') : '');
    more.hidden = !history.more && (selected === 'engine' || !engines.more);
    more.disabled = reload.disabled = earlier.disabled = loading;
  }

  async function pageOf(history, mode) {
    if (mode === 'older' && !history.more) return;
    const page = mode === 'older' ? history.page : 1;
    try {
      const query = new URLSearchParams({ per_page: history.size, page });
      if (!showEarlier) query.set('created', `>=${linkedHistoryFrom}`);
      const data = await api(session.gh.cfg.token, 'GET',
        `/repos/${history.repo}/actions/workflows/${history.workflow}/runs?${query}`);
      const runs = data.workflow_runs || [];
      if (mode === 'reset') history.runs.clear();
      history.error = '';
      for (const run of runs) {
        const previous = history.runs.get(run.id);
        history.runs.set(run.id, { ...run, details: previous?.details });
      }
      draw();
      for (let index = 0; index < runs.length; index += 5) {
        await Promise.all(runs.slice(index, index + 5).map(async run => {
          const key = history === relays ? `relay:${run.head_sha}` : `engine:${run.id}`;
          let details = detailsCache.get(key);
          if (!details && run.event !== 'schedule' && (history === relays || !waitingStates.has(runState(run)))) {
            details = await (history === relays
              ? relayDetails(session, run.head_sha)
              : readEnc(session, `meta/engine-runs/${Number(run.id)}.json.enc`)).catch(() => null);
            if (details) detailsCache.set(key, details);
          }
          history.runs.set(run.id, { ...run, details });
        }));
      }
      if (mode !== 'head' || history.page <= 2) {
        history.page = page + 1;
        history.more = runs.length === history.size && page * history.size < data.total_count;
      }
    } catch {
      history.error = history === relays ? 'Relay history is unavailable.' : 'Engine history is unavailable.';
    }
  }

  async function load(mode = 'older') {
    if (loading || selected === 'telegram') return;
    loading = true;
    draw();
    try {
      await Promise.all([
        mode !== 'older' || selected !== 'engine' ? pageOf(relays, mode) : null,
        pageOf(engines, mode),
      ]);
    } finally {
      lastLoaded = Date.now();
      loading = false;
      draw();
    }
  }

  const element = h('section', { class: 'log-card' },
    h('div', { class: 'log-heading' }, nav, reload), pane, h('div', { class: 'log-actions' }, more, earlier), workflowLinks);
  function tick() {
    timer = null;
    if (!element.isConnected) return;
    if (!document.hidden) {
      if (selected === 'telegram') localTrace.load();
      else load('head');
    }
    timer = document.defaultView.setTimeout(tick, selected === 'telegram' ? 5000 : 20000);
  }

  select('requests');
  load('reset');
  return { element, update(st) {
    watch = st.refreshWatch;
    const next = JSON.stringify([watch?.at, st.run?.at, st.run?.state, st.summary?.at, st.summary?.state]);
    const changed = signature !== undefined && signature !== next;
    signature = next;
    if (changed || (!element.isConnected && Date.now() - lastLoaded >= 20000)) load('head');
    draw();
    timer ??= document.defaultView.setTimeout(tick, 20000);
  } };
}
