const YouTube = (() => {
  const channelId = /^UC[\w-]{22}$/;
  const videoId = /^[\w-]{11}$/;

  async function getPage(path, signal) {
    const url = new URL(path, location.origin);
    url.searchParams.set("hl", "en");
    const authUser = new URL(location.href).searchParams.get("authuser");
    if (authUser && /^\d+$/.test(authUser)) url.searchParams.set("authuser", authUser);
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      signal: signal ?? AbortSignal.timeout(12000),
    });
    if (new URL(response.url).hostname === "accounts.google.com") return null;
    if (!response.ok || new URL(response.url).origin !== location.origin) {
      throw new Error("YouTube page unavailable");
    }
    return new DOMParser().parseFromString(await response.text(), "text/html");
  }

  function initialData(page) {
    for (const script of page.scripts) {
      const match = script.textContent.match(/(?:var\s+ytInitialData|window\["ytInitialData"\])\s*=\s*(\{[\s\S]*\})\s*;\s*$/);
      if (match) return JSON.parse(match[1]);
    }
    throw new Error("YouTube page data unavailable");
  }

  function* objects(value) {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value)) yield value;
    for (const child of Object.values(value)) yield* objects(child);
  }

  function label(value) {
    if (typeof value === "string") return value;
    return value?.simpleText ?? value?.content ??
      value?.runs?.map(run => run.text).join("") ?? "";
  }

  async function account(page = document) {
    for (const script of page.scripts) {
      const config = script.textContent.match(/ytcfg\.set\(\s*(\{[\s\S]*?\})\s*\);/);
      if (!config) continue;
      let settings;
      try {
        settings = JSON.parse(config[1]);
      } catch {
        continue;
      }
      if (settings.LOGGED_IN === false) return null;
      if (settings.LOGGED_IN === true && typeof settings.DATASYNC_ID === "string" &&
          /^\d+\|\|\d*$/.test(settings.DATASYNC_ID)) {
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(settings.DATASYNC_ID));
        return "session-" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      }
    }
    return readAccount(await getPage("/account_advanced"));
  }

  function readAccount(page) {
    if (!page) return null;
    const copyField = page.querySelector("#channel-id, input[aria-label='YouTube channel ID' i]");
    const id = copyField?.value || copyField?.textContent?.trim();
    if (channelId.test(id ?? "")) return id;

    // Some account pages render the value beside a settings label in HTML.
    for (const field of page.querySelectorAll("input[value]")) {
      if (channelId.test(field.value)) return field.value;
    }

    for (const item of objects(initialData(page))) {
      if (item.key === "logged_in" && item.value === "0") return null;
      if (item.style === "TOPBAR_BUTTON_STYLE_SIGN_IN") return null;
      const heading = item.title ?? item.label ?? item.header;
      const title = label(heading);
      if (/^(youTube )?channel id$/i.test(title.trim())) {
        for (const field of objects(item)) {
          for (const value of Object.values(field)) {
            if (typeof value === "string" && channelId.test(value)) return value;
          }
        }
      }
    }
    throw new Error("YouTube account could not be identified");
  }

  function getVideo(item) {
    const classic = item.videoRenderer ?? item.gridVideoRenderer;
    const modern = item.lockupViewModel;
    const modernCommand = modern?.rendererContext?.commandContext?.onTap?.innertubeCommand;
    const id = classic?.videoId ?? modern?.contentId;
    const command = classic?.navigationEndpoint ?? modernCommand;
    if (!videoId.test(id ?? "") || command?.watchEndpoint?.videoId !== id ||
        (modern && modern.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") ||
        classic?.upcomingEventData || classic?.isLive === true) return null;

    const markers = classic ? [classic.badges, classic.thumbnailOverlays] : modern.contentImage;
    for (const node of objects(markers)) {
      const identifiers = [node.style, node.badgeStyle, node.iconName, node.iconType];
      const caption = label(node.text ?? node.label);
      if (identifiers.some(value => /(?:^|_)(SHORTS?|LIVE|UPCOMING|PREMIERE)(?:_|$)/i.test(value ?? "")) ||
          /^(shorts?|live( now)?|upcoming|premiere)$/i.test(caption)) {
        return null;
      }
    }

    const duration = label(classic?.lengthText) ||
      [...objects(markers)].map(node => label(node.text)).find(text => /^\d+(?::\d{2}){1,2}$/.test(text));
    if (!/^\d+(?::\d{2}){1,2}$/.test(duration ?? "")) return null;

    const metadata = modern?.metadata?.lockupMetadataViewModel;
    const rows = metadata?.metadata?.contentMetadataViewModel?.metadataRows;
    const title = label(classic?.title ?? metadata?.title);
    if (!title) return null;
    const byline = classic?.ownerText ?? classic?.shortBylineText ?? rows?.[0]?.metadataParts?.[0]?.text;
    const channel = label(byline);
    const browseId = [...objects(byline)].find(node => channelId.test(node.browseEndpoint?.browseId ?? ""))
      ?.browseEndpoint.browseId;
    const snippet = label(classic?.descriptionSnippet) ||
      classic?.detailedMetadataSnippets?.map(item => label(item.snippetText)).filter(Boolean).join(" ") || "";
    return { id, title, channel, channelId: browseId, duration, snippet: snippet.trim().slice(0, 240) };
  }

  function* feedItems(container) {
    if (!container || typeof container !== "object") return;
    if (Array.isArray(container)) {
      for (const entry of container) yield* feedItems(entry);
      return;
    }
    if (container.videoRenderer || container.gridVideoRenderer || container.lockupViewModel) {
      yield container;
      return;
    }
    for (const key of ["richGridRenderer", "sectionListRenderer", "itemSectionRenderer",
      "richItemRenderer", "gridRenderer", "contents", "content", "items"]) {
      yield* feedItems(container[key]);
    }
  }

  function readFeed(data) {
    if ([...objects(data.responseContext)].some(item => item.key === "logged_in" && item.value === "0")) {
      throw new Error("YouTube signed out");
    }
    const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs;
    const tab = tabs?.find(entry => entry.tabRenderer?.selected)?.tabRenderer;
    const content = tab?.content;
    if (!content?.richGridRenderer && !content?.sectionListRenderer) {
      throw new Error("Subscriptions feed format unavailable");
    }
    const videos = new Map();
    for (const item of feedItems(content)) {
      const video = getVideo(item);
      if (video && !videos.has(video.id)) videos.set(video.id, video);
    }
    return [...videos.values()];
  }

  return {
    account,
    async subscriptions(signal) {
      const page = await getPage("/feed/subscriptions", AbortSignal.any([signal, AbortSignal.timeout(12000)]));
      if (!page) throw new Error("YouTube signed out");
      return readFeed(initialData(page));
    },
    readAccount, readFeed, initialData,
  };
})();
