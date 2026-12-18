import { openSummaryModel, previewBullets, summarizeProject } from "./summary.js";
import { saveProjectSummary } from "./storage.js";
import { providers } from "./providers.js";

export function setupSummary(button, onSave) {
  const dialog = document.querySelector("#summary-dialog");
  const form = document.querySelector("#summary-form");
  const providerLabel = document.querySelector("#summary-provider");
  const disclosure = document.querySelector("#summary-disclosure");
  const source = document.querySelector("#summary-source");
  const status = document.querySelector("#summary-status");
  const result = document.querySelector("#summary-result");
  const generate = document.querySelector("#summary-generate");
  const save = document.querySelector("#summary-save");
  const cancel = document.querySelector("#summary-cancel");
  const projectSummary = document.querySelector("#project-summary");
  const projectSummaryText = document.querySelector("#project-summary-text");
  let project;
  let controller;
  let saving = false;
  let captureCount = 0;
  let hasSavedNotes = false;
  let provider;
  let opened = false;
  const autoOpen = new URLSearchParams(location.search).get("ai") === "1";

  function updateControls() {
    const inactive = Boolean(controller) || saving;
    source.disabled = inactive;
    generate.disabled = inactive || !captureCount;
    generate.textContent = project?.summary ? "Re-generate" : "Generate";
    result.readOnly = inactive;
    save.disabled = inactive || !result.value.trim() || result.value.trim() === project?.summary;
    cancel.textContent = controller ? "Stop" : "Close";
  }

  function showResult(text) {
    if (result.value === text) return;
    const scroll = result.scrollTop;
    const follow = result.scrollHeight - result.clientHeight - scroll < 4;
    result.value = text;
    result.scrollTop = follow ? result.scrollHeight : scroll;
  }

  function close() {
    controller?.abort();
    controller = null;
    dialog.close();
  }

  function open() {
    opened = true;
    showResult(project?.summary ?? "");
    status.textContent = captureCount ? "" : "Add a capture to generate a summary.";
    updateControls();
    dialog.showModal();
  }

  button.addEventListener("click", () => {
    if (provider) open();
    else location.assign("ai-settings.html");
  });
  window.addEventListener("pagehide", () => controller?.abort());
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    close();
  });
  cancel.addEventListener("click", () => {
    if (controller) controller.abort();
    else close();
  });
  result.addEventListener("input", updateControls);

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (controller || saving || !project || !provider || !captureCount) return;
    if (source.value === "notes" && !hasSavedNotes) {
      status.textContent = "Save at least one note before summarizing saved notes.";
      return;
    }
    const projectKey = project.key;
    const selectedSource = source.value;
    const run = new AbortController();
    const previous = result.value;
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
        provider,
        images: selectedSource !== "notes",
        signal,
        progress
      });
      const text = await summarizeProject({
        projectKey, source: selectedSource, model, signal, progress,
        preview(raw) {
          if (signal.aborted || controller !== run) return;
          const bullets = previewBullets(raw);
          if (bullets) showResult(bullets);
        }
      });
      if (signal.aborted || controller !== run) return;
      await saveProjectSummary(projectKey, text);
      if (controller === run) {
        project = { ...project, summary: text };
        showResult(text);
        progress("Summary added at the end of the project.");
      }
      onSave();
    } catch (error) {
      if (controller === run) {
        showResult(previous);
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

  return (next, count, savedNotes, nextProvider) => {
    if (dialog.open) {
      if (project?.key !== next?.key || !nextProvider) close();
      else if (provider !== nextProvider) controller?.abort();
    }
    if (dialog.open && !controller && result.value === (project?.summary ?? "")) {
      showResult(next?.summary ?? "");
    }
    project = next;
    captureCount = count;
    hasSavedNotes = savedNotes;
    provider = nextProvider;
    const selected = providers.get(provider);
    providerLabel.textContent = selected?.label ?? "";
    disclosure.hidden = !selected?.origin;
    disclosure.textContent = selected?.origin
      ? `${selected.label} sends your selected notes or screenshots to ${selected.recipient} using your saved API key.`
      : "";
    projectSummary.hidden = !project?.summary;
    if (projectSummaryText.textContent !== (project?.summary ?? "")) {
      projectSummaryText.textContent = project?.summary ?? "";
    }
    if (autoOpen && !opened && provider) open();
    if (dialog.open) updateControls();
  };
}
