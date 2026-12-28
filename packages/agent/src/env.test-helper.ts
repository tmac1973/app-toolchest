import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TemplateManifest } from "@toolchest/shared/template";
import { Agent } from "./agent.js";
import { loadPocketBaseConfig, PocketBaseDriver, type PocketBaseConfig } from "./backends/pocketbase.js";
import { loadAgentConfig, type AgentConfig } from "./config.js";
import { LogStore } from "./logs.js";

export const FIXTURES = fileURLToPath(new URL("../test/fixtures/", import.meta.url));
export const fixture = (name: string): string => join(FIXTURES, name);
export const TOKEN = "t".repeat(40);

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

export interface TestEnv {
  root: string;
  config: AgentConfig;
  template: Pick<TemplateManifest, "contract" | "ports">;
  pb: PocketBaseConfig;
  logs: LogStore;
  agent: Agent;
  npmLog: string;
  /** Lines written by fake npm: e.g. "ci src", "build <sha>". */
  npmCalls(): string[];
  cleanup(): Promise<void>;
}

/** A temp `/app` layout, fake binaries, and an Agent wired to them (not booted). */
export async function makeEnv(opts: { withSource?: boolean; backoffMs?: number } = {}): Promise<TestEnv> {
  const root = mkdtempSync(join(tmpdir(), "tc-agent-"));
  const dirs = { src: join(root, "src"), live: join(root, "live"), build: join(root, "build"), pb: join(root, "pb_data"), preview: join(root, "pb_data_preview") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  if (opts.withSource ?? true) writeSource(dirs.src);

  const npmLog = join(root, "npm.log");
  process.env.FAKE_NPM_LOG = npmLog;
  const vars = {
    TC_AGENT_TOKEN: TOKEN,
    TC_AGENT_PORT: "0",
    TC_SRC_DIR: dirs.src,
    TC_LIVE_DIR: dirs.live,
    TC_BUILD_DIR: dirs.build,
    TC_PB_DATA: dirs.pb,
    TC_PB_PREVIEW_DATA: dirs.preview,
    TC_PB_PREVIEW_HTTP: `127.0.0.1:${await freePort()}`,
    TC_PB_LIVE_HTTP: `127.0.0.1:${await freePort()}`,
    TC_PB_SUPERUSER_EMAIL: "admin@test.toolchest.local",
    TC_PB_SUPERUSER_PASSWORD: "p".repeat(24),
    TC_PB_BIN: fixture("fake-pb.mjs"),
    TC_NPM_BIN: fixture("fake-npm.mjs"),
    TC_CADDY_BIN: fixture("fake-caddy.mjs"),
    TC_BACKOFF_BASE_MS: String(opts.backoffMs ?? 50),
    TC_BACKOFF_MAX_MS: String(opts.backoffMs ?? 200),
    TC_KILL_TIMEOUT_MS: "500",
    TC_PB_READY_TIMEOUT_MS: "5000",
    TC_VITE_READY_TIMEOUT_MS: "3000",
    TC_AGENT_ECHO: "0",
  };
  const config = loadAgentConfig(vars);
  const template = {
    contract: { files: ["package.json", "package-lock.json"], scripts: ["dev", "build"] },
    ports: { preview: await freePort(), live: 8080, agent: 7070 },
  };
  process.env.FAKE_VITE_PORT = String(template.ports.preview);
  const logs = new LogStore();
  const pb = loadPocketBaseConfig(vars);
  const agent = new Agent(config, logs, new PocketBaseDriver(config, pb, logs), template);

  const { readFileSync, existsSync } = await import("node:fs");
  return {
    root,
    config,
    template,
    pb,
    logs,
    agent,
    npmLog,
    npmCalls: () => (existsSync(npmLog) ? readFileSync(npmLog, "utf8").trim().split("\n").filter(Boolean) : []),
    cleanup: async () => {
      await agent.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Minimal app source: package.json, lockfile, one source file. */
export function writeSource(dir: string, lock = "lock-v1"): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "vite", build: "vite build" } }));
  writeFileSync(join(dir, "package-lock.json"), lock);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "main.ts"), "console.log('hi');\n");
}

/** Poll until `check` is true or the timeout passes. */
export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`condition not met within ${timeoutMs} ms`);
}

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const SHA_C = "c".repeat(40);
