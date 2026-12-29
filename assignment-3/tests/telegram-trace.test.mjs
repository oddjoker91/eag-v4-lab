import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { seal } from '../digest-extension/lib/crypto.js';
import { telegramTrace } from '../digest-extension/ui/telegram-trace.js';

test('Telegram trace asks for loopback permission and decrypts structured activity', async t => {
  const { window } = new JSDOM();
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  t.after(() => { delete globalThis.document; delete globalThis.Node; delete globalThis.chrome; window.close(); });
  let granted = false;
  globalThis.chrome = { permissions: {
    contains: async () => granted,
    request: async ({ origins }) => {
      assert.deepEqual(origins, ['http://127.0.0.1/*']);
      granted = true;
      return true;
    },
  } };
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const result = [
    { event: 'step', step: '0', at: '2026-12-29T03:42:00.102Z', message: 'Telegram message received', sent_at: 1798370400 },
    { event: 'step', step: '2.1', at: '2026-12-29T03:42:01.000Z', total: 6, message: 'Retry-1 · Group selection' },
    { event: 'tool_call', step: '2.1', at: '2026-12-29T03:42:01.100Z',
      tool: 'digest_semantic_search', arguments: { eligible: 40 } },
    { event: 'tool_result', step: '2.1', at: '2026-12-29T03:42:01.300Z',
      tool: 'digest_semantic_search', result: { shortlisted: 4, keyword_hits: 2, vector_hits: 4 } },
    { event: 'model_call', output_schema: 'Selection', attempt: 1 },
    { event: 'model_retry', output_schema: 'Selection', message: 'HTTP 503' },
    { event: 'model_call', output_schema: 'Selection', attempt: 2 },
    { event: 'model_response', output_schema: 'Selection', result: { group_ids: ['avb'] } },
    { event: 'plan', steps: ['Read cached posts from AVB.'] },
    { event: 'tool_result', tool: 'read_group_posts', result: { count: 40 } },
    { event: 'model_call', output_schema: 'Draft', attempt: 1 },
    { event: 'model_response', output_schema: 'Draft', result: { synopsis: 'Story.' } },
  ];
  let envelope = await seal(key, 'local/telegram-trace.json.enc', result);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:18791/telegram/trace');
    assert.equal(options.headers['X-Digest-Trace'], '1');
    return Response.json(envelope);
  });
  const trace = telegramTrace({ key });
  await trace.load();
  assert.equal(fetch.mock.callCount(), 0);
  assert.match(trace.element.textContent, /Connect local bot/);
  await trace.load(true);
  const log = trace.element.querySelector('.log-trace');
  const lines = () => [...log.querySelectorAll('.log-trace-line')];
  const columns = line => [...line.children].map(cell => cell.textContent);
  assert.deepEqual(columns(lines()[0]), ['09:12:00.102', 'INFO', '0', 'STEP · Telegram message received']);
  assert.deepEqual(columns(lines()[2]), ['09:12:01.100', 'INFO', '2.1', 'CALL · digest_semantic_search()']);
  assert.deepEqual(columns(lines()[3]), ['09:12:01.300', 'INFO', '2.1',
    'RESULT · digest_semantic_search · 4 shortlisted · 2 keyword · 4 vector']);
  assert.deepEqual(columns(lines()[5]), ['—', 'WARN', '—', 'RETRY · Interpret request · HTTP 503']);
  const call = lines()[2].closest('details');
  assert.equal(call.open, false);
  assert.deepEqual(JSON.parse(call.querySelector('pre').textContent).arguments, { eligible: 40 });
  call.open = true;

  result.push({ event: 'briefing_complete', step: '6', at: '2026-12-29T03:42:04.302Z' });
  envelope = await seal(key, 'local/telegram-trace.json.enc', result);
  await trace.load();
  assert.equal(lines()[2].closest('details').open, true);
  assert.deepEqual(columns(lines().at(-1)), ['09:12:04.302', 'INFO', '6', 'COMPLETE · 4.20s']);
  assert.match(trace.element.querySelector('[role=status]').textContent, /Complete/);
});
