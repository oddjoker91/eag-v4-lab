// Read-only page readers. Each function is injected with chrome.scripting.executeScript({func}),
// so it must be fully self-contained. They never click, type, or submit anything.
// Return type: {kind:'reddit', status:'ok'|'login'|'challenge'|'ratelimit'|'layout'|'empty', posts:Array}

export async function extractRedditDom() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20; i++) {
    if (document.querySelector('shreddit-post')) break;
    await sleep(500);
  }
  const t = (document.body?.innerText || '').slice(0, 5000).toLowerCase();
  const els = [...document.querySelectorAll('shreddit-post')].slice(0, 30);
  if (!els.length) {
    if (t.includes('whoa there') || t.includes('too many requests')) return { kind: 'reddit', status: 'ratelimit', posts: [] };
    if (t.includes('prove your humanity') || document.querySelector('iframe[src*="captcha"]')) return { kind: 'reddit', status: 'challenge', posts: [] };
    if (/\/login/.test(location.pathname)) return { kind: 'reddit', status: 'login', posts: [] };
    return { kind: 'reddit', status: 'layout', posts: [] };
  }
  const posts = els.map((p) => {
    const permalink = p.getAttribute('permalink') || '';
    const id = (p.getAttribute('id') || '').replace(/^t3_/, '');
    const title = p.getAttribute('post-title') || '';
    const body = p.querySelector('[slot="text-body"]')?.innerText || '';
    return {
      externalId: id,
      url: new URL(permalink, 'https://www.reddit.com').href,
      author: p.getAttribute('author') || '',
      text: (title + (body ? '\n\n' + body : '')).slice(0, 2000),
      publishedAt: p.getAttribute('created-timestamp') || null,
    };
  }).filter((p) => p.externalId && p.url);
  return { kind: 'reddit', status: posts.length ? 'ok' : 'empty', posts };
}
