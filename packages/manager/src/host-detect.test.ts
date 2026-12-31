import { describe, expect, it } from "vitest";
import { findHosts, hostLeadsElsewhere, type HostProbe } from "./host-detect.js";

const ROUTE = "default via 192.168.1.1 dev eth0 proto dhcp src 192.168.1.20 metric 100\n";
const AVAHI = "busctl call org.freedesktop.Avahi / org.freedesktop.Avahi.Server GetHostNameFqdn";

interface World {
  commands?: Record<string, string>;
  files?: Record<string, string>;
  /** What the router's DNS server knows. */
  dns?: Record<string, string[]>;
  /** What the system's resolver answers. */
  names?: Record<string, string[]>;
}

/** A machine called box at 192.168.1.20, with containers and a VPN beside its network. */
function probe({ commands = {}, files = {}, dns = {}, names = {} }: World = {}): HostProbe & { asked: string[] } {
  const all: Record<string, string> = {
    "ip -4 route show default": ROUTE,
    "resolvectl dns eth0": "Link 2 (eth0): 192.168.1.1\n",
    "resolvectl domain eth0": "Link 2 (eth0): home.arpa\n",
    [AVAHI]: 's "box.local"\n',
    ...commands,
  };
  const asked: string[] = [];
  return {
    asked,
    hostname: () => "Box",
    interfaces: () => ({ lo: ["127.0.0.1", "::1"], eth0: ["192.168.1.20", "fd00::20"], podman0: ["10.88.0.1"], tun0: ["100.64.0.2"] }),
    run: (command, args) => Promise.resolve(all[[command, ...args].join(" ")] || null),
    readFile: (path) => Promise.resolve(files[path] ?? null),
    query: (server, name) => {
      asked.push(`${server} ${name}`);
      return Promise.resolve(dns[name] ?? []);
    },
    lookup: (name) => Promise.resolve(names[name] ?? []),
  };
}

const hosts = async (world?: World) => (await findHosts(probe(world))).map((c) => [c.kind, c.host]);

describe("findHosts", () => {
  it("prefers the router's name, then the mDNS name, then the address", async () => {
    expect(await hosts({ dns: { "box.home.arpa": ["192.168.1.20"] } })).toEqual([
      ["dns", "box.home.arpa"],
      ["mdns", "box.local"],
      ["address", "192.168.1.20"],
    ]);
  });

  it("passes over a router name that is unknown, or is another machine", async () => {
    expect((await hosts()).map(([kind]) => kind)).toEqual(["mdns", "address"]);
    expect((await hosts({ dns: { "box.home.arpa": ["192.168.1.99"] } })).map(([kind]) => kind)).toEqual(["mdns", "address"]);
  });

  it("asks the network's DNS server, past the local stub, when resolvectl is not there", async () => {
    const p = probe({
      commands: { "resolvectl dns eth0": "", "resolvectl domain eth0": "" },
      files: { "/etc/resolv.conf": "nameserver 127.0.0.53\nnameserver 192.168.1.1\nsearch lan\n" },
      dns: { "box.lan": ["192.168.1.20"] },
    });
    expect((await findHosts(p))[0]).toMatchObject({ kind: "dns", host: "box.lan" });
    expect(p.asked).toEqual(["192.168.1.1 box.lan"]);
  });

  it("takes the name Avahi publishes, and says when it was renamed", async () => {
    const found = await findHosts(probe({ commands: { [AVAHI]: 's "box-3.local"\n' } }));
    expect(found[0]).toMatchObject({ kind: "mdns", host: "box-3.local" });
    expect(found[0]!.caveat).toContain("may change again");
    expect((await findHosts(probe()))[0]!.caveat).not.toContain("clash");
  });

  it("has only the address without Avahi and a router name, and nothing without a network", async () => {
    expect(await hosts({ commands: { [AVAHI]: "" } })).toEqual([["address", "192.168.1.20"]]);
    expect(await hosts({ commands: { "ip -4 route show default": "" } })).toEqual([]);
  });

  it("finds the address of a route that names none", async () => {
    expect(await hosts({ commands: { "ip -4 route show default": "default dev eth0\n", [AVAHI]: "" } })).toEqual([["address", "192.168.1.20"]]);
  });
});

describe("hostLeadsElsewhere", () => {
  const check = (host: string, world?: World) => hostLeadsElsewhere(host, probe(world));

  it("knows its own addresses", async () => {
    expect(await check("192.168.1.20")).toBeNull();
    expect(await check("192.168.1.21")).toMatch(/no longer an address/);
  });

  it("follows a name", async () => {
    expect(await check("box.home.arpa", { names: { "box.home.arpa": ["192.168.1.20"] } })).toBeNull();
    expect(await check("box", { names: { box: ["127.0.1.1"] } })).toBeNull();
    expect(await check("box.home.arpa", { names: { "box.home.arpa": ["192.168.1.99"] } })).toMatch(/resolves to 192\.168\.1\.99/);
    expect(await check("box.home.arpa")).toMatch(/does not resolve/);
  });

  it("takes Avahi's word for the name it publishes", async () => {
    expect(await check("box-3.local", { commands: { [AVAHI]: 's "box-3.local"\n' } })).toBeNull();
    expect(await check("old.local")).toMatch(/does not resolve/);
  });
});
