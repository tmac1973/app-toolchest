import { spawn } from "node:child_process";
import { forEachLine } from "./lines.js";

export interface RunResult {
  exitCode: number;
}

/**
 * Run a one-shot command to completion. Each output line goes to `onLine`.
 * Resolves with the exit code (a signal or spawn failure counts as 1 / 127).
 */
export function runCommand(
  argv: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; onLine: (stream: "stdout" | "stderr", line: string) => void },
): Promise<RunResult> {
  const [cmd, ...args] = argv as [string, ...string[]];
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    forEachLine(child.stdout, (l) => opts.onLine("stdout", l));
    forEachLine(child.stderr, (l) => opts.onLine("stderr", l));
    child.once("error", (err) => {
      opts.onLine("stderr", `failed to start ${cmd}: ${err.message}`);
      resolve({ exitCode: 127 });
    });
    child.once("close", (code) => resolve({ exitCode: code ?? 1 }));
  });
}
