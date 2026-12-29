import test from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";
import { build, validSources } from "../engine/build.mjs";

const now = Date.parse("2026-12-24T06:00:00Z");
const DAY = 86400_000;
const web = (id, extra) => ({ id, type: "web", title: id, url: `https://${id}.com/`, addedAt: 1, ...extra });
const posts = (count, tag = "p", at = now - 1000) => Array.from({ length: count }, (_, i) => ({ id: tag + i, url: `https://a.com/${tag}${i}`, title: `Story ${tag}${i}`, text: "x".repeat(400), author: "", at: at - i }));
const reply = JSON.stringify({ overview: "Short.", points: [{ point: "A thing happened.", posts: [1] }] });
const config = { provider: "gemini", aiKey: "k", xLimit: 100, wait: 0 };
const refuse = status => async () => { throw Object.assign(new Error("no"), { status }); };

test("summaries are made once and reused until posts change", async () => {
  let calls = 0;
  const ask = async () => { calls++; return reply; };
  const run = (work, count, time = now) => build({ sources: [web("a"), web("b")], work, now: time, config, ask, fetchOne: async source => ({ posts: posts(count, source.id) }) });
  const first = await run({}, 2);
  assert.equal(calls, 3);
  assert.equal(first.edition.today.sources, 2);
  const second = await run(first.work, 2, now + 1000);
  assert.equal(calls, 3);
  assert.equal(second.edition.sources[0].summary.overview, "Short.");
  await run(second.work, 3, now + 2000);
  assert.equal(calls, 6);
  assert.equal(first.edition.sources[0].posts[0].text.length, 160);
});
test("a busy source gets the general prompt", async () => {
  const prompts = [];
  const { edition } = await build({ sources: [web("a")], work: {}, now, config, ask: async (_, text) => { prompts.push(text); return reply; }, fetchOne: async () => ({ posts: posts(80) }) });
  assert.match(prompts[0], /too many posts/);
  assert.equal(edition.sources[0].summary.busy, true);
});
test("three refusals pause a site until you say try again", async () => {
  let work = {}, calls = 0;
  const run = async (source, fetchOne = refuse(403)) => {
    const result = await build({ sources: [source], work, now: now + calls, config: {}, fetchOne: async full => { calls++; return fetchOne(full); } });
    work = result.work;
    return result.edition.sources[0];
  };
  for (let i = 0; i < 3; i++) assert.equal(Boolean((await run(web("a"))).paused), i === 2);
  await run(web("a"));
  assert.equal(calls, 3);
  const back = await run(web("a", { resumeAt: now + 100 }), async () => ({ posts: posts(1) }));
  assert.deepEqual([calls, back.paused, back.error, back.posts.length], [4, undefined, undefined, 1]);
});
test("other failures keep old posts and never pause", async () => {
  const ok = await build({ sources: [web("a")], work: {}, now, config: {}, fetchOne: async () => ({ posts: posts(2) }) });
  let work = ok.work;
  for (let i = 0; i < 5; i++) {
    const result = await build({ sources: [web("a")], work, now: now + i, config: {}, fetchOne: refuse(500) });
    work = result.work;
    assert.deepEqual([result.edition.sources[0].posts.length, result.edition.sources[0].paused, result.edition.sources[0].error], [2, undefined, "no"]);
  }
});
test("Reddit is always links only, and X is without a token", async () => {
  const sources = [{ ...web("r"), type: "reddit" }, { ...web("x"), type: "x" }];
  const { edition } = await build({ sources, work: {}, now, config, fetchOne: () => assert.fail("fetched"), ask: () => assert.fail("asked") });
  assert.deepEqual(edition.sources.map(source => [source.linksOnly, source.error]), [[true, undefined], [true, undefined]]);
});
test("no AI key means headlines only, a bad key stops asking", async () => {
  const fetchOne = async source => ({ posts: posts(1, source.id) });
  const none = await build({ sources: [web("a")], work: {}, now, config: { provider: "gemini" }, fetchOne, ask: () => assert.fail("asked") });
  assert.deepEqual([none.edition.ai, none.edition.aiError, none.edition.sources[0].posts.length], [false, null, 1]);
  let calls = 0;
  const bad = await build({ sources: Array.from({ length: 20 }, (_, i) => web("s" + i)), work: {}, now, config, fetchOne, ask: async () => { calls++; throw new Error("Gemini rejected the API key."); } });
  assert.match(bad.edition.aiError, /rejected/);
  assert.ok(calls <= 4, `asked ${calls} times`);
});
test("a per-minute limit is waited out", async () => {
  let calls = 0;
  const { edition } = await build({ sources: [web("a")], work: {}, now, config, fetchOne: async () => ({ posts: posts(1) }), ask: async () => { if (++calls < 3) throw new Error("Gemini reached its quota or rate limit."); return reply; } });
  assert.deepEqual([calls, edition.aiError, edition.sources[0].summary.overview], [3, null, "Short."]);
});
test("the monthly AI limit holds, and resets next month", async () => {
  const work = { usage: { month: "2026-12", calls: 1500, xPosts: 0 } };
  const run = time => build({ sources: [web("a")], work, now: time, config, ask: async () => reply, fetchOne: async () => ({ posts: posts(1, "p", time - 1000) }) });
  assert.match((await run(now)).edition.aiError, /monthly AI limit/);
  assert.equal((await run(now + 10 * DAY)).edition.usage.calls, 1);
});
test("the source list is checked, and new links are named", async () => {
  assert.equal(validSources([web("a"), { ...web("b"), url: "http://b.com" }, { ...web("c"), type: "evil" }, null]).length, 1);
  assert.deepEqual(validSources({}), []);
  const { edition } = await build({ sources: [web("a"), web("n", { addedAt: now - 5 })], work: { builtAt: now - 10 }, now, config: {}, fetchOne: async () => ({ posts: [] }) });
  assert.deepEqual(edition.added, ["n"]);
});
test("a group gets one summary, with its own focus and named sources", async () => {
  const prompts = [];
  const sources = [web("a", { group: "T3", groupFocus: "releases", focus: "ignored" }), web("b", { group: "T3" }), web("c"), { ...web("r"), type: "reddit", group: "T3" }];
  const run = work => build({ sources, work, now, config, fetchOne: async source => ({ posts: posts(2, source.id) }), ask: async (_, text) => { prompts.push(text); return reply; } });
  const { edition, work } = await run({});
  assert.equal(prompts.length, 3); // T3, c and Today.
  const prompt = prompts.find(text => /Source: T3/.test(text));
  assert.match(prompt, /releases/);
  assert.match(prompt, /\(a\)[^]*\(b\)/);
  assert.doesNotMatch(prompt, /ignored/);
  assert.deepEqual(edition.groups.map(group => [group.name, group.summary.points[0].posts[0].from]), [["T3", "a"]]);
  assert.deepEqual(edition.sources.map(source => Boolean(source.summary)), [false, false, true, false]);
  await run(work);
  assert.equal(prompts.length, 3);
});
test("saved posts and links kept as links are never fetched", async () => {
  const sources = validSources([web("a", { linkOnly: true }), { ...web("s"), type: "saved" }]);
  const { edition } = await build({ sources, work: {}, now, config, fetchOne: () => assert.fail("fetched"), ask: () => assert.fail("asked") });
  assert.deepEqual(edition.sources.map(source => [source.id, source.linksOnly]), [["a", true]]);
});
