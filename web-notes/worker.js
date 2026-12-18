import { beginCapture } from "./selection.js";
import { appendCapture, getCurrentProjectKey, saveDraft, saveNotes } from "./storage.js";

const changes = new BroadcastChannel("capture-notes");
const noteActions = new Map([["save-draft", saveDraft], ["save-notes", saveNotes]]);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "capture-region") captureFromShortcut(tab);
});

async function captureFromShortcut(tab) {
  try {
    if (!tab?.url) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await beginCapture(tab, await getCurrentProjectKey());
  } catch (error) {
    if (error.message.includes("capture is already in progress")) return;
    await chrome.action.openPopup(tab?.windowId === undefined ? {} : { windowId: tab.windowId })
      .catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const noteAction = noteActions.get(message.type);
  const operation = message.type === "capture-region" && sender.tab && sender.frameId === 0
    ? capture(message, sender.tab)
    : noteAction && sender.url?.startsWith(chrome.runtime.getURL(""))
      ? updateNotes(noteAction, message) : null;
  if (!operation) return false;

  operation.then(
    () => respond({ ok: true }),
    error => respond({ error: error.message || "The change could not be saved." })
  );
  return true;
});

async function updateNotes(action, { id, notes }) {
  await action(id, notes);
  changes.postMessage("changed");
}

async function capture({ expectedUrl, projectKey, viewport, region }, tab) {
  async function activeSource() {
    const [active] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    if (active?.id !== tab.id || active.url !== expectedUrl) {
      throw new Error("The page changed during capture. Start a new selection.");
    }
    return active.url;
  }

  const referenceUrl = await activeSource();
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  await activeSource();
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  let image;
  let dimensions;
  try {
    const scaleX = bitmap.width / viewport.width;
    const scaleY = bitmap.height / viewport.height;
    const left = Math.max(0, Math.floor(region.left * scaleX));
    const top = Math.max(0, Math.floor(region.top * scaleY));
    const right = Math.min(bitmap.width, Math.ceil(region.right * scaleX));
    const bottom = Math.min(bitmap.height, Math.ceil(region.bottom * scaleY));
    const canvas = new OffscreenCanvas(right - left, bottom - top);
    dimensions = { width: canvas.width, height: canvas.height };
    canvas.getContext("2d").drawImage(
      bitmap, left, top, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height
    );
    image = await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }

  await appendCapture(projectKey, image, referenceUrl, dimensions);
  changes.postMessage("changed");
}
