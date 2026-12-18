let connection;

function database() {
  connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("page-capture-notes", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("projects", { keyPath: "key" });
      const slides = db.createObjectStore("slides", { keyPath: "id", autoIncrement: true });
      slides.createIndex("project", "key");
      db.createObjectStore("images");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return connection;
}

function resultOf(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function getProject(key) {
  const db = await database();
  const transaction = db.transaction(["projects", "slides"], "readonly");
  const [project, slides] = await Promise.all([
    resultOf(transaction.objectStore("projects").get(key)),
    resultOf(transaction.objectStore("slides").index("project").getAll(key))
  ]);
  return { project, slides };
}

export async function getImage(id) {
  const db = await database();
  return resultOf(db.transaction("images").objectStore("images").get(id));
}

export async function appendCapture(project, image, referenceUrl, dimensions) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(["projects", "slides", "images"], "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.objectStore("projects").put(project);
    const request = transaction.objectStore("slides").add({
      key: project.key, notes: "", referenceUrl, ...dimensions
    });
    request.onsuccess = () => transaction.objectStore("images").add(image, request.result);
  });
}

export async function saveNotes(id, notes) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("slides", "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Capture is unavailable."));
    const slides = transaction.objectStore("slides");
    const request = slides.get(id);
    request.onsuccess = () => {
      if (!request.result) {
        transaction.abort();
        return;
      }
      slides.put({ ...request.result, notes });
    };
  });
}
