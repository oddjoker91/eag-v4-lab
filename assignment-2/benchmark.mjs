import { benchmarkMarkdown, benchmarkProviders, runBenchmark } from "./extension/benchmark.mjs";

const keys = Object.fromEntries(Object.entries(benchmarkProviders).map(([provider, config]) =>
  [provider, process.env[config.env]]));
const selected = process.argv.slice(2);
if (!selected.length) selected.push(...Object.keys(keys).filter(provider => keys[provider]?.trim()).slice(0, 2));

if (selected.length !== 2 || new Set(selected).size !== 2 ||
    selected.some(provider => !Object.hasOwn(keys, provider) || !keys[provider]?.trim())) {
  console.error("Configure two API keys first. Supported environment variables are " +
    Object.values(benchmarkProviders).map(config => config.env).join(", ") + ".");
  process.exitCode = 1;
} else {
  const runs = await runBenchmark(selected, keys, label => console.error(label));
  console.log(benchmarkMarkdown(runs));
  if (runs.some(run => run.results.every(row => row.result === undefined))) process.exitCode = 1;
}
