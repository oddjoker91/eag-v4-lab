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
  { name: "Related wording", query: "room echo recording", expected: [3] },
  { name: "Beginner and duration", query: "beginner Kubernetes deployment under 10 minutes", expected: [1] },
  { name: "Disambiguation", query: "extra monitor and accessory ports", expected: [5] },
  { name: "Exact subject", query: "Kubernetes", expected: [1, 2] },
  { name: "No matching video", query: "sourdough", expected: [] },
];

export const defaultBaseline = ["gemini-hydrogen", "gemini-flash"];

const flash2026Rate = new Date() < new Date("2027-01-01T00:00:00Z");
export const benchmarkModels = {
  gemini: { provider: "gemini", model: providers.gemini.model, input: 0.30, output: 2.50 },
  "gemini-hydrogen": { provider: "gemini", model: "gemini-4-hydrogen", input: 1.50, output: 7.50 },
  "gemini-flash": { provider: "gemini", model: "gemini-3.6-flash",
    input: flash2026Rate ? 0.75 : 1.50, output: flash2026Rate ? 3.75 : 7.50 },
  claude: { provider: "claude", model: providers.claude.model, input: 0.10, output: 0.50 },
  openai: { provider: "openai", model: providers.openai.model, input: 0.75, output: 4.50 },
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

async function runTask({ provider, model, input, output }, key, task, stream) {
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
      const options = provider === "gemini" ? { thinkingLevel: "LOW" } : undefined;
      for await (const text of stream(provider, key, prompt, signal, model, chosenTopicSchema, onEvent, options)) {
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

  const measured = attempts.every(attempt => Number.isInteger(attempt.usage.input) && Number.isInteger(attempt.usage.output));
  const cost = measured ? attempts.reduce((total, attempt) =>
    total + (input * attempt.usage.input + output * attempt.usage.output) / 1_000_000, 0) : null;
  return {
    name: task.name, query: task.query, expected: task.expected, result, error,
    success: result !== undefined && result.length === task.expected.length && task.expected.every(id => result.includes(id)),
    validJson: validJson(attempts[0]), attempts: attempts.length, cost,
    firstMatch, latency: performance.now() - start,
  };
}

export async function runBenchmark(selected, keys, progress = () => {}, stream = streamTopics) {
  if (selected.length !== 2 || new Set(selected).size !== 2 || selected.some(name =>
    !Object.hasOwn(benchmarkModels, name) || !keys[benchmarkModels[name].provider]?.trim())) {
    throw new Error("Select two distinct models and configure the corresponding provider key.");
  }

  const runs = [];
  for (const name of selected) {
    const model = benchmarkModels[name];
    const results = [];
    for (const task of tasks) {
      progress(model.model + " · " + task.name);
      results.push(await runTask(model, keys[model.provider].trim(), task, stream));
    }
    runs.push({ model: model.model, results });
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
  lines.push("", "### Replies for each search", "",
    "| Search term | Expected IDs | " + runs.map(run => run.model).join(" | ") + " |",
    "| --- | --- | " + runs.map(() => "---").join(" | ") + " |");
  for (const [index, task] of tasks.entries()) {
    const replies = runs.map(({ results }) => {
      const row = results[index];
      if (row.result === undefined) return row.error;
      const reply = JSON.stringify({ videoIds: row.result });
      return "`" + reply + "` · " + (row.success ? "pass" : "fail") +
        (row.attempts > 1 ? " after retry" : "");
    });
    lines.push("| " + [task.query, "`" + JSON.stringify(task.expected) + "`", ...replies].join(" | ") + " |");
  }
  lines.push("", "Video IDs refer to the fixed sample feed:", "");
  for (const video of feed) lines.push("- " + video.id + " — " + video.title);
  return lines.join("\n");
}
