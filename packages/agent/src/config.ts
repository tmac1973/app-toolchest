import { join } from "node:path";

export interface AgentConfig {
  token: string;
  port: number;
  srcDir: string;
  liveDir: string;
  buildDir: string;
  pbData: string;
  /** host:port PocketBase listens on (container-internal). */
  pbHttp: string;
  pbSuperuserEmail: string | undefined;
  pbSuperuserPassword: string | undefined;
  /** Binaries. Tests point these at fake scripts. */
  pbBin: string;
  npmBin: string;
  caddyBin: string;
  caddyConfig: string;
  /** Supervisor timings (tests shorten them). */
  backoffBaseMs: number;
  backoffMaxMs: number;
  killTimeoutMs: number;
  /** How long to wait for PocketBase to answer /api/health after a start. */
  pbReadyTimeoutMs: number;
  /** Echo child output to the agent's own stdout (for `podman logs`). */
  echo: boolean;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
  return n;
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const token = env.TC_AGENT_TOKEN;
  if (!token || token.length < 32) throw new Error("TC_AGENT_TOKEN must be set (at least 32 characters)");
  const srcDir = env.TC_SRC_DIR ?? "/app/src";
  return {
    token,
    port: num(env, "TC_AGENT_PORT", 7070),
    srcDir,
    liveDir: env.TC_LIVE_DIR ?? "/app/live",
    buildDir: env.TC_BUILD_DIR ?? "/app/build",
    pbData: env.TC_PB_DATA ?? "/app/pb_data",
    pbHttp: env.TC_PB_HTTP ?? "127.0.0.1:8090",
    pbSuperuserEmail: env.TC_PB_SUPERUSER_EMAIL || undefined,
    pbSuperuserPassword: env.TC_PB_SUPERUSER_PASSWORD || undefined,
    pbBin: env.TC_PB_BIN ?? "pocketbase",
    npmBin: env.TC_NPM_BIN ?? "npm",
    caddyBin: env.TC_CADDY_BIN ?? "caddy",
    caddyConfig: env.TC_CADDY_CONFIG ?? "/etc/caddy/Caddyfile",
    backoffBaseMs: num(env, "TC_BACKOFF_BASE_MS", 1000),
    backoffMaxMs: num(env, "TC_BACKOFF_MAX_MS", 30_000),
    killTimeoutMs: num(env, "TC_KILL_TIMEOUT_MS", 10_000),
    pbReadyTimeoutMs: num(env, "TC_PB_READY_TIMEOUT_MS", 60_000),
    echo: env.TC_AGENT_ECHO !== "0",
  };
}

/** argv for each supervised process. */
export function processCommands(c: AgentConfig): Record<"pocketbase" | "vite" | "caddy", string[]> {
  return {
    pocketbase: [
      c.pbBin,
      "serve",
      "--dir",
      c.pbData,
      "--migrationsDir",
      join(c.srcDir, "pb_migrations"),
      "--hooksDir",
      join(c.srcDir, "pb_hooks"),
      "--http",
      c.pbHttp,
    ],
    vite: [c.npmBin, "run", "dev"],
    caddy: [c.caddyBin, "run", "--config", c.caddyConfig, "--adapter", "caddyfile"],
  };
}
