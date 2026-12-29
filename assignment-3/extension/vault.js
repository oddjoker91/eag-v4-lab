// Encryption shared by the extension and the engine. Files in digest-state are
// gzipped, then sealed with AES-256-GCM. The file's path is bound in, so one
// file can't be swapped for another.
const encoder = new TextEncoder();
const toBase64 = bytes => { let text = ""; for (const byte of bytes) text += String.fromCharCode(byte); return btoa(text); };
export const fromBase64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
export { toBase64 };

const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
const importKey = key => crypto.subtle.importKey("raw", fromBase64(key), "AES-GCM", false, ["encrypt", "decrypt"]);

export const newKey = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));

export async function seal(key, path, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await pipe(encoder.encode(JSON.stringify(value)), new CompressionStream("gzip"));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(path) }, await importKey(key), packed));
  const all = new Uint8Array(12 + sealed.length);
  all.set(iv);
  all.set(sealed, 12);
  return toBase64(all);
}

export async function unseal(key, path, text) {
  const all = fromBase64(text.trim());
  let packed;
  try {
    packed = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12), additionalData: encoder.encode(path) }, await importKey(key), all.slice(12));
  } catch { throw new Error(`${path} couldn’t be decrypted. The pairing code may be wrong.`); }
  return JSON.parse(new TextDecoder().decode(await pipe(packed, new DecompressionStream("gzip"))));
}
