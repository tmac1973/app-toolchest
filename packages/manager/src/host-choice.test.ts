import { describe, expect, it } from "vitest";
import { chooseHost } from "./host-choice.js";
import type { HostCandidate } from "./host-detect.js";

const found: HostCandidate[] = [
  { kind: "dns", host: "box.home.arpa", caveat: "router" },
  { kind: "mdns", host: "box.local", caveat: "mdns" },
  { kind: "address", host: "192.168.1.20", caveat: "address" },
];

describe("chooseHost", () => {
  it("takes the best, and says what else there is", () => {
    const { chosen, text } = chooseHost(found);
    expect(chosen.host).toBe("box.home.arpa");
    expect(text).toContain("--network box.local");
    expect(text).toContain("--network 192.168.1.20");
  });

  it("keeps the one in use while it still works", () => {
    expect(chooseHost(found, "192.168.1.20").chosen.host).toBe("192.168.1.20");
    expect(chooseHost(found, "gone.local").chosen.host).toBe("box.home.arpa");
  });

  it("says so when there is nothing to choose from", () => {
    expect(() => chooseHost([])).toThrow(/--network HOST/);
  });
});
