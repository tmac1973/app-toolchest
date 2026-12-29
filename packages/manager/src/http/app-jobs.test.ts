import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE } from "../auth/session.js";
import { JobFailure } from "../jobs/types.js";
import { insertAppRow, makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import { AppDetailPage } from "../ui/pages/app-detail.js";
import { createAdmin } from "./admin.js";
import { createApp } from "./server.js";

let deps: TestDeps;
let app: ReturnType<typeof createApp>;
let session: { cookie: string; csrf: string };

beforeEach(() => {
  deps = makeDeps({ TC_DATA_DIR: "/nonexistent/tc-data" });
  app = createApp(deps);
  createAdmin(deps.db, "owner", "unused-hash");
  const s = createSession(deps.db);
  session = { cookie: `${SESSION_COOKIE}=${s.id}`, csrf: s.csrfToken };
  insertAppRow(deps, "alpha");
  insertAppRow(deps, "beta");
});

const get = (path: string) => app.request(path, { headers: { cookie: session.cookie } });
const post = (path: string, csrf = session.csrf) =>
  app.request(path, {
    method: "POST",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf }).toString(),
  });

/** A client's promote that runs until somebody cancels it. */
const clientPromote = () =>
  deps.jobs.start({ type: "promote", app: "alpha", actor: "client:x", clientId: "x" }, (ctx) => {
    ctx.step("build");
    return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new JobFailure("Cancelled."))));
  });

describe("jobs on the app page", () => {
  it("shows a client's job with its step, and the owner can cancel it", async () => {
    const job = clientPromote();
    await expect.poll(() => deps.jobs.get(job.id)?.step).toBe("build");
    const running = await get("/apps/alpha/jobs");
    expect(running.headers.get("hx-refresh")).toBeNull();
    const html = await running.text();
    expect(html).toContain("is running: build");
    expect(html).toContain(`/apps/alpha/jobs/${job.id}/cancel`);

    const res = await post(`/apps/alpha/jobs/${job.id}/cancel`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/apps/alpha?job=${job.id}`);
    expect((await deps.jobs.wait(job.id, 1000))?.status).toBe("cancelled");

    // Nothing runs any more: the page is told to reload, and the outcome stays visible there.
    const ended = await get(`/apps/alpha/jobs?job=${job.id}`);
    expect(ended.headers.get("hx-refresh")).toBe("true");
    expect(await ended.text()).toContain("was cancelled");
  });

  it("needs a CSRF token and the right app to cancel", async () => {
    const job = clientPromote();
    expect((await post(`/apps/alpha/jobs/${job.id}/cancel`, "wrong")).status).toBe(403);
    expect((await post(`/apps/beta/jobs/${job.id}/cancel`)).status).toBe(404);
    expect(deps.jobs.active("alpha")).toHaveLength(1);
    deps.jobs.cancel(job.id);
  });
});

describe("upgrades on the web pages", () => {
  it("offers one for an app on an older template version, and only there", async () => {
    // Test rows are on 1.0.0; the registry has something newer.
    const newest = deps.templates.get("web-pocketbase").version;
    expect(await (await get("/")).text()).toContain("badge-update");
    const page = await (await get("/apps/alpha")).text();
    expect(page).toContain(`Update available: 1.0.0 → ${newest}`);
    expect(page).toContain('action="/apps/alpha/upgrade"');

    deps.apps.setTemplateVersion("alpha", newest);
    deps.apps.setTemplateVersion("beta", "99.0.0");
    expect(await (await get("/")).text()).not.toContain("badge-update");
    expect(await (await get("/apps/beta")).text()).not.toContain("/upgrade");
    const refused = await post("/apps/alpha/upgrade");
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("already has the newest template version");
  });

  it("shows no controls while an app is upgrading", async () => {
    deps.apps.setStatus("alpha", "upgrading", null);
    const page = await (await get("/apps/alpha")).text();
    expect(page).toContain("badge-upgrading");
    expect(page).toContain('hx-get="/apps/alpha/status"');
    for (const action of ["upgrade", "start", "stop", "delete"]) expect(page).not.toContain(`action="/apps/alpha/${action}"`);
    expect((await get("/apps/alpha/status")).headers.get("hx-refresh")).toBeNull();
  });
});

describe("templates on the web pages", () => {
  const create = (fields: Record<string, string>) =>
    app.request("/apps", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
    });
  const chosen = (html: string) => [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].filter(([t]) => t.includes("checked")).map(([t]) => /value="([^"]*)"/.exec(t)?.[1]);

  it("the create form offers each template and keeps the choice after an error", async () => {
    const page = await (await get("/")).text();
    for (const t of deps.templates.list()) {
      expect(page).toContain(t.title);
      expect(page).toContain(t.description);
    }
    expect(chosen(page)).toEqual(["web-pocketbase"]);
    const taken = await create({ name: "alpha", template: "static" });
    expect(taken.status).toBe(409);
    expect(chosen(await taken.text())).toEqual(["static"]);
    expect((await create({ name: "gamma", template: "nope" })).status).toBe(400);
    expect(deps.apps.get("gamma")).toBeNull();
  });

  it("creates the app from the chosen template", async () => {
    // Only the row: setting up the container needs Podman.
    const provision = vi.spyOn(deps.apps, "provision").mockResolvedValue();
    expect((await create({ name: "game", template: "static" })).status).toBe(303);
    expect((await create({ name: "notes" })).status).toBe(303);
    expect(deps.apps.get("game")).toMatchObject({ template: "static", backend: "none" });
    expect(deps.apps.get("notes")).toMatchObject({ template: "web-pocketbase" });
    expect(provision).toHaveBeenCalledTimes(2);
  });

  it("an app without a backend has no data or backup sections", async () => {
    insertAppRow(deps, "game", "stopped", "static");
    const page = await (await get("/apps/game")).text();
    expect(page).toContain("<h2>Live</h2>");
    expect(page).not.toMatch(/<h2>(Backups|Preview data)|backs up|database|migration/);
    expect(await (await get("/apps/alpha")).text()).toMatch(/<h2>Backups[^]*database/);
  });
});

describe("copying live data to preview", () => {
  it("is offered only where preview and live have separate data", async () => {
    const view = { ...deps.apps.get("alpha")!, status: "running" as const };
    const page = async (splitData: boolean) => {
      const live = { promotions: [], backups: [], backupsLive: true, splitData, exported: null };
      const ui = new Hono().get("/", (c) => c.html(AppDetailPage({ app: view, csrf: "c", shell: true, live })));
      return (await ui.request("/")).text();
    };
    expect(await page(true)).toContain('action="/apps/alpha/copy-data"');
    expect(await page(false)).not.toContain("copy-data");
    // Test rows are on 1.0.0, so the upgrade card says what changes.
    expect(await page(false)).toContain("preview and live have separate data");
  });

  const copy = (fields: Record<string, string>) =>
    app.request("/apps/alpha/copy-data", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
    });

  it("needs the box ticked and a running app", async () => {
    const unconfirmed = await copy({});
    expect(unconfirmed.status).toBe(400);
    expect(await unconfirmed.text()).toContain("Tick the box");
    expect((await copy({ confirm: "replace" })).status).toBe(409);
    expect((await post("/apps/alpha/copy-data", "wrong")).status).toBe(403);
    expect(deps.jobs.active("alpha")).toEqual([]);
  });
});

it("every full page has a doctype, and fragments for htmx have none", async () => {
  for (const path of ["/", "/apps/alpha", "/connections", "/login"]) {
    const res = await app.request(path, { headers: path === "/login" ? {} : { cookie: session.cookie } });
    expect(await res.text(), path).toMatch(/^<!doctype html><html/);
  }
  deps.apps.setStatus("alpha", "running", null);
  expect(await (await get("/apps/alpha/terminal")).text()).toMatch(/^<!doctype html><html/);
  expect(await (await get("/apps/alpha/status")).text()).not.toContain("doctype");
});
