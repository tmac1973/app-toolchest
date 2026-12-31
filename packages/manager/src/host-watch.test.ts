import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { HostWatch, watchHost } from "./host-watch.js";

describe("HostWatch", () => {
  it("warns while the host leads elsewhere, and logs it once", async () => {
    let problem: string | null = null;
    const log: string[] = [];
    const watch = new HostWatch("box.local", () => Promise.resolve(problem), (l) => log.push(l));
    await watch.check();
    expect(watch.warning()).toBeNull();
    problem = "box.local does not resolve.";
    await watch.check();
    await watch.check();
    expect(watch.warning()).toContain("does not resolve. Other devices");
    expect(log).toEqual([problem]);
    problem = null;
    await watch.check();
    expect(watch.warning()).toBeNull();
  });

  it("is only there with a port per app", () => {
    const at = (env: Record<string, string>) => watchHost(loadConfig({ env, configFile: "/nonexistent.toml" }));
    expect(at({ TC_NETWORK_HOST: "box.lan" })).toBeNull();
    expect(at({ TC_NETWORK_HOST: "box.lan", TC_APP_ADDRESSES: "port" })).not.toBeNull();
  });
});
