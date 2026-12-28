import type { RecordsQuery } from "@toolchest/shared/agent-api";
import { BackendError } from "./types.js";

export interface BackupInfo {
  key: string;
  size: number;
  modified: string;
}

/** What the driver needs from PocketBase's REST API. */
export interface PocketBaseApi {
  /** True if /api/health answers 200. */
  healthy(): Promise<boolean>;
  listCollections(): Promise<unknown>;
  listRecords(q: RecordsQuery): Promise<unknown>;
  listBackups(): Promise<BackupInfo[]>;
  createBackup(name: string): Promise<void>;
  restoreBackup(name: string): Promise<void>;
}

export class PocketBaseError extends BackendError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PocketBaseError";
  }
}

/** PocketBase REST client authenticated as the app's superuser. */
export class PocketBaseClient implements PocketBaseApi {
  private token: string | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly email: string | undefined,
    private readonly password: string | undefined,
  ) {}

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  listCollections(): Promise<unknown> {
    return this.request("GET", "/api/collections?perPage=500&sort=name");
  }

  listRecords(q: RecordsQuery): Promise<unknown> {
    const params = new URLSearchParams({ page: String(q.page), perPage: String(q.perPage) });
    if (q.filter) params.set("filter", q.filter);
    if (q.sort) params.set("sort", q.sort);
    return this.request("GET", `/api/collections/${encodeURIComponent(q.collection)}/records?${params.toString()}`);
  }

  async listBackups(): Promise<BackupInfo[]> {
    return (await this.request("GET", "/api/backups")) as BackupInfo[];
  }

  async createBackup(name: string): Promise<void> {
    await this.request("POST", "/api/backups", { name });
  }

  async restoreBackup(name: string): Promise<void> {
    await this.request("POST", `/api/backups/${encodeURIComponent(name)}/restore`);
  }

  private async authenticate(): Promise<string> {
    if (!this.email || !this.password) {
      throw new PocketBaseError(0, "PocketBase superuser credentials are not configured");
    }
    const res = await fetch(`${this.baseUrl}/api/collections/_superusers/auth-with-password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identity: this.email, password: this.password }),
    });
    if (!res.ok) throw new PocketBaseError(res.status, `PocketBase superuser login failed (${res.status})`);
    const body = (await res.json()) as { token: string };
    this.token = body.token;
    return body.token;
  }

  /** JSON request as superuser. Re-authenticates once on 401. */
  private async request(method: string, path: string, json?: unknown, retried = false): Promise<unknown> {
    const token = this.token ?? (await this.authenticate());
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: token, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    if (res.status === 401 && !retried) {
      this.token = null;
      return this.request(method, path, json, true);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        // keep raw text
      }
      throw new PocketBaseError(res.status, `PocketBase ${method} ${path} → ${res.status}: ${message}`);
    }
    return text ? (JSON.parse(text) as unknown) : null;
  }
}
