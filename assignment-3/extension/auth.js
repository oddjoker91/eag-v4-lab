// Sign in with GitHub's device flow, which needs no secret. The app can only reach the digest-state repo.
import { CLIENT_ID } from "./config.js";

const { local, session } = chrome.storage;
export const account = async () => (await local.get("account")).account ?? null;

async function post(path, fields) {
  let response;
  try {
    response = await fetch("https://github.com/login/" + path, {
      method: "POST", headers: { Accept: "application/json" }, credentials: "omit", signal: AbortSignal.timeout(25_000),
      body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }),
    });
  } catch { throw new Error("Couldn’t reach GitHub."); }
  if (response.status >= 500 || response.status === 429) throw new Error("GitHub is busy. Try again in a minute.");
  return response.json().catch(() => ({ error: "unreadable" }));
}
const tokens = reply => ({ token: reply.access_token, refresh: reply.refresh_token ?? null, expires: reply.expires_in ? Date.now() + reply.expires_in * 1000 : null });

export async function requestCode() {
  const reply = await post("device/code", {});
  if (!reply.device_code) throw new Error("GitHub didn’t accept the sign-in. Check that Device Flow is enabled for the Digest app.");
  return reply;
}

export async function waitForSignIn({ device_code, interval = 5, expires_in = 900 }, signal) {
  const end = Date.now() + expires_in * 1000;
  while (Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, interval * 1000));
    if (signal.aborted) return null;
    const reply = await post("oauth/access_token", { device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }).catch(() => ({ error: "authorization_pending" }));
    if (reply.access_token) return tokens(reply);
    if (reply.error === "slow_down") interval = reply.interval ?? interval + 5;
    else if (reply.error === "access_denied") throw new Error("Sign-in was cancelled on GitHub.");
    else if (reply.error === "expired_token") break;
    else if (reply.error !== "authorization_pending") throw new Error("GitHub couldn’t finish the sign-in. Try again.");
  }
  throw new Error("The code expired. Sign in again for a new one.");
}

export async function signOut() {
  await local.remove(["account", "fresh"]);
  await session.clear();
}

// Tokens last 8 hours and each refresh replaces both, so only one page may refresh at a time.
export async function currentToken(rejected) {
  const good = entry => entry && entry.token !== rejected && !(entry.expires && entry.expires < Date.now() + 120_000);
  const now = await account();
  if (!now) throw new Error("Sign in with GitHub first.");
  if (good(now)) return now.token;
  return navigator.locks.request("refresh-token", async () => {
    const latest = await account();
    if (!latest) throw new Error("Sign in with GitHub first.");
    if (good(latest)) return latest.token;
    const reply = latest.refresh ? await post("oauth/access_token", { grant_type: "refresh_token", refresh_token: latest.refresh }) : {};
    if (!reply.access_token) {
      await signOut();
      throw new Error("Your GitHub sign-in ended. Sign in again.");
    }
    const next = { ...latest, ...tokens(reply) };
    await local.set({ account: next });
    return next.token;
  });
}
