import { describe, expect, it } from "vitest";
import { convertConfig, setOutside, withNetworkHost, withoutNetwork, withSetting } from "./config-conversion.js";

describe("convertConfig", () => {
  it("leaves a config without the old settings alone", () => {
    for (const text of ["", 'publicUrl = "https://tools.example.com"\n', 'networkHost = "box.lan"\n']) expect(convertConfig(text)).toBeNull();
  });

  it("turns lanHost into networkHost", () => {
    expect(convertConfig('lanHost = "box.lan"')).toEqual({ text: 'networkHost = "box.lan"', lanHost: "box.lan", removed: [] });
    expect(convertConfig('lanHost = "box.lan"\n', {}, "box.home.arpa")!.text).toBe('networkHost = "box.home.arpa"\n');
  });

  it("keeps every other key, comment and blank line as it is", () => {
    const text = `# My server
dataDir = "~/apps" # on the big disk

  "lanHost"   = 'box.lan'   # the name in the router
# lanHost = "old.lan"
publicUrl = "http://box.lan:8080"
appDomain = "localhost"
portRange = "42000-42999"
`;
    expect(convertConfig(text)).toEqual({
      text: `# My server
dataDir = "~/apps" # on the big disk

networkHost = 'box.lan'   # the name in the router
# lanHost = "old.lan"
portRange = "42000-42999"
`,
      lanHost: "box.lan",
      removed: ["appDomain", "publicUrl"],
    });
  });

  it.each(["http://localhost:8080", "http://127.0.0.1:8080/", "http://BOX.lan:8080"])("drops publicUrl = %s, which was App Toolchest's own", (url) => {
    expect(convertConfig(`publicUrl = "${url}"\nlanHost = "box.lan"\n`)!.text).toBe('networkHost = "box.lan"\n');
  });

  it("stops where the owner runs a proxy, and shows its settings", () => {
    const at = (text: string) => () => convertConfig(text);
    expect(at('lanHost = "box.lan"\npublicUrl = "https://tools.example.com"\n')).toThrow(/networkHost = "tools\.example\.com"\n {2}tls = "proxy"\n {2}trustedProxies = /);
    // App Toolchest never answered HTTPS by itself.
    expect(at('lanHost = "box.lan"\npublicUrl = "https://box.lan:9443"\n')).toThrow(/networkHost = "box\.lan"\n.*\n.*\n {2}httpsPort = 9443/);
    expect(at('appDomain = "apps.example.com"\n')).toThrow(/networkHost = "apps\.example\.com"/);
    expect(at('lanHost = "box.lan"\nappDomain = "apps.example.com"\n')).toThrow(/tls = "proxy"/);
  });

  it("drops the default appDomain, and leaves publicUrl alone without lanHost", () => {
    expect(convertConfig('appDomain = "localhost"\npublicUrl = "http://localhost:9090"\ncaddyPort = 9090\n')).toEqual({
      text: 'publicUrl = "http://localhost:9090"\ncaddyPort = 9090\n',
      lanHost: null,
      removed: ["appDomain"],
    });
  });

  it("finishes a file that has both names already", () => {
    expect(convertConfig('networkHost = "new.lan"\nlanHost = "old.lan"\n')!.text).toBe('networkHost = "new.lan"\n');
  });

  it("stops at variables it can't change, and says where they are", () => {
    const lan = 'lanHost = "box.lan"\n';
    for (const name of ["TC_LAN_HOST", "TC_APP_DOMAIN"]) expect(() => convertConfig("", { [name]: "somewhere" })).toThrow(`${name} is set in somewhere`);
    const url = { TC_PUBLIC_URL: "the environment" };
    expect(convertConfig("", url)).toBeNull();
    for (const [text, host] of [[lan], ['networkHost = "box.lan"\n'], ["", "box.lan"]] as const) {
      expect(() => convertConfig(text, url, host)).toThrow(/TC_PUBLIC_URL is set in the environment/);
    }
  });

  it("refuses to guess at a file it can't edit line by line", () => {
    const text = 'publicUrl = """\nhttp://localhost:8080"""\nlanHost = "box.lan"\n';
    expect(() => convertConfig(text)).toThrow(/Edit it yourself/);
  });
});

it("withNetworkHost replaces the name or adds it, and keeps the comment", () => {
  expect(withNetworkHost('networkHost = "a.lan" # mine\ncaddyPort = 80\n', "b.lan")).toBe('networkHost = "b.lan" # mine\ncaddyPort = 80\n');
  expect(withNetworkHost("caddyPort = 80", "b.lan")).toBe('caddyPort = 80\nnetworkHost = "b.lan"\n');
});

it("setOutside looks at the environment and at what systemd reports", () => {
  expect(setOutside({ TC_LAN_HOST: "box.lan", TC_PUBLIC_URL: "", HOME: "/h" }, 'TC_CONFIG=/x "TC_APP_DOMAIN=a b" PATH=/bin\nTC_PUBLIC_URL=http://x NOT_TC_TLS=1')).toEqual({
    TC_LAN_HOST: "the environment",
    TC_APP_DOMAIN: "the environment of the systemd unit",
    TC_PUBLIC_URL: "the environment of the systemd unit",
  });
});

it("sets another setting, or replaces it", () => {
  expect(withSetting('networkHost = "a.lan"', "appAddresses", "port")).toBe('networkHost = "a.lan"\nappAddresses = "port"\n');
  expect(withSetting('appAddresses = "port" # mine\n', "appAddresses", "subdomain")).toBe('appAddresses = "subdomain" # mine\n');
});

describe("withoutNetwork", () => {
  it("takes out what belongs to network mode and leaves the rest", () => {
    const text = '# mine\ncaddyPort = 80\nnetworkHost = "a.lan"\nappAddresses = "port"\ntls = "proxy"\ntrustedProxies = [\n  "10.0.0.2", # proxy\n]\nhttpsPort = 443\n';
    expect(withoutNetwork(text)).toBe('# mine\ncaddyPort = 80\nhttpsPort = 443\npublicUrl = "http://localhost"\n');
  });

  it("names Caddy's port in publicUrl when it is not the usual one", () => {
    expect(withoutNetwork('networkHost = "a.lan"\ncaddyPort = 8190\n')).toBe('caddyPort = 8190\npublicUrl = "http://localhost:8190"\n');
    expect(withoutNetwork('networkHost = "a.lan"\ncaddyPort = 8080\n')).toBe("caddyPort = 8080\n");
  });

  it("drops the address that went with lanHost", () => {
    expect(withoutNetwork('lanHost = "a.lan"\npublicUrl = "http://a.lan:8080"\n')).toBe("");
  });

  it("leaves a file without any of it alone, also with its own publicUrl", () => {
    const text = 'publicUrl = "http://localhost:9000"\n';
    expect(withoutNetwork(text)).toBe(text);
  });

  it("asks the owner to edit what it can't", () => {
    expect(() => withoutNetwork('networkHost = """\na.lan"""\n')).toThrow(/yourself/);
  });
});
