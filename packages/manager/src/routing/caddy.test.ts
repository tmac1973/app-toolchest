import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { CaddyAdmin } from "./caddy.js";
import { renderHostCaddyfile } from "./caddyfile.js";

/** Minimal fake of Caddy's admin API: a route list with @id lookup. */
function fakeCaddy() {
  const routes: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      const send = (status: number, data?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(data === undefined ? "" : JSON.stringify(data));
      };
      // Like Caddy: browser-style requests (Sec-Fetch-Mode) need an allowed Origin.
      if (req.headers["sec-fetch-mode"] && req.headers.origin !== `http://${req.headers.host}`) {
        return send(403, { error: `client is not allowed to access from origin '${req.headers.origin ?? ""}'` });
      }
      const base = "/config/apps/http/servers/main/routes";
      if (req.method === "GET" && req.url === base) return send(200, routes);
      if (req.method === "GET" && req.url === "/config/apps/http/servers") return send(200, { main: {} });
      if (req.method === "PUT" && req.url === `${base}/0`) {
        routes.unshift(JSON.parse(body) as Record<string, unknown>);
        return send(200);
      }
      const id = /^\/id\/(.+)$/.exec(req.url ?? "")?.[1];
      if (id) {
        const i = routes.findIndex((r) => r["@id"] === decodeURIComponent(id));
        if (i === -1) return send(404, { error: `unknown object ID '${id}'` });
        if (req.method === "GET") return send(200, routes[i]);
        if (req.method === "PATCH") routes[i] = JSON.parse(body) as Record<string, unknown>;
        if (req.method === "DELETE") routes.splice(i, 1);
        return send(200);
      }
      send(500, { error: "unexpected" });
    });
  });
  return { server, routes, calls };
}

let fake: ReturnType<typeof fakeCaddy>;
let admin: string;

beforeEach(async () => {
  fake = fakeCaddy();
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
  admin = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  // Seed the routes the Caddyfile creates (no @id).
  fake.routes.push({ match: [{ host: ["localhost"] }] }, { handle: [{ handler: "static_response" }] });
});

afterEach(() => new Promise<void>((r) => fake.server.close(() => r())));

const cfg = (extra: Record<string, string> = {}) =>
  loadConfig({ env: { TC_CADDY_ADMIN: admin, ...extra }, home: "/h", configFile: "/nonexistent.toml" });

const proxiesTo = (dial: string) => [
  {
    handler: "reverse_proxy",
    headers: { request: { set: { "X-Toolchest-Client-IP": ["{http.vars.client_ip}"] } } },
    upstreams: [{ dial }],
  },
];
const files = { TC_NETWORK_HOST: "box.lan", TC_TLS: "files", TC_TLS_CERT: "/etc/tls/my box.crt", TC_TLS_KEY: "/etc/tls/box.key" };
const proxy = { TC_NETWORK_HOST: "box.lan", TC_TLS: "proxy", TC_TRUSTED_PROXIES: "10.0.0.2,fd00::/8" };

describe("CaddyAdmin", () => {
  it("inserts app routes first, with the expected JSON", async () => {
    const caddy = new CaddyAdmin(cfg());
    await caddy.upsertAppRoutes({ name: "game", previewPort: 41000, livePort: 41001 });
    expect(fake.routes.slice(0, 2)).toEqual([
      {
        "@id": "tc-game-preview",
        match: [{ host: ["game-preview.localhost"] }],
        handle: proxiesTo("127.0.0.1:41000"),
        terminal: true,
      },
      {
        "@id": "tc-game-live",
        match: [{ host: ["game.localhost"] }],
        handle: proxiesTo("127.0.0.1:41001"),
        terminal: true,
      },
    ]);
    // The catch-all stays last.
    expect(fake.routes.at(-1)).toEqual({ handle: [{ handler: "static_response" }] });
  });

  it("is idempotent: upserting twice leaves one copy of each route", async () => {
    const caddy = new CaddyAdmin(cfg());
    const app = { name: "game", previewPort: 41000, livePort: 41001 };
    await caddy.upsertAppRoutes(app);
    await caddy.upsertAppRoutes({ ...app, livePort: 41009 });
    expect(await caddy.routeIds()).toEqual(["tc-game-preview", "tc-game-live"]);
    expect(JSON.stringify(fake.routes)).toContain("127.0.0.1:41009");
    expect(JSON.stringify(fake.routes)).not.toContain("127.0.0.1:41001");
  });

  it("replaces a changed route in place and leaves an unchanged one alone", async () => {
    const caddy = new CaddyAdmin(cfg());
    const app = { name: "game", previewPort: 41000, livePort: 41001 };
    await caddy.upsertAppRoutes(app);
    fake.calls.length = 0;
    await caddy.upsertAppRoutes({ ...app, livePort: 41009 });
    await caddy.syncAll([{ ...app, livePort: 41009 }]);
    expect(fake.calls.filter((c) => !c.startsWith("GET"))).toEqual(["PATCH /id/tc-game-live"]);
  });

  it("removes routes and tolerates missing ones", async () => {
    const caddy = new CaddyAdmin(cfg());
    await caddy.upsertAppRoutes({ name: "game", previewPort: 1, livePort: 2 });
    await caddy.removeAppRoutes("game");
    await caddy.removeAppRoutes("game");
    expect(await caddy.routeIds()).toEqual([]);
  });

  it("syncAll drops stale tc- routes, keeps others", async () => {
    fake.routes.unshift({ "@id": "tc-old-live" }, { "@id": "someone-elses" });
    const caddy = new CaddyAdmin(cfg());
    await caddy.syncAll([{ name: "game", previewPort: 41000, livePort: 41001 }]);
    expect((await caddy.routeIds()).sort()).toEqual(
      ["someone-elses", "tc-game-live", "tc-game-preview"],
    );
    const live = fake.routes.find((r) => r["@id"] === "tc-game-live") as { match: { host: string[] }[] };
    expect(live.match[0]!.host).toEqual(["game.localhost"]);
  });

  it("makes one change at a time, and repeats one that lost its connection", async () => {
    let open = 0;
    let most = 0;
    let requests = 0;
    const ids = new Set<string>();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        most = Math.max(most, ++open);
        // Every third request is carried out, but the answer gets lost.
        const lost = ++requests % 3 === 0;
        const id = req.method === "PUT" ? (JSON.parse(body) as { "@id": string })["@id"] : req.url!.slice("/id/".length);
        const status = req.method === "PUT" ? (ids.has(id) ? 400 : 200) : ids.has(id) ? 200 : 404;
        if (req.method === "PUT") ids.add(id);
        setTimeout(() => {
          open--;
          if (lost) req.socket.destroy();
          else res.writeHead(status).end();
        }, 2);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const caddy = new CaddyAdmin(cfg({ TC_CADDY_ADMIN: url }));
    try {
      await Promise.all(["one", "two", "six"].map((name) => caddy.upsertAppRoutes({ name, previewPort: 1, livePort: 2 })));
      expect(most).toBe(1);
      expect([...ids].sort()).toEqual(["one", "six", "two"].flatMap((n) => [`tc-${n}-live`, `tc-${n}-preview`]));
    } finally {
      server.close();
    }
  });

  it("matches only the proxy's requests when there is one", () => {
    const routes = new CaddyAdmin(cfg(proxy)).appRoutes({ name: "game", previewPort: 1, livePort: 2 });
    expect(routes.map((r) => r.match)).toEqual([
      [{ host: ["game.box.lan"], remote_ip: { ranges: ["10.0.0.2", "fd00::/8"] } }],
      [{ host: ["game-preview.box.lan"], remote_ip: { ranges: ["10.0.0.2", "fd00::/8"] } }],
    ]);
  });

  it("explains how to start Caddy when the admin API is down", async () => {
    const caddy = new CaddyAdmin(cfg({ TC_CADDY_ADMIN: "http://127.0.0.1:1" }));
    await expect(caddy.routeIds()).rejects.toThrow(/caddy run --config deploy\/Caddyfile.host/);
  });
});

describe("a port per app", () => {
  const byPort = (host: string) => new CaddyAdmin(cfg({ TC_NETWORK_HOST: host, TC_APP_ADDRESSES: "port" }));
  const app = { name: "game", previewPort: 41000, livePort: 41001, publicPreviewPort: 9001, publicLivePort: 9000 };

  it("gives each side a server of its own that keeps our cookies out", () => {
    const servers = byPort("box.lan").appServers(app) as Record<string, { listen: string[]; tls_connection_policies: object[] }>;
    expect(Object.fromEntries(Object.entries(servers).map(([id, s]) => [id, s.listen]))).toEqual({
      "tc-app-game-live": [":9000"],
      "tc-app-game-preview": [":9001"],
    });
    expect(servers["tc-app-game-live"]!.tls_connection_policies).toEqual([{}]);
    const json = JSON.stringify(servers["tc-app-game-live"]);
    expect(json).toContain('"deferred":true');
    expect(json).toContain('"dial":"127.0.0.1:41001"');
  });

  it("names the certificate for an address, which browsers send no name to", () => {
    const server = byPort("192.168.1.20").appServers(app)["tc-app-game-live"];
    expect(server).toMatchObject({ tls_connection_policies: [{ default_sni: "192.168.1.20" }] });
  });

  it("has no server for an app without ports", () => {
    expect(byPort("box.lan").appServers({ name: "game", previewPort: 1, livePort: 2 })).toEqual({});
  });

  it.each(["box.lan", "192.168.1.20"])("has a Caddyfile with only the manager on %s, and no saved config", (host) => {
    const text = renderHostCaddyfile(cfg({ TC_NETWORK_HOST: host, TC_APP_ADDRESSES: "port" }));
    expect(text).toContain(`https://${host}:8443 {`);
    expect(text).not.toContain("*.");
    expect(text).toContain("persist_config off");
    expect(text).toContain(`@site host ${host}\n`);
    expect(text.includes(`default_sni ${host}`)).toBe(host === "192.168.1.20");
  });
});

describe("renderHostCaddyfile", () => {
  it("matches the checked-in deploy/Caddyfile.host for the default config", () => {
    const file = readFileSync(fileURLToPath(new URL("../../../../deploy/Caddyfile.host", import.meta.url)), "utf8");
    const defaults = loadConfig({ env: {}, home: "/h", configFile: "/nonexistent.toml" });
    expect(renderHostCaddyfile(defaults)).toBe(file);
  });

  it("listens on loopback only without network mode", () => {
    const local = renderHostCaddyfile(cfg());
    expect(local).toContain("default_bind 127.0.0.1");
    expect(local).toMatch(/servers 127\.0\.0\.1:\d+ \{/);
  });

  it("can turn off config persistence for tests", () => {
    const text = renderHostCaddyfile(cfg(), { persist: false });
    expect(text).toContain("persist_config off");
  });

  it("in network mode listens everywhere, signs for the host and never proxies plain HTTP", () => {
    const text = renderHostCaddyfile(cfg({ TC_NETWORK_HOST: "box.lan", TC_DATA_DIR: "/srv/tc data" }));
    expect(text).not.toContain("default_bind");
    expect(text).toContain("https://box.lan:8443, https://*.box.lan:8443 {\n\ttls {\n\t\tissuer internal");
    expect(text).toContain('storage file_system "/srv/tc data/caddy/data/caddy"');
    expect(text).toContain("skip_install_trust");
    const http = text.slice(text.indexOf("http://:8080 {"));
    expect(http).not.toContain("reverse_proxy");
    expect(http).toContain("redir @localhost https://box.lan:8443{uri} 307");
    const standard = renderHostCaddyfile(cfg({ TC_NETWORK_HOST: "box.lan", TC_HTTPS_PORT: "443" }));
    expect(standard).toContain("redir @localhost https://box.lan{uri} 307");
  });

  it("uses the owner's certificate files, and hands out no certificate of its own", () => {
    const text = renderHostCaddyfile(cfg(files));
    expect(text).toContain('tls "/etc/tls/my box.crt" "/etc/tls/box.key"');
    expect(text).toContain("auto_https off");
    expect(text).toContain("redir @localhost https://box.lan:8443{uri} 307");
    expect(text).not.toMatch(/ca\.crt|issuer|pki/);
  });

  it("serves plain HTTP behind a proxy, and only to the proxy", () => {
    const text = renderHostCaddyfile(cfg(proxy));
    expect(text).toContain("trusted_proxies static 10.0.0.2 fd00::/8\n\t\ttrusted_proxies_strict");
    expect(text).toContain("@stranger not remote_ip 10.0.0.2 fd00::/8");
    expect(text).not.toMatch(/https_port|ca\.crt|tls/);
  });
});
