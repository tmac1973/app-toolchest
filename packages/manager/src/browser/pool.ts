import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from "playwright";

export interface BrowserPoolOptions {
  /** Contexts open at once; further calls wait. */
  maxContexts?: number;
  /** Close Chromium after this long without use. */
  idleMs?: number;
  /** Chromium flags, asked for before every use. When they change, the next use gets a new browser. */
  args?: () => Promise<string[]>;
  /** Tests can launch differently; default is headless Chromium. */
  launch?: (args: string[]) => Promise<Browser>;
}

/** One Chromium process and the contexts open in it. */
interface Running {
  browser: Promise<Browser>;
  key: string;
  users: number;
}

/**
 * One shared headless Chromium, launched on first use and closed when idle.
 * Every call gets its own BrowserContext, so nothing (cookies, storage) is
 * shared between calls unless the caller passes a storage state.
 */
export class BrowserPool {
  private current: Running | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly maxContexts: number;
  private readonly idleMs: number;
  private readonly args: () => Promise<string[]>;
  private readonly launch: (args: string[]) => Promise<Browser>;

  constructor(opts: BrowserPoolOptions = {}) {
    this.maxContexts = opts.maxContexts ?? 2;
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.launch = opts.launch ?? ((args) => chromium.launch({ headless: true, args }));
    this.args = opts.args ?? (() => Promise.resolve([]));
  }

  /** Run `fn` in a fresh context, which is closed afterwards. */
  async withContext<T>(options: BrowserContextOptions, fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
    await this.acquire();
    let ctx: BrowserContext | null = null;
    let running: Running | null = null;
    try {
      running = this.getBrowser(await this.args());
      ctx = await (await running.browser).newContext(options);
      return await fn(ctx);
    } finally {
      await ctx?.close().catch(() => {});
      if (running) {
        running.users--;
        // Replaced meanwhile, and this was its last page.
        if (running !== this.current && running.users === 0) await shut(running);
      }
      this.release();
    }
  }

  /** Whether Chromium is running now (for tests and status). */
  get running(): boolean {
    return this.current !== null;
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const running = this.current;
    this.current = null;
    if (running) await shut(running);
  }

  /** The browser for these flags, with this caller counted as a user. */
  private getBrowser(args: string[]): Running {
    const key = JSON.stringify(args);
    if (this.current?.key !== key) {
      const old = this.current;
      if (old?.users === 0) void shut(old);
      const running: Running = { browser: this.launch(args), key, users: 0 };
      const gone = () => {
        if (this.current === running) this.current = null;
      };
      running.browser.then((b) => b.on("disconnected", gone), gone);
      this.current = running;
    }
    this.current.users++;
    return this.current;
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
    if (this.active === 0 && this.current) {
      this.idleTimer = setTimeout(() => void this.close(), this.idleMs);
      this.idleTimer.unref();
    }
  }
}

async function shut(running: Running): Promise<void> {
  await (await running.browser.catch(() => null))?.close().catch(() => {});
}
