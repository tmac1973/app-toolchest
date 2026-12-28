/**
 * Global setup for the `podman` test project. Fails fast, with a message
 * that says how to fix it, when the rootless Podman API socket or the host
 * tools that integration tests need are missing. Then builds the template
 * image once, so test files that start together don't all build it.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Agent, request } from "undici";
import { loadConfig } from "../packages/manager/src/config.js";
import { createRuntime } from "../packages/manager/src/runtime/index.js";
import { ensureImage, TemplateRegistry } from "../packages/manager/src/templates/registry.js";

const run = promisify(execFile);

export function podmanSocketPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
  return join(runtimeDir, "podman", "podman.sock");
}

async function pingPodman(socketPath: string): Promise<void> {
  const dispatcher = new Agent({ connect: { socketPath } });
  try {
    const res = await request("http://d/_ping", { dispatcher, headersTimeout: 5_000 });
    const body = await res.body.text();
    if (res.statusCode !== 200 || body.trim() !== "OK") {
      throw new Error(`unexpected reply ${res.statusCode}: ${body}`);
    }
  } catch (err) {
    throw new Error(
      `Podman API socket not reachable at ${socketPath} (${(err as Error).message}).\n` +
        "Start it with: systemctl --user enable --now podman.socket",
      { cause: err },
    );
  } finally {
    await dispatcher.close();
  }
}

async function requireTool(cmd: string, args: string[], hint: string): Promise<void> {
  try {
    await run(cmd, args);
  } catch (err) {
    throw new Error(`'${cmd}' is not on PATH. ${hint}`, { cause: err });
  }
}

export default async function setup(): Promise<void> {
  await pingPodman(podmanSocketPath());
  await requireTool("git", ["--version"], "Install git.");
  await requireTool(
    "caddy",
    ["version"],
    "Put Caddy 2.7+ on PATH, for example the pinned one: scripts/fetch-caddy.sh ~/.local/bin. Podman-lane tests start their own Caddy.",
  );
  const runtime = createRuntime(loadConfig({ env: process.env, configFile: "/nonexistent.toml" }));
  try {
    for (const template of new TemplateRegistry().list()) await ensureImage(runtime, template);
  } finally {
    await runtime.close();
  }
}
