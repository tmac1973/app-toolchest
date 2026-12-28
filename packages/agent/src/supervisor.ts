import { spawn, type ChildProcess } from "node:child_process";
import type { ProcessName, ProcessState, ProcessStatus } from "@toolchest/shared/agent-api";
import type { AgentConfig } from "./config.js";
import { forEachLine } from "./lines.js";
import type { LogStore } from "./logs.js";

export interface ManagedProcessOptions {
  /** A function is asked at every start. */
  cwd: string | (() => string);
  env?: NodeJS.ProcessEnv;
  logs: LogStore;
  backoffBaseMs: number;
  backoffMaxMs: number;
  killTimeoutMs: number;
  /** A run longer than this resets the backoff. */
  stableAfterMs?: number;
}

/** The usual options for a process of this agent: it runs in the app's source directory. */
export function processOptions(config: AgentConfig, logs: LogStore): ManagedProcessOptions {
  return {
    cwd: config.srcDir,
    logs,
    backoffBaseMs: config.backoffBaseMs,
    backoffMaxMs: config.backoffMaxMs,
    killTimeoutMs: config.killTimeoutMs,
  };
}

/**
 * One supervised child process. Restarts it with exponential backoff when
 * it exits on its own. Each child gets its own process group, so stopping it
 * also stops grandchildren (e.g. `npm run dev` → vite).
 */
export class ManagedProcess {
  private child: ChildProcess | null = null;
  private state: ProcessState = "stopped";
  private restarts = 0;
  private failures = 0;
  private startedAt: number | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private wanted = false;
  private exited: Promise<void> = Promise.resolve();

  constructor(
    readonly name: ProcessName,
    /** Asked at every start. */
    private readonly argv: () => string[],
    private readonly opts: ManagedProcessOptions,
  ) {}

  status(): ProcessStatus {
    return {
      name: this.name,
      state: this.state,
      pid: this.child?.pid ?? null,
      restarts: this.restarts,
      startedAt: this.startedAt,
      wanted: this.wanted,
    };
  }

  get isRunning(): boolean {
    return this.state === "running" || this.state === "starting";
  }

  /** Start (no-op if already running). */
  start(): void {
    this.wanted = true;
    if (this.child) return;
    this.clearRestartTimer();
    this.spawnChild();
  }

  /** SIGTERM the process group, then SIGKILL after `killTimeoutMs`. Resolves once it has exited. */
  async stop(): Promise<void> {
    this.wanted = false;
    this.clearRestartTimer();
    const child = this.child;
    if (!child) {
      this.state = "stopped";
      return;
    }
    this.signal(child, "SIGTERM");
    const killTimer = setTimeout(() => this.signal(child, "SIGKILL"), this.opts.killTimeoutMs);
    await this.exited;
    clearTimeout(killTimer);
    this.state = "stopped";
  }

  async restart(): Promise<void> {
    await this.stop();
    this.failures = 0;
    this.start();
  }

  private spawnChild(): void {
    const [cmd, ...args] = this.argv() as [string, ...string[]];
    const { cwd } = this.opts;
    const source = this.name;
    this.state = "starting";
    const child = spawn(cmd, args, {
      cwd: typeof cwd === "function" ? cwd() : cwd,
      env: this.opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    this.child = child;
    const startedAt = Date.now();

    let resolveExit!: () => void;
    this.exited = new Promise((r) => (resolveExit = r));

    forEachLine(child.stdout, (l) => this.opts.logs.append(source, "stdout", l));
    forEachLine(child.stderr, (l) => this.opts.logs.append(source, "stderr", l));

    child.once("spawn", () => {
      this.state = "running";
      this.startedAt = startedAt;
    });
    child.once("error", (err) => {
      this.opts.logs.append("agent", "stderr", `${this.name}: failed to start ${cmd}: ${err.message}`);
    });
    child.once("close", (code, signal) => {
      this.child = null;
      this.startedAt = null;
      resolveExit();
      if (!this.wanted) {
        this.state = "stopped";
        return;
      }
      const ranMs = Date.now() - startedAt;
      if (ranMs >= (this.opts.stableAfterMs ?? 10_000)) this.failures = 0;
      const delay = Math.min(this.opts.backoffBaseMs * 2 ** this.failures, this.opts.backoffMaxMs);
      this.failures++;
      this.state = "crashed";
      this.opts.logs.append(
        "agent",
        "stderr",
        `${this.name} exited (${signal ?? `code ${code}`}); restarting in ${delay} ms`,
      );
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.wanted) return;
        this.restarts++;
        this.spawnChild();
      }, delay);
    });
  }

  private signal(child: ChildProcess, sig: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // Group already gone.
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
}
