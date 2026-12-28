import { setTimeout as sleep } from "node:timers/promises";
import { JobFailed, type JobContext } from "../jobs.js";
import type { LogStore } from "../logs.js";
import { ManagedProcess, type ManagedProcessOptions } from "../supervisor.js";

const FAILURE_LOG_LINES = 40;

/** One server of a backend, on its own data. It applies pending migrations whenever it starts. */
export abstract class ServerProcess {
  readonly proc: ManagedProcess;
  /** Set while a job works on its data; nobody may start it then. */
  busy: string | null = null;

  protected constructor(
    readonly name: string,
    /** What it is, for messages. */
    private readonly label: string,
    protected readonly logs: LogStore,
    private readonly readyTimeoutMs: number,
    options: ManagedProcessOptions,
  ) {
    this.proc = new ManagedProcess(name, () => this.argv(), options);
  }

  /** Asked at every start. */
  protected abstract argv(): string[];

  abstract healthy(): Promise<boolean>;

  /** Start and wait until healthy. On failure its own output goes to the job's log. */
  async start(ctx: JobContext | null, timeoutMs = this.readyTimeoutMs): Promise<void> {
    const since = Date.now();
    this.proc.start();
    try {
      await this.waitHealthy(ctx, timeoutMs);
    } catch (err) {
      if (err instanceof JobFailed) {
        const lines = this.logs.query({ source: this.name, since: since - 1, tail: FAILURE_LOG_LINES });
        for (const l of lines) ctx?.log(`${this.name}: ${l.text}`, l.stream);
      }
      throw err;
    }
  }

  /** Stops waiting at once if the process exits: the next attempt would end the same way. */
  async waitHealthy(ctx: JobContext | null, timeoutMs = this.readyTimeoutMs): Promise<void> {
    const { restarts } = this.proc.status();
    const deadline = Date.now() + timeoutMs;
    const hint = `check the ${this.name} logs (a bad migration is the usual cause)`;
    while (Date.now() < deadline) {
      ctx?.checkpoint();
      const now = this.proc.status();
      if (now.state === "crashed" || now.restarts !== restarts) {
        throw new JobFailed(`${this.label} did not become healthy: it exited while starting; ${hint}`);
      }
      if (await this.healthy()) return;
      await sleep(200);
    }
    throw new JobFailed(`${this.label} did not become healthy within ${timeoutMs} ms; ${hint}`);
  }

  /** Run `body` with nobody else allowed to restart this process. */
  async exclusively<T>(what: string, body: () => Promise<T>): Promise<T> {
    this.busy = what;
    try {
      return await body();
    } finally {
      this.busy = null;
    }
  }
}
