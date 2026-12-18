import { providers } from "./providers.js";
import { disableAI, enableAI, readAISettings, removeAIKey } from "./storage.js";

const form = document.querySelector("#ai-settings");
const provider = document.querySelector("#provider");
const description = document.querySelector("#provider-description");
const keyField = document.querySelector("#key-field");
const keyLabel = document.querySelector("label[for='api-key']");
const key = document.querySelector("#api-key");
const status = document.querySelector("#settings-status");
const save = document.querySelector("#save-provider");
const remove = document.querySelector("#remove-key");
const disable = document.querySelector("#disable-ai");
const back = document.querySelector(".back-to-project");
const changes = new BroadcastChannel("capture-notes");
const projectUrl = new URL("project.html", location.href);
if (new URLSearchParams(location.search).get("return") === "summary") {
  projectUrl.searchParams.set("ai", "1");
}
back.href = projectUrl.href;
let settings;

for (const [id, { label }] of providers) provider.add(new Option(label, id));
provider.value = "local";

function showSelection() {
  const { label, origin, recipient } = providers.get(provider.value);
  const online = Boolean(origin);
  const saved = Boolean(settings.keys[provider.value]);
  keyField.hidden = !online;
  keyLabel.textContent = `${label} API key`;
  key.value = "";
  key.required = online && !saved;
  key.placeholder = saved ? "Saved · paste to replace" : "Paste your API key";
  remove.hidden = !saved;
  disable.hidden = !settings.provider;
  description.textContent = online
    ? `Your key is saved in this Chrome profile. Generating a summary sends the selected material to ${recipient}.`
    : "Uses Chrome’s built-in AI on supported devices. No API key is needed.";
}

async function refresh() {
  settings = await readAISettings();
  provider.value = settings.provider ?? provider.value;
  showSelection();
}

async function update(operation, result, navigate = false) {
  provider.disabled = key.disabled = save.disabled = remove.disabled = disable.disabled = true;
  status.textContent = "";
  try {
    await operation();
    changes.postMessage("changed");
    if (navigate) {
      location.replace(projectUrl.href);
      return;
    }
    await refresh();
    status.textContent = result;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    provider.disabled = key.disabled = save.disabled = remove.disabled = disable.disabled = false;
  }
}

provider.addEventListener("change", () => {
  showSelection();
  status.textContent = "";
});
form.addEventListener("submit", event => {
  event.preventDefault();
  if (!settings) return;
  const selected = provider.value;
  const replacement = key.value.trim();
  update(() => enableAI(selected, replacement), "", true);
});
remove.addEventListener("click", () => {
  const id = provider.value;
  update(() => removeAIKey(id), `${providers.get(id).label} key removed.`);
});
disable.addEventListener("click", () => update(disableAI, "AI is off. Saved keys are available if you enable it again."));

try {
  await refresh();
  provider.disabled = save.disabled = false;
} catch (error) {
  status.textContent = error.message;
}
