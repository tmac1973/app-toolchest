// The web terminal: xterm.js on a WebSocket to /apps/<app>/terminal/ws.
// Binary frames carry terminal bytes both ways; text frames carry resize messages.
(() => {
  const el = document.getElementById("terminal");
  const status = document.getElementById("terminal-status");
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 14,
    scrollback: 5000,
    theme: { background: "#0d1117" },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  fit.fit();
  term.focus();

  const url = new URL(el.dataset.ws, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const encoder = new TextEncoder();

  const sendSize = () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  };

  ws.addEventListener("open", () => {
    status.textContent = "Connected";
    sendSize();
  });
  ws.addEventListener("message", (e) => {
    term.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data));
  });
  ws.addEventListener("close", (e) => {
    status.textContent = "Disconnected";
    term.write(`\r\n\x1b[33m[session closed${e.reason ? `: ${e.reason}` : ""}]\x1b[0m\r\n`);
  });

  term.onData((data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
  });
  term.onResize(sendSize);
  let pending;
  window.addEventListener("resize", () => {
    clearTimeout(pending);
    pending = setTimeout(() => fit.fit(), 100);
  });
})();
