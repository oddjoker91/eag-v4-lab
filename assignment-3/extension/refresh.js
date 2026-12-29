// Checks chosen sources from this browser, so it costs no GitHub minutes. Runs only when you press ↻.
import { fetchSource } from "./fetchers.js";
import { mergePosts, trimPosts } from "./posts.js";
import { originOf } from "./sources.js";

const { local } = chrome.storage;
// Reddit and X are never read, and a site that keeps refusing is left alone.
export const canCheck = source => !source.linksOnly && !(source.paused && !(source.resumeAt > source.paused));

// Call straight from a click, because Chrome only asks for site permission while the click counts.
export async function refresh(sources, builtAt) {
  const wanted = sources.filter(canCheck);
  const origins = [...new Set(wanted.filter(source => source.type === "web").map(source => originOf(source.url)))];
  if (origins.length) await chrome.permissions.request({ origins }).catch(() => false);
  const now = Date.now();
  const results = {};
  const skipped = [];
  let added = 0;
  await Promise.all(wanted.map(async source => {
    if (source.type === "web" && !await chrome.permissions.contains({ origins: [originOf(source.url)] })) { skipped.push(source.title); return; }
    try {
      const { posts, update } = await fetchSource(source);
      const known = new Set(source.posts.map(post => post.id));
      const merged = trimPosts(mergePosts(source.at ? source.posts : null, posts, now), now);
      if (source.at) added += merged.filter(post => post.seen === now && !known.has(post.id) && (post.at ?? 0) > now - 168 * 3600_000).length;
      results[source.id] = { tried: now, at: now, posts: merged, title: update?.title, links: update?.links ?? source.links };
    } catch (error) { results[source.id] = { tried: now, error: error.message }; }
  }));
  await navigator.locks.request("fresh", async () => {
    const { fresh = {} } = await local.get("fresh");
    const next = Object.fromEntries(Object.entries(fresh).filter(([, entry]) => entry.tried > (builtAt ?? 0)));
    for (const [id, entry] of Object.entries(results)) next[id] = entry.error ? { ...next[id], ...entry } : entry;
    await local.set({ fresh: next });
  });
  return { added, skipped };
}
