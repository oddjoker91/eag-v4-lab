import { providers } from "./providers.mjs";
import { readSettings, writeSettings } from "./settings.mjs";

const form = document.querySelector("#provider-settings");
const select = document.querySelector("#provider");
const key = document.querySelector("#api-key");
const status = document.querySelector("#provider-status");
const save = document.querySelector("#save-provider");
const remove = document.querySelector("#remove-key");
let settings;

for (const [id, provider] of Object.entries(providers)) select.add(new Option(provider.label, id));

function showSelection() {
  const saved = Boolean(settings.keys[select.value]);
  key.value = "";
  key.placeholder = saved ? "Saved · paste to replace" : "Paste your API key";
  remove.hidden = !saved;
  status.textContent = settings.keys[settings.provider]
    ? "In use: " + providers[settings.provider].label
    : "Save a key to search subscriptions.";
}

async function update(next) {
  select.disabled = key.disabled = save.disabled = remove.disabled = true;
  try {
    await writeSettings(next);
    settings = next;
    showSelection();
  } catch {
    status.textContent = "Couldn’t update provider settings. Try again.";
  } finally {
    select.disabled = key.disabled = save.disabled = remove.disabled = false;
  }
}

select.addEventListener("change", showSelection);
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!settings) return;
  const provider = select.value;
  const value = key.value.trim() || settings.keys[provider];
  if (!value || !/^[!-~]+$/.test(value)) {
    status.textContent = "Paste a valid API key for " + providers[provider].label + ".";
    key.focus();
    return;
  }
  await update({ provider, keys: { ...settings.keys, [provider]: value } });
});

remove.addEventListener("click", async () => {
  const keys = { ...settings.keys };
  delete keys[select.value];
  await update({ ...settings, keys });
});

try {
  settings = await readSettings();
  select.value = settings.provider;
  showSelection();
  select.disabled = key.disabled = save.disabled = false;
} catch {
  status.textContent = "Couldn’t load provider settings. Reopen the popup to retry.";
}
