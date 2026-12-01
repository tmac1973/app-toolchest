import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { apps } from "../db/schema.js";
import { freePort, makeDeps, startManager, startTestCaddy, waitFor, type TestDeps } from "../testing/stack.test-helper.js";
import { gitEnv } from "./git.js";
import { createGitToken } from "./tokens.js";

const run = promisify(execFile);
const NAME = `g${process.pid}`;

let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let token: string;
let work: string;

/** Run the git client like a user would, with credentials in the URL and no user config. */
async function gitCli(cwd: string, ...args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run("git", args, {
      cwd,
      env: gitEnv({ GIT_AUTHOR_NAME: "Agent", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "Agent", GIT_COMMITTER_EMAIL: "a@x" }),
    });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    const e = err as { code: number; stdout?: string; stderr?: string };
    return { code: e.code, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

const repoUrl = (tok: string, app = NAME) =>
  `http://toolchest:${tok}@localhost:${deps.config.caddyPort}/git/${app}.git`;
const preview = (path: string) => fetch(`http://${NAME}-preview.localhost:${deps.config.caddyPort}${path}`);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-gitpush-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${await freePort()}`,
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  ({ server } = await startManager(deps));
  const { ready } = await deps.apps.create(NAME, "test");
  await ready;
  token = createGitToken(deps.db, NAME, { kind: "personal", label: "test" }).token;
}, 300_000);

afterAll(async () => {
  server?.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

describe("git over smart HTTP", () => {
  it("refuses access without a token", async () => {
    const res = await fetch(`http://localhost:${deps.config.caddyPort}/git/${NAME}.git/info/refs?service=git-upload-pack`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Basic");
    const clone = await gitCli(root, "clone", `http://localhost:${deps.config.caddyPort}/git/${NAME}.git`, join(root, "nope"));
    expect(clone.code).not.toBe(0);
  });

  it("clones the seeded repo through Caddy", async () => {
    work = join(root, "work");
    const clone = await gitCli(root, "clone", repoUrl(token), work);
    expect(clone.code, clone.out).toBe(0);
    const log = await gitCli(work, "log", "--format=%an|%s");
    expect(log.out.trim()).toBe("App Toolchest|chore: start from web-pocketbase 1.0.0");
    expect(readFileSync(join(work, "AGENTS.md"), "utf8")).toContain("App Toolchest");
  });

  it("a push to main updates the preview within 10 s", async () => {
    const main = join(work, "src", "main.ts");
    writeFileSync(main, readFileSync(main, "utf8").replace("Your app is running", "Pushed from git"));
    await gitCli(work, "commit", "-am", "feat: new heading");
    const push = await gitCli(work, "push", "origin", "main");
    expect(push.code, push.out).toBe(0);
    const sha = (await gitCli(work, "rev-parse", "HEAD")).out.trim();

    await waitFor(
      "preview to serve the pushed code",
      async () => (await (await preview("/src/main.ts")).text()).includes("Pushed from git"),
      10_000,
    );
    await waitFor("preview commit", () => deps.apps.get(NAME)?.previewCommit === sha, 5_000);
  }, 30_000);

  it("a lockfile change makes the agent run npm ci", async () => {
    const agent = deps.apps.agent(NAME);
    const npmCiRuns = async () =>
      (await agent.logs({ source: "job", tail: 2000 })).lines.filter((l) => l.text.includes("$ npm ci")).length;
    const before = await npmCiRuns();

    for (const file of ["package.json", "package-lock.json"]) {
      const p = join(work, file);
      writeFileSync(p, readFileSync(p, "utf8").replace('"name": "app"', '"name": "app-renamed"'));
    }
    await gitCli(work, "commit", "-am", "chore: rename package");
    expect((await gitCli(work, "push", "origin", "main")).code).toBe(0);
    const sha = (await gitCli(work, "rev-parse", "HEAD")).out.trim();

    await waitFor(
      "the sync of this commit to finish",
      async () => {
        const st = await agent.status();
        return st.syncCommit === sha && st.lastJob?.type === "sync" && st.lastJob.status === "succeeded";
      },
      60_000,
    );
    expect(await npmCiRuns()).toBe(before + 1);
    expect((await agent.status()).lastJob?.result).toMatchObject({ installed: true });
  }, 90_000);

  it("rejects a force-push that rewrites main", async () => {
    await gitCli(work, "reset", "--hard", "HEAD~1");
    writeFileSync(join(work, "rewrite.txt"), "x");
    await gitCli(work, "add", "rewrite.txt");
    await gitCli(work, "commit", "-m", "rewrite history");
    const push = await gitCli(work, "push", "--force", "origin", "main");
    expect(push.code).not.toBe(0);
    expect(push.out).toMatch(/non-fast-forward|denied|rejected/i);
  });

  it("refuses a token issued for another app", async () => {
    deps.db
      .insert(apps)
      .values({
        name: "otherapp",
        status: "stopped",
        template: "web-pocketbase",
        templateVersion: "1.0.0",
        previewPort: 1,
        livePort: 2,
        agentPort: 3,
        agentTokenHash: "h",
        agentTokenEnc: "e",
        pbSuperuserEmail: "a@b.c",
        pbSuperuserPasswordEnc: "e",
      })
      .run();
    const other = createGitToken(deps.db, "otherapp", { kind: "personal", label: "x" }).token;
    const res = await fetch(
      `http://localhost:${deps.config.caddyPort}/git/${NAME}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Basic ${Buffer.from(`u:${other}`).toString("base64")}` } },
    );
    expect(res.status).toBe(401);
  });

  it("delete then create again gives a fresh one-commit repo", async () => {
    await deps.apps.delete(NAME, "test");
    expect(deps.repos.exists(NAME)).toBe(false);
    const { ready } = await deps.apps.create(NAME, "test");
    await ready;
    expect(await deps.repos.log(NAME)).toHaveLength(1);
    const html = await (await preview("/")).text();
    expect(html).toContain('<div id="app">');
  }, 300_000);
});
