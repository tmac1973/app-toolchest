import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { agentApi } from "@toolchest/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apps, auditLog, backups as backupsTable, promotions } from "../db/schema.js";
import { gitEnv } from "../git/git.js";
import { makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import { startPromote } from "../jobs/operations.js";
import type { JobContext } from "../jobs/types.js";
import { AgentError } from "./agent-client.js";
import { BackupService } from "./backups.js";
import { appPaths } from "./paths.js";
import { ReleaseService, type ReleaseAgent } from "./releases.js";

const APP = "rel";

/** Scripted stand-in for the in-container agent. */
class FakeAgent implements ReleaseAgent {
  jobs = new Map<string, agentApi.Job>();
  calls: string[] = [];
  buildWindows: [number, number][] = [];
  backupFails = false;
  buildFailsFor = new Set<string>();
  pruneNext: string[] = [];
  missingReleases = new Set<string>();
  buildDelayMs = 0;
  seq = 0;
  /** What the agent serves live, and what it supports: `[]` is an agent from before cancel. */
  live: string | null = null;
  features: string[] = ["cancel", "build-only"];
  /** Builds and activations stay running until cancelled (or forever, on an old agent). */
  hang = new Set<"build" | "activate">();
  /** Runs when a hanging job is cancelled, just before it ends. */
  onCancel: () => void = () => {};

  private job(type: agentApi.JobType, ok: boolean, extra: Partial<agentApi.Job> = {}): string {
    const id = `00000000-0000-0000-0000-${String(++this.seq).padStart(12, "0")}`;
    this.jobs.set(id, {
      id,
      type,
      status: ok ? "succeeded" : "failed",
      exitCode: ok ? 0 : 1,
      error: ok ? null : `${type} failed`,
      logTail: [],
      result: null,
      queuedAt: 0,
      startedAt: 0,
      finishedAt: 0,
      ...extra,
    });
    return id;
  }

  backup(reason: "promote" | "manual"): Promise<string> {
    this.calls.push(`backup:${reason}`);
    return Promise.resolve(
      this.job("backup", !this.backupFails, {
        result: this.backupFails ? null : { name: `${reason}-${this.seq + 1}.zip` },
      }),
    );
  }

  async build(commit: string, keep?: number, activate = true): Promise<string> {
    this.calls.push(`build:${commit.slice(0, 7)}${activate ? `:${keep}` : ""}`);
    if (this.hang.has("build")) return this.job("build", true, { status: "running", finishedAt: null });
    const start = Date.now();
    if (this.buildDelayMs) await new Promise((r) => setTimeout(r, this.buildDelayMs));
    this.buildWindows.push([start, Date.now()]);
    const fail = this.buildFailsFor.has(commit);
    const pruned = activate ? this.pruneNext : [];
    if (activate) this.pruneNext = [];
    if (activate && !fail) this.live = commit;
    return this.job("build", !fail, {
      result: fail ? null : { commit, pruned },
      logTail: fail ? ["src/main.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."] : [],
      error: fail ? "npm run build failed (exit 2)" : null,
    });
  }

  activate(commit: string, _mode: agentApi.ActivateMode, keep?: number): Promise<string> {
    this.calls.push(`activate:${commit.slice(0, 7)}${keep ? `:${keep}` : ""}`);
    if (this.hang.has("activate")) return Promise.resolve(this.job("activate", true, { status: "running", finishedAt: null }));
    const missing = this.missingReleases.has(commit);
    if (!missing) this.live = commit;
    const pruned = keep ? this.pruneNext : [];
    if (keep) this.pruneNext = [];
    return Promise.resolve(
      this.job("activate", !missing, { result: { commit, pruned }, error: missing ? `release ${commit} does not exist (it may have been pruned)` : null }),
    );
  }

  async waitJob(id: string, timeoutMs = 1000, signal?: AbortSignal): Promise<agentApi.Job> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const job = this.jobs.get(id);
      if (!job) throw new AgentError(404, "unknown job");
      if (job.status !== "running") return job;
      if (Date.now() >= deadline) throw new AgentError(408, "timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  cancelJob(id: string): Promise<agentApi.Job> {
    this.calls.push("cancel");
    const job = this.jobs.get(id)!;
    this.onCancel();
    if (job.status === "running") Object.assign(job, { status: "cancelled", error: "cancelled" });
    return Promise.resolve(job);
  }

  status(): Promise<agentApi.StatusResponse> {
    const currentJob = [...this.jobs.values()].find((j) => j.status === "running") ?? null;
    return Promise.resolve({
      processes: [],
      currentJob,
      lastJob: null,
      syncCommit: null,
      liveCommit: this.live,
      features: this.features,
    });
  }

  backups(): Promise<agentApi.BackupsResponse> {
    return Promise.resolve({
      backups: [...this.jobs.values()]
        .filter((j) => j.type === "backup" && j.status === "succeeded")
        .map((j) => ({ key: String(j.result?.name), size: 10, modified: "2026-01-01 00:00:00.000Z" })),
    });
  }

  copyData(): Promise<string> {
    this.calls.push("copy-data");
    return Promise.resolve(this.job("copy-data", true));
  }

  restore(name: string): Promise<string> {
    this.calls.push(`restore:${name}`);
    return Promise.resolve(this.job("restore", true));
  }
}

let root: string;
let deps: TestDeps;
let agent: FakeAgent;
let releases: ReleaseService;
const commits: string[] = [];

function addCommit(message: string): string {
  const work = mkdtempSync(join(root, "w-"));
  const env = gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
  const g = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  g("clone", "--quiet", deps.repos.path(APP), ".");
  writeFileSync(join(work, `${message}.txt`), message);
  g("add", "--all");
  g("commit", "--quiet", "-m", message);
  g("push", "--quiet", "origin", "main");
  return g("rev-parse", "HEAD");
}

const liveCommit = () => deps.apps.get(APP)?.liveCommit ?? null;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-releases-"));
  deps = makeDeps({ TC_DATA_DIR: join(root, "data") });
  deps.db
    .insert(apps)
    .values({
      name: APP,
      status: "running",
      template: "web-pocketbase",
      templateVersion: "1.0.0",
      previewPort: 1,
      livePort: 2,
      agentPort: 3,
      agentTokenHash: "h",
      agentTokenEnc: "e",
      pbSuperuserEmail: "a@b.c",
      pbSuperuserPasswordEnc: "e",
    })
    .run();
  const starter = join(root, "starter");
  mkdirSync(starter);
  writeFileSync(join(starter, "package.json"), "{}");
  commits.length = 0;
  commits.push(await deps.repos.init(APP, starter, "start"));
  agent = new FakeAgent();
  releases = new ReleaseService({
    db: deps.db,
    dataDir: deps.config.dataDir,
    repos: deps.repos,
    apps: deps.apps,
    agentFor: () => agent,
    buildTimeoutMs: 300,
    stopTimeoutMs: 100,
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("promote", () => {
  it("backs up, builds, then marks the commit live and records the backup", async () => {
    const result = await releases.promote(APP, "test");
    expect(result.ok).toBe(true);
    expect(agent.calls).toEqual(["backup:promote", `build:${commits[0]!.slice(0, 7)}`, `activate:${commits[0]!.slice(0, 7)}:5`]);
    expect(liveCommit()).toBe(commits[0]);
    expect(result.promotion).toMatchObject({ status: "live", commit: commits[0], backupName: "promote-1.zip" });
    expect(deps.db.select().from(backupsTable).all()).toEqual([
      expect.objectContaining({ appName: APP, fileName: "promote-1.zip", reason: "promote" }),
    ]);
    // The build checkout is removed afterwards.
    expect(existsSync(join(appPaths(deps.config.dataDir, APP).build, commits[0]!))).toBe(false);
  });

  it("checks the commit out into build/<sha> for the agent", async () => {
    const seen: boolean[] = [];
    const origBuild = agent.build.bind(agent);
    agent.build = (commit, keep, activate) => {
      seen.push(existsSync(join(appPaths(deps.config.dataDir, APP).build, commit, "package.json")));
      return origBuild(commit, keep, activate);
    };
    await releases.promote(APP, "test");
    expect(seen).toEqual([true]);
  });

  it("a failed backup aborts before building", async () => {
    agent.backupFails = true;
    const result = await releases.promote(APP, "test");
    expect(result).toMatchObject({ ok: false, failedAt: "backup", promotion: { status: "failed" } });
    expect(agent.calls).toEqual(["backup:promote"]);
    expect(liveCommit()).toBeNull();
  });

  it("an app without a backend is built without a backup", async () => {
    deps.db.update(apps).set({ template: "static" }).run();
    const plain = new ReleaseService({ db: deps.db, dataDir: deps.config.dataDir, repos: deps.repos, apps: deps.apps, agentFor: () => agent });
    expect(await plain.promote(APP, "test")).toMatchObject({ ok: true, promotion: { status: "live", backupName: null } });
    expect(agent.calls.map((c) => c.split(":")[0])).toEqual(["build", "activate"]);
  });

  it("a failed build keeps the previous live commit and stores the log", async () => {
    await releases.promote(APP, "test");
    const bad = addCommit("broken");
    agent.buildFailsFor.add(bad);
    const result = await releases.promote(APP, "test");
    expect(result).toMatchObject({ ok: false, failedAt: "build", error: "npm run build failed (exit 2)" });
    expect(result.promotion.logTail).toContain("error TS2322");
    expect(liveCommit()).toBe(commits[0]);
    expect(releases.list(APP).map((p) => p.status)).toEqual(["failed", "live"]);
  });

  it("success supersedes the previous live promotion", async () => {
    await releases.promote(APP, "test");
    const next = addCommit("second");
    await releases.promote(APP, "test");
    expect(liveCommit()).toBe(next);
    expect(releases.list(APP).map((p) => [p.commit, p.status])).toEqual([
      [next, "live"],
      [commits[0], "superseded"],
    ]);
  });

  it("marks promotions of pruned releases as expired", async () => {
    await releases.promote(APP, "test");
    addCommit("second");
    agent.pruneNext = [commits[0]!];
    await releases.promote(APP, "test");
    expect(releases.list(APP).map((p) => p.status)).toEqual(["live", "expired"]);
  });

  it("refuses unknown refs, the commit that is already live, and stopped apps", async () => {
    await expect(releases.promote(APP, "test", "nope")).rejects.toMatchObject({ status: 400 });
    await releases.promote(APP, "test");
    await expect(releases.promote(APP, "test")).rejects.toThrow(/already live/);
    deps.apps.setStatus(APP, "stopped", null);
    addCommit("x");
    await expect(releases.promote(APP, "test")).rejects.toThrow(/start it first/);
  });

  it("runs concurrent promotes one at a time", async () => {
    agent.buildDelayMs = 100;
    const d = { ...deps, releases };
    const b = addCommit("b");
    const c = addCommit("c");
    const jobs = [await startPromote(d, { actor: "test" }, APP, b), await startPromote(d, { actor: "test" }, APP, c)];
    const ended = await Promise.all(jobs.map((j) => deps.jobs.wait(j.job.id, 5000)));
    expect(ended.map((j) => j?.status)).toEqual(["succeeded", "succeeded"]);
    const [w1, w2] = agent.buildWindows as [[number, number], [number, number]];
    expect(w2[0]).toBeGreaterThanOrEqual(w1[1]);
    expect(liveCommit()).toBe(c);
  });

  it("a waiting promote keeps the commit it was asked for, whatever is pushed meanwhile", async () => {
    const d = { ...deps, releases };
    const { job, commit } = await startPromote(d, { actor: "test" }, APP);
    addCommit("later");
    expect((await deps.jobs.wait(job.id, 5000))?.status).toBe("succeeded");
    expect(liveCommit()).toBe(commit);
  });

  it("audits promotes and failures", async () => {
    await releases.promote(APP, "admin");
    agent.backupFails = true;
    addCommit("x");
    await releases.promote(APP, "admin");
    const actions = deps.db.select().from(auditLog).all().map((r) => r.action);
    expect(actions).toEqual(["app.promote", "app.promote_failed"]);
  });
});

describe("stopping a promote", () => {
  /** A job context that is cancelled as soon as the promote reaches `step`. */
  function cancelAt(step: string): JobContext {
    const abort = new AbortController();
    return { signal: abort.signal, note: () => {}, step: (s) => void (s === step && setTimeout(() => abort.abort(), 20)) };
  }
  const noneBuilding = () => expect(releases.list(APP).some((p) => p.status === "building")).toBe(false);

  it("cancel during the build stops the agent's job and leaves live alone", async () => {
    agent.hang.add("build");
    const r = await releases.promote(APP, "test", "main", cancelAt("build"));
    expect(r).toMatchObject({ ok: false, failedAt: "build", error: "Cancelled.", promotion: { status: "cancelled" } });
    expect(agent.calls.at(-1)).toBe("cancel");
    expect(liveCommit()).toBeNull();
    expect(existsSync(join(appPaths(deps.config.dataDir, APP).build, commits[0]!))).toBe(false);
  });

  it("says the same when the cancel comes before the agent has the build", async () => {
    agent.hang.add("build");
    const abort = new AbortController();
    const r = await releases.promote(APP, "test", "main", {
      signal: abort.signal,
      note: () => {},
      step: (s) => void (s === "build" && abort.abort()),
    });
    expect(r).toMatchObject({ ok: false, failedAt: "build", error: "Cancelled.", promotion: { status: "cancelled" } });
    expect(liveCommit()).toBeNull();
  });

  it("an activation that finishes just before the cancel is recorded as live", async () => {
    agent.hang.add("activate");
    agent.onCancel = () => {
      agent.live = commits[0]!;
      for (const j of agent.jobs.values()) if (j.status === "running") j.status = "succeeded";
    };
    const r = await releases.promote(APP, "test", "main", cancelAt("activate"));
    expect(r).toMatchObject({ ok: true, promotion: { status: "live" } });
    expect(liveCommit()).toBe(commits[0]);
  });

  it("a build that takes too long is stopped", async () => {
    agent.hang.add("build");
    const r = await releases.promote(APP, "test");
    expect(r).toMatchObject({ ok: false, failedAt: "build", promotion: { status: "failed" } });
    expect(r.error).toMatch(/did not finish within/);
    noneBuilding();
  });

  it("older agent: loses its build directory, and the container is restarted if that is not enough", async () => {
    agent.features = [];
    agent.hang.add("build");
    let bounced = 0;
    deps.apps.bounce = () => {
      expect(existsSync(join(appPaths(deps.config.dataDir, APP).build, commits[0]!))).toBe(false);
      bounced++;
      agent.jobs.clear();
      return Promise.resolve();
    };
    const r = await releases.promote(APP, "test", "main", cancelAt("build"));
    expect(r).toMatchObject({ ok: false, promotion: { status: "cancelled" } });
    expect(bounced).toBe(1);
    expect(agent.calls).not.toContain("cancel");
  });

  it("older agent: a build that finishes late is recorded as live, because it is", async () => {
    agent.features = [];
    agent.hang.add("build");
    deps.apps.bounce = () => Promise.reject(new Error("must not restart"));
    const run = releases.promote(APP, "test", "main", cancelAt("build"));
    setTimeout(() => {
      agent.live = commits[0]!;
      for (const j of agent.jobs.values()) if (j.status === "running") j.status = "succeeded";
    }, 70);
    expect(await run).toMatchObject({ ok: true, promotion: { status: "live" } });
    expect(liveCommit()).toBe(commits[0]);
  });

  it("older agent: promotes with one build call", async () => {
    agent.features = [];
    expect((await releases.promote(APP, "test")).ok).toBe(true);
    expect(agent.calls).toEqual(["backup:promote", `build:${commits[0]!.slice(0, 7)}:5`]);
  });

  it("an agent that stops answering fails the promotion instead of leaving it building", async () => {
    agent.build = () => Promise.reject(new AgentError(0, "not reachable"));
    expect(await releases.promote(APP, "test")).toMatchObject({ ok: false, error: "not reachable" });
    noneBuilding();
  });

  it.each([
    ["nothing went live", null, "failed"],
    ["live had switched", "commit", "live"],
  ])("after a manager restart, when %s", async (_what, live, expected) => {
    deps.db.insert(promotions).values({ appName: APP, commit: commits[0]!, status: "building" }).run();
    agent.live = live && commits[0]!;
    const found = releases.interrupted();
    expect(found).toHaveLength(1);
    await releases.settle(found[0]!);
    expect(releases.list(APP)[0]?.status).toBe(expected);
    expect(liveCommit()).toBe(agent.live);
  });
});

describe("rollback", () => {
  it("goes back to the newest earlier build and can toggle forward again", async () => {
    await releases.promote(APP, "test");
    const second = addCommit("second");
    await releases.promote(APP, "test");
    const third = addCommit("third");
    await releases.promote(APP, "test");

    const back = await releases.rollback(APP, "test");
    expect(back.commit).toBe(second);
    expect(liveCommit()).toBe(second);
    expect(agent.calls.at(-1)).toBe(`activate:${second.slice(0, 7)}`);

    // The newest superseded that is not live now is `third`.
    await releases.rollback(APP, "test");
    expect(liveCommit()).toBe(third);
  });

  it("rolls back to a chosen promotion", async () => {
    const first = (await releases.promote(APP, "test")).promotion;
    addCommit("2");
    await releases.promote(APP, "test");
    addCommit("3");
    await releases.promote(APP, "test");
    await releases.rollback(APP, "test", first.id);
    expect(liveCommit()).toBe(commits[0]);
  });

  it("refuses expired, failed and missing targets", async () => {
    await expect(releases.rollback(APP, "test")).rejects.toThrow(/no earlier promoted build/);
    await releases.promote(APP, "test");
    addCommit("2");
    agent.pruneNext = [commits[0]!];
    await releases.promote(APP, "test");
    const expired = releases.list(APP).find((p) => p.status === "expired")!;
    await expect(releases.rollback(APP, "test", expired.id)).rejects.toThrow(/pruned/);
    await expect(releases.rollback(APP, "test", 9999)).rejects.toMatchObject({ status: 404 });
  });

  it("marks a promotion expired when its release is gone on disk", async () => {
    await releases.promote(APP, "test");
    addCommit("2");
    await releases.promote(APP, "test");
    agent.missingReleases.add(commits[0]!);
    await expect(releases.rollback(APP, "test")).rejects.toThrow(/does not exist/);
    expect(releases.list(APP).at(-1)?.status).toBe("expired");
  });
});

describe("backups", () => {
  it("creates, lists (merged with records) and restores", async () => {
    const svc = new BackupService({ db: deps.db, apps: deps.apps, agentFor: () => agent });
    deps.apps.waitHealthy = () => Promise.resolve({} as agentApi.StatusResponse);
    await releases.promote(APP, "test");
    const manual = await svc.create(APP, "admin");
    const { backups: list, live } = await svc.list(APP);
    expect(live).toBe(true);
    expect(list.map((b) => [b.name, b.reason])).toEqual(
      expect.arrayContaining([
        ["promote-1.zip", "promote"],
        [manual.name, "manual"],
      ]),
    );
    await svc.restore(APP, manual.name, "admin");
    expect(agent.calls).toContain(`restore:${manual.name}`);
    await expect(svc.restore(APP, "nope.zip", "admin")).rejects.toMatchObject({ status: 404 });
  });

  it("lists only records when the app is stopped", async () => {
    const svc = new BackupService({ db: deps.db, apps: deps.apps, agentFor: () => agent });
    await releases.promote(APP, "test");
    deps.apps.setStatus(APP, "stopped", null);
    const { backups: list, live } = await svc.list(APP);
    expect(live).toBe(false);
    expect(list.map((b) => b.name)).toEqual(["promote-1.zip"]);
    await expect(svc.create(APP, "admin")).rejects.toThrow(/start it first/);
  });
});
