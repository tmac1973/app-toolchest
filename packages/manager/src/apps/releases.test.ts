import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { agentApi } from "@toolchest/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apps, auditLog, backups as backupsTable } from "../db/schema.js";
import { gitEnv } from "../git/git.js";
import { makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import { BackupService } from "./backups.js";
import { AppLocks } from "./locks.js";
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

  async build(commit: string, keep?: number): Promise<string> {
    this.calls.push(`build:${commit.slice(0, 7)}:${keep}`);
    const start = Date.now();
    if (this.buildDelayMs) await new Promise((r) => setTimeout(r, this.buildDelayMs));
    this.buildWindows.push([start, Date.now()]);
    const fail = this.buildFailsFor.has(commit);
    const pruned = this.pruneNext;
    this.pruneNext = [];
    return this.job("build", !fail, {
      result: fail ? null : { commit, pruned },
      logTail: fail ? ["src/main.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."] : [],
      error: fail ? "npm run build failed (exit 2)" : null,
    });
  }

  activate(commit: string): Promise<string> {
    this.calls.push(`activate:${commit.slice(0, 7)}`);
    const missing = this.missingReleases.has(commit);
    return Promise.resolve(
      this.job("activate", !missing, { error: missing ? `release ${commit} does not exist (it may have been pruned)` : null }),
    );
  }

  waitJob(id: string): Promise<agentApi.Job> {
    return Promise.resolve(this.jobs.get(id)!);
  }

  backups(): Promise<agentApi.BackupsResponse> {
    return Promise.resolve({
      backups: [...this.jobs.values()]
        .filter((j) => j.type === "backup" && j.status === "succeeded")
        .map((j) => ({ key: String(j.result?.name), size: 10, modified: "2026-01-01 00:00:00.000Z" })),
    });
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
    locks: new AppLocks(),
    agentFor: () => agent,
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("promote", () => {
  it("backs up, builds, then marks the commit live and records the backup", async () => {
    const result = await releases.promote(APP, "test");
    expect(result.ok).toBe(true);
    expect(agent.calls).toEqual(["backup:promote", `build:${commits[0]!.slice(0, 7)}:5`]);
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
    agent.build = (commit, keep) => {
      seen.push(existsSync(join(appPaths(deps.config.dataDir, APP).build, commit, "package.json")));
      return origBuild(commit, keep);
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
    addCommit("a");
    const p1 = releases.promote(APP, "test");
    const p2 = releases.promote(APP, "test");
    await p1;
    // The second runs after the first finished, so it sees the commit already live.
    await expect(p2).rejects.toThrow(/already live/);
    agent.buildWindows.length = 0;
    const b = addCommit("b");
    const c = addCommit("c");
    const p3 = releases.promote(APP, "test", b);
    const p4 = releases.promote(APP, "test", c);
    await Promise.all([p3, p4]);
    const [w1, w2] = agent.buildWindows as [[number, number], [number, number]];
    expect(w2[0]).toBeGreaterThanOrEqual(w1[1]);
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
    const svc = new BackupService({ db: deps.db, apps: deps.apps, locks: new AppLocks(), agentFor: () => agent });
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
    const svc = new BackupService({ db: deps.db, apps: deps.apps, locks: new AppLocks(), agentFor: () => agent });
    await releases.promote(APP, "test");
    deps.apps.setStatus(APP, "stopped", null);
    const { backups: list, live } = await svc.list(APP);
    expect(live).toBe(false);
    expect(list.map((b) => b.name)).toEqual(["promote-1.zip"]);
    await expect(svc.create(APP, "admin")).rejects.toThrow(/start it first/);
  });
});
