import { promptGeminiBenchmark } from "./providers.js";
import { previewBullets, summarizeCaptures, summaryInstructions } from "./summary.js";

export const benchmarkModels = [
  { model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", input: 1.50, cached: 0.075, output: 7.50 },
  { model: "gemini-3.8-flash", label: "Gemini 3.8 Flash", input: 0.75, cached: 0.075, output: 3.75 }
];
const cases = [
  {
    name: "Saved notes",
    source: "notes",
    captures: [{ notes: "The Atlas trial logged 42 incidents. Its review takes place at Silver Dock." }],
    facts: ["42 incidents", "Silver Dock"]
  },
  {
    name: "Screenshot",
    source: "images",
    captures: [{ lines: ["Dispatch log", "Route name: Cedar Loop", "Shipment code: ZN-024"] }],
    facts: ["Cedar Loop", "ZN-024"]
  },
  {
    name: "Notes and screenshot",
    source: "both",
    captures: [{
      notes: "Mira Patel owns the rollout.",
      lines: ["Rollout card", "Target site: North Quay", "Readiness: confirmed"]
    }],
    facts: ["Mira Patel", "North Quay"]
  },
  {
    name: "Cross-capture synthesis",
    source: "images",
    captures: [
      { lines: ["Inventory announcement", "Planned delivery: Violet Crate"] },
      { lines: ["Receiving update", "Violet Crate moved to Bay Nine"] }
    ],
    facts: ["Violet Crate", "Bay Nine"]
  },
  {
    name: "Updated notes",
    source: "notes",
    captures: [
      { notes: "The first plan placed the meetup at Maple Hall." },
      { notes: "Final update: the meetup moved to Coral Atrium. Use event code PX-731." }
    ],
    facts: ["Coral Atrium", "PX-731"]
  }
];

async function drawFixture(lines) {
  const canvas = new OffscreenCanvas(900, 300);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, 900, 300);
  context.fillStyle = "#17243a";
  context.font = "bold 42px system-ui";
  context.fillText(lines[0], 36, 70);
  context.font = "34px system-ui";
  for (const [index, line] of lines.slice(1).entries()) context.fillText(line, 36, 133 + index * 54);
  return canvas.convertToBlob();
}

function factsMatch(text, facts) {
  const words = value => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const normalized = ` ${words(text)} `;
  return facts.every(fact => normalized.includes(` ${words(fact)} `));
}

function modelRates(model, date) {
  // Google standard paid rates. The Flash launch discount ends on December 31, 2026.
  if (model.model === "gemini-3.8-flash" && date >= new Date("2027-01-01T00:00:00Z")) {
    return { ...model, input: 1.50, cached: 0.15, output: 7.50 };
  }
  return model;
}

function estimateCost(attempts, rates) {
  if (!attempts.length) return null;
  let total = 0;
  for (const { usage } of attempts) {
    const input = usage?.total_input_tokens;
    const output = usage?.total_output_tokens;
    if (!Number.isInteger(input) || !Number.isInteger(output)) return null;
    const cached = Math.min(input, usage.total_cached_tokens ?? 0);
    total += (input - cached) * rates.input + cached * rates.cached +
      (output + (usage.total_thought_tokens ?? 0)) * rates.output;
  }
  return total / 1_000_000;
}

export async function runBenchmark(key, signal, progress) {
  const started = new Date();
  const runs = benchmarkModels.map(model => ({ ...modelRates(model, started), cases: [] }));
  for (const task of cases) {
    const slides = task.captures.map((capture, id) => ({ id, notes: capture.notes ?? "" }));
    const images = await Promise.all(task.captures.map(capture => capture.lines ? drawFixture(capture.lines) : null));
    for (const run of runs) {
      signal.throwIfAborted();
      progress(`${run.label} · ${task.name}`);
      const attempts = [];
      const start = performance.now();
      let firstBullet = null;
      let summary = "";
      let error;
      try {
        summary = await summarizeCaptures({
          slides, getCaptureImage: id => images[id], source: task.source, signal,
          progress: () => {},
          preview(raw) {
            if (firstBullet === null && previewBullets(raw)) firstBullet = performance.now() - start;
          },
          onAttempt: attempt => attempts.push(attempt),
          model: {
            prompt: (text, image, preview, onUsage) => promptGeminiBenchmark({
              model: run.model, key, instructions: summaryInstructions, text, image, preview, onUsage,
              signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)])
            })
          }
        });
      } catch (failure) {
        signal.throwIfAborted();
        error = failure.name === "TimeoutError" ? "Request timed out." : failure.message;
      }
      const primaryReplies = attempts.filter(attempt => !attempt.retry && attempt.valid !== null);
      run.cases.push({
        name: task.name, facts: task.facts, summary, error,
        success: factsMatch(summary, task.facts),
        valid: primaryReplies.filter(attempt => attempt.valid).length,
        replies: primaryReplies.length,
        retries: attempts.filter(attempt => attempt.retry).length,
        attempts: attempts.length,
        firstBullet, latency: performance.now() - start,
        cost: estimateCost(attempts, run)
      });
    }
  }
  return { date: started.toISOString(), runs };
}

export function benchmarkTotals(cases) {
  const sum = key => cases.reduce((total, row) => total + row[key], 0);
  const median = key => {
    const values = cases.map(row => row[key]).filter(value => value !== null).sort((a, b) => a - b);
    if (!values.length) return null;
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  };
  return {
    success: `${cases.filter(row => row.success).length}/${cases.length}`,
    valid: sum("replies") ? `${sum("valid")}/${sum("replies")}` : "—",
    retries: sum("retries"),
    attempts: sum("attempts"),
    firstBullet: median("firstBullet"),
    latency: median("latency"),
    cost: cases.every(row => row.cost !== null) ? sum("cost") : null
  };
}

export const showTime = ms => ms === null ? "—" : `${(ms / 1000).toFixed(2)} s`;
export const showCost = cost => cost === null ? "—" : `$${cost.toFixed(6)}`;

export function benchmarkReport({ date, runs }) {
  const lines = [
    "# Web Notes Gemini benchmark", "", `Run date: ${date}`, "",
    "Five synthetic cases per model. Success means the summary includes every expected fact. Valid JSON counts first provider replies that pass the schema. Cost uses published standard paid rates and includes retries and intermediate prompts. An em dash means the required measurement was unavailable.", "",
    "| Model | Success | First-pass valid JSON | Retries | Attempts | Median first bullet | Median total | Estimated cost |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  ];
  for (const run of runs) {
    const t = benchmarkTotals(run.cases);
    lines.push(`| ${run.model} | ${t.success} | ${t.valid} | ${t.retries} | ${t.attempts} | ${showTime(t.firstBullet)} | ${showTime(t.latency)} | ${showCost(t.cost)} |`);
  }
  for (const run of runs) {
    lines.push("", `## ${run.label}`);
    for (const result of run.cases) {
      lines.push("", `### ${result.name}`, "", `Expected: ${result.facts.join(", ")}`,
        `Result: ${result.success ? "pass" : "fail"} · first-pass JSON: ${result.valid}/${result.replies} · retries: ${result.retries} · first bullet: ${showTime(result.firstBullet)} · total: ${showTime(result.latency)} · estimated cost: ${showCost(result.cost)}`);
      if (result.error) lines.push("", `Error: ${result.error}`);
      if (result.summary) lines.push("", ...result.summary.split("\n").map(line => `> ${line}`));
    }
  }
  return lines.join("\n") + "\n";
}
