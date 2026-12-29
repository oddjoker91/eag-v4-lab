// Follow: detect platform from a URL and build a local preview + Source doc.

const X_RESERVED = new Set(['home', 'i', 'search', 'explore', 'notifications', 'messages', 'settings', 'login', 'compose', 'intent', 'share']);

/**
 * @typedef {{platform:'youtube'|'rss'|'web'|'x'|'reddit', url:string, title:string, feedUrl:string|null,
 *   handle:string|null, latest:string[], note:string}} Preview
 */

/** @param {string} input @returns {{platform:string, url:URL, handle?:string}} */
export function detect(input) {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const url = new URL(s);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only web links can be followed');
  const host = url.hostname.replace(/^(www\.|m\.|mobile\.|old\.)/, '');
  const seg = url.pathname.split('/').filter(Boolean);
  if (host === 'youtube.com' || host === 'youtu.be') return { platform: 'youtube', url };
  if (host === 'x.com' || host === 'twitter.com') {
    const handle = (seg[0] || '').replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || X_RESERVED.has(handle.toLowerCase())) throw new Error('Open an X profile (x.com/name) to follow it');
    return { platform: 'x', url, handle };
  }
  if (host === 'reddit.com') {
    if (seg[0] === 'r' && seg[1]) return { platform: 'reddit', url, handle: `r/${seg[1]}` };
    if ((seg[0] === 'u' || seg[0] === 'user') && seg[1]) return { platform: 'reddit', url, handle: `u/${seg[1]}` };
    throw new Error('Open a subreddit (reddit.com/r/name) or user to follow it');
  }
  return { platform: 'web', url };
}

/** @param {string} text @returns {{title:string, items:{title:string, link:string}[]}|null} */
export function parseFeed(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  const root = doc.documentElement?.localName;
  if (root !== 'rss' && root !== 'feed' && root !== 'RDF') return null;
  const kid = (el, name) => [...el.children].find((c) => c.localName === name);
  const channel = root === 'rss' ? kid(doc.documentElement, 'channel') : doc.documentElement;
  const title = (channel && kid(channel, 'title')?.textContent) || '';
  const entries = [...doc.getElementsByTagNameNS('*', root === 'feed' ? 'entry' : 'item')].slice(0, 3);
  const items = entries.map((e) => {
    const l = kid(e, 'link');
    return { title: (kid(e, 'title')?.textContent || '').trim(), link: l?.getAttribute('href') || l?.textContent || '' };
  });
  return { title: title.trim(), items };
}

/** @param {string} url */
async function getText(url) {
  const res = await fetch(url, { credentials: 'omit', redirect: 'follow' });
  if (!res.ok) throw new Error(`Couldn't load ${new URL(url).host} (${res.status})`);
  return { text: await res.text(), type: res.headers.get('content-type') || '', finalUrl: res.url || url };
}

/** @param {string} origin e.g. https://example.com */
export async function hasOrigin(origin) {
  return chrome.permissions.contains({ origins: [origin + '/*'] });
}

/**
 * Must be called from a click handler (permission prompts need a user gesture).
 * @param {string} origin
 */
export async function requestOrigin(origin) {
  if (await hasOrigin(origin)) return true;
  return chrome.permissions.request({ origins: [origin + '/*'] });
}

/** @param {string} input @param {{x:string, reddit:string}} modes @returns {Promise<Preview>} */
export async function preview(input, modes) {
  const d = detect(input);
  if (d.platform === 'x' || d.platform === 'reddit') {
    const mode = d.platform === 'x' ? 'Posts via X API' : modes?.reddit === 'collect' ? 'Collect' : 'Links only';
    return {
      platform: /** @type {any} */ (d.platform),
      url: d.platform === 'x' ? `https://x.com/${d.handle}` : `https://www.reddit.com/${d.handle.replace(/^u\//, 'user/')}`,
      title: d.platform === 'x' ? '@' + d.handle : d.handle,
      feedUrl: null, handle: d.handle, latest: [], note: mode,
    };
  }
  if (d.platform === 'youtube') return previewYouTube(d.url);
  return previewWeb(d.url);
}

/** @param {URL} url @returns {Promise<Preview>} */
async function previewYouTube(url) {
  let target = url;
  if (url.hostname === 'youtu.be') target = new URL(`https://www.youtube.com/watch?v=${url.pathname.slice(1)}`);
  target.protocol = 'https:';
  target.hostname = 'www.youtube.com';
  let channelId = (target.pathname.match(/\/channel\/(UC[\w-]{22})/) || [])[1];
  let title = '';
  const { text } = await getText(target.href);
  if (!channelId) {
    channelId = (text.match(/<meta itemprop="identifier" content="(UC[\w-]{22})"/) || text.match(/"channelId":"(UC[\w-]{22})"/) || text.match(/"externalId":"(UC[\w-]{22})"/) || [])[1];
  }
  if (!channelId) throw new Error("Couldn't find the YouTube channel on that page");
  const doc = new DOMParser().parseFromString(text, 'text/html');
  title = doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
  const feedUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${channelId.slice(2)}`;
  let latest = [];
  let note = 'YouTube';
  try {
    const feed = parseFeed((await getText(feedUrl)).text);
    if (feed) { latest = feed.items.map((i) => i.title); if (!title) title = feed.title.replace(/^Uploads from /, ''); }
  } catch { note = 'YouTube · no long videos found yet'; }
  return { platform: 'youtube', url: `https://www.youtube.com/channel/${channelId}`, title: title || channelId, feedUrl, handle: null, latest, note };
}

/** @param {URL} url @returns {Promise<Preview>} */
async function previewWeb(url) {
  if (!(await hasOrigin(url.origin))) throw new Error('Permission needed to preview this site');
  const page = await getText(url.href);
  const direct = /xml|rss|atom/.test(page.type) || /^\s*(<\?xml|<rss|<feed)/.test(page.text) ? parseFeed(page.text) : null;
  if (direct) {
    return { platform: 'rss', url: url.href, title: direct.title || url.host, feedUrl: url.href, handle: null, latest: direct.items.map((i) => i.title), note: 'RSS' };
  }
  const doc = new DOMParser().parseFromString(page.text, 'text/html');
  const pageTitle = (doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || doc.title || url.host).trim();
  const link = [...doc.querySelectorAll('link[rel~="alternate"]')].find((l) => /application\/(rss|atom)\+xml/i.test(l.getAttribute('type') || ''));
  if (!link) return { platform: 'web', url: url.href, title: pageTitle, feedUrl: null, handle: null, latest: [], note: 'Web page · new links will be detected' };
  const feedUrl = new URL(link.getAttribute('href') || '', page.finalUrl).href;
  let latest = [];
  let note = 'RSS';
  try {
    if (await hasOrigin(new URL(feedUrl).origin)) {
      const feed = parseFeed((await getText(feedUrl)).text);
      latest = feed?.items.map((i) => i.title) || [];
    } else note = 'RSS · feed on another site (no preview)';
  } catch { note = 'RSS · feed preview failed'; }
  return { platform: 'rss', url: url.href, title: pageTitle, feedUrl, handle: null, latest, note };
}
