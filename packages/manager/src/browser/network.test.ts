import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { chromiumArgs } from "./network.js";

describe("chromiumArgs", () => {
  it("allows nothing special on localhost and behind the owner's proxy", async () => {
    const args = (env: Record<string, string>) => chromiumArgs(loadConfig({ env, configFile: "/nonexistent.toml" }));
    expect(await args({})).toEqual([]);
    expect(await args({ TC_NETWORK_HOST: "box.lan", TC_TLS: "proxy", TC_TRUSTED_PROXIES: "10.0.0.2" })).toEqual([]);
  });
});
