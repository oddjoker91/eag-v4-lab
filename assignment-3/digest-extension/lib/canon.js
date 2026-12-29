// Canonical URL + item id per CONTRACT.md. Mirrors engine/digest_engine/canon.py
// (Python parse_qsl + urlencode semantics) so both sides produce identical item IDs.
import { sha256Hex } from './crypto.js';

const DROP = new Set(['fbclid', 'gclid', 'si', 'ref']);
const HOST_MAP = { 'twitter.com': 'x.com', 'old.reddit.com': 'reddit.com', 'www.reddit.com': 'reddit.com' };

/** Python urllib.parse.quote_plus. @param {string} s */
function quotePlus(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');
}

/** Python urllib.parse.unquote_plus (lenient). @param {string} s */
function unquotePlus(s) {
  const t = s.replace(/\+/g, ' ');
  try { return decodeURIComponent(t); } catch { return t; }
}

/** parse_qsl(keep_blank_values=True). @param {string} q @returns {[string,string][]} */
function parseQs(q) {
  return q.split(/[&]/).filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    return i < 0 ? [unquotePlus(p), ''] : [unquotePlus(p.slice(0, i)), unquotePlus(p.slice(i + 1))];
  });
}

/** @param {[string,string][]} pairs */
function urlencode(pairs) {
  return pairs.map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join('&');
}

/**
 * @param {string} input
 * @returns {string}
 */
export function canonicalUrl(input) {
  const raw = input.trim();
  const u = new URL(raw);
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  const host = u.hostname.toLowerCase();
  // keep an explicit port even if it is the default (like Python's urlsplit)
  const auth = (raw.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i) || [])[1] || '';
  const portM = auth.match(/:(\d+)$/);
  let netloc = portM ? `${host}:${Number(portM[1])}` : host;
  let path = u.pathname;
  let schemeOut = scheme;
  let pairs = parseQs(u.search.slice(1));

  if (host === 'youtu.be') {
    const vid = path.replace(/^\/+|\/+$/g, '').split('/')[0];
    schemeOut = 'https';
    netloc = 'www.youtube.com';
    path = '/watch';
    pairs = [['v', vid], ...pairs];
  } else if (HOST_MAP[host]) {
    netloc = netloc.replace(host, HOST_MAP[host]);
  }

  pairs = pairs.filter(([k]) => !k.toLowerCase().startsWith('utm_') && !DROP.has(k.toLowerCase()));
  path = path.replace(/\/+$/, '');
  const q = urlencode(pairs);
  return `${schemeOut}://${netloc}${path}${q ? '?' + q : ''}`;
}

/** @param {string} url @returns {Promise<string>} 16 hex chars */
export async function itemId(url) {
  return (await sha256Hex(canonicalUrl(url))).slice(0, 16);
}
