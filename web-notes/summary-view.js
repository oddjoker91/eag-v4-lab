import { openSummaryModel, summarizeProject } from "./summary.js";
import { saveProjectSummary } from "./storage.js";

export function setupSummary(button, onSave) {
  const dialog = document.querySelector("#summary-dialog");
  const form = document.querySelector("#summary-form");
  const provider = document.querySelector("#summary-provider");
  const keyField = document.querySelector("#summary-key-field");
  const apiKey = document.querySelector("#summary-api-key");
  const disclosure = document.querySelector("#summary-disclosure");
  const source = document.querySelector("#summary-source");
  const status = document.querySelector("#summary-status");
  const resultField = document.querySelector("#summary-result-field");
  const result = document.querySelector("#summary-result");
  const generate = document.querySelector("#summary-generate");
  const save = document.querySelector("#summary-save");
  const cancel = document.querySelector("#summary-cancel");
  let project;
  let controller;
  let saving = false;
  let captureCount = 0;
  let hasSavedNotes = false;
  let opened = false;
  const autoOpen = new URLSearchParams(location.search).get("ai") === "1";

  function updateControls() {
    const inactive = Boolean(controller) || saving;
    provider.disabled = source.disabled = apiKey.disabled = inactive;
    generate.disabled = inactive || !captureCount;
    result.readOnly = inactive;
    save.disabled = inactive || !result.value.trim() || result.value.trim() === project?.summary;
    cancel.textContent = controller ? "Stop" : "Close";
  }

  function close() {
    controller?.abort();
    controller = null;
    apiKey.value = "";
    dialog.close();
  }

  function open() {
    opened = true;
    result.value = project?.summary ?? "";
    resultField.hidden = !result.value;
    status.textContent = "";
    updateControls();
    dialog.showModal();
  }

  button.addEventListener("click", open);
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    close();
  });
  cancel.addEventListener("click", () => {
    if (controller) controller.abort();
    else close();
  });
  provider.addEventListener("change", () => {
    const online = provider.value === "gemini";
    keyField.hidden = disclosure.hidden = !online;
    apiKey.required = online;
    status.textContent = "";
  });
  result.addEventListener("input", updateControls);

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (controller || saving || !project) return;
    if (source.value === "notes" && !hasSavedNotes) {
      status.textContent = "Save at least one note before summarizing saved notes.";
      return;
    }
    const projectKey = project.key;
    const selectedSource = source.value;
    const run = new AbortController();
    controller = run;
    const { signal } = run;
    status.textContent = "Preparing summary…";
    updateControls();
    const progress = text => {
      if (!signal.aborted && controller === run) status.textContent = text;
    };
    let model;
    try {
      model = await openSummaryModel({
        provider: provider.value,
        key: apiKey.value.trim(),
        images: selectedSource !== "notes",
        signal,
        progress
      });
      const text = await summarizeProject({ projectKey, source: selectedSource, model, signal, progress });
      if (signal.aborted || controller !== run) return;
      result.value = text;
      resultField.hidden = false;
      progress("Summary ready to review.");
    } catch (error) {
      if (controller === run) {
        status.textContent = signal.aborted ? "Generation stopped." : error.message;
      }
    } finally {
      model?.close?.();
      if (controller === run) {
        controller = null;
        updateControls();
      }
    }
  });

  save.addEventListener("click", async () => {
    const target = project;
    const text = result.value.trim();
    saving = true;
    updateControls();
    try {
      await saveProjectSummary(target.key, text);
      if (project?.key === target.key && dialog.open) {
        project = { ...project, summary: text };
        status.textContent = "Summary saved.";
      }
      onSave();
    } catch (error) {
      if (project?.key === target.key && dialog.open) status.textContent = error.message;
    } finally {
      saving = false;
      updateControls();
    }
  });

  return (next, count, savedNotes) => {
    if (project?.key !== next?.key && dialog.open) close();
    if (dialog.open && result.value === (project?.summary ?? "")) {
      result.value = next?.summary ?? "";
      resultField.hidden = !result.value;
    }
    project = next;
    captureCount = count;
    hasSavedNotes = savedNotes;
    button.disabled = !captureCount && !project?.summary;
    if (autoOpen && !opened && !button.disabled) open();
    if (dialog.open) updateControls();
  };
}
