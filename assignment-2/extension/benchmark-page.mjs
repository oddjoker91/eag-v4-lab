import { benchmarkMarkdown, benchmarkModels, defaultBaseline, runBenchmark } from "./benchmark.mjs";
import { readSettings } from "./settings.mjs";

const form = document.querySelector("form");
const run = document.querySelector("#run");
const status = document.querySelector("#status");
const modelPair = document.querySelector("#model-pair");
const results = document.querySelector("#results");
const report = document.querySelector("#report");
let keys;
let selected;
try {
  ({ keys } = await readSettings());
  selected = defaultBaseline(keys);
  modelPair.textContent = selected.map(name => benchmarkModels[name].model).join(" vs. ");
  run.disabled = !keys.gemini?.trim();
  if (run.disabled) status.textContent = "Save your Gemini API key in the extension popup, then reopen this page.";
} catch {
  status.textContent = "Couldn’t read your saved settings.";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  run.disabled = true;
  results.hidden = true;
  try {
    const runs = await runBenchmark(selected, keys, progress => { status.textContent = progress; });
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
