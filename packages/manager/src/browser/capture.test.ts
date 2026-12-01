import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capture, type CaptureOptions } from "./capture.js";
import { BrowserPool } from "./pool.js";

/** Pages that log, throw, 404, redirect away and react to clicks. */
const PAGES: Record<string, string> = {
  "/ok": `<title>OK page</title><h1>Hello</h1><script>console.log("hi")</script>`,
  "/log": `<title>Log</title><script>console.error("boom from console")</script>`,
  "/throw": `<title>Throw</title><script>throw new Error("kaboom")</script>`,
  "/img404": `<title>Img</title><img src="/missing.png">`,
  "/click": `<title>Before</title><button id="go" onclick="document.title='After';document.body.style.background='red'">Go</button>
<input id="name"><script>
document.addEventListener("keydown", (e) => { document.title = "key:" + e.key; });
</script>`,
  "/js-away": `<title>Away</title><script>setTimeout(() => { location.href = "http://blocked.invalid/"; }, 10)</script>`,
  "/link-away": `<title>Link</title><a id="out" href="http://blocked.invalid/x">out</a>`,
  "/cookie": `<title>Cookie</title><script>document.title = document.cookie.includes("seen=1") ? "Returning" : "First";
document.cookie = "seen=1; path=/";</script>`,
  "/slow": `<title>Slow</title>`,
};

let server: Server;
let base: string;
let host: string;
const pool = new BrowserPool({ maxContexts: 1, idleMs: 2_000 });

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/redirect-away") return res.writeHead(302, { location: "http://blocked.invalid/" }).end();
    const html = PAGES[path];
    if (!html) return res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body>${html}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});

afterAll(async () => {
  await pool.close();
  server.close();
});

const run = (path: string, opts: Partial<CaptureOptions> = {}) =>
  capture(pool, { url: `${base}${path}`, allowedHosts: [host], waitMs: 50, ...opts });

/** Width from a PNG's IHDR chunk. */
const pngWidth = (png: Buffer) => png.readUInt32BE(16);

describe("capture", { timeout: 30_000 }, () => {
  it("returns a screenshot, title and console output of a clean page", async () => {
    const r = await run("/ok");
    expect(r.title).toBe("OK page");
    expect(r.finalUrl).toBe(`${base}/ok`);
    expect(r.png?.subarray(1, 4).toString()).toBe("PNG");
    expect(pngWidth(r.png!)).toBe(1280);
    expect(r.console).toEqual([expect.objectContaining({ type: "log", text: "hi" })]);
    expect(r.errors).toEqual([]);
    expect(r.failedRequests).toEqual([]);
  });

  it("reports console errors, uncaught errors and 404s", async () => {
    expect((await run("/log")).console).toContainEqual(expect.objectContaining({ type: "error", text: "boom from console" }));
    expect((await run("/throw")).errors[0]).toContain("kaboom");
    const img = await run("/img404");
    expect(img.failedRequests).toContainEqual({ url: `${base}/missing.png`, method: "GET", status: 404 });
  });

  it("runs actions: click, fill and keys", async () => {
    const before = await run("/click");
    const after = await run("/click", { actions: [{ click: "#go" }] });
    expect(before.title).toBe("Before");
    expect(after.title).toBe("After");
    expect(after.png!.equals(before.png!)).toBe(false);

    const keys = await run("/click", { actions: [{ fill: "#name", value: "x" }, { key_down: "ArrowLeft" }, { key_up: "ArrowLeft" }] });
    expect(keys.title).toBe("key:ArrowLeft");
  });

  it("reports a failing action and still returns the page", async () => {
    const r = await run("/click", { actions: [{ click: "#missing" }, { click: "#go" }] });
    expect(r.errors[0]).toMatch(/^action 1 \{"click":"#missing"\} failed/);
    expect(r.title).toBe("Before");
    expect(r.png).not.toBeNull();
  });

  it("blocks script and link navigation to other sites but keeps the page", async () => {
    const js = await run("/js-away", { waitMs: 300 });
    expect(js.blocked).toEqual(["http://blocked.invalid/"]);
    expect(js.title).toBe("Away");
    expect(js.png).not.toBeNull();

    const link = await run("/link-away", { actions: [{ click: "#out" }] });
    expect(link.blocked).toEqual(["http://blocked.invalid/x"]);
    expect(link.finalUrl).toBe(`${base}/link-away`);
  });

  it("shows nothing when a server redirect leaves the site", async () => {
    const r = await run("/redirect-away");
    expect(r.blocked).toContain("http://blocked.invalid/");
    expect(r.png).toBeNull();
    expect(r.title).toBeNull();
    expect(r.errors.join("\n")).toContain("navigated away from the app's own site");
  });

  it("uses the mobile viewport and skips the image when asked", async () => {
    expect(pngWidth((await run("/ok", { viewport: "mobile" })).png!)).toBe(390);
    expect((await run("/ok", { screenshot: false })).png).toBeNull();
  });

  it("starts each call clean unless a storage state is passed back", async () => {
    const first = await run("/cookie");
    expect(first.title).toBe("First");
    expect((await run("/cookie")).title).toBe("First");
    expect((await run("/cookie", { storageState: first.storageState! })).title).toBe("Returning");
  });

  it("queues calls beyond the context limit", async () => {
    const titles = await Promise.all(["/ok", "/log", "/throw"].map((p) => run(p).then((r) => r.title)));
    expect(titles).toEqual(["OK page", "Log", "Throw"]);
  });
});
