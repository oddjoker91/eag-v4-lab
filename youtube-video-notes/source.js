export function sourceFor(url, title) {
  if (!url) return null;
  const page = new URL(url);
  if (!["http:", "https:"].includes(page.protocol)) return null;

  if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(page.hostname)) {
    const [, section, pathId] = page.pathname.split("/");
    const video = page.hostname === "youtu.be" ? section
      : section === "watch" ? page.searchParams.get("v")
      : ["shorts", "live", "embed"].includes(section) ? pathId : null;
    if (video && /^[\w-]{11}$/.test(video)) {
      const watchUrl = `https://www.youtube.com/watch?v=${video}`;
      return { key: watchUrl, url: watchUrl, title: title || "YouTube video", site: "YouTube" };
    }
  }

  // Keep hash-based app routes distinct while grouping ordinary section links.
  if (!/^#(?:!|\/)/.test(page.hash)) page.hash = "";
  return { key: page.href, url: page.href, title: title || page.hostname, site: page.hostname };
}
