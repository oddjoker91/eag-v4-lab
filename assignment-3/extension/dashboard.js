import { activity, applyFresh, BUSY, detect, latest, mergeReads, newest, unread, within } from "./posts.js";
import { requestCode, signOut, waitForSignIn } from "./auth.js";
import { APP } from "./config.js";
import { connect, editFile } from "./remote.js";
import { canCheck, refresh } from "./refresh.js";
import { editSources, follow } from "./sources.js";

const $ = selector => document.querySelector(selector);
const { local, session } = chrome.storage;
const { prefs: savedPrefs, device: savedDevice } = await local.get(["prefs", "device"]);
const prefs = { view: "links", hours: 168, ...savedPrefs };
if (!savedDevice) await local.set({ device: crypto.randomUUID() });
let data = {};
let read = {};
let mine = {};
let selected = null;
let timelineSize = 60;
let asked = 0;
let drawnColumns = 0;
const expanded = new Set();

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === "class") node.className = value;
    else if (name.startsWith("aria-")) node.setAttribute(name, value);
    else node[name] = value;
  }
  node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
  return node;
}
const link = (href, text, props) => el("a", { href: /^https?:/.test(href) ? href : "#", target: "_blank", rel: "noopener noreferrer", textContent: text, ...props });
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
function ago(time) {
  if (!time) return "date unknown";
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 14 * 1440) return `${Math.round(minutes / 1440)} days ago`;
  return new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
const period = () => $("#hours").selectedOptions[0].textContent;

async function load() {
  const [remote, stored] = await Promise.all([session.get(null), local.get(["myReads", "account", "fresh"])]);
  mine = stored.myReads ?? {};
  read = mergeReads([mine, ...Object.values(remote.reads ?? {}).map(file => file.value)]);
  const built = new Map(remote.edition?.sources.map(source => [source.id, source]));
  // The live list decides what's shown, so changes appear before the next edition.
  const whole = source => {
    const linksOnly = Boolean(source.linkOnly) || source.type === "reddit" || (source.type === "x" && !remote.edition?.xApi);
    const full = applyFresh({ posts: [], waiting: !built.has(source.id), ...source, ...built.get(source.id), focus: source.focus, resumeAt: source.resumeAt }, stored.fresh?.[source.id], remote.edition?.builtAt);
    return { ...full, linksOnly, ...(linksOnly && { posts: [], error: undefined, paused: undefined }) };
  };
  const all = remote.sources ?? [];
  data = { ...remote, account: stored.account, list: all.filter(source => source.type !== "saved").map(whole), saved: all.filter(source => source.type === "saved") };
  if (selected && !data.list.some(source => source.id === selected)) selected = null;
  $("#gate").hidden = Boolean(data.account);
  $("#digest").hidden = !data.account;
  if (data.account) render();
}

const unreadOf = source => unread(source.posts, read[source.id], Date.now());
const recent = source => within(source.posts, prefs.hours, Date.now());

async function saveReads(change) {
  const { myReads = {} } = await local.get("myReads");
  change(myReads);
  await local.set({ myReads, readsDirty: false });
  await local.set({ readsDirty: true });
}
// "Read up to" is the newest post shown, not the clock, so posts that arrive later still count.
const markRead = list => saveReads(reads => {
  for (const source of list) reads[source.id] = { before: Math.max(0, ...source.posts.map(post => post.seen)), ids: source.local ?? [] };
});
// Returns nothing on purpose: a click handler that returns false stops the link from opening.
function markOpened(source, post) {
  if (!unreadOf(source).some(entry => entry.id === post.id)) return;
  saveReads(reads => {
    const state = reads[source.id] ?? { before: 0, ids: [] };
    reads[source.id] = { ...state, ids: [...state.ids, post.id].slice(-300) };
  });
}

function postRow(post, source, isNew, showSource) {
  const facts = [
    showSource && source.title, showSource && source.group, post.author !== source.title && post.author, post.at && ago(post.at), post.duration,
    post.score !== undefined && plural(post.score, "like"),
  ].filter(Boolean);
  const opened = () => markOpened(source, post);
  const snippet = !post.thumb && post.text && !post.text.startsWith(post.title.slice(0, 40));
  return el("li", { class: isNew ? "post is-new" : "post" },
    post.thumb?.startsWith("https://i.ytimg.com/") && el("img", { src: post.thumb, alt: "", loading: "lazy", decoding: "async", width: 128, height: 72 }),
    el("div", {}, link(post.url, post.title, { onclick: opened, onauxclick: opened }), isNew && el("span", { class: "new", textContent: "New" }),
      snippet && el("p", { class: "snippet", textContent: post.text }),
      facts.length > 0 && el("p", { class: "meta", textContent: facts.join(" · ") })));
}

// A letter tile instead of site icons, so nothing extra is downloaded.
const hueOf = source => [...source.id].reduce((hue, char) => (hue * 31 + char.charCodeAt(0)) % 360, 0);
function letter(source) {
  const node = el("span", { class: "letter", "aria-hidden": "true", textContent: source.title.replace(/^(r\/|@|the )/i, "").charAt(0).toUpperCase() });
  node.style.setProperty("--hue", hueOf(source));
  return node;
}

let menus = 0;
function menu(source) {
  const id = "menu-" + menus++;
  const button = el("button", { class: "text more", type: "button", textContent: "⋯", "aria-label": `Options for ${source.title}` });
  button.setAttribute("popovertarget", id);
  const item = (text, action) => el("button", { textContent: text, onclick: () => { list.hidePopover(); action(); } });
  const list = el("div", { id, class: "menu", popover: "auto" }, ...(source.members ? [
    ...source.members.filter(member => member.type === "x" && member.linksOnly).map(member => item(`View ${member.title}`, () => show(member))),
    item("Edit group", () => editGroup(source)),
    item(source.focus ? "Change focus" : "Set a focus", () => setFocus(source)),
    item("Delete group", () => removeGroup(source)),
  ] : [
    source.type === "x" && source.linksOnly && item("View source", () => show(source)),
    item(source.group ? "Change group" : "Add to group", () => pickGroup(source)),
    !source.linksOnly && !source.group && item(source.focus ? "Change focus" : "Set a focus", () => setFocus(source)),
    source.type === "web" && (source.error || source.linkOnly) && item(source.linkOnly ? "Read its posts again" : "Keep as a link only", () => change(source, { linkOnly: !source.linkOnly, resumeAt: Date.now() })),
    item("Stop following", () => remove(source)),
  ]).filter(Boolean));
  return el("span", {}, button, list);
}

const nameOf = { youtube: "YouTube", reddit: "Reddit", x: "X", web: "Website" };
// A group is just a name that some links share, so an empty group doesn't exist.
const groupNames = () => [...new Set([...data.list, ...data.saved].map(source => source.group).filter(Boolean))];
const groupUnit = name => {
  const members = data.list.filter(source => source.group === name);
  return {
    key: "group:" + name, group: name, title: name, members, saved: data.saved.filter(post => post.group === name),
    focus: members.find(source => source.groupFocus)?.groupFocus, summary: data.edition?.groups?.find(entry => entry.name === name)?.summary,
  };
};
const only = new Map(); // The one link each group is narrowed to. Groups open on All.
const checking = new Set();
const outcomes = new Map();

function refreshButton(key, title, members) {
  const ready = members.filter(canCheck);
  if (!ready.length) return null;
  const at = Math.min(...ready.map(source => source.at ?? 0));
  const busy = checking.has(key);
  return el("span", { class: "check" }, el("small", { class: "checked", textContent: busy ? "Checking…" : at ? `Checked ${ago(at)}` : "" }),
    el("button", { class: busy ? "round busy" : "round", textContent: "↻", disabled: busy, title: "Check now, free", "aria-label": `Refresh ${title}`, onclick: () => {
      const work = refresh(ready, data.edition?.builtAt); // First, while the click still counts.
      checking.add(key);
      outcomes.delete(key);
      render();
      work.then(({ added, skipped }) => outcomes.set(key, [added ? plural(added, "new post") : "Nothing new", skipped.length && `Not allowed to check ${skipped.join(", ")}`].filter(Boolean).join(". ") + "."),
        error => outcomes.set(key, error.message)).finally(() => { checking.delete(key); load(); });
    } }));
}
const outcome = key => outcomes.has(key) && el("p", { class: "note", role: "status", textContent: outcomes.get(key) });

const show = source => { selected = source.id; timelineSize = 60; render(); scrollTo(0, 0); };

// Sources with nothing to read become small pills.
const pills = (title, sources) => sources.length > 0 && el("section", { class: "group" }, el("h2", { textContent: title }),
  el("div", { class: "pills" }, ...sources.map(source => {
    const pill = el("button", { class: "pill", onclick: () => show(source) });
    pill.append(letter(source), source.title);
    return pill;
  })));

function showSummary(box, summary) {
  if (summary.overview) box.append(el("p", { textContent: summary.overview }));
  box.append(el("ul", {}, ...summary.points.map(({ point, posts }) => el("li", {}, point,
    ...posts.map((post, index) => link(post.url, `[${post.from ?? index + 1}]`, { class: "cite", title: post.title }))))));
}

const stopped = source => source.paused && !(source.resumeAt > source.paused);
const pausedNote = source => stopped(source)
  ? el("p", { class: "error" }, "Paused: this site refused three times in a row. ", el("button", { class: "text", textContent: "Try again next time", onclick: () => change(source, { resumeAt: Date.now() }) }))
  : source.error && el("p", { class: "error", textContent: source.error });
// In a group, one bad link gets a quiet line and the rest carries on.
const quietNote = source => source.error && el("p", { class: "note" }, stopped(source) ? `${source.title} is paused because it refused three times. ` : `${source.title} couldn’t load. ${source.error} `,
  stopped(source) && el("button", { class: "text", textContent: "Try again next time", onclick: () => change(source, { resumeAt: Date.now() }) }));

const rows = new Map(); // How many rows each source shows. Starts at one.
const columnsNow = () => Math.max(1, Math.floor(($("#content").clientWidth + 18) / 243));

function postCard(post, source, isNew, showSource) {
  const opened = () => markOpened(source, post);
  const video = post.thumb?.startsWith("https://i.ytimg.com/");
  const text = !video && post.text && !post.text.startsWith(post.title.slice(0, 40)) && post.text;
  const card = link(post.url, "", { class: video ? "video" : "read", onclick: opened, onauxclick: opened });
  card.append(...[
    video && el("img", { src: post.thumb, alt: "", loading: "lazy", decoding: "async", width: 320, height: 180 }),
    el("b", { textContent: post.title }),
    text && el("p", { textContent: text }),
    el("small", {}, isNew && el("span", { class: "new", textContent: "New" }), [showSource && source.title, post.at && ago(post.at), post.duration].filter(Boolean).join(" · ")),
  ].filter(Boolean));
  return card;
}

const savedCard = post => el("div", { class: "saved" },
  el("a", { class: "read", href: post.url, target: "_blank", rel: "noopener noreferrer" }, el("b", { textContent: post.title }),
    el("small", { textContent: `Saved from ${/^https:\/\/x\.com\//.test(post.url) ? "X" : "Reddit"} · ${ago(post.addedAt)}` })),
  el("button", { class: "text", textContent: "×", title: "Remove", "aria-label": `Remove saved post ${post.title}`, onclick: () => attempt(() => editSources(list => list.filter(entry => entry.id !== post.id))) }));

const openAll = links => { links.forEach((source, index) => chrome.tabs.create({ url: source.url, active: index === 0 })); };

function chips(unit, chosen) {
  const chip = (id, text) => el("button", { class: "chip", "aria-pressed": String(chosen === id), textContent: text, onclick: () => { only.set(unit.key, id); rows.delete(unit.key); render(); } });
  const links = unit.members.filter(source => source.linksOnly);
  const closed = links.filter(source => source.type !== "web");
  return el("div", { class: "chips" }, chip("", "All"), ...unit.members.filter(source => !source.linksOnly).map(source => chip(source.id, source.title)),
    unit.saved.length > 0 && chip("saved", "Saved"), ...links.map(source => link(source.url, `${source.title} ↗`, { class: "chip" })),
    closed.length > 1 && el("button", { class: "chip open-all", textContent: "Open " + [...new Set(closed.map(source => nameOf[source.type]))].sort().reverse().join(" and "), onclick: () => openAll(closed) }));
}

const single = source => ({ key: source.id, title: source.title, members: [source], saved: [], summary: source.summary });

// One section per group or source: key points first, then a row of posts, and a row more each time you ask.
function feed(unit, columns) {
  const { members, group } = unit;
  const [source] = members;
  let chosen = only.get(unit.key) ?? "";
  if (chosen && !(chosen === "saved" ? unit.saved.length : members.some(entry => entry.id === chosen && !entry.linksOnly))) chosen = "";
  const picked = members.filter(entry => !chosen || entry.id === chosen);
  const summary = !chosen && unit.summary;
  const posts = latest(picked.map(entry => ({ source: entry, posts: entry.posts })), prefs.hours, Date.now());
  const cards = [...posts, ...(!chosen || chosen === "saved" ? unit.saved.map(post => ({ ...post, at: post.addedAt })) : [])].sort(newest);
  const news = new Set(members.flatMap(entry => unreadOf(entry).map(post => entry.id + " " + post.id)));
  const shown = (rows.get(unit.key) ?? 1) * columns;
  const busy = posts.length > BUSY;
  const set = count => { rows.set(unit.key, count); render(); };
  const points = (summary || busy) && el("div", { class: "points" }, busy && el("p", { class: "busy", textContent: `${posts.length} new posts, too many to list one by one. The general picture:` }));
  if (summary) {
    showSummary(points, summary);
    points.append(el("p", { class: "note", textContent: "Key points cover the last 24 hours." }));
  }
  return el("section", { class: "feed" },
    el("div", { class: "head" }, group ? el("span", { class: "stack" }, ...members.slice(0, 3).map(letter)) : letter(source),
      el("h2", {}, group ? el("span", { class: "name", textContent: group }) : el("button", { class: "name", textContent: source.title, onclick: () => show(source) })),
      news.size > 0 && el("button", { class: "text", textContent: `Mark ${news.size} read`, onclick: () => markRead(members.filter(entry => entry.posts.length)) }),
      refreshButton(unit.key, unit.title, members), menu(group ? unit : source)),
    outcome(unit.key), ...(group ? [chips(unit, chosen), ...members.map(quietNote)] : [pausedNote(source)]),
    chosen && chosen !== "saved" && el("div", { class: "head narrowed" }, el("p", { class: "meta", textContent: `Only ${picked[0].title}` }), el("button", { class: "text", textContent: "See all its posts", onclick: () => show(picked[0]) }), menu(picked[0])),
    points,
    group && !cards.length && el("p", { class: "note", textContent: members.some(entry => entry.waiting) ? "New links show up in your next edition, or press ↻ to check now." : members.every(entry => entry.linksOnly) ? "These open in a new tab." : `Nothing in the last ${period()}.` }),
    el("div", { class: "cards" }, ...cards.slice(0, shown).map(post => post.source ? postCard(post, post.source, news.has(post.source.id + " " + post.id), group) : savedCard(post))),
    cards.length > columns && el("div", { class: "actions" },
      shown < cards.length && el("button", { class: "secondary", textContent: "Show more", onclick: () => set((rows.get(unit.key) ?? 1) + 1) }),
      shown > columns && el("button", { class: "secondary", textContent: "Show less", onclick: () => set(1) })));
}

const linkList = sources => sources.length > 0 && el("section", { class: "feed" }, el("h2", { textContent: "Open directly" }),
  el("div", { class: "list" }, ...sources.map(source => el("div", { class: "row" }, letter(source), link(source.url, source.title), el("small", { textContent: "Opens in a new tab" }), menu(source)))));

function sourceSection(source) {
  const posts = recent(source);
  const news = unreadOf(source);
  const fresh = new Set(news.map(post => post.id));
  const open = expanded.has(source.id);
  const state = source.linksOnly ? "Links only" : source.waiting ? "In the next edition"
    : [plural(posts.length, "post"), news.length && `${news.length} unread`, source.group ? `In ${source.group}` : source.focus && `Focus: ${source.focus}`].filter(Boolean).join(" · ");
  const site = source.type === "x" ? source.url.replace(/^https:\/\//, "") : "Open site";
  const section = el("section", { class: "card" },
    el("div", { class: "head" }, letter(source), el("p", { class: "meta", textContent: state }), link(source.url, site, { class: "open" }),
      news.length > 0 && el("button", { class: "text", textContent: "Mark read", onclick: () => markRead([source]) }), refreshButton(source.id, source.title, [source]), menu(source)),
    outcome(source.id), pausedNote(source));
  if (source.summary || posts.length > BUSY) {
    const box = el("div", { class: "points" });
    if (posts.length > BUSY) box.append(el("p", { class: "busy", textContent: `${posts.length} new posts in the last ${period()}: too many to cover one by one. Here’s the general picture.` }));
    if (source.summary) {
      const { used, total, dropped, at } = source.summary;
      showSummary(box, source.summary);
      box.append(el("p", { class: "note", textContent: [`AI summary of ${used} of ${total} posts from 24 hours, written ${ago(at)}`, dropped && `${plural(dropped, "unsupported point")} hidden`].filter(Boolean).join(" · ") }));
    } else box.append(el("ul", {}, ...[...posts].sort((a, b) => activity(b) - activity(a)).slice(0, 5).map(post => el("li", {}, link(post.url, post.title)))));
    section.append(box);
  }
  const row = post => postRow(post, source, fresh.has(post.id));
  if (posts.length) {
    section.append(el("ol", {}, ...posts.slice(0, open ? 300 : 5).map(row)));
    if (posts.length > 5) section.append(el("button", { class: "text", textContent: open ? "Show fewer" : `Show all ${posts.length}`, onclick: () => { open ? expanded.delete(source.id) : expanded.add(source.id); render(); } }));
  } else if (source.linksOnly) section.append(el("p", { class: "note", textContent: "Open the link above to read the newest posts there." }));
  else if (source.posts.length) section.append(
    el("p", { class: "note", textContent: source.links ? "This site has no feed, so posts have no dates. Links added from now on will show up as new. Currently on the page:" : `Nothing new in the last ${period()}. Most recent:` }),
    el("ol", {}, ...source.posts.slice(0, 10).map(row)));
  return section;
}

function render() {
  const { list, edition, run, syncError } = data;
  $("#back").hidden = selected === null;
  $("#count").hidden = selected !== null;
  $("#date").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  $("#date").hidden = selected !== null;
  $("#title").textContent = list.find(source => source.id === selected)?.title ?? (prefs.view === "latest" ? "Latest" : "Today");
  const fresh = list.filter(source => unreadOf(source).length).length;
  $("#count").textContent = !list.length ? "Nothing followed yet" : fresh ? `${plural(fresh, "source")} with something new` : "You’re all caught up";
  for (const tab of document.querySelectorAll("[data-view]")) tab.setAttribute("aria-pressed", String(tab.dataset.view === prefs.view));

  const running = run?.state === "running" && Date.now() - run.at < 15 * 60_000;
  const waiting = asked > (run?.at ?? 0) && Date.now() - asked < 10 * 60_000;
  $("#progress").textContent = running ? "GitHub is building your edition…" : waiting ? "Refresh requested. It usually takes a few minutes." : "";
  $("#refresh").disabled = running || waiting;
  $("#read-all").disabled = !list.some(source => unreadOf(source).length);
  const fetched = edition ? list.filter(source => !source.linksOnly && !source.waiting) : [];
  const added = edition?.added?.map(id => list.find(source => source.id === id)?.title).filter(Boolean) ?? [];
  const problems = [syncError, run?.state === "failed" && "The last run failed. Check Actions in digest-engine.", edition?.aiError].filter(Boolean);
  $("#problem").hidden = !problems.length;
  $("#problem").textContent = problems.join(" ");
  $("#health").textContent = [
    edition ? `Built ${ago(edition.builtAt)}` : "No edition yet. Add links, then press Refresh.",
    fetched.length && `${fetched.filter(source => !source.error).length} of ${fetched.length} sources working`,
    edition && !edition.ai && "No AI key yet, so there are no summaries", added.length > 0 && `Newly followed: ${added.slice(0, 3).join(", ")}${added.length > 3 ? ` and ${added.length - 3} more` : ""}`,
  ].filter(Boolean).join(" · ");

  const columns = drawnColumns = columnsNow();
  $("#content").style.setProperty("--columns", columns);
  const shown = list.filter(source => selected === null || source.id === selected);
  if (!list.length) $("#content").replaceChildren(el("section", { class: "card" }, el("h2", { textContent: "Add your first link" }), el("p", { textContent: "Paste a YouTube channel or any blog or news site." })));
  else if (prefs.view === "links") {
    const today = edition?.today;
    const quiet = source => !source.group && selected === null && !source.error && !recent(source).length;
    const loose = data.saved.filter(post => !post.group).reverse();
    const fresh = unit => unit.members.some(source => unreadOf(source).length);
    const newestIn = unit => Math.max(0, ...unit.members.map(source => recent(source)[0]?.at ?? 0));
    const byNews = (a, b) => fresh(b) - fresh(a) || newestIn(b) - newestIn(a);
    const box = today && el("div", { class: "points" });
    if (today) {
      if (today.overview) box.append(el("p", { class: "gist", textContent: today.overview }));
      box.append(el("ol", { class: "stories" }, ...today.points.map(({ point, posts }) => el("li", {}, link(posts[0].url, point),
        el("p", { class: "meta" }, ...posts.flatMap((post, index) => [index ? ", " : "", link(post.url, post.from ?? "Source", { title: post.title })]))))));
    }
    $("#content").replaceChildren(...(today && selected === null ? [el("section", { class: "card today" }, el("h2", { textContent: "Top stories" }), box)] : []), ...[
      ...(selected === null ? [groupNames().map(groupUnit), shown.filter(source => !source.group && !quiet(source)).map(single)].flatMap(units => units.sort(byNews)).map(unit => feed(unit, columns)) : shown.map(sourceSection)),
      selected === null && loose.length > 0 && el("section", { class: "feed" }, el("h2", { textContent: "Saved" }), el("div", { class: "cards" }, ...loose.map(savedCard))),
      pills(`Nothing in the last ${period()}`, shown.filter(source => quiet(source) && !source.linksOnly && !source.waiting)),
      pills("In your next edition", shown.filter(source => quiet(source) && !source.linksOnly && source.waiting)),
      linkList(shown.filter(source => quiet(source) && source.linksOnly)),
    ].filter(Boolean));
  } else {
    const fresh = new Map(shown.map(source => [source.id, new Set(unreadOf(source).map(post => post.id))]));
    let posts = latest(shown.map(source => ({ source, posts: source.posts })), prefs.hours, Date.now());
    const none = !posts.length;
    if (none) posts = latest(shown.map(source => ({ source, posts: source.posts })), 24 * 365, Date.now()).slice(0, 10);
    const day = time => new Date(time).toDateString();
    const names = { [day(Date.now())]: "Today", [day(Date.now() - 86400_000)]: "Yesterday" };
    const days = new Map();
    for (const post of posts.slice(0, timelineSize)) days.set(day(post.at), [...days.get(day(post.at)) ?? [], post]);
    $("#content").replaceChildren(
      ...(none ? [el("p", { class: "note", textContent: `Nothing new in the last ${period()}.${posts.length ? " Here are the most recent posts." : ""}` })] : []),
      ...[...days].map(([date, list]) => el("section", { class: "card" },
        el("h2", { textContent: names[date] ?? new Date(date).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" }) }),
        el("ol", {}, ...list.map(({ source, ...post }) => postRow(post, source, fresh.get(source.id).has(post.id), true))))),
      ...(posts.length > timelineSize ? [el("button", { class: "secondary show-more", textContent: `Show more (${posts.length - timelineSize} left)`, onclick: () => { timelineSize += 60; render(); } })] : []));
  }
}

const say = (text, bad) => { $("#message").textContent = text; $("#message").hidden = !text; $("#message").className = bad ? "error" : ""; };
const attempt = async work => { say(""); try { await work(); } catch (error) { say(error.message, true); } };
const change = (source, fields) => attempt(() => editSources(list => list.map(entry => entry.id === source.id ? { ...entry, ...fields } : entry)));
let chosen;
function setFocus(source) {
  chosen = source;
  $("#focus-title").textContent = `Focus for ${source.title}`;
  $("#focus").value = source.focus ?? "";
  $("#focus-dialog").showModal();
}
function remove(source) {
  chosen = source;
  $("#remove-title").textContent = `Stop following ${source.title}?`;
  $("#remove-dialog").showModal();
}
$("#focus-dialog form").addEventListener("submit", () => {
  const focus = $("#focus").value.trim();
  if (chosen.members) regroup(entry => entry.group === chosen.group ? { ...entry, groupFocus: focus } : entry);
  else change(chosen, { focus });
});

const regroup = edit => attempt(() => editSources(list => list.map(edit)));
const withGroup = ({ group, groupFocus, ...entry }, name, focus) => name ? { ...entry, group: name, ...(focus && { groupFocus: focus }) } : entry;
const removeGroup = ({ group }) => regroup(entry => entry.group === group ? withGroup(entry) : entry);

// Moves one link. Its new group's focus comes along.
function pickGroup(source) {
  const names = groupNames();
  if (!names.length) return editGroup(null, source);
  chosen = source;
  $("#pick-title").textContent = `Group for ${source.title}`;
  $("#pick").replaceChildren(...[["", "No group"], ...names.map(name => ["=" + name, name]), ["+", "New group…"]].map(([value, text]) => el("option", { value, textContent: text })));
  $("#pick").value = source.group ? "=" + source.group : "=" + names[0];
  $("#pick-dialog").showModal();
}
$("#pick-dialog form").addEventListener("submit", () => {
  const value = $("#pick").value;
  if (value === "+") return editGroup(null, chosen);
  const name = value.slice(1);
  regroup(entry => entry.id === chosen.id ? withGroup(entry, name, name && groupUnit(name).focus) : entry);
});

let editing = null;
function editGroup(unit, first) {
  editing = unit;
  $("#group-title").textContent = unit ? "Edit group" : "New group";
  $("#group-name").value = unit?.group ?? "";
  $("#group-status").textContent = "";
  $("#members").replaceChildren(...data.list.toSorted((a, b) => (b.group === unit?.group && Boolean(unit)) - (a.group === unit?.group && Boolean(unit)) || (b === first) - (a === first)).map(source => el("label", {},
    el("input", { type: "checkbox", value: source.id, checked: unit ? source.group === unit.group : source === first }),
    el("span", { textContent: source.title }), el("small", { textContent: source.group && source.group !== unit?.group ? `In ${source.group}` : nameOf[source.type] }))));
  $("#group-dialog").showModal();
}
$("#group-dialog form").addEventListener("submit", event => {
  const name = $("#group-name").value.trim();
  const ids = new Set([...$("#members").querySelectorAll(":checked")].map(box => box.value));
  const taken = groupNames().some(known => known !== editing?.group && known.toLowerCase() === name.toLowerCase());
  const problem = !name ? "Give the group a name." : taken ? "You already have a group with that name." : !ids.size && "Tick at least one link.";
  if (problem) { event.preventDefault(); $("#group-status").textContent = problem; return; }
  const old = editing?.group;
  const focus = editing?.focus;
  regroup(entry => ids.has(entry.id) || (entry.type === "saved" && old && entry.group === old) ? withGroup(entry, name, focus) : old && entry.group === old ? withGroup(entry) : entry);
});
$("#group-dialog form").addEventListener("input", () => { $("#group-status").textContent = ""; });
$("#new-group").addEventListener("click", () => { $("#options").hidePopover(); editGroup(null); });
$("#remove-dialog form").addEventListener("submit", () => attempt(() => editSources(list => list.filter(entry => entry.id !== chosen.id))));
for (const button of document.querySelectorAll("[data-cancel]")) button.addEventListener("click", () => button.closest("dialog").close());

$("#new-link").addEventListener("click", () => {
  $("#preview").hidden = true;
  $("#add-status").textContent = "";
  $("#add-dialog").showModal();
});
$("#add").addEventListener("submit", async event => {
  event.preventDefault();
  $("#preview").hidden = true;
  $("#add-status").className = "note";
  $("#add-status").textContent = "Checking the link…";
  $("#add-button").disabled = true;
  try {
    const { source, preview, warning } = await follow($("#link").value);
    $("#link").value = "";
    $("#add-status").textContent = `Following ${source.title}. ${warning || "It’s in your next edition."}`;
    if (preview?.length) {
      $("#preview").replaceChildren(...preview.map(post => el("li", { textContent: post.title })));
      $("#preview").hidden = false;
    }
  } catch (error) {
    $("#add-status").className = "error";
    $("#add-status").textContent = error.message;
  }
  $("#add-button").disabled = false;
});
$("#back").addEventListener("click", () => { selected = null; render(); });
$("#import").addEventListener("click", () => $("#file").click());
$("#file").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  $("#add-dialog").close();
  if (file) attempt(async () => {
    const text = await file.text();
    let entries;
    try {
      entries = text.trim().startsWith("<")
        ? [...new DOMParser().parseFromString(text, "text/xml").querySelectorAll("outline[xmlUrl]")].map(node => ({ url: node.getAttribute("xmlUrl"), title: node.getAttribute("text") }))
        : JSON.parse(text).sources;
      entries.map(entry => entry.url);
    } catch { throw new Error("That file isn’t a Daily Updates backup or an OPML feed list."); }
    let added = 0;
    await editSources(list => {
      const next = [...list];
      added = 0;
      for (const entry of entries) {
        try {
          const { key, ...found } = detect(String(entry.url));
          if (next.some(source => source.id === key)) continue;
          next.push({ id: key, ...found, title: String(entry.title || found.title).slice(0, 100), ...(entry.focus && { focus: String(entry.focus).slice(0, 200) }), addedAt: Date.now() });
          added++;
        } catch { /* Links that can't be followed are left out of the count. */ }
      }
      return next;
    });
    say(`Added ${added} of ${plural(entries.length, "link")}.`);
  });
});
$("#refresh").addEventListener("click", () => attempt(async () => {
  asked = Date.now();
  render();
  try { await editFile("refresh-request.json", () => ({ at: asked })); } catch (error) { asked = 0; render(); throw error; }
}));
$("#read-all").addEventListener("click", () => $("#options").hidePopover());
$("#refresh").addEventListener("click", () => $("#options").hidePopover());
$("#read-all").addEventListener("click", () => markRead(data.list.filter(source => source.posts.length)));
$("#hours").value = String(prefs.hours);
$("#hours").addEventListener("change", event => { prefs.hours = Number(event.target.value); local.set({ prefs }); render(); });
for (const tab of document.querySelectorAll("[data-view]")) tab.addEventListener("click", () => { prefs.view = tab.dataset.view; timelineSize = 60; local.set({ prefs }); render(); });

let signingIn;
$("#sign-in").addEventListener("click", async () => {
  signingIn?.abort();
  const { signal } = signingIn = new AbortController();
  const status = text => { if (!signal.aborted) $("#gate-status").textContent = text; };
  status("");
  $("#install").hidden = true;
  $("#sign-in").disabled = true;
  try {
    const device = await requestCode();
    $("#code").textContent = device.user_code;
    $("#start").hidden = true;
    $("#code-step").hidden = false;
    status("Waiting for you to approve on GitHub…");
    const signIn = await waitForSignIn(device, signal);
    if (!signIn) return;
    status("Opening your digest…");
    await connect(signIn);
    status("");
    await poll();
  } catch (error) {
    status(error.message);
    $("#install").hidden = !error.install;
  }
  if (signal.aborted) return;
  $("#start").hidden = false;
  $("#code-step").hidden = true;
  $("#sign-in").disabled = false;
});
$("#copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#code").textContent).catch(() => {});
  open("https://github.com/login/device", "_blank", "noopener");
});
$("#cancel-sign-in").addEventListener("click", () => {
  signingIn?.abort();
  $("#gate-status").textContent = "";
  $("#start").hidden = false;
  $("#code-step").hidden = true;
  $("#sign-in").disabled = false;
});
$("#install").href = `https://github.com/apps/${APP}/installations/new`;
$("#sign-out").addEventListener("click", signOut);

const poll = () => chrome.runtime.sendMessage({ type: "poll" });
// Rows always end neatly, so redraw when the window fits more or fewer cards.
new ResizeObserver(() => { if (data.account && columnsNow() !== drawnColumns) render(); }).observe($("#content"));
// Redraws only when something shown has changed, at most once a frame, and not while the tab is hidden.
const shownKeys = ["fresh", "edition", "sources", "reads", "run", "syncError", "myReads", "account"];
let queued = false;
let drawnAt = Date.now();
chrome.storage.onChanged.addListener(changes => {
  const changed = shownKeys.some(key => changes[key] && JSON.stringify(changes[key].oldValue ?? null) !== JSON.stringify(changes[key].newValue ?? null));
  if (!changed || queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; drawnAt = Date.now(); load(); });
});
addEventListener("focus", () => {
  poll();
  if (data.account && Date.now() - drawnAt > 60_000) { drawnAt = Date.now(); render(); } // Keeps "5 min ago" right.
});
// Look more often only while an edition is being built.
setInterval(() => { if ($("#refresh").disabled && data.account && !document.hidden) poll(); }, 15_000);
await load();
if (data.account) poll();
