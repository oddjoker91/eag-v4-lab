import { groupTopics, validVideos } from "./topic-engine.mjs";
import { providers, streamTopics } from "./providers.mjs";
import { readSettings } from "./settings.mjs";

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "subscription-topics" || port.sender?.id !== chrome.runtime.id ||
      port.sender?.frameId !== 0 || !port.sender?.url?.startsWith("https://www.youtube.com/")) return;

  const controller = new AbortController();
  let active = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async videos => {
    if (active) return;
    active = true;
    const timeout = AbortSignal.timeout(45_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const send = event => {
      if (!controller.signal.aborted) port.postMessage(event);
    };
    try {
      if (!validVideos(videos)) throw new Error("Couldn’t read the video titles. Refresh YouTube and try again.");
      const { provider, keys } = await readSettings();
      const key = keys[provider];
      if (!key) throw new Error("Open the extension popup, choose a provider, and save your API key.");
      send({ type: "provider", label: providers[provider].label });
      await groupTopics(videos, prompt => streamTopics(provider, key, prompt, signal), send);
    } catch (error) {
      const message = timeout.aborted ? "The topic request timed out. Try again."
        : error instanceof TypeError || error instanceof SyntaxError
          ? "Couldn’t contact the provider or read its reply. Check your connection and try again."
          : error.message;
      send({ type: "error", message });
    }
  });
});
