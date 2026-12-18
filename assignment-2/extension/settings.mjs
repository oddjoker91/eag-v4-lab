// IndexedDB belongs to the extension origin. YouTube content scripts use the page's origin.
function connect() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("subscription-topic-settings", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readSettings() {
  const db = await connect();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("settings").objectStore("settings").get("providers");
      request.onsuccess = () => resolve(request.result ?? { provider: "gemini", keys: {} });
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
