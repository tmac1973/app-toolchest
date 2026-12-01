import type { Child } from "hono/jsx";

export interface LayoutProps {
  title: string;
  /** When set, the header shows a logout button that posts this CSRF token. */
  logoutCsrf?: string | undefined;
  children?: Child;
}

export function Layout({ title, logoutCsrf, children }: LayoutProps) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · App Toolchest`}</title>
        {/* htmx would inject an inline <style>; the CSP forbids that, so app.css carries those rules. */}
        <meta name="htmx-config" content='{"includeIndicatorStyles":false}' />
        <link rel="stylesheet" href="/static/app.css" />
        <script src="/static/htmx.min.js" defer></script>
      </head>
      <body>
        <header class="topbar">
          <a class="brand" href="/">
            App Toolchest
          </a>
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
  );
}

export function ErrorNote({ message }: { message?: string | undefined }) {
  return message ? (
    <p class="error" role="alert">
      {message}
    </p>
  ) : null;
}
