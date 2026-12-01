/**
 * The headless browser may only load an app's own preview and live sites.
 * URLs are built here from the app's hostnames; paths cannot change the host.
 */

export type Target = "preview" | "live";

/** `host:port` of the app's preview and live sites. */
export function allowedHosts(urls: { preview: string; live: string }): string[] {
  return [new URL(urls.preview).host, new URL(urls.live).host];
}

/** Build the URL to load. `path` must be an absolute path on the app's own site. */
export function targetUrl(urls: { preview: string; live: string }, target: Target, path = "/"): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new Error(`path must start with a single "/" (got ${JSON.stringify(path)})`);
  }
  const base = new URL(urls[target]);
  const url = new URL(path, base);
  if (url.host !== base.host || url.protocol !== base.protocol) {
    throw new Error(`path must stay on the app's own site (got ${JSON.stringify(path)})`);
  }
  return url.href;
}

/** True for URLs the page may navigate to: the app's hosts, plus inline schemes. */
export function isAllowedUrl(raw: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "about:" || url.protocol === "data:" || url.protocol === "blob:") return true;
  return (url.protocol === "http:" || url.protocol === "https:") && hosts.includes(url.host);
}
