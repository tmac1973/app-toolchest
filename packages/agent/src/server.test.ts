import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isFinished, Job, JobAccepted, LogsResponse, MigrationsResponse, StatusResponse } from "@toolchest/shared/agent-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEnv, SHA_A, TOKEN, type TestEnv } from "./env.test-helper.js";
import { MAX_PENDING } from "./jobs.js";
import { createAgentServer } from "./server.js";

let env: TestEnv;
let server: Server;
let base: string;

beforeAll(async () => {
  env = await makeEnv();
  mkdirSync(join(env.config.srcDir, "pb_migrations"));
  writeFileSync(join(env.config.srcDir, "pb_migrations", "1700000000_notes.js"), "migrate(() => {})");
  server = createAgentServer(env.agent);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await env.agent.boot();
  await env.agent.jobs.idle();
}, 15_000);

afterAll(async () => {
  server.close();
  await env.cleanup();
});

function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
}

async function waitJob(jobId: string) {
  for (;;) {
    const job = Job.parse(await (await call("GET", `/jobs/${jobId}`)).json());
    if (isFinished(job.status)) return job;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("auth", () => {
  it("rejects a missing or wrong token", async () => {
    expect((await call("GET", "/status", undefined, null)).status).toBe(401);
    expect((await call("GET", "/status", undefined, "x".repeat(40))).status).toBe(401);
    expect((await call("GET", "/status", undefined, TOKEN.slice(1))).status).toBe(401);
  });
});

describe("validation", () => {
  it("rejects bad bodies with 400 and a reason", async () => {
    const res = await call("POST", "/sync", { commit: "not-a-sha" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/commit: expected a full git commit sha/);
    expect((await call("POST", "/restart", { process: "postgres" })).status).toBe(400);
    expect((await call("POST", "/restore", { name: "../etc/passwd" })).status).toBe(400);
    expect((await call("POST", "/sync", "{not json")).status).toBe(400);
    expect((await call("GET", "/pb/records?collection=bad name")).status).toBe(400);
  });

  it("404s unknown routes and jobs", async () => {
    expect((await call("GET", "/nope")).status).toBe(404);
    expect((await call("GET", "/jobs/00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });
});

describe("routes", () => {
  it("GET /status matches the shared schema", async () => {
    const res = await call("GET", "/status");
    expect(res.status).toBe(200);
    const status = StatusResponse.parse(await res.json());
    expect(status.processes.every((p) => p.state === "running")).toBe(true);
    expect(status.features).toEqual(["cancel", "build-only", "split-data"]);
  });

  it("POST /sync returns a job id that completes", async () => {
    const res = await call("POST", "/sync", { commit: SHA_A });
    expect(res.status).toBe(202);
    const { jobId } = JobAccepted.parse(await res.json());
    const job = await waitJob(jobId);
    expect(job).toMatchObject({ type: "sync", status: "succeeded" });
    expect(StatusResponse.parse(await (await call("GET", "/status")).json()).syncCommit).toBe(SHA_A);
  });

  it("POST /jobs/:id/cancel cancels a job; a full queue answers 429", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const blocker = env.agent.jobs.enqueue("sync", () => gate);
    const waiting = Array.from({ length: MAX_PENDING }, () => env.agent.jobs.enqueue("sync", async () => {}));

    const refused = await call("POST", "/sync", { commit: SHA_A });
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toMatch(/too many jobs/);

    const res = await call("POST", `/jobs/${waiting[0]!.id}/cancel`);
    expect(res.status).toBe(200);
    expect(Job.parse(await res.json())).toMatchObject({ status: "cancelled" });
    expect((await call("POST", "/jobs/00000000-0000-0000-0000-000000000000/cancel")).status).toBe(404);

    release();
    await env.agent.jobs.idle();
    const done = Job.parse(await (await call("POST", `/jobs/${blocker.id}/cancel`)).json());
    expect(done.status).toBe("succeeded");
  });

  it("GET /logs filters by source and tail", async () => {
    const res = await call("GET", "/logs?source=pocketbase-preview&tail=2");
    const { lines } = LogsResponse.parse(await res.json());
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines.every((l) => l.source === "pocketbase-preview")).toBe(true);
  });

  it("POST /restart restarts a process", async () => {
    const before = StatusResponse.parse(await (await call("GET", "/status")).json());
    const caddyPid = before.processes.find((p) => p.name === "caddy")!.pid;
    const res = await call("POST", "/restart", { process: "caddy" });
    expect(res.status).toBe(200);
    const after = StatusResponse.parse(await res.json());
    expect(after.processes.find((p) => p.name === "caddy")!.pid).not.toBe(caddyPid);
  });

  it("backup, list and restore", async () => {
    const { jobId } = JobAccepted.parse(await (await call("POST", "/backup", { reason: "manual" })).json());
    const job = await waitJob(jobId);
    expect(job.status).toBe("succeeded");
    const { backups } = (await (await call("GET", "/backups")).json()) as { backups: { key: string }[] };
    expect(backups.map((b) => b.key)).toContain(job.result?.name);
    const restore = JobAccepted.parse(
      await (await call("POST", "/restore", { name: job.result?.name })).json(),
    );
    expect((await waitJob(restore.jobId)).status).toBe("succeeded");
  });

  it("proxies PocketBase collections and records, and reports migrations", async () => {
    const cols = (await (await call("GET", "/pb/collections")).json()) as { items: { name: string }[] };
    expect(cols.items.map((c) => c.name)).toEqual(["notes"]);
    const recs = (await (await call("GET", "/pb/records?collection=notes&filter=a%3D1&sort=-created&page=2")).json()) as {
      page: number;
      filter: string;
      sort: string;
    };
    expect(recs).toMatchObject({ page: 2, filter: "a=1", sort: "-created" });
    const mig = MigrationsResponse.parse(await (await call("GET", "/pb/migrations")).json());
    expect(mig).toEqual({ applied: ["1700000000_notes.js"], pending: [] });
  });

  it("reads preview data by default and live data on request", async () => {
    // Nothing is promoted, so live has no migrations yet.
    expect(await (await call("GET", "/pb/collections?target=live")).json()).toEqual({ items: [] });
    expect(await (await call("GET", "/pb/migrations?target=live")).json()).toEqual({ applied: [], pending: [] });
    expect((await call("GET", "/pb/collections?target=other")).status).toBe(400);
  });
});
