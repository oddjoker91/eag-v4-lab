import { JSDOM } from "jsdom";
globalThis.DOMParser = new JSDOM().window.DOMParser;
export const rss = (count, start = 0, when = Date.now()) => `<rss><channel><title>Feed</title>${Array.from({ length: count }, (_, i) =>
  `<item><title>Post number ${start + i}</title><link>https://a.com/post/${start + i}</link><pubDate>${new Date(when - i * 60_000).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
