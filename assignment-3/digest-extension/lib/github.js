// Minimal GitHub Contents API client (fine-grained PAT, Bearer).
import { b64encode } from './crypto.js';

const API = 'https://api.github.com';
const ETAG_PREFIX = 'etag:';
const MAX_CACHED = 300_000;

export class GitHubError extends Error {
  /** @param {number} status @param {string} msg */
  constructor(status, msg) { super(msg); this.status = status; }
}

/**
 * Generic REST call (used by the one-click setup). Returns parsed JSON, or null for 204/empty.
 * Errors carry `.status`; the token is never included in messages.
 * @param {string} token @param {string} method @param {string} path e.g. "/user" @param {unknown} [body]
 * @param {{allow?:number[]}} [opt] statuses that resolve to `{status}` instead of throwing
 */
export async function api(token, method, path, body, opt = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (opt.allow?.includes(res.status)) return { status: res.status };
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    throw new GitHubError(res.status, `${method} ${path.split('?')[0]}: ${res.status}${detail ? ' ' + detail.slice(0, 160) : ''}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/**
 * @typedef {{owner:string, repo:string, token:string}} RepoConfig
 * @typedef {{name:string, path:string, sha:string, type:string}} Entry
 */

export class GitHub {
  /** @param {RepoConfig} cfg */
  constructor(cfg) {
    this.cfg = cfg;
    /** @type {Map<string,{etag:string,text:string}>} */
    this.mem = new Map();
  }

  /** @param {string} path */
  url(path) {
    const p = path.split('/').map(encodeURIComponent).join('/');
    return `${API}/repos/${encodeURIComponent(this.cfg.owner)}/${encodeURIComponent(this.cfg.repo)}/contents/${p}`;
  }

  /** @param {string} accept @param {Record<string,string>} [extra] */
  headers(accept, extra = {}) {
    return {
      Authorization: `Bearer ${this.cfg.token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra,
    };
  }

  /** @param {Response} res */
  async noteExpiry(res) {
    const h = res.headers.get('github-authentication-token-expiration');
    if (h && globalThis.chrome?.storage) {
      const t = Date.parse(h.replace(' UTC', 'Z').replace(' ', 'T'));
      if (!Number.isNaN(t)) await chrome.storage.local.set({ tokenExpiry: new Date(t).toISOString() });
    }
  }

  /** @param {string} path */
  async cacheGet(path) {
    if (this.mem.has(path)) return this.mem.get(path);
    if (!globalThis.chrome?.storage) return undefined;
    const k = ETAG_PREFIX + path;
    const r = await chrome.storage.local.get(k);
    return r[k];
  }

  /** @param {string} path @param {{etag:string,text:string}|null} v */
  async cacheSet(path, v) {
    const k = ETAG_PREFIX + path;
    if (!v) { this.mem.delete(path); if (globalThis.chrome?.storage) await chrome.storage.local.remove(k); return; }
    this.mem.set(path, v);
    if (globalThis.chrome?.storage && v.text.length < MAX_CACHED) await chrome.storage.local.set({ [k]: v });
  }

  /**
   * Raw file read with ETag caching. Returns null on 404.
   * @param {string} path
   * @param {string} [ref] immutable commit SHA for historical files
   * @returns {Promise<{text:string, changed:boolean}|null>}
   */
  async getRaw(path, ref) {
    if (ref) {
      const res = await fetch(this.url(path) + '?ref=' + encodeURIComponent(ref), {
        headers: this.headers('application/vnd.github.raw+json'),
        cache: 'no-store',
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new GitHubError(res.status, `GET ${path}: ${res.status}`);
      return { text: await res.text(), changed: false };
    }
    const cached = await this.cacheGet(path);
    const extra = cached?.etag ? { 'If-None-Match': cached.etag } : {};
    let res;
    try {
      res = await fetch(this.url(path), {
        headers: this.headers('application/vnd.github.raw+json', extra),
        cache: 'no-store',
      });
    } catch (e) {
      if (cached) return { text: cached.text, changed: false, offline: true }; // offline: serve last copy
      throw e;
    }
    await this.noteExpiry(res);
    if (res.status === 304 && cached) return { text: cached.text, changed: false };
    if (res.status === 404) { await this.cacheSet(path, null); return null; }
    if (!res.ok) throw new GitHubError(res.status, `GET ${path}: ${res.status}`);
    const text = await res.text();
    const etag = res.headers.get('etag');
    if (etag) await this.cacheSet(path, { etag, text });
    return { text, changed: true };
  }

  /** @param {string} path @returns {Promise<string|null>} blob sha or null */
  async getSha(path, signal) {
    const res = await fetch(this.url(path), {
      headers: this.headers('application/vnd.github.object+json'),
      cache: 'no-store', signal,
    });
    await this.noteExpiry(res);
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(res.status, `GET sha ${path}: ${res.status}`);
    const j = await res.json();
    return typeof j.sha === 'string' ? j.sha : null;
  }

  /**
   * Create/replace a file. Retries once on 409/422 after re-reading the sha.
   * @param {string} path @param {string} text @param {string} [message]
   */
  async put(path, text, message = `digest: update ${path}`, signal) {
    const body = (sha) => JSON.stringify({
      message,
      content: b64encode(new TextEncoder().encode(text)),
      ...(sha ? { sha } : {}),
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const sha = await this.getSha(path, signal);
      const res = await fetch(this.url(path), {
        method: 'PUT',
        headers: this.headers('application/vnd.github+json', { 'Content-Type': 'application/json' }),
        body: body(sha), signal,
      });
      await this.noteExpiry(res);
      if (res.ok) { this.mem.delete(path); return; }
      if ((res.status === 409 || res.status === 422) && attempt === 0) continue;
      throw new GitHubError(res.status, `PUT ${path}: ${res.status}`);
    }
  }

  /** @param {string} path */
  async delete(path, message = `digest: delete ${path}`) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sha = await this.getSha(path);
      if (!sha) return;
      const res = await fetch(this.url(path), {
        method: 'DELETE',
        headers: this.headers('application/vnd.github+json', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message, sha }),
      });
      if (res.ok || res.status === 404) { await this.cacheSet(path, null); return; }
      if ((res.status === 409 || res.status === 422) && attempt === 0) continue;
      throw new GitHubError(res.status, `DELETE ${path}: ${res.status}`);
    }
  }

  /**
   * List a directory (ETag-cached). Returns [] if missing.
   * @param {string} dir @returns {Promise<Entry[]>}
   */
  async list(dir) {
    const key = '#list:' + dir;
    const cached = await this.cacheGet(key);
    const extra = cached?.etag ? { 'If-None-Match': cached.etag } : {};
    let res;
    try {
      res = await fetch(this.url(dir), {
        headers: this.headers('application/vnd.github.object+json', extra),
        cache: 'no-store',
      });
    } catch (e) {
      if (cached) return JSON.parse(cached.text);
      throw e;
    }
    await this.noteExpiry(res);
    let text;
    if (res.status === 304 && cached) text = cached.text;
    else if (res.status === 404) return [];
    else if (!res.ok) throw new GitHubError(res.status, `LIST ${dir}: ${res.status}`);
    else {
      const j = await res.json();
      const entries = Array.isArray(j) ? j : Array.isArray(j.entries) ? j.entries : [];
      text = JSON.stringify(entries.map((e) => ({ name: e.name, path: e.path, sha: e.sha, type: e.type })));
      const etag = res.headers.get('etag');
      if (etag) await this.cacheSet(key, { etag, text });
    }
    return JSON.parse(text);
  }
}
