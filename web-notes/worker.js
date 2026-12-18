import { sourceFor } from "./source.js";
import { appendCapture, saveNotes } from "./storage.js";

const changes = new BroadcastChannel("capture-notes");

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const operation = message.type === "capture-region" && sender.tab && sender.frameId === 0
    ? capture(message, sender.tab)
    : message.type === "save-notes" && sender.url?.startsWith(chrome.runtime.getURL(""))
      ? updateNotes(message) : null;
  if (!operation) return false;

  operation.then(
    () => respond({ ok: true }),
    error => respond({ error: error.message || "The change could not be saved." })
  );
  return true;
});

async function updateNotes({ id, key, notes }) {
  await saveNotes(id, notes);
  changes.postMessage({ type: "notes", id, key, notes });
}

async function capture({ expectedKey, viewport, region }, tab) {
  async function activeSource() {
    const [active] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    const project = sourceFor(active?.url, active?.title);
    if (active?.id !== tab.id || project?.key !== expectedKey) {
      throw new Error("The page changed during capture. Start a new selection.");
    }
    return { project, referenceUrl: active.url };
  }

  const { project, referenceUrl } = await activeSource();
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

  await appendCapture(project, image, referenceUrl, dimensions);
  changes.postMessage({ type: "capture", key: project.key });
}
