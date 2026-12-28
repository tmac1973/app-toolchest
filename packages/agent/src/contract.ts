import { stat } from "node:fs/promises";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { TemplateManifest } from "@toolchest/shared/template";
import { readText } from "./files.js";

/** Everything in `dir` that breaks the template's contract, in words. Empty if it fits. */
export async function contractProblems(dir: string, contract: TemplateManifest["contract"]): Promise<string[]> {
  const problems: string[] = [];
  for (const file of contract.files) {
    const found = await stat(join(dir, file)).catch(() => null);
    if (!found?.isFile()) problems.push(`${file} is missing`);
  }
  const text = await readText(join(dir, "package.json")).catch(() => null);
  if (text === null) return problems;
  let scripts: Record<string, unknown>;
  try {
    scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> } | null)?.scripts ?? {};
  } catch (err) {
    return [...problems, `package.json is not valid JSON (${(err as Error).message})`];
  }
  for (const name of contract.scripts) {
    if (typeof scripts[name] !== "string" || !scripts[name].trim()) problems.push(`package.json has no "${name}" script`);
  }
  return problems;
}

/** What the preview needs from Vite, for the message when it is missing. */
export function viteServerHint(port: number): string {
  return `vite.config.ts needs this block: server: { host: true, port: ${port}, strictPort: true, allowedHosts: true, hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) } }`;
}

/**
 * Whether something accepts connections on `port` from outside the container.
 * A server that listens on localhost only does not count, because the manager
 * could not reach it.
 */
export function answersOutside(port: number): Promise<boolean> {
  const outside = Object.values(networkInterfaces()).flatMap((list) => list ?? []).find((a) => !a.internal && a.family === "IPv4");
  return new Promise((resolve) => {
    const socket = connect({ port, host: outside?.address ?? "127.0.0.1", timeout: 1000 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
