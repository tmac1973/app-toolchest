import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { containerName } from "../apps/paths.js";
import { createSession, SESSION_COOKIE } from "../auth/session.js";
import { freePort, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";
import { createAdmin } from "./admin.js";

/** The web terminal and log stream against a real app container. */

const NAME = `t${process.pid}`;
const run = promisify(execFile);
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let base: string;
let origin: string;
let cookie: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-terminal-"));
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${port}`,
    TC_PUBLIC_URL: origin,
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  ({ server } = await startManager(deps));
  base = `127.0.0.1:${port}`;
  createAdmin(deps.db, "admin", "x");
  cookie = `${SESSION_COOKIE}=${createSession(deps.db).id}`;
  const { ready } = await deps.apps.create(NAME, "test");
  await ready;
  expect(deps.apps.get(NAME)?.status).toBe("running");
}, 300_000);

afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

/** Shells in the container, from `podman top`. */
async function shells(): Promise<string[]> {
  const { stdout } = await run("podman", ["top", containerName(NAME), "args"]);
  return stdout.split("\n").filter((l) => /\bbash\b/.test(l));
}

function open(): Promise<{ ws: WebSocket; output: () => string; waitFor: (s: string) => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}/apps/${NAME}/terminal/ws`, { headers: { cookie, origin } });
    let out = "";
    ws.on("message", (d: Buffer) => (out += d.toString()));
    ws.once("unexpected-response", (_req, res) => reject(new Error(`refused with ${res.statusCode}`)));
    ws.once("error", reject);
    ws.once("open", () =>
      resolve({
        ws,
        output: () => out,
        waitFor: (s) => vi.waitFor(() => expect(out).toContain(s), { timeout: 15_000, interval: 50 }),
      }),
    );
  });
}

describe("web terminal", () => {
  it(
    "runs commands in /app/src, resizes, and leaves no shell behind",
    async () => {
      expect(await shells()).toEqual([]);
      const t = await open();
      try {
        t.ws.send(Buffer.from("echo $((6*7))\r"));
        await t.waitFor("42");

        t.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
        t.ws.send(Buffer.from("stty size; pwd; echo TERM=$TERM\r"));
        await t.waitFor("30 100");
        await t.waitFor("/app/src");
        await t.waitFor("TERM=xterm-256color");
        expect(await shells()).toHaveLength(1);

        // A running foreground job must not keep the shell alive either.
        t.ws.send(Buffer.from("sleep 600\r"));
        await new Promise((r) => setTimeout(r, 300));
      } finally {
        t.ws.close();
      }
      await vi.waitFor(async () => expect(await shells()).toEqual([]), { timeout: 15_000, interval: 250 });
      const { stdout } = await run("podman", ["top", containerName(NAME), "args"]);
      expect(stdout).not.toContain("sleep 600");
    },
    60_000,
  );

  it(
    "closes the socket when the shell exits",
    async () => {
      const t = await open();
      const closed = new Promise<string>((r) => t.ws.once("close", (_c, reason) => r(reason.toString())));
      t.ws.send(Buffer.from("exit 3\r"));
      expect(await closed).toBe("shell exited");
      await vi.waitFor(async () => expect(await shells()).toEqual([]), { timeout: 10_000, interval: 250 });
    },
    30_000,
  );
});

describe("log stream", () => {
  it(
    "pushes new lines as they are written",
    async () => {
      const ctrl = new AbortController();
      const res = await fetch(`http://${base}/apps/${NAME}/logs/stream?source=all`, {
        headers: { cookie },
        signal: ctrl.signal,
      });
      const reader = res.body!.getReader();
      let text = "";
      const read = async (needle: string) => {
        const deadline = Date.now() + 20_000;
        while (!text.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`no "${needle}" in stream:\n${text.slice(-2000)}`);
          text += new TextDecoder().decode((await reader.read()).value as Uint8Array);
        }
      };
      await read("event: lines");
      // A restart makes the processes write fresh lines after the first batch.
      await new Promise((r) => setTimeout(r, 1500));
      const seen = text.length;
      await deps.apps.agent(NAME).restart("vite");
      const deadline = Date.now() + 20_000;
      while (!text.slice(seen).includes("event: lines")) {
        if (Date.now() > deadline) throw new Error(`no new lines after restart:\n${text.slice(-2000)}`);
        text += new TextDecoder().decode((await reader.read()).value as Uint8Array);
      }
      ctrl.abort();
      expect(text.slice(seen)).toContain('<div class="log-line');
    },
    60_000,
  );
});
