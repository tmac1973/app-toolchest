import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { createAdmin } from "../http/admin.js";
import { createSession, SESSION_COOKIE } from "../auth/session.js";
import { loadConfig, type Config } from "../config.js";
import { openDb, type Db } from "../db/index.js";
import { apps, jobs } from "../db/schema.js";
import { createRuntime } from "../runtime/index.js";
import { freePort, startTestCaddy, waitFor } from "../testing/stack.test-helper.js";

/** The manager as its own process, so that it can really be killed in the middle of a create. */

const NAME = `k${process.pid}`;
const PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));
let root: string;
let env: Record<string, string>;
let config: Config;
let db: Db;
let stopCaddy: () => void;
let manager: ChildProcess;
let session: { cookie: string; csrf: string };

async function startManagerProcess(): Promise<void> {
  let log = "";
  manager = spawn(process.execPath, ["--import", "tsx", "--conditions=source", "src/index.ts"], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  manager.stdout?.on("data", (d: Buffer) => (log += d.toString()));
  manager.stderr?.on("data", (d: Buffer) => (log += d.toString()));
  await waitFor("the manager", async () => (await fetch(`${config.publicUrl}/healthz`)).ok).catch((err: Error) => {
    throw new Error(`${err.message}\n--- manager ---\n${log.slice(-3000)}`);
  });
}

const create = () =>
  fetch(`${config.publicUrl}/apps`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, name: NAME }),
  });
const jobRows = () => db.select().from(jobs).orderBy(jobs.createdAt).all();

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-recovery-"));
  const port = await freePort();
  const block = 48000 + Math.floor(Math.random() * 100) * 10;
  env = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${port}`,
    TC_PUBLIC_URL: `http://127.0.0.1:${port}`,
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    TC_PORT_RANGE: `${block}-${block + 9}`,
  };
  config = loadConfig({ env: { ...process.env, ...env }, home: root, configFile: "/nonexistent.toml" });
  mkdirSync(config.dataDir, { recursive: true });
  db = openDb(join(config.dataDir, "manager.db"));
  createAdmin(db, "owner", "unused-hash");
  const s = createSession(db);
  session = { cookie: `${SESSION_COOKIE}=${s.id}`, csrf: s.csrfToken };
  ({ stop: stopCaddy } = await startTestCaddy(config, root));
  await startManagerProcess();
}, 60_000);

afterAll(async () => {
  manager?.kill("SIGKILL");
  const runtime = createRuntime(config);
  await runtime.remove(containerName(NAME));
  await runtime.close();
  stopCaddy?.();
  db?.$client.close();
  rmSync(root, { recursive: true, force: true });
});

it("a create interrupted by a crash is cleaned up at the next start, and the name works again", async () => {
  expect((await create()).status).toBe(303);
  await waitFor("the container to start", () => jobRows()[0]?.step === "dependencies and first start", 240_000);
  const exited = new Promise((r) => manager.once("exit", r));
  manager.kill("SIGKILL");
  await exited;
  expect(db.select().from(apps).all()).toMatchObject([{ name: NAME, status: "creating" }]);

  await startManagerProcess();
  await waitFor("the half-made app to be removed", () => db.select().from(apps).all().length === 0);
  expect(jobRows()).toMatchObject([{ type: "create", status: "failed", error: "The manager restarted during this job." }]);
  // The owner sees why the app is not there.
  const page = await fetch(`${config.publicUrl}/apps/${NAME}`, { headers: { cookie: session.cookie } });
  expect(page.status).toBe(404);
  expect(await page.text()).toContain("The manager restarted during this job.");

  expect((await create()).status).toBe(303);
  await waitFor("the second create", () => jobRows()[1]?.status !== "running" && jobRows()[1]?.status !== "queued", 240_000);
  expect(jobRows()[1]).toMatchObject({ status: "succeeded", error: null });
  expect(db.select().from(apps).all()).toMatchObject([{ name: NAME, status: "running" }]);
}, 500_000);
