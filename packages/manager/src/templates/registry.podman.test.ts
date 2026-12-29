import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFinished, Job, JobAccepted, MigrationsResponse, StatusResponse } from "@toolchest/shared/agent-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { createRuntime } from "../runtime/index.js";
import { ensureImage, TemplateRegistry, type Template } from "./registry.js";

const runtime = createRuntime(loadConfig({ env: process.env, configFile: "/nonexistent.toml" }));
const NAME = `tc-test-${process.pid}-template`;
const TOKEN = "k".repeat(48);
const SHA = "1".repeat(40);

let template: Template;
let root: string;
const ports = { preview: 0, live: 0, agent: 0 };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const reason = lastErr instanceof Error ? `: ${lastErr.message}` : "";
  throw new Error(`timed out waiting for ${what}${reason}`);
}

const agent = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${ports.agent}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers },
  });

async function runJob(path: string, body: unknown): Promise<Job> {
  const { jobId } = JobAccepted.parse(await (await agent(path, { method: "POST", body: JSON.stringify(body) })).json());
  return waitFor(
    `job ${path}`,
    async () => {
      const job = Job.parse(await (await agent(`/jobs/${jobId}`)).json());
      return isFinished(job.status) ? job : undefined;
    },
    180_000,
  );
}

async function containerLogs(): Promise<string> {
  const lines: string[] = [];
  for await (const l of runtime.logs(NAME, { tail: 80 })) lines.push(l.text);
  return lines.join("\n");
}

describe("TemplateRegistry", () => {
  it("loads web-pocketbase and rejects unknown ids", () => {
    const registry = new TemplateRegistry();
    const t = registry.get("web-pocketbase");
    expect(t).toMatchObject({ version: "2.2.0", image: "localhost/toolchest/web-pocketbase:2.2.0" });
    expect(registry.list().map((x) => x.id)).toContain("web-pocketbase");
    expect(() => registry.get("nope")).toThrow(/Unknown template "nope"/);
  });
});

describe("web-pocketbase container", () => {
  beforeAll(async () => {
    template = new TemplateRegistry().get("web-pocketbase");
    await ensureImage(runtime, template);
    expect(await runtime.imageExists(template.image)).toBe(true);

    root = mkdtempSync(join(tmpdir(), "tc-template-"));
    for (const d of ["src", "pb_data", "pb_data_preview", "live", "build"]) mkdirSync(join(root, d));
    cpSync(template.starterDir, join(root, "src"), { recursive: true });
    ports.preview = await freePort();
    ports.live = await freePort();
    ports.agent = await freePort();

    await runtime.createContainer({
      name: NAME,
      image: template.image,
      env: {
        TC_AGENT_TOKEN: TOKEN,
        TC_PB_SUPERUSER_EMAIL: "admin@test.toolchest.local",
        TC_PB_SUPERUSER_PASSWORD: "s".repeat(24),
        TC_PUBLIC_PORT: "8080",
      },
      binds: [
        { hostPath: join(root, "src"), containerPath: template.mounts.src },
        { hostPath: join(root, "pb_data"), containerPath: template.mounts.pb_data! },
        { hostPath: join(root, "pb_data_preview"), containerPath: template.mounts.pb_data_preview! },
        { hostPath: join(root, "live"), containerPath: template.mounts.live },
        { hostPath: join(root, "build"), containerPath: template.mounts.build },
      ],
      ports: [
        { hostIp: "127.0.0.1", hostPort: ports.preview, containerPort: template.ports.preview },
        { hostIp: "127.0.0.1", hostPort: ports.live, containerPort: template.ports.live },
        { hostIp: "127.0.0.1", hostPort: ports.agent, containerPort: template.ports.agent },
      ],
      memoryMb: template.resources.memoryMb,
      cpus: template.resources.cpus,
      labels: { "io.toolchest.app": "template-test" },
    });
    await runtime.start(NAME);
  }, 600_000);

  afterAll(async () => {
    await runtime.remove(NAME);
    await runtime.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("serves the starter on the preview port after the boot sync", async () => {
    const html = await waitFor(
      "preview HTML",
      async () => {
        const res = await fetch(`http://127.0.0.1:${ports.preview}/`);
        return res.ok ? res.text() : undefined;
      },
      180_000,
    ).catch(async (err: unknown) => {
      throw new Error(`${String(err)}\n--- container logs ---\n${await containerLogs()}`);
    });
    expect(html).toContain('<div id="app">');
    expect(html).toContain("/src/main.ts");
  }, 200_000);

  it("reports every process running", async () => {
    const status = await waitFor(
      "all processes running",
      async () => {
        const s = StatusResponse.parse(await (await agent("/status")).json());
        // The boot sync starts Vite, and ends only once Vite answers.
        return !s.currentJob && s.lastJob && s.processes.every((p) => p.state === "running") ? s : undefined;
      },
      30_000,
    );
    expect(status.processes.map((p) => p.name).sort()).toEqual(["caddy", "pocketbase-live", "pocketbase-preview", "vite"]);
    expect(status.lastJob).toMatchObject({ type: "sync", status: "succeeded" });
    expect(status).toMatchObject({ ready: true });
    expect(status.processes.every((p) => p.wanted)).toBe(true);
    expect((await fetch(`http://127.0.0.1:${ports.live}/_toolchest/health`)).status).toBe(200);
  });

  it("proxies PocketBase on both the preview and live ports", async () => {
    expect((await fetch(`http://127.0.0.1:${ports.preview}/api/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${ports.live}/api/health`)).status).toBe(200);
  });

  it("answers 503 on live before anything is promoted", async () => {
    const res = await fetch(`http://127.0.0.1:${ports.live}/`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Not promoted yet");
  });

  it("applies the migration example from AGENTS.md on real PocketBase", async () => {
    const guide = readFileSync(join(template.starterDir, "AGENTS.md"), "utf8");
    const example = /```js\n([\s\S]*?)```/.exec(guide)?.[1];
    expect(example).toBeDefined();
    mkdirSync(join(root, "src", "pb_migrations"), { recursive: true });
    writeFileSync(join(root, "src", "pb_migrations", "1767225600_create_notes.js"), example!);

    const job = await runJob("/sync", { commit: SHA });
    expect(job, job.logTail.join("\n")).toMatchObject({ status: "succeeded", result: { pocketbaseRestarted: true } });

    const migrations = MigrationsResponse.parse(await (await agent("/pb/migrations")).json());
    expect(migrations).toEqual({ applied: ["1767225600_create_notes.js"], pending: [] });
    const cols = (await (await agent("/pb/collections")).json()) as { items: { name: string; listRule: string }[] };
    const notes = cols.items.find((c) => c.name === "notes");
    expect(notes?.listRule).toBe("owner = @request.auth.id");
  }, 200_000);

  it("builds a release inside the container and serves it on live", async () => {
    cpSync(join(root, "src"), join(root, "build", SHA), {
      recursive: true,
      filter: (p) => !p.includes("node_modules"),
    });
    const job = await runJob("/build", { commit: SHA });
    expect(job.status, job.logTail.join("\n")).toBe("succeeded");

    const res = await fetch(`http://127.0.0.1:${ports.live}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="app">');
    expect(html).toMatch(/assets\/index-[\w-]+\.js/);
    // SPA fallback: unknown paths serve index.html.
    expect((await fetch(`http://127.0.0.1:${ports.live}/some/client/route`)).status).toBe(200);
  }, 200_000);

  it("cancels a build in progress and leaves live as it was", async () => {
    const sha = "2".repeat(40);
    cpSync(join(root, "src"), join(root, "build", sha), {
      recursive: true,
      filter: (p) => !p.includes("node_modules"),
    });
    const { jobId } = JobAccepted.parse(
      await (await agent("/build", { method: "POST", body: JSON.stringify({ commit: sha }) })).json(),
    );
    await waitFor(
      "the build to start",
      async () => (Job.parse(await (await agent(`/jobs/${jobId}`)).json()).status === "running" ? true : undefined),
      10_000,
    );
    expect((await agent(`/jobs/${jobId}/cancel`, { method: "POST" })).status).toBe(200);
    const job = await waitFor(
      "the cancelled job",
      async () => {
        const j = Job.parse(await (await agent(`/jobs/${jobId}`)).json());
        return isFinished(j.status) ? j : undefined;
      },
      10_000,
    );
    expect(job.status).toBe("cancelled");
    const status = StatusResponse.parse(await (await agent("/status")).json());
    expect(status).toMatchObject({ liveCommit: SHA, features: ["cancel", "build-only", "split-data"] });
  }, 60_000);
});
