import { spawn } from "node:child_process";
import { forEachLine } from "./lines.js";

export interface RunResult {
  exitCode: number;
}

/** How long an aborted command may take to stop before it is killed. */
const KILL_AFTER_MS = 5000;

/**
 * Run a one-shot command to completion. Each output line goes to `onLine`.
 * Resolves with the exit code (a signal or spawn failure counts as 1 / 127).
 * The command gets its own process group; aborting `signal` stops the whole
 * group (`npm run build` → tsc, vite) with SIGTERM, then SIGKILL.
 */
export function runCommand(
  argv: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    onLine: (stream: "stdout" | "stderr", line: string) => void;
    signal?: AbortSignal;
    killAfterMs?: number;
  },
): Promise<RunResult> {
  const [cmd, ...args] = argv as [string, ...string[]];
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // Group already gone.
      }
    };
    const abort = () => {
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), opts.killAfterMs ?? KILL_AFTER_MS);
    };
    const finish = (exitCode: number) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", abort);
      // A descendant that closed its output can outlive the command itself.
      if (opts.signal?.aborted) signalGroup("SIGKILL");
      resolve({ exitCode });
    };
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener("abort", abort, { once: true });

    forEachLine(child.stdout, (l) => opts.onLine("stdout", l));
    forEachLine(child.stderr, (l) => opts.onLine("stderr", l));
    child.once("error", (err) => {
      opts.onLine("stderr", `failed to start ${cmd}: ${err.message}`);
      finish(127);
    });
    child.once("close", (code) => finish(code ?? 1));
  });
}
