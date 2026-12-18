export function beginCapture(tab, projectKey) {
  if (!projectKey) throw new Error("Create or choose a project before capturing.");
  if (!tab?.id || !/^https?:\/\//.test(tab.url ?? "")) {
    throw new Error("Open a web page to capture a region.");
  }
  return chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: selectRegion,
    args: [tab.url, projectKey]
  });
}

export function selectRegion(expectedUrl, projectKey) {
  if (globalThis.pageCaptureNotesSelecting) {
    throw new Error("A capture is already in progress. Press Esc to cancel the selection.");
  }
  globalThis.pageCaptureNotesToast?.remove();

  const host = document.createElement("div");
  host.popover = "manual";
  const shadow = host.attachShadow({ mode: "closed" });
  const styles = new CSSStyleSheet();
  styles.replaceSync(`
    :host {
      all: initial; position: fixed; inset: 0; width: auto; height: auto;
      margin: 0; padding: 0; border: 0; overflow: hidden; cursor: crosshair;
      background: rgb(0 0 0 / 36%); touch-action: none; user-select: none;
    }
    :host(:has(.box:not([hidden]))) { background: transparent; }
    .box {
      position: absolute; outline: 2px solid white; box-shadow: 0 0 0 200vmax rgb(0 0 0 / 36%);
      pointer-events: none;
    }
    .hint {
      position: absolute; top: 16px; left: 50%; transform: translateX(-50%);
      background: #181c26; color: white; border-radius: 8px; padding: 10px 14px;
      box-sizing: border-box; width: max-content; max-width: calc(100% - 24px);
      font: 600 14px system-ui; text-align: center; pointer-events: none;
    }
  `);
  shadow.adoptedStyleSheets = [styles];
  const box = document.createElement("div");
  box.className = "box";
  box.hidden = true;
  const hint = document.createElement("div");
  hint.className = "hint";
  hint.textContent = "Drag to capture · Esc to cancel";
  shadow.append(box, hint);
  document.documentElement.append(host);
  host.showPopover();
  globalThis.pageCaptureNotesSelecting = true;

  let start;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const viewport = { width: innerWidth, height: innerHeight };

  function cleanup() {
    listeners.abort();
    host.remove();
  }

  function cancel() {
    cleanup();
    globalThis.pageCaptureNotesSelecting = false;
  }

  function bounds(event) {
    const x = Math.min(viewport.width, Math.max(0, event.clientX));
    const y = Math.min(viewport.height, Math.max(0, event.clientY));
    return {
      left: Math.min(start.x, x), top: Math.min(start.y, y),
      right: Math.max(start.x, x), bottom: Math.max(start.y, y)
    };
  }

  host.addEventListener("pointerdown", event => {
    if (event.button !== 0 || start) return;
    event.preventDefault();
    host.setPointerCapture(event.pointerId);
    start = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    hint.hidden = true;
  });

  host.addEventListener("pointermove", event => {
    if (start?.pointerId !== event.pointerId) return;
    const { left, top, right, bottom } = bounds(event);
    Object.assign(box.style, {
      left: `${left}px`, top: `${top}px`,
      width: `${right - left}px`, height: `${bottom - top}px`
    });
    box.hidden = false;
  });

  host.addEventListener("pointerup", async event => {
    if (start?.pointerId !== event.pointerId) return;
    const region = bounds(event);
    if (region.right - region.left < 3 || region.bottom - region.top < 3) {
      start = null;
      box.hidden = true;
      hint.hidden = false;
      hint.textContent = "Drag a larger region · Esc to cancel";
      return;
    }

    try {
      // Keep the overlay in place until Chrome dispatches the click ending this drag.
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (listeners.signal.aborted) return;
      host.remove();
      // Allow the browser to paint the page without the selection overlay.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (listeners.signal.aborted) return;
      if (innerWidth !== viewport.width || innerHeight !== viewport.height) {
        throw new Error("The window resized. Start a new selection.");
      }
      const result = await chrome.runtime.sendMessage({ type: "capture-region", expectedUrl, projectKey, viewport, region });
      if (!result?.ok) throw new Error(result?.error || "The capture could not be saved.");
      if (!listeners.signal.aborted) notify("Capture saved. Reopen the extension to add notes.");
    } catch (error) {
      if (!listeners.signal.aborted) notify(error.message);
    } finally {
      if (!listeners.signal.aborted) cancel();
    }
  });

  host.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
  });
  host.addEventListener("pointercancel", cancel);
  host.addEventListener("wheel", event => event.preventDefault(), { passive: false });
  window.addEventListener("resize", cancel, options);
  window.addEventListener("pagehide", cancel, options);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  }, options);
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  }, options);

  function notify(text) {
    const toast = document.createElement("div");
    toast.popover = "manual";
    toast.setAttribute("role", "status");
    const root = toast.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host {
        all: initial; position: fixed; inset: auto 20px 20px auto; margin: 0;
        width: fit-content; max-width: calc(100vw - 40px); padding: 12px 16px; border: 0;
        box-sizing: border-box; overflow-wrap: anywhere;
        background: #181c26; color: white; border-radius: 8px; pointer-events: none;
        font: 600 14px system-ui;
      }
    `);
    root.adoptedStyleSheets = [sheet];
    root.textContent = text;
    document.documentElement.append(toast);
    toast.showPopover();
    globalThis.pageCaptureNotesToast = toast;
    setTimeout(() => {
      toast.remove();
      if (globalThis.pageCaptureNotesToast === toast) globalThis.pageCaptureNotesToast = null;
    }, 3500);
  }
}
