import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import { assetUrl } from "../http/routes/static.js";

export interface LayoutProps {
  title: string;
  /** When set, the header shows a logout button that posts this CSRF token. */
  logoutCsrf?: string | undefined;
  children?: Child;
}

export function Layout({ title, logoutCsrf, children }: LayoutProps) {
  return (
    <>
      {/* Without it browsers lay the page out in quirks mode. */}
      {raw("<!doctype html>")}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>{`${title} · App Toolchest`}</title>
          {/* htmx would inject an inline <style>; the CSP forbids that, so app.css carries those rules. */}
          <meta name="htmx-config" content='{"includeIndicatorStyles":false}' />
          <link rel="stylesheet" href={assetUrl("app.css")} />
          <script src={assetUrl("htmx.min.js")} defer></script>
          <script src={assetUrl("htmx-ext-sse.js")} defer></script>
          <script src={assetUrl("ui.js")} defer></script>
        </head>
        <body>
          <header class="topbar">
            <a class="brand" href="/">
              App Toolchest
            </a>
            {logoutCsrf !== undefined && (
              <nav class="topnav">
                <a href="/">Apps</a>
                <a href="/connections">Connections</a>
              </nav>
            )}
            {logoutCsrf !== undefined && (
              <form method="post" action="/logout" class="logout">
                <input type="hidden" name="_csrf" value={logoutCsrf} />
                <button type="submit" class="link">
                  Log out
                </button>
              </form>
            )}
          </header>
          <main>{children}</main>
        </body>
      </html>
    </>
  );
}

export function ErrorNote({ message }: { message?: string | undefined }) {
  return message ? (
    <p class="error" role="alert">
      {message}
    </p>
  ) : null;
}
