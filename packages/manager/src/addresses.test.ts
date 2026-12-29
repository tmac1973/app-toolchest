import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { addressesOf } from "./addresses.js";
import { loadConfig } from "./config.js";

// All but the last two are what the code returned when each caller still built its own.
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
      origins: ["http://localhost:8080"],
      app: { preview: "http://notes-preview.localhost:8080", live: "http://notes.localhost:8080" },
      appHosts: { live: ["notes.localhost"], preview: ["notes-preview.localhost"] },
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
      origins: ["http://localhost:9090"],
      app: { preview: "http://notes-preview.localhost:9090", live: "http://notes.localhost:9090" },
      appHosts: { live: ["notes.localhost"], preview: ["notes-preview.localhost"] },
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
      origins: ["http://localhost"],
      app: { preview: "http://notes-preview.localhost", live: "http://notes.localhost" },
      appHosts: { live: ["notes.localhost"], preview: ["notes-preview.localhost"] },
      browserPort: 80,
    },
  ],
  [
    "a LAN host",
    { TC_LAN_HOST: "devbox.lan" },
    {
      base: "http://localhost:8080",
      secure: false,
      mcp: "http://localhost:8080/mcp",
      resourceMetadata: "http://localhost:8080/.well-known/oauth-protected-resource/mcp",
      git: "http://localhost:8080/git/notes.git",
      origins: ["http://localhost:8080", "http://devbox.lan:8080"],
      app: { preview: "http://notes-preview.localhost:8080", live: "http://notes.localhost:8080" },
      appHosts: { live: ["notes.localhost", "notes.devbox.lan"], preview: ["notes-preview.localhost", "notes-preview.devbox.lan"] },
      browserPort: 8080,
    },
  ],
  [
    "a LAN host on port 80",
    { TC_LAN_HOST: "devbox.lan", TC_CADDY_PORT: "80", TC_PUBLIC_URL: "http://localhost" },
    {
      base: "http://localhost",
      secure: false,
      mcp: "http://localhost/mcp",
      resourceMetadata: "http://localhost/.well-known/oauth-protected-resource/mcp",
      git: "http://localhost/git/notes.git",
      origins: ["http://localhost", "http://devbox.lan"],
      app: { preview: "http://notes-preview.localhost", live: "http://notes.localhost" },
      appHosts: { live: ["notes.localhost", "notes.devbox.lan"], preview: ["notes-preview.localhost", "notes-preview.devbox.lan"] },
      browserPort: 80,
    },
  ],
  [
    "an HTTPS proxy and an app domain",
    { TC_PUBLIC_URL: "https://tools.example.com", TC_APP_DOMAIN: "apps.example.com" },
    {
      base: "https://tools.example.com",
      secure: true,
      mcp: "https://tools.example.com/mcp",
      resourceMetadata: "https://tools.example.com/.well-known/oauth-protected-resource/mcp",
      git: "https://tools.example.com/git/notes.git",
      origins: ["https://tools.example.com"],
      app: { preview: "http://notes-preview.apps.example.com:8080", live: "http://notes.apps.example.com:8080" },
      appHosts: { live: ["notes.apps.example.com"], preview: ["notes-preview.apps.example.com"] },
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
      origins: ["https://box.lan:8443"],
      app: { preview: "https://notes-preview.box.lan:8443", live: "https://notes.box.lan:8443" },
      appHosts: { live: ["notes.box.lan"], preview: ["notes-preview.box.lan"] },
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
      origins: ["https://box.lan"],
      app: { preview: "https://notes-preview.box.lan", live: "https://notes.box.lan" },
      appHosts: { live: ["notes.box.lan"], preview: ["notes-preview.box.lan"] },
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
      origins: a.origins,
      app: a.app("notes"),
      appHosts: a.appHosts("notes"),
      browserPort: a.browserPort,
    }).toEqual(expected);
    expect(a.managerHosts).toEqual(env.TC_LAN_HOST ? [env.TC_LAN_HOST] : []);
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
    const allowed = ["config.ts", "addresses.ts", "routing/caddyfile.ts"];
    const files = globSync("**/*.{ts,tsx}", { cwd: src }).filter(
      (f) => !/\.(test|test-helper)\.tsx?$/.test(f) && !allowed.includes(f),
    );
    expect(files.length).toBeGreaterThan(50);
    const using = files.filter((f) => /\b(publicUrl|appDomain|lanHost|caddyPort)\b/.test(readFileSync(src + f, "utf8")));
    expect(using, "use addressesOf(config) instead").toEqual([]);
  });
});
