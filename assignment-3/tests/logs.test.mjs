import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { logsView } from '../digest-extension/ui/logs.js';
import { seal } from '../digest-extension/lib/crypto.js';

test('Logs tabs pair exact handoffs, keep attempts and leave ambiguous history separate', async t => {
  const { window } = new JSDOM();
  t.mock.method(Date, 'now', () => Date.parse('2026-12-26T13:21:00.000Z'));
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  t.after(() => { delete globalThis.document; delete globalThis.Node; window.close(); });

  const requestTime = '2026-12-26T13:18:00.000Z';
  const summaryTime = '2026-12-26T12:56:00.000Z';
  const ambiguousTime = '2026-12-26T12:30:00.000Z';
  const ref = n => String(n).repeat(40);
  const relay = (id, n, created_at, conclusion = 'success') => ({ id, event: 'push', head_sha: ref(n), created_at, conclusion });
  const engine = (id, created_at, display_title, status, event = 'repository_dispatch') => ({ id, event, created_at, display_title, status });
  const relays = [
    relay(20, 1, requestTime), relay(19, 2, summaryTime), relay(18, 3, ambiguousTime),
    relay(17, 4, ambiguousTime), relay(16, 5, '2026-12-25T12:30:00.000Z', 'failure'),
    relay(15, 6, '2026-12-24T12:30:00.000Z'),
  ];
  const engines = [
    engine(40, requestTime, `Digest request | refresh | ${requestTime}`, 'in_progress'),
    engine(39, requestTime, `Digest request | refresh | ${requestTime}`, 'cancelled'),
    engine(38, summaryTime, `Digest request | summary | ${ref(2)}`, 'success'),
    engine(37, ambiguousTime, `Digest request | refresh | ${ambiguousTime}`, 'success'),
    engine(36, '2026-12-26T10:30:00.000Z', 'digest', 'success', 'schedule'),
    engine(35, '2026-12-24T12:30:00.000Z', `Digest request | collect | ${ref(6)}`, 'success'),
  ];
  const requests = [
    { reason: 'refresh', manual: true, at: requestTime, sourceId: 'group/avb' },
    { reason: 'summary', at: summaryTime },
    { reason: 'refresh', manual: true, at: ambiguousTime },
    { reason: 'refresh', manual: true, at: ambiguousTime },
    { reason: 'refresh' },
  ];
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const content = new Map();
  const encrypt = async (path, doc, revision) => content.set(`${path}@${revision}`, JSON.stringify(await seal(key, path, doc)));
  await encrypt('groups/avb.json.enc', { name: 'AVB' }, ref(1));
  await encrypt('summary-requests/20261226125600000.json.enc', { scope: 'group/gpu' }, ref(2));
  await encrypt('groups/gpu.json.enc', { name: 'GPU' }, ref(2));
  const readPaths = [];
  const session = {
    key, pairing: { owner: 'test', engine: 'engine', repo: 'state' },
    gh: {
      cfg: { token: 'unit-test' },
      async getRaw(path, revision) {
        readPaths.push(path);
        if (path === 'refresh-request.json') {
          const request = requests[Number(revision[0]) - 1];
          return request ? { text: JSON.stringify(request) } : null;
        }
        const text = content.get(`${path}@${revision}`);
        return text ? { text } : null;
      },
    },
  };
  const listFetch = t.mock.method(globalThis, 'fetch', async url => {
    const runs = url.includes('/relay.yml/') ? relays : engines;
    const from = new URL(url).searchParams.get('created');
    const visible = from ? runs.filter(run => Date.parse(run.created_at) >= Date.parse(from.slice(2))) : runs;
    return Response.json({ total_count: visible.length, workflow_runs: visible });
  });

  const view = { s: session, sources: [] };
  document.body.append(logsView(view));
  for (let i = 0; i < 100 && !document.body.textContent.includes('Generate summary · GPU'); i++) await delay(5);
  const rows = () => [...document.querySelectorAll('article')];
  const select = id => document.getElementById(`logs-${id}`).click();
  const links = row => [...row.querySelectorAll('a')].map(anchor => anchor.getAttribute('href'));
  assert.equal(document.querySelector('[aria-selected=true]').textContent, 'Requests');
  assert.match(rows()[0].textContent, /Refresh · AVBRunning/);
  assert.deepEqual(links(rows()[0]), [
    'https://github.com/test/state/actions/runs/20', 'https://github.com/test/engine/actions/runs/40', 'https://github.com/test/engine/actions/runs/39',
  ]);
  assert.match(rows()[1].textContent, /Generate summary · GPUComplete/);
  assert.deepEqual(links(rows()[1]).map(url => url.split('/').at(-1)), ['19', '38']);
  assert.equal(links(rows()[2]).length, 1);
  assert.equal(links(rows()[3]).length, 1);
  assert.equal(rows().length, 4);

  select('relay');
  assert.match(rows()[0].textContent, /Sent/);
  assert.equal(links(rows()[0]).length, 3);
  select('engine');
  assert.match(rows()[4].textContent, /Scheduled run/);
  assert.match(rows()[2].textContent, /Generate summary · GPU/);
  const diagnostics = document.querySelector('details');
  diagnostics.open = true;
  document.body.replaceChildren(logsView(view));
  assert.equal(document.querySelector('details'), diagnostics);
  assert.equal(diagnostics.open, true);
  assert.equal(document.querySelector('[aria-selected=true]').textContent, 'Engine');
  assert.equal(listFetch.mock.callCount(), 2);
  assert.ok(!readPaths.includes('meta/health.json.enc'));
  select('requests');
  const earlier = [...document.querySelectorAll('button')].find(button => button.textContent === 'Show earlier runs');
  earlier.click();
  for (let i = 0; i < 100 && earlier.disabled; i++) await delay(5);
  assert.match(rows()[4].textContent, /Couldn’t send/);
  assert.deepEqual(links(rows()[5]).map(url => url.split('/').at(-1)), ['15', '35']);
  earlier.click();
  for (let i = 0; i < 100 && earlier.disabled; i++) await delay(5);
  assert.equal(rows().length, 4);

  const newTime = '2026-12-27T06:39:19.763Z';
  view.refreshWatch = { reason: 'refresh', at: newTime };
  document.body.replaceChildren(logsView(view));
  assert.match(document.body.textContent, /Refresh requested. Waiting for the GitHub log/);
  for (let i = 0; i < 100 && earlier.disabled; i++) await delay(5);
  requests.push({ reason: 'refresh', at: newTime, manual: true }, { reason: 'refresh', at: newTime, manual: true });
  relays.unshift(relay(21, 7, newTime));
  engines.unshift(engine(41, newTime, `Digest request | refresh | ${newTime}`, 'success'));
  view.refreshWatch = null;
  view.run = { at: newTime, state: 'done' };
  document.body.replaceChildren(logsView(view));
  for (let i = 0; i < 100 && earlier.disabled; i++) await delay(5);
  assert.match(rows()[0].textContent, /RefreshComplete/);
  assert.deepEqual(links(rows()[0]).map(url => url.split('/').at(-1)), ['21', '41']);
});
