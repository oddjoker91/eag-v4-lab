import { chosenTopicSchema, groupTopics, matchTopic, topicCacheKey, validTopic, validVideos } from "./topic-engine.mjs";
import { providers, streamTopics } from "./providers.mjs";
import { readSavedTopics, readSettings, saveTopics } from "./settings.mjs";

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "subscription-topics" || port.sender?.id !== chrome.runtime.id ||
      port.sender?.frameId !== 0 || !port.sender?.url?.startsWith("https://www.youtube.com/")) return;

  const controller = new AbortController();
  let active = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async message => {
    if (active) return;
    active = true;
    const send = event => {
      if (!controller.signal.aborted) port.postMessage(event);
    };
    try {
      const { topic = null, videos } = message ?? {};
      if (topic !== null && !validTopic(topic)) throw new Error("Enter a topic of up to 60 characters.");
      if (!validVideos(videos, topic === null ? 24 : Infinity)) throw new Error("Couldn’t read the video titles. Refresh YouTube and try again.");
      const { provider, keys } = await readSettings();
      const key = keys[provider];
      if (!key) throw new Error("Open the extension popup, choose a provider, and save your API key.");
      const cacheKey = await topicCacheKey(provider, providers[provider].model, videos, topic);
      const saved = await readSavedTopics(cacheKey);
      if (saved) {
        send({ type: "result", topics: saved, cached: true });
        return;
      }
      if (controller.signal.aborted) return;
      send({ type: "provider", label: providers[provider].label });
      let result;
      async function* generate(prompt) {
        const timeout = AbortSignal.timeout(60_000);
        try {
          yield* streamTopics(provider, key, prompt, AbortSignal.any([controller.signal, timeout]),
            providers[provider].model, topic === null ? undefined : chosenTopicSchema);
        } catch (error) {
          if (timeout.aborted) throw new Error(providers[provider].label + " did not finish within 60 seconds.");
          throw error;
        }
      }
      const forward = event => {
        if (event.type === "result") result = event.topics;
        else send(event);
      };
      if (topic === null) await groupTopics(videos, generate, forward);
      else await matchTopic(topic, videos, generate, forward);
      if (result && !controller.signal.aborted) {
        const topics = await saveTopics(cacheKey, result);
        send({ type: "result", topics });
      }
    } catch (error) {
      const message = error instanceof TypeError || error instanceof SyntaxError
          ? "Couldn’t contact the provider or read its reply. Check your connection and try again."
          : error.message;
      send({ type: "error", message });
    }
  });
});
