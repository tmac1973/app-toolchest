import type { BrowserContextOptions, Page } from "playwright";
import { z } from "zod";
import type { BrowserPool } from "./pool.js";
import type { StorageState } from "./sessions.js";
import { isAllowedUrl } from "./url.js";

const key = z.string().min(1).max(50).describe('A key name such as "Enter", "ArrowLeft", " ", "a" or "Control+A".');
const selector = z.string().min(1).max(500).describe("A CSS or Playwright selector, e.g. #start or text=Play.");

/** One scripted step. No arbitrary JavaScript, by design. */
export const Action = z.union([
  z.strictObject({ click: selector }),
  z.strictObject({ fill: selector, value: z.string().max(10_000) }),
  z.strictObject({ press: key }),
  z.strictObject({ wait: z.number().int().min(0).max(5000).describe("Milliseconds.") }),
  z.strictObject({ mouse_click: z.tuple([z.number().min(0).max(4000), z.number().min(0).max(4000)]) }),
  z.strictObject({ key_down: key }),
  z.strictObject({ key_up: key }),
]);
export type Action = z.infer<typeof Action>;
export const Actions = z.array(Action).max(20);

export const VIEWPORTS = {
  desktop: { viewport: { width: 1280, height: 800 } },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
} as const satisfies Record<string, BrowserContextOptions>;
export type ViewportName = keyof typeof VIEWPORTS;

export interface CaptureOptions {
  url: string;
  /** `host:port`s the page may navigate to. */
  allowedHosts: readonly string[];
  viewport?: ViewportName;
  fullPage?: boolean;
  /** Wait after load before actions (default 1000, max 10000). */
  waitMs?: number;
  actions?: Action[];
  screenshot?: boolean;
  storageState?: StorageState | undefined;
  /** Give up after this long in total, including the wait for a free browser context. */
  timeoutMs?: number;
}

export class CaptureTimeout extends Error {}

export interface ConsoleEntry {
  type: string;
  text: string;
  location?: string;
}

export interface FailedRequest {
  url: string;
  method: string;
  /** HTTP status for responses >= 400; absent when the request failed outright. */
  status?: number;
  failure?: string;
}

export interface CaptureResult {
  png: Buffer | null;
  title: string | null;
  finalUrl: string | null;
  console: ConsoleEntry[];
  errors: string[];
  failedRequests: FailedRequest[];
  /** Navigations to other sites that were stopped. */
  blocked: string[];
  /** Cookies and storage after the capture, for named sessions. */
  storageState: StorageState | null;
}

const MAX_ENTRIES = 100;
const GOTO_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 5_000;

function push<T>(list: T[], item: T): void {
  if (list.length < MAX_ENTRIES) list.push(item);
}

function describe(a: Action): string {
  return JSON.stringify(a);
}

async function runAction(page: Page, a: Action): Promise<void> {
  if ("click" in a) await page.click(a.click, { timeout: ACTION_TIMEOUT_MS });
  else if ("fill" in a) await page.fill(a.fill, a.value, { timeout: ACTION_TIMEOUT_MS });
  else if ("press" in a) await page.keyboard.press(a.press);
  else if ("wait" in a) await page.waitForTimeout(a.wait);
  else if ("mouse_click" in a) await page.mouse.click(a.mouse_click[0], a.mouse_click[1]);
  else if ("key_down" in a) await page.keyboard.down(a.key_down);
  else await page.keyboard.up(a.key_up);
}

/**
 * Load a page in a fresh context and report what a developer would look at:
 * a screenshot, console output, uncaught errors and failed requests. Listeners
 * are attached before navigation so nothing from the first load is missed.
 */
export async function capture(pool: BrowserPool, opts: CaptureOptions): Promise<CaptureResult> {
  if (opts.timeoutMs === undefined) return load(pool, opts, new AbortController().signal);
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new CaptureTimeout("capture timed out"));
      abort.abort();
    }, opts.timeoutMs);
  });
  const loading = load(pool, opts, abort.signal);
  loading.catch(() => {}); // After a timeout nobody waits for it any more.
  try {
    return await Promise.race([loading, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Aborting `signal` closes the browser context, which ends every step in progress. */
function load(pool: BrowserPool, opts: CaptureOptions, signal: AbortSignal): Promise<CaptureResult> {
  const viewport = VIEWPORTS[opts.viewport ?? "desktop"];
  const waitMs = Math.min(Math.max(opts.waitMs ?? 1000, 0), 10_000);
  const contextOptions: BrowserContextOptions = {
    ...viewport,
    serviceWorkers: "block",
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  };

  return pool.withContext(contextOptions, async (ctx) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => void ctx.close().catch(() => {}), { once: true });
    const result: CaptureResult = {
      png: null,
      title: null,
      finalUrl: null,
      console: [],
      errors: [],
      failedRequests: [],
      blocked: [],
      storageState: null,
    };
    let offsite = false;

    // Stop navigations to other sites. Subresources (fonts, CDN scripts) may load.
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && !isAllowedUrl(req.url(), opts.allowedHosts)) {
        push(result.blocked, req.url());
        // 204 No Content keeps the browser on the current page; an abort would show Chrome's error page.
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fallback();
    });

    const page = await ctx.newPage();
    // Route handlers only see the first URL of a redirect chain; catch later hops here.
    page.on("request", (req) => {
      if (
        req.isNavigationRequest() &&
        req.redirectedFrom() !== null &&
        req.frame() === page.mainFrame() &&
        !isAllowedUrl(req.url(), opts.allowedHosts)
      ) {
        offsite = true;
        if (!result.blocked.includes(req.url())) push(result.blocked, req.url());
      }
    });
    page.on("console", (msg) => {
      const loc = msg.location();
      push(result.console, {
        type: msg.type(),
        text: msg.text().slice(0, 2000),
        ...(loc.url ? { location: `${loc.url}:${loc.lineNumber + 1}` } : {}),
      });
    });
    page.on("pageerror", (err) => push(result.errors, (err.stack ?? err.message).slice(0, 4000)));
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "failed";
      push(result.failedRequests, { url: req.url(), method: req.method(), failure });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        push(result.failedRequests, { url: res.url(), method: res.request().method(), status: res.status() });
      }
    });

    try {
      await page.goto(opts.url, { waitUntil: "load", timeout: GOTO_TIMEOUT_MS });
    } catch (err) {
      push(result.errors, `navigation: ${(err as Error).message.split("\n")[0]}`);
    }
    if (waitMs) await page.waitForTimeout(waitMs);

    for (const [i, a] of (opts.actions ?? []).entries()) {
      try {
        await runAction(page, a);
      } catch (err) {
        push(result.errors, `action ${i + 1} ${describe(a)} failed: ${(err as Error).message.split("\n")[0]}`);
        break;
      }
    }
    // Let the last action's effects render.
    if (opts.actions?.length) await page.waitForTimeout(100);

    const finalUrl = page.url();
    if (offsite || !isAllowedUrl(finalUrl, opts.allowedHosts)) {
      // The page left the app's site: report it, but show nothing from the other site.
      push(result.errors, "The page navigated away from the app's own site; that was blocked and nothing from it is shown.");
      return result;
    }
    result.finalUrl = finalUrl;
    result.title = await page.title().catch(() => null);
    if (opts.screenshot !== false) {
      result.png = await page.screenshot({ fullPage: opts.fullPage === true, type: "png" });
    }
    result.storageState = await ctx.storageState();
    return result;
  });
}
