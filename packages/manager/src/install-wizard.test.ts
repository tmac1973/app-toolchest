import { describe, expect, it } from "vitest";
import type { HostCandidate } from "./host-detect.js";
import { flagsFor, runWizard, WizardCancelled, type CurrentSetup } from "./install-wizard.js";

const FOUND: HostCandidate[] = [
  { kind: "dns", host: "box.home.arpa", caveat: "router" },
  { kind: "address", host: "192.168.1.20", caveat: "address" },
];

/** Run the wizard with these lines typed. */
async function run(typed: string[], current: CurrentSetup = {}, elsewhere: string | null = null) {
  const said: string[] = [];
  const left = [...typed];
  const choice = await runWizard(
    {
      say: (t) => said.push(t),
      ask: (p) => {
        said.push(p);
        return Promise.resolve(left.shift() ?? null);
      },
      findHosts: () => Promise.resolve([...FOUND]),
      hostLeadsElsewhere: () => Promise.resolve(elsewhere),
    },
    current,
  );
  expect(left, "lines nobody asked for").toEqual([]);
  return { choice, said: said.join("\n") };
}

const ports = (host: string) => ({ kind: "network", host, appAddresses: "port" });

describe("runWizard", () => {
  it("keeps to this computer on Enter for a new install", async () => {
    expect((await run(["", ""])).choice).toEqual({ kind: "localhost" });
  });

  it("offers the addresses found, the best first", async () => {
    const { choice, said } = await run(["2", "2", "", ""]);
    expect(choice).toEqual(ports("box.home.arpa"));
    expect(said).toContain("2) 192.168.1.20");
    expect(said).toContain("scripts/install.sh --network box.home.arpa --ports");
  });

  it("takes a typed host, after saying what is wrong with a bad one", async () => {
    const { choice, said } = await run(["2", "2", "3", "https://box", "Box.Local", "y"]);
    expect(choice).toEqual(ports("box.local"));
    expect(said).toContain('"https://box" is not a DNS name');
  });

  it("asks for a name under which apps can have names", async () => {
    const { choice, said } = await run(["2", "1", "192.168.1.20", "toolchest.home.arpa", ""]);
    expect(choice).toEqual({ kind: "network", host: "toolchest.home.arpa", appAddresses: "subdomain" });
    expect(said).toContain("is an address");
  });

  it("has no default for names or ports on a new install", async () => {
    expect((await run(["2", "", "x", "3", "2", "2", ""])).choice).toEqual(ports("192.168.1.20"));
  });

  it("keeps what an install has on Enter", async () => {
    const names = { host: "toolbox.lan", appAddresses: "subdomain" as const, tls: "internal" as const };
    const kept = await run(["", "", "", ""], names);
    expect(kept.choice).toEqual({ kind: "network", host: "toolbox.lan", appAddresses: "subdomain" });
    expect(kept.said).not.toContain("changes addresses");

    const byPort = await run(["", "", "", ""], { host: "old.lan", appAddresses: "port" });
    expect(byPort.choice).toEqual(ports("old.lan"));
    expect(byPort.said).toContain("old.lan (in use now)");
  });

  it("does not offer a host that no longer leads here", async () => {
    const { choice, said } = await run(["", "", "", ""], { host: "old.lan", appAddresses: "port" }, "gone");
    expect(choice).toEqual(ports("box.home.arpa"));
    expect(said).toContain("changes addresses");
  });

  it("warns before going back to this computer only", async () => {
    expect((await run(["1", ""], { host: "old.lan", appAddresses: "port" })).said).toContain("changes addresses");
  });

  it("offers no ports behind a proxy", async () => {
    const { said } = await run(["", "", "", ""], { host: "box.lan", appAddresses: "subdomain", tls: "proxy" });
    expect(said).not.toContain("A port for each app");
  });

  it("starts over when the answer is no", async () => {
    expect((await run(["2", "2", "1", "n", "1", ""])).choice).toEqual({ kind: "localhost" });
  });

  it("stops when there is no more input", async () => {
    await expect(run(["2"])).rejects.toThrow(WizardCancelled);
  });

  it("names the flags for each choice", () => {
    expect(flagsFor({ kind: "localhost" })).toBe("--localhost");
    expect(flagsFor({ kind: "network", host: "a.lan", appAddresses: "subdomain" })).toBe("--network a.lan --subdomains");
  });
});
