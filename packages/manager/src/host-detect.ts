import { execFile } from "node:child_process";
import { Resolver, lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP, isIPv4 } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { promisify } from "node:util";

/**
 * Which names and addresses other devices can reach this machine at, on a
 * network where nobody has set up DNS for App Toolchest. Used by the installer
 * with `--network auto`, and by the manager to notice that the host it was
 * given has stopped leading here.
 */

/** What is asked of the system. Tests give their own. */
export interface HostProbe {
  hostname(): string;
  /** This machine's addresses, by interface. */
  interfaces(): Record<string, string[]>;
  /** Run a command and return what it prints, or null if it fails or is not there. */
  run(command: string, args: string[]): Promise<string | null>;
  readFile(path: string): Promise<string | null>;
  /** Ask one DNS server, not the system's resolver, which answers for its own name by itself. */
  query(server: string, name: string): Promise<string[]>;
  /** As any program on this machine looks a name up. */
  lookup(name: string): Promise<string[]>;
}

export const systemProbe: HostProbe = {
  hostname,
  interfaces: () =>
    Object.fromEntries(Object.entries(networkInterfaces()).map(([name, list]) => [name, (list ?? []).map((a) => a.address)])),
  run: (command, args) =>
    promisify(execFile)(command, args, { timeout: 5_000 }).then(
      (r) => r.stdout,
      () => null,
    ),
  readFile: (path) => readFile(path, "utf8").catch(() => null),
  query: async (server, name) => {
    const resolver = new Resolver({ timeout: 2_000, tries: 2 });
    resolver.setServers([server]);
    return resolver.resolve4(name).catch(() => []);
  },
  lookup: async (name) => (await lookup(name, { all: true }).catch(() => [])).map((a) => a.address),
};

/** `current`: the host in use, which none of the ways below found. */
export type HostKind = "dns" | "mdns" | "address" | "current";

export interface HostCandidate {
  kind: HostKind;
  host: string;
  /** What the owner should know before choosing it. */
  caveat: string;
}

const CAVEATS: Record<HostKind, string> = {
  dns: "Works for devices that use your router's DNS. A VPN or a browser's \"secure DNS\" goes around it.",
  mdns: "Works for devices with mDNS: most computers and phones, but not containers and some Android devices.",
  address: "Works everywhere, until the address changes: give this machine a DHCP reservation in your router.",
  current: "",
};

/** The interface and address that the default route uses, which is the way to the local network. */
async function defaultRoute(probe: HostProbe): Promise<{ device: string; address: string } | null> {
  for (const line of ((await probe.run("ip", ["-4", "route", "show", "default"])) ?? "").split("\n")) {
    const device = / dev (\S+)/.exec(line)?.[1];
    if (!device) continue;
    const address = / src (\S+)/.exec(line)?.[1] ?? probe.interfaces()[device]?.find((a) => isIPv4(a));
    if (address) return { device, address };
  }
  return null;
}

/** The DNS servers and search domains that came with the network, past systemd's local stub. */
async function networkDns(probe: HostProbe, device: string): Promise<{ servers: string[]; domains: string[] }> {
  // `resolvectl dns eth0` prints "Link 2 (eth0): 192.168.1.1".
  const link = async (what: string) =>
    ((await probe.run("resolvectl", [what, device])) ?? "").replace(/^[^:]*:/, "").split(/\s+/).filter(Boolean);
  let servers = (await link("dns")).filter((s) => isIP(s));
  let domains = await link("domain");
  if (servers.length === 0 || domains.length === 0) {
    const conf = (await probe.readFile("/etc/resolv.conf")) ?? "";
    const values = (key: string) =>
      conf.split("\n").flatMap((line) => (line.startsWith(`${key} `) ? line.slice(key.length).split(/\s+/).filter(Boolean) : []));
    if (servers.length === 0) servers = values("nameserver").filter((s) => !s.startsWith("127.") && s !== "::1");
    if (domains.length === 0) domains = [...values("search"), ...values("domain")];
  }
  // "~lan" and "~." only say where to send questions.
  return { servers, domains: domains.filter((d) => !d.startsWith("~") && d !== "local") };
}

/** The name Avahi publishes, which is not `<hostname>.local` after a clash. Null if Avahi does not run. */
export async function mdnsName(probe: HostProbe): Promise<string | null> {
  const answer = await probe.run("busctl", [
    "call", "org.freedesktop.Avahi", "/", "org.freedesktop.Avahi.Server", "GetHostNameFqdn",
  ]);
  return /^s "([a-z0-9-]+\.local)"/i.exec(answer ?? "")?.[1]?.toLowerCase() ?? null;
}

/** Every way found to reach this machine, the best first. */
export async function findHosts(probe: HostProbe = systemProbe): Promise<HostCandidate[]> {
  const route = await defaultRoute(probe);
  if (!route) return [];
  const found: HostCandidate[] = [];
  const add = (kind: HostKind, host: string, note = "") =>
    found.push({ kind, host, caveat: [CAVEATS[kind], note].filter(Boolean).join(" ") });

  const short = probe.hostname().split(".")[0]!.toLowerCase();
  const { servers, domains } = await networkDns(probe, route.device);
  const mine = new Set(Object.values(probe.interfaces()).flat());
  dns: for (const domain of domains) {
    const name = `${short}.${domain.toLowerCase().replace(/\.$/, "")}`;
    for (const server of servers) {
      if ((await probe.query(server, name)).some((a) => mine.has(a) && !a.startsWith("127."))) {
        add("dns", name);
        break dns;
      }
    }
  }

  const published = await mdnsName(probe);
  if (published) {
    const renamed = published !== `${short}.local`;
    add("mdns", published, renamed ? `The name is not ${short}.local because of a clash on the network, and may change again.` : "");
  }

  add("address", route.address);
  return found;
}

/**
 * Why `host` does not lead to this machine, or null if it does or there is no
 * telling: the system answers for its own name with a loopback address.
 */
export async function hostLeadsElsewhere(host: string, probe: HostProbe = systemProbe): Promise<string | null> {
  const mine = new Set(Object.values(probe.interfaces()).flat());
  if (isIP(host)) return mine.has(host) ? null : `${host} is no longer an address of this machine.`;
  const found = await probe.lookup(host);
  if (found.some((a) => mine.has(a) || a.startsWith("127."))) return null;
  // The system's resolver need not know the name Avahi publishes, even here.
  if (host.endsWith(".local") && (await mdnsName(probe)) === host) return null;
  return found.length === 0 ? `${host} does not resolve.` : `${host} resolves to ${found.join(", ")}, which is not this machine.`;
}
