const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const source = name => readFileSync(require.resolve("../extension/" + name), "utf8");
const api = vm.runInNewContext(source("youtube.js") + "\nYouTube", { crypto: require("node:crypto").webcrypto, TextEncoder });
const ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"];
const account = "UC" + "a".repeat(22);
const otherAccount = "UC" + "b".repeat(22);
const key = "subscriptions-only:" + account;

function classic(id, overrides = {}) {
  return { richItemRenderer: { content: { videoRenderer: {
    videoId: id,
    navigationEndpoint: { watchEndpoint: { videoId: id } },
    title: { runs: [{ text: "Regular upload" }] },
    shortBylineText: { simpleText: "Example channel" },
    lengthText: { simpleText: "12:35" },
    ...overrides,
  } } } };
}

function modern(id) {
  return { richItemRenderer: { content: { lockupViewModel: {
    contentId: id,
    contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
    rendererContext: { commandContext: { onTap: {
      innertubeCommand: { watchEndpoint: { videoId: id } },
    } } },
    metadata: { lockupMetadataViewModel: { title: { content: "Modern upload" } } },
    contentImage: { thumbnailViewModel: { overlays: [{
      thumbnailBottomOverlayViewModel: { badges: [{
        thumbnailBadgeViewModel: { text: "3:42", badgeStyle: "THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT" },
      }] },
    }] } },
  } } } };
}

function feed(contents) {
  return { contents: { twoColumnBrowseResultsRenderer: { tabs: [
    { tabRenderer: { selected: true, content: { richGridRenderer: { contents } } } },
  ] } } };
}

test("keeps ordered regular videos and replays, skipping Shorts, streams, premieres and shelves", () => {
  const result = api.readFeed(feed([
    classic(ids[0]),
    classic(ids[1], { navigationEndpoint: { reelWatchEndpoint: { videoId: ids[1] } } }),
    classic(ids[1], { thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: "LIVE" } }] }),
    classic(ids[1], { upcomingEventData: { startTime: "123" } }),
    { richSectionRenderer: { content: { richShelfRenderer: { contents: [classic(ids[1])] } } } },
    modern(ids[2]),
    classic(ids[3], { badges: [{ metadataBadgeRenderer: { label: "Streamed yesterday" } }] }),
    classic(ids[0]),
  ]));
  assert.deepEqual(Array.from(result, video => video.id), [ids[0], ids[2], ids[3]]);
  assert.equal(result[1].duration, "3:42");
});

test("recognizes an empty feed and rejects an unavailable or signed-out feed", () => {
  assert.equal(api.readFeed(feed([])).length, 0);
  assert.throws(() => api.readFeed({}), /format unavailable/);
  assert.throws(() => api.readFeed({
    ...feed([]),
    responseContext: { serviceTrackingParams: [{ params: [{ key: "logged_in", value: "0" }] }] },
  }), /signed out/);
});

test("reads the advanced settings channel ID and recognizes signed-out redirects", () => {
  const data = { settings: { title: { simpleText: "YouTube channel ID" }, value: account } };
  const page = {
    querySelector: () => null,
    querySelectorAll: () => [],
    scripts: [{ textContent: "var ytInitialData = " + JSON.stringify(data) + ";" }],
  };
  assert.equal(api.readAccount(page), account);
  assert.equal(api.readAccount(null), null);
});

test("identifies signed-in channels from the current tab without the advanced settings page", async () => {
  const tab = syncId => ({ scripts: [{ textContent:
    'ytcfg.set({"LOGGED_IN":true,"DATASYNC_ID":' + JSON.stringify(syncId) + '});' }] });
  const primary = await api.account(tab("100||"));
  assert.match(primary, /^session-[a-f0-9]{64}$/);
  assert.equal(await api.account(tab("100||")), primary);
  assert.notEqual(await api.account(tab("200||100")), primary);
  assert.equal(await api.account({ scripts: [{ textContent:
    'ytcfg.set({"LOGGED_IN":false,"DATASYNC_ID":"100||"});' }] }), null);
});

function runHome({ pathname = "/", enabled = false,
  signedIn = account, rejectFeed = false, deferPage = false,
  videos = [{ id: ids[0], title: "Regular upload", duration: "12:35" }] } = {}) {
  const settings = enabled ? { [key]: true } : {};
  const attributes = new Map();
  const events = {};
  const location = {
    pathname, origin: "https://www.youtube.com",
    get href() { return this.origin + this.pathname; },
  };
  let ready = !deferPage;
  class Element {
    children = [];
    setAttribute() {}
    prepend(node) { this.children.unshift(node); node.parentNode = this; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    addEventListener(_, listener) { this.click = listener; }
    remove() { this.parentNode.children = this.parentNode.children.filter(node => node !== this); }
  }
  const browse = new Element();
  let requestCount = 0;
  let listener;
  let onStorage;
  const fakeChrome = {
    storage: {
      local: {
        get: async name => name ? { [name]: settings[name] } : { ...settings },
        set: async changes => Object.assign(settings, changes),
        remove: async name => {
          delete settings[name];
          onStorage({ [name]: {} }, "local");
        },
      },
      onChanged: { addListener: callback => { onStorage = callback; } },
    },
    runtime: { id: "extension", onMessage: { addListener: callback => { listener = callback; } } },
  };
  vm.runInNewContext(source("home.js"), {
    chrome: fakeChrome, location, AbortController, URL,
    document: {
      get readyState() { return ready ? "complete" : "loading"; },
      documentElement: {
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: name => attributes.delete(name),
      },
      querySelector: () => browse,
      createElement: () => new Element(),
      addEventListener: (name, callback) => { events[name] = callback; },
    },
    window: {
      addEventListener: (name, callback) => { events[name] = callback; },
      navigation: { addEventListener: (name, callback) => { events[name] = callback; } },
    },
    MutationObserver: class { observe() {} disconnect() {} },
    YouTube: {
      account: async () => {
        if (!ready) throw new Error("YouTube account bootstrap not loaded");
        return signedIn;
      },
      subscriptions: async () => {
        requestCount++;
        if (rejectFeed && requestCount === 1) throw new Error("offline");
        return videos;
      },
    },
  });
  return {
    settings, attributes, browse, location, events,
    ready() { ready = true; events.DOMContentLoaded?.(); },
    requests: () => requestCount,
    popup: message => new Promise(resolve => listener(message, { id: "extension" }, resolve)),
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("the Home switch applies, restores and reapplies without a reload", async () => {
  const instance = runHome();
  assert.equal((await instance.popup({ type: "get-subs-only" })).enabled, false);
  for (const enabled of [true, false, true]) {
    const result = await instance.popup({ type: "set-subs-only", account, enabled });
    assert.equal(result.applied, enabled);
    assert.equal(instance.attributes.size, Number(enabled));
    assert.equal(instance.browse.children.length, Number(enabled));
  }
  assert.equal(instance.settings[key], true);
  assert.equal(instance.requests(), 2);
});

test("opting in on search saves the setting without filtering the page", async () => {
  const instance = runHome({ pathname: "/results" });
  const result = await instance.popup({ type: "set-subs-only", account, enabled: true });
  assert.equal(result.enabled, true);
  assert.equal(result.applied, false);
  assert.equal(instance.attributes.size, 0);
  assert.equal(instance.requests(), 0);
});

test("search, watch, signed-out and different accounts do not filter", async () => {
  for (const options of [{ pathname: "/results" }, { pathname: "/watch" },
    { signedIn: null }, { signedIn: otherAccount }]) {
    const instance = runHome({ enabled: true, ...options });
    await flush();
    assert.equal(instance.requests(), 0);
    assert.equal(instance.attributes.size, 0);
  }
});

test("failed feed stays filtered, retries, and removes its panel when leaving Home", async () => {
  const instance = runHome({ enabled: true, rejectFeed: true });
  await flush();
  assert.equal(instance.attributes.size, 1);
  const panel = instance.browse.children[0];
  assert.equal(panel.children[1].textContent, "Couldn’t load your subscriptions.");
  await panel.children[2].click();
  assert.equal(instance.requests(), 2);
  assert.equal(panel.children[1].children[1].children.length, 1);
  instance.location.pathname = "/results";
  instance.events["yt-navigate-finish"]();
  assert.equal(instance.browse.children.length, 0);
  instance.location.pathname = "/";
  instance.events["yt-navigate-finish"]();
  await flush();
  assert.equal(instance.attributes.size, 1);
  assert.equal(instance.requests(), 3);
});

test("Home reload waits for YouTube account data before applying a saved opt-in", async () => {
  const instance = runHome({ enabled: true, deferPage: true });
  await flush();
  assert.equal(instance.requests(), 0);
  instance.ready();
  await flush();
  assert.equal(instance.requests(), 1);
  assert.equal(instance.attributes.size, 1);
});

test("YouTube Home navigation applies a saved opt-in and leaves off accounts alone", async () => {
  for (const enabled of [true, false]) {
    const instance = runHome({ pathname: "/watch", enabled });
    instance.location.pathname = "/";
    instance.events.currententrychange();
    instance.events["yt-navigate-finish"]();
    await flush();
    assert.equal(instance.requests(), Number(enabled));
    assert.equal(instance.attributes.size, Number(enabled));
  }
});

test("clicking Home on an already open Home page applies the saved setting", async () => {
  const instance = runHome();
  instance.events["yt-navigate-finish"]();
  await flush();
  assert.equal(instance.requests(), 0);
  instance.settings[key] = true;
  instance.events.click({ button: 0, target: { closest: () => ({ href: "/" }) } });
  await flush();
  assert.equal(instance.requests(), 1);
});

test("a full Home load after leaving a watch page applies the saved filter", async () => {
  const home = runHome({ enabled: true });
  await flush();
  assert.equal(home.requests(), 1);
  assert.equal(home.attributes.size, 1);
});

test("restoring a cached Home document applies the saved filter again", async () => {
  const home = runHome({ enabled: true });
  await flush();
  home.events.pagehide();
  assert.equal(home.attributes.size, 0);
  home.events.pageshow({ persisted: true });
  await flush();
  assert.equal(home.requests(), 2);
  assert.equal(home.attributes.size, 1);
});

test("groups uploads into channel rows while keeping feed order", async () => {
  const videos = [
    { id: ids[0], title: "Newest A", channel: "Channel A", duration: "2:03" },
    { id: ids[1], title: "Newest B", channel: "Channel B", duration: "3:04" },
    { id: ids[2], title: "Older A", channel: "Channel A", duration: "4:05" },
  ];
  const home = runHome({ enabled: true, videos });
  await flush();
  const [, first, second] = home.browse.children[0].children;
  assert.equal(first.children[0].textContent, "Channel A");
  assert.equal(second.children[0].textContent, "Channel B");
  const titles = row => row.children[1].children.map(card => card.children[0].children[1].textContent);
  assert.deepEqual(titles(first), ["Newest A", "Older A"]);
  assert.deepEqual(titles(second), ["Newest B"]);
});

test("leaving filtered Home keeps the old recommendations hidden during navigation", async () => {
  const home = runHome({ enabled: true });
  await flush();
  home.location.pathname = "/@ExampleChannel";
  home.events.currententrychange();
  assert.equal(home.attributes.has("data-subscriptions-only"), true);
  assert.equal(home.browse.children.length, 0);
  assert.equal(home.requests(), 1);
});
