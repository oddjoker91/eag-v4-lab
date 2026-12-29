import test from "node:test";
import assert from "node:assert/strict";
import { rss } from "./helpers.mjs";
import { checkSummary, detect, latest, mergePosts, mergeReads, unread, applyFresh, savable, postTitle } from "../extension/posts.js";
import { fetchSource, readLinks, readRss } from "../extension/fetchers.js";

const now = Date.parse("2026-12-24T06:00:00Z");
const post = (id, extra) => ({ id, url: "https://a.com/" + id, title: id, at: now - 1000, seen: 1, ...extra });

test("links are recognised", () => {
  assert.equal(detect("r/LocalLLaMA").type, "reddit");
  assert.equal(detect("twitter.com/OpenAI").url, "https://x.com/OpenAI");
  assert.equal(detect("youtube.com/@Name/videos").key, "youtube:@name");
  assert.equal(detect("http://example.com/a#b").url, "https://example.com/a");
  assert.equal(detect("new.nsf.gov").title, "new.nsf.gov");
  assert.throws(() => detect("youtube.com/feed/subscriptions"), /needs your login/);
  assert.throws(() => detect("javascript:alert(1)"));
});
test("read on either computer means read", () => {
  const merged = mergeReads([{ a: { before: 5, ids: ["x"] } }, null, { a: { before: 3, ids: ["y"] }, b: { before: 1, ids: [] } }]);
  assert.deepEqual(merged, { a: { before: 5, ids: ["x", "y"] }, b: { before: 1, ids: [] } });
  assert.deepEqual(unread([post("x", { seen: 9 }), post("z", { seen: 9 }), post("old", { seen: 4 })], merged.a, now).map(entry => entry.id), ["z"]);
});
test("the same story from two sources appears once", () => {
  const groups = [{ source: 1, posts: [post("s", { url: "https://a.com/s?utm_source=x" })] }, { source: 2, posts: [post("s", { url: "https://a.com/s#top" })] }];
  assert.equal(latest(groups, 24, now).length, 1);
});
test("feeds and link pages are read with jsdom", () => {
  const feed = readRss(rss(3), "https://a.com/");
  assert.equal(feed.title, "Feed");
  assert.equal(feed.posts[0].url, "https://a.com/post/0");
  assert.ok(feed.posts[0].at);
  assert.equal(readRss("<!doctype html><p>not a feed", "https://a.com/"), null);
  const page = new DOMParser().parseFromString(`<nav><a href="/news/menu-item">A long menu entry goes here</a></nav><a href="/news/first-story"><h3>A real story with a long title</h3></a><a href="https://b.com/news/x">Another site's long headline</a>`, "text/html");
  assert.deepEqual(readLinks(page, "https://a.com/").map(entry => entry.url), ["https://a.com/news/first-story"]);
});
test("undated posts are new only from the second read", () => {
  const first = mergePosts(undefined, [post("a", { at: null })], now);
  assert.equal(first[0].at, null);
  const second = mergePosts(first, [post("a", { at: null }), post("b", { at: null })], now + 1000);
  assert.deepEqual(unread(second, null, now + 1000).map(entry => entry.id), ["b"]);
});
test("unsupported figures and missing citations are dropped", () => {
  const used = [post("a", { title: "Raised 250 million" })];
  const raw = JSON.stringify({ overview: "ok", points: [{ point: "Raised 250 million", posts: [1] }, { point: "Raised 900 million", posts: [1] }, { point: "No source", posts: [7] }] });
  const { points, dropped } = checkSummary(raw, used);
  assert.deepEqual([points.length, dropped], [1, 2]);
});
test("YouTube uses the no-Shorts feed and falls back", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => { calls.push(url); return url.includes("UULF") ? new Response("", { status: 404 }) : new Response(rss(1)); });
  const { posts } = await fetchSource({ type: "youtube", channel: "UC" + "a".repeat(22), title: "c", url: "https://www.youtube.com/@c" });
  assert.equal(posts.length, 1);
  assert.match(calls[0], /playlist_id=UULFa{22}$/);
  assert.match(calls[1], /channel_id=UCa{22}$/);
});
test("Reddit and X are never fetched", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(""));
  for (const type of ["reddit", "x"]) assert.throws(() => fetchSource({ type, url: "https://x.com/a" }), /links only/);
  assert.equal(fetch.mock.callCount(), 0);
});
test("a browser refresh counts until GitHub builds a newer edition", () => {
  const post = (id, seen) => ({ id, seen, at: 1, url: "https://a.com/" + id, title: id });
  const source = { title: "A", at: 10, posts: [post("old", 5)] };
  const fresh = { tried: 20, at: 20, posts: [post("new", 20), post("old", 5)] };
  assert.deepEqual(applyFresh(source, fresh, 10).local, ["new"]);
  assert.equal(applyFresh(source, fresh, 30), source);
  assert.deepEqual([applyFresh(source, { tried: 20, error: "no" }, 10).posts.length, applyFresh(source, { tried: 20, error: "no" }, 10).error], [1, "no"]);
});
test("only single posts on X and Reddit can be saved", () => {
  assert.deepEqual(savable("https://twitter.com/karpathy/status/12/photo/1?s=20"), { site: "X", url: "https://x.com/karpathy/status/12" });
  assert.equal(savable("https://old.reddit.com/r/t3code/comments/abc/a_title/?x=1").url, "https://www.reddit.com/r/t3code/comments/abc/a_title/");
  for (const url of ["https://x.com/karpathy", "https://www.reddit.com/r/t3code/", "https://a.com/x/status/1", "", undefined]) assert.equal(savable(url), null);
  assert.equal(postTitle('(3) Theo on X: "hi" / X'), 'Theo on X: "hi"');
  assert.equal(postTitle("Good tip : r/t3code"), "Good tip");
});
