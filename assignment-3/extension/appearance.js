// Follows the Mac's light or dark setting unless you choose one.
(() => {
  const key = "digest-look";
  const system = matchMedia("(prefers-color-scheme: dark)");
  let choice = "auto";
  function apply() {
    try { choice = localStorage.getItem(key) ?? "auto"; } catch { /* Storage can be blocked. Auto still works. */ }
    document.documentElement.dataset.appearance = choice === "auto" ? (system.matches ? "dark" : "light") : choice;
    const option = document.querySelector(`#appearance input[value="${choice}"]`);
    if (option) option.checked = true;
  }
  apply();
  system.addEventListener("change", apply);
  addEventListener("storage", apply);
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.querySelector("#appearance")?.addEventListener("change", event => {
      try { localStorage.setItem(key, event.target.value); } catch { /* As above. */ }
      apply();
    });
  });
})();
