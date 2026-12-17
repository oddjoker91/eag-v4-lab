import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createTopicServer, groupTopics, validateReply } from "./server.mjs";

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
