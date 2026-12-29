import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { agentApi } from "@toolchest/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { addressesOf } from "../addresses.js";
import type { AgentClient } from "../apps/agent-client.js";
import type { Terminal } from "../apps/terminal.js";
import { createSession, SESSION_COOKIE } from "../auth/session.js";
import { auditLog } from "../db/schema.js";
import { freePort, insertAppRow, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";
import { createAdmin } from "./admin.js";
import { LogCursor, logLineHtml } from "./routes/logs-sse.js";

let root: string;
let deps: TestDeps;
let server: Server;
let base: string;
let cookie: string;
const ORIGIN = "http://localhost:8080";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-term-"));
  const port = await freePort();
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${port}`,
    TC_PUBLIC_URL: ORIGIN,
    TC_CADDY_PORT: "8080",
    TC_LAN_HOST: "192.168.1.20",
  });
  ({ server } = await startManager(deps));
  base = `127.0.0.1:${port}`;
  createAdmin(deps.db, "admin", "x");
  cookie = `${SESSION_COOKIE}=${createSession(deps.db).id}`;
  insertAppRow(deps, "shop", "running");
  insertAppRow(deps, "idle", "stopped");
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await deps.runtime.close();
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => vi.restoreAllMocks());

/** Open a socket; resolves with the socket once open, or the HTTP status of a refused upgrade. */
function connect(path: string, headers: Record<string, string>): Promise<WebSocket | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}${path}`, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("error", reject);
  });
}

/** A terminal that echoes what it gets, so tests can see bytes go both ways. */
function fakeTerminal() {
  const stream = new PassThrough();
  const term = {
    stream,
    resize: vi.fn(() => Promise.resolve()),
    exitCode: () => Promise.resolve(0),
    close: vi.fn(() => {
      stream.destroy();
      return Promise.resolve();
    }),
  } satisfies Terminal;
  return term;
}

const nextMessage = (ws: WebSocket) =>
  new Promise<string>((resolve) => ws.once("message", (d: Buffer) => resolve(d.toString())));

describe("terminal WebSocket", () => {
  it("lists the public URL origin and the LAN origin", () => {
    expect(addressesOf(deps.config).origins).toEqual([ORIGIN, "http://192.168.1.20:8080"]);
  });

  it("refuses a socket without a session with 401", async () => {
    expect(await connect("/apps/shop/terminal/ws", { origin: ORIGIN })).toBe(401);
  });

  it("refuses a missing or foreign Origin with 403", async () => {
    expect(await connect("/apps/shop/terminal/ws", { cookie })).toBe(403);
    expect(await connect("/apps/shop/terminal/ws", { cookie, origin: "http://evil.example" })).toBe(403);
    expect(await connect("/apps/shop/terminal/ws", { cookie, origin: "http://localhost:9999" })).toBe(403);
  });

  it("refuses unknown and stopped apps", async () => {
    expect(await connect("/apps/nope/terminal/ws", { cookie, origin: ORIGIN })).toBe(404);
    expect(await connect("/apps/idle/terminal/ws", { cookie, origin: ORIGIN })).toBe(409);
  });

  it("bridges bytes both ways, resizes, and closes the shell with the socket", async () => {
    const term = fakeTerminal();
    const open = vi.spyOn(deps.apps, "openTerminal").mockResolvedValue(term);
    const ws = await connect("/apps/shop/terminal/ws", { cookie, origin: "http://192.168.1.20:8080" });
    if (typeof ws === "number") throw new Error(`refused with ${ws}`);
    expect(open).toHaveBeenCalledWith("shop");

    // Sent before the shell is ready: buffered, then applied.
    ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    const echoed = nextMessage(ws);
    ws.send(Buffer.from("ls\r"));
    expect(await echoed).toBe("ls\r");
    await vi.waitFor(() => expect(term.resize).toHaveBeenCalledWith(120, 40));

    // Junk control frames are ignored.
    ws.send("not json");
    ws.send(JSON.stringify({ type: "resize", cols: 0, rows: 5 }));
    ws.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
    await vi.waitFor(() => expect(term.resize).toHaveBeenLastCalledWith(80, 24));
    expect(term.resize).toHaveBeenCalledTimes(2);

    ws.close();
    await vi.waitFor(() => expect(term.close).toHaveBeenCalled());
    const actions = deps.db.select().from(auditLog).all().map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["terminal.open", "terminal.close"]));
  });

  it("closes the socket when the shell exits", async () => {
    const term = fakeTerminal();
    vi.spyOn(deps.apps, "openTerminal").mockResolvedValue(term);
    const ws = await connect("/apps/shop/terminal/ws", { cookie, origin: ORIGIN });
    if (typeof ws === "number") throw new Error(`refused with ${ws}`);
    const closed = new Promise<string>((r) => ws.once("close", (_code, reason) => r(reason.toString())));
    term.stream.end();
    term.stream.destroy();
    expect(await closed).toBe("shell exited");
  });
});

describe("with shell access switched off", () => {
  beforeEach(() => void (deps.config.allowExec = false));
  afterEach(() => void (deps.config.allowExec = true));

  it("refuses the WebSocket and the page, and hides the link", async () => {
    const open = vi.spyOn(deps.apps, "openTerminal");
    expect(await connect("/apps/shop/terminal/ws", { cookie, origin: ORIGIN })).toBe(403);
    expect(open).not.toHaveBeenCalled();
    expect((await fetch(`http://${base}/apps/shop/terminal`, { headers: { cookie } })).status).toBe(403);
    const html = await (await fetch(`http://${base}/apps/shop`, { headers: { cookie } })).text();
    expect(html).toContain("/apps/shop/logs/stream");
    expect(html).not.toContain("/apps/shop/terminal");
  });

  it("refuses in the service too, before it touches the container", async () => {
    const exec = vi.spyOn(deps.runtime, "exec");
    await expect(deps.apps.exec("shop", "true", { timeoutSec: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(deps.apps.openTerminal("shop")).rejects.toMatchObject({ status: 403 });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("terminal page and assets", () => {
  it("serves the terminal page with inline styles allowed only there", async () => {
    const page = await fetch(`http://${base}/apps/shop/terminal`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-ws="/apps/shop/terminal/ws"');
    expect(html).toMatch(/\/static\/xterm\/xterm\.js\?v=/);
    expect(page.headers.get("content-security-policy")).toContain("style-src 'self' 'unsafe-inline'");
    const detail = await fetch(`http://${base}/apps/shop`, { headers: { cookie } });
    expect(detail.headers.get("content-security-policy")).not.toContain("unsafe-inline");
  });

  it("serves the vendored scripts", async () => {
    for (const file of ["xterm/xterm.js", "xterm/addon-fit.js", "xterm/xterm.css", "htmx-ext-sse.js", "terminal.js", "ui.js"]) {
      expect((await fetch(`http://${base}/static/${file}`)).status, file).toBe(200);
    }
    expect((await fetch(`http://${base}/static/xterm/LICENSE`)).status).toBe(404);
  });

  it("links the terminal and the logs stream from a running app's page", async () => {
    const html = await (await fetch(`http://${base}/apps/shop`, { headers: { cookie } })).text();
    expect(html).toContain('href="/apps/shop/terminal"');
    expect(html).toContain('sse-connect="/apps/shop/logs/stream?source=all"');
  });
});

const line = (ts: number, text: string, extra: Partial<agentApi.LogLine> = {}): agentApi.LogLine => ({
  ts,
  source: "vite",
  stream: "stdout",
  text,
  ...extra,
});

describe("logs", () => {
  it("sends each line once even when lines share a millisecond", () => {
    const cur = new LogCursor();
    expect(cur.since).toBeUndefined();
    expect(cur.fresh([line(1, "a"), line(2, "b"), line(2, "c")]).map((l) => l.text)).toEqual(["a", "b", "c"]);
    expect(cur.since).toBe(1);
    // The next poll returns ts >= 2 again, plus a late line at ts 2 and a new one.
    expect(cur.fresh([line(2, "b"), line(2, "c"), line(2, "d"), line(3, "e")]).map((l) => l.text)).toEqual(["d", "e"]);
    expect(cur.fresh([line(3, "e")])).toEqual([]);
  });

  it("escapes log text", () => {
    const html = logLineHtml(line(0, `<img src=x onerror="alert(1)">`, { stream: "stderr", source: "pocketbase" }));
    expect(html).toContain("&#60;img src=x onerror=&#34;alert(1)&#34;&#62;");
    expect(html).toContain("log-stderr");
    expect(html).toContain("00:00:00.000 pocketbase");
  });

  it("streams the tail, then new lines, as SSE", async () => {
    let calls = 0;
    const logs = vi.fn((q: Partial<agentApi.LogsQuery>) => {
      calls++;
      if (q.since === undefined) return Promise.resolve({ lines: [line(10, "first")] });
      return Promise.resolve({ lines: calls >= 3 ? [line(10, "first"), line(11, "second <b>")] : [line(10, "first")] });
    });
    vi.spyOn(deps.apps, "agent").mockReturnValue({ logs } as unknown as AgentClient);

    const ctrl = new AbortController();
    const res = await fetch(`http://${base}/apps/shop/logs/stream?source=vite`, { headers: { cookie }, signal: ctrl.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("second")) text += new TextDecoder().decode((await reader.read()).value as Uint8Array);
    ctrl.abort();
    expect(text.match(/event: lines/g)).toHaveLength(2);
    expect(text).toContain("first");
    expect(text).toContain("second &#60;b&#62;");
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ source: "vite", tail: 200 }));
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ source: "vite", since: 9 }));
  }, 10_000);

  it("swaps the panel for another source and ignores unknown ones", async () => {
    const vite = await (await fetch(`http://${base}/apps/shop/logs/panel?source=vite`, { headers: { cookie } })).text();
    expect(vite).toContain('sse-connect="/apps/shop/logs/stream?source=vite"');
    const bad = await (await fetch(`http://${base}/apps/shop/logs/panel?source=%22x`, { headers: { cookie } })).text();
    expect(bad).toContain('sse-connect="/apps/shop/logs/stream?source=all"');
  });

  it("requires a login", async () => {
    const res = await fetch(`http://${base}/apps/shop/logs/stream`, { redirect: "manual" });
    expect(res.status).toBe(302);
  });
});
