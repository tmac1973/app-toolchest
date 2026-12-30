import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync, cpSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeEnv, SHA_A, SHA_B, SHA_C, waitFor, writeSource, type TestEnv } from "./env.test-helper.js";
import { JobQueue, MAX_PENDING, QueueFull } from "./jobs.js";
import { LogStore } from "./logs.js";
import { runCommand } from "./run.js";
import { migrationStatus } from "./backends/pocketbase-migrations.js";

describe("JobQueue", () => {
  it("runs jobs one at a time, in order", async () => {
    const q = new JobQueue(new LogStore());
    const events: string[] = [];
    let running = 0;
    const body = (name: string) => async () => {
      running++;
      expect(running).toBe(1);
      events.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 20));
      events.push(`end ${name}`);
      running--;
    };
    const a = q.enqueue("sync", body("a"));
    const b = q.enqueue("sync", body("b"));
    expect(q.get(b.id)?.status).toBe("queued");
    await q.wait(b.id);
    expect(events).toEqual(["start a", "end a", "start b", "end b"]);
    expect((await q.wait(a.id)).status).toBe("succeeded");
    expect(q.lastJob()?.id).toBe(b.id);
  });

  it("records failures, exit codes and a log tail", async () => {
    const q = new JobQueue(new LogStore());
    const job = q.enqueue("build", async (ctx) => {
      ctx.log("about to fail");
      await ctx.run(["sh", "-c", "echo boom >&2; exit 4"], "/", "the step");
    });
    const done = await q.wait(job.id);
    expect(done).toMatchObject({ status: "failed", exitCode: 4, error: "the step failed (exit 4)" });
    expect(done.logTail).toEqual(expect.arrayContaining(["about to fail", "boom", "the step failed (exit 4)"]));
  });

  it("cancels a waiting job without running it", async () => {
    const q = new JobQueue(new LogStore());
    let release!: () => void;
    const first = q.enqueue("sync", () => new Promise<void>((r) => (release = r)));
    let ran = false;
    const second = q.enqueue("build", () => Promise.resolve(void (ran = true)));
    expect(q.cancel(second.id)).toMatchObject({ status: "cancelled", error: "cancelled" });
    expect((await q.wait(second.id)).status).toBe("cancelled");
    release();
    await q.idle();
    expect(ran).toBe(false);
    expect((await q.wait(first.id)).status).toBe("succeeded");
  });

  it("cancelling a finished or unknown job changes nothing", async () => {
    const q = new JobQueue(new LogStore());
    const job = q.enqueue("sync", async () => {});
    const done = await q.wait(job.id);
    expect(q.cancel(job.id)).toEqual(done);
    expect(q.cancel("nope")).toBeNull();
  });

  it("a job past its last checkpoint finishes normally", async () => {
    const q = new JobQueue(new LogStore());
    let release!: () => void;
    const job = q.enqueue("activate", () => new Promise<void>((r) => (release = r)));
    expect(q.cancel(job.id)?.status).toBe("running");
    release();
    expect((await q.wait(job.id)).status).toBe("succeeded");
  });

  it("refuses more than the allowed number of waiting jobs", async () => {
    const q = new JobQueue(new LogStore());
    let release!: () => void;
    q.enqueue("sync", () => new Promise<void>((r) => (release = r)));
    for (let i = 0; i < MAX_PENDING; i++) q.enqueue("sync", async () => {});
    expect(() => q.enqueue("sync", async () => {})).toThrow(QueueFull);
    release();
    await q.idle();
    expect(q.enqueue("sync", async () => {}).status).toBeDefined();
    await q.idle();
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("runCommand", () => {
  it("kills a command that ignores SIGTERM", async () => {
    const abort = new AbortController();
    let pid = 0;
    const done = runCommand(["sh", "-c", "trap '' TERM; echo $$; while :; do sleep 0.05; done"], {
      cwd: "/",
      onLine: (_s, l) => (pid = Number(l)),
      signal: abort.signal,
      killAfterMs: 100,
    });
    await waitFor(() => pid > 0);
    abort.abort();
    expect((await done).exitCode).not.toBe(0);
    await waitFor(() => !alive(pid));
  });
});

// These spawn real child processes; allow for a busy machine.
describe("Agent jobs", { timeout: 20_000 }, () => {
  let env: TestEnv;
  afterEach(async () => env?.cleanup());

  const pbStarts = () => readFileSync(join(env.pb.preview.data, ".fake-pb-starts"), "utf8").trim().split("\n").length;

  it("boots: superuser, PocketBase, Caddy, then a sync that installs and starts Vite", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    // The sync job ends right after it starts Vite.
    await waitFor(async () => (await env.agent.status()).processes.every((p) => p.state === "running"));
    await waitFor(() => env.npmCalls().includes("dev src"));
    const status = await env.agent.status();
    expect(status.processes.map((p) => [p.name, p.state])).toEqual([
      ["pocketbase-preview", "running"],
      ["pocketbase-live", "running"],
      ["vite", "running"],
      ["caddy", "running"],
    ]);
    expect(status.lastJob).toMatchObject({ type: "sync", status: "succeeded", result: { installed: true } });
    expect(readFileSync(join(env.pb.preview.data, ".fake-superuser"), "utf8").trim()).toBe("admin@test.toolchest.local");
    expect(readFileSync(join(env.pb.live.data, ".fake-superuser"), "utf8").trim()).toBe("admin@test.toolchest.local");
    expect(env.npmCalls()).toEqual(["ci src", "dev src"]);
  });

  it("is ready when every wanted process runs and the backend answers", async () => {
    env = await makeEnv({ withSource: false, backoffMs: 1000 }); // Long enough to see the crash.
    const vite = async () => (await env.agent.status()).processes.find((p) => p.name === "vite");
    expect((await env.agent.status()).ready).toBe(false);
    await env.agent.boot();
    // Without code nobody wants Vite, so it does not count.
    await waitFor(async () => (await env.agent.status()).ready === true);
    expect(await vite()).toMatchObject({ wanted: false, state: "stopped" });

    writeSource(env.config.srcDir);
    await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    await waitFor(async () => (await env.agent.status()).ready === true);
    const running = (await vite())!;
    expect(running).toMatchObject({ wanted: true, state: "running" });
    process.kill(-running.pid!, "SIGKILL");
    await waitFor(async () => (await vite())?.state === "crashed");
    expect((await env.agent.status()).ready).toBe(false);
    await waitFor(async () => (await env.agent.status()).ready === true);

    await env.agent.backend.shutdown();
    expect((await env.agent.status()).ready).toBe(false);
  });

  it("boots with empty src: Vite stays stopped until the first sync", async () => {
    env = await makeEnv({ withSource: false });
    await env.agent.boot();
    expect((await env.agent.status()).processes.find((p) => p.name === "vite")?.state).toBe("stopped");
    writeSource(env.config.srcDir);
    const job = env.agent.enqueueSync(SHA_A);
    expect((await env.agent.jobs.wait(job.id)).status).toBe("succeeded");
    await waitFor(async () => (await env.agent.status()).processes.find((p) => p.name === "vite")?.state === "running");
    expect((await env.agent.status()).syncCommit).toBe(SHA_A);
  });

  it("sync installs only when the lockfile hash changes", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    // Let the first Vite log its start before a restart can kill it (matters under load).
    await waitFor(() => env.npmCalls().includes("dev src"));
    expect(env.npmCalls().filter((c) => c.startsWith("ci"))).toHaveLength(1);

    const same = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    expect(same.result).toMatchObject({ installed: false });
    expect(env.npmCalls().filter((c) => c.startsWith("ci"))).toHaveLength(1);

    writeFileSync(join(env.config.srcDir, "package-lock.json"), "lock-v2");
    const changed = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_B).id);
    expect(changed.result).toMatchObject({ installed: true });
    expect(env.npmCalls().filter((c) => c.startsWith("ci"))).toHaveLength(2);
    // Vite restarts after a dependency change.
    await waitFor(() => env.npmCalls().filter((c) => c.startsWith("dev")).length === 2).catch((err: Error) => {
      throw new Error(`${err.message}; npm calls: ${JSON.stringify(env.npmCalls())}; vite: ${JSON.stringify(env.agent.procs.vite.status())}`);
    });
  });

  it("a push that changes only the packages in package.json installs, other changes to it don't", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    const file = join(env.config.srcDir, "package.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const push = async (change: object) => {
      writeFileSync(file, JSON.stringify({ ...pkg, ...change }));
      return (await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id)).result;
    };
    expect(await push({ description: "New" })).toMatchObject({ installed: false });
    expect(await push({ dependencies: { "left-pad": "1.3.0" } })).toMatchObject({ installed: true });
    expect(await push({ dependencies: { "left-pad": "1.3.0" } })).toMatchObject({ installed: false });
  });

  it("a container that starts keeps packages from the same lockfile, also an older agent's", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    const marker = join(env.config.srcDir, "node_modules", ".tc-lock-hash");
    const [lock] = readFileSync(marker, "utf8").split(" ");
    writeFileSync(marker, lock!);
    const started = await env.agent.jobs.wait(env.agent.enqueueSync(null).id);
    expect(started.result).toMatchObject({ installed: false });
    const pushed = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    expect(pushed.result).toMatchObject({ installed: true });
  });

  it("sync reinstalls when node_modules disappears", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    const { rmSync } = await import("node:fs");
    rmSync(join(env.config.srcDir, "node_modules"), { recursive: true });
    const job = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    expect(job.result).toMatchObject({ installed: true });
  });

  it("a failed install fails the sync with the npm output", async () => {
    env = await makeEnv();
    writeFileSync(join(env.config.srcDir, "FAIL_INSTALL"), "");
    await env.agent.boot();
    await env.agent.jobs.idle();
    const last = (await env.agent.status()).lastJob;
    expect(last).toMatchObject({ type: "sync", status: "failed", exitCode: 1 });
    expect(last?.logTail.join("\n")).toContain("npm ERR! fake install failure");
  });

  it("sync restarts PocketBase only when migrations or hooks change", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    expect(pbStarts()).toBe(1);

    await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    expect(pbStarts()).toBe(1);

    mkdirSync(join(env.config.srcDir, "pb_migrations"));
    writeFileSync(join(env.config.srcDir, "pb_migrations", "1700000000_notes.js"), "migrate(() => {})");
    const job = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_B).id);
    expect(job.result).toMatchObject({ pocketbaseRestarted: true });
    expect(pbStarts()).toBe(2);
    expect(await migrationStatus(env.config.srcDir, env.pb.preview.data)).toEqual({
      applied: ["1700000000_notes.js"],
      pending: [],
    });

    mkdirSync(join(env.config.srcDir, "pb_hooks"));
    writeFileSync(join(env.config.srcDir, "pb_hooks", "main.pb.js"), "// hook");
    await env.agent.jobs.wait(env.agent.enqueueSync(SHA_C).id);
    expect(pbStarts()).toBe(3);
  });

  it("a broken migration fails the sync and reports it as pending", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    mkdirSync(join(env.config.srcDir, "pb_migrations"));
    writeFileSync(join(env.config.srcDir, "pb_migrations", "1700000001_bad.js"), "BROKEN");
    const job = await env.agent.jobs.wait(env.agent.enqueueSync(SHA_A).id);
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/did not become healthy/);
    expect((await migrationStatus(env.config.srcDir, env.pb.preview.data)).pending).toEqual(["1700000001_bad.js"]);
    expect(env.logs.query({ source: "pocketbase-preview" }).some((l) => /migration 1700000001_bad.js failed/.test(l.text))).toBe(
      true,
    );
  }, 15_000);

  describe("build, activate, prune", () => {
    const prepareBuild = (sha: string, opts: { fail?: boolean } = {}) => {
      const dir = join(env.config.buildDir, sha);
      cpSync(env.config.srcDir, dir, { recursive: true, filter: (p) => !p.includes("node_modules") });
      if (opts.fail) writeFileSync(join(dir, "FAIL_BUILD"), "");
    };
    const current = () => readlinkSync(join(env.config.liveDir, "current"));
    const served = () => readFileSync(join(env.config.liveDir, "current", "index.html"), "utf8");

    it("builds into a release and points current at it", async () => {
      env = await makeEnv();
      prepareBuild(SHA_A);
      const job = await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_A).id);
      expect(job).toMatchObject({ status: "succeeded", result: { commit: SHA_A, pruned: [] } });
      expect(current()).toBe(join("releases", SHA_A));
      expect(served()).toBe(`<h1>${SHA_A}</h1>`);
      expect((await env.agent.status()).liveCommit).toBe(SHA_A);
    });

    it("a failed build leaves current unchanged", async () => {
      env = await makeEnv();
      prepareBuild(SHA_A);
      await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_A).id);
      prepareBuild(SHA_B, { fail: true });
      const job = await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_B).id);
      expect(job).toMatchObject({ status: "failed", exitCode: 1, error: "npm run build failed (exit 1)" });
      expect(job.logTail.join("\n")).toContain("fake type error");
      expect(current()).toBe(join("releases", SHA_A));
      expect(existsSync(join(env.config.liveDir, "releases", SHA_B))).toBe(false);
    });

    it("cancelling a build stops its whole process tree and leaves live alone", async () => {
      env = await makeEnv();
      prepareBuild(SHA_A);
      await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_A).id);
      prepareBuild(SHA_B);
      writeFileSync(join(env.config.buildDir, SHA_B, "HANG_BUILD"), "");
      const job = env.agent.enqueueBuild(SHA_B);
      const pidFile = join(env.config.buildDir, SHA_B, "pids");
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes(" "));
      const pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
      expect(pids.every(alive)).toBe(true);

      env.agent.jobs.cancel(job.id);
      expect(await env.agent.jobs.wait(job.id)).toMatchObject({ status: "cancelled", error: "cancelled" });
      await waitFor(() => !pids.some(alive));
      expect(current()).toBe(join("releases", SHA_A));
      expect(existsSync(join(env.config.liveDir, "releases", SHA_B))).toBe(false);
    });

    it("builds without going live, then activates and prunes", async () => {
      env = await makeEnv();
      prepareBuild(SHA_A);
      prepareBuild(SHA_B);
      await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_A).id);
      const built = await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_B, 1, false).id);
      expect(built).toMatchObject({ status: "succeeded", result: { commit: SHA_B, pruned: [] } });
      expect(served()).toContain(SHA_A);

      const act = await env.agent.jobs.wait(env.agent.enqueueActivate(SHA_B, 1).id);
      expect(act).toMatchObject({ status: "succeeded", result: { commit: SHA_B, pruned: [SHA_A] } });
      expect(served()).toContain(SHA_B);
    });

    it("refuses to build a commit the manager did not check out", async () => {
      env = await makeEnv();
      const job = await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_C).id);
      expect(job.error).toMatch(/has no package.json/);
    });

    it("activate swaps current atomically and rejects unknown releases", async () => {
      env = await makeEnv();
      prepareBuild(SHA_A);
      prepareBuild(SHA_B);
      await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_A).id);
      await env.agent.jobs.wait(env.agent.enqueueBuild(SHA_B).id);
      expect(served()).toContain(SHA_B);
      const act = await env.agent.jobs.wait(env.agent.enqueueActivate(SHA_A).id);
      expect(act.status).toBe("succeeded");
      expect(served()).toContain(SHA_A);
      const bad = await env.agent.jobs.wait(env.agent.enqueueActivate(SHA_C).id);
      expect(bad.error).toMatch(/does not exist/);
      expect(served()).toContain(SHA_A);
    });

    it("keeps only the newest releases and reports what it pruned", async () => {
      env = await makeEnv();
      const shas = [SHA_A, SHA_B, SHA_C];
      for (const [i, sha] of shas.entries()) {
        prepareBuild(sha);
        await env.agent.jobs.wait(env.agent.enqueueBuild(sha).id);
        const t = new Date(Date.UTC(2026, 0, 1, 0, i));
        utimesSync(join(env.config.liveDir, "releases", sha), t, t);
      }
      const d = "d".repeat(40);
      prepareBuild(d);
      const job = await env.agent.jobs.wait(env.agent.enqueueBuild(d, 2).id);
      expect(job.result).toMatchObject({ commit: d, pruned: [SHA_B, SHA_A] });
      expect(existsSync(join(env.config.liveDir, "releases", SHA_A))).toBe(false);
      expect(existsSync(join(env.config.liveDir, "releases", SHA_C))).toBe(true);
    });
  });

  it("backs up and restores through PocketBase", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    const backup = await env.agent.jobs.wait(env.agent.enqueueBackup("promote").id);
    expect(backup.status).toBe("succeeded");
    const name = backup.result?.name as string;
    expect(name).toMatch(/^promote-\d{8}-\d{6}-\d{3}\.zip$/);
    expect((await env.agent.backend.listBackups()).map((b) => b.key)).toContain(name);

    const restore = await env.agent.jobs.wait(env.agent.enqueueRestore(name).id);
    expect(restore.status).toBe("succeeded");
    expect(readFileSync(join(env.pb.live.data, ".fake-pb-restores"), "utf8").trim()).toBe(name);
  });

  it("a restore that PocketBase accepts but never carries out fails", async () => {
    env = await makeEnv();
    await env.agent.boot();
    await env.agent.jobs.idle();
    writeFileSync(join(env.pb.live.data, "backups", "bad.zip"), "junk");
    const restore = await env.agent.jobs.wait(env.agent.enqueueRestore("bad.zip").id);
    expect(restore).toMatchObject({ status: "failed" });
    expect(restore.error).toMatch(/did not restart within 5000 ms.*may be damaged/);
  });
});
