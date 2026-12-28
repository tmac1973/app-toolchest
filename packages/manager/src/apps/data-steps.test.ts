import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promotions } from "../db/schema.js";
import { gitEnv } from "../git/git.js";
import { insertAppRow, makeDeps, type TestDeps } from "../testing/stack.test-helper.js";
import { dataSteps, type DataStep } from "./data-steps.js";
import { appPaths, type AppPaths } from "./paths.js";

const APP = "old";
let root: string;
let deps: TestDeps;
let paths: AppPaths;
let step: DataStep;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-steps-"));
  deps = makeDeps({ TC_DATA_DIR: join(root, "data") });
  insertAppRow(deps, APP);
  await deps.repos.init(APP, deps.templates.get("web-pocketbase").starterDir, "start");
  paths = appPaths(deps.config.dataDir, APP);
  for (const d of [join(paths.pb_data, "backups"), join(paths.pb_data, "storage", "x"), paths.live]) mkdirSync(d, { recursive: true });
  writeFileSync(join(paths.pb_data, "data.db"), "users");
  writeFileSync(join(paths.pb_data, "storage", "x", "photo.png"), "png");
  writeFileSync(join(paths.pb_data, "backups", "b.zip"), "zip");
  step = dataSteps(deps).find((s) => s.to === "2.0.0")!;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Push a commit with this migration, and record a promotion of it; the release is on disk unless pruned. */
function promoted(migration: string, status: "live" | "superseded" | "failed", pruned = false): string {
  const work = mkdtempSync(join(root, "w-"));
  const env = gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  git("clone", "--quiet", deps.repos.path(APP), ".");
  mkdirSync(join(work, "pb_migrations"), { recursive: true });
  writeFileSync(join(work, "pb_migrations", migration), migration);
  git("add", "--all");
  git("commit", "--quiet", "-m", migration);
  git("push", "--quiet", "origin", "main");
  const commit = git("rev-parse", "HEAD");
  if (!pruned) mkdirSync(join(paths.live, "releases", commit), { recursive: true });
  deps.db.insert(promotions).values({ appName: APP, commit, status }).run();
  return commit;
}

const migrationsOf = (commit: string) => readdirSync(join(paths.live, "backend", commit, "pb_migrations")).filter((f) => f.endsWith(".js"));

describe("the step to web-pocketbase 2.0.0", () => {
  it("copies the data for preview, and gives each release that can be live its own migrations", async () => {
    const first = promoted("1_a.js", "superseded");
    const pruned = promoted("2_b.js", "superseded", true);
    const live = promoted("3_c.js", "live");
    const failed = promoted("4_d.js", "failed");
    await step.up({ name: APP, paths });

    expect(readFileSync(join(paths.pb_data_preview, "data.db"), "utf8")).toBe("users");
    expect(readFileSync(join(paths.pb_data_preview, "storage", "x", "photo.png"), "utf8")).toBe("png");
    expect(existsSync(join(paths.pb_data_preview, "backups"))).toBe(false);
    expect(readdirSync(join(paths.live, "backend")).sort()).toEqual([first, live].sort());
    expect(migrationsOf(first)).toEqual(["1_a.js"]);
    expect(migrationsOf(live)).toEqual(["1_a.js", "2_b.js", "3_c.js"]);
    for (const c of [pruned, failed]) expect(existsSync(join(paths.live, "backend", c))).toBe(false);
  });

  it("can run again, and down removes only what it added", async () => {
    await step.up({ name: APP, paths });
    expect(existsSync(join(paths.live, "backend"))).toBe(false); // Nothing was ever promoted.
    await step.up({ name: APP, paths });
    await step.down({ name: APP, paths });
    await step.down({ name: APP, paths });
    expect(existsSync(paths.pb_data_preview)).toBe(false);
    expect(readdirSync(paths.pb_data).sort()).toEqual(["backups", "data.db", "storage"]);
  });
});
