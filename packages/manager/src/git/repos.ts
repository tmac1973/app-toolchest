import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git.js";

export const MAIN = "main";

const AUTHOR = {
  GIT_AUTHOR_NAME: "App Toolchest",
  GIT_AUTHOR_EMAIL: "toolchest@localhost",
  GIT_COMMITTER_NAME: "App Toolchest",
  GIT_COMMITTER_EMAIL: "toolchest@localhost",
};

export interface CommitInfo {
  sha: string;
  author: string;
  date: Date;
  subject: string;
}

/** Bare git repos, one per app, at `<dataDir>/repos/<app>.git`. */
export class RepoStore {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, "repos");
  }

  path(app: string): string {
    return join(this.root, `${app}.git`);
  }

  exists(app: string): boolean {
    return existsSync(this.path(app));
  }

  /**
   * Create the bare repo without commits. The first push may bring any
   * history. After that, pushes may not rewrite or delete it (no force-push
   * to main).
   */
  async initEmpty(app: string): Promise<void> {
    const dir = this.path(app);
    if (existsSync(dir)) throw new Error(`Repository ${dir} already exists`);
    mkdirSync(this.root, { recursive: true });
    await git(["init", "--bare", "--quiet", "--initial-branch", MAIN, dir]);
    for (const [key, value] of [
      ["receive.denyNonFastForwards", "true"],
      ["receive.denyDeletes", "true"],
      ["http.receivepack", "true"],
      ["http.uploadpack", "true"],
      ["core.logAllRefUpdates", "true"],
    ] as const) {
      await git(["--git-dir", dir, "config", key, value]);
    }
  }

  /** `initEmpty`, then one commit holding `starterDir` on `main`. Returns its sha. */
  async init(app: string, starterDir: string, message: string): Promise<string> {
    await this.initEmpty(app);
    const dir = this.path(app);

    // Build the first commit straight into the bare repo with a temp index.
    const tmp = mkdtempSync(join(tmpdir(), "tc-seed-"));
    try {
      const env = { ...AUTHOR, GIT_INDEX_FILE: join(tmp, "index") };
      await git(["--git-dir", dir, "--work-tree", starterDir, "add", "--all", "."], { env });
      const tree = await git(["--git-dir", dir, "write-tree"], { env });
      const sha = await git(["--git-dir", dir, "commit-tree", tree, "-m", message], { env });
      await git(["--git-dir", dir, "update-ref", `refs/heads/${MAIN}`, sha]);
      return sha;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** True if the repo exists and nothing was pushed to `main` yet. */
  async isEmpty(app: string): Promise<boolean> {
    return this.exists(app) && (await this.resolve(app, MAIN)) === null;
  }

  /**
   * A text file as of `commit`, or null. Reads from git, not from a checkout:
   * there a symlink in the app's code could point at any file of the host.
   * Links to other files in the commit work.
   */
  async readFile(app: string, commit: string, path: string): Promise<string | null> {
    const out = await git(["--git-dir", this.path(app), "cat-file", "--batch", "--follow-symlinks"], { input: `${commit}:${path}\n` });
    return /^[0-9a-f]+ blob \d+\n([^]*)$/.exec(out)?.[1] ?? null;
  }

  remove(app: string): void {
    rmSync(this.path(app), { recursive: true, force: true });
  }

  /** Full sha of `ref` as a commit, or null if it does not resolve. */
  async resolve(app: string, ref: string): Promise<string | null> {
    try {
      return await git(["--git-dir", this.path(app), "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    } catch {
      return null;
    }
  }

  /**
   * Make `destDir` match `commit` exactly for tracked files. Uses its own
   * index file, so the bare repo's HEAD never moves and different targets
   * (preview src, build dirs) never share state. Untracked files such as
   * `node_modules` are left alone; files deleted in the commit are removed.
   */
  async checkout(app: string, commit: string, destDir: string, indexFile: string): Promise<void> {
    mkdirSync(destDir, { recursive: true });
    await git(["--git-dir", this.path(app), "--work-tree", destDir, "read-tree", "--reset", "-u", commit], {
      env: { GIT_INDEX_FILE: indexFile },
    });
  }

  /** Newest first. */
  async log(app: string, limit = 20, ref = MAIN): Promise<CommitInfo[]> {
    const out = await git([
      "--git-dir",
      this.path(app),
      "log",
      `--max-count=${limit}`,
      "--format=%H%x1f%an%x1f%at%x1f%s",
      ref,
      "--",
    ]).catch(() => "");
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, author, at, subject] = line.split("\x1f") as [string, string, string, string];
        return { sha, author, date: new Date(Number(at) * 1000), subject };
      });
  }
}
