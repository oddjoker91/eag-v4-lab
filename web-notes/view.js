import { selectRegion } from "./selection.js";
import { sourceFor } from "./source.js";
import { getImage, getProject } from "./storage.js";

const popup = document.body.classList.contains("popup");
const title = document.querySelector("#title");
const site = document.querySelector("#site");
const message = document.querySelector("#message");
const list = document.querySelector("#slides");
const rendered = new Map();
const changes = new BroadcastChannel("capture-notes");
const imageIds = new WeakMap();
const images = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    images.unobserve(target);
    loadImage(target, imageIds.get(target));
  }
}, { rootMargin: "400px 0px" });

async function loadImage(image, id) {
  try {
    const blob = await getImage(id);
    if (!blob) throw new Error("Image unavailable");
    const url = URL.createObjectURL(blob);
    image.addEventListener("load", () => URL.revokeObjectURL(url), { once: true });
    image.addEventListener("error", () => {
      URL.revokeObjectURL(url);
      image.alt = "Capture image unavailable";
    }, { once: true });
    image.src = url;
  } catch {
    image.alt = "Capture image unavailable";
  }
}

function showMessage(text) {
  message.textContent = text;
  message.hidden = !text;
}

async function init() {
  const [tab] = popup ? await chrome.tabs.query({ active: true, currentWindow: true }) : [];
  const key = new URLSearchParams(location.search).get("key");
  let source = popup ? sourceFor(tab?.url, tab?.title) : sourceFor(key);
  if (!source) {
    title.textContent = "Open a web page to begin";
    showMessage("Switch to a web page or YouTube video, then click the extension icon.");
    return;
  }

  const capture = document.querySelector("#capture");
  if (popup) {
    document.querySelector("#actions").hidden = false;
    capture.addEventListener("click", async () => {
      capture.disabled = true;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: selectRegion,
          args: [source.key]
        });
        window.close();
      } catch (error) {
        showMessage(error.message);
      } finally {
        capture.disabled = false;
      }
    });
    document.querySelector("#open-project").addEventListener("click", async () => {
      try {
        const url = chrome.runtime.getURL("project.html") + "?" + new URLSearchParams({ key: source.key });
        await chrome.tabs.create({ url });
        window.close();
      } catch (error) {
        showMessage(error.message);
      }
    });
  }

  async function refresh() {
    const { project, slides } = await getProject(source.key);
    source = project ?? source;
    title.textContent = source.title;
    title.title = source.title;
    site.textContent = `${source.site} · ${slides.length} ${slides.length === 1 ? "capture" : "captures"}`;
    site.title = site.textContent;
    showMessage(slides.length ? "" : popup
      ? "Start a capture and drag over any part of the visible page."
      : "To add a slide, return to the source page and start a capture from the extension icon.");

    for (const [index, slide] of slides.entries()) {
      if (!rendered.has(slide.id)) addSlide(slide, index + 1, source.url);
    }
  }

  changes.onmessage = ({ data }) => {
    if (data.key !== source.key) return;
    if (data.type === "capture") refresh().catch(error => showMessage(error.message));
    if (data.type === "notes") rendered.get(data.id)?.applyNotes(data.notes);
  };
  await refresh();
}

function addSlide(slide, number, sourceUrl) {
  const item = document.createElement("li");
  const heading = document.createElement("h2");
  heading.textContent = `Capture ${number}`;

  const image = document.createElement("img");
  image.alt = `Captured region ${number}`;
  if (slide.width && slide.height) {
    image.width = slide.width;
    image.height = slide.height;
  }
  imageIds.set(image, slide.id);
  images.observe(image);

  const reference = document.createElement("p");
  reference.className = "reference";
  reference.append("Source ");
  const link = document.createElement("a");
  link.href = slide.referenceUrl ?? sourceUrl;
  link.textContent = link.href;
  link.title = link.href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  reference.append(link);

  const label = document.createElement("label");
  label.htmlFor = `notes-${slide.id}`;
  label.textContent = "Notes";
  const notes = document.createElement("textarea");
  notes.id = label.htmlFor;
  notes.placeholder = "Write a note…";
  notes.value = slide.notes;
  notes.setAttribute("aria-label", `Notes for capture ${number}`);

  const status = document.createElement("p");
  status.className = "note-status";
  status.setAttribute("role", "status");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "secondary";
  retry.textContent = "Retry saving note";
  retry.hidden = true;

  let revision = 0;
  let pending = false;
  async function persist() {
    const current = ++revision;
    pending = true;
    status.textContent = "Saving…";
    retry.hidden = true;
    try {
      const result = await chrome.runtime.sendMessage({
        type: "save-notes", key: slide.key, id: slide.id, notes: notes.value
      });
      if (!result?.ok) throw new Error(result?.error);
      if (current === revision) {
        pending = false;
        status.textContent = "Saved";
      }
    } catch {
      if (current === revision) {
        pending = false;
        status.textContent = "Could not save";
        retry.hidden = false;
      }
    }
  }

  notes.addEventListener("input", persist);
  retry.addEventListener("click", persist);
  rendered.set(slide.id, {
    applyNotes(value) {
      if (!pending && retry.hidden) notes.value = value;
    }
  });
  item.append(heading, image, reference, label, notes, status, retry);
  list.append(item);
}

init().catch(error => showMessage(error.message));
