import { benchmarkReport, benchmarkTotals, runBenchmark, showCost, showTime } from "./benchmark.js";
import { providers } from "./providers.js";
import { readAISettings, readBenchmark, saveBenchmark } from "./storage.js";

const run = document.querySelector("#run-benchmark");
const stop = document.querySelector("#stop-benchmark");
const download = document.querySelector("#download-benchmark");
const status = document.querySelector("#benchmark-status");
const results = document.querySelector("#benchmark-results");
const rows = document.querySelector("#benchmark-rows");
const details = document.querySelector("#benchmark-details");
let hasKey = false;
let report;
let controller;

function showReport(next) {
  report = next;
  if (!report) return;
  rows.replaceChildren(...report.runs.map(model => {
    const row = document.createElement("tr");
    const heading = document.createElement("th");
    heading.scope = "row";
    heading.textContent = model.label;
    row.append(heading);
    const totals = benchmarkTotals(model.cases);
    for (const value of [
      totals.success, totals.valid, totals.retries, showTime(totals.firstBullet),
      showTime(totals.latency), showCost(totals.cost)
    ]) {
      const cell = row.insertCell();
      cell.textContent = value;
    }
    return row;
  }));
  details.textContent = benchmarkReport(report);
  results.hidden = false;
  download.disabled = false;
}

run.addEventListener("click", async () => {
  if (!hasKey || controller) return;
  const current = new AbortController();
  controller = current;
  run.disabled = true;
  stop.hidden = false;
  status.textContent = "Requesting Gemini access…";
  try {
    const origin = providers.get("gemini").origin;
    if (!await chrome.permissions.request({ origins: [`${origin}/*`] })) {
      throw new Error("Allow Gemini access to run the benchmark.");
    }
    const { keys } = await readAISettings();
    hasKey = Boolean(keys.gemini);
    if (!hasKey) throw new Error("Save a Gemini API key in AI settings to run the benchmark.");
    const next = await runBenchmark(keys.gemini, current.signal, text => { status.textContent = text; });
    await saveBenchmark(next);
    showReport(next);
    status.textContent = "Benchmark complete.";
  } catch (error) {
    status.textContent = current.signal.aborted ? "Benchmark stopped." : error.message;
  } finally {
    controller = null;
    run.disabled = !hasKey;
    stop.hidden = true;
  }
});

stop.addEventListener("click", () => controller?.abort());
window.addEventListener("pagehide", () => controller?.abort());

download.addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([benchmarkReport(report)], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "web-notes-gemini-benchmark.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

try {
  const [settings, previous] = await Promise.all([readAISettings(), readBenchmark()]);
  hasKey = Boolean(settings.keys.gemini);
  run.disabled = !hasKey;
  if (!hasKey) status.textContent = "Save a Gemini API key in AI settings to run the benchmark.";
  showReport(previous);
} catch (error) {
  status.textContent = error.message;
}
