/**
 * Acceptance check: what did the coding agent do to an app?
 * Reads the manager's audit log (the same config as the manager) and reports
 * tool calls, web terminal sessions (must be 0), app_exec calls for review,
 * and whether every promotion has a backup.
 *
 *   pnpm check-audit blockfall notes
 *
 * Exits 1 if any app fails. Run it while the manager is running or stopped;
 * it only reads.
 */
import { join } from "node:path";
import { auditReport, formatAuditReport } from "../packages/manager/src/audit-report.js";
import { loadConfig } from "../packages/manager/src/config.js";
import { openDb } from "../packages/manager/src/db/index.js";

const apps = process.argv.slice(2);
if (apps.length === 0) {
  console.error("usage: pnpm check-audit <app> [<app>...]");
  process.exit(2);
}
const config = loadConfig();
const db = openDb(join(config.dataDir, "manager.db"));
let failed = false;
for (const app of apps) {
  const report = auditReport(db, app);
  console.info(formatAuditReport(report) + "\n");
  failed ||= report.failures.length > 0;
}
db.$client.close();
process.exit(failed ? 1 : 0);
