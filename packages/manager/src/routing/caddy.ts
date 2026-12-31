import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { addressesOf, type Sites } from "../addresses.js";
import type { Config } from "../config.js";
import { CLIENT_IP_HEADER } from "../http/client-ip.js";
import { SERVER } from "./caddyfile.js";
import { REQUEST_COOKIE, RESPONSE_COOKIE } from "./cookies.js";

const SERVERS_PATH = "/config/apps/http/servers";
const ROUTES_PATH = `${SERVERS_PATH}/${SERVER}/routes`;
const ID_PREFIX = "tc-";
/** Servers of their own, one per port, with `appAddresses = "port"`. */
const SERVER_PREFIX = "tc-app-";
/** Waits before a change that lost its connection to Caddy is made again. */
const RETRY_MS = [50, 250];

export class CaddyError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CaddyError";
  }
}

export interface RoutedApp {
  name: string;
  previewPort: number;
  livePort: number;
  /** The ports browsers use, with `appAddresses = "port"`. */
  publicPreviewPort?: number | null;
  publicLivePort?: number | null;
}

/** An app that Caddy could not be set up for, while the others were. */
export interface RouteFailure {
  name: string;
  error: string;
}

interface Route {
  "@id": string;
  match: { host: string[]; remote_ip?: { ranges: string[] } }[];
  handle: Record<string, unknown>[];
  terminal: true;
}

/** Client for the host Caddy's admin API. */
export class CaddyAdmin {
  private readonly base: string;
  /** Settles when the last change has been made. */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(private readonly config: Config) {
    this.base = config.caddyAdmin;
  }

  /** Hostnames for an app's live and preview sites. */
  hosts(app: string): Sites<string> {
    return addressesOf(this.config).appHosts(app);
  }

  appRoutes(app: RoutedApp): Route[] {
    const hosts = this.hosts(app.name);
    return [
      this.proxyRoute(`${ID_PREFIX}${app.name}-live`, hosts.live, app.livePort),
      this.proxyRoute(`${ID_PREFIX}${app.name}-preview`, hosts.preview, app.previewPort),
    ];
  }

  /** The server of each of an app's ports, by name. Empty for an app without public ports. */
  appServers(app: RoutedApp): Record<string, object> {
    const servers: Record<string, object> = {};
    const sides = [
      ["live", app.publicLivePort, app.livePort],
      ["preview", app.publicPreviewPort, app.previewPort],
    ] as const;
    for (const [side, publicPort, port] of sides) {
      if (publicPort) servers[`${SERVER_PREFIX}${app.name}-${side}`] = this.portServer(publicPort, port);
    }
    return servers;
  }

  async upsertAppRoutes(app: RoutedApp): Promise<void> {
    if (!this.byPort) {
      for (const route of this.appRoutes(app)) await this.upsertRoute(route);
      return;
    }
    for (const [id, server] of Object.entries(this.appServers(app))) await this.upsertServer(id, server);
  }

  async removeAppRoutes(name: string): Promise<void> {
    for (const side of ["live", "preview"]) {
      if (this.byPort) await this.removeServer(`${SERVER_PREFIX}${name}-${side}`);
      else await this.removeRoute(`${ID_PREFIX}${name}-${side}`);
    }
  }

  /**
   * Make Caddy's `tc-*` routes and servers match exactly these apps. Idempotent.
   * With a port per app, one that another program holds only costs its own app:
   * those are returned, and the others are still set up.
   */
  async syncAll(apps: RoutedApp[]): Promise<RouteFailure[]> {
    const wanted = this.byPort ? [] : apps.flatMap((a) => this.appRoutes(a));
    const wantedIds = new Set(wanted.map((r) => r["@id"]));
    for (const id of await this.routeIds()) {
      if (id.startsWith(ID_PREFIX) && !wantedIds.has(id)) await this.removeRoute(id);
    }
    // Before adding any, so none still holds a port that another app gets now.
    const wantedServers = new Set(this.byPort ? apps.flatMap((a) => Object.keys(this.appServers(a))) : []);
    for (const id of await this.serverIds()) {
      if (!wantedServers.has(id)) await this.removeServer(id);
    }
    for (const route of wanted) await this.upsertRoute(route);
    const failures: RouteFailure[] = [];
    if (!this.byPort) return failures;
    for (const app of apps) {
      try {
        await this.upsertAppRoutes(app);
      } catch (err) {
        // Caddy not answering is nothing to do with this app.
        if (!(err instanceof CaddyError) || err.status === 0) throw err;
        failures.push({ name: app.name, error: err.message });
      }
    }
    return failures;
  }

  /** Names of the app servers Caddy has now. */
  async serverIds(): Promise<string[]> {
    const servers = (await this.request("GET", SERVERS_PATH)) as Record<string, unknown> | null;
    return Object.keys(servers ?? {}).filter((id) => id.startsWith(SERVER_PREFIX));
  }

  /** `@id`s of the routes currently in the main server. */
  async routeIds(): Promise<string[]> {
    const routes = (await this.request("GET", ROUTES_PATH)) as { "@id"?: string }[] | null;
    return (routes ?? []).map((r) => r["@id"]).filter((id): id is string => typeof id === "string");
  }

  /**
   * Replace (or add) a route; new routes go first so they match before the
   * catch-all 404. An existing one is replaced in place, and left alone if it
   * is already right: without its route, even for a moment, the app is a 404,
   * and each change makes Caddy reload, which can cut off a request.
   */
  upsertRoute(route: Route): Promise<void> {
    return this.change(async () => {
      const path = idPath(route["@id"]);
      const existing = await this.request("GET", path, undefined, [404]);
      if (isDeepStrictEqual(existing, route)) return;
      if (existing) await this.request("PATCH", path, route);
      else await this.request("PUT", `${ROUTES_PATH}/0`, route);
    });
  }

  removeRoute(id: string): Promise<void> {
    return this.change(() => this.deleteId(id));
  }

  private upsertServer(id: string, server: object): Promise<void> {
    return this.change(async () => {
      const path = `${SERVERS_PATH}/${id}`;
      const existing = await this.request("GET", path);
      if (isDeepStrictEqual(existing, server)) return;
      await this.request(existing ? "PATCH" : "PUT", path, server);
    });
  }

  private removeServer(id: string): Promise<void> {
    return this.change(async () => {
      await this.request("DELETE", `${SERVERS_PATH}/${id}`, undefined, [404]);
    });
  }

  /**
   * Have Caddy read its certificate files again, with the routes it has now.
   * It would skip a config it already runs, hence the header. Loading the
   * Caddyfile instead would drop the app routes, which are only in the running
   * config. If the files are no good, Caddy refuses and carries on as before.
   */
  reload(): Promise<void> {
    return this.change(async () => {
      const running = await this.request("GET", "/config/");
      await this.request("POST", "/load", running, [], { "cache-control": "must-revalidate" });
    });
  }

  /**
   * A site's route. With a proxy in front it only matches what comes from
   * there: these routes come before the Caddyfile's, whose 403 then answers.
   */
  private proxyRoute(id: string, host: string, port: number): Route {
    const { trustedProxies } = this.config;
    return {
      "@id": id,
      match: [{ host: [host], ...(trustedProxies ? { remote_ip: { ranges: trustedProxies } } : {}) }],
      handle: [
        {
          handler: "reverse_proxy",
          headers: { request: { set: { [CLIENT_IP_HEADER]: ["{http.vars.client_ip}"] } } },
          upstreams: [{ dial: `127.0.0.1:${port}` }],
        },
      ],
      terminal: true,
    };
  }

  private get byPort(): boolean {
    return this.config.appAddresses === "port";
  }

  /**
   * An app's side on a port of its own, without our cookies either way. The
   * response filter is `deferred`: only then does it see the answer that
   * upgrades to a WebSocket. Two more headers reach past the app's own port and
   * go too: `Clear-Site-Data` would sign people out of everything else on this
   * host, and `Strict-Transport-Security` would force HTTPS on all its ports.
   */
  private portServer(publicPort: number, port: number): object {
    const host = this.config.networkHost!;
    return {
      listen: [`:${publicPort}`],
      protocols: ["h1", "h2"],
      automatic_https: { disable: true },
      // Browsers send no server name to an address, so say which certificate that is.
      tls_connection_policies: [isIP(host) ? { default_sni: host } : {}],
      routes: [
        {
          handle: [
            {
              handler: "headers",
              response: {
                deferred: true,
                delete: ["Clear-Site-Data", "Strict-Transport-Security"],
                replace: { "Set-Cookie": [{ search_regexp: RESPONSE_COOKIE, replace: "" }] },
              },
            },
            {
              handler: "reverse_proxy",
              headers: {
                request: {
                  set: { [CLIENT_IP_HEADER]: ["{http.vars.client_ip}"] },
                  replace: { Cookie: [{ search_regexp: REQUEST_COOKIE, replace: "" }] },
                },
              },
              upstreams: [{ dial: `127.0.0.1:${port}` }],
            },
          ],
        },
      ],
    };
  }

  private async deleteId(id: string): Promise<void> {
    await this.request("DELETE", idPath(id), undefined, [404]);
  }

  /**
   * One change at a time: Caddy replaces its admin server after each, which
   * cuts off other requests. `make` runs again if it lost its connection, so
   * it must be safe to repeat.
   */
  private change(make: () => Promise<void>): Promise<void> {
    const run = async () => {
      for (const delay of RETRY_MS) {
        try {
          return await make();
        } catch (err) {
          if (!(err instanceof CaddyError) || err.status !== 0) throw err;
          await sleep(delay);
        }
      }
      return make();
    };
    const result = this.changes.then(run);
    this.changes = result.catch(() => {});
    return result;
  }

  private async request(method: string, path: string, body?: unknown, allow: number[] = [], headers: Record<string, string> = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          // Node's fetch sends `Sec-Fetch-Mode: cors`; Caddy's admin API then
          // requires an allowed Origin, and its own address is always allowed.
          origin: this.base,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new CaddyError(
        0,
        `Host Caddy admin API not reachable at ${this.base}. Start it with: caddy run --config deploy/Caddyfile.host --adapter caddyfile --resume`,
        { cause: err },
      );
    }
    const text = await res.text();
    if (!res.ok && !allow.includes(res.status)) {
      throw new CaddyError(res.status, `Caddy ${method} ${path} → ${res.status}: ${text.trim()}`);
    }
    return res.ok && text ? (JSON.parse(text) as unknown) : null;
  }
}

function idPath(id: string): string {
  return `/id/${encodeURIComponent(id)}`;
}
