import type { AppLocks } from "./locks.js";
import { containerName } from "./paths.js";
import type { AppService } from "./service.js";
import type { UpgradeService } from "./upgrade.js";
import type { CaddyAdmin, RouteFailure } from "../routing/caddy.js";
import type { ContainerRuntime } from "../runtime/types.js";

export interface ReconcileReport {
  started: string[];
  failed: { name: string; error: string }[];
  routesSynced: boolean;
}

/**
 * Bring the world back in line with the DB after a manager (or host) restart:
 * apps marked running get their container started, interrupted creates are
 * removed so the name is free again, interrupted deletes are flagged,
 * interrupted upgrades are finished or undone, and Caddy's routes are resynced.
 */
export async function reconcile(
  service: AppService,
  runtime: ContainerRuntime,
  caddy: CaddyAdmin,
  upgrades?: Pick<UpgradeService, "recover">,
  log: (line: string) => void = (l) => console.info(`[reconcile] ${l}`),
): Promise<ReconcileReport> {
  const report: ReconcileReport = { started: [], failed: [], routesSynced: false };

  // Before anything is started: an app's container is told which port browsers use.
  try {
    await service.assignPublicPorts();
  } catch (err) {
    log(`could not give every app its ports: ${(err as Error).message}`);
  }

  for (const { name } of service.list()) {
    try {
      const outcome = await upgrades?.recover(name);
      if (outcome) log(`${name}: interrupted upgrade ${outcome}`);
    } catch (err) {
      report.failed.push({ name, error: (err as Error).message });
      log(`${name}: could not recover an upgrade: ${(err as Error).message}`);
      continue;
    }
    // Read it now: recovery, or somebody using the UI, may have changed it.
    const app = service.get(name);
    if (!app) continue;
    if (app.status === "creating") {
      await service.discard(app.name);
      log(`${app.name}: interrupted creation, removed`);
      continue;
    }
    if (app.status === "deleting") {
      service.setStatus(app.name, "error", "The manager stopped during deletion. Delete the app again.");
      log(`${app.name}: interrupted deletion, marked as error`);
      continue;
    }
    try {
      if (await service.undoInterruptedMove(app.name)) log(`${app.name}: interrupted change of public port undone`);
    } catch (err) {
      report.failed.push({ name: app.name, error: (err as Error).message });
      log(`${app.name}: could not undo a change of public port: ${(err as Error).message}`);
      continue;
    }
    if (app.status !== "running") continue;

    const info = await runtime.inspect(containerName(app.name)).catch(() => null);
    if (info?.state === "running") continue;
    if (!info) {
      service.setStatus(app.name, "error", "The container is missing. Delete the app and create it again.");
      report.failed.push({ name: app.name, error: "container missing" });
      log(`${app.name}: container missing`);
      continue;
    }
    try {
      log(`${app.name}: container is ${info.state}; starting`);
      await service.start(app.name, "system");
      report.started.push(app.name);
    } catch (err) {
      report.failed.push({ name: app.name, error: (err as Error).message });
      log(`${app.name}: start failed: ${(err as Error).message}`);
    }
  }

  try {
    report.failed.push(...(await syncRoutes(service, caddy, log)));
    report.routesSynced = true;
  } catch (err) {
    log(`could not sync Caddy routes: ${(err as Error).message}`);
  }
  return report;
}

/** Make Caddy's routes match the apps, and mark those whose port another program holds. */
export async function syncRoutes(service: AppService, caddy: CaddyAdmin, log: (line: string) => void): Promise<RouteFailure[]> {
  const failures = await caddy.syncAll(service.routedApps());
  for (const { name, error } of failures) {
    log(`${name}: could not be served: ${error}`);
    const status = service.get(name)?.status;
    if (status === "running" || status === "stopped") service.setStatus(name, "error", error);
  }
  return failures;
}

/**
 * With a port per app, Caddy starts without the app servers (see the Caddyfile),
 * so look every few seconds whether they are all there, and no others. Returns a
 * function that stops it.
 */
export function keepRoutes(
  service: AppService,
  caddy: CaddyAdmin,
  intervalMs = 5_000,
  log: (line: string) => void = (l) => console.info(`[routes] ${l}`),
): () => void {
  let busy = false;
  // Caddy may be down for a while: say so once.
  let said = "";
  /** Apps whose port could not be had. Trying again every few seconds would not help. */
  let refused = new Set<string>();
  let hadServers = false;
  const check = async () => {
    const present = new Set(await caddy.serverIds());
    // Caddy started again: everything is worth another try.
    if (hadServers && present.size === 0) refused = new Set();
    hadServers = present.size > 0;
    const all = service.routedApps();
    const known = new Set(all.flatMap((a) => Object.keys(caddy.appServers(a))));
    const missing = all
      .filter((a) => !refused.has(a.name) && service.get(a.name)?.status !== "creating")
      .some((a) => Object.keys(caddy.appServers(a)).some((id) => !present.has(id)));
    if (missing || [...present].some((id) => !known.has(id))) {
      refused = new Set((await syncRoutes(service, caddy, log)).map((f) => f.name));
    }
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void check()
      .then(() => (said = ""))
      .catch((err: unknown) => {
        const { message } = err as Error;
        if (message !== said) log((said = message));
      })
      .finally(() => (busy = false));
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Give running apps a container for the port browsers use now, one app at a
 * time and under its lock, so no promote or backup runs meanwhile. Stopped
 * apps get theirs when they are started. Call it after recovery has ended:
 * that holds the locks of interrupted promotes until then.
 */
export async function moveToPublicPort(
  service: AppService,
  locks: AppLocks,
  log: (line: string) => void = (l) => console.info(`[reconcile] ${l}`),
): Promise<void> {
  for (const { name } of service.list()) {
    await locks
      .run(name, async () => {
        if (!(await service.needsMove(name))) return;
        log(`${name}: moving to the new public port`);
        await service.start(name, "system");
      })
      .catch((err: unknown) => log(`${name}: could not move to the new public port: ${(err as Error).message}`));
  }
}
