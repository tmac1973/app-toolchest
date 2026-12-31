import type { Config } from "./config.js";

type AddressConfig = Pick<Config, "publicUrl" | "caddyPort" | "networkHost" | "httpsPort" | "tls" | "appAddresses">;

/** What an app's addresses depend on. The ports matter only with `appAddresses = "port"`. */
export interface AppRef {
  name: string;
  publicPreviewPort?: number | null;
  publicLivePort?: number | null;
}

/** An app's live and preview, as URLs or as hostnames. */
export interface Sites<T> {
  live: T;
  preview: T;
}

export interface Addresses {
  /** The manager's address, without a slash at the end. Also the OAuth issuer. */
  base: string;
  /** Whether browsers reach the manager over HTTPS. */
  secure: boolean;
  /** The origin the manager's pages are served from. */
  origin: string;
  /** The MCP endpoint: the OAuth "resource" that tokens are issued for. */
  mcp: string;
  /** The protected-resource metadata, for the 401 `WWW-Authenticate` header on /mcp. */
  resourceMetadata: string;
  /** The port browsers use for an app's preview, where Vite's live reload connects. */
  liveReloadPort(app: AppRef): number;
  /** Where the authority's certificate can be fetched before it is trusted. Null unless Caddy has its own authority. */
  certificate: string | null;
  /** An app's URLs, as shown to people and agents. Empty for an app that has no port yet. */
  app(app: AppRef): Sites<string>;
  /** The hostnames that lead to an app, when apps are told apart by name. */
  appHosts(name: string): Sites<string>;
  /** An app's git remote, without credentials. */
  git(name: string): string;
}

/**
 * Every address App Toolchest hands out or answers on. Nothing else builds one
 * from the config; `addresses.test.ts` checks that.
 */
export function addressesOf(config: AddressConfig): Addresses {
  const { publicUrl: base, networkHost, tls } = config;
  const browserPort = networkHost ? config.httpsPort : config.caddyPort;
  const scheme = networkHost ? "https" : "http";
  const suffix = (port: number) => (port === (networkHost ? 443 : 80) ? "" : `:${port}`);
  const byPort = config.appAddresses === "port";
  const domain = networkHost ?? "localhost";
  const appHosts = (name: string) => ({ live: `${name}.${domain}`, preview: `${name}-preview.${domain}` });
  return {
    base,
    secure: base.startsWith("https://"),
    origin: new URL(base).origin,
    mcp: new URL(`${base}/mcp`).href,
    resourceMetadata: `${base}/.well-known/oauth-protected-resource/mcp`,
    liveReloadPort: (app) => (byPort ? (app.publicPreviewPort ?? browserPort) : browserPort),
    certificate:
      networkHost && tls === "internal" ? `http://${networkHost}${config.caddyPort === 80 ? "" : `:${config.caddyPort}`}/ca.crt` : null,
    app: ({ name, publicPreviewPort, publicLivePort }) => {
      if (byPort) {
        const at = (port: number | null | undefined) => (port ? `${scheme}://${domain}${suffix(port)}` : "");
        return { live: at(publicLivePort), preview: at(publicPreviewPort) };
      }
      const hosts = appHosts(name);
      return { live: `${scheme}://${hosts.live}${suffix(browserPort)}`, preview: `${scheme}://${hosts.preview}${suffix(browserPort)}` };
    },
    appHosts,
    git: (name) => `${base}/git/${name}.git`,
  };
}
