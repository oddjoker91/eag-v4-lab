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
