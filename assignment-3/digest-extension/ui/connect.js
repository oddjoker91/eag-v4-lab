// "Connect to GitHub" one-click setup UI: device code → passphrase → progress checklist.
import { h, openTab, put } from './dom.js';
import { ENGINE_REPO, STATE_REPO } from '../lib/config.js';
import { STEPS, checkRepos, existingSetup, getLogin, joinExisting, installUrl, newRepoUrl, passStrength, pollDeviceFlow, startDeviceFlow } from '../lib/setup.js';
import { saveConnected } from '../lib/store.js';

export const TOKEN_NOTE = 'The browser signs in separately from the two GitHub Actions workflow tokens.';

export function workflowTokenInputs(engine = ENGINE_REPO, state = STATE_REPO) {
  const stateToken = h('input', { class: 'in', type: 'password', attrs: { autocomplete: 'off', 'aria-label': `${state} workflow token` } });
  const dispatchToken = h('input', { class: 'in', type: 'password', attrs: { autocomplete: 'off', 'aria-label': `${engine} workflow token` } });
  return {
    node: h('div', null,
      h('p', { class: 'm', text: 'Create two fine-grained GitHub tokens. Give each Contents read/write on only the named repository.' }),
      h('label', null, `${state} workflow token`, stateToken),
      h('label', null, `${engine} workflow token`, dispatchToken)),
    values: () => ({ stateToken: stateToken.value.trim(), dispatchToken: dispatchToken.value.trim() }),
  };
}

/**
 * Device Flow block. Calls onToken(token) on success.
 * @param {(token:string)=>void|Promise<void>} onToken @param {string} [label]
 * @returns {HTMLElement}
 */
export function deviceFlowBox(onToken, label = 'Connect to GitHub') {
  const box = h('div');
  const signal = { cancelled: false };
  const begin = async () => {
    signal.cancelled = false;
    put(box, h('p', { class: 'm', text: 'Contacting GitHub…' }));
    try {
      const dc = await startDeviceFlow();
      const copy = h('button', { class: 'btn sm ghost', text: 'Copy', onclick: async () => { await navigator.clipboard.writeText(dc.user_code); copy.textContent = 'Copied ✓'; } });
      put(box,
        h('p', { class: 'm', text: '1. Copy this code. 2. Open GitHub, paste it and click Authorize.' }),
        h('div', { class: 'code', text: dc.user_code }),
        h('div', { class: 'actions center' }, copy,
          h('button', { class: 'btn sm', text: 'Open GitHub', onclick: () => openTab(dc.verification_uri || 'https://github.com/login/device') })),
        h('p', { class: 'm center', text: 'Waiting for you to authorize…' }),
        h('button', { class: 'link', text: 'Cancel', onclick: () => { signal.cancelled = true; idle(); } }));
      const token = await pollDeviceFlow(dc, signal);
      put(box, h('p', { class: 'ok', text: 'Connected ✓' }));
      await onToken(token);
    } catch (e) {
      if (signal.cancelled) return;
      put(box, h('div', { class: 'banner err', text: String(e?.message || e) }), h('button', { class: 'btn', text: 'Try again', onclick: begin }));
    }
  };
  const idle = () => put(box, h('button', { class: 'btn', text: label, onclick: begin }));
  idle();
  return box;
}

/**
 * Full first-run flow.
 * @param {(...nodes:Node[])=>void} mount @param {(title:string)=>Node} header
 * @param {{onDone:()=>void, onAdvanced:()=>void}} cb
 */
export function renderConnect(mount, header, cb) {
  const screen = (title, ...kids) => mount(header(title), h('main', { class: 'main' }, ...kids));
  screen('Set up Digest',
    h('p', { text: 'Digest builds a daily summary of the sources you follow. It runs for free in two private repos on your GitHub account.' }),
    h('p', { class: 'm', text: 'Sign in with the Digest GitHub app, create two empty private repos, then Digest uploads the engine and uses separate workflow tokens to build editions.' }),
    deviceFlowBox((token) => repoScreen(screen, token, cb)),
    h('p', { class: 'm', text: TOKEN_NOTE }),
    h('button', { class: 'link', text: 'Advanced: I already have repos', onclick: cb.onAdvanced }));
}

async function repoScreen(screen, token, cb) {
  let owner;
  try { owner = await getLogin(token); } catch (e) {
    screen('Set up Digest', h('div', { class: 'banner err', text: String(e?.message || e) }), h('button', { class: 'btn', text: 'Try again', onclick: () => repoScreen(screen, token, cb) }));
    return;
  }
  // Already set up on another computer: only the passphrase is needed.
  const existing = await existingSetup(token, owner);
  if (existing) {
    try {
      await checkRepos(token, owner);
      welcomeBack(screen, token, owner, existing, cb);
      return;
    } catch { /* Show the repository picker so the user can correct access. */ }
  }
  const msg = h('div');
  const next = h('button', { class: 'btn', text: 'Re-check', onclick: async () => {
    put(msg, h('p', { class: 'm', text: 'Checking…' }));
    try {
      await checkRepos(token, owner);
      const ex = await existingSetup(token, owner);
      if (ex) welcomeBack(screen, token, owner, ex, cb);
      else askDetails(screen, token, owner, cb);
    } catch (e) { put(msg, h('div', { class: 'banner err', text: String(e?.message || e) })); next.textContent = 'Re-check'; }
  } });
  next.textContent = 'Check';
  const openInstall = () => { try { openTab(installUrl()); } catch (e) { put(msg, h('div', { class: 'banner err', text: String(e?.message || e) })); } };
  screen('Set up Digest',
    h('p', { class: 'm', text: `Signed in as ${owner}.` }),
    h('div', { class: 'lab', text: '1. CREATE TWO PRIVATE REPOS' }),
    h('p', { class: 'm', text: 'Keep them Private and empty (no README needed). Skip any that already exist.' }),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', text: 'Create digest-engine', onclick: () => openTab(newRepoUrl(owner, ENGINE_REPO)) }),
      h('button', { class: 'btn ghost', text: 'Create digest-state', onclick: () => openTab(newRepoUrl(owner, STATE_REPO)) })),
    h('div', { class: 'lab', text: '2. GIVE THE APP ACCESS' }),
    h('p', { class: 'm', text: 'Choose "Only select repositories" and pick exactly digest-engine and digest-state.' }),
    h('button', { class: 'btn ghost', text: 'Install Digest app on these 2 repos', onclick: openInstall }),
    h('div', { class: 'lab', text: '3. CHECK' }),
    next, msg,
    h('p', { class: 'm', text: TOKEN_NOTE }));
}

/** Second computer: repos, secrets and engine already exist. Ask only for the passphrase. */
function welcomeBack(screen, token, owner, existing, cb) {
  const pass = h('input', { class: 'in', type: 'password', placeholder: 'Passphrase', autocomplete: 'current-password', attrs: { 'aria-label': 'Passphrase' } });
  const msg = h('div', { class: 'm' });
  const btn = h('button', { class: 'btn', text: 'Unlock' });
  const go = async () => {
    if (!pass.value) return;
    btn.disabled = true; msg.textContent = 'Checking…'; msg.className = 'm';
    try {
      const { kdf, raw } = await joinExisting(existing, pass.value);
      await saveConnected({ pairing: { owner, repo: STATE_REPO, engine: ENGINE_REPO }, kdf, raw, token });
      pass.value = '';
      cb.onDone();
    } catch (e) {
      msg.textContent = String(e?.message || e); msg.className = 'err';
      btn.disabled = false; pass.select();
    }
  };
  btn.onclick = go;
  pass.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  screen('Welcome back',
    h('p', { text: `Signed in as ${owner}. Digest is already set up on your GitHub account.` }),
    h('p', { class: 'm', text: 'Enter the passphrase you chose on your other computer. Your existing repositories and settings will be used.' }),
    pass, btn, msg,
    h('p', { class: 'm', text: TOKEN_NOTE }));
  pass.focus();
}

function askDetails(screen, token, owner, cb) {
  const workflowTokens = workflowTokenInputs();
  const pass = h('input', { class: 'in', type: 'password', placeholder: 'Passphrase (12+ characters)', autocomplete: 'new-password' });
  const pass2 = h('input', { class: 'in', type: 'password', placeholder: 'Repeat passphrase', autocomplete: 'new-password' });
  const meter = h('div', { class: 'm' });
  const levels = ['Too short', 'Weak', 'OK', 'Good', 'Strong'];
  pass.addEventListener('input', () => {
    const s = pass.value.length < 12 ? 0 : Math.max(1, passStrength(pass.value));
    meter.textContent = pass.value ? `Strength: ${levels[s]}` : '';
    meter.className = s >= 3 ? 'ok' : s >= 2 ? 'm' : 'warn';
  });
  const msg = h('div', { class: 'm' });
  const collectOk = h('input', { type: 'checkbox', checked: false });
  const go = () => {
    if (pass.value.length < 12) { msg.textContent = 'Use a passphrase of at least 12 characters.'; return; }
    if (pass.value !== pass2.value) { msg.textContent = 'Passphrases do not match.'; return; }
    const ctx = {
      token, owner, passphrase: pass.value, ...workflowTokens.values(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    };
    if (!collectOk.checked) { runSteps(screen, ctx, cb); return; }
    // Must be called inside the click: asks for Reddit access for Collect.
    chrome.permissions.request({ origins: ['https://www.reddit.com/*'] })
      .catch(() => false)
      .then((granted) => {
        ctx.collect = granted ? 'on' : 'declined';
        if (!granted) chrome.storage.local.get('collectChoice').then(({ collectChoice = {} }) => chrome.storage.local.set({ collectChoice: { ...collectChoice, reddit: 'links' } }));
        runSteps(screen, ctx, cb);
      });
  };
  screen('Set up Digest',
    h('div', { class: 'lab', text: 'PASSPHRASE' }),
    h('p', { class: 'm', text: 'Encrypts everything in digest-state. You need it on every device. It can\'t be recovered: if you forget it, your data is lost.' }),
    pass, pass2, meter, workflowTokens.node,
    h('div', { class: 'lab', text: 'REDDIT COLLECT' }),
    h('p', { class: 'm', text: 'Collect reads new posts from the subreddits you follow, using your own logged-in browser, so they appear in your digest. Only reads, one background tab, at most every few hours.' }),
    h('p', { class: 'warn', text: "Risk: this is against Reddit's Responsible Builder Policy (approval required). Possible account suspension." }),
    h('label', { class: 'ack' }, collectOk, h('span', { text: 'I understand the risk and want Collect for Reddit. (Leave unticked to decide later.)' })),
    h('button', { class: 'btn', text: 'Set up', onclick: go }), msg);
  pass.focus();
}

function runSteps(screen, ctx, cb) {
  const state = STEPS.map(() => ({ status: 'todo', note: '' }));
  const list = h('div');
  const footer = h('div');
  const icon = { todo: '○', run: '⟳', ok: '✓', fail: '✗' };
  const draw = () => put(list, ...STEPS.map((s, i) => h('div', { class: 'step ' + state[i].status },
    h('span', { class: 'si', text: icon[state[i].status] }),
    h('span', { class: 'f1' }, h('div', { text: s.label }), state[i].note ? h('div', { class: state[i].status === 'fail' ? 'err' : 'm', text: state[i].note }) : null),
    state[i].status === 'fail' ? h('button', { class: 'btn sm', text: 'Retry', onclick: () => run(i) }) : null)));
  const run = async (from) => {
    put(footer);
    for (let i = from; i < STEPS.length; i++) {
      state[i] = { status: 'run', note: '' }; draw();
      try {
        state[i] = { status: 'ok', note: (await STEPS[i].run(ctx)) || '' };
      } catch (e) {
        state[i] = { status: 'fail', note: String(e?.message || e) };
        for (let j = i + 1; j < STEPS.length; j++) state[j] = { status: 'todo', note: '' };
        draw();
        return;
      }
      draw();
    }
    await saveConnected({ pairing: { owner: ctx.owner, repo: STATE_REPO, engine: ENGINE_REPO }, kdf: ctx.kdf, raw: ctx.raw, token: ctx.token });
    ctx.passphrase = '';
    put(footer,
      h('p', { class: 'ok', text: 'All set. Your first edition will be ready in ~3 min.' }),
      ctx.collect === 'declined' ? h('p', { class: 'warn', text: 'Site permission declined: Reddit uses Links only. You can switch in Settings.' }) : null,
      h('button', { class: 'btn', text: 'Open Digest', onclick: cb.onDone }));
  };
  screen('Setting up…', list, h('p', { class: 'm', text: TOKEN_NOTE }), footer);
  draw();
  run(0);
}
