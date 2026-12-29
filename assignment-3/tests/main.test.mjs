// Runs the real engine against a throwaway git repo, with only the network faked.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKey, seal, unseal } from "../extension/vault.js";

const root = mkdtempSync(join(tmpdir(), "digest-"));
const key = newKey();
const origin = join(root, "origin.git");
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
const other = join(root, "other");
execFileSync("git", ["clone", "-q", origin, other], { stdio: "ignore" });
git(other, "checkout", "-q", "-B", "main");
mkdirSync(join(other, "editions"));
writeFileSync(join(other, "editions/2020-01-01.enc"), "old");
writeFileSync(join(other, "sources.enc"), await seal(key, "sources.enc", [{ id: "web:https://secret-site.com/", type: "web", title: "secret-site", url: "https://secret-site.com/" }]));
git(other, "add", "-A"); git(other, "commit", "-qm", "seed"); git(other, "push", "-q", "origin", "main");

// The fake site also saves a file from "another computer" while the engine is working.
const stub = join(root, "stub.mjs");
writeFileSync(stub, `import { execFileSync } from "node:child_process"; import { writeFileSync } from "node:fs";
globalThis.fetch = async url => {
  if (process.env.RACE) { const g = (...a) => execFileSync("git", ["-C", ${JSON.stringify(other)}, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { stdio: "ignore" });
    g("pull", "-q", "origin", "main"); writeFileSync(${JSON.stringify(join(other, "race.txt"))}, "saved"); g("add", "-A"); g("commit", "-qm", "race"); g("push", "-q", "origin", "main"); }
  return Object.defineProperty(new Response("<rss><channel><title>Secret Feed</title><item><title>Hello</title><link>https://secret-site.com/1</link><pubDate>" + new Date().toUTCString() + "</pubDate></item></channel></rss>"), "url", { value: String(url) });
};`);
let count = 0;
function run(env = {}) {
  const state = join(root, "state" + count++);
  execFileSync("git", ["clone", "-q", origin, state]);
  git(state, "config", "user.name", "e"); git(state, "config", "user.email", "e@example.com");
  const result = spawnSync(process.execPath, ["--import", stub, "engine/main.mjs"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, STATE_DIR: state, STATE_KEY: key, WORK_FILE: join(root, "work.enc"), TRIGGER: "push", ...env } });
  return { ...result, output: result.stdout + result.stderr };
}
const show = path => git(origin, "show", "main:" + path);

test("the engine builds, survives a save from another computer, and skips the second morning run", async () => {
  const first = run({ RACE: "1" });
  assert.equal(first.status, 0, first.output);
  assert.equal(show("race.txt"), "saved");
  const edition = await unseal(key, "editions/latest.enc", show("editions/latest.enc"));
  assert.equal(edition.sources[0].posts[0].title, "Hello");
  assert.equal(JSON.parse(show("run-status.json")).state, "done");
  assert.ok(existsSync(join(root, "work.enc")));
  assert.ok(!git(origin, "ls-tree", "-r", "--name-only", "main").includes("2020-01-01"), "old editions are deleted");
  assert.doesNotMatch(first.output + git(origin, "log", "--format=%B", "main") + show("run-status.json"), /secret/i);

  const head = git(origin, "rev-parse", "main");
  assert.match(run({ TRIGGER: "schedule" }).output, /Nothing to do/);
  assert.equal(git(origin, "rev-parse", "main"), head);
});
test("a wrong key fails loudly and leaves the last edition alone", async () => {
  const before = show("editions/latest.enc");
  const result = run({ STATE_KEY: newKey(), WORK_FILE: join(root, "other-work.enc") });
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(show("run-status.json")).state, "failed");
  assert.equal(show("editions/latest.enc"), before);
});
test("long history is flattened without losing files", async () => {
  const commits = Array.from({ length: 400 }, (_, i) => `commit refs/heads/main\ncommitter t <t@example.com> ${i} +0000\ndata 1\nx\n${i ? "" : "from refs/heads/main^0\n"}`).join("");
  execFileSync("git", ["-C", origin, "fast-import", "--quiet"], { input: commits });
  const result = run();
  assert.match(result.output, /flattened/);
  assert.equal(git(origin, "rev-list", "--count", "main"), "1");
  assert.equal(show("race.txt"), "saved");
});
