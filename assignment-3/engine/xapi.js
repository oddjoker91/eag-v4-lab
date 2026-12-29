// Official X API, using your own token. X bills each post it returns, so this
// asks only for posts newer than the last one and stops at your monthly limit.
import { xPosts } from "../extension/posts.js";

export const POST_PRICE = 0.005; // docs.x.com/x-api/getting-started/pricing, checked 23 Dec 2026
export const month = now => new Date(now).toISOString().slice(0, 7);

async function call(path, token) {
  let response;
  try {
    response = await fetch("https://api.x.com/2/" + path, { headers: { Authorization: "Bearer " + token }, credentials: "omit", signal: AbortSignal.timeout(20_000) });
  } catch { throw new Error("Couldn’t reach the X API."); }
  if (response.status === 401) throw new Error("X rejected the API token. Replace the X_TOKEN secret.");
  if (response.status === 402) throw new Error("Your X API credits have run out.");
  if (response.status === 429) throw new Error("X’s rate limit was reached. Try again later.");
  if (!response.ok) throw new Error(`X refused the request (HTTP ${response.status}). Check your API access and credits.`);
  return response.json();
}

export async function fetchXApi(source, token, room) {
  const query = "tweet.fields=created_at,public_metrics,note_tweet";
  const list = source.url.match(/lists\/(\d+)/)?.[1];
  if (list) {
    const reply = await call(`lists/${list}/tweets?max_results=${Math.min(20, room)}&${query}`, token);
    return { posts: xPosts(reply), billed: reply.data?.length ?? 0 };
  }
  if (room < 5) return { posts: [], billed: 0, full: true }; // 5 is the smallest page X allows
  const name = source.url.split("/").pop();
  const userId = source.userId ?? (await call("users/by/username/" + name, token)).data?.id;
  if (!userId) throw new Error("X has no account with that name.");
  const since = source.since ? "&since_id=" + source.since : "";
  const size = Math.min(source.since ? 50 : 10, room);
  const reply = await call(`users/${userId}/tweets?max_results=${size}&exclude=replies&${query}${since}`, token);
  return {
    posts: xPosts(reply, name), billed: reply.data?.length ?? 0,
    update: { userId, since: reply.meta?.newest_id ?? source.since },
  };
}
