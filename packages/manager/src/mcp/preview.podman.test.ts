import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { gitEnv } from "../git/git.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";

/** preview_* tools through MCP against a real app behind a real Caddy. Git runs async (see mcp-runtime.podman.test.ts). Shell access is off here, to prove the normal work does not need it. */

const NAME = `v${process.pid}`;
const LONG = { timeout: 300_000 };
const run = promisify(execFile);
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let client: Client;
let work: string;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args }, undefined, LONG)) as { isError?: boolean; content: Content[] };
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  const image = res.content.find((c) => c.type === "image");
  return { json: JSON.parse(text) as Record<string, unknown>, png: image ? Buffer.from(image.data, "base64") : null, image };
}

async function finish(started: { json: Record<string, unknown> }): Promise<Record<string, unknown>> {
  for (;;) {
    const { json } = await call("job_status", { job_id: started.json.job_id });
    if (json.status !== "queued" && json.status !== "running") return json;
  }
}

const git = (...args: string[]) =>
  run("git", args, {
    cwd: work,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
  });

/** A page backed by PocketBase auth: signs up and in from a form, title shows who is signed in. */
const LOGIN_PAGE = `import { pb } from "./pb.ts";

const app = document.querySelector<HTMLDivElement>("#app")!;

function render(): void {
  const email = pb.authStore.isValid ? String(pb.authStore.record?.email ?? "") : "";
  document.title = email ? \`Signed in as \${email}\` : "Signed out";
  app.innerHTML = email
    ? \`<p id="who">Hello \${email}</p>\`
    : \`<form id="login"><input name="email"><input name="password" type="password"><button type="submit">Sign in</button></form>\`;
  document.querySelector<HTMLFormElement>("#login")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const data = new FormData(e.target as HTMLFormElement);
    const email = String(data.get("email"));
    const password = String(data.get("password"));
    void pb
      .collection("users")
      .create({ email, password, passwordConfirm: password })
      .catch(() => undefined)
      .then(() => pb.collection("users").authWithPassword(email, password))
      .then(render);
  });
}
render();
`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-preview-"));
  const port = await freePort();
  deps = makeDeps({
    TC_ALLOW_EXEC: "0",
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${port}`,
    TC_PUBLIC_URL: `http://127.0.0.1:${port}`,
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  ({ server } = await startManager(deps));
  const { accessToken } = await issueTestToken(deps, { createApps: true });
  client = new Client({ name: "test-harness", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  expect((await finish(await call("apps_create", { name: NAME }))).status).toBe("succeeded");
  const conn = (await call("app_connect", { app: NAME })).json as { clone_command: string };
  await run("sh", ["-c", conn.clone_command], { cwd: root, env: gitEnv() });
  work = join(root, NAME);
}, 300_000);

afterAll(async () => {
  await client?.close();
  server?.close();
  await deps.browser.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

/** Width from a PNG's IHDR chunk. */
const pngWidth = (png: Buffer) => png.readUInt32BE(16);

describe("preview tools against a real app", () => {
  it(
    "screenshots the starter page on desktop and mobile",
    async () => {
      const shot = await call("preview_screenshot", { app: NAME });
      expect(shot.image?.mimeType).toBe("image/png");
      expect(pngWidth(shot.png!)).toBe(1280);
      expect(shot.json).toMatchObject({ title: "New app", ok: true, errors: [], failedRequests: [] });

      const mobile = await call("preview_screenshot", { app: NAME, viewport: "mobile" });
      expect(pngWidth(mobile.png!)).toBe(390);

      const check = await call("preview_console", { app: NAME });
      expect(check.png).toBeNull();
      expect(check.json).toMatchObject({ ok: true, title: "New app" });
    },
    LONG.timeout,
  );

  it(
    "reports the live site's 503 before the first promote",
    async () => {
      const live = await call("preview_console", { app: NAME, target: "live" });
      expect(live.json.ok).toBe(false);
      expect(live.json.failedRequests).toContainEqual(expect.objectContaining({ status: 503 }));
    },
    LONG.timeout,
  );

  it(
    "keeps a PocketBase login across calls with a named session",
    async () => {
      writeFileSync(join(work, "src", "main.ts"), LOGIN_PAGE);
      await git("commit", "--quiet", "-am", "feat: login page");
      await git("push", "--quiet", "toolchest", "main");
      const sha = (await git("rev-parse", "HEAD")).stdout.trim();
      const deadline = Date.now() + 120_000;
      while ((await call("app_sync_status", { app: NAME })).json.syncedCommit !== sha) {
        if (Date.now() > deadline) throw new Error("push was not synced");
        await new Promise((r) => setTimeout(r, 500));
      }

      const login = await call("preview_screenshot", {
        app: NAME,
        session: "alice",
        actions: [
          { fill: "input[name=email]", value: "alice@example.com" },
          { fill: "input[name=password]", value: "alice-pass-123" },
          { click: "button[type=submit]" },
          { wait: 2000 },
        ],
      });
      expect(login.json).toMatchObject({ title: "Signed in as alice@example.com", errors: [] });

      const again = await call("preview_console", { app: NAME, session: "alice" });
      expect(again.json.title).toBe("Signed in as alice@example.com");

      const fresh = await call("preview_console", { app: NAME });
      expect(fresh.json.title).toBe("Signed out");
    },
    LONG.timeout,
  );

  it(
    "promotes with shell access switched off",
    async () => {
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("app_exec");
      expect(await finish(await call("app_promote", { app: NAME }))).toMatchObject({ status: "succeeded" });
      const live = await call("preview_screenshot", { app: NAME, target: "live" });
      expect(live.json).toMatchObject({ ok: true, title: "Signed out" });
    },
    LONG.timeout,
  );
});
