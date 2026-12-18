import { downloadNotes } from "./export.js";
import { selectRegion } from "./selection.js";
import { sourceFor } from "./source.js";
import { createProject, ensureProject, getImage, getWorkspace, removeCapture, selectProject } from "./storage.js";

const popup = document.body.classList.contains("popup");
const title = document.querySelector("#title");
const count = document.querySelector("#count");
const message = document.querySelector("#message");
const error = document.querySelector("#error");
const list = document.querySelector("#slides");
const picker = document.querySelector("#projects");
const download = document.querySelector("#download");
const newDialog = document.querySelector("#new-dialog");
const name = document.querySelector("#project-name");
const removeDialog = document.querySelector("#remove-dialog");
const rendered = new Map();
const pendingSaves = new Set();
const changes = new BroadcastChannel("capture-notes");
let currentKey;
let refreshVersion = 0;
let removeId;
let downloading = false;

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
    if (!image.isConnected) return;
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

function showError(text = "") {
  error.textContent = text;
  error.hidden = !text;
}

function refreshView() {
  return refresh().catch(error => showError(error.message));
}

async function init() {
  const [tab] = popup ? await chrome.tabs.query({ active: true, currentWindow: true }) : [];
  const source = popup ? sourceFor(tab?.url, tab?.title) : null;
  const legacyKey = popup ? source?.key : new URLSearchParams(location.search).get("key");
  await ensureProject(legacyKey);
  changes.onmessage = refreshView;
  window.addEventListener("focus", refreshView);

  if (popup) {
    const capture = document.querySelector("#capture");
    capture.disabled = !source;
    if (!source) capture.title = "Open a web page to capture a region.";
    capture.addEventListener("click", async () => {
      capture.disabled = true;
      showError();
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: selectRegion,
          args: [tab.url, currentKey]
        });
        window.close();
      } catch (error) {
        showError(error.message);
      } finally {
        capture.disabled = false;
      }
    });
    document.querySelector("#open-project").addEventListener("click", async () => {
      try {
        const url = chrome.runtime.getURL("project.html");
        await chrome.tabs.create({ url });
        window.close();
      } catch (error) {
        showError(error.message);
      }
    });
    const header = document.querySelector("header");
    new ResizeObserver(() => {
      document.body.style.setProperty("--popup-header-height", `${header.offsetHeight + 8}px`);
    }).observe(header);
  }

  picker.addEventListener("change", () => mutate(() => selectProject(picker.value)));
  document.querySelector("#new-project").addEventListener("click", () => {
    name.value = "";
    name.setCustomValidity("");
    newDialog.showModal();
  });
  name.addEventListener("input", () => name.setCustomValidity(""));
  for (const dialog of [newDialog, removeDialog]) {
    dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
  }
  newDialog.addEventListener("submit", event => {
    event.preventDefault();
    const projectTitle = name.value.trim();
    if (!projectTitle) {
      name.setCustomValidity("Enter a project name.");
      name.reportValidity();
      return;
    }
    newDialog.close();
    mutate(() => createProject(projectTitle));
  });

  removeDialog.addEventListener("submit", event => {
    event.preventDefault();
    const id = removeId;
    removeDialog.close();
    mutate(() => removeCapture(id)).then(() => {
      if (document.activeElement !== document.body) return;
      (list.querySelector(".remove-capture") ?? picker).focus();
    });
  });

  download.addEventListener("click", async () => {
    const key = currentKey;
    showError();
    downloading = true;
    download.disabled = true;
    try {
      await Promise.all([...pendingSaves]);
      if (key === currentKey && [...rendered.values()].some(card => card.unsaved())) {
        throw new Error("Retry saving the note before downloading.");
      }
      await downloadNotes(key);
    } catch (error) {
      showError(error.message);
    } finally {
      downloading = false;
      refreshView();
    }
  });

  await refresh();
  document.querySelector("#controls").hidden = false;
}

async function mutate(operation) {
  showError();
  try {
    await operation();
    changes.postMessage("changed");
  } catch (error) {
    showError(error.message);
  } finally {
    await refreshView();
  }
}

async function refresh() {
  const version = ++refreshVersion;
  const { key, projects, slides } = await getWorkspace();
  if (version !== refreshVersion) return;
  const project = projects.find(project => project.key === key);
  if (key !== currentKey) {
    if (removeDialog.open) removeDialog.close();
    if (currentKey) window.scrollTo(0, 0);
    currentKey = key;
  }
  title.textContent = project.title;
  title.title = project.title;
  count.textContent = `${slides.length} ${slides.length === 1 ? "capture" : "captures"}`;
  if (picker.options.length !== projects.length) {
    const sorted = projects.sort((a, b) => a.title.localeCompare(b.title));
    picker.replaceChildren(...sorted.map(project => new Option(project.title, project.key)));
  }
  picker.value = key;
  download.disabled = downloading || !slides.length;
  message.textContent = popup
    ? "Start a capture on any web page to add it to this project."
    : "Open Web Notes on a web page and start a capture to add it here.";
  message.hidden = Boolean(slides.length);

  const ids = new Set(slides.map(slide => slide.id));
  for (const [id, card] of rendered) {
    if (ids.has(id)) continue;
    if (removeDialog.open && removeId === id) removeDialog.close();
    card.remove();
    rendered.delete(id);
  }
  for (const [index, slide] of slides.entries()) {
    const card = rendered.get(slide.id) ?? addSlide(slide, project.url);
    card.update(slide, index + 1);
  }
}

function addSlide(slide, sourceUrl) {
  const item = document.createElement("li");
  const heading = document.createElement("h2");
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove-capture";
  remove.textContent = "×";
  remove.addEventListener("click", () => {
    removeId = slide.id;
    removeDialog.showModal();
  });
  const cardHeader = document.createElement("div");
  cardHeader.className = "card-header";
  cardHeader.append(heading, remove);

  const image = document.createElement("img");
  if (slide.width && slide.height) {
    image.width = slide.width;
    image.height = slide.height;
  }
  imageIds.set(image, slide.id);
  images.observe(image);

  const reference = document.createElement("p");
  reference.className = "reference";
  const url = slide.referenceUrl ?? sourceUrl;
  if (url) {
    const link = document.createElement("a");
    link.href = url;
    link.textContent = link.href;
    link.title = link.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    reference.append("Source ", link);
  } else {
    reference.hidden = true;
  }

  const label = document.createElement("label");
  label.htmlFor = `notes-${slide.id}`;
  label.textContent = "Notes";
  const notes = document.createElement("textarea");
  notes.id = label.htmlFor;
  notes.placeholder = "Write a note…";
  notes.value = slide.notes;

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
  function persist() {
    const current = ++revision;
    pending = true;
    status.textContent = "Saving…";
    retry.hidden = true;

    const saved = chrome.runtime.sendMessage({ type: "save-notes", id: slide.id, notes: notes.value })
      .then(result => {
        if (!result?.ok) throw new Error(result?.error);
        if (current === revision) {
          pending = false;
          status.textContent = "Saved";
          refreshView();
        }
      })
      .catch(() => {
        if (current === revision) {
          pending = false;
          status.textContent = "Could not save";
          retry.hidden = false;
        }
      })
      .finally(() => pendingSaves.delete(saved));
    pendingSaves.add(saved);
  }

  notes.addEventListener("input", persist);
  retry.addEventListener("click", persist);
  const card = {
    unsaved: () => pending || !retry.hidden,
    update(slide, number) {
      heading.textContent = `Capture ${number}`;
      remove.setAttribute("aria-label", `Remove capture ${number}`);
      remove.title = `Remove capture ${number}`;
      if (image.alt !== "Capture image unavailable") image.alt = `Captured region ${number}`;
      notes.setAttribute("aria-label", `Notes for capture ${number}`);
      if (!card.unsaved() && notes.value !== slide.notes) notes.value = slide.notes;
    },
    remove() {
      images.unobserve(image);
      item.remove();
    }
  };
  rendered.set(slide.id, card);
  item.append(cardHeader, image, reference, label, notes, status, retry);
  list.append(item);
  return card;
}

init().catch(error => showError(error.message));
