import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { addressesOf, type Sites } from "../addresses.js";
import { listenAddress, type Config } from "../config.js";
import { CLIENT_IP_HEADER } from "../http/client-ip.js";
import { SERVER } from "./caddyfile.js";

const ROUTES_PATH = `/config/apps/http/servers/${SERVER}/routes`;
const ID_PREFIX = "tc-";
/** Waits before a change that lost its connection to Caddy is made again. */
const RETRY_MS = [50, 250];
const MANAGER_LAN_ID = "tc-manager-lan";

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
  hosts(app: string): Sites<string[]> {
    return addressesOf(this.config).appHosts(app);
  }

  appRoutes(app: RoutedApp): Route[] {
    const hosts = this.hosts(app.name);
    return [
      this.proxyRoute(`${ID_PREFIX}${app.name}-live`, hosts.live, app.livePort),
      this.proxyRoute(`${ID_PREFIX}${app.name}-preview`, hosts.preview, app.previewPort),
    ];
  }

  async upsertAppRoutes(app: RoutedApp): Promise<void> {
    for (const route of this.appRoutes(app)) await this.upsertRoute(route);
  }

  async removeAppRoutes(name: string): Promise<void> {
    await this.removeRoute(`${ID_PREFIX}${name}-live`);
    await this.removeRoute(`${ID_PREFIX}${name}-preview`);
  }

  /**
   * Make Caddy's `tc-*` routes match exactly these apps (plus the
   * manager's route for its LAN host, if it has one). Idempotent.
   */
  async syncAll(apps: RoutedApp[]): Promise<void> {
    const wanted = apps.flatMap((a) => this.appRoutes(a));
    const { managerHosts } = addressesOf(this.config);
    if (managerHosts.length > 0) {
      const { hostname, port } = listenAddress(this.config);
      wanted.push(this.proxyRoute(MANAGER_LAN_ID, managerHosts, port, hostname));
    }
    const wantedIds = new Set(wanted.map((r) => r["@id"]));
    for (const id of await this.routeIds()) {
      if (id.startsWith(ID_PREFIX) && !wantedIds.has(id)) await this.removeRoute(id);
    }
    for (const route of wanted) await this.upsertRoute(route);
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
  private proxyRoute(id: string, hosts: string[], port: number, hostname = "127.0.0.1"): Route {
    const { trustedProxies } = this.config;
    return {
      "@id": id,
      match: [{ host: hosts, ...(trustedProxies ? { remote_ip: { ranges: trustedProxies } } : {}) }],
      handle: [
        {
          handler: "reverse_proxy",
          headers: { request: { set: { [CLIENT_IP_HEADER]: ["{http.vars.client_ip}"] } } },
          upstreams: [{ dial: `${hostname}:${port}` }],
        },
      ],
      terminal: true,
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
