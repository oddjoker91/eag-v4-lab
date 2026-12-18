import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createTopicServer, groupTopics, validateReply } from "./server.mjs";
import { matchTopic, searchCacheKey, semanticCandidates, topicCacheKey, validTopic } from "./extension/topic-engine.mjs";

const videos = [
  { id: 1, title: "Build a FastAPI endpoint" },
  { id: 2, title: "Tools for Python developers" },
];
const topic = { label: "Python", videoIds: [1, 2] };
const good = JSON.stringify({ topics: [topic] });

test("validates topic limits, unique memberships, and the candidate list", () => {
  assert.deepEqual(validateReply(good, videos), [topic]);
  assert.deepEqual(validateReply('{"topics":[]}', videos), []);
  assert.throws(() => validateReply(JSON.stringify({ topics: [{ ...topic, videoIds: [1, 3] }] }), videos));
  assert.throws(() => validateReply(JSON.stringify({ topics: [topic, { ...topic, label: "Other" }] }), videos));
  assert.throws(() => validateReply(JSON.stringify({ topics: Array(4).fill(topic) }), videos));
});

test("streams through the HTTP relay and retries once with the validation error", async t => {
  const prompts = [];
  const server = createTopicServer(async function* (prompt) {
    prompts.push(prompt);
    if (prompts.length === 1) {
      yield '{"topics":';
      return;
    }
    yield good.slice(0, 24);
    yield good.slice(24);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/topics";
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Subscription-Topics": "1" },
    body: JSON.stringify(videos),
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ["chunk", "retry", "chunk", "chunk", "result"]);
  assert.deepEqual(events.at(-1).topics, [topic]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /The reply must be a complete JSON object/);
});

test("stops after the second invalid response", async () => {
  const events = [];
  await groupTopics(videos, async function* () { yield "invalid"; }, event => events.push(event));
  assert.deepEqual(events.map(event => event.type), ["chunk", "retry", "chunk", "error"]);
});

test("chosen topics send all candidate titles to the model and retry invalid IDs", async () => {
  const prompts = [];
  const events = [];
  const feed = [{ id: 1, title: "Deploying workloads with Helm" }, { id: 2, title: "Acoustic guitar basics" }];
  await matchTopic("Kubernetes", feed, async function* (prompt) {
    prompts.push(prompt);
    yield prompts.length === 1 ? '{"videoIds":[99]}' : '{"videoIds":[1]}';
  }, event => events.push(event));
  assert.match(prompts[0], /Deploying workloads with Helm/);
  assert.match(prompts[0], /Acoustic guitar basics/);
  assert.match(prompts[1], /Use only supplied integer IDs/);
  assert.deepEqual(events.map(event => event.type), ["retry", "match", "result"]);
  assert.deepEqual(events.at(-1).topics, [{ label: "Kubernetes", videoIds: [1] }]);
});

test("chosen topics accept an empty reply and have their own cache keys", async () => {
  const events = [];
  await matchTopic("Travel", videos, async function* () { yield '{"videoIds":[]}'; }, event => events.push(event));
  assert.deepEqual(events.at(-1), { type: "result", topics: [] });
  const automaticKey = await topicCacheKey("openai", "model", videos);
  assert.notEqual(automaticKey, await topicCacheKey("openai", "model", videos, "Travel"));
});

test("search emits each card only after its full ID arrives", async () => {
  const received = [];
  const feed = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, title: "Video " + (i + 1) }));
  await matchTopic("Travel", feed, async function* () {
    yield '{"videoIds":[1';
    assert.deepEqual(received, []);
    yield '2,';
    assert.deepEqual(received, [{ type: "match", id: 12 }]);
    yield '1]}';
    assert.deepEqual(received.map(event => event.id), [12, 1]);
  }, event => received.push(event));
  assert.deepEqual(received.at(-1).topics, [{ label: "Travel", videoIds: [12, 1] }]);
});

test("repeated search keys ignore case and extra spaces but remain separate by account", async () => {
  const cached = await searchCacheKey("account-a", "Local  Compute");
  assert.equal(cached, await searchCacheKey("account-a", " local compute "));
  assert.notEqual(cached, await searchCacheKey("account-b", "local compute"));
  assert.notEqual(cached, await searchCacheKey("account-a", "compute"));
});

test("semantic searches send feed metadata and accept full natural-language requests", async () => {
  const query = "Show me a short beginner-friendly guide to deploying apps across a cluster";
  const feed = semanticCandidates(videos, [
    { channel: "Dev Desk", duration: "9:20", snippet: "Learn how Helm packages Kubernetes workloads." },
    { duration: "1:20:10", snippet: "x".repeat(300) },
  ]);
  assert.equal(validTopic(query), true);
  assert.equal(feed[0].durationSeconds, 560);
  assert.equal(feed[1].durationSeconds, 4810);
  assert.equal(feed[1].snippet.length, 240);
  await matchTopic(query, feed, async function* (prompt) {
    const payload = JSON.parse(prompt.split("\n").at(-1));
    assert.equal(payload.topic, query);
    assert.deepEqual(payload.videos, feed);
    assert.match(prompt, /synonyms, acronyms, paraphrases/);
    yield '{"videoIds":[1]}';
  }, () => {});
});
