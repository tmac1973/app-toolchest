// Small behaviours for the manager UI. Loaded on every page; no inline scripts (CSP).
(() => {
  const MAX_LOG_LINES = 2000;
  const nearBottom = new WeakMap();

  // Follow the log tail only when the reader is already at the bottom.
  document.addEventListener("htmx:sseBeforeMessage", (e) => {
    const view = e.target.closest?.(".log-view");
    if (view) nearBottom.set(view, view.scrollHeight - view.scrollTop - view.clientHeight < 40);
  });
  document.addEventListener("htmx:sseMessage", (e) => {
    const view = e.target.closest?.(".log-view");
    if (!view) return;
    while (view.childElementCount > MAX_LOG_LINES) view.firstElementChild.remove();
    if (nearBottom.get(view) !== false) view.scrollTop = view.scrollHeight;
  });
})();
