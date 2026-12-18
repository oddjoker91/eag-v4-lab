import { downloadNotes } from "./export.js";
import { selectRegion } from "./selection.js";
import { createProject, deleteProject, getImage, getWorkspace, removeCapture, selectProject } from "./storage.js";
import { setupSummary } from "./summary-view.js";

const popup = document.body.classList.contains("popup");
const popupCaptureLimit = 5;
const title = document.querySelector("#title");
const count = document.querySelector("#count");
const message = document.querySelector("#message");
const error = document.querySelector("#error");
const list = document.querySelector("#slides");
const picker = document.querySelector("#projects");
const download = document.querySelector("#download");
const capture = document.querySelector("#capture");
const newProject = document.querySelector("#new-project");
const deleteButton = document.querySelector("#delete-project");
const newDialog = document.querySelector("#new-dialog");
const name = document.querySelector("#project-name");
const removeDialog = document.querySelector("#remove-dialog");
const deleteDialog = document.querySelector("#delete-dialog");
const summaryButton = document.querySelector("#ai-summary");
const aiLabel = document.querySelector("#ai-label");
const rendered = new Map();
const pendingDrafts = new Set();
const changes = new BroadcastChannel("capture-notes");
let currentKey;
let refreshVersion = 0;
let removeId;
let downloading = false;
let canCapture = false;
let startingCapture = false;
let syncSummary;
let aiProvider;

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
  canCapture = /^https?:\/\//.test(tab?.url ?? "");
  changes.onmessage = refreshView;
  window.addEventListener("focus", refreshView);
  if (!popup) {
    syncSummary = setupSummary(summaryButton, () => {
      changes.postMessage("changed");
      refreshView();
    });
  }

  if (popup) {
    capture.addEventListener("click", async () => {
      startingCapture = true;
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
        startingCapture = false;
        capture.disabled = !currentKey || !canCapture;
      }
    });
    async function openPage(path) {
      try {
        await chrome.tabs.create({ url: chrome.runtime.getURL(path) });
        window.close();
      } catch (error) {
        showError(error.message);
      }
    }
    document.querySelector("#open-project").addEventListener("click", () => openPage("project.html"));
    summaryButton.addEventListener("click", () => openPage(aiProvider ? "project.html?ai=1" : "ai-settings.html"));
    const header = document.querySelector("header");
    new ResizeObserver(() => {
      document.body.style.setProperty("--popup-header-height", `${header.offsetHeight + 8}px`);
    }).observe(header);
  }

  picker.addEventListener("change", () => mutate(() => selectProject(picker.value)));
  newProject.addEventListener("click", () => {
    name.value = "";
    name.setCustomValidity("");
    newDialog.showModal();
  });
  name.addEventListener("input", () => name.setCustomValidity(""));
  for (const dialog of [newDialog, removeDialog, deleteDialog]) {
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

  deleteButton.addEventListener("click", () => {
    document.querySelector("#delete-description").textContent =
      `Delete “${title.textContent}” and all its captures and notes?`;
    deleteDialog.showModal();
  });
  deleteDialog.addEventListener("submit", event => {
    event.preventDefault();
    const key = currentKey;
    deleteDialog.close();
    mutate(() => deleteProject(key)).then(() => {
      if (!currentKey && document.activeElement === document.body) {
        (picker.disabled ? newProject : picker).focus();
      }
    });
  });

  download.addEventListener("click", async () => {
    const key = currentKey;
    showError();
    downloading = true;
    download.disabled = true;
    try {
      await Promise.all([...pendingDrafts]);
      if (key === currentKey && [...rendered.values()].some(card => card.unsaved())) {
        throw new Error("Save your draft notes before downloading.");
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
  const { key, projects, slides, total, aiProvider: provider } = await getWorkspace(popup ? popupCaptureLimit : undefined);
  if (version !== refreshVersion) return;
  const project = projects.find(project => project.key === key);
  if (key !== currentKey) {
    if (removeDialog.open) removeDialog.close();
    if (deleteDialog.open) deleteDialog.close();
    if (currentKey) window.scrollTo(0, 0);
    currentKey = key;
  }
  title.textContent = project?.title ?? "Choose a project";
  title.title = project?.title ?? "";
  if (!project) count.textContent = "";
  else if (total > slides.length) count.textContent = `Latest ${slides.length} of ${total} captures`;
  else count.textContent = `${total} ${total === 1 ? "capture" : "captures"}`;
  const available = new Set(projects.map(project => project.key));
  if (picker.options.length !== projects.length + 1
      || [...picker.options].some(option => option.value && !available.has(option.value))) {
    const sorted = projects.sort((a, b) => a.title.localeCompare(b.title));
    const placeholder = new Option("Select a project", "");
    placeholder.disabled = true;
    picker.replaceChildren(placeholder, ...sorted.map(project => new Option(project.title, project.key)));
  }
  picker.disabled = !projects.length;
  picker.value = key ?? "";
  newProject.classList.toggle("secondary", Boolean(project));
  deleteButton.hidden = !project;
  if (capture) {
    capture.disabled = !project || !canCapture || startingCapture;
    capture.title = !project ? "Create or choose a project first."
      : canCapture ? "Capture a region" : "Open a web page to capture a region.";
  }
  download.disabled = downloading || !slides.length;
  aiProvider = provider;
  aiLabel.textContent = provider ? "AI summary" : "Enable AI";
  summaryButton.disabled = false;
  if (!popup) syncSummary(project, total, slides.some(slide => slide.notes.trim()), provider);
  message.textContent = !project
    ? "Create a named project or choose an existing one to start collecting captures."
    : popup
    ? "Choose Capture on any web page to add it to this project."
    : "Open Web Notes on a web page and choose Capture to add it here.";
  message.hidden = Boolean(slides.length);

  const ids = new Set(slides.map(slide => slide.id));
  for (const [id, card] of rendered) {
    if (ids.has(id)) continue;
    if (removeDialog.open && removeId === id) removeDialog.close();
    card.remove();
    rendered.delete(id);
  }
  let next = list.firstElementChild;
  const offset = total - slides.length;
  for (const [index, slide] of slides.entries()) {
    const card = rendered.get(slide.id) ?? addSlide(slide, project?.url);
    card.update(slide, offset + index + 1);
    if (card.element !== next) list.insertBefore(card.element, next);
    next = card.element.nextElementSibling;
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
  notes.value = slide.draft ?? slide.notes;

  const status = document.createElement("p");
  status.className = "note-status";
  status.setAttribute("role", "status");
  const save = document.createElement("button");
  save.type = "button";
  save.className = "secondary save-note";
  save.textContent = "Save note";
  const actions = document.createElement("div");
  actions.className = "note-actions";
  actions.append(status, save);

  let saved = slide.notes;
  let hasSaved = Boolean(saved);
  let revision = 0;
  let draftPending = false;
  let draftFailed = false;
  let draftRequest;
  let saving = false;
  let saveError = "";

  function showNoteStatus() {
    const changed = notes.value !== saved;
    save.disabled = saving || (!changed && !draftFailed);
    let text = saveError;
    if (saving) text = "Saving…";
    else if (!text && draftFailed) text = "Could not keep draft";
    else if (!text && changed) text = "Unsaved changes";
    else if (!text && hasSaved) text = "Saved";
    if (status.textContent !== text) status.textContent = text;
  }

  async function sendNoteChange(type, value) {
    const result = await chrome.runtime.sendMessage({ type, id: slide.id, notes: value });
    if (!result?.ok) throw new Error(result?.error || "Could not save note.");
  }

  function keepDraft() {
    const current = ++revision;
    draftPending = true;
    draftFailed = false;
    saveError = "";
    showNoteStatus();
    const request = sendNoteChange("save-draft", notes.value)
      .catch(() => { if (current === revision) draftFailed = true; })
      .finally(() => {
        pendingDrafts.delete(request);
        if (current !== revision) return;
        draftPending = false;
        showNoteStatus();
        if (!draftFailed) refreshView();
      });
    draftRequest = request;
    pendingDrafts.add(request);
    return request;
  }

  notes.addEventListener("input", keepDraft);
  save.addEventListener("click", async () => {
    const value = notes.value;
    saving = true;
    notes.readOnly = true;
    saveError = "";
    showNoteStatus();
    try {
      await draftRequest;
      if (draftFailed) await keepDraft();
      if (draftFailed) throw new Error("Could not keep draft. Try saving again.");
      await sendNoteChange("save-notes", value);
      saved = value;
      hasSaved = true;
    } catch (error) {
      saveError = error.message;
    } finally {
      notes.readOnly = false;
      saving = false;
      showNoteStatus();
      refreshView();
    }
  });
  const card = {
    element: item,
    unsaved: () => saving || draftPending || draftFailed || notes.value !== saved,
    update(slide, number) {
      heading.textContent = `Capture ${number}`;
      remove.setAttribute("aria-label", `Remove capture ${number}`);
      remove.title = `Remove capture ${number}`;
      if (image.alt !== "Capture image unavailable") image.alt = `Captured region ${number}`;
      notes.setAttribute("aria-label", `Notes for capture ${number}`);
      if (!saving) {
        saved = slide.notes;
        hasSaved ||= Boolean(saved);
      }
      if (!saving && !draftPending && !draftFailed) {
        const value = slide.draft ?? saved;
        if (notes.value !== value) notes.value = value;
      }
      showNoteStatus();
    },
    remove() {
      images.unobserve(image);
      item.remove();
    }
  };
  rendered.set(slide.id, card);
  item.append(cardHeader, image, reference, label, notes, actions);
  return card;
}

init().catch(error => showError(error.message));
