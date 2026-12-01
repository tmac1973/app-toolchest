import { describe, expect, it } from "vitest";
import { audit } from "./audit.js";
import { auditReport, formatAuditReport } from "./audit-report.js";
import { backups, promotions } from "./db/schema.js";
import { insertAppRow, makeDeps } from "./testing/stack.test-helper.js";

describe("auditReport", () => {
  it("passes a clean run: typed tools only, live promotion with a backup", () => {
    const deps = makeDeps();
    insertAppRow(deps, "game", "running");
    for (const t of ["app_connect", "app_sync_status", "app_sync_status", "preview_screenshot", "app_promote"]) {
      audit(deps.db, "client:c1", `mcp.${t}`, "game");
    }
    const b = deps.db.insert(backups).values({ appName: "game", fileName: "a.zip", reason: "promote" }).returning().get();
    deps.db.insert(promotions).values({ appName: "game", commit: "abc1234567", status: "live", backupId: b.id }).run();

    const r = auditReport(deps.db, "game");
    expect(r.toolCalls).toEqual({ app_connect: 1, app_sync_status: 2, preview_screenshot: 1, app_promote: 1 });
    expect(r.failures).toEqual([]);
    expect(formatAuditReport(r)).toMatch(/PASS$/);
  });

  it("fails on terminal sessions, nothing live and promotions without backups, and flags exec calls", () => {
    const deps = makeDeps();
    insertAppRow(deps, "notes", "running");
    audit(deps.db, "admin", "terminal.open", "notes");
    audit(deps.db, "client:c1", "mcp.app_exec", "notes");
    audit(deps.db, "client:c1", "app.exec", "notes", { command: "tail -n 50 /tmp/vite.log", exitCode: 0 });
    audit(deps.db, "client:c1", "app.exec", "notes", { command: "node -v", exitCode: 0 });
    audit(deps.db, "client:c1", "mcp.app_promote", "notes", { error: "build failed" });
    deps.db.insert(promotions).values({ appName: "notes", commit: "def", status: "superseded" }).run();

    const r = auditReport(deps.db, "notes");
    expect(r.toolErrors).toBe(1);
    expect(r.execCalls.map((e) => [e.command, e.typedTool])).toEqual([
      ["tail -n 50 /tmp/vite.log", "app_logs"],
      ["node -v", null],
    ]);
    expect(r.failures).toEqual([
      "1 web terminal session(s) were opened",
      "nothing is live",
      "promotion #1 has no backup",
    ]);
    expect(formatAuditReport(r)).toContain("review: app_logs may cover this");
  });
});
