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

export async function ensureProject(preferredKey) {
  await write(["projects", "slides", "settings"], async transaction => {
    const settings = transaction.objectStore("settings");
    if (await resultOf(settings.get("currentProject"))) return;
    const projects = transaction.objectStore("projects");
    const preferred = preferredKey && await resultOf(projects.get(preferredKey));
    const latest = preferred ? null : await resultOf(transaction.objectStore("slides").openCursor(null, "prev"));
    let key = preferred?.key ?? latest?.value.key;
    if (!key) {
      key = crypto.randomUUID();
      await resultOf(projects.add({ key, title: "Research notes" }));
    }
    await resultOf(settings.put(key, "currentProject"));
  });
}

export async function getWorkspace() {
  const db = await database();
  const transaction = db.transaction(["settings", "projects", "slides"]);
  const [key, projects] = await Promise.all([
    resultOf(transaction.objectStore("settings").get("currentProject")),
    resultOf(transaction.objectStore("projects").getAll())
  ]);
  const slides = await resultOf(transaction.objectStore("slides").index("project").getAll(key));
  return { key, projects, slides };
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

export async function removeCapture(id) {
  await write(["slides", "images"], async transaction => {
    await Promise.all([
      resultOf(transaction.objectStore("slides").delete(id)),
      resultOf(transaction.objectStore("images").delete(id))
    ]);
  });
}
