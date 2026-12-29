// Passive capture (content script on Reddit, registered only after the user's Collect OK and permission).
// Reads posts already rendered on the page the user is viewing, keeps those from followed sources, and hands them
// to the extension. Read-only: no scrolling, clicking or typing.
(() => {
  if (window.__digestPassive) return;
  window.__digestPassive = true;
  const parse = globalThis.__digestParse;
  if (!parse) return;
  if (!/(^|\.)reddit\.com$/.test(location.hostname)) return;
  const platform = 'reddit';
  const seen = new Set();
  let targets = null;
  let timer = 0;
  let asked = 0;

  async function loadTargets() {
    asked = Date.now();
    try {
      const r = await chrome.runtime.sendMessage({ type: 'passiveTargets', platform });
      targets = r && r.ok ? r.result : null;
    } catch { targets = null; }
  }

  async function scan() {
    if (document.visibilityState !== 'visible') return;
    if (!targets && Date.now() - asked > 10 * 60 * 1000) await loadTargets();
    if (!targets) return;
    const posts = parse.parseReddit(document);
    const batch = parse.matchTargets(posts.filter((p) => !seen.has(p.externalId)), targets);
    batch.forEach((p) => seen.add(p.externalId));
    if (batch.length) chrome.runtime.sendMessage({ type: 'passiveCapture', platform, posts: batch }).catch(() => {});
  }

  const schedule = () => { clearTimeout(timer); timer = setTimeout(scan, 3000); };
  loadTargets().then(() => {
    scan();
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', schedule);
  });
})();
