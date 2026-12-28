import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { promotions } from "../db/schema.js";
import type { RepoStore } from "../git/repos.js";
import { copyTree } from "./files.js";
import type { AppPaths } from "./paths.js";

export interface DataStepApp {
  name: string;
  paths: AppPaths;
}

/**
 * A change to an app's files that a template version needs, run while no
 * container is running. `up` may only add files or directories beside the
 * existing data, never move or delete it. `down` must be safe to run twice,
 * and when there is nothing to undo.
 */
export interface DataStep {
  template: string;
  /** Runs when an app moves from an older version to this one or a newer one. */
  to: string;
  up(app: DataStepApp): Promise<void>;
  down(app: DataStepApp): Promise<void>;
}

export function dataSteps(d: { db: Db; repos: RepoStore }): DataStep[] {
  return [splitPocketBaseData(d)];
}

/**
 * Preview and live shared `pb_data`. It becomes the live data, and preview
 * gets a copy. Live now runs the migrations and hooks of its own release
 * instead of those last pushed, so every release that can be live needs them.
 */
function splitPocketBaseData({ db, repos }: { db: Db; repos: RepoStore }): DataStep {
  const backend = (paths: AppPaths) => join(paths.live, "backend");
  return {
    template: "web-pocketbase",
    to: "2.0.0",
    async up({ name, paths }) {
      rmSync(paths.pb_data_preview, { recursive: true, force: true });
      mkdirSync(paths.pb_data_preview, { recursive: true });
      for (const entry of readdirSync(paths.pb_data)) {
        if (entry !== "backups") await copyTree(join(paths.pb_data, entry), join(paths.pb_data_preview, entry));
      }

      const commits = db
        .selectDistinct({ commit: promotions.commit })
        .from(promotions)
        .where(and(eq(promotions.appName, name), inArray(promotions.status, ["live", "superseded"])))
        .all()
        .map((r) => r.commit)
        .filter((commit) => existsSync(join(paths.live, "releases", commit)));
      for (const commit of commits) {
        const tmp = mkdtempSync(join(tmpdir(), "tc-release-"));
        try {
          const tree = join(tmp, "tree");
          await repos.checkout(name, commit, tree, join(tmp, "index"));
          const release = join(backend(paths), commit);
          rmSync(release, { recursive: true, force: true });
          mkdirSync(release, { recursive: true });
          for (const dir of ["pb_migrations", "pb_hooks"]) {
            if (existsSync(join(tree, dir))) cpSync(join(tree, dir), join(release, dir), { recursive: true });
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    },
    down({ paths }) {
      rmSync(paths.pb_data_preview, { recursive: true, force: true, maxRetries: 3 });
      rmSync(backend(paths), { recursive: true, force: true, maxRetries: 3 });
      return Promise.resolve();
    },
  };
}
