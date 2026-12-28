import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeEnv, SHA_A, SHA_B, waitFor, type TestEnv } from "./env.test-helper.js";

/** Preview and live each have their own (fake) PocketBase; releases change live data only when they go live. */
describe("live data", { timeout: 30_000 }, () => {
  let env: TestEnv;
  const live = (...p: string[]) => join(env.config.liveDir, ...p);
  const records = (side: "preview" | "live" = "live") => readFileSync(join(env.pb[side].data, "records"), "utf8");
  const processes = async () => Object.fromEntries((await env.agent.status()).processes.map((p) => [p.name, p]));

  /** A release as a build leaves it, with one migration of this content. */
  const release = (sha: string, migration: string) => {
    mkdirSync(live("releases", sha), { recursive: true });
    writeFileSync(live("releases", sha, "index.html"), sha);
    mkdirSync(live("backend", sha, "pb_migrations"), { recursive: true });
    writeFileSync(live("backend", sha, "pb_migrations", `1_${sha[0]}.js`), migration);
  };
  const activate = (sha: string, mode: "promote" | "rollback" = "promote") =>
    env.agent.jobs.wait(env.agent.enqueueActivate(sha, undefined, mode).id);

  /** Live runs release A on the original data, and nothing of an activation is left. */
  const expectOnA = async () => {
    const status = await env.agent.status();
    expect(status.liveCommit).toBe(SHA_A);
    expect(status.ready).toBe(true);
    expect(readFileSync(live("current", "index.html"), "utf8")).toBe(SHA_A);
    expect(records()).toBe("original");
    expect(env.logs.query({ source: "pocketbase-live" }).at(-1)?.text).toContain("Server started");
    for (const left of [".activating", "data-rollback"]) expect(existsSync(live(left)), left).toBe(false);
  };

  beforeEach(async () => {
    env = await makeEnv();
    for (const side of [env.pb.preview, env.pb.live]) writeFileSync(join(side.data, "records"), "original");
    release(SHA_A, "// nothing");
    await env.agent.boot();
    await env.agent.jobs.idle();
    expect((await activate(SHA_A)).status).toBe("succeeded");
    await waitFor(async () => (await env.agent.status()).ready === true);
  });
  afterEach(async () => {
    env.agent.jobs.cancelAll();
    await env.agent.jobs.idle();
    await env.cleanup();
  });

  it("a push changes preview data, and live data only after the promote", async () => {
    mkdirSync(join(env.config.srcDir, "pb_migrations"));
    writeFileSync(join(env.config.srcDir, "pb_migrations", "1_b.js"), "CHANGE");
    await env.agent.jobs.wait(env.agent.enqueueSync(SHA_B).id);
    expect([records("preview"), records("live")]).toEqual(["changed", "original"]);

    release(SHA_B, "CHANGE");
    expect((await activate(SHA_B)).status).toBe("succeeded");
    expect(records()).toBe("changed");
    expect((await env.agent.status()).liveCommit).toBe(SHA_B);
    for (const left of [".activating", "data-rollback"]) expect(existsSync(live(left))).toBe(false);
  });

  it("a migration that fails puts site, server and data back at once, with PocketBase's output", async () => {
    writeFileSync(join(env.pb.live.data, "backups", "mine.zip"), "zip");
    release(SHA_B, "DAMAGE");
    const started = Date.now();
    const job = await activate(SHA_B);
    expect(job).toMatchObject({ status: "failed" });
    expect(job.error).toMatch(/exited while starting/);
    expect(job.logTail.join("\n")).toContain("pocketbase-live: fake-pb: boom");
    expect(Date.now() - started).toBeLessThan(env.pb.readyTimeoutMs);
    await expectOnA();
    // Backups are no part of what is put back.
    expect(existsSync(join(env.pb.live.data, "backups", "mine.zip"))).toBe(true);
  });

  it("a cancel while the new server starts ends only when the old one runs again", async () => {
    release(SHA_B, "CHANGE SLOW");
    const { id } = env.agent.enqueueActivate(SHA_B);
    await waitFor(() => existsSync(live(".activating")) && records() === "changed");
    // Live still counts as the old release, and nobody may start its server meanwhile.
    expect((await env.agent.status()).liveCommit).toBe(SHA_A);
    await expect(env.agent.restart("pocketbase-live")).rejects.toMatchObject({ status: 409 });
    env.agent.jobs.cancel(id);
    expect(await env.agent.jobs.wait(id)).toMatchObject({ status: "cancelled" });
    await expectOnA();
  });

  it("a rollback changes the server's code but no data, and goes back if that code does not start", async () => {
    release(SHA_B, "CHANGE");
    await activate(SHA_B);
    writeFileSync(join(env.pb.live.data, "records"), "written on B");
    expect((await activate(SHA_A, "rollback")).status).toBe("succeeded");
    expect(records()).toBe("written on B");
    expect((await env.agent.status()).liveCommit).toBe(SHA_A);

    release(SHA_B, "BROKEN");
    expect((await activate(SHA_B, "rollback")).status).toBe("failed");
    expect(records()).toBe("written on B");
    expect(await env.agent.status()).toMatchObject({ liveCommit: SHA_A, ready: true });
  });

  it("a promote that cannot be undone fails, and the next one starts from the old state", async () => {
    release(SHA_B, "CHANGE SLOW");
    const { id } = env.agent.enqueueActivate(SHA_B);
    await waitFor(() => existsSync(live(".activating")) && records() === "changed");
    renameSync(live("data-rollback"), live("aside"));
    env.agent.jobs.cancel(id);
    const job = await env.agent.jobs.wait(id);
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/Going back failed too: the copy of the live data is missing/);
    expect(await env.agent.status()).toMatchObject({ liveCommit: SHA_A, ready: false });

    renameSync(live("aside"), live("data-rollback"));
    release(SHA_B, "// nothing");
    expect((await activate(SHA_B)).status).toBe("succeeded");
    expect(records()).toBe("original");
    expect(await env.agent.status()).toMatchObject({ liveCommit: SHA_B, ready: true });
  });

  it("keeps the two processes apart", async () => {
    const before = await processes();
    await env.agent.restart("pocketbase-preview");
    const after = await processes();
    expect(after["pocketbase-preview"]!.pid).not.toBe(before["pocketbase-preview"]!.pid);
    expect(after["pocketbase-live"]!.pid).toBe(before["pocketbase-live"]!.pid);
  });
});
