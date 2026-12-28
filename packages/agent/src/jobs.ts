import { randomUUID } from "node:crypto";
import { isFinished, type Job, type JobType } from "@toolchest/shared/agent-api";
import type { LogStore } from "./logs.js";
import { runCommand } from "./run.js";

const LOG_TAIL = 200;
const HISTORY = 50;
/** Jobs that may wait behind the running one. */
export const MAX_PENDING = 20;

export class JobFailed extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null = null,
  ) {
    super(message);
    this.name = "JobFailed";
  }
}

/** Thrown inside a job body once its job has been cancelled. */
export class JobCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "JobCancelled";
  }
}

export class QueueFull extends Error {
  constructor() {
    super(`too many jobs are waiting (at most ${MAX_PENDING}); try again when some have finished`);
    this.name = "QueueFull";
  }
}

/** Handed to a job body: log lines and run commands into the job's log. */
export interface JobContext {
  log(line: string, stream?: "stdout" | "stderr"): void;
  /** Run a command; throws JobFailed on non-zero exit, JobCancelled if the job was cancelled. */
  run(argv: string[], cwd: string, what: string): Promise<void>;
  /** Throws JobCancelled if the job was cancelled. Call before a step that must not happen then. */
  checkpoint(): void;
}

export type JobBody = (ctx: JobContext) => Promise<Record<string, unknown> | void>;

interface Entry {
  job: Job;
  body: JobBody;
  abort: AbortController;
  done: Promise<Job>;
  resolve: (job: Job) => void;
}

/** Runs jobs one at a time, in order. Keeps the last 50 jobs for lookup. */
export class JobQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly order: string[] = [];
  private current: Entry | null = null;
  private lastFinished: Job | null = null;
  private pending: Entry[] = [];

  constructor(
    private readonly logs: LogStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Throws QueueFull when too many jobs are waiting. */
  enqueue(type: JobType, body: JobBody): Job {
    if (this.pending.length >= MAX_PENDING) throw new QueueFull();
    let resolve!: (job: Job) => void;
    const done = new Promise<Job>((r) => (resolve = r));
    const job: Job = {
      id: randomUUID(),
      type,
      status: "queued",
      exitCode: null,
      error: null,
      logTail: [],
      result: null,
      queuedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
    };
    const entry: Entry = { job, body, abort: new AbortController(), done, resolve };
    this.entries.set(job.id, entry);
    this.order.push(job.id);
    while (this.order.length > HISTORY) {
      const old = this.order[0]!;
      const oldEntry = this.entries.get(old);
      if (oldEntry && (oldEntry.job.status === "queued" || oldEntry.job.status === "running")) break;
      this.order.shift();
      this.entries.delete(old);
    }
    this.pending.push(entry);
    void this.pump();
    return { ...job };
  }

  get(id: string): Job | null {
    const e = this.entries.get(id);
    return e ? snapshot(e.job) : null;
  }

  /**
   * Cancel a job. A waiting one ends at once. A running one is told to stop
   * and ends soon after; if it is already past its last checkpoint it
   * finishes normally. A finished job is returned as it is.
   */
  cancel(id: string): Job | null {
    const e = this.entries.get(id);
    if (!e) return null;
    if (e === this.current) {
      e.abort.abort();
    } else if (!isFinished(e.job.status)) {
      this.pending = this.pending.filter((p) => p !== e);
      e.job.status = "cancelled";
      e.job.error = "cancelled";
      e.job.finishedAt = Date.now();
      e.resolve(e.job);
    }
    return snapshot(e.job);
  }

  /** Cancel everything that is waiting or running. */
  cancelAll(): void {
    for (const e of [...this.pending]) this.cancel(e.job.id);
    if (this.current) this.cancel(this.current.job.id);
  }

  /** Resolves when the job finishes (succeeded, failed or cancelled). */
  async wait(id: string): Promise<Job> {
    const e = this.entries.get(id);
    if (!e) throw new Error(`Unknown job ${id}`);
    return snapshot(await e.done);
  }

  currentJob(): Job | null {
    return this.current ? snapshot(this.current.job) : null;
  }

  lastJob(): Job | null {
    return this.lastFinished ? snapshot(this.lastFinished) : null;
  }

  /** Resolves once the queue is empty and idle. */
  async idle(): Promise<void> {
    while (this.current || this.pending.length > 0) {
      await (this.current ?? this.pending[0]!).done;
    }
  }

  private async pump(): Promise<void> {
    if (this.current) return;
    const entry = this.pending.shift();
    if (!entry) return;
    this.current = entry;
    const { job } = entry;
    job.status = "running";
    job.startedAt = Date.now();

    const log = (line: string, stream: "stdout" | "stderr" = "stdout") => {
      this.logs.append("job", stream, `[${job.type}] ${line}`);
      job.logTail.push(line);
      if (job.logTail.length > LOG_TAIL) job.logTail.splice(0, job.logTail.length - LOG_TAIL);
    };
    const checkpoint = () => {
      if (entry.abort.signal.aborted) throw new JobCancelled();
    };
    const ctx: JobContext = {
      log,
      checkpoint,
      run: async (argv, cwd, what) => {
        checkpoint();
        log(`$ ${argv.join(" ")}`);
        const { exitCode } = await runCommand(argv, {
          cwd,
          env: this.env,
          onLine: (s, l) => log(l, s),
          signal: entry.abort.signal,
        });
        checkpoint();
        job.exitCode = exitCode;
        if (exitCode !== 0) throw new JobFailed(`${what} failed (exit ${exitCode})`, exitCode);
      },
    };

    try {
      const result = await entry.body(ctx);
      job.result = result ?? null;
      job.status = "succeeded";
    } catch (err) {
      job.status = err instanceof JobCancelled ? "cancelled" : "failed";
      job.error = err instanceof Error ? err.message : String(err);
      if (err instanceof JobFailed && err.exitCode !== null) job.exitCode = err.exitCode;
      log(job.error, "stderr");
    } finally {
      job.finishedAt = Date.now();
      this.lastFinished = job;
      this.current = null;
      entry.resolve(job);
    }
    void this.pump();
  }
}

function snapshot(job: Job): Job {
  return { ...job, logTail: [...job.logTail], result: job.result ? { ...job.result } : null };
}
