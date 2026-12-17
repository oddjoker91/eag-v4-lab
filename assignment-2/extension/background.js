chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "subscription-topics" || port.sender?.id !== chrome.runtime.id ||
      port.sender?.frameId !== 0 || !port.sender?.url?.startsWith("https://www.youtube.com/")) return;

  const controller = new AbortController();
  let active = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async videos => {
    if (active) return;
    active = true;
    try {
      const response = await fetch("http://127.0.0.1:7842/topics", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Subscription-Topics": "1" },
        body: JSON.stringify(videos),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error("Relay rejected the request.");
      const stream = response.body.pipeThrough(new TextDecoderStream());
      let pending = "";
      for await (const chunk of stream) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        for (const line of lines) {
          if (line) port.postMessage(JSON.parse(line));
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        port.postMessage({ type: "error", message: "Couldn’t reach the local topic server. Check that it is running." });
      }
    }
  });
});
