import { raw } from "hono/html";
import { assetUrl } from "../../http/routes/static.js";

/** A full-window xterm.js terminal. `static/terminal.js` connects it to the WebSocket. */
export function TerminalPage({ app }: { app: string }) {
  return (
    <>
      {raw("<!doctype html>")}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>{`${app} terminal · App Toolchest`}</title>
          <link rel="stylesheet" href={assetUrl("app.css")} />
          <link rel="stylesheet" href={assetUrl("xterm/xterm.css")} />
          <script src={assetUrl("xterm/xterm.js")} defer></script>
          <script src={assetUrl("xterm/addon-fit.js")} defer></script>
          <script src={assetUrl("terminal.js")} defer></script>
        </head>
        <body class="terminal-page">
          <div class="terminal-bar">
            <strong>{app}</strong>
            <span class="muted">/app/src as root. Changes here are not committed; push from your clone instead.</span>
            <span id="terminal-status">Connecting…</span>
            <a href={`/apps/${app}`}>Back to app</a>
          </div>
          <div id="terminal" data-ws={`/apps/${app}/terminal/ws`}></div>
        </body>
      </html>
    </>
  );
}
