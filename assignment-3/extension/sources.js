// Following and editing sources. Shared by the popup and the dashboard.
import { detect, savable } from "./posts.js";
import { editFile } from "./remote.js";
import { fetchSource } from "./fetchers.js";

export async function editSources(change) {
  const sources = await editFile("sources.enc", list => change(list ?? []));
  await chrome.storage.session.set({ sources });
  return sources;
}

export const originOf = url => `https://*.${new URL(url).hostname.replace(/^www\./, "")}/*`;

// A bookmark for one X or Reddit post: only its link and the title you gave it.
export function savePost(link, title, group) {
  const found = savable(link);
  if (!found) throw new Error("Only posts on X and Reddit can be saved.");
  const id = "saved:" + found.url;
  const entry = { id, type: "saved", title: title.trim().slice(0, 200) || found.url, url: found.url, ...(group && { group }), addedAt: Date.now() };
  return editSources(list => [...list.filter(known => known.id !== id), entry]);
}

// Call straight from a click, because Chrome only asks for site permission while the click counts.
// Permission is just for the preview: GitHub does the daily fetching either way.
export async function follow(link, { ask = true } = {}) {
  const { key, ...found } = detect(link);
  const { sources = [] } = await chrome.storage.session.get("sources");
  let source = { id: key, ...found, addedAt: Date.now() };
  let preview = null;
  let warning = "";
  if (found.type === "web" || found.type === "youtube") {
    const origins = [originOf(found.url)];
    const allowed = found.type === "youtube" || await chrome.permissions[ask ? "request" : "contains"]({ origins }).catch(() => false);
    if (allowed) {
      try {
        const result = await fetchSource(source);
        source = { ...source, ...result.update };
        preview = result.posts.slice(0, 3);
      } catch (error) { warning = error.message; }
    } else if (ask) warning = "No preview without permission.";
  }
  if (sources?.some(entry => entry.id === key)) throw new Error("You already follow that link.");
  await editSources(list => list.some(entry => entry.id === key) ? list : [...list, source]);
  return { source, preview, warning };
}
