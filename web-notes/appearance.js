(() => {
  const key = "web-notes-appearance";
  let selected = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  function apply() {
    document.documentElement.dataset.appearance = selected;
    const option = document.querySelector(`#appearance input[value="${selected}"]`);
    if (option) option.checked = true;
  }

  function restore() {
    try {
      const saved = localStorage.getItem(key);
      if (saved === "light" || saved === "dark") selected = saved;
      else localStorage.setItem(key, selected);
    } catch {
      // Keep this view usable when the profile blocks local storage.
    }
    apply();
  }

  restore();
  window.addEventListener("focus", restore);
  window.addEventListener("pageshow", restore);
  window.addEventListener("storage", event => {
    if (event.key === key) restore();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const picker = document.querySelector("#appearance");
    apply();
    picker?.addEventListener("change", event => {
      selected = event.target.value;
      apply();
      try {
        localStorage.setItem(key, selected);
      } catch {
        // Keep the choice for this view if the profile blocks local storage.
      }
    });
  });
})();
