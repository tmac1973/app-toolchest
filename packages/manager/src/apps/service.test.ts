import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCreate } from "../jobs/operations.js";
import type { ContainerRuntime } from "../runtime/types.js";
import type { CaddyAdmin } from "../routing/caddy.js";
import { PushHandler } from "../git/post-receive.js";
import { insertAppRow, makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import type { AgentClient } from "./agent-client.js";
import { appPaths } from "./paths.js";
import { reconcile } from "./reconcile.js";
import { AppService } from "./service.js";

let root: string;
let deps: TestDeps;
let apps: AppService;
let calls: string[];
/** What happens when the container starts. */
let onStart: () => Promise<void>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-svc-"));
  deps = makeDeps({ TC_DATA_DIR: join(root, "data") });
  calls = [];
  onStart = () => Promise.resolve();
  const runtime = {
    imageExists: () => Promise.resolve(true),
    inspect: () => Promise.resolve(null),
    createContainer: () => Promise.resolve(),
    start: () => onStart(),
    remove: (name: string) => (calls.push(`remove ${name}`), Promise.resolve()),
  } as unknown as ContainerRuntime;
  const caddy = {
    upsertAppRoutes: () => Promise.resolve(),
    removeAppRoutes: () => Promise.resolve(),
    syncAll: () => Promise.resolve(),
  } as unknown as CaddyAdmin;
  apps = new AppService({ ...deps, runtime, caddy });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const create = (name: string) => startCreate({ ...deps, apps }, { actor: "client:c", clientId: "c" }, name);
const expectGone = (name: string) => {
  expect(apps.get(name)).toBeNull();
  expect(deps.repos.exists(name)).toBe(false);
  expect(existsSync(appPaths(deps.config.dataDir, name).root)).toBe(false);
};

describe("creating apps", () => {
  it("gives simultaneous creates different ports", async () => {
    const views = await Promise.all(["one", "two", "three"].map((n) => apps.reserve(n, "test")));
    const ports = views.flatMap((v) => [v.ports.preview, v.ports.live, v.ports.agent]);
    expect(new Set(ports).size).toBe(9);
  });

  it("a failed create removes everything and keeps the reason in the job", async () => {
    onStart = () => Promise.reject(new Error("no space left on device"));
    const job = await deps.jobs.wait((await create("broken")).id, 10_000);
    expect(job).toMatchObject({ status: "failed", step: "container", clientId: "c" });
    expect(job?.error).toContain("no space left");
    expectGone("broken");
    // The name can be used again.
    expect((await apps.reserve("broken", "test")).status).toBe("creating");
  });

  it("a cancelled create removes everything", async () => {
    // The container starts, but no agent ever answers.
    const { id } = await create("slow");
    await expect.poll(() => deps.jobs.get(id)?.step, { timeout: 10_000 }).toBe("dependencies and first start");
    deps.jobs.cancel(id);
    expect(await deps.jobs.wait(id, 10_000)).toMatchObject({ status: "cancelled" });
    expectGone("slow");
  }, 30_000);

  it("an app that was being created when the manager stopped is removed at the next start", async () => {
    await apps.reserve("half", "test");
    const runtime = { inspect: () => Promise.resolve(null) } as unknown as ContainerRuntime;
    const report = await reconcile(apps, runtime, { syncAll: () => Promise.resolve() } as unknown as CaddyAdmin, undefined, () => {});
    expect(report.routesSynced).toBe(true);
    expect(calls).toContain("remove tc-app-half");
    expectGone("half");
  });

  it("refuses to delete an app while it is being created", async () => {
    await apps.reserve("busy", "test");
    await expect(apps.delete("busy", "test")).rejects.toMatchObject({ status: 409 });
  });
});

describe("push sync", () => {
  it("asks the agent again when it does not answer at first", async () => {
    insertAppRow(deps, "pushed", "running");
    let attempts = 0;
    const agent = { sync: () => (++attempts < 3 ? Promise.reject(new Error("starting")) : Promise.resolve("job-1")) };
    deps.apps.agent = () => agent as unknown as AgentClient;
    const repos = { resolve: () => Promise.resolve("f".repeat(40)), checkout: () => Promise.resolve() };
    const pushes = new PushHandler({
      db: deps.db,
      dataDir: deps.config.dataDir,
      apps: deps.apps,
      repos: repos as unknown as TestDeps["repos"],
      syncRetryMs: [1, 1, 1],
    });
    await pushes.handle("pushed");
    expect(attempts).toBe(3);
    const { auditLog } = await import("../db/schema.js");
    const actions = deps.db.select().from(auditLog).all().map((r) => r.action);
    expect(actions).toEqual(["git.push"]);
  });
});
