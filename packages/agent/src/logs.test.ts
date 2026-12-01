import { describe, expect, it } from "vitest";
import { LogStore } from "./logs.js";

describe("LogStore", () => {
  it("drops the oldest lines at capacity, per source", () => {
    const logs = new LogStore(3);
    for (let i = 1; i <= 5; i++) logs.append("vite", "stdout", `v${i}`);
    logs.append("pocketbase", "stdout", "pb1");
    expect(logs.query({ source: "vite" }).map((l) => l.text)).toEqual(["v3", "v4", "v5"]);
    expect(logs.query({ source: "pocketbase" }).map((l) => l.text)).toEqual(["pb1"]);
  });

  it("merges all sources in append order", () => {
    const logs = new LogStore();
    logs.append("vite", "stdout", "1");
    logs.append("job", "stderr", "2");
    logs.append("vite", "stdout", "3");
    expect(logs.query().map((l) => `${l.source}:${l.stream}:${l.text}`)).toEqual([
      "vite:stdout:1",
      "job:stderr:2",
      "vite:stdout:3",
    ]);
  });

  it("filters by since and tail", () => {
    let t = 1000;
    const logs = new LogStore(5000, null, () => t);
    for (let i = 0; i < 10; i++) {
      t += 10;
      logs.append("caddy", "stdout", `c${i}`);
    }
    expect(logs.query({ since: 1050 }).map((l) => l.text)).toEqual(["c5", "c6", "c7", "c8", "c9"]);
    expect(logs.query({ tail: 2 }).map((l) => l.text)).toEqual(["c8", "c9"]);
    expect(logs.query({ since: 1050, tail: 2 }).map((l) => l.text)).toEqual(["c8", "c9"]);
  });

  it("echoes when asked", () => {
    const seen: string[] = [];
    const logs = new LogStore(10, (l) => seen.push(`[${l.source}] ${l.text}`));
    logs.append("agent", "stdout", "hello");
    expect(seen).toEqual(["[agent] hello"]);
  });
});
