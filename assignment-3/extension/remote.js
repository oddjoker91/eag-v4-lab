// Reads and writes the encrypted files in digest-state through the GitHub API.
import { account, currentToken } from "./auth.js";
import { fromBase64, seal, toBase64, unseal } from "./vault.js";

async function request(path, { method = "GET", accept = "application/vnd.github.raw+json", etag, body } = {}) {
  const { repo } = await account() ?? {};
  let token = await currentToken();
  const send = () => fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method, cache: "no-store", signal: AbortSignal.timeout(25_000), body: body && JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...(etag && { "If-None-Match": etag }) },
  }).catch(() => { throw new Error("Couldn’t reach GitHub."); });
  let response = await send();
  if (response.status === 401) {
    token = await currentToken(token);
    response = await send();
  }
  if (response.status === 401) throw new Error("GitHub didn’t accept your sign-in. Sign out, then sign in again.");
  if (response.status === 403 || response.status === 429) throw new Error("GitHub refused. Digest may no longer have access to digest-state, or you’ve hit a rate limit.");
  if (![200, 201, 304, 404, 409, 422].includes(response.status)) throw new Error(`GitHub had a problem (HTTP ${response.status}).`);
  return response;
}

// Returns undefined if nothing changed since the ETag, or null if the file doesn't exist.
export async function readFile(path, etag) {
  const response = await request(path, { etag });
  if (response.status === 304) return { etag };
  if (response.status === 404) return { value: null };
  const text = await response.text();
  return { etag: response.headers.get("etag"), value: path.endsWith(".enc") ? await unseal((await account()).key, path, text) : JSON.parse(text) };
}

export async function listReads(etag) {
  const response = await request("reads", { accept: "application/vnd.github+json", etag });
  if (response.status === 304) return { etag };
  return { etag: response.headers.get("etag"), value: response.status === 404 ? [] : (await response.json()).map(({ path, sha }) => ({ path, sha })) };
}

// Re-reads and tries again if another computer saved first.
export async function editFile(path, change) {
  const { key } = await account() ?? {};
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await request(path, { accept: "application/vnd.github+json" });
    const file = response.status === 404 ? null : await response.json();
    const decode = () => new TextDecoder().decode(fromBase64(file.content.replace(/\s/g, "")));
    const sealed = path.endsWith(".enc");
    const next = change(file ? (sealed ? await unseal(key, path, decode()) : JSON.parse(decode())) : null);
    const text = sealed ? await seal(key, path, next) : JSON.stringify(next) + "\n";
    const saved = await request(path, { method: "PUT", body: { message: "Update from extension", content: toBase64(new TextEncoder().encode(text)), ...(file && { sha: file.sha }) } });
    if (saved.ok) return next;
    if (saved.status === 404) throw new Error("Digest can’t save to digest-state. Check the app’s access on GitHub.");
    await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
  }
  throw new Error("Couldn’t save to GitHub. Try again.");
}

// Checks that this GitHub user has digest-state, then keeps the sign-in.
export async function connect(signIn) {
  const response = await fetch("https://api.github.com/user", { headers: { Authorization: "Bearer " + signIn.token }, signal: AbortSignal.timeout(25_000) }).catch(() => null);
  if (!response?.ok) throw new Error("Couldn’t read your GitHub account. Try again.");
  const { login } = await response.json();
  const base = { ...signIn, login, repo: login + "/digest-state" };
  const file = await fetch(`https://api.github.com/repos/${base.repo}/contents/key.json`, { cache: "no-store", headers: { Authorization: "Bearer " + signIn.token, Accept: "application/vnd.github.raw+json" }, signal: AbortSignal.timeout(25_000) }).catch(() => null);
  if (file?.status === 404) throw Object.assign(new Error(`Signed in as ${login}, but Digest can’t see ${base.repo} yet.`), { install: true });
  if (!file?.ok) throw new Error("GitHub had a problem. Try again.");
  await chrome.storage.session.clear();
  await chrome.storage.local.set({ account: { ...base, key: (await file.json()).key } });
}
