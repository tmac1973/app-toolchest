import { join } from "node:path";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import { appPaths } from "../apps/paths.js";
import type { AppService } from "../apps/service.js";
import { MAIN, type RepoStore } from "./repos.js";

/** Waits before asking the agent again; a container that is just starting needs a moment. */
const SYNC_RETRY_MS = [1_000, 5_000, 15_000];

/** Index file for the preview checkout; outside `src` so the app never sees it. */
export function previewIndexFile(dataDir: string, app: string): string {
  return join(appPaths(dataDir, app).root, "index-src");
}

/**
 * After a push: if `main` moved, check it out into the app's `src` and tell
 * the agent to sync. Pushes to other branches change nothing. Runs one push
 * at a time per app. Failures go to the audit log; the push itself already
 * succeeded in git.
 */
export class PushHandler {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly d: { db: Db; dataDir: string; repos: RepoStore; apps: AppService; syncRetryMs?: number[] },
  ) {}

  /** Fire-and-forget entry point for the git HTTP route. */
  onPush = (app: string): void => {
    void this.handle(app);
  };

  /** Resolves when nothing is being processed for `app`. */
  settled(app: string): Promise<void> {
    return this.chains.get(app) ?? Promise.resolve();
  }

  /** Write the commit the preview should have into its source directory again. */
  async checkoutCurrent(app: string): Promise<void> {
    const commit = this.d.apps.get(app)?.previewCommit;
    if (commit) await this.checkout(app, commit);
  }

  /** Queue a push for `app`; resolves when it has been processed. */
  handle(app: string): Promise<void> {
    const prev = this.chains.get(app) ?? Promise.resolve();
    const next = prev.then(() => this.process(app)).catch((err: unknown) => {
      audit(this.d.db, "system", "git.push_failed", app, { error: (err as Error).message });
    });
    this.chains.set(app, next);
    void next.finally(() => {
      if (this.chains.get(app) === next) this.chains.delete(app);
    });
    return next;
  }

  private async checkout(app: string, commit: string): Promise<void> {
    await this.d.repos.checkout(app, commit, appPaths(this.d.dataDir, app).src, previewIndexFile(this.d.dataDir, app));
  }

  private async process(app: string): Promise<void> {
    const view = this.d.apps.get(app);
    if (!view || view.status === "deleting") return;
    if (view.status === "upgrading") {
      // The files are being copied, and may be put back. The upgrade asks again when it ends.
      audit(this.d.db, "system", "git.push", app, { sync: "deferred until the upgrade ends" });
      return;
    }
    const sha = await this.d.repos.resolve(app, MAIN);
    if (!sha || sha === view.previewCommit) return;

    await this.checkout(app, sha);
    this.d.apps.setPreviewCommit(app, sha);

    const retries = this.d.syncRetryMs ?? SYNC_RETRY_MS;
    for (let attempt = 0; ; attempt++) {
      if (this.d.apps.get(app)?.status !== "running") {
        // The sync after the next start applies it.
        audit(this.d.db, "system", "git.push", app, { commit: sha, sync: "deferred until the app starts" });
        return;
      }
      try {
        const jobId = await this.d.apps.agent(app).sync(sha);
        audit(this.d.db, "system", "git.push", app, { commit: sha, syncJob: jobId });
        return;
      } catch (err) {
        const delay = retries[attempt];
        if (delay === undefined) {
          audit(this.d.db, "system", "git.push_sync_failed", app, { commit: sha, error: (err as Error).message });
          return;
        }
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
}
