import { benchmarkMarkdown, benchmarkModels, defaultBaseline, runBenchmark } from "./extension/benchmark.mjs";

const keys = {
  gemini: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
  claude: process.env.ANTHROPIC_API_KEY,
  openai: process.env.OPENAI_API_KEY,
};
const args = process.argv.slice(2);
const selected = args.length ? args : defaultBaseline(keys);

if (selected.length !== 2 || new Set(selected).size !== 2 ||
    selected.some(name => !Object.hasOwn(benchmarkModels, name))) {
  console.error("Choose two different models from " + Object.keys(benchmarkModels).join(", ") + ".");
  process.exitCode = 1;
} else if (selected.some(name => !keys[benchmarkModels[name].provider]?.trim())) {
  const missing = [...new Set(selected.map(name => benchmarkModels[name].provider))]
    .filter(provider => !keys[provider]?.trim());
  console.error("Missing API key for " + missing.join(", ") + ". Configure it in the environment or local .env.");
  process.exitCode = 1;
} else {
  const runs = await runBenchmark(selected, keys, label => console.error(label));
  console.log(benchmarkMarkdown(runs));
  if (runs.some(run => run.results.every(row => row.result === undefined))) process.exitCode = 1;
}
