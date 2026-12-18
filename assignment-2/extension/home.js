(() => {
  const prefix = "subscriptions-only:";
  const root = document.documentElement;
  const mode = "data-subscriptions-only";
  const isHome = () => location.pathname === "/";
  let eligible = false;
  let previousPath = location.pathname;
  let activationId = 0;
  let activeAccount = null;
  let request;
  let panel;
  let observer;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function restore({ keepHomeHidden = false } = {}) {
    activationId++;
    eligible = false;
    activeAccount = null;
    if (!keepHomeHidden) root.removeAttribute(mode);
    request?.abort();
    observer?.disconnect();
    panel?.remove();
  }

  function mount() {
    // The app may build or replace its Home renderer after the request begins.
    const browse = document.querySelector("ytd-page-manager > ytd-browse[page-subtype='home']:not([hidden])");
    if (eligible && isHome() && browse && panel.parentNode !== browse) browse.prepend(panel);
  }

  function status(message, retry = false) {
    const text = element("p", message);
    text.setAttribute("role", "status");
    panel.replaceChildren(element("h1", "Your subscriptions"), text);
    if (retry) {
      const button = element("button", "Retry");
      button.addEventListener("click", loadFeed);
      panel.append(button);
    }
  }

  function videoCard(video, { preview = false } = {}) {
    const card = element("li");
    const link = element(preview ? "div" : "a");
    if (!preview) link.href = "/watch?v=" + video.id;
    const cover = element("div", "", "subs-only-cover");
    const image = element("img");
    image.src = "https://i.ytimg.com/vi/" + video.id + "/hqdefault.jpg";
    image.alt = "";
    image.loading = "lazy";
    cover.append(image, element("span", video.duration, "subs-only-duration"));
    link.append(cover, element("h3", video.title));
    card.append(link);
    return card;
  }

  function render(videos, signal) {
    if (!videos.length) {
      status("No recent regular uploads in your subscriptions.");
      return;
    }

    const channels = new Map();
    for (const video of videos) {
      const key = video.channelId ?? video.channel;
      if (!channels.has(key)) channels.set(key, []);
      channels.get(key).push(video);
    }

    const sections = [];
    for (const uploads of channels.values()) {
      const name = uploads[0].channel || "Channel unavailable";
      const section = element("section", "", "subs-only-channel");
      const heading = element("h2", name);
      const grid = element("ul", "", "subs-only-row");
      grid.setAttribute("aria-label", name + " videos");
      for (const video of uploads) grid.append(videoCard(video));
      section.append(heading, grid);
      sections.push(section);
    }
    const topics = SubscriptionTopics.mount(videos, videoCard, signal, element, activeAccount);
    panel.replaceChildren(element("h1", "Your subscriptions"), topics, ...sections);
  }

  async function loadFeed() {
    if (!eligible || !activeAccount || !isHome()) return;
    request?.abort();
    const current = new AbortController();
    request = current;
    status("Loading subscription videos…");
    try {
      const videos = await YouTube.subscriptions(current.signal);
      if (eligible && isHome() && !current.signal.aborted) render(videos, current.signal);
    } catch {
      if (eligible && isHome() && !current.signal.aborted) status("Couldn’t load your subscriptions.", true);
    }
  }

  async function activate() {
    if (eligible || !isHome()) return;
    eligible = true;
    const id = ++activationId;
    const stillCurrent = () => id === activationId && isHome();
    try {
      const settings = await chrome.storage.local.get(null);
      if (!stillCurrent()) return;
      if (!Object.keys(settings).some(key => key.startsWith(prefix) && settings[key] === true)) {
        restore();
        return;
      }

      root.setAttribute(mode, "");
      // At document_start, YouTube's inline account configuration may not exist yet.
      if (document.readyState === "loading") {
        await new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
      }
      if (!stillCurrent()) return;
      const account = await YouTube.account();
      if (!stillCurrent()) return;
      // Read again in case the switch changed while the account lookup was running.
      const key = prefix + account;
      const saved = await chrome.storage.local.get(key);
      if (!stillCurrent()) return;
      if (!account || !settings[key] || !saved[key]) {
        restore();
        return;
      }

      showFeed(account);
    } catch {
      if (stillCurrent()) restore();
    }
  }

  function showFeed(account) {
    if (!isHome() || activeAccount === account) return;
    restore();
    eligible = true;
    activeAccount = account;
    root.setAttribute(mode, "");
    panel = element("section");
    panel.id = "subscriptions-only-feed";
    panel.setAttribute("aria-label", "Subscription videos");
    observer = new MutationObserver(mount);
    observer.observe(root, { childList: true, subtree: true, attributes: true,
      attributeFilter: ["page-subtype", "hidden"] });
    mount();
    loadFeed();
  }

  function checkLocation() {
    const oldPath = previousPath;
    previousPath = location.pathname;
    if (!isHome()) {
      // YouTube updates the URL before it hides the outgoing Home renderer.
      // Keep its recommendations masked while the destination takes over.
      if (eligible) restore({ keepHomeHidden: true });
    } else if (oldPath !== "/") {
      activate();
    }
  }

  document.addEventListener("click", event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !isHome()) return;
    const link = event.target?.closest?.("a[href]");
    if (!link || (link.target && link.target !== "_self")) return;
    const destination = new URL(link.href, location.href);
    if (destination.origin === location.origin && destination.pathname === "/") activate();
  }, true);

  window.navigation?.addEventListener("currententrychange", checkLocation);
  document.addEventListener("yt-navigate-finish", checkLocation);
  window.addEventListener("popstate", checkLocation);
  window.addEventListener("pagehide", restore);
  window.addEventListener("pageshow", event => {
    if (event.persisted) activate();
  });
  document.addEventListener("visibilitychange", async () => {
    const account = activeAccount;
    if (document.hidden || !account) return;
    try {
      if (await YouTube.account() !== account && activeAccount === account) restore();
    } catch {
      // A failed background check leaves the current feed available for retry.
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && activeAccount && changes[prefix + activeAccount]?.newValue === undefined &&
        Object.hasOwn(changes, prefix + activeAccount)) restore();
  });

  async function handlePopup(message) {
    const account = await YouTube.account();
    if (!account) return { state: "signed-out" };
    const key = prefix + account;
    if (message.type === "set-subs-only") {
      if (account !== message.account) return { state: "account-changed" };
      if (message.enabled === true) {
        await chrome.storage.local.set({ [key]: true });
        showFeed(account);
      } else {
        await chrome.storage.local.remove(key);
        if (eligible) restore();
      }
    }
    const saved = await chrome.storage.local.get(key);
    return { state: "ready", account, enabled: saved[key] === true,
      applied: activeAccount === account };
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || !["get-subs-only", "set-subs-only"].includes(message?.type)) return;
    handlePopup(message).then(respond, () => respond({ state: "unavailable" }));
    return true;
  });

  activate();
})();
