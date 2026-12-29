// Shared test cases. Runs in the browser (tests/test.html) and in Node (tests/run-node.mjs).
import { b64decode, deriveRawKey, importAesKey, open, seal } from '../lib/crypto.js';
import { canonicalUrl, itemId } from '../lib/canon.js';

export const CANON_CASES = [
  ['HTTPS://Example.COM/Path/?utm_source=x&a=1#frag', 'https://example.com/Path?a=1'],
  ['https://example.com/', 'https://example.com'],
  ['https://example.com/a/b/', 'https://example.com/a/b'],
  ['https://example.com/p?fbclid=1&gclid=2&si=3&ref=4&utm_medium=5&keep=6', 'https://example.com/p?keep=6'],
  ['https://youtu.be/dQw4w9WgXcQ?si=abc', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
  ['https://twitter.com/karpathy/status/123', 'https://x.com/karpathy/status/123'],
  ['https://www.reddit.com/r/LocalLLaMA/comments/abc/title/', 'https://reddit.com/r/LocalLLaMA/comments/abc/title'],
  ['https://old.reddit.com/r/x/', 'https://reddit.com/r/x'],
  ['https://www.youtube.com/watch?v=abc&utm_campaign=z', 'https://www.youtube.com/watch?v=abc'],
  ['https://example.com:443/x?b=2&a=1', 'https://example.com:443/x?b=2&a=1'],
  ['https://youtu.be/abc123?t=10', 'https://www.youtube.com/watch?v=abc123&t=10'],
  ['https://example.com/s?q=a+b&x=%7E&flag', 'https://example.com/s?q=a+b&x=~&flag='],
];

/**
 * Vector shape (ours): {passphrase, kdf:{salt,iter}, path, plaintext, iv, envelope:{v,alg,iv,ct}}.
 * Accepts common alternates the engine may use (salt/iter/aad/ct at top level).
 */
export async function runAll(vector, log) {
  let pass = 0, fail = 0;
  const check = (name, ok, extra = '') => { ok ? pass++ : fail++; log(ok, name + (extra ? ' — ' + extra : '')); };

  for (const [input, want] of CANON_CASES) {
    let got;
    try { got = canonicalUrl(input); } catch (e) { got = 'THROW ' + e; }
    check(`canon ${input}`, got === want, got === want ? '' : `got ${got}, want ${want}`);
  }
  const id = await itemId('https://example.com/a');
  check('itemId is 16 hex', /^[0-9a-f]{16}$/.test(id), id);
  check('itemId stable under tracking params', id === (await itemId('https://EXAMPLE.com/a/?utm_x=1#y')));
  if (vector.items) {
    for (const it of vector.items) check(`itemId vector ${it.url}`, (await itemId(it.url)) === it.itemId);
  }

  const salt = vector.kdf?.salt ?? vector.salt;
  const iter = vector.kdf?.iter ?? vector.iter ?? 600000;
  const path = vector.path ?? vector.aad;
  const envRaw = vector.envelope ?? { v: 1, alg: 'AES-256-GCM', iv: vector.iv, ct: vector.ct };
  const env = typeof envRaw === 'string' ? JSON.parse(envRaw) : envRaw;
  const raw = await deriveRawKey(vector.passphrase, { v: 1, kdf: 'PBKDF2-SHA256', iter, salt });
  if (vector.keyB64) check('derived key matches vector', btoa(String.fromCharCode(...raw)) === vector.keyB64);
  if (vector.keyHex) check('derived key matches vector', [...raw].map((b) => b.toString(16).padStart(2, '0')).join('') === vector.keyHex);
  const key = await importAesKey(raw);
  const pt = await open(key, path, env);
  const want = typeof vector.plaintext === 'string' ? JSON.parse(vector.plaintext) : vector.plaintext;
  check('vector decrypts to plaintext', JSON.stringify(pt) === JSON.stringify(want));
  const re = await seal(key, path, want, b64decode(env.iv));
  check('seal with vector IV reproduces ct', re.ct === env.ct, re.ct === env.ct ? '' : 'differs (ok only if engine JSON spacing differs)');
  let swapped = false;
  try { await open(key, path + 'x', env); } catch { swapped = true; }
  check('wrong AAD (path) is rejected', swapped);
  const rt = await open(key, 'sources/ab12.json.enc', await seal(key, 'sources/ab12.json.enc', { hello: 'wörld' }));
  check('round trip', rt.hello === 'wörld');
  return { pass, fail };
}
