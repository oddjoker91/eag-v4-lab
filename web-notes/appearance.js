(() => {
  const key = "web-notes-appearance";
  const browserTheme = matchMedia("(prefers-color-scheme: dark)");

  function preference(value) {
    return value === "light" || value === "dark" ? value : "system";
  }

  let selected = "system";
  function apply() {
    document.documentElement.dataset.appearance = selected === "system"
      ? (browserTheme.matches ? "dark" : "light")
      : selected;
    const option = document.querySelector(`#appearance input[value="${selected}"]`);
    if (option) option.checked = true;
  }

  function restore() {
    try {
      selected = preference(localStorage.getItem(key));
    } catch {
      // The browser preference also works when this profile blocks local storage.
    }
    apply();
  }

  restore();
  window.addEventListener("focus", restore);
  window.addEventListener("pageshow", restore);
  browserTheme.addEventListener("change", apply);
  window.addEventListener("storage", event => {
    if (event.key !== key) return;
    selected = preference(event.newValue);
    apply();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const picker = document.querySelector("#appearance");
    apply();
    picker.addEventListener("change", event => {
      selected = preference(event.target.value);
      apply();
      try {
        localStorage.setItem(key, selected);
      } catch {
        // Keep the choice for this view if the profile blocks local storage.
      }
    });
  });
})();
