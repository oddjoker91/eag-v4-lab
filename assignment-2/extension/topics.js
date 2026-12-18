const SubscriptionTopics = (() => {
  async function attachFeedback(card, video, topic, account, makeElement) {
    const payload = JSON.stringify([account, topic.toLowerCase(), video.id]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    const key = "subscription-feedback:" + [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    const feedback = makeElement("div", "", "subs-only-feedback");
    feedback.setAttribute("role", "group");
    feedback.setAttribute("aria-label", "Feedback for " + video.title);
    const notice = makeElement("span");
    notice.setAttribute("role", "status");
    const buttons = new Map([
      ["helpful", makeElement("button", "Helpful")],
      ["irrelevant", makeElement("button", "Not relevant")],
    ]);
    let current;
    try {
      current = (await chrome.storage.local.get(key))[key];
    } catch {
      notice.textContent = "Feedback is unavailable.";
      card.append(notice);
      return;
    }

    for (const [vote, button] of buttons) {
      button.type = "button";
      button.setAttribute("aria-pressed", String(current === vote));
      button.addEventListener("click", async () => {
        const next = current === vote ? undefined : vote;
        for (const option of buttons.values()) option.disabled = true;
        try {
          if (next) await chrome.storage.local.set({ [key]: next });
          else await chrome.storage.local.remove(key);
          current = next;
          for (const [value, option] of buttons) option.setAttribute("aria-pressed", String(current === value));
          notice.textContent = next ? "Feedback saved." : "Feedback cleared.";
        } catch {
          notice.textContent = "Couldn’t save feedback. Try again.";
        } finally {
          for (const option of buttons.values()) option.disabled = false;
        }
      });
      feedback.append(button);
    }
    card.append(feedback, notice);
  }

  function mount(videos, videoCard, signal, makeElement, account) {
    const controls = makeElement("section", "", "subs-only-topics");
    const form = makeElement("form", "", "subs-only-topic-actions");
    const input = makeElement("input");
    input.type = "search";
    input.maxLength = 160;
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
    const disclosure = makeElement("p", "Sends your search and available video details to your selected AI provider.");
    const schema = makeElement("details", "", "subs-only-search-schema");
    const schemaPreview = makeElement("pre");
    schema.append(makeElement("summary", "JSON schema"), schemaPreview);
    schema.addEventListener("toggle", async () => {
      if (!schema.open || schemaPreview.textContent) return;
      schemaPreview.textContent = "Loading schema…";
      try {
        const definition = await chrome.runtime.sendMessage({ type: "subscription-search-schema" });
        schemaPreview.textContent = definition ? JSON.stringify(definition, null, 2) : "Schema unavailable.";
      } catch {
        schemaPreview.textContent = "Schema unavailable.";
      }
    });
    const status = makeElement("p");
    status.setAttribute("role", "status");
    const results = makeElement("section");
    const heading = makeElement("h2");
    const grid = makeElement("ul", "", "subs-only-topic-results");
    const resultLabel = makeElement("div", "", "subs-only-search-label");
    const dismiss = makeElement("button", "×");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", "Clear search results");
    const refresh = makeElement("button", "Refresh results");
    refresh.type = "button";
    refresh.hidden = true;
    resultLabel.append(heading, refresh, dismiss);
    results.append(resultLabel, grid);
    results.hidden = true;
    controls.append(form, disclosure, schema, status, results);

    const candidates = [...videos].sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
    const byId = new Map(candidates.map((video, index) => [index + 1, video]));
    const snapshots = candidates.map(({ id, title, duration, channel, snippet }) => ({ id, title, duration, channel, snippet }));

    function clearResults() {
      grid.replaceChildren();
      results.hidden = true;
      refresh.hidden = true;
    }

    function search(topic, bypassCache = false) {
      if (!topic || apply.disabled) return;

      apply.disabled = dismiss.disabled = refresh.disabled = true;
      clearResults();
      heading.textContent = "Results for “" + topic + "”";
      status.textContent = "Finding matching videos…";
      let finished = false;
      const port = chrome.runtime.connect({ name: "subscription-topics" });
      const cancel = () => port.disconnect();
      signal.addEventListener("abort", cancel, { once: true });

      port.onMessage.addListener(event => {
        if (event.type === "provider") {
          status.textContent = "Finding matches with " + event.label + "…";
          return;
        }
        if (event.type === "match") {
          const video = byId.get(event.id);
          if (!video) return;
          grid.append(videoCard(video, { preview: true }));
          results.hidden = false;
          status.textContent = "Receiving video matches…";
          return;
        }
        if (event.type === "retry") {
          clearResults();
          status.textContent = "Checking a corrected reply…";
          return;
        }
        clearResults();
        if (event.type === "result") {
          const matches = event.videos;
          for (const video of matches) {
            const card = videoCard(video);
            grid.append(card);
            void attachFeedback(card, video, topic, account, makeElement);
          }
          results.hidden = false;
          refresh.hidden = false;
          refresh.onclick = () => {
            input.value = topic;
            search(topic, true);
          };
          const summary = matches.length
            ? matches.length + (matches.length === 1 ? " match" : " matches")
            : "No matching videos in these uploads.";
          status.textContent = event.cached ? "Saved results · " + summary : summary;
        } else {
          status.textContent = event.message;
        }
        finished = true;
        apply.disabled = dismiss.disabled = refresh.disabled = false;
        signal.removeEventListener("abort", cancel);
        port.disconnect();
      });
      port.onDisconnect.addListener(() => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted || finished) return;
        clearResults();
        status.textContent = "The search ended. Try again.";
        apply.disabled = dismiss.disabled = refresh.disabled = false;
      });
      port.postMessage({ topic, account, candidates: snapshots, refresh: bypassCache });
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      search(input.value.trim());
    });
    dismiss.addEventListener("click", () => {
      input.value = "";
      clearResults();
      status.textContent = "";
      input.focus();
    });
    input.addEventListener("input", () => {
      if (input.value || apply.disabled) return;
      clearResults();
      status.textContent = "";
    });
    return controls;
  }

  return { mount };
})();
