// IndexedDB belongs to the extension origin. YouTube content scripts use the page's origin.
function connect() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("subscription-topic-settings", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readRecord(key) {
  const db = await connect();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("settings").objectStore("settings").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function writeSettings(settings) {
  const db = await connect();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction("settings", "readwrite");
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore("settings").put(settings, "providers");
    });
  } finally {
    db.close();
  }
}

export async function readSettings() {
  return (await readRecord("providers")) ?? { provider: "gemini", keys: {} };
}

export async function readSavedTopics(key) {
  const entries = await readRecord("topic-results");
  return entries?.find(entry => entry.key === key)?.topics;
}

export function readSearchResults(key) {
  return readRecord(key);
}

export async function saveSearchResults(key, videos, refresh) {
  const db = await connect();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("settings", "readwrite");
      const store = transaction.objectStore("settings");
      let saved = videos;
      transaction.oncomplete = () => resolve(saved);
      transaction.onabort = () => reject(transaction.error);
      const request = store.get(key);
      request.onsuccess = () => {
        if (!refresh && request.result !== undefined) saved = request.result;
        else store.put(videos, key);
      };
    });
  } finally {
    db.close();
  }
}
