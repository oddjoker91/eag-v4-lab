// Checks digest-state for a new edition and keeps the badge right. It never fetches sources or calls AI.
import { applyFresh, mergeReads, unread } from "./posts.js";
import { account } from "./auth.js";
import { editFile, listReads, readFile } from "./remote.js";

const { local, session } = chrome.storage;
let polling;
let saving;

export async function poll() {
  if (!await account()) return;
  const { etags = {}, reads = {} } = await session.get(["etags", "reads"]);
  const update = { checkedAt: Date.now(), syncError: null };
  const get = async (name, path) => {
    const { value, etag } = await readFile(path, etags[name]);
    if (value !== undefined) { update[name] = value; etags[name] = etag; }
  };
  const getReads = async () => {
    const { value: files, etag } = await listReads(etags.reads);
    if (!files) return;
    const next = {};
    await Promise.all(files.filter(({ path }) => path.endsWith(".enc")).map(async ({ path, sha }) => {
      next[path] = reads[path]?.sha === sha ? reads[path] : { sha, value: (await readFile(path)).value };
    }));
    update.reads = next;
    etags.reads = etag;
  };
  try {
    await Promise.all([get("edition", "editions/latest.enc"), get("sources", "sources.enc"), get("run", "run-status.json"), getReads()]);
    update.etags = etags;
  } catch (error) { update.syncError = error.message; }
  await session.set(update);
}
const pollOnce = () => polling ??= poll().finally(() => { polling = undefined; });

async function saveReads() {
  const { device, myReads, readsDirty } = await local.get(["device", "myReads", "readsDirty"]);
  if (!readsDirty || !await account()) return;
  await local.set({ readsDirty: false });
  try { await editFile(`reads/${device}.enc`, () => myReads); }
  catch (error) {
    await local.set({ readsDirty: true });
    await session.set({ syncError: error.message });
    await chrome.alarms.create("save-reads", { delayInMinutes: 2 });
  }
}
const saveReadsOnce = () => saving ??= saveReads().finally(() => { saving = undefined; });

// Counts sources with news, so one busy source can't keep it at 99+.
async function showBadge() {
  const [{ edition, reads = {} }, { myReads, account: signedIn, fresh }] = await Promise.all([session.get(["edition", "reads"]), local.get(["myReads", "account", "fresh"])]);
  let text = "";
  let title = "Digest";
  if (signedIn && edition) {
    const read = mergeReads([myReads, ...Object.values(reads).map(file => file.value)]);
    const count = edition.sources.map(source => applyFresh(source, fresh?.[source.id], edition.builtAt)).filter(source => unread(source.posts, read[source.id], Date.now()).length).length;
    if (count) { text = String(count); title = `Digest: ${count} with new posts`; }
  }
  await chrome.action.setBadgeBackgroundColor({ color: "#3d329b" });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
}

async function start() {
  if (!await chrome.alarms.get("poll")) await chrome.alarms.create("poll", { periodInMinutes: 5 });
  await showBadge();
  // The edition is kept in memory only, so fetch it again after Chrome restarts.
  await pollOnce();
}
chrome.runtime.onInstalled.addListener(() => { local.remove("vault"); start(); });
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener(({ name }) => name === "poll" ? pollOnce() : name === "save-reads" ? saveReadsOnce() : undefined);
chrome.storage.onChanged.addListener((changes, area) => {
  if (changes.edition || changes.reads || changes.myReads || changes.account || changes.fresh) showBadge();
  // Waits a little, so reading ten posts makes one save instead of ten.
  if (area === "local" && changes.readsDirty?.newValue) chrome.alarms.create("save-reads", { delayInMinutes: 0.5 });
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message?.type !== "poll") return;
  pollOnce().then(() => reply(true));
  return true;
});
