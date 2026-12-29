const channelId = /^UC[\w-]{22}$/;

export function findChannelId(page) {
  const links = [...page.querySelectorAll("link[rel='canonical'], meta[itemprop='identifier'], meta[itemprop='channelId'], link[type='application/rss+xml']")]
    .map(node => (node.getAttribute("href") ?? node.getAttribute("content") ?? "").match(/UC[\w-]{22}/)?.[0]);
  const id = links.find(value => channelId.test(value ?? ""));
  if (!id) throw new Error("Couldn’t find that YouTube channel.");
  return id;
}
