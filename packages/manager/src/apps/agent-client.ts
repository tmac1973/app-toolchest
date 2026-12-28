import {
  isFinished,
  BackupsResponse,
  DbQueryResponse,
  Job,
  JobAccepted,
  LogsResponse,
  MigrationsResponse,
  StatusResponse,
  type ActivateMode,
  type BackupRequest,
  type DataTarget,
  type DbQueryRequest,
  type LogsQuery,
  type RecordsQuery,
} from "@toolchest/shared/agent-api";
import type { z } from "zod";

/** The backup file name a successful backup job reports. */
export function backupNameOf(job: Job): string {
  const name = job.result?.name;
  if (typeof name !== "string" || !name) {
    throw new AgentError(500, `Backup job ${job.id} succeeded but reported no file name`);
  }
  return name;
}

export class AgentError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AgentError";
  }
}

/** Typed client for one app's in-container agent (reached on its loopback port). */
export class AgentClient {
  private readonly base: string;

  constructor(
    port: number,
    private readonly token: string,
    private readonly timeoutMs = 30_000,
  ) {
    this.base = `http://127.0.0.1:${port}`;
  }

  status(): Promise<StatusResponse> {
    return this.call("GET", "/status", StatusResponse);
  }

  async sync(commit: string | null): Promise<string> {
    return (await this.call("POST", "/sync", JobAccepted, { commit })).jobId;
  }

  /** `activate: false` needs the agent feature `build-only`; an older agent ignores it and goes live. */
  async build(commit: string, keep?: number, activate = true): Promise<string> {
    const body = { commit, ...(keep ? { keep } : {}), ...(activate ? {} : { activate }) };
    return (await this.call("POST", "/build", JobAccepted, body)).jobId;
  }

  /** `keep` needs the agent feature `build-only`. Agents without `split-data` have no `mode` and never change data here. */
  async activate(commit: string, mode: ActivateMode, keep?: number): Promise<string> {
    return (await this.call("POST", "/activate", JobAccepted, { commit, mode, ...(keep ? { keep } : {}) })).jobId;
  }

  /** `all` or one process. A restarted backend is waited for, so this allows longer. */
  restart(process: string): Promise<StatusResponse> {
    return this.call("POST", "/restart", StatusResponse, { process }, 120_000);
  }

  async logs(q: Partial<LogsQuery> = {}): Promise<LogsResponse> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
    return this.call("GET", `/logs?${params.toString()}`, LogsResponse);
  }

  async backup(reason: BackupRequest["reason"]): Promise<string> {
    return (await this.call("POST", "/backup", JobAccepted, { reason })).jobId;
  }

  backups(): Promise<BackupsResponse> {
    return this.call("GET", "/backups", BackupsResponse);
  }

  async restore(name: string): Promise<string> {
    return (await this.call("POST", "/restore", JobAccepted, { name })).jobId;
  }

  /** Replace preview data with live data. Needs the agent feature `split-data`. */
  async copyData(): Promise<string> {
    return (await this.call("POST", "/copy-data", JobAccepted)).jobId;
  }

  /** `target` in these three: an agent without `split-data` ignores it, and has one data set for both. */
  pbCollections(target: DataTarget = "preview"): Promise<unknown> {
    return this.call("GET", `/pb/collections?target=${target}`, null);
  }

  pbRecords(q: Partial<RecordsQuery> & Pick<RecordsQuery, "collection">, target: DataTarget = "preview"): Promise<unknown> {
    const params = new URLSearchParams({ target });
    for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
    return this.call("GET", `/pb/records?${params.toString()}`, null);
  }

  pbMigrations(target: DataTarget = "preview"): Promise<MigrationsResponse> {
    return this.call("GET", `/pb/migrations?target=${target}`, MigrationsResponse);
  }

  /** For apps on the `sqlite` backend. */
  dbQuery(request: DbQueryRequest): Promise<DbQueryResponse> {
    return this.call("POST", "/db/query", DbQueryResponse, request);
  }

  job(id: string): Promise<Job> {
    return this.call("GET", `/jobs/${encodeURIComponent(id)}`, Job);
  }

  /** Ask a job to stop; it may still finish. Needs the agent feature `cancel`. */
  cancelJob(id: string): Promise<Job> {
    return this.call("POST", `/jobs/${encodeURIComponent(id)}/cancel`, Job);
  }

  /** Poll a job until it has ended. Throws AgentError 408 after `timeoutMs`; stops polling when `signal` aborts. */
  async waitJob(id: string, timeoutMs = 600_000, signal?: AbortSignal): Promise<Job> {
    const deadline = Date.now() + timeoutMs;
    for (let delay = 100; ; delay = Math.min(delay * 2, 1000)) {
      signal?.throwIfAborted();
      const job = await this.job(id);
      if (isFinished(job.status)) return job;
      if (Date.now() > deadline) throw new AgentError(408, `Job ${id} (${job.type}) did not finish in ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  private async call<S extends z.ZodType>(
    method: string,
    path: string,
    schema: S | null,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<z.infer<S>> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new AgentError(0, `App agent not reachable at ${this.base} (${(err as Error).message})`, { cause: err });
    }
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new AgentError(res.status, `Agent ${method} ${path} returned non-JSON: ${text.slice(0, 200)}`);
    }
    if (!res.ok) {
      const message = (data as { error?: string } | null)?.error ?? text;
      throw new AgentError(res.status, `Agent ${method} ${path} → ${res.status}: ${message}`);
    }
    return (schema ? schema.parse(data) : data) as z.infer<S>;
  }
}
