import type { AppLocks } from "../apps/locks.js";
import type { ReleaseService } from "../apps/releases.js";
import type { JobService } from "./service.js";

/**
 * Clean up after jobs the last manager process left unfinished. Call it
 * before the server accepts requests: it ends the job rows and takes the lock
 * of every app with an interrupted promote, so nothing new can overtake the
 * recovery. Call the returned function once the containers are up again.
 */
export function beginRecovery(d: {
  jobs: JobService;
  releases: ReleaseService;
  locks: AppLocks;
}): () => Promise<void> {
  d.jobs.recover();
  let open!: () => void;
  const containersUp = new Promise<void>((r) => (open = r));
  const settled = d.releases.interrupted().map((p) =>
    d.locks.run(p.app, async () => {
      await containersUp;
      await d.releases.settle(p).catch((err: unknown) => {
        console.error(`[recovery] promotion #${p.id} of ${p.app}: ${(err as Error).message}`);
      });
    }),
  );
  return async () => {
    open();
    await Promise.all(settled);
  };
}
