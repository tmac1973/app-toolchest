import { asc, eq } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { auditLog, promotions } from "./db/schema.js";

/**
 * Commands an agent might run through app_exec that a typed tool already
 * covers. A match is a hint for review, not proof: the reviewer decides.
 */
const TYPED_TOOL_HINTS: { pattern: RegExp; tool: string }[] = [
  { pattern: /\b(tail|cat|less)\b.*\blog/i, tool: "app_logs" },
  { pattern: /\bnpm run build\b|\bvite build\b/, tool: "app_promote (builds) or app_sync_status" },
  { pattern: /\b(kill|pkill|killall)\b|\bnpm run dev\b/, tool: "app_restart" },
  { pattern: /\bpocketbase\b.*\bmigrate\b|\bpb_migrations\b/, tool: "git push + pb_migrations" },
  { pattern: /\bsqlite3\b|\bpb_data\b/, tool: "pb_collections / pb_records" },
  { pattern: /\bcurl\b.*(localhost|127\.0\.0\.1)/, tool: "preview_console / preview_screenshot" },
  { pattern: /\bgit\b/, tool: "git push from the clone" },
  { pattern: /\bnpm (install|i|ci)\b/, tool: "commit package.json and package-lock.json, then push" },
];

export interface ExecCall {
  at: Date;
  command: string;
  exitCode: number | null;
  /** A typed tool that may have done the same job. */
  typedTool: string | null;
}

export interface AuditReport {
  app: string;
  toolCalls: Record<string, number>;
  toolErrors: number;
  terminalSessions: number;
  execCalls: ExecCall[];
  promotions: { id: number; commit: string; status: string; hasBackup: boolean }[];
  /** Problems that fail the acceptance check. */
  failures: string[];
}

export function auditReport(db: Db, app: string): AuditReport {
  const rows = db.select().from(auditLog).where(eq(auditLog.appName, app)).orderBy(asc(auditLog.id)).all();
  const toolCalls: Record<string, number> = {};
  let toolErrors = 0;
  let terminalSessions = 0;
  const execCalls: ExecCall[] = [];
  for (const r of rows) {
    if (r.action.startsWith("mcp.")) {
      const tool = r.action.slice(4);
      toolCalls[tool] = (toolCalls[tool] ?? 0) + 1;
      if (r.detail?.error !== undefined) toolErrors++;
    } else if (r.action === "terminal.open") {
      terminalSessions++;
    } else if (r.action === "app.exec") {
      const command = typeof r.detail?.command === "string" ? r.detail.command : "";
      execCalls.push({
        at: r.createdAt,
        command,
        exitCode: typeof r.detail?.exitCode === "number" ? r.detail.exitCode : null,
        typedTool: TYPED_TOOL_HINTS.find((h) => h.pattern.test(command))?.tool ?? null,
      });
    }
  }
  const promos = db
    .select()
    .from(promotions)
    .where(eq(promotions.appName, app))
    .orderBy(asc(promotions.id))
    .all()
    .map((p) => ({ id: p.id, commit: p.commit, status: p.status, hasBackup: p.backupId !== null }));

  const failures: string[] = [];
  if (rows.length === 0) failures.push(`no audit records for "${app}"`);
  if (terminalSessions > 0) failures.push(`${terminalSessions} web terminal session(s) were opened`);
  if (!promos.some((p) => p.status === "live")) failures.push("nothing is live");
  for (const p of promos) {
    if ((p.status === "live" || p.status === "superseded") && !p.hasBackup) {
      failures.push(`promotion #${p.id} has no backup`);
    }
  }
  return { app, toolCalls, toolErrors, terminalSessions, execCalls, promotions: promos, failures };
}

export function formatAuditReport(r: AuditReport): string {
  const lines = [`== ${r.app}`];
  const calls = Object.entries(r.toolCalls).sort((a, b) => b[1] - a[1]);
  lines.push(`Tool calls (${calls.reduce((n, [, c]) => n + c, 0)}, ${r.toolErrors} returned errors):`);
  for (const [tool, n] of calls) lines.push(`  ${tool.padEnd(22)} ${n}`);
  lines.push(`Web terminal sessions: ${r.terminalSessions}`);
  lines.push(`app_exec calls: ${r.execCalls.length}`);
  for (const e of r.execCalls) {
    lines.push(`  [exit ${e.exitCode ?? "?"}] ${e.command.split("\n")[0]!.slice(0, 160)}`);
    if (e.typedTool) lines.push(`      review: ${e.typedTool} may cover this`);
  }
  lines.push(`Promotions: ${r.promotions.length}`);
  for (const p of r.promotions) {
    lines.push(`  #${p.id} ${p.commit.slice(0, 10)} ${p.status}${p.hasBackup ? " (backup)" : ""}`);
  }
  lines.push(r.failures.length ? `FAIL: ${r.failures.join("; ")}` : "PASS");
  return lines.join("\n");
}
