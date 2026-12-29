// Turns the source list and the last run's work into a new edition. No files or git here.
import { createHash } from "node:crypto";
import { BUSY, buildPrompt, buildToday, checkSummary, mergePosts, newest, trimPosts, within } from "../extension/posts.js";
import { fetchSource } from "../extension/fetchers.js";
import { ask as askProvider, providers } from "./ai.js";
import { fetchXApi, month } from "./xapi.js";

export const HOURS = 24;
const CALLS_PER_MONTH = 1500; // Hard limit in code: nothing in digest-state can raise it.
const REFUSED = [401, 403, 429, 451];
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { while (queue.length) await work(queue.shift()); }));
}

export function validSources(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(source => typeof source?.id === "string" && source.id.length < 600 && typeof source.url === "string" &&
    /^https:\/\//.test(source.url) && ["web", "youtube", "reddit", "x"].includes(source.type)).slice(0, 300);
}

export async function build({ sources, work, config, now, fetchOne = fetchSource, ask = askProvider }) {
  const feeds = {};
  const summaries = {};
  const usage = work.usage?.month === month(now) ? { ...work.usage } : { month: month(now), calls: 0, xPosts: 0 };
  const linksOnly = source => source.linkOnly || source.type === "reddit" || (source.type === "x" && !config.xToken);
  let xTurn = Promise.resolve();

  async function readX(source) {
    const room = config.xLimit - usage.xPosts;
    const result = room > 0 ? await fetchXApi(source, config.xToken, room) : { full: true };
    if (result.full) throw new Error("The monthly X limit is reached.");
    usage.xPosts += result.billed;
    return result;
  }

  await pool(sources, 6, async source => {
    const old = work.feeds?.[source.id] ?? {};
    if (linksOnly(source)) { feeds[source.id] = { posts: [] }; return; }
    // Three refusals in a row pause a site until you press "Try again". It is never fetched another way.
    if (old.paused && !(source.resumeAt > old.paused)) { feeds[source.id] = old; return; }
    try {
      const full = { ...source, ...old.meta };
      let result;
      if (source.type === "x") {
        const turn = xTurn.then(() => readX(full));
        xTurn = turn.catch(() => {});
        result = await turn;
      } else result = await fetchOne(full);
      feeds[source.id] = { posts: mergePosts(old.posts, result.posts, now), meta: { ...old.meta, ...result.update }, at: now };
    } catch (error) {
      const refusals = REFUSED.includes(error.status) ? (old.paused ? 0 : old.refusals ?? 0) + 1 : 0;
      feeds[source.id] = { ...old, paused: refusals >= 3 ? now : undefined, refusals, error: error.message };
    }
  });

  const recent = source => within(feeds[source.id].posts ?? [], HOURS, now);
  const titleOf = source => feeds[source.id].meta?.title ?? source.title;
  let aiError = null;

  let stopped = null;
  async function summarise(prompt) {
    for (let attempt = 0; ; attempt++) {
      if (stopped) throw stopped;
      if (usage.calls >= CALLS_PER_MONTH) throw new Error("The monthly AI limit is reached, so only headlines are shown.");
      usage.calls++;
      try { return checkSummary(await ask({ provider: config.provider, keys: { [config.provider]: config.aiKey } }, prompt.text), prompt.used); }
      catch (error) {
        const limited = /quota/.test(error.message);
        // Free keys allow only a few requests a minute, so wait. If that doesn't help, stop asking for this run.
        if (/API key/.test(error.message) || (limited && attempt === 2)) { stopped = error; throw error; }
        if (!limited && attempt) throw error;
        if (limited) await new Promise(resolve => setTimeout(resolve, config.wait ?? 35_000));
      }
    }
  }

  let today = null;
  if (config.aiKey) {
    const limit = providers[config.provider].limit;
    // A group gets one summary for all its links. A link's own focus waits until it leaves the group.
    const units = [
      ...sources.filter(source => !source.group).map(source => ({ id: source.id, title: titleOf(source), focus: source.focus, posts: recent(source) })),
      ...[...new Set(sources.map(source => source.group).filter(Boolean))].map(name => ({ name, members: sources.filter(source => source.group === name) })).map(({ name, members }) => ({
        id: "group:" + name, title: name, focus: members.find(source => source.groupFocus)?.groupFocus,
        posts: members.flatMap(source => recent(source).map(post => ({ ...post, from: titleOf(source) }))).sort(newest),
      })),
    ];
    await pool(units.filter(unit => unit.posts.length), 4, async ({ id, title, focus, posts }) => {
      const key = digest([config.provider, focus, posts.map(post => post.id).sort()]);
      const saved = work.summaries?.[id];
      if (saved?.key === key) { summaries[id] = saved; return; }
      try {
        const prompt = buildPrompt(title, posts, limit, focus);
        summaries[id] = { ...await summarise(prompt), key, at: now, used: prompt.used.length, total: posts.length, busy: posts.length > BUSY };
      } catch (error) { aiError = error.message; }
    });
    const groups = sources.map(source => ({
      source: { title: titleOf(source) }, posts: recent(source),
      cited: summaries[source.group ? "group:" + source.group : source.id]?.points.flatMap(point => point.posts.map(post => post.url)),
    })).filter(group => group.posts.length);
    if (groups.length > 1) {
      const key = digest([config.provider, groups.map(({ source, posts }) => [source.title, posts.map(post => post.id).sort()])]);
      if (work.today?.key === key) today = work.today;
      else {
        try { today = { ...await summarise(buildToday(groups, limit)), key, at: now, sources: groups.length }; }
        catch (error) { aiError = error.message; }
      }
    }
  }

  const edition = {
    version: 1, builtAt: now, hours: HOURS, today, aiError, ai: Boolean(config.aiKey), xApi: Boolean(config.xToken), usage,
    added: work.builtAt ? sources.filter(source => source.addedAt > work.builtAt).map(source => source.id) : [],
    groups: Object.entries(summaries).filter(([id]) => id.startsWith("group:")).map(([id, summary]) => ({ name: id.slice(6), summary })),
    sources: sources.map(source => {
      const feed = feeds[source.id];
      return {
        id: source.id, title: titleOf(source), at: feed.at, error: feed.error, paused: feed.paused, linksOnly: linksOnly(source), links: feed.meta?.links,
        posts: trimPosts(feed.posts ?? [], now),
        summary: summaries[source.id] ?? null,
      };
    }),
  };
  return { edition, work: { version: 1, builtAt: now, feeds, summaries, today, usage } };
}
