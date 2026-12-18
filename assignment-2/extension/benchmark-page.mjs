import { benchmarkMarkdown, geminiBaseline, runBenchmark } from "./benchmark.mjs";
import { readSettings } from "./settings.mjs";

const form = document.querySelector("form");
const run = document.querySelector("#run");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const report = document.querySelector("#report");
let keys;
try {
  ({ keys } = await readSettings());
  run.disabled = !keys.gemini;
  if (run.disabled) status.textContent = "Save a Gemini API key in the extension popup, then reopen this page.";
} catch {
  status.textContent = "Couldn’t read your saved settings.";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  run.disabled = true;
  results.hidden = true;
  try {
    const runs = await runBenchmark(geminiBaseline, keys, progress => { status.textContent = progress; });
    report.value = benchmarkMarkdown(runs);
    results.hidden = false;
    status.textContent = "Benchmark finished. Copy the results for your README.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    run.disabled = false;
  }
});

document.querySelector("#copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(report.value);
    status.textContent = "Results copied.";
  } catch {
    report.select();
    status.textContent = "Results selected. Use Ctrl+C or Command+C to copy.";
  }
});
