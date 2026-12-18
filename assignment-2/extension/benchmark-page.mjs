import { benchmarkMarkdown, runBenchmark } from "./benchmark.mjs";
import { providers } from "./providers.mjs";
import { readSettings } from "./settings.mjs";

const form = document.querySelector("form");
const first = document.querySelector("#first");
const second = document.querySelector("#second");
const run = document.querySelector("#run");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const report = document.querySelector("#report");
let keys;
try {
  ({ keys } = await readSettings());
  const available = Object.keys(providers).filter(provider => keys[provider]);
  for (const provider of available) {
    for (const select of [first, second]) select.add(new Option(providers[provider].label, provider));
  }
  first.value = available.includes("gemini") ? "gemini" : available[0] ?? "";
  second.value = available.includes("claude") && first.value !== "claude" ? "claude"
    : available.find(provider => provider !== first.value) ?? "";
  run.disabled = available.length < 2;
  if (run.disabled) status.textContent = "Save API keys for two providers in the extension popup, then reopen this page.";
} catch {
  status.textContent = "Couldn’t read your saved settings.";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (first.value === second.value) {
    status.textContent = "Choose two different providers.";
    return;
  }
  const selected = [first.value, second.value];
  first.disabled = second.disabled = run.disabled = true;
  results.hidden = true;
  try {
    const runs = await runBenchmark(selected, keys, progress => { status.textContent = progress; });
    report.value = benchmarkMarkdown(runs);
    results.hidden = false;
    status.textContent = "Benchmark finished. Copy the results for your README.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    first.disabled = second.disabled = run.disabled = false;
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
