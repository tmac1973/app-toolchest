import type { Config } from "./config.js";

type AddressConfig = Pick<Config, "publicUrl" | "appDomain" | "caddyPort" | "lanHost" | "networkHost" | "httpsPort" | "tls">;

/** An app's live and preview, as URLs or as lists of hostnames. */
export interface Sites<T> {
  live: T;
  preview: T;
}

export interface Addresses {
  /** The manager's address, without a slash at the end. Also the OAuth issuer. */
  base: string;
  /** Whether browsers reach the manager over HTTPS. */
  secure: boolean;
  /** Origins the manager's pages are served from. */
  origins: string[];
  /** Hosts of the manager that need a route besides the one in the host Caddyfile. */
  managerHosts: string[];
  /** The MCP endpoint: the OAuth "resource" that tokens are issued for. */
  mcp: string;
  /** The protected-resource metadata, for the 401 `WWW-Authenticate` header on /mcp. */
  resourceMetadata: string;
  /** The port browsers use for app sites, where Vite's live reload connects. */
  browserPort: number;
  /** Where the authority's certificate can be fetched before it is trusted. Null unless Caddy has its own authority. */
  certificate: string | null;
  /** An app's URLs, as shown to people and agents. */
  app(name: string): Sites<string>;
  /** Every hostname that leads to an app. */
  appHosts(name: string): Sites<string[]>;
  /** An app's git remote, without credentials. */
  git(name: string): string;
}

/**
 * Every address App Toolchest hands out or answers on. Nothing else builds one
 * from the config; `addresses.test.ts` checks that.
 */
export function addressesOf(config: AddressConfig): Addresses {
  const { publicUrl: base, appDomain, lanHost, networkHost, tls } = config;
  const browserPort = networkHost ? config.httpsPort : config.caddyPort;
  const scheme = networkHost ? "https" : "http";
  const port = browserPort === (networkHost ? 443 : 80) ? "" : `:${browserPort}`;
  const appDomains = lanHost ? [appDomain, lanHost] : [appDomain];
  const sites = (name: string, domain: string): Sites<string> => ({
    live: `${name}.${domain}`,
    preview: `${name}-preview.${domain}`,
  });
  return {
    base,
    secure: base.startsWith("https://"),
    origins: [base, ...(lanHost ? [`http://${lanHost}${port}`] : [])].map((url) => new URL(url).origin),
    managerHosts: lanHost ? [lanHost] : [],
    mcp: new URL(`${base}/mcp`).href,
    resourceMetadata: `${base}/.well-known/oauth-protected-resource/mcp`,
    browserPort,
    certificate:
      networkHost && tls === "internal" ? `http://${networkHost}${config.caddyPort === 80 ? "" : `:${config.caddyPort}`}/ca.crt` : null,
    app: (name) => {
      const hosts = sites(name, appDomain);
      return { live: `${scheme}://${hosts.live}${port}`, preview: `${scheme}://${hosts.preview}${port}` };
    },
    appHosts: (name) => {
      const all = appDomains.map((domain) => sites(name, domain));
      return { live: all.map((s) => s.live), preview: all.map((s) => s.preview) };
    },
    git: (name) => `${base}/git/${name}.git`,
  };
}
