import { chosenTopicSchema, matchTopic } from "./topic-engine.mjs";
import { providers, streamTopics } from "./providers.mjs";

const feed = [
  { id: 1, title: "Deploy an app with Helm", durationSeconds: 545, snippet: "A beginner walkthrough for installing workloads on Kubernetes." },
  { id: 2, title: "Scaling Kubernetes workloads", durationSeconds: 1634, snippet: "Advanced horizontal autoscaling, metrics, and load tests." },
  { id: 3, title: "Give your microphone a quieter room", durationSeconds: 488, snippet: "Reduce room echo and background noise before recording." },
  { id: 4, title: "A practical guide to bass fishing", durationSeconds: 703 },
  { id: 5, title: "Set up a USB-C dock", durationSeconds: 353, snippet: "Connect an external monitor and peripherals to your laptop." },
  { id: 6, title: "Make a budget spreadsheet", durationSeconds: 730 },
];

const tasks = [
  { name: "Related wording", query: "How do I reduce echo when recording my voice?", expected: [3] },
  { name: "Beginner and duration", query: "Show me a beginner video under 10 minutes about deploying an app on Kubernetes.", expected: [1] },
  { name: "Disambiguation", query: "My desk needs extra ports for a monitor and peripherals. What should I watch?", expected: [5] },
  { name: "Exact subject", query: "Show videos about Kubernetes, for beginners or advanced users.", expected: [1, 2] },
  { name: "No matching video", query: "How do I bake sourdough bread?", expected: [] },
];

export const benchmarkProviders = {
  gemini: { env: "GEMINI_API_KEY", input: 0.30, output: 2.50 },
  claude: { env: "ANTHROPIC_API_KEY", input: 0.10, output: 0.50 },
  openai: { env: "OPENAI_API_KEY", input: 0.75, output: 4.50 },
};

function tokenUsage(provider, event) {
  if (provider === "gemini" && event.usageMetadata) {
    const usage = event.usageMetadata;
    return { input: usage.promptTokenCount, output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) };
  }
  const usage = provider === "openai" ? event.response?.usage : event.message?.usage ?? event.usage;
  if (!usage) return {};
  return { input: usage.input_tokens, output: usage.output_tokens };
}

async function runTask(provider, key, task, stream) {
  const start = performance.now();
  const attempts = [];
  let firstMatch;
  let result;
  let error;
  try {
    await matchTopic(task.query, feed, async function* (prompt) {
      const attempt = { text: "", usage: {}, complete: false };
      attempts.push(attempt);
      const signal = AbortSignal.timeout(60_000);
      const onEvent = event => {
        for (const [type, value] of Object.entries(tokenUsage(provider, event))) {
          if (Number.isInteger(value)) attempt.usage[type] = value;
        }
      };
      for await (const text of stream(provider, key, prompt, signal, providers[provider].model, chosenTopicSchema, onEvent)) {
        attempt.text += text;
        yield text;
      }
      attempt.complete = true;
    }, event => {
      if (event.type === "match") firstMatch ??= performance.now() - start;
      if (event.type === "result") result = event.topics[0]?.videoIds ?? [];
      if (event.type === "error") error = event.message;
    });
  } catch (failure) {
    // Provider transport failures can contain request details. Only report a safe summary.
    const http = /returned HTTP (\d{3})/.exec(failure.message);
    error = http ? "Provider HTTP " + http[1] : "Provider request failed or timed out.";
  }

  function validJson(attempt) {
    if (!attempt.complete) return false;
    try {
      JSON.parse(attempt.text);
      return true;
    } catch {
      return false;
    }
  }

  const { input, output } = benchmarkProviders[provider];
  const measured = attempts.every(attempt => Number.isInteger(attempt.usage.input) && Number.isInteger(attempt.usage.output));
  const cost = measured ? attempts.reduce((total, attempt) =>
    total + (input * attempt.usage.input + output * attempt.usage.output) / 1_000_000, 0) : null;
  return {
    name: task.name, expected: task.expected, result, error,
    success: result !== undefined && result.length === task.expected.length && task.expected.every(id => result.includes(id)),
    validJson: validJson(attempts[0]), attempts: attempts.length, cost,
    firstMatch, latency: performance.now() - start,
  };
}

export async function runBenchmark(selected, keys, progress = () => {}, stream = streamTopics) {
  if (selected.length !== 2 || new Set(selected).size !== 2 || selected.some(provider =>
    !Object.hasOwn(benchmarkProviders, provider) || !keys[provider]?.trim())) {
    throw new Error("Choose two different providers with saved API keys.");
  }

  const runs = [];
  for (const provider of selected) {
    const results = [];
    for (const task of tasks) {
      progress(providers[provider].label + " · " + task.name);
      results.push(await runTask(provider, keys[provider].trim(), task, stream));
    }
    runs.push({ model: providers[provider].model, results });
  }
  return runs;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return "n/a";
  const middle = Math.floor(sorted.length / 2);
  return (sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(0) + " ms";
}

export function benchmarkMarkdown(runs) {
  const lines = [
    "| Model | Task success | First-pass valid JSON | Median first card | Median total latency | Estimated total cost |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const { model, results } of runs) {
    const success = results.filter(row => row.success).length;
    const valid = results.filter(row => row.validJson).length;
    const cost = results.every(row => row.cost !== null)
      ? "$" + results.reduce((sum, row) => sum + row.cost, 0).toFixed(6)
      : "Unavailable (missing usage)";
    lines.push("| " + [model, success + "/" + results.length, valid + "/" + results.length,
      median(results.map(row => row.firstMatch)), median(results.map(row => row.latency)), cost].join(" | ") + " |");
  }
  for (const { model, results } of runs) {
    lines.push("", model);
    for (const row of results) {
      const result = row.result === undefined ? row.error : (row.result.join(", ") || "no matches");
      lines.push("- " + row.name + " — " + (row.success ? "pass" : "fail") + " — " + result +
        " (expected " + (row.expected.join(", ") || "no matches") + ", " + row.attempts + " attempt(s))");
    }
  }
  return lines.join("\n");
}
