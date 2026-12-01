import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from "playwright";

export interface BrowserPoolOptions {
  /** Contexts open at once; further calls wait. */
  maxContexts?: number;
  /** Close Chromium after this long without use. */
  idleMs?: number;
  /** Tests can launch differently; default is headless Chromium. */
  launch?: () => Promise<Browser>;
}

/**
 * One shared headless Chromium, launched on first use and closed when idle.
 * Every call gets its own BrowserContext, so nothing (cookies, storage) is
 * shared between calls unless the caller passes a storage state.
 */
export class BrowserPool {
  private browser: Promise<Browser> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly maxContexts: number;
  private readonly idleMs: number;
  private readonly launch: () => Promise<Browser>;

  constructor(opts: BrowserPoolOptions = {}) {
    this.maxContexts = opts.maxContexts ?? 2;
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.launch = opts.launch ?? (() => chromium.launch({ headless: true }));
  }

  /** Run `fn` in a fresh context, which is closed afterwards. */
  async withContext<T>(options: BrowserContextOptions, fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
    await this.acquire();
    let ctx: BrowserContext | null = null;
    try {
      ctx = await (await this.getBrowser()).newContext(options);
      return await fn(ctx);
    } finally {
      await ctx?.close().catch(() => {});
      this.release();
    }
  }

  /** Whether Chromium is running now (for tests and status). */
  get running(): boolean {
    return this.browser !== null;
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const b = this.browser;
    this.browser = null;
    if (b) await (await b.catch(() => null))?.close().catch(() => {});
  }

  private getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const launching = this.launch();
      this.browser = launching;
      launching.then(
        (b) => b.on("disconnected", () => {
          if (this.browser === launching) this.browser = null;
        }),
        () => {
          if (this.browser === launching) this.browser = null;
        },
      );
    }
    return this.browser;
  }

  private acquire(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.active < this.maxContexts) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      next(); // hand the slot over; `active` is unchanged
      return;
    }
    this.active--;
    if (this.active === 0 && this.browser) {
      this.idleTimer = setTimeout(() => void this.close(), this.idleMs);
      this.idleTimer.unref();
    }
  }
}
