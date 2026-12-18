import { providers } from "./providers.js";

let connection;

function database() {
  connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("page-capture-notes", 2);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (oldVersion < 1) {
        db.createObjectStore("projects", { keyPath: "key" });
        const slides = db.createObjectStore("slides", { keyPath: "id", autoIncrement: true });
        slides.createIndex("project", "key");
        db.createObjectStore("images");
      }
      db.createObjectStore("settings");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      connection = undefined;
      reject(request.error);
    };
    request.onblocked = () => reject(new Error("Close other Web Notes views and reopen the extension to finish updating."));
  });
  return connection;
}

function resultOf(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(stores, operation) {
  const db = await database();
  const transaction = db.transaction(stores, "readwrite");
  const done = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error("The change could not be saved."));
  });
  try {
    await operation(transaction);
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // An IndexedDB request error can abort the transaction first.
    }
    await done.catch(() => {});
    throw error;
  }
  await done;
}

function latestCaptures(index, key, limit) {
  return new Promise((resolve, reject) => {
    const recent = [];
    const request = index.openCursor(key, "prev");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) recent.push(cursor.value);
      if (!cursor || recent.length === limit) resolve(recent.reverse());
      else cursor.continue();
    };
  });
}

export async function getCurrentProjectKey() {
  const db = await database();
  return resultOf(db.transaction("settings").objectStore("settings").get("currentProject"));
}

export async function getWorkspace(limit) {
  const db = await database();
  const transaction = db.transaction(["settings", "projects", "slides"]);
  const settings = transaction.objectStore("settings");
  const [key, projects, ai] = await Promise.all([
    resultOf(settings.get("currentProject")),
    resultOf(transaction.objectStore("projects").getAll()),
    resultOf(settings.get("ai"))
  ]);
  const aiProvider = ai?.provider ?? null;
  if (key === undefined) return { key, projects, slides: [], total: 0, aiProvider };
  const captures = transaction.objectStore("slides").index("project");
  if (limit === undefined) {
    const slides = await resultOf(captures.getAll(key));
    return { key, projects, slides, total: slides.length, aiProvider };
  }
  const [slides, total] = await Promise.all([
    latestCaptures(captures, key, limit),
    resultOf(captures.count(key))
  ]);
  return { key, projects, slides, total, aiProvider };
}

export async function readAISettings() {
  const db = await database();
  const settings = await resultOf(db.transaction("settings").objectStore("settings").get("ai"));
  return normalizeAISettings(settings);
}

export async function readBenchmark() {
  const db = await database();
  return resultOf(db.transaction("settings").objectStore("settings").get("benchmark"));
}

export async function saveBenchmark(report) {
  await write(["settings"], transaction => resultOf(transaction.objectStore("settings").put(report, "benchmark")));
}

function normalizeAISettings({ provider, geminiKey, keys = {} } = {}) {
  return {
    provider,
    keys: { ...(geminiKey ? { gemini: geminiKey } : {}), ...keys }
  };
}

async function updateAISettings(update) {
  await write(["settings"], async transaction => {
    const store = transaction.objectStore("settings");
    const settings = normalizeAISettings(await resultOf(store.get("ai")));
    update(settings);
    await resultOf(store.put(settings, "ai"));
  });
}

export function enableAI(provider, replacementKey) {
  return updateAISettings(settings => {
    const selected = providers.get(provider);
    if (!selected) throw new Error("Choose an AI provider.");
    if (selected.origin) {
      const key = replacementKey || settings.keys[provider];
      if (!key || !/^[!-~]+$/.test(key)) throw new Error(`Enter a valid ${selected.label} API key.`);
      settings.keys[provider] = key;
    }
    settings.provider = provider;
  });
}

export function removeAIKey(provider) {
  return updateAISettings(settings => {
    delete settings.keys[provider];
    if (settings.provider === provider) delete settings.provider;
  });
}

export function disableAI() {
  return updateAISettings(settings => { delete settings.provider; });
}

export async function createProject(title) {
  const key = crypto.randomUUID();
  await write(["projects", "settings"], async transaction => {
    const projects = transaction.objectStore("projects");
    const existing = await resultOf(projects.getAll());
    if (existing.some(project => project.title.toLowerCase() === title.toLowerCase())) {
      throw new Error("A project with that name already exists.");
    }
    await resultOf(projects.add({ key, title }));
    await resultOf(transaction.objectStore("settings").put(key, "currentProject"));
  });
}

export async function selectProject(key) {
  await write(["projects", "settings"], async transaction => {
    if (!await resultOf(transaction.objectStore("projects").getKey(key))) {
      throw new Error("Project is unavailable.");
    }
    await resultOf(transaction.objectStore("settings").put(key, "currentProject"));
  });
}

export async function getImage(id) {
  const db = await database();
  return resultOf(db.transaction("images").objectStore("images").get(id));
}

export async function getProjectExport(key) {
  const db = await database();
  const transaction = db.transaction(["projects", "slides", "images"]);
  const [project, slides] = await Promise.all([
    resultOf(transaction.objectStore("projects").get(key)),
    resultOf(transaction.objectStore("slides").index("project").getAll(key))
  ]);
  const images = transaction.objectStore("images");
  const captures = await Promise.all(slides.map(async slide => ({
    ...slide, image: await resultOf(images.get(slide.id))
  })));
  return { project, captures };
}

export async function appendCapture(key, image, referenceUrl, dimensions) {
  await write(["projects", "slides", "images"], async transaction => {
    if (!await resultOf(transaction.objectStore("projects").getKey(key))) {
      throw new Error("Project is unavailable.");
    }
    const id = await resultOf(transaction.objectStore("slides").add({
      key, notes: "", referenceUrl, ...dimensions
    }));
    await resultOf(transaction.objectStore("images").add(image, id));
  });
}

async function updateCapture(id, update) {
  await write(["slides"], async transaction => {
    const slides = transaction.objectStore("slides");
    const slide = await resultOf(slides.get(id));
    if (!slide) throw new Error("Capture is unavailable.");
    update(slide);
    await resultOf(slides.put(slide));
  });
}

export function saveDraft(id, notes) {
  return updateCapture(id, slide => {
    if (notes === slide.notes) delete slide.draft;
    else slide.draft = notes;
  });
}

export function saveNotes(id, notes) {
  return updateCapture(id, slide => {
    if (notes !== (slide.draft ?? slide.notes)) {
      throw new Error("The draft changed in another view. Review it before saving.");
    }
    slide.notes = notes;
    delete slide.draft;
  });
}

export async function saveProjectSummary(key, summary) {
  await write(["projects"], async transaction => {
    const projects = transaction.objectStore("projects");
    const project = await resultOf(projects.get(key));
    if (!project) throw new Error("Project is unavailable.");
    await resultOf(projects.put({ ...project, summary }));
  });
}

export async function removeCapture(id) {
  await write(["slides", "images"], async transaction => {
    await Promise.all([
      resultOf(transaction.objectStore("slides").delete(id)),
      resultOf(transaction.objectStore("images").delete(id))
    ]);
  });
}

export async function deleteProject(key) {
  if (!key) throw new Error("Choose a project to delete.");
  await write(["projects", "settings", "slides", "images"], async transaction => {
    const slides = transaction.objectStore("slides");
    const images = transaction.objectStore("images");
    const settings = transaction.objectStore("settings");
    const [ids, current] = await Promise.all([
      resultOf(slides.index("project").getAllKeys(key)),
      resultOf(settings.get("currentProject"))
    ]);
    await Promise.all([
      resultOf(transaction.objectStore("projects").delete(key)),
      ...ids.flatMap(id => [resultOf(slides.delete(id)), resultOf(images.delete(id))]),
      ...(current === key ? [resultOf(settings.delete("currentProject"))] : [])
    ]);
  });
}
