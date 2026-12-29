import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent } from "./agent.js";
import { NoBackend } from "./backends/none.js";
import { makeEnv, SHA_A, SHA_B, SHA_C, waitFor, type TestEnv } from "./env.test-helper.js";

/** An app that is only a static site: Vite, Caddy and builds, with nothing behind them. */
describe("backend none", { timeout: 30_000 }, () => {
  let env: TestEnv;
  let agent: Agent;
  const wait = (job: { id: string }) => agent.jobs.wait(job.id);

  beforeEach(async () => {
    env = await makeEnv();
    agent = new Agent(env.config, env.logs, new NoBackend(env.config), env.template);
    // Newest first: pruning goes by these times.
    for (const [age, sha] of [SHA_A, SHA_B, SHA_C].entries()) {
      const dir = join(env.config.liveDir, "releases", sha);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.html"), sha);
      utimesSync(dir, new Date(), new Date(Date.now() - age * 60_000));
    }
    await agent.boot();
    await agent.jobs.idle();
  });
  afterEach(async () => {
    await agent.shutdown();
    await env.cleanup();
  });

  it("is ready with only vite and caddy, and a push cannot change live data", async () => {
    await waitFor(async () => (await agent.status()).ready === true);
    const status = await agent.status();
    expect(status.processes.map((p) => p.name)).toEqual(["vite", "caddy"]);
    expect(status).toMatchObject({ ready: true, liveCommit: null, lastJob: { type: "sync", status: "succeeded" } });
    expect(status.features).toContain("split-data");
    await agent.restart("all");
    await expect(agent.restart("pocketbase")).rejects.toThrow(/there are vite, caddy/);
  });

  it("goes live, rolls back and prunes", async () => {
    const served = () => readFileSync(join(env.config.liveDir, "current", "index.html"), "utf8");
    expect((await wait(agent.enqueueActivate(SHA_A))).status).toBe("succeeded");
    expect((await wait(agent.enqueueActivate(SHA_B))).status).toBe("succeeded");
    expect(served()).toBe(SHA_B);
    expect((await wait(agent.enqueueActivate(SHA_A, undefined, "rollback"))).status).toBe("succeeded");
    expect(served()).toBe(SHA_A);
    expect((await agent.status()).liveCommit).toBe(SHA_A);
    expect((await wait(agent.enqueueActivate(SHA_A, 1))).result?.pruned).toHaveLength(2);
  });

  it("has no backups, and jobs on data fail with the reason", async () => {
    expect(await agent.backend.listBackups()).toEqual([]);
    for (const job of [agent.enqueueBackup("manual"), agent.enqueueRestore("a.zip"), agent.enqueueCopyData()]) {
      expect(await wait(job)).toMatchObject({ status: "failed", error: "this app has no backend, so it has no data" });
    }
  });
});
