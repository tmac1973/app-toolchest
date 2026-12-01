import type { BrowserContextOptions } from "playwright";

export type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

const TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 100;

/**
 * Named browser sessions: cookies and local storage kept in memory per
 * (client, app, name), so an agent can log in once and stay logged in
 * across screenshot calls. Each expires 30 minutes after its last use.
 */
export class SessionStore {
  private readonly items = new Map<string, { state: StorageState; expires: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(clientId: string, app: string, name: string): StorageState | undefined {
    const key = this.key(clientId, app, name);
    const item = this.items.get(key);
    if (!item) return undefined;
    if (item.expires <= this.now()) {
      this.items.delete(key);
      return undefined;
    }
    return item.state;
  }

  set(clientId: string, app: string, name: string, state: StorageState): void {
    const key = this.key(clientId, app, name);
    this.items.delete(key); // re-insert so Map order is least recently used first
    this.items.set(key, { state, expires: this.now() + TTL_MS });
    while (this.items.size > MAX_SESSIONS) this.items.delete(this.items.keys().next().value!);
  }

  /** Drop every session for an app (for example when it is deleted). */
  forgetApp(app: string): void {
    for (const key of this.items.keys()) if (key.split("\0")[1] === app) this.items.delete(key);
  }

  get size(): number {
    return this.items.size;
  }

  private key(clientId: string, app: string, name: string): string {
    return `${clientId}\0${app}\0${name}`;
  }
}
