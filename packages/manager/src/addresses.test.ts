import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { addressesOf } from "./addresses.js";
import { loadConfig } from "./config.js";

const CASES: [string, Record<string, string>, Record<string, unknown>][] = [
  [
    "the default config",
    {},
    {
      base: "http://localhost:8080",
      secure: false,
      mcp: "http://localhost:8080/mcp",
      resourceMetadata: "http://localhost:8080/.well-known/oauth-protected-resource/mcp",
      git: "http://localhost:8080/git/notes.git",
      origin: "http://localhost:8080",
      app: { preview: "http://notes-preview.localhost:8080", live: "http://notes.localhost:8080" },
      appHosts: { live: "notes.localhost", preview: "notes-preview.localhost" },
      browserPort: 8080,
    },
  ],
  [
    "another port",
    { TC_CADDY_PORT: "9090", TC_PUBLIC_URL: "http://localhost:9090/" },
    {
      base: "http://localhost:9090",
      secure: false,
      mcp: "http://localhost:9090/mcp",
      resourceMetadata: "http://localhost:9090/.well-known/oauth-protected-resource/mcp",
      git: "http://localhost:9090/git/notes.git",
      origin: "http://localhost:9090",
      app: { preview: "http://notes-preview.localhost:9090", live: "http://notes.localhost:9090" },
      appHosts: { live: "notes.localhost", preview: "notes-preview.localhost" },
      browserPort: 9090,
    },
  ],
  [
    "port 80",
    { TC_CADDY_PORT: "80", TC_PUBLIC_URL: "http://localhost" },
    {
      base: "http://localhost",
      secure: false,
      mcp: "http://localhost/mcp",
      resourceMetadata: "http://localhost/.well-known/oauth-protected-resource/mcp",
      git: "http://localhost/git/notes.git",
      origin: "http://localhost",
      app: { preview: "http://notes-preview.localhost", live: "http://notes.localhost" },
      appHosts: { live: "notes.localhost", preview: "notes-preview.localhost" },
      browserPort: 80,
    },
  ],
  [
    "a public address of its own",
    { TC_PUBLIC_URL: "https://tools.example.com" },
    {
      base: "https://tools.example.com",
      secure: true,
      mcp: "https://tools.example.com/mcp",
      resourceMetadata: "https://tools.example.com/.well-known/oauth-protected-resource/mcp",
      git: "https://tools.example.com/git/notes.git",
      origin: "https://tools.example.com",
      app: { preview: "http://notes-preview.localhost:8080", live: "http://notes.localhost:8080" },
      appHosts: { live: "notes.localhost", preview: "notes-preview.localhost" },
      browserPort: 8080,
    },
  ],
  [
    "network mode",
    { TC_NETWORK_HOST: "box.lan" },
    {
      base: "https://box.lan:8443",
      secure: true,
      mcp: "https://box.lan:8443/mcp",
      resourceMetadata: "https://box.lan:8443/.well-known/oauth-protected-resource/mcp",
      git: "https://box.lan:8443/git/notes.git",
      origin: "https://box.lan:8443",
      app: { preview: "https://notes-preview.box.lan:8443", live: "https://notes.box.lan:8443" },
      appHosts: { live: "notes.box.lan", preview: "notes-preview.box.lan" },
      browserPort: 8443,
    },
  ],
  [
    "network mode on port 443",
    { TC_NETWORK_HOST: "box.lan", TC_HTTPS_PORT: "443", TC_CADDY_PORT: "80" },
    {
      base: "https://box.lan",
      secure: true,
      mcp: "https://box.lan/mcp",
      resourceMetadata: "https://box.lan/.well-known/oauth-protected-resource/mcp",
      git: "https://box.lan/git/notes.git",
      origin: "https://box.lan",
      app: { preview: "https://notes-preview.box.lan", live: "https://notes.box.lan" },
      appHosts: { live: "notes.box.lan", preview: "notes-preview.box.lan" },
      browserPort: 443,
    },
  ],
];

describe("addressesOf", () => {
  it.each(CASES)("gives every address for %s", (_name, env, expected) => {
    const a = addressesOf(loadConfig({ env, configFile: "/nonexistent.toml" }));
    expect({
      base: a.base,
      secure: a.secure,
      mcp: a.mcp,
      resourceMetadata: a.resourceMetadata,
      git: a.git("notes"),
      origin: a.origin,
      app: a.app({ name: "notes" }),
      appHosts: a.appHosts("notes"),
      browserPort: a.liveReloadPort({ name: "notes" }),
    }).toEqual(expected);
  });

  it.each([
    [{}, "https://box.lan:9001", "https://box.lan:9000"],
    [{ TC_NETWORK_HOST: "192.168.1.20", TC_HTTPS_PORT: "443", TC_CADDY_PORT: "80" }, "https://192.168.1.20:9001", "https://192.168.1.20:9000"],
  ])("tells apps apart by port when asked to %j", (env, preview, live) => {
    const config = loadConfig({ env: { TC_NETWORK_HOST: "box.lan", TC_APP_ADDRESSES: "port", ...env }, configFile: "/nonexistent.toml" });
    const a = addressesOf(config);
    const app = { name: "notes", publicPreviewPort: 9001, publicLivePort: 9000 };
    expect(a.app(app)).toEqual({ preview, live });
    expect(a.liveReloadPort(app)).toBe(9001);
    expect(a.base).toBe(config.publicUrl);
    expect(a.app({ name: "notes" })).toEqual({ preview: "", live: "" });
  });

  it("ignores an app's ports when apps are told apart by name", () => {
    const a = addressesOf(loadConfig({ env: { TC_NETWORK_HOST: "box.lan" }, configFile: "/nonexistent.toml" }));
    const app = { name: "notes", publicPreviewPort: 9001, publicLivePort: 9000 };
    expect(a.app(app)).toEqual(a.app({ name: "notes" }));
    expect(a.liveReloadPort(app)).toBe(8443);
  });

  it("says where to get the certificate, if Caddy has its own authority", () => {
    const at = (env: Record<string, string>) => addressesOf(loadConfig({ env, configFile: "/nonexistent.toml" })).certificate;
    expect(at({})).toBeNull();
    expect(at({ TC_NETWORK_HOST: "box.lan" })).toBe("http://box.lan:8080/ca.crt");
    expect(at({ TC_NETWORK_HOST: "box.lan", TC_CADDY_PORT: "80" })).toBe("http://box.lan/ca.crt");
    expect(at({ TC_NETWORK_HOST: "box.lan", TC_TLS: "files", TC_TLS_CERT: "/c", TC_TLS_KEY: "/k" })).toBeNull();
    expect(at({ TC_NETWORK_HOST: "box.lan", TC_TLS: "proxy", TC_TRUSTED_PROXIES: "10.0.0.2" })).toBeNull();
  });

  it("is the only place that builds addresses from the config", () => {
    const src = fileURLToPath(new URL(".", import.meta.url));
    const allowed = ["config.ts", "config-conversion.ts", "addresses.ts", "routing/caddyfile.ts"];
    const files = globSync("**/*.{ts,tsx}", { cwd: src }).filter(
      (f) => !/\.(test|test-helper)\.tsx?$/.test(f) && !allowed.includes(f),
    );
    expect(files.length).toBeGreaterThan(50);
    const using = files.filter((f) => /\b(publicUrl|caddyPort)\b/.test(readFileSync(src + f, "utf8")));
    expect(using, "use addressesOf(config) instead").toEqual([]);
  });
});
