import { readFileSync } from "node:fs";
import { TemplateManifest } from "@toolchest/shared/template";

export interface AgentConfig {
  token: string;
  port: number;
  srcDir: string;
  liveDir: string;
  buildDir: string;
  /** Binaries. Tests point these at fake scripts. */
  npmBin: string;
  caddyBin: string;
  caddyConfig: string;
  /** How long Vite may take to answer on the preview port after a sync. */
  viteTimeoutMs: number;
  /** Supervisor timings (tests shorten them). */
  backoffBaseMs: number;
  backoffMaxMs: number;
  killTimeoutMs: number;
  /** Echo child output to the agent's own stdout (for `podman logs`). */
  echo: boolean;
}

export function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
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
    npmBin: env.TC_NPM_BIN ?? "npm",
    caddyBin: env.TC_CADDY_BIN ?? "caddy",
    caddyConfig: env.TC_CADDY_CONFIG ?? "/etc/caddy/Caddyfile",
    viteTimeoutMs: num(env, "TC_VITE_READY_TIMEOUT_MS", 30_000),
    backoffBaseMs: num(env, "TC_BACKOFF_BASE_MS", 1000),
    backoffMaxMs: num(env, "TC_BACKOFF_MAX_MS", 30_000),
    killTimeoutMs: num(env, "TC_KILL_TIMEOUT_MS", 10_000),
    echo: env.TC_AGENT_ECHO !== "0",
  };
}

/** The template.json the image was built with. The manager puts it there next to this agent. */
export function loadTemplate(env: NodeJS.ProcessEnv = process.env): TemplateManifest {
  const file = env.TC_TEMPLATE_FILE ?? "/opt/toolchest/template.json";
  const parsed = TemplateManifest.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`Invalid ${file}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  return parsed.data;
}
