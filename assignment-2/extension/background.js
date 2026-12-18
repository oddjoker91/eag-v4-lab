import { chosenTopicSchema, matchTopic, searchCacheKey, semanticCandidates, topicCacheKey, validTopic, validVideos } from "./topic-engine.mjs";
import { providers, streamTopics } from "./providers.mjs";
import { readSavedTopics, readSearchResults, readSettings, saveSearchResults } from "./settings.mjs";

function isYouTubeTab(sender) {
  return sender?.id === chrome.runtime.id && sender.frameId === 0 &&
    sender.url?.startsWith("https://www.youtube.com/");
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "subscription-topics" || !isYouTubeTab(port.sender)) return;

  const controller = new AbortController();
  let active = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async message => {
    if (active) return;
    active = true;
    const send = event => {
      if (!controller.signal.aborted) port.postMessage(event);
    };
    const sendResults = (saved, cached = false) => {
      const result = Array.isArray(saved) ? { videos: saved } : saved;
      send({ type: "result", ...result, cached });
    };
    try {
      const { topic, account, candidates, refresh } = message ?? {};
      if (!validTopic(topic)) throw new Error("Enter a search of up to 160 characters.");
      if (typeof account !== "string" || !/^(?:UC[\w-]{22}|session-[a-f0-9]{64})$/.test(account)) {
        throw new Error("Couldn’t identify this YouTube account. Refresh YouTube and try again.");
      }
      const cacheKey = await searchCacheKey(account, topic);
      if (refresh !== true) {
        const saved = await readSearchResults(cacheKey);
        if (saved !== undefined) {
          sendResults(saved, true);
          return;
        }
      }
      if (!Array.isArray(candidates) || candidates.some(video => typeof video?.id !== "string" ||
          !/^[\w-]{11}$/.test(video.id) || typeof video.title !== "string" ||
          (video.channel !== undefined && typeof video.channel !== "string") ||
          (video.snippet !== undefined && typeof video.snippet !== "string") ||
          typeof video.duration !== "string" || !/^\d+(?::\d{2}){1,2}$/.test(video.duration))) {
        throw new Error("Couldn’t read the loaded videos. Refresh YouTube and try again.");
      }
      const videos = candidates.map((video, index) => ({ id: index + 1, title: video.title.slice(0, 300) }));
      if (!validVideos(videos, Infinity)) throw new Error("Couldn’t read the loaded videos. Refresh YouTube and try again.");
      const { provider, keys } = await readSettings();
      const model = providers[provider].model;
      if (refresh !== true) {
        const previousKey = await topicCacheKey(provider, model, videos, topic);
        const previous = await readSavedTopics(previousKey);
        const ids = previous?.[0]?.videoIds ?? [];
        if (previous && ids.every(id => candidates[id - 1])) {
          const saved = await saveSearchResults(cacheKey, { videos: ids.map(id => candidates[id - 1]) }, false);
          sendResults(saved, true);
          return;
        }
      }
      const key = keys[provider];
      if (!key) throw new Error("Open the extension popup, choose a provider, and save your API key.");
      if (controller.signal.aborted) return;
      send({ type: "provider", label: providers[provider].label });
      let result;
      let output = "";
      async function* generate(prompt) {
        output = "";
        const timeout = AbortSignal.timeout(60_000);
        try {
          for await (const text of streamTopics(provider, key, prompt, AbortSignal.any([controller.signal, timeout]),
            model, chosenTopicSchema)) {
            output += text;
            send({ type: "output", text });
            yield text;
          }
        } catch (error) {
          if (timeout.aborted) throw new Error(providers[provider].label + " did not finish within 60 seconds.");
          throw error;
        }
      }
      const forward = event => {
        if (event.type === "result") result = event.topics;
        else send(event);
      };
      await matchTopic(topic, semanticCandidates(videos, candidates), generate, forward);
      if (result && !controller.signal.aborted) {
        const matches = (result[0]?.videoIds ?? []).map(id => candidates[id - 1]);
        const saved = await saveSearchResults(cacheKey, { videos: matches, output }, refresh === true);
        sendResults(saved);
      }
    } catch (error) {
      const message = error instanceof TypeError || error instanceof SyntaxError
          ? "Couldn’t contact the provider or read its reply. Check your connection and try again."
          : error.message;
      send({ type: "error", message });
    }
  });
});
