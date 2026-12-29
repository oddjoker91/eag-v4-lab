// Crypto envelope per CONTRACT.md: PBKDF2-SHA256 (600k) -> AES-256-GCM, AAD = repo path.

export const KDF_ITER = 600000;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** @param {Uint8Array} bytes */
export function b64encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** @param {string} b64 @returns {Uint8Array} */
export function b64decode(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** @param {number} n */
export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** @param {number} nBytes */
export function randomHex(nBytes) {
  return [...randomBytes(nBytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @typedef {{v:1, kdf:'PBKDF2-SHA256', iter:number, salt:string}} KdfDoc
 * @typedef {{v:1, alg:'AES-256-GCM', iv:string, ct:string}} Envelope
 */

/** @returns {KdfDoc} */
export function newKdfDoc() {
  return { v: 1, kdf: 'PBKDF2-SHA256', iter: KDF_ITER, salt: b64encode(randomBytes(16)) };
}

/**
 * Derive the raw 32-byte key.
 * @param {string} passphrase @param {KdfDoc} kdf @returns {Promise<Uint8Array>}
 */
export async function deriveRawKey(passphrase, kdf) {
  if (kdf.kdf !== 'PBKDF2-SHA256') throw new Error('Unsupported KDF ' + kdf.kdf);
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64decode(kdf.salt), iterations: kdf.iter || KDF_ITER },
    base,
    256
  );
  return new Uint8Array(bits);
}

/** @param {Uint8Array} raw @returns {Promise<CryptoKey>} */
export function importAesKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * @param {CryptoKey} key @param {string} path AAD @param {unknown} doc
 * @param {Uint8Array} [iv] only for test vectors
 * @returns {Promise<Envelope>}
 */
export async function seal(key, path, doc, iv = randomBytes(12)) {
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(path), tagLength: 128 },
    key,
    enc.encode(JSON.stringify(doc))
  );
  return { v: 1, alg: 'AES-256-GCM', iv: b64encode(iv), ct: b64encode(new Uint8Array(ct)) };
}

/**
 * @param {CryptoKey} key @param {string} path @param {Envelope|string} env
 * @returns {Promise<any>}
 */
export async function open(key, path, env) {
  const e = typeof env === 'string' ? JSON.parse(env) : env;
  if (!e || e.v !== 1 || e.alg !== 'AES-256-GCM') throw new Error('Bad envelope at ' + path);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(e.iv), additionalData: enc.encode(path), tagLength: 128 },
    key,
    b64decode(e.ct)
  );
  return JSON.parse(dec.decode(pt));
}

/** @param {string} s */
export async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
