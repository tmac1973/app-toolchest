import { beforeEach, describe, expect, it } from "vitest";
import { AppService } from "../apps/service.js";
import { FailureLimiter } from "../auth/rate-limit.js";
import { loadConfig } from "../config.js";
import { openDb, type Db } from "../db/index.js";
import { auditLog } from "../db/schema.js";
import { CaddyAdmin } from "../routing/caddy.js";
import { createRuntime } from "../runtime/index.js";
import { TemplateRegistry } from "../templates/registry.js";
import type { Deps } from "./context.js";
import { createApp } from "./server.js";

const PASSWORD = "a-long-enough-password";

/** Minimal browser: keeps cookies between requests and reads CSRF tokens out of forms. */
class TestClient {
  private cookies = new Map<string, string>();
  constructor(
    private readonly app: ReturnType<typeof createApp>,
    private readonly ip = "203.0.113.7",
  ) {}

  async get(path: string): Promise<Response> {
    return this.send(path, { method: "GET" });
  }

  async post(path: string, form: Record<string, string>): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
  }

  /** GET a page and return the `_csrf` value from its form. */
  async csrfFrom(path: string): Promise<string> {
    const html = await (await this.get(path)).text();
    const match = /name="_csrf" value="([^"]+)"/.exec(html);
    if (!match) throw new Error(`no CSRF token on ${path}`);
    return match[1]!;
  }

  hasCookie(name: string): boolean {
    return this.cookies.has(name);
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-forwarded-for", this.ip);
    if (this.cookies.size > 0) {
      headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await this.app.request(path, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq);
      const value = pair!.slice(eq + 1);
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }
}

let db: Db;
let app: ReturnType<typeof createApp>;

function makeDeps(): Deps {
  db = openDb(":memory:");
  const config = loadConfig({ env: {}, home: "/home/test", configFile: "/nonexistent.toml" });
  const secretKey = Buffer.alloc(32, 1);
  // Nothing in these tests creates apps, so the runtime and Caddy are never called.
  const apps = new AppService({
    config,
    db,
    secretKey,
    runtime: createRuntime(config),
    templates: new TemplateRegistry(),
    caddy: new CaddyAdmin(config),
  });
  return { config, db, secretKey, loginLimiter: new FailureLimiter(5, 60_000), apps };
}

async function setupAdmin(client: TestClient): Promise<Response> {
  const csrf = await client.csrfFrom("/setup");
  return client.post("/setup", { _csrf: csrf, username: "owner", password: PASSWORD, confirm: PASSWORD });
}

beforeEach(() => {
  app = createApp(makeDeps());
});

describe("first-run setup", () => {
  it("redirects / to /setup on an empty database", async () => {
    const res = await new TestClient(app).get("/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/setup");
  });

  it("creates the admin, logs in, and then hides /setup", async () => {
    const client = new TestClient(app);
    const res = await setupAdmin(client);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    expect(client.hasCookie("tc_session")).toBe(true);

    const dash = await client.get("/");
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("No apps yet");

    expect((await client.get("/setup")).status).toBe(404);
    expect((await new TestClient(app).get("/setup")).status).toBe(404);
  });

  it("rejects short or mismatched passwords", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/setup");
    const short = await client.post("/setup", { _csrf: csrf, username: "owner", password: "short", confirm: "short" });
    expect(short.status).toBe(400);
    expect(await short.text()).toContain("at least 12");
    const mismatch = await client.post("/setup", {
      _csrf: csrf,
      username: "owner",
      password: PASSWORD,
      confirm: PASSWORD + "x",
    });
    expect(mismatch.status).toBe(400);
    expect((await client.get("/")).headers.get("location")).toBe("/setup");
  });
});

describe("login and logout", () => {
  beforeEach(async () => {
    await setupAdmin(new TestClient(app));
  });

  it("redirects anonymous visitors to /login with next", async () => {
    const res = await new TestClient(app).get("/?tab=x");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2F%3Ftab%3Dx");
  });

  it("rejects a wrong password without a session cookie", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/login");
    const res = await client.post("/login", { _csrf: csrf, username: "owner", password: "wrong-password-123" });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Wrong username or password");
    expect(client.hasCookie("tc_session")).toBe(false);
  });

  it("rejects an unknown username the same way", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/login");
    const res = await client.post("/login", { _csrf: csrf, username: "someone", password: PASSWORD });
    expect(res.status).toBe(401);
  });

  it("logs in with the right password and follows a safe next", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/login");
    const res = await client.post("/login", { _csrf: csrf, username: "owner", password: PASSWORD, next: "/apps" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/apps");
    expect(client.hasCookie("tc_session")).toBe(true);
    expect((await client.get("/")).status).toBe(200);
  });

  it("ignores an off-site next", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/login");
    const res = await client.post("/login", {
      _csrf: csrf,
      username: "owner",
      password: PASSWORD,
      next: "//evil.example/",
    });
    expect(res.headers.get("location")).toBe("/");
  });

  it("logs out and ends the session", async () => {
    const client = new TestClient(app);
    const loginCsrf = await client.csrfFrom("/login");
    await client.post("/login", { _csrf: loginCsrf, username: "owner", password: PASSWORD });
    const csrf = await client.csrfFrom("/");
    const res = await client.post("/logout", { _csrf: csrf });
    expect(res.headers.get("location")).toBe("/login");
    expect((await client.get("/")).status).toBe(302);
  });

  it("blocks an IP after 5 failed logins", async () => {
    const client = new TestClient(app, "198.51.100.9");
    const csrf = await client.csrfFrom("/login");
    for (let i = 0; i < 5; i++) {
      await client.post("/login", { _csrf: csrf, username: "owner", password: "nope-nope-nope" });
    }
    const blocked = await client.post("/login", { _csrf: csrf, username: "owner", password: PASSWORD });
    expect(blocked.status).toBe(429);
    const other = new TestClient(app, "198.51.100.10");
    const otherCsrf = await other.csrfFrom("/login");
    expect((await other.post("/login", { _csrf: otherCsrf, username: "owner", password: PASSWORD })).status).toBe(
      303,
    );
  });

  it("audits setup, login failures and logins", async () => {
    const client = new TestClient(app);
    const csrf = await client.csrfFrom("/login");
    await client.post("/login", { _csrf: csrf, username: "owner", password: "wrong-password-123" });
    await client.post("/login", { _csrf: csrf, username: "owner", password: PASSWORD });
    const actions = db.select().from(auditLog).all().map((r) => r.action);
    expect(actions).toEqual(["admin.setup", "admin.login_failed", "admin.login"]);
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toContain(PASSWORD);
  });
});

describe("CSRF", () => {
  it("returns 403 for a POST without a token", async () => {
    const client = new TestClient(app);
    await client.get("/setup");
    const res = await client.post("/setup", { username: "owner", password: PASSWORD, confirm: PASSWORD });
    expect(res.status).toBe(403);
  });

  it("returns 403 for a wrong token, and for logout without one", async () => {
    const client = new TestClient(app);
    await setupAdmin(client);
    expect((await client.post("/logout", { _csrf: "forged" })).status).toBe(403);
    expect((await client.post("/logout", {})).status).toBe(403);
    expect((await client.get("/")).status).toBe(200);
  });
});

describe("static and headers", () => {
  it("serves only listed static files", async () => {
    const client = new TestClient(app);
    const js = await client.get("/static/htmx.min.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await client.get("/static/app.css")).status).toBe(200);
    expect((await client.get("/static/..%2Fpackage.json")).status).toBe(404);
    expect((await client.get("/static/secret.key")).status).toBe(404);
  });

  it("sends a strict CSP", async () => {
    const res = await new TestClient(app).get("/setup");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});
