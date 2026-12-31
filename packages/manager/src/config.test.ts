import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listenAddress, loadConfig, readDataDir } from "./config.js";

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
      caddyAdmin: "http://127.0.0.1:2019",
      caddyPort: 8080,
      httpsPort: 8443,
      tls: "internal",
      portRange: { start: 41000, end: 41999 },
      appAddresses: "subdomain",
      appPortRange: { start: 9000, end: 9999 },
      podmanSocket: "/run/user/1000/podman/podman.sock",
      allowExec: true,
    });
  });

  it("lets the file override defaults and env override the file", () => {
    const configFile = tomlFile('dataDir = "~/tc-data"\ncaddyPort = 9090\nlisten = "127.0.0.1:7701"\n');
    const c = loadConfig({ env: { TC_CADDY_PORT: "18080" }, home, configFile });
    expect(c.dataDir).toBe("/home/test/tc-data");
    expect(c.listen).toBe("127.0.0.1:7701");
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

  it("reads allowExec from the file and every spelling in the environment", () => {
    const load = (env: Record<string, string>, configFile = missingFile) => loadConfig({ env, home, configFile }).allowExec;
    expect(load({})).toBe(true);
    for (const v of ["false", "0"]) expect(load({ TC_ALLOW_EXEC: v }), v).toBe(false);
    for (const v of ["true", "1"]) expect(load({ TC_ALLOW_EXEC: v }), v).toBe(true);
    const off = tomlFile("allowExec = false\n");
    expect(load({}, off)).toBe(false);
    expect(load({ TC_ALLOW_EXEC: "1" }, off)).toBe(true);
    // A typo must not quietly leave the shell on.
    for (const v of ["no", "off", "False"]) expect(() => load({ TC_ALLOW_EXEC: v }), v).toThrow(/allowExec: expected true or false/);
  });

  it("only accepts a Caddy admin API on this machine", () => {
    const load = (url: string) => loadConfig({ env: { TC_CADDY_ADMIN: url }, home, configFile: missingFile }).caddyAdmin;
    for (const ok of ["http://localhost:2019", "http://127.0.0.1:2020", "http://127.8.9.1:2019", "http://[::1]:2019"]) {
      expect(load(`${ok}/`)).toBe(ok);
    }
    for (const bad of ["http://192.168.1.20:2019", "http://0.0.0.0:2019", "http://127.0.0.1.evil.example:2019", "http://localhost.evil.example", "http://[::2]:2019", "http://127.0.0.1@10.0.0.1:2019"]) {
      expect(() => load(bad), bad).toThrow(/caddyAdmin: must be on this machine.*no login/);
    }
  });

  it("splits the listen address", () => {
    const c = loadConfig({ env: {}, home, configFile: missingFile });
    expect(listenAddress(c)).toEqual({ hostname: "127.0.0.1", port: 7700 });
  });
});

describe("settings from before network mode", () => {
  it.each([
    ['lanHost = "box.lan"\n', {}, /lanHost in .*config\.toml is a setting App Toolchest no longer has\. Run scripts\/install\.sh/],
    ['appDomain = "localhost"\n', {}, /appDomain in /],
    ["", { TC_LAN_HOST: "box.lan" }, /TC_LAN_HOST in the environment/],
    ["", { TC_APP_DOMAIN: "localhost" }, /TC_APP_DOMAIN in the environment/],
  ])("refuses %j with %j and names the installer", (toml, env, message) => {
    expect(() => loadConfig({ env, home, configFile: tomlFile(toml) })).toThrow(message);
  });

  it("finds the data directory of a config it would refuse", () => {
    const at = (toml: string, env = {}) => readDataDir({ env, home, configFile: tomlFile(toml) });
    expect(at('lanHost = "10.0.0.1"\ndataDir = "~/apps"\nnonsense = 1\n')).toBe("/home/test/apps");
    expect(at('lanHost = "10.0.0.1"\n')).toBe("/home/test/.local/share/app-toolchest");
    expect(at('dataDir = "/srv/a"\n', { TC_DATA_DIR: "/srv/b" })).toBe("/srv/b");
    expect(() => at("dataDir = 5\n")).toThrow(/not a path/);
  });
});

describe("networkHost", () => {
  const load = (env: Record<string, string>, toml?: string) =>
    loadConfig({ env, home, configFile: toml === undefined ? missingFile : tomlFile(toml) });

  it("decides the public address", () => {
    expect(load({ TC_NETWORK_HOST: "Box.Home.Arpa" })).toMatchObject({
      networkHost: "box.home.arpa",
      publicUrl: "https://box.home.arpa:8443",
    });
    expect(load({}, 'networkHost = "192.168.1.20.nip.io"\nhttpsPort = 443\n').publicUrl).toBe("https://192.168.1.20.nip.io");
  });

  it.each([
    ["192.168.1.20", /is an address/],
    ["fd00::1", /is an address/],
    ["box", /needs a dot/],
    ["box.localhost", /leave networkHost out/],
    ["box.local", /mDNS/],
    ["https://box.lan", /not a DNS name/],
    ["box.lan:8443", /not a DNS name/],
    ["box .lan", /not a DNS name/],
    ['a.b"}', /not a DNS name/],
  ])("refuses %s", (host, message) => {
    expect(() => load({ TC_NETWORK_HOST: host })).toThrow(message);
  });

  it("refuses the settings it replaces, wherever they come from", () => {
    expect(() => load({ TC_NETWORK_HOST: "box.lan" }, 'publicUrl = "http://localhost:8080"\n')).toThrow(
      /publicUrl can't be set together with networkHost.*TC_PUBLIC_URL/,
    );
    expect(() => load({ TC_NETWORK_HOST: "box.lan", TC_CADDY_PORT: "8443" })).toThrow(/both 8443/);
  });
});

describe("appAddresses", () => {
  const load = (env: Record<string, string>) =>
    loadConfig({ env: { TC_APP_ADDRESSES: "port", TC_NETWORK_HOST: "box.lan", ...env }, home, configFile: missingFile });

  it("is by name unless told otherwise, with ports 9000-9999 for when it is not", () => {
    expect(loadConfig({ env: {}, home, configFile: missingFile })).toMatchObject({
      appAddresses: "subdomain",
      appPortRange: { start: 9000, end: 9999 },
    });
  });

  it.each(["box.lan", "192.168.1.20", "box.local", "box", "box.home.arpa"])("by port takes the host %s", (host) => {
    expect(load({ TC_NETWORK_HOST: host }).publicUrl).toBe(`https://${host}:8443`);
  });

  it.each([
    ["127.0.0.1", /can reach/],
    ["0.0.0.0", /can reach/],
    ["fd00::1", /IPv6/],
    ["192.168.1.999", /not a DNS name or an IPv4/],
    ["box.localhost", /leave networkHost out/],
    ["localhost", /leave networkHost out/],
    ["box.lan:8443", /not a DNS name/],
  ])("by port refuses the host %s", (host, message) => {
    expect(() => load({ TC_NETWORK_HOST: host })).toThrow(message);
  });

  it.each([
    [{ TC_NETWORK_HOST: "" }, /appAddresses = "port" needs networkHost/],
    [{ TC_TLS: "proxy", TC_TRUSTED_PROXIES: "10.0.0.2" }, /behind a proxy/],
    [{ TC_APP_PORT_RANGE: "900-999" }, /appPortRange: /],
    [{ TC_APP_PORT_RANGE: "40000-41000" }, /overlaps portRange/],
    [{ TC_APP_PORT_RANGE: "8400-8500" }, /httpsPort's port 8443/],
    [{ TC_APP_PORT_RANGE: "8000-8100" }, /caddyPort's port 8080/],
    [{ TC_APP_PORT_RANGE: "7700-7800" }, /listen's port 7700/],
    [{ TC_APP_PORT_RANGE: "2000-2100" }, /caddyAdmin's port 2019/],
    [{ TC_APP_ADDRESSES: "path" }, /appAddresses: /],
  ])("refuses %j", (env, message) => {
    expect(() => load(env)).toThrow(message);
  });
});

describe("tls", () => {
  const load = (env: Record<string, string>, toml?: string) =>
    loadConfig({ env: { TC_NETWORK_HOST: "box.lan", ...env }, home, configFile: toml === undefined ? missingFile : tomlFile(toml) });
  const files = { TC_TLS: "files", TC_TLS_CERT: "~/box.crt", TC_TLS_KEY: "/etc/box.key" };
  const proxy = { TC_TLS: "proxy", TC_TRUSTED_PROXIES: "127.0.0.1, 10.0.0.0/24 fd00::/8" };

  it("takes files or a proxy", () => {
    expect(load(files)).toMatchObject({ tlsCert: join(home, "box.crt"), tlsKey: "/etc/box.key", publicUrl: "https://box.lan:8443" });
    expect(load(proxy).trustedProxies).toEqual(["127.0.0.1", "10.0.0.0/24", "fd00::/8"]);
    expect(load({}, 'tls = "proxy"\ntrustedProxies = ["10.0.0.2"]\n').trustedProxies).toEqual(["10.0.0.2"]);
  });

  it("expects the proxy on port 443, unless told otherwise", () => {
    expect(load(proxy).publicUrl).toBe("https://box.lan");
    expect(load({ ...proxy, TC_HTTPS_PORT: "8080" }).publicUrl).toBe("https://box.lan:8080");
  });

  it.each([
    [{ TC_TLS: "files", TC_TLS_KEY: "/k" }, /tls = "files" needs tlsCert \(TC_TLS_CERT\)/],
    [{ TC_TLS: "files", TC_TLS_CERT: "/c" }, /tls = "files" needs tlsKey/],
    [{ TC_TLS: "proxy" }, /tls = "proxy" needs trustedProxies/],
    [{ TC_TLS_CERT: "/c" }, /tlsCert \(TC_TLS_CERT\) only works with tls = "files"/],
    [{ ...proxy, TC_TLS_KEY: "/k" }, /tlsKey .* only works with tls = "files"/],
    [{ ...files, TC_TRUSTED_PROXIES: "10.0.0.2" }, /trustedProxies .* only works with tls = "proxy"/],
    [{ ...files, TC_NETWORK_HOST: "" }, /tls = "files" needs networkHost/],
    [{ ...proxy, TC_NETWORK_HOST: "" }, /tls = "proxy" needs networkHost/],
    [{ TC_TLS: "acme" }, /tls: /],
    [{ ...proxy, TC_TRUSTED_PROXIES: "," }, /needs the address of your proxy/],
    [{ ...proxy, TC_TRUSTED_PROXIES: "proxy.lan" }, /"proxy\.lan" is not an address/],
    [{ ...proxy, TC_TRUSTED_PROXIES: "10.0.0.0/33" }, /is not an address/],
    [{ ...proxy, TC_TRUSTED_PROXIES: "10.0.0.0/8/8" }, /is not an address/],
    [{ ...proxy, TC_TRUSTED_PROXIES: "10.0.0.0/" }, /is not an address/],
    [{ ...proxy, TC_TRUSTED_PROXIES: "0.0.0.0/0" }, /every address there is/],
  ])("refuses %j", (env, message) => {
    expect(() => load(env)).toThrow(message);
  });
});
