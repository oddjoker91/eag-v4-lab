const SubscriptionTopics = (() => {
  const labelPattern = /"label"\s*:\s*("(?:[^"\\]|\\.)*")/g;

  function mount(videos, videoCard, signal, makeElement) {
    const controls = makeElement("section", "", "subs-only-topics");
    const button = makeElement("button", "Group by topic");
    const disclosure = makeElement("p", "Sends up to 24 recent video titles to your selected AI provider.");
    const status = makeElement("p");
    status.setAttribute("role", "status");
    const stream = makeElement("details", "", "subs-only-topic-stream");
    const streamLabel = makeElement("summary", "Model output");
    const raw = makeElement("pre");
    stream.append(streamLabel, raw);
    stream.hidden = true;
    const tabs = makeElement("div", "", "subs-only-topic-tabs");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "Subscription topics");
    const results = makeElement("section");
    results.hidden = true;
    const candidates = videos.slice(0, 24).sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
    const byId = new Map(candidates.map((video, index) => [index + 1, video]));
    controls.append(button, disclosure, status, stream, tabs, results);

    function showTopics(topics) {
      tabs.replaceChildren();
      results.hidden = true;
      if (!topics.length) return;

      for (const topic of [null, ...topics]) {
        const chip = makeElement("button", topic?.label ?? "All");
        chip.setAttribute("aria-pressed", String(topic === null));
        chip.addEventListener("click", () => {
          for (const tab of tabs.children) tab.setAttribute("aria-pressed", String(tab === chip));
          results.hidden = !topic;
          if (!topic) return;
          const grid = makeElement("ul", "", "subs-only-topic-results");
          for (const id of topic.videoIds) grid.append(videoCard(byId.get(id)));
          results.replaceChildren(makeElement("h2", topic.label), grid);
        });
        tabs.append(chip);
      }
    }

    button.addEventListener("click", () => {
      button.disabled = true;
      showTopics([]);
      status.textContent = "Finding topics…";
      raw.textContent = "";
      stream.hidden = true;
      stream.open = true;
      let completed = false;
      const port = chrome.runtime.connect({ name: "subscription-topics" });
      const cancel = () => port.disconnect();
      signal.addEventListener("abort", cancel, { once: true });
      port.onMessage.addListener(event => {
        if (event.type === "provider") {
          status.textContent = "Finding topics with " + event.label + "…";
          return;
        }
        if (event.type === "chunk") {
          stream.hidden = false;
          streamLabel.textContent = "Model output · streaming";
          raw.append(document.createTextNode(event.text));
          const labels = [];
          for (const match of raw.textContent.matchAll(labelPattern)) {
            try {
              const label = JSON.parse(match[1]).trim();
              if (label) labels.push(label);
            } catch {
              // Ignore malformed preview strings. The full response is checked before enabling topics.
            }
          }
          if (labels.length) status.textContent = "Draft topics: " + labels.slice(0, 3).join(" · ");
          return;
        }
        if (event.type === "retry") {
          raw.textContent = "";
          stream.hidden = true;
          status.textContent = "Checking a corrected reply…";
          return;
        }
        if (event.type === "result") {
          showTopics(event.topics);
          status.textContent = event.cached ? "Using saved topics for these uploads." : "";
          if (!event.topics.length) status.textContent = "No clear topics found in these uploads.";
        } else {
          status.textContent = event.message;
        }
        stream.open = false;
        streamLabel.textContent = event.type === "result" ? "Model output" : "Partial model output";
        completed = true;
        button.disabled = false;
        signal.removeEventListener("abort", cancel);
        port.disconnect();
      });
      port.onDisconnect.addListener(() => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted || completed) return;
        stream.open = false;
        streamLabel.textContent = "Partial model output";
        status.textContent = "The topic request ended. Try again.";
        button.disabled = false;
      });
      port.postMessage([...byId].map(([id, video]) => ({ id, title: video.title.slice(0, 300) })));
    });
    return controls;
  }

  return { mount };
})();
