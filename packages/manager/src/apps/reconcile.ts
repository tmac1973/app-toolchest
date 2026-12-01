import { containerName } from "./paths.js";
import type { AppService } from "./service.js";
import type { CaddyAdmin } from "../routing/caddy.js";
import type { ContainerRuntime } from "../runtime/types.js";

export interface ReconcileReport {
  started: string[];
  failed: { name: string; error: string }[];
  routesSynced: boolean;
}

/**
 * Bring the world back in line with the DB after a manager (or host) restart:
 * apps marked running get their container started, interrupted creates and
 * deletes are flagged, and Caddy's routes are resynced.
 */
export async function reconcile(
  service: AppService,
  runtime: ContainerRuntime,
  caddy: CaddyAdmin,
  log: (line: string) => void = (l) => console.info(`[reconcile] ${l}`),
): Promise<ReconcileReport> {
  const report: ReconcileReport = { started: [], failed: [], routesSynced: false };

  for (const app of service.list()) {
    if (app.status === "creating" || app.status === "deleting") {
      const verb = app.status === "creating" ? "creation" : "deletion";
      service.setStatus(app.name, "error", `The manager stopped during ${verb}. Delete the app and try again.`);
      log(`${app.name}: interrupted ${verb}, marked as error`);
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
    const apps = service.list().filter((a) => a.status !== "deleting");
    await caddy.syncAll(apps.map((a) => ({ name: a.name, previewPort: a.ports.preview, livePort: a.ports.live })));
    report.routesSynced = true;
  } catch (err) {
    log(`could not sync Caddy routes: ${(err as Error).message}`);
  }
  return report;
}
