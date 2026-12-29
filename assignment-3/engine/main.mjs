// Runs in GitHub Actions. Logs show counts only, never what you follow.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";
import { build, validSources } from "./build.mjs";
import { providers } from "./ai.js";
import { seal, unseal } from "../extension/vault.js";

globalThis.DOMParser = new JSDOM().window.DOMParser;
const { STATE_DIR, STATE_KEY, WORK_FILE = "work/work.enc", AI_KEY, X_TOKEN, TRIGGER } = process.env;
const provider = process.env.AI_PROVIDER || "gemini";
if (!STATE_DIR || !STATE_KEY) throw new Error("STATE_DIR and STATE_KEY are required.");
if (!Object.hasOwn(providers, provider)) throw new Error("AI_PROVIDER must be gemini, openai or claude.");

const git = (...args) => execFileSync("git", ["-C", STATE_DIR, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = async (path, file = join(STATE_DIR, path)) => existsSync(file) ? unseal(STATE_KEY, path, readFileSync(file, "utf8")) : null;
const write = (path, text) => { mkdirSync(dirname(join(STATE_DIR, path)), { recursive: true }); writeFileSync(join(STATE_DIR, path), text); };

function push(message) {
  git("add", "-A");
  if (!git("status", "--porcelain")) return;
  git("commit", "-q", "-m", message);
  // The extension may have saved something meanwhile. It writes different files, so a rebase is safe.
  for (let attempt = 0; ; attempt++) {
    try { git("push", "-q", "origin", "HEAD:main"); return; }
    catch (error) { if (attempt === 4) throw error; git("pull", "-q", "--rebase", "origin", "main"); }
  }
}
const status = (state, extra) => write("run-status.json", JSON.stringify({ state, at: Date.now(), ...extra }) + "\n");

const now = Date.now();
const last = await read("editions/latest.enc").catch(() => null);
if (TRIGGER === "schedule" && last && now - last.builtAt < 3600_000) {
  console.log("A recent edition exists. Nothing to do.");
  process.exit(0);
}
status("running");
push("Run started");

try {
  const sources = validSources(await read("sources.enc") ?? []);
  const work = await read("work", WORK_FILE).catch(() => null) ?? {};
  const { edition, work: next } = await build({
    sources, work, now, config: { provider, aiKey: AI_KEY, xToken: X_TOKEN, xLimit: Number(process.env.X_LIMIT) || 2000 },
  });
  // Saved first, so a failed push never pays for the same summaries twice.
  mkdirSync(dirname(WORK_FILE), { recursive: true });
  writeFileSync(WORK_FILE, await seal(STATE_KEY, "work", next));

  const day = new Date(now).toISOString().slice(0, 10);
  write("editions/latest.enc", await seal(STATE_KEY, "editions/latest.enc", edition));
  write(`editions/${day}.enc`, await seal(STATE_KEY, `editions/${day}.enc`, edition));
  for (const name of git("ls-files", "editions").split("\n")) {
    const date = name.match(/(\d{4}-\d\d-\d\d)\.enc$/)?.[1];
    if (date && Date.parse(date) < now - 30 * 86400_000) rmSync(join(STATE_DIR, name), { force: true });
  }
  status("done");
  push("New edition");
  const failed = edition.sources.filter(source => source.error).length;
  console.log(`Edition built: ${sources.length} sources, ${failed} failed, ${edition.sources.filter(source => source.summary).length} summarised, ${edition.usage.calls} AI requests this month.${edition.aiError ? " AI problem: " + edition.aiError : ""}`);

  // Old versions live on in git history, so flatten it now and then.
  if (Number(git("rev-list", "--count", "HEAD")) > 400) {
    git("fetch", "-q", "origin", "main");
    if (git("rev-parse", "HEAD") === git("rev-parse", "origin/main")) {
      const commit = git("commit-tree", "HEAD^{tree}", "-m", "Flatten history");
      git("push", "-q", `--force-with-lease=main:${git("rev-parse", "HEAD")}`, "origin", `${commit}:refs/heads/main`);
      console.log("History flattened.");
    }
  }
} catch (error) {
  status("failed");
  push("Run failed");
  throw error;
}
