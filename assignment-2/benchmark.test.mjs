import test from "node:test";
import assert from "node:assert/strict";
import { benchmarkMarkdown, defaultBaseline, runBenchmark } from "./extension/benchmark.mjs";

test("scores both providers using the same fixed searches and includes retry cost", async () => {
  const prompts = { gemini: [], claude: [] };
  const results = [[3], [1], [5], [1, 2], []];
  async function* simulate(provider, key, prompt, signal, model, schema, observe) {
    assert.equal(key, "fixture-key");
    assert.deepEqual(schema.required, ["videoIds"]);
    prompts[provider].push(prompt);
    if (provider === "gemini") {
      observe({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 8, thoughtsTokenCount: 2 } });
      if (prompts.gemini.length === 1) {
        yield '{"videoIds":';
        return;
      }
    } else {
      observe({ message: { usage: { input_tokens: 100, output_tokens: 0 } } });
      observe({ usage: { output_tokens: 10 } });
    }
    const index = prompts[provider].length - (provider === "gemini" ? 2 : 1);
    yield JSON.stringify({ videoIds: results[index] });
  }
  const runs = await runBenchmark(defaultBaseline({ claude: "fixture-key" }), { gemini: "fixture-key", claude: "fixture-key" }, undefined, simulate);
  assert.equal(prompts.gemini[0], prompts.claude[0]);
  assert.match(prompts.gemini[1], /failed validation/);
  assert.deepEqual(prompts.gemini.slice(2), prompts.claude.slice(1));
  const report = benchmarkMarkdown(runs);
  assert.match(report, /gemini-3.5-flash-lite \| 5\/5 \| 4\/5 .*\$0\.000330/);
  assert.match(report, /claude-haiku-5-5 \| 5\/5 \| 5\/5 .*\$0\.000075/);
  assert.equal(runs[0].results[4].firstMatch, undefined);
});

test("runs Flash-Lite and Flash on the same Gemini key and task set", async () => {
  const calls = new Map();
  const results = [[3], [1], [5], [1, 2], []];
  async function* simulate(provider, key, prompt, signal, model, schema, observe) {
    assert.equal(provider, "gemini");
    assert.equal(key, "one-gemini-key");
    const prompts = calls.get(model) ?? [];
    calls.set(model, prompts);
    prompts.push(prompt);
    observe({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } });
    yield JSON.stringify({ videoIds: results[prompts.length - 1] });
  }
  const runs = await runBenchmark(defaultBaseline({ gemini: "one-gemini-key" }), { gemini: "one-gemini-key" }, undefined, simulate);
  assert.deepEqual(runs.map(run => run.model), ["gemini-3.5-flash-lite", "gemini-3.6-flash"]);
  assert.equal(calls.get(runs[0].model).length, 5);
  assert.deepEqual(calls.get(runs[0].model), calls.get(runs[1].model));
  assert.ok(runs[1].results[0].cost > runs[0].results[0].cost);
  const report = benchmarkMarkdown(runs);
  assert.match(report, /Search term \| Expected IDs \| gemini-3.5-flash-lite \| gemini-3.6-flash/);
  assert.ok(report.includes('| sourdough | `[]` | `{"videoIds":[]}` · pass | `{"videoIds":[]}` · pass |'));
});
