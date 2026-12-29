// Local config, unlock/lock, and encrypted repo document helpers.
import { GitHub, api } from './github.js';
import { b64decode, b64encode, deriveRawKey, importAesKey, newKdfDoc, open, randomHex, seal } from './crypto.js';

const TOKEN_AAD = 'local/token';

/**
 * @typedef {{owner:string, repo:string, engine:string}} Pairing
 * @typedef {{pairing?:Pairing, deviceId?:string, kdf?:import('./crypto.js').KdfDoc, wrappedToken?:import('./crypto.js').Envelope}} LocalConfig
 * @typedef {{gh:GitHub, key:CryptoKey, deviceId:string, pairing:Pairing}} Session
 */

/** @param {string} code @returns {Pairing} */
export function parsePairing(code) {
  const s = code.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const j = JSON.parse(new TextDecoder().decode(b64decode(padded)));
  const ok = (v) => typeof v === 'string' && v !== '.' && v !== '..' && /^[A-Za-z0-9_.-]{1,100}$/.test(v);
  if (!ok(j.owner) || !ok(j.repo)) throw new Error('Pairing code is missing owner/repo');
  return { owner: j.owner, repo: j.repo, engine: ok(j.engine) ? j.engine : 'digest-engine' };
}

/** @returns {Promise<LocalConfig>} */
export async function getConfig() {
  return chrome.storage.local.get(['pairing', 'deviceId', 'kdf', 'wrappedToken']);
}

export async function ensureDeviceId() {
  const { deviceId } = await chrome.storage.local.get('deviceId');
  if (deviceId) return deviceId;
  const id = randomHex(4);
  await chrome.storage.local.set({ deviceId: id });
  return id;
}

/** @returns {Promise<Session|null>} null when locked or not set up */
export async function getSession() {
  const [{ rawKey }, cfg] = await Promise.all([chrome.storage.session.get('rawKey'), getConfig()]);
  if (!rawKey || !cfg.pairing || !cfg.wrappedToken) return null;
  const key = await importAesKey(b64decode(rawKey));
  let token;
  try { token = await open(key, TOKEN_AAD, cfg.wrappedToken); } catch { return null; }
  const gh = new GitHub({ owner: cfg.pairing.owner, repo: cfg.pairing.repo, token });
  return { gh, key, deviceId: cfg.deviceId || (await ensureDeviceId()), pairing: cfg.pairing };
}

/**
 * First-time setup. If kdf.json is missing and `create` is true, creates kdf.json + meta/check.enc.
 * @param {{pairing:Pairing, token:string, passphrase:string, create?:boolean}} p
 */
export async function setup({ pairing, token, passphrase, create = false }) {
  const { owner, repo } = pairing;
  const stateRepo = await api(token, 'GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  if (stateRepo.private !== true) throw new Error('The Digest state repository must be private.');
  const gh = new GitHub({ owner: pairing.owner, repo: pairing.repo, token });
  const kdfFile = await gh.getRaw('kdf.json');
  let kdf;
  let raw;
  if (!kdfFile) {
    if (!create) throw Object.assign(new Error('kdf.json not found in the state repo'), { code: 'NO_KDF' });
    kdf = newKdfDoc();
    raw = await deriveRawKey(passphrase, kdf);
    const key = await importAesKey(raw);
    await gh.put('kdf.json', JSON.stringify(kdf), 'digest: create kdf.json');
    await gh.put('meta/check.enc', JSON.stringify(await seal(key, 'meta/check.enc', { ok: true })), 'digest: create check');
  } else {
    kdf = JSON.parse(kdfFile.text);
    raw = await deriveRawKey(passphrase, kdf);
  }
  const key = await importAesKey(raw);
  const check = await gh.getRaw('meta/check.enc');
  if (!check) throw new Error('meta/check.enc not found in the state repo');
  try {
    const v = await open(key, 'meta/check.enc', check.text);
    if (!v?.ok) throw new Error();
  } catch { throw new Error('Wrong passphrase'); }
  const wrappedToken = await seal(key, TOKEN_AAD, token);
  await ensureDeviceId();
  await chrome.storage.local.set({ pairing, kdf, wrappedToken, authKind: 'pat' });
  await chrome.storage.session.set({ rawKey: b64encode(raw) });
}

/** @param {string} passphrase */
export async function unlock(passphrase) {
  const cfg = await getConfig();
  if (!cfg.kdf || !cfg.wrappedToken || !cfg.pairing) throw new Error('Not set up');
  const raw = await deriveRawKey(passphrase, cfg.kdf);
  const key = await importAesKey(raw);
  let token;
  try { token = await open(key, TOKEN_AAD, cfg.wrappedToken); } catch { throw new Error('Wrong passphrase'); }
  const gh = new GitHub({ owner: cfg.pairing.owner, repo: cfg.pairing.repo, token });
  const check = await gh.getRaw('meta/check.enc');
  if (check) {
    try { await open(key, 'meta/check.enc', check.text); } catch { throw new Error('Passphrase no longer matches the repo'); }
  }
  await chrome.storage.session.set({ rawKey: b64encode(raw) });
}

export async function lock() {
  await chrome.storage.session.clear();
}

/**
 * Save the result of the one-click setup (key already derived and verified there).
 * @param {{pairing:Pairing, kdf:import('./crypto.js').KdfDoc, raw:Uint8Array, token:string}} p
 */
export async function saveConnected({ pairing, kdf, raw, token }) {
  const key = await importAesKey(raw);
  const wrappedToken = await seal(key, TOKEN_AAD, token);
  await ensureDeviceId();
  await chrome.storage.local.remove('tokenExpiry');
  await chrome.storage.local.set({ pairing, kdf, wrappedToken, authKind: 'app' });
  await chrome.storage.session.set({ rawKey: b64encode(raw) });
}

/** Swap the stored token (Reconnect / new fine-grained token). @param {CryptoKey} key @param {string} token @param {'app'|'pat'} kind */
export async function replaceToken(key, token, kind) {
  const wrappedToken = await seal(key, TOKEN_AAD, token);
  await chrome.storage.local.remove('tokenExpiry');
  await chrome.storage.local.set({ wrappedToken, authKind: kind });
}

/** Forget the GitHub token on this device (pairing and kdf stay). */
export async function disconnect() {
  await chrome.storage.local.remove(['wrappedToken', 'tokenExpiry']);
  await chrome.storage.session.clear();
}

/** Forget pairing + token on this device. */
export async function resetDevice() {
  await chrome.storage.session.clear();
  await chrome.storage.local.clear();
}

/** @param {Session} s @param {string} path @param {string} [ref] @returns {Promise<any|null>} */
export async function readEnc(s, path, ref) {
  const r = await s.gh.getRaw(path, ref);
  if (!r) return null;
  return open(s.key, path, r.text);
}

/** @param {Session} s @param {string} path @param {unknown} doc */
export async function writeEnc(s, path, doc, signal) {
  const env = await seal(s.key, path, doc);
  await s.gh.put(path, JSON.stringify(env), undefined, signal);
}

/** @param {Session} s @param {string} path @param {string} [ref] */
export async function readPlain(s, path, ref) {
  const r = await s.gh.getRaw(path, ref);
  return r ? JSON.parse(r.text) : null;
}

/** @param {Session} s @param {string} path @param {unknown} doc */
export async function writePlain(s, path, doc, signal) {
  await s.gh.put(path, JSON.stringify(doc), undefined, signal);
}

/**
 * Read all `*.json.enc` docs in a directory. Bad files are skipped.
 * @param {Session} s @param {string} dir @returns {Promise<any[]>}
 */
export async function readDir(s, dir) {
  const entries = (await s.gh.list(dir)).filter((e) => e.type === 'file' && e.name.endsWith('.json.enc'));
  const docs = await Promise.all(entries.map((e) => readEnc(s, e.path).catch(() => null)));
  return docs.filter(Boolean);
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId() {
  return randomHex(6);
}
