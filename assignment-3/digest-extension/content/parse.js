// Synchronous, read-only parsers for Reddit pages the user is viewing (passive capture) and for tests.
// Classic script: defines globalThis.__digestParse. Never clicks, scrolls or types.
(() => {
  if (globalThis.__digestParse) return;

  /** Reddit's "2026-12-25T09:30:00.000000+0000" -> ISO, else null. */
  function isoOrNull(v) {
    if (!v) return null;
    const t = Date.parse(String(v).replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }

  /** @param {Document} doc */
  function parseReddit(doc) {
    const out = [];
    for (const p of [...doc.querySelectorAll('shreddit-post')].slice(0, 60)) {
      const id = (p.getAttribute('id') || '').replace(/^t3_/, '');
      const permalink = p.getAttribute('permalink') || '';
      if (!/^[A-Za-z0-9_]+$/.test(id) || !permalink.startsWith('/r/') && !permalink.startsWith('/user/')) continue;
      const title = p.getAttribute('post-title') || '';
      const bodyEl = p.querySelector('[slot="text-body"]');
      const body = ((bodyEl && bodyEl.textContent) || '').trim();
      out.push({
        externalId: id,
        url: 'https://www.reddit.com' + permalink,
        author: p.getAttribute('author') || '',
        subreddit: p.getAttribute('subreddit-prefixed-name') || '',
        text: (title + (body ? '\n\n' + body : '')).slice(0, 2000),
        publishedAt: isoOrNull(p.getAttribute('created-timestamp')),
      });
    }
    return out;
  }

  /**
   * Keep only posts from followed sources and tag them with the sourceId.
   * targets: lowercased key -> sourceId. Reddit keys = "r/sub" or "u/name".
   */
  function matchTargets(posts, targets) {
    const out = [];
    for (const p of posts) {
      const keys = [String(p.subreddit || '').toLowerCase(), 'u/' + String(p.author || '').toLowerCase()];
      const sid = keys.map((k) => targets && targets[k]).find(Boolean);
      if (sid) out.push({ ...p, sourceId: sid });
    }
    return out;
  }

  globalThis.__digestParse = { parseReddit, matchTargets };
})();
