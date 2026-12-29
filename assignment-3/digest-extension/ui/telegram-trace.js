import { open } from '../lib/crypto.js';
import { h, put } from './dom.js';

const origins = ['http://127.0.0.1/*'];
const path = 'local/telegram-trace.json.enc';
const stages = { Selection: 'Interpret request', TopicMatches: 'Find matching posts', BatchNotes: 'Summarize post batch',
  Draft: 'Write briefing', Receipt: 'Confirm delivery' };
const outcomes = {
  confirmation_requested: 'Awaiting confirmation', briefing_complete: 'Complete', briefing_failed: 'Failed', delivery_uncertain: 'Delivery uncertain',
};
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const labels = {
  request: 'REQUEST', step: 'STEP', plan: 'PLAN', decision: 'DECISION',
  tool_call: 'CALL', tool_result: 'RESULT', model_call: 'MODEL CALL', model_response: 'MODEL RESULT',
  model_retry: 'RETRY', model_response_invalid: 'INVALID REPLY', model_error: 'MODEL ERROR',
  confirmation_requested: 'CONFIRMATION REQUESTED', briefing_complete: 'COMPLETE', briefing_failed: 'FAILED',
  delivery_uncertain: 'DELIVERY UNCERTAIN', progress_delivery_unconfirmed: 'PROGRESS UNCONFIRMED',
};

function resultSummary(tool, result) {
  if (tool === 'list_digest_groups' && Array.isArray(result)) return `${result.length} groups available`;
  if (tool === 'read_group_posts' && Array.isArray(result?.posts)) return `${result.posts.length} posts returned`;
  if (tool === 'digest_semantic_search' && Number.isInteger(result?.shortlisted)) {
    return `${result.shortlisted} shortlisted · ${result.keyword_hits} keyword · ${result.vector_hits} vector`;
  }
  if (Array.isArray(result?.post_ids)) return `${result.post_ids.length} matching posts`;
  if (typeof result?.status === 'string') return result.status.replaceAll('_', ' ');
  return '';
}

function traceRows(entries, expanded) {
  const started = Date.parse(entries[0]?.at);
  return entries.map((entry, index) => {
    const { event, at, step, tool, output_schema, ...detail } = entry;
    const time = Date.parse(at);
    const duration = time >= started ? `${((time - started) / 1000).toFixed(2)}s` : '';
    const level = ['model_error', 'briefing_failed'].includes(event) ? 'ERROR' :
      ['model_retry', 'model_response_invalid', 'delivery_uncertain', 'progress_delivery_unconfirmed'].includes(event) ? 'WARN' : 'INFO';
    const title = [
      labels[event] || event || 'Activity',
      event === 'tool_call' && tool ? `${tool}()` : tool || stages[output_schema] || output_schema,
      detail.retry ? `Retry-${detail.retry}` : detail.attempt > 1 ? `Attempt ${detail.attempt}` : null,
      typeof detail.message === 'string' ? detail.message.split('\n')[0] : null,
      detail.strategy,
      event === 'tool_result' ? resultSummary(tool, detail.result) : null,
      outcomes[event] ? duration : null,
    ].filter(Boolean).join(' · ');
    const line = h('span', { class: 'log-trace-line' },
      Number.isFinite(time) ? h('time', { attrs: { datetime: at }, text: clock.format(time) }) : h('span', { text: '—' }),
      h('span', { class: `log-trace-${level.toLowerCase()}`, text: level }),
      h('span', { title: detail.total == null ? 'Step' : `Step ${step} of ${detail.total}`, text: step ?? '—' }),
      h('span', { text: title }));
    if (!Object.keys(detail).length) return h('div', { class: 'log-trace-event log-trace-static' }, line);
    const key = `event-${index}`;
    const row = h('details', { class: 'log-trace-event', attrs: { 'data-trace-key': key } },
      h('summary', null, line),
      h('pre', { text: JSON.stringify(detail, null, 2) }));
    row.open = expanded.get(key) ?? false;
    return row;
  });
}

export function telegramTrace(session) {
  const status = h('p', { class: 'm', attrs: { role: 'status' } });
  const content = h('div', { class: 'log-trace' });
  const connect = h('button', { class: 'btn ghost sm', text: 'Connect local bot', onclick: () => load(true) });
  connect.hidden = true;
  let loading = false;
  let previous = '';
  let requestId;

  async function load(request = false) {
    if (loading) return;
    loading = true;
    connect.disabled = true;
    if (!previous) status.textContent = 'Checking local bot…';
    try {
      const permission = request
        ? await chrome.permissions.request({ origins })
        : await chrome.permissions.contains({ origins });
      connect.hidden = permission;
      if (!permission) {
        status.textContent = 'Allow Digest to read traces from the bot on this Mac.';
        return;
      }
      const response = await fetch('http://127.0.0.1:18791/telegram/trace', {
        headers: { 'X-Digest-Trace': '1' }, cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      if (response.status === 404) {
        status.textContent = 'No briefing trace yet. Send /digest AVB in Telegram, then reload.';
        return;
      }
      if (!response.ok) throw new Error('Trace response unavailable');
      let trace;
      try {
        trace = await open(session.key, path, await response.text());
      } catch {
        status.textContent = 'Digest could not unlock this trace. Check that the local bot uses the same Digest passphrase.';
        return;
      }
      if (!Array.isArray(trace)) throw new Error('Invalid trace');
      const entries = trace.filter(entry => entry && typeof entry === 'object');
      const last = entries.at(-1)?.event;
      const outcome = outcomes[last];
      status.textContent = outcome ? `Latest Telegram briefing · ${outcome}` :
        entries[0]?.at ? 'Telegram briefing in progress…' : 'Latest briefing on this Mac';
      const serialized = JSON.stringify(entries);
      if (serialized === previous) return;
      const nextId = entries[0]?.at;
      const expanded = requestId === nextId
        ? new Map([...content.querySelectorAll('details[data-trace-key]')].map(row => [row.dataset.traceKey, row.open]))
        : new Map();
      put(content, entries.length ? h('p', { class: 'm log-trace-zone', text: 'Times in IST (UTC+05:30)' }) : null,
        ...traceRows(entries, expanded));
      requestId = nextId;
      previous = serialized;
    } catch {
      status.textContent = 'Can’t reach the local Telegram bot. Start it on this Mac, then reload.';
    } finally {
      loading = false;
      connect.disabled = false;
    }
  }

  return { element: h('section', null, status, connect, content), load };
}
