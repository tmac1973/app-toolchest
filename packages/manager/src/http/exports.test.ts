import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportsDir } from "../apps/paths.js";
import { createSession, SESSION_COOKIE } from "../auth/session.js";
import { apps } from "../db/schema.js";
import { insertAppRow, makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import { createAdmin } from "./admin.js";
import { createApp } from "./server.js";

let root: string;
let deps: TestDeps;
let app: ReturnType<typeof createApp>;
let session: { cookie: string; csrf: string };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-exports-"));
  deps = makeDeps({ TC_DATA_DIR: root });
  app = createApp(deps);
  createAdmin(deps.db, "owner", "unused-hash");
  const s = createSession(deps.db);
  session = { cookie: `${SESSION_COOKIE}=${s.id}`, csrf: s.csrfToken };
  insertAppRow(deps, "alpha");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const get = (path: string, cookie = session.cookie) => app.request(path, { headers: { cookie } });
const start = (fields: Record<string, string> = {}) =>
  app.request("/apps/alpha/export", {
    method: "POST",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
  });
const goLive = () => deps.db.update(apps).set({ liveCommit: "a".repeat(40) }).where(eq(apps.name, "alpha")).run();

it("exports only an app with a live version, and data only from a running app", async () => {
  const create = vi.spyOn(deps.exports, "create").mockResolvedValue({ file: "x.tar.gz", size: 1, createdAt: new Date() });
  expect(await (await get("/apps/alpha")).text()).toMatch(/<button[^>]*disabled[^>]*>\s*Export live version/);
  const refused = await start();
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("has no live version yet");

  goLive();
  expect(await (await get("/apps/alpha")).text()).not.toMatch(/<button[^>]*disabled/);
  expect((await start({ data: "yes" })).status).toBe(409);
  expect(create).not.toHaveBeenCalled();
  expect((await start()).status).toBe(303);
  expect(create).toHaveBeenCalledWith("alpha", "admin", false, expect.anything());
  expect((await start({ _csrf: "wrong" })).status).toBe(403);
});

it("runs one export of an app at a time", async () => {
  goLive();
  vi.spyOn(deps.exports, "create").mockReturnValue(new Promise(() => {}));
  expect((await start()).status).toBe(303);
  expect((await start()).status).toBe(409);
});

it("gives the bundle to the owner only, and nothing else", async () => {
  mkdirSync(exportsDir(root, "alpha"), { recursive: true });
  writeFileSync(join(root, "secret"), "no");
  writeFileSync(join(exportsDir(root, "alpha"), "alpha-aaaaaaa.tar.gz"), "bundle");
  const url = "/apps/alpha/exports/alpha-aaaaaaa.tar.gz";
  expect(await (await get("/apps/alpha")).text()).toContain(`href="${url}"`);
  const res = await get(url);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toBe('attachment; filename="alpha-aaaaaaa.tar.gz"');
  expect(res.headers.get("content-length")).toBe("6");
  expect(await res.text()).toBe("bundle");

  const anonymous = await get(url, "");
  expect(anonymous.status).not.toBe(200);
  expect(await anonymous.text()).not.toContain("bundle");
  for (const other of ["/apps/alpha/exports/..%2F..%2Fsecret", "/apps/alpha/exports/other.tar.gz", "/apps/beta/exports/alpha-aaaaaaa.tar.gz"]) {
    expect((await get(other)).status).toBe(404);
  }
});
