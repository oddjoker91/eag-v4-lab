import test from "node:test";
import assert from "node:assert/strict";
import { newKey, seal, unseal } from "../extension/vault.js";

test("sealed files open only with the same key and path", async () => {
  const key = newKey();
  const text = await seal(key, "sources.enc", [{ title: "héllo secret" }]);
  assert.deepEqual(await unseal(key, "sources.enc", text + "\n"), [{ title: "héllo secret" }]);
  assert.ok(!Buffer.from(text, "base64").toString("latin1").includes("secret"));
  assert.notEqual(text, await seal(key, "sources.enc", [{ title: "héllo secret" }]));
  await assert.rejects(unseal(newKey(), "sources.enc", text), /decrypted/);
  await assert.rejects(unseal(key, "editions/latest.enc", text), /decrypted/);
  await assert.rejects(unseal(key, "sources.enc", text.slice(0, 40) + (text[40] === "A" ? "B" : "A") + text.slice(41)), /decrypted/);
});
