// One-click setup: GitHub App Device Flow + everything engine/bootstrap/bootstrap.ps1 does.
// Every step is idempotent, so a failed run can simply be retried. Tokens/keys are never logged.
import { api, GitHubError } from './github.js';
import { b64decode, b64encode, deriveRawKey, importAesKey, newKdfDoc, open, seal as aesSeal } from './crypto.js';
import { seal as sealedBox } from './vendor/sealedbox.js';
import { ENGINE_REPO, ENGINE_WORKFLOW, GITHUB_APP_CLIENT_ID, GITHUB_APP_SLUG, STATE_REPO } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Device Flow ---------- */

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`GitHub sign-in failed (${res.status})`);
  return res.json();
}

/** @returns {Promise<{device_code:string,user_code:string,verification_uri:string,expires_in:number,interval:number}>} */
export async function startDeviceFlow() {
  if (!GITHUB_APP_CLIENT_ID || GITHUB_APP_CLIENT_ID.startsWith('YOUR_')) throw new Error('No GitHub App client ID configured (lib/config.js)');
  const j = await postForm('https://github.com/login/device/code', { client_id: GITHUB_APP_CLIENT_ID });
  if (j.error) throw new Error(j.error_description || j.error);
  return j;
}

/**
 * Poll until the user approves. @param {{device_code:string, interval:number, expires_in:number}} dc
 * @param {{cancelled?:boolean}} [signal] @returns {Promise<string>} access token
 */
export async function pollDeviceFlow(dc, signal = {}) {
  let interval = Math.max(5, dc.interval || 5);
  const deadline = Date.now() + (dc.expires_in || 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    if (signal.cancelled) throw new Error('Cancelled');
    const j = await postForm('https://github.com/login/oauth/access_token', {
      client_id: GITHUB_APP_CLIENT_ID, device_code: dc.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (j.access_token) return j.access_token;
    if (j.error === 'authorization_pending') continue;
    if (j.error === 'slow_down') { interval = (j.interval || interval + 5); continue; }
    if (j.error === 'expired_token') throw new Error('The code expired. Start again.');
    if (j.error === 'access_denied') throw new Error('Access was denied on GitHub.');
    throw new Error(j.error_description || j.error || 'Sign-in failed');
  }
  throw new Error('The code expired. Start again.');
}

/* ---------- helpers ---------- */

/** @param {string} token @returns {Promise<string>} login */
export async function getLogin(token) {
  return (await api(token, 'GET', '/user')).login;
}

export function newRepoUrl(owner, name) {
  return `https://github.com/new?${new URLSearchParams({ owner, name, visibility: 'private' })}`;
}

export function installUrl() {
  if (!GITHUB_APP_SLUG || GITHUB_APP_SLUG.startsWith('YOUR_')) throw new Error('No GitHub App slug configured (lib/config.js)');
  return `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`;
}

/**
 * Verify the app is installed on exactly digest-engine + digest-state, both private.
 * @param {string} token @param {string} owner
 */
export async function checkRepos(token, owner, engine = ENGINE_REPO, state = STATE_REPO) {
  if ((await getLogin(token)).toLowerCase() !== owner.toLowerCase()) throw new Error('Sign in as the GitHub account that owns these Digest repositories.');
  const inst = (await api(token, 'GET', '/user/installations?per_page=100')).installations || [];
  const mine = inst.find((i) => i.account?.login?.toLowerCase() === owner.toLowerCase());
  if (!mine) throw new Error('The Digest app is not installed yet. Click "Install Digest app on these 2 repos".');
  if (mine.repository_selection === 'all') throw new Error('The app is installed on all your repositories. Open its settings and pick "Only select repositories": digest-engine and digest-state.');
  const installation = await api(token, 'GET', `/user/installations/${mine.id}/repositories?per_page=100`);
  const repos = installation.repositories || [];
  if (installation.total_count !== repos.length) throw new Error('The Digest app must only have access to the two private Digest repositories.');
  const names = repos.map((r) => r.name);
  const want = [engine, state];
  const missing = want.filter((n) => !names.includes(n));
  const extra = names.filter((n) => !want.includes(n));
  if (missing.length) throw new Error(`The app can't reach: ${missing.join(', ')}. Create the repo (private) and add it to the app installation.`);
  if (extra.length) throw new Error(`The app can also reach ${extra.join(', ')}. Pick "Only select repositories" with just digest-engine and digest-state.`);
  const pub = repos.filter((r) => !r.private).map((r) => r.name);
  if (pub.length) throw new Error(`${pub.join(', ')} is public. Make it private (repo Settings → Danger zone), then re-check.`);
}

/** Head commit + tree of the default branch. An empty repo (Git Data API returns 409) first gets README.md via the Contents API. */
async function head(token, full) {
  const repo = await api(token, 'GET', `/repos/${full}`);
  const branch = repo.default_branch || 'main';
  let ref = await api(token, 'GET', `/repos/${full}/git/ref/heads/${branch}`, undefined, { allow: [404, 409] });
  if (ref.status) {
    await api(token, 'PUT', `/repos/${full}/contents/README.md`, { message: 'init', content: b64encode(new TextEncoder().encode(`# ${full.split('/')[1]}\n`)) });
    ref = await api(token, 'GET', `/repos/${full}/git/ref/heads/${branch}`);
  }
  const commit = await api(token, 'GET', `/repos/${full}/git/commits/${ref.object.sha}`);
  return { branch, sha: ref.object.sha, tree: commit.tree.sha };
}

/** Write many text files as one tree + one commit. No-op when nothing changes. */
async function commitFiles(token, full, files, message) {
  // GitHub Apps get 403 from the Git Data API for trees touching .github/workflows,
  // so workflow files go through the Contents API (needs the Workflows permission).
  const isWf = (p) => p.startsWith('.github/workflows/');
  const entries = Object.entries(files);
  let changed = false;
  const h = await head(token, full);
  const tree = entries.filter(([p]) => !isWf(p)).map(([path, content]) => ({
    path, mode: path.endsWith('.sh') ? '100755' : '100644', type: 'blob', content,
  }));
  if (tree.length) {
    const t = await api(token, 'POST', `/repos/${full}/git/trees`, { base_tree: h.tree, tree });
    if (t.sha !== h.tree) {
      const c = await api(token, 'POST', `/repos/${full}/git/commits`, { message, tree: t.sha, parents: [h.sha] });
      await api(token, 'PATCH', `/repos/${full}/git/refs/heads/${h.branch}`, { sha: c.sha });
      changed = true;
    }
  }
  for (const [path, content] of entries.filter(([p]) => isWf(p))) {
    const cur = await api(token, 'GET', `/repos/${full}/contents/${path}`, undefined, { allow: [404] });
    const old = cur.status === 404 ? null : new TextDecoder().decode(b64decode(String(cur.content || '').replace(/\s/g, '')));
    if (old === content) continue;
    const body = { message, content: b64encode(new TextEncoder().encode(content)), branch: h.branch };
    if (old !== null) body.sha = cur.sha;
    await api(token, 'PUT', `/repos/${full}/contents/${path}`, body);
    changed = true;
  }
  return { changed, branch: h.branch };
}

async function readText(token, full, path) {
  const r = await api(token, 'GET', `/repos/${full}/contents/${path}`, undefined, { allow: [404] });
  if (r.status === 404) return null;
  return new TextDecoder().decode(b64decode(String(r.content || '').replace(/\s/g, '')));
}

/**
 * Second computer: is digest-state already set up (kdf.json + meta/check.enc)? Returns the kdf doc or null.
 * Any error (repo missing, app not installed yet) counts as "not set up".
 * @param {string} token @param {string} owner
 */
export async function existingSetup(token, owner) {
  try {
    const full = `${owner}/${STATE_REPO}`;
    const [kdfText, check] = await Promise.all([readText(token, full, 'kdf.json'), readText(token, full, 'meta/check.enc')]);
    if (!kdfText || !check) return null;
    return { kdf: JSON.parse(kdfText), check };
  } catch { return null; }
}

/** Verify the passphrase against meta/check.enc. @returns {Promise<{kdf:any, raw:Uint8Array}>} */
export async function joinExisting(existing, passphrase) {
  const raw = await deriveRawKey(passphrase, existing.kdf);
  const key = await importAesKey(raw);
  try {
    const v = await open(key, 'meta/check.enc', existing.check);
    if (!v?.ok) throw new Error();
  } catch { throw new Error('Wrong passphrase'); }
  return { kdf: existing.kdf, raw };
}

async function setSecrets(token, full, secrets) {
  const pk = await api(token, 'GET', `/repos/${full}/actions/secrets/public-key`);
  const key = b64decode(pk.key);
  for (const [name, value] of Object.entries(secrets)) {
    const enc = sealedBox(new TextEncoder().encode(value), key);
    await api(token, 'PUT', `/repos/${full}/actions/secrets/${name}`, { encrypted_value: b64encode(enc), key_id: pk.key_id });
  }
}

async function validateRuntimeTokens(owner, engine, state, stateToken, dispatchToken) {
  if (stateToken === dispatchToken || ![stateToken, dispatchToken].every(value => /^github_pat_[A-Za-z0-9_]+$/.test(value || ''))) {
    throw new Error('Enter two different fine-grained GitHub tokens, each scoped to one Digest repository.');
  }
  for (const [token, target, other] of [[stateToken, state, engine], [dispatchToken, engine, state]]) {
    const repo = await api(token, 'GET', `/repos/${owner}/${target}`, undefined, { allow: [403, 404] });
    if (repo.private !== true) throw new Error(`The workflow token for ${target} must have access to that private repository.`);
    const sibling = await api(token, 'GET', `/repos/${owner}/${other}`, undefined, { allow: [403, 404] });
    if (sibling.status !== 403 && sibling.status !== 404) {
      throw new Error(`Limit the workflow token for ${target} to that repository only.`);
    }
  }
}

export async function setRuntimeSecrets(token, owner, engine, state, stateToken, dispatchToken) {
  await checkRepos(token, owner, engine, state);
  await validateRuntimeTokens(owner, engine, state, stateToken, dispatchToken);
  await setSecrets(token, `${owner}/${engine}`, { STATE_TOKEN: stateToken });
  await setSecrets(token, `${owner}/${state}`, { ENGINE_DISPATCH_TOKEN: dispatchToken });
}

async function setVariables(token, full, vars) {
  for (const [name, value] of Object.entries(vars)) {
    const r = await api(token, 'POST', `/repos/${full}/actions/variables`, { name, value: String(value) }, { allow: [409, 422] });
    if (r?.status) await api(token, 'PATCH', `/repos/${full}/actions/variables/${name}`, { name, value: String(value) });
  }
}

/* ---------- provisioning ---------- */

/**
 * @typedef {{token:string, stateToken:string, dispatchToken:string, passphrase:string, timezone:string, collect?:'on'|'declined', owner?:string, raw?:Uint8Array, kdf?:any, branch?:string}} SetupCtx
 */

/** @type {{id:string, label:string, run:(c:SetupCtx)=>Promise<string|void>}[]} */
export const STEPS = [
  {
    id: 'repos', label: 'Check repos digest-engine and digest-state',
    run: async (c) => {
      c.owner = c.owner || (await getLogin(c.token));
      await checkRepos(c.token, c.owner);
      await validateRuntimeTokens(c.owner, ENGINE_REPO, STATE_REPO, c.stateToken, c.dispatchToken);
      return `${c.owner}: app installed on exactly these 2 private repos`;
    },
  },
  {
    id: 'engine', label: 'Upload the engine code',
    run: async (c) => {
      const { ENGINE_FILES, BUNDLE_VERSION } = await import('../engine-bundle.js');
      const r = await commitFiles(c.token, `${c.owner}/${ENGINE_REPO}`, ENGINE_FILES, `digest-engine ${BUNDLE_VERSION} (from extension)`);
      c.branch = r.branch;
      return r.changed ? `version ${BUNDLE_VERSION}` : 'already up to date';
    },
  },
  {
    id: 'state', label: 'Set up encrypted digest-state',
    run: async (c) => {
      const full = `${c.owner}/${STATE_REPO}`;
      const { STATE_TEMPLATE_FILES } = await import('../engine-bundle.js');
      const files = { ...STATE_TEMPLATE_FILES };
      const kdfText = await readText(c.token, full, 'kdf.json');
      let key;
      if (kdfText) {
        c.kdf = JSON.parse(kdfText);
        c.raw = await deriveRawKey(c.passphrase, c.kdf);
        key = await importAesKey(c.raw);
        const check = await readText(c.token, full, 'meta/check.enc');
        if (check) {
          try { await open(key, 'meta/check.enc', check); } catch { throw new Error('digest-state already uses a different passphrase. Enter that one, or delete the repo and start over.'); }
        } else files['meta/check.enc'] = JSON.stringify(await aesSeal(key, 'meta/check.enc', { ok: true }));
      } else {
        c.kdf = newKdfDoc();
        c.raw = await deriveRawKey(c.passphrase, c.kdf);
        key = await importAesKey(c.raw);
        files['kdf.json'] = JSON.stringify(c.kdf) + '\n';
        files['meta/check.enc'] = JSON.stringify(await aesSeal(key, 'meta/check.enc', { ok: true }));
      }
      const setText = await readText(c.token, full, 'settings.json.enc');
      let settings = null;
      if (setText) { try { settings = await open(key, 'settings.json.enc', setText); } catch { settings = null; } }
      settings = {
        v: 1, timezone: c.timezone, editionTime: '05:30', modes: { reddit: 'links' }, collectAck: { reddit: null },
        theme: 'auto', aiEnabled: false, aiProvider: 'gemini', monthlyCapUsd: 2, ...(settings || {}), updatedAt: new Date().toISOString(),
      };
      if (c.collect) {
        const on = c.collect === 'on';
        const at = new Date().toISOString();
        settings.modes = { ...(settings.modes || {}), reddit: on ? 'collect' : 'links' };
        settings.collectAck = { ...(settings.collectAck || {}), reddit: on ? at : null };
      }
      files['settings.json.enc'] = JSON.stringify(await aesSeal(key, 'settings.json.enc', settings));
      await commitFiles(c.token, full, files, 'init digest-state (from extension)');
      return kdfText ? 'existing passphrase verified' : 'new encryption key created';
    },
  },
  {
    id: 'secrets', label: 'Store Actions secrets (encrypted by GitHub)',
    run: async (c) => {
      const eng = `${c.owner}/${ENGINE_REPO}`;
      await setSecrets(c.token, eng, { STATE_TOKEN: c.stateToken, DIGEST_PASSPHRASE: c.passphrase });
      await setSecrets(c.token, `${c.owner}/${STATE_REPO}`, { ENGINE_DISPATCH_TOKEN: c.dispatchToken });
    },
  },
  {
    id: 'vars', label: 'Set repository variables',
    run: async (c) => {
      await setVariables(c.token, `${c.owner}/${ENGINE_REPO}`, {
        STATE_REPO: `${c.owner}/${STATE_REPO}`, TZ: c.timezone,
      });
      await setVariables(c.token, `${c.owner}/${STATE_REPO}`, { ENGINE_REPO: `${c.owner}/${ENGINE_REPO}` });
    },
  },
  {
    id: 'run', label: 'Start the first edition',
    run: async (c) => {
      const path = `/repos/${c.owner}/${ENGINE_REPO}/actions/workflows/${ENGINE_WORKFLOW}/dispatches`;
      for (let i = 0; ; i++) {
        try {
          await api(c.token, 'POST', path, { ref: c.branch || 'main', inputs: { reason: 'refresh' } });
          return 'first edition in ~3 min';
        } catch (e) {
          // A just-pushed workflow can take a few seconds to register.
          if (!(e instanceof GitHubError) || (e.status !== 404 && e.status !== 422) || i >= 5) throw e;
          await sleep(4000);
        }
      }
    },
  },
];

/** @param {string} p 0..4 rough strength */
export function passStrength(p) {
  let s = 0;
  if (p.length >= 12) s++;
  if (p.length >= 16) s++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) s++;
  if (/\d/.test(p) && /[^A-Za-z0-9]/.test(p)) s++;
  if (/\s/.test(p.trim()) && p.length >= 20) s = Math.max(s, 3);
  return Math.min(4, s);
}
