const toggle = document.querySelector("#enabled");
const status = document.querySelector("#status");
const retry = document.querySelector("#retry");
const tab = chrome.tabs.query({ active: true, currentWindow: true }).then(([active]) => active);

let current;
function display(result) {
  current = result;
  retry.hidden = !["unavailable", "account-changed"].includes(result.state);
  toggle.disabled = result.state !== "ready";
  toggle.checked = result.enabled === true;
  if (result.state === "signed-out") status.textContent = "Sign in to YouTube to turn on the filter.";
  else if (result.state === "account-changed") status.textContent = "YouTube account changed. Retry to check the current account.";
  else if (result.state === "unavailable") status.textContent = "Couldn’t identify this YouTube session. Retry after the page loads.";
  else if (result.state === "no-tab") status.textContent = "Open or reload a YouTube tab to use the filter.";
  else if (!result.enabled) status.textContent = "Off for this YouTube account.";
  else if (result.applied) status.textContent = "On for this Home page.";
  else status.textContent = "On for this account. Open or reload YouTube Home to apply.";
}

async function send(message) {
  try {
    const active = await tab;
    return await chrome.tabs.sendMessage(active.id, message);
  } catch {
    return { state: "no-tab" };
  }
}

toggle.addEventListener("change", async () => {
  toggle.disabled = true;
  display(await send({ type: "set-subs-only", account: current.account, enabled: toggle.checked }));
});
async function refresh() {
  retry.hidden = true;
  status.textContent = "Checking YouTube…";
  display(await send({ type: "get-subs-only" }));
}

retry.addEventListener("click", refresh);
refresh();
