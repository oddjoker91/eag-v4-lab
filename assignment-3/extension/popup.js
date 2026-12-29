import { detect, postTitle, savable } from "./posts.js";
import { account } from "./auth.js";
import { follow, savePost } from "./sources.js";

const $ = selector => document.querySelector(selector);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
$("#panel").addEventListener("click", async () => { await chrome.sidePanel.open({ windowId: tab.windowId }); window.close(); });
$("#open").addEventListener("click", async () => { await chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") }); window.close(); });

if (await account()) {
  const badge = await chrome.action.getBadgeText({});
  $("#waiting").textContent = badge ? `${badge} of your sources ${badge === "1" ? "has" : "have"} new posts.` : "You’re all caught up.";
  $("#follow").hidden = false;
  if (tab?.url && savable(tab.url)) await offerSave();
  if (tab?.url?.startsWith("http")) {
    try {
      const found = detect(tab.url);
      // From an article, following the whole site is nearly always what's wanted. The link stays editable.
      $("#link").value = found.type === "web" ? new URL(found.url).origin + "/" : found.url;
    } catch (error) { $("#status").textContent = error.message; }
  }
} else $("#waiting").textContent = "Open Digest to sign in with GitHub.";

async function offerSave() {
  const { sources } = await chrome.storage.session.get("sources");
  const list = sources ?? [];
  let from;
  try { from = detect(tab.url).key; } catch { /* Someone you can't follow, such as x.com/i. */ }
  $("#post-title").value = postTitle(tab.title);
  $("#post-group").replaceChildren(...["", ...new Set(list.map(source => source.group).filter(Boolean))].map(name => new Option(name || "No group", name)));
  $("#post-group").value = list.find(source => source.id === from)?.group ?? "";
  $("#save").hidden = false;
}
$("#save").addEventListener("submit", async event => {
  event.preventDefault();
  $("#save-status").textContent = "Saving…";
  try {
    await savePost(tab.url, $("#post-title").value, $("#post-group").value);
    $("#save-status").textContent = "Saved.";
  } catch (error) { $("#save-status").textContent = error.message; }
});

$("#follow").addEventListener("submit", async event => {
  event.preventDefault();
  $("#status").textContent = "Saving…";
  try {
    const { source, warning } = await follow($("#link").value, { ask: false }) /* Chrome's permission prompt can close the popup. */;
    $("#status").textContent = `Following ${source.title}. ${warning}`;
  } catch (error) { $("#status").textContent = error.message; }
});
