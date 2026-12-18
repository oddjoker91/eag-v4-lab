const SubscriptionTopics = (() => {
  const labelPattern = /"label"\s*:\s*("(?:[^"\\]|\\.)*")/g;

  function mount(videos, videoCard, signal, makeElement) {
    const controls = makeElement("section", "", "subs-only-topics");
    const button = makeElement("button", "Group by topic");
    const actions = makeElement("div", "", "subs-only-topic-actions");
    const form = makeElement("form");
    const input = makeElement("input");
    input.type = "search";
    input.maxLength = 60;
    input.required = true;
    input.placeholder = "Search subscriptions";
    input.setAttribute("aria-label", "Search subscriptions");
    const apply = makeElement("button");
    apply.type = "submit";
    apply.setAttribute("aria-label", "Search");
    apply.title = "Search";
    const icon = makeElement("span", "", "subs-only-search-icon");
    icon.setAttribute("aria-hidden", "true");
    apply.append(icon);
    form.append(input, apply);
    actions.append(button, form);
    const disclosure = makeElement("p", "Sends recent video titles and any topic you enter to your selected AI provider.");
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
    let generatedTopics = [];
    let chosenTopic;
    controls.append(actions, disclosure, status, stream, tabs, results);

    function showTopics(selected) {
      const label = chosenTopic?.label.toLowerCase();
      const suggestions = generatedTopics.filter(topic => topic.label.toLowerCase() !== label);
      const topics = chosenTopic ? [chosenTopic, ...suggestions.slice(0, 2)] : suggestions;
      tabs.replaceChildren();
      results.hidden = true;
      if (!topics.length) return;

      for (const topic of [null, ...topics]) {
        const name = topic?.label ?? "All";
        const chip = makeElement("button", topic?.label.toLowerCase() === "all" ? "Topic: " + name : name);
        chip.type = "button";
        chip.setAttribute("aria-pressed", "false");
        chip.addEventListener("click", () => {
          for (const tab of tabs.querySelectorAll("[aria-pressed]")) tab.setAttribute("aria-pressed", String(tab === chip));
          results.hidden = !topic;
          if (!topic) return;
          const grid = makeElement("ul", "", "subs-only-topic-results");
          for (const id of topic.videoIds) grid.append(videoCard(topic.byId.get(id)));
          results.replaceChildren(makeElement("h2", name), grid);
        });
        if (topic && topic === chosenTopic) {
          const pair = makeElement("span", "", "subs-only-search-chip");
          const remove = makeElement("button", "×");
          remove.type = "button";
          remove.setAttribute("aria-label", "Clear search for " + name);
          remove.addEventListener("click", () => {
            chosenTopic = undefined;
            input.value = "";
            status.textContent = "";
            showTopics(null);
            input.focus();
          });
          pair.append(chip, remove);
          tabs.append(pair);
        } else {
          tabs.append(chip);
        }
        if (topic === selected) chip.click();
      }
    }

    function requestTopics(topic) {
      button.disabled = apply.disabled = true;
      status.textContent = topic ? "Finding videos for “" + topic + "”…" : "Finding topics…";
      raw.textContent = "";
      stream.hidden = true;
      stream.open = true;
      const candidates = (topic ? [...videos] : videos.slice(0, 24))
        .sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
      const byId = new Map(candidates.map((video, index) => [index + 1, video]));
      let completed = false;
      const port = chrome.runtime.connect({ name: "subscription-topics" });
      const cancel = () => port.disconnect();
      signal.addEventListener("abort", cancel, { once: true });
      port.onMessage.addListener(event => {
        if (event.type === "provider") {
          status.textContent = topic ? "Matching videos with " + event.label + "…" : "Finding topics with " + event.label + "…";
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
          const matches = event.topics.map(match => ({ ...match, byId }));
          if (topic) chosenTopic = matches[0];
          else generatedTopics = matches;
          showTopics(topic ? chosenTopic ?? null : null);
          status.textContent = event.cached ? "Using saved topics for these uploads." : "";
          if (!matches.length) status.textContent = topic
            ? "No matching videos for “" + topic + "” in these uploads."
            : "No clear topics found in these uploads.";
        } else {
          status.textContent = event.message;
        }
        stream.open = false;
        streamLabel.textContent = event.type === "result" ? "Model output" : "Partial model output";
        completed = true;
        button.disabled = apply.disabled = false;
        signal.removeEventListener("abort", cancel);
        port.disconnect();
      });
      port.onDisconnect.addListener(() => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted || completed) return;
        stream.open = false;
        streamLabel.textContent = "Partial model output";
        status.textContent = "The topic request ended. Try again.";
        button.disabled = apply.disabled = false;
      });
      port.postMessage({ topic, videos: [...byId].map(([id, video]) => ({ id, title: video.title.slice(0, 300) })) });
    }

    button.addEventListener("click", () => requestTopics(null));
    form.addEventListener("submit", event => {
      event.preventDefault();
      const topic = input.value.trim();
      if (topic && !apply.disabled) requestTopics(topic);
    });
    return controls;
  }

  return { mount };
})();
