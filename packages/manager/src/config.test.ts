import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listenAddress, loadConfig } from "./config.js";

const home = "/home/test";
const missingFile = "/nonexistent/config.toml";

function tomlFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tc-config-"));
  const path = join(dir, "config.toml");
  writeFileSync(path, contents);
  return path;
}

describe("loadConfig", () => {
  it("uses defaults when there is no file and no env", () => {
    const c = loadConfig({ env: { XDG_RUNTIME_DIR: "/run/user/1000" }, home, configFile: missingFile });
    expect(c).toEqual({
      dataDir: "/home/test/.local/share/app-toolchest",
      listen: "127.0.0.1:7700",
      publicUrl: "http://localhost:8080",
      appDomain: "localhost",
      caddyAdmin: "http://127.0.0.1:2019",
      caddyPort: 8080,
      portRange: { start: 41000, end: 41999 },
      podmanSocket: "/run/user/1000/podman/podman.sock",
    });
    expect(c.lanHost).toBeUndefined();
  });

  it("lets the file override defaults and env override the file", () => {
    const configFile = tomlFile('dataDir = "~/tc-data"\ncaddyPort = 9090\nlanHost = "devbox.lan"\n');
    const c = loadConfig({ env: { TC_CADDY_PORT: "18080" }, home, configFile });
    expect(c.dataDir).toBe("/home/test/tc-data");
    expect(c.lanHost).toBe("devbox.lan");
    expect(c.caddyPort).toBe(18080);
  });

  it("strips a trailing slash from URLs", () => {
    const c = loadConfig({ env: { TC_PUBLIC_URL: "http://localhost:8080/" }, home, configFile: missingFile });
    expect(c.publicUrl).toBe("http://localhost:8080");
  });

  it("rejects bad values with the key name", () => {
    expect(() => loadConfig({ env: { TC_PORT_RANGE: "5000-4000" }, home, configFile: missingFile })).toThrow(
      /portRange/,
    );
    expect(() => loadConfig({ env: { TC_LISTEN: "7700" }, home, configFile: missingFile })).toThrow(/listen/);
  });

  it("rejects unknown keys in the file", () => {
    const configFile = tomlFile('dataDri = "/x"\n');
    expect(() => loadConfig({ env: {}, home, configFile })).toThrow(/Unknown key\(s\).*dataDri/);
  });

  it("splits the listen address", () => {
    const c = loadConfig({ env: {}, home, configFile: missingFile });
    expect(listenAddress(c)).toEqual({ hostname: "127.0.0.1", port: 7700 });
  });
});
