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

export async function saveTopics(key, topics) {
  const db = await connect();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("settings", "readwrite");
      const store = transaction.objectStore("settings");
      let saved = topics;
      transaction.oncomplete = () => resolve(saved);
      transaction.onabort = () => reject(transaction.error);
      const request = store.get("topic-results");
      request.onsuccess = () => {
        const entries = request.result ?? [];
        const existing = entries.find(entry => entry.key === key);
        if (existing) {
          saved = existing.topics;
          return;
        }
        store.put([{ key, topics }, ...entries.slice(0, 23)], "topic-results");
      };
    });
  } finally {
    db.close();
  }
}
