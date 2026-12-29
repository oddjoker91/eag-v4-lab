import { safeUrl } from "./posts.js";
import { findChannelId } from "./youtube.js";

async function get(url) {
  let response;
  try {
    response = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? "The site took too long to answer." : "Couldn’t reach the site.");
  }
  if (!response.ok) {
    const error = new Error(`The site refused or failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return response;
}

const parse = (text, type) => new DOMParser().parseFromString(text, type);
const plain = html => parse(html, "text/html").body.textContent.replace(/\s+/g, " ").trim();
const child = (node, ...names) => {
  for (const name of names) {
    const found = [...node.children].find(entry => entry.localName === name && entry.textContent.trim());
    if (found) return found.textContent.trim();
  }
  return "";
};

export function readRss(text, base) {
  const page = parse(text.trim(), "text/xml");
  const root = page.documentElement;
  if (page.querySelector("parsererror") || !["rss", "feed", "RDF"].includes(root.localName)) return null;
  const channel = [...root.children].find(node => node.localName === "channel") ?? root;
  const entries = [...page.getElementsByTagNameNS("*", root.localName === "feed" ? "entry" : "item")];
  const posts = entries.slice(0, 100).map(entry => {
    const links = [...entry.children].filter(node => node.localName === "link");
    const link = links.find(node => (node.getAttribute("rel") ?? "alternate") === "alternate") ?? links[0];
    const url = safeUrl(link?.getAttribute("href") || link?.textContent.trim() || child(entry, "guid"), base);
    const author = [...entry.children].find(node => ["author", "creator"].includes(node.localName));
    const video = child(entry, "videoId");
    const description = child(entry, "encoded", "content", "description", "summary") ||
      entry.getElementsByTagNameNS("*", "description")[0]?.textContent || "";
    return {
      id: url, url,
      title: plain(child(entry, "title")) || plain(description).slice(0, 120) || "Untitled",
      text: plain(description).slice(0, 600),
      author: author ? child(author, "name") || author.textContent.trim() : "",
      at: Date.parse(child(entry, "published", "pubDate", "date", "updated")) || null,
      ...(video && { id: video, thumb: `https://i.ytimg.com/vi/${video}/mqdefault.jpg` }),
    };
  });
  return { title: plain(child(channel, "title")), posts };
}

export function readLinks(page, base) {
  const home = new URL(base);
  const posts = new Map();
  for (const anchor of page.querySelectorAll("a[href]")) {
    const url = safeUrl(anchor.getAttribute("href"), base);
    if (!url) continue;
    const target = new URL(url);
    target.hash = "";
    const heading = anchor.querySelector("h1, h2, h3, h4") ?? anchor;
    const title = heading.textContent.replace(/\s+/g, " ").trim();
    if (target.hostname !== home.hostname || target.pathname === home.pathname || target.pathname.length < 9 ||
        title.length < 20 || anchor.closest("nav, footer") || posts.has(target.href)) continue;
    posts.set(target.href, { id: target.href, url: target.href, title: title.slice(0, 200), text: "", author: "", at: null });
  }
  return [...posts.values()].slice(0, 60);
}

async function web(source) {
  if (source.links) {
    const response = await get(source.url);
    return { posts: readLinks(parse(await response.text(), "text/html"), response.url) };
  }
  const response = await get(source.feed ?? source.url);
  const text = await response.text();
  const direct = readRss(text, response.url);
  if (direct) return { posts: direct.posts, update: { feed: source.feed ?? source.url, title: direct.title || source.title } };
  if (source.feed) throw new Error("The site’s feed couldn’t be read.");

  const page = parse(text, "text/html");
  const feeds = [...page.querySelectorAll("link[rel~='alternate'][type='application/rss+xml'], link[rel~='alternate'][type='application/atom+xml']")]
    .filter(link => !/comments/i.test(link.title + link.getAttribute("href")))
    .map(link => safeUrl(link.getAttribute("href"), response.url)?.replace(/^http:/, "https:")).filter(Boolean);
  for (const feed of feeds.slice(0, 3)) {
    const found = await get(feed).then(async reply => readRss(await reply.text(), reply.url)).catch(() => null);
    if (!found && new URL(feed).hostname.replace(/^www\./, "") !== new URL(source.url).hostname.replace(/^www\./, "")) {
      throw new Error(`This site’s feed is on another address. Follow this link instead: ${feed}`);
    }
    if (found) return { posts: found.posts, update: { feed, title: found.title || source.title } };
  }
  const posts = readLinks(page, response.url);
  if (!posts.length) throw new Error("No feed or article links found on this page.");
  return { posts, update: { links: true, title: page.title.trim().slice(0, 80) || source.title } };
}

async function youtube(source) {
  const channel = source.channel ?? source.url.match(/channel\/(UC[\w-]{22})/)?.[1] ??
    findChannelId(parse(await (await get(source.url)).text(), "text/html"));
  // UULF is the channel's playlist of full-length videos, so Shorts and streams stay out.
  const feedUrl = "https://www.youtube.com/feeds/videos.xml?";
  const reply = await get(feedUrl + "playlist_id=UULF" + channel.slice(2)).catch(error => {
    if (error.status === 404) return get(feedUrl + "channel_id=" + channel);
    throw error;
  });
  const feed = readRss(await reply.text(), reply.url);
  if (!feed) throw new Error("YouTube’s channel feed couldn’t be read.");
  const author = feed.posts[0]?.author;
  return {
    posts: feed.posts.filter(post => !post.url?.includes("/shorts/")),
    update: { channel, title: author || source.title },
  };
}

// Reddit and X are never read here: Reddit is links only, and X uses its paid API or links.
export function fetchSource(source) {
  if (source.type === "youtube") return youtube(source);
  if (source.type === "web") return web(source);
  throw new Error("This source is links only.");
}
