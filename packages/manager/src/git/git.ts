import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Environment for every git command the manager runs. It ignores the host
 * user's global and system git config, so settings like commit signing,
 * hooks or credential helpers cannot break or change server-side git.
 */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** Run git and return trimmed stdout. Throws GitError with stderr on failure. */
export async function git(args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<string> {
  try {
    const running = run("git", args, {
      cwd: opts.cwd,
      env: gitEnv(opts.env),
      maxBuffer: 16 * 1024 * 1024,
    });
    if (opts.input !== undefined) running.child.stdin?.end(opts.input);
    const { stdout } = await running;
    return stdout.trim();
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    const stderr = (e.stderr ?? "").trim();
    throw new GitError(`git ${args[0]} failed: ${stderr || e.message}`, stderr);
  }
}
