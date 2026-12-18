import assert from "node:assert/strict";
import { test } from "node:test";
import { providers, streamTopics } from "./extension/providers.mjs";

const fixtures = {
  openai: {
    host: "api.openai.com",
    header: "Authorization",
    schema: body => body.text.format.schema,
    event: text => ({ type: "response.output_text.delta", delta: text }),
  },
  gemini: {
    host: "generativelanguage.googleapis.com",
    header: "x-goog-api-key",
    schema: body => body.generationConfig.responseJsonSchema,
    event: text => ({ candidates: [{ content: { parts: [{ text }, { text: "hidden", thought: true }] } }] }),
  },
  claude: {
    host: "api.anthropic.com",
    header: "x-api-key",
    schema: body => body.output_config.format.schema,
    event: text => ({ type: "content_block_delta", delta: { type: "text_delta", text } }),
  },
};

for (const [provider, fixture] of Object.entries(fixtures)) {
  test(provider + " requests structured output and forwards streamed text", async t => {
    const chunks = ['{"topics":', '[]}'];
    const encoder = new TextEncoder();
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(new URL(url).host, fixture.host);
      assert.match(options.headers[fixture.header], /test-key$/);
      assert.equal(options.redirect, "error");
      const request = JSON.parse(options.body);
      assert.deepEqual(fixture.schema(request).required, ["topics"]);
      if (provider === "gemini") assert.match(url, new RegExp(providers.gemini.model));
      else assert.equal(request.model, providers[provider].model);
      const wire = chunks.map(chunk => "data: " + JSON.stringify(fixture.event(chunk)) + "\r\n\r\n").join("");
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(wire.slice(0, 11)));
          controller.enqueue(encoder.encode(wire.slice(11)));
          controller.close();
        },
      }));
    });
    const result = [];
    for await (const chunk of streamTopics(provider, "test-key", "Group these titles")) result.push(chunk);
    assert.deepEqual(result, chunks);
  });
}

test("finishes at the provider's completion event even if the connection stays open", async t => {
  const encoder = new TextEncoder();
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const event of [
        { type: "response.output_text.delta", delta: '{"topics":[]}' },
        { type: "response.completed" },
        { type: "response.output_text.delta", delta: "trailing data" },
      ]) controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
      // Deliberately leave the underlying connection open.
    },
    cancel() { cancelled = true; },
  })));
  const chunks = [];
  for await (const text of streamTopics("openai", "test-key", "Group these titles", AbortSignal.timeout(100))) {
    assert.notEqual(text, "trailing data");
    chunks.push(text);
  }
  assert.deepEqual(chunks, ['{"topics":[]}']);
  assert.equal(cancelled, true);
});

test("Gemini benchmark model override uses the same streaming API and low thinking", async t => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /gemini-4-hydrogen:streamGenerateContent\?alt=sse$/);
    assert.equal(options.headers["x-goog-api-key"], "fixture-key");
    const request = JSON.parse(options.body);
    assert.equal(request.generationConfig.thinkingConfig.thinkingLevel, "LOW");
    return new Response('data: {"candidates":[{"content":{"parts":[{"text":"{}"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":2}}\n\n');
  });
  const chunks = [];
  const usage = [];
  for await (const text of streamTopics("gemini", "fixture-key", "Search", undefined, "gemini-4-hydrogen",
    undefined, event => usage.push(event.usageMetadata), { thinkingLevel: "LOW" })) chunks.push(text);
  assert.deepEqual(chunks, ["{}"]);
  assert.deepEqual(usage, [{ promptTokenCount: 8, candidatesTokenCount: 2 }]);
});
