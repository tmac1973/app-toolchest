import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitEnv } from "./git.js";
import { RepoStore } from "./repos.js";

let root: string;
let repos: RepoStore;
let starter: string;

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    encoding: "utf8",
  }).trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-repos-"));
  repos = new RepoStore(join(root, "data"));
  starter = join(root, "starter");
  mkdirSync(join(starter, "src"), { recursive: true });
  writeFileSync(join(starter, "package.json"), "{}");
  writeFileSync(join(starter, "src", "main.ts"), "v1");
  writeFileSync(join(starter, ".gitignore"), "node_modules\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Clone the bare repo locally, let `edit` change it, commit and push to main. */
function pushChange(app: string, edit: (dir: string) => void, message = "change"): string {
  const work = mkdtempSync(join(root, "work-"));
  gitIn(root, "clone", "--quiet", repos.path(app), work);
  edit(work);
  gitIn(work, "add", "--all");
  gitIn(work, "commit", "--quiet", "-m", message);
  gitIn(work, "push", "--quiet", "origin", "main");
  return gitIn(work, "rev-parse", "HEAD");
}

describe("RepoStore", () => {
  it("init makes one commit on main with the starter files and push policy", async () => {
    const sha = await repos.init("demo", starter, "chore: start");
    expect(await repos.resolve("demo", "main")).toBe(sha);
    const log = await repos.log("demo");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ sha, author: "App Toolchest", subject: "chore: start" });
    const files = gitIn(root, "--git-dir", repos.path("demo"), "ls-tree", "-r", "--name-only", "main").split("\n");
    expect(files.sort()).toEqual([".gitignore", "package.json", "src/main.ts"]);
    const cfg = (k: string) => gitIn(root, "--git-dir", repos.path("demo"), "config", k);
    expect([cfg("receive.denyNonFastForwards"), cfg("receive.denyDeletes"), cfg("http.receivepack")]).toEqual([
      "true",
      "true",
      "true",
    ]);
    await expect(repos.init("demo", starter, "again")).rejects.toThrow(/already exists/);
  });

  it("initEmpty takes any history first, and refuses a force push after that", { timeout: 20_000 }, async () => {
    await repos.initEmpty("demo");
    expect(await repos.isEmpty("demo")).toBe(true);
    expect(await repos.isEmpty("missing")).toBe(false);
    expect(await repos.log("demo")).toEqual([]);

    const work = join(root, "project");
    gitIn(root, "init", "--quiet", "--initial-branch", "trunk", work);
    for (const n of ["one", "two", "three"]) gitIn(work, "commit", "--quiet", "--allow-empty", "-m", n);
    const push = (...args: string[]) => gitIn(work, "push", "--quiet", repos.path("demo"), ...args);
    push("HEAD:other");
    expect(await repos.isEmpty("demo")).toBe(true);
    push("HEAD:main");
    expect(await repos.isEmpty("demo")).toBe(false);
    expect((await repos.log("demo")).map((c) => c.subject)).toEqual(["three", "two", "one"]);

    gitIn(work, "commit", "--quiet", "--amend", "--allow-empty", "-m", "rewritten");
    expect(() => push("--force", "HEAD:main")).toThrow(/non-fast-forward/);
  });

  it("readFile follows links inside the commit only", { timeout: 20_000 }, async () => {
    await repos.init("demo", starter, "start");
    writeFileSync(join(root, "secret"), "host file");
    const sha = pushChange("demo", (w) => {
      writeFileSync(join(w, "CLAUDE.md"), "# Guide\n\nText");
      symlinkSync("CLAUDE.md", join(w, "inside.md"));
      symlinkSync(join(root, "secret"), join(w, "absolute.md"));
      symlinkSync("../secret", join(w, "parent.md"));
      symlinkSync("gone.md", join(w, "dangling.md"));
    });
    const read = (path: string) => repos.readFile("demo", sha, path);
    expect(await read("CLAUDE.md")).toBe("# Guide\n\nText");
    expect(await read("inside.md")).toBe("# Guide\n\nText");
    for (const path of ["absolute.md", "parent.md", "dangling.md", "none.md", "src"]) expect(await read(path), path).toBeNull();
  });

  it("ignores the host user's git config", async () => {
    // A global config that would break commits (signing) must not matter.
    const home = join(root, "home");
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[commit]\n\tgpgsign = true\n[user]\n\tsigningkey = NOPE\n");
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      await expect(repos.init("signed", starter, "x")).resolves.toMatch(/^[0-9a-f]{40}$/);
    } finally {
      process.env.HOME = prev;
    }
  });

  it("checkout tracks deletions, keeps untracked files and never moves HEAD", async () => {
    const first = await repos.init("demo", starter, "start");
    const dest = join(root, "dest");
    const index = join(root, "index-src");
    await repos.checkout("demo", first, dest, index);
    expect(readFileSync(join(dest, "src", "main.ts"), "utf8")).toBe("v1");
    mkdirSync(join(dest, "node_modules"));
    writeFileSync(join(dest, "node_modules", "dep.js"), "keep me");

    const second = pushChange("demo", (w) => {
      writeFileSync(join(w, "src", "main.ts"), "v2");
      rmSync(join(w, "package.json"));
      writeFileSync(join(w, "src", "new.ts"), "new");
    });
    await repos.checkout("demo", second, dest, index);
    expect(readFileSync(join(dest, "src", "main.ts"), "utf8")).toBe("v2");
    expect(existsSync(join(dest, "src", "new.ts"))).toBe(true);
    expect(existsSync(join(dest, "package.json"))).toBe(false);
    expect(readFileSync(join(dest, "node_modules", "dep.js"), "utf8")).toBe("keep me");
    expect(gitIn(root, "--git-dir", repos.path("demo"), "symbolic-ref", "HEAD")).toBe("refs/heads/main");

    // A second target with its own index is independent.
    const build = join(root, "build");
    await repos.checkout("demo", first, build, join(root, "index-build"));
    expect(readFileSync(join(build, "src", "main.ts"), "utf8")).toBe("v1");
    expect(readFileSync(join(dest, "src", "main.ts"), "utf8")).toBe("v2");
  });

  it("resolve returns null for unknown refs, log is newest first", async () => {
    await repos.init("demo", starter, "first");
    pushChange("demo", (w) => writeFileSync(join(w, "a"), "a"), "second");
    expect(await repos.resolve("demo", "nope")).toBeNull();
    expect((await repos.log("demo")).map((c) => c.subject)).toEqual(["second", "first"]);
    expect(await repos.log("missing")).toEqual([]);
  });

  it("remove deletes the repo", async () => {
    await repos.init("demo", starter, "x");
    repos.remove("demo");
    expect(repos.exists("demo")).toBe(false);
  });
});
