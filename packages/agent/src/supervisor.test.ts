import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, waitFor } from "./env.test-helper.js";
import { LogStore } from "./logs.js";
import { ManagedProcess } from "./supervisor.js";

const procs: ManagedProcess[] = [];
function managed(argv: string[], killTimeoutMs = 300) {
  const logs = new LogStore();
  const p = new ManagedProcess("vite", () => argv, {
    cwd: tmpdir(),
    logs,
    backoffBaseMs: 50,
    backoffMaxMs: 400,
    killTimeoutMs,
  });
  procs.push(p);
  return { p, logs };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.all(procs.splice(0).map((p) => p.stop()));
});

describe("ManagedProcess", { timeout: 20_000 }, () => {
  it("restarts a crashing process with growing backoff", async () => {
    const { p, logs } = managed([fixture("crash.mjs")]);
    const t0 = Date.now();
    p.start();
    await waitFor(() => p.status().restarts >= 3, 5000);
    // Delays 50 + 100 + 200 ms before the 3rd restart.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    const restartMsgs = logs.query({ source: "agent" }).map((l) => l.text);
    expect(restartMsgs[0]).toMatch(/exited \(code 1\); restarting in 50 ms/);
    expect(restartMsgs[1]).toMatch(/restarting in 100 ms/);
    expect(logs.query({ source: "vite" }).some((l) => l.text === "crashing")).toBe(true);
  });

  it("does not restart after stop", async () => {
    const { p } = managed([fixture("crash.mjs")]);
    p.start();
    await waitFor(() => p.status().state === "crashed");
    await p.stop();
    const restarts = p.status().restarts;
    await new Promise((r) => setTimeout(r, 300));
    expect(p.status()).toMatchObject({ state: "stopped", restarts });
  });

  it("SIGKILLs a process that ignores SIGTERM after the timeout", async () => {
    const { p, logs } = managed([fixture("ignore-sigterm.mjs")], 300);
    p.start();
    await waitFor(() => logs.query({ source: "vite" }).some((l) => l.text === "ready"));
    const pid = p.status().pid!;
    const t0 = Date.now();
    await p.stop();
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    expect(alive(pid)).toBe(false);
    expect(p.status().state).toBe("stopped");
  });

  it("stops grandchildren too (process group)", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "tc-sup-")), "child.pid");
    const { p, logs } = managed([fixture("parent-of-child.mjs"), pidFile]);
    p.start();
    await waitFor(() => logs.query({ source: "vite" }).some((l) => l.text === "parent ready"));
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(alive(grandchild)).toBe(true);
    await p.stop();
    await waitFor(() => !alive(grandchild), 2000);
  });

  it("reports running status with a pid, and a missing binary as crashed", async () => {
    const { p } = managed([fixture("fake-caddy.mjs")]);
    p.start();
    await waitFor(() => p.status().state === "running");
    expect(p.status().pid).toBeTypeOf("number");
    expect(p.status().startedAt).toBeTypeOf("number");

    const { p: missing, logs } = managed(["/nonexistent/binary"]);
    missing.start();
    await waitFor(() => missing.status().state === "crashed");
    expect(logs.query({ source: "agent" }).some((l) => /failed to start/.test(l.text))).toBe(true);
  });
});
