import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TemplateManifest } from "@toolchest/shared/template";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent } from "./agent.js";
import { NoBackend } from "./backends/none.js";
import { contractProblems } from "./contract.js";
import { makeEnv, SHA_A, SHA_B, waitFor, type TestEnv } from "./env.test-helper.js";

const TEMPLATES = fileURLToPath(new URL("../../../templates/", import.meta.url));

describe("template contracts", () => {
  it.each(readdirSync(TEMPLATES))("the starter of %s keeps its own", async (id) => {
    const { contract } = TemplateManifest.parse(JSON.parse(readFileSync(join(TEMPLATES, id, "template.json"), "utf8")));
    expect(await contractProblems(join(TEMPLATES, id, "starter"), contract)).toEqual([]);
  });
});

describe("a repository that does not fit", { timeout: 30_000 }, () => {
  let env: TestEnv;
  let agent: Agent;
  const src = (name: string, content?: string) => {
    if (content === undefined) rmSync(join(env.config.srcDir, name), { recursive: true });
    else writeFileSync(join(env.config.srcDir, name), content);
  };
  const sync = async (sha = SHA_A) => agent.jobs.wait(agent.enqueueSync(sha).id);
  const vite = async () => (await agent.status()).processes.find((p) => p.name === "vite");

  beforeEach(async () => {
    env = await makeEnv();
    agent = new Agent(env.config, env.logs, new NoBackend(env.config), {
      ...env.template,
      contract: { files: ["package.json", "package-lock.json", "server/index.ts"], scripts: ["dev", "build"] },
    });
  });
  afterEach(async () => {
    await agent.shutdown();
    await env.cleanup();
  });

  it("fails before installing, with everything that is missing in one message", async () => {
    src("package.json", JSON.stringify({ scripts: { dev: " " } }));
    src("package-lock.json");
    mkdirSync(join(env.config.srcDir, "server", "index.ts"), { recursive: true }); // Not a file.
    const job = await sync();
    expect(job.status).toBe("failed");
    for (const part of ["package-lock.json is missing", "server/index.ts is missing", 'no "dev" script', 'no "build" script', "template_guide"]) {
      expect(job.error).toContain(part);
    }
    expect(env.npmCalls()).toEqual([]);
    expect(await agent.status()).toMatchObject({ syncCommit: null });

    await expect(agent.restart("vite")).rejects.toThrow(/cannot run yet/);
    await agent.restart("all");
    expect(await vite()).toMatchObject({ wanted: false });

    src("package.json", "{ nope");
    expect((await sync()).error).toContain("package.json is not valid JSON");
    src("package.json");
    expect((await sync()).error).toContain("package.json is missing");
  });

  it("fails when the preview cannot be reached from outside, and the next push recovers", async () => {
    mkdirSync(join(env.config.srcDir, "server"));
    src("server/index.ts", "");
    src("LOCAL_ONLY", "");
    const hidden = await sync();
    expect(hidden.status).toBe("failed");
    expect(hidden.error).toMatch(/does not answer on port \d+ after 3 s.*host: true.*strictPort: true/);
    expect(hidden.logTail.join("\n")).toContain("vite: VITE ready");

    src("LOCAL_ONLY");
    expect(await sync(SHA_B)).toMatchObject({ status: "succeeded", error: null });
    expect(await agent.status()).toMatchObject({ syncCommit: SHA_B });
    // It stays up over a push that changes nothing for it.
    const { pid } = (await vite())!;
    await sync(SHA_A);
    expect((await vite())!.pid).toBe(pid);
  });

  it("fails at once when npm run dev exits", async () => {
    mkdirSync(join(env.config.srcDir, "server"));
    src("server/index.ts", "");
    src("FAIL_DEV", "");
    const job = await sync();
    expect(job.error).toContain("npm run dev exited");
    expect(job.logTail.join("\n")).toContain("fake config error");
    src("FAIL_DEV");
    expect((await sync(SHA_B)).status).toBe("succeeded");
    await waitFor(async () => (await vite())?.state === "running");
  });
});
