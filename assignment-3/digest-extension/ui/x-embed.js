import { h } from './dom.js';

const pending = new WeakMap();
const retained = new Map();
const MAX_RETAINED = 128;
let shelf;
const origin = 'https://platform.twitter.com';
const hosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com']);
const visible = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    visible.unobserve(target);
    const id = pending.get(target);
    if (id && target.isConnected) mount(target, id);
  }
}, { rootMargin: '120px 0px' }) : null;

export function showOriginalX(card, url) {
  if (!visible) return;
  let post;
  try { post = new URL(url); } catch { return; }
  const id = post.pathname.match(/^\/(?:[\w]+|i\/web)\/status\/(\d{1,19})\/?$/)?.[1];
  const message = card.querySelector('.x-message');
  if (post.protocol !== 'https:' || !hosts.has(post.hostname) || !id || !message) return;
  pending.set(message, id);
  visible.observe(message);
}

export function parkOriginalX() {
  visible?.disconnect();
  if (!Element.prototype.moveBefore || !retained.size) return;
  if (!shelf) {
    shelf = h('div', { attrs: { hidden: '' } });
    document.body.append(shelf);
  }
  for (const record of retained.values()) {
    if (record.frame.isConnected && record.frame.parentNode !== shelf) shelf.moveBefore(record.frame, null);
    record.fallback = null;
  }
}

export function clearOriginalX() {
  visible?.disconnect();
  for (const record of retained.values()) record.remove();
  shelf?.remove();
  shelf = null;
}

function mount(message, id) {
  const theme = document.documentElement.classList.contains('dk') ? 'dark' : 'light';
  const key = `${theme}:${id}`;
  const existing = retained.get(key);
  if (existing?.frame.isConnected) {
    if (existing.frame.parentNode !== shelf) return;
    existing.fallback = h('div', { class: 'x-preview-fallback' }, ...message.childNodes);
    message.replaceChildren(existing.fallback);
    existing.fallback.hidden = Number(existing.frame.height) > 0;
    message.moveBefore(existing.frame, null);
    retained.delete(key);
    retained.set(key, existing);
    return;
  }
  const params = new URLSearchParams({ id, theme, dnt: 'true', hideThread: 'true' });
  const frame = h('iframe', { class: 'x-original', title: 'Original post on X', attrs: {
    src: `${origin}/embed/Tweet.html?${params}`,
    height: '0', referrerpolicy: 'no-referrer', 'aria-hidden': 'true',
    sandbox: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
    allowfullscreen: '',
  } });
  const fallback = h('div', { class: 'x-preview-fallback' }, ...message.childNodes);
  message.replaceChildren(fallback, frame);
  const record = { frame, fallback, remove: () => {
    if (record.fallback) record.fallback.hidden = false;
    cleanup();
    frame.remove();
  } };
  const receive = (event) => {
    if (event.source !== frame.contentWindow || event.origin !== origin) return;
    const reply = event.data?.['twttr.embed'];
    if (reply?.method === 'twttr.private.no_results') {
      record.remove();
      return;
    }
    if (reply?.method !== 'twttr.private.resize' || reply.params?.[0]?.data?.tweet_id !== id) return;
    const height = reply.params[0].height;
    if (!Number.isFinite(height) || height < 80 || height > 2400) return;
    clearTimeout(timeout);
    frame.setAttribute('height', String(Math.ceil(height)));
    frame.removeAttribute('aria-hidden');
    if (record.fallback) record.fallback.hidden = true;
  };
  // The observer, frame, and listener belong to this render of the card.
  const observer = new MutationObserver(() => {
    if (!frame.isConnected) cleanup();
  });
  const cleanup = () => {
    clearTimeout(timeout);
    removeEventListener('message', receive);
    observer.disconnect();
    if (retained.get(key) === record) retained.delete(key);
  };
  const timeout = setTimeout(() => { cleanup(); frame.remove(); }, 12_000);
  addEventListener('message', receive);
  observer.observe(document.getElementById('page'), { childList: true, subtree: true });
  if (Element.prototype.moveBefore) {
    retained.set(key, record);
    if (retained.size > MAX_RETAINED && shelf) {
      const inactive = [...retained.values()].find((entry) => entry.frame.parentNode === shelf);
      inactive?.remove();
    }
  }
}
