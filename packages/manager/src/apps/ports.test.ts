import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { apps } from "../db/schema.js";
import { allocatePorts, canBind } from "./ports.js";

function insertApp(db: ReturnType<typeof openDb>, name: string, p: [number, number, number]) {
  db.insert(apps)
    .values({
      name,
      status: "running",
      template: "t",
      templateVersion: "1.0.0",
      previewPort: p[0],
      livePort: p[1],
      agentPort: p[2],
      agentTokenHash: "h",
      agentTokenEnc: "e",
      pbSuperuserEmail: "x@y.z",
      pbSuperuserPasswordEnc: "e",
    })
    .run();
}

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

describe("allocatePorts", () => {
  it("skips ports other apps hold and ports in use", async () => {
    const db = openDb(":memory:");
    insertApp(db, "a", [41000, 41001, 41003]);
    const busy = new Set([41002, 41005]);
    const ports = await allocatePorts(db, { start: 41000, end: 41010 }, (p) => Promise.resolve(!busy.has(p)));
    expect(ports).toEqual({ preview: 41004, live: 41006, agent: 41007 });
  });

  it("fails clearly when the range is exhausted", async () => {
    const db = openDb(":memory:");
    await expect(allocatePorts(db, { start: 41000, end: 41001 }, () => Promise.resolve(true))).rejects.toThrow(
      /No free ports left in 41000-41001/,
    );
  });

  it("canBind detects a real listener", async () => {
    const srv = createServer();
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    expect(await canBind(port)).toBe(false);
    srv.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await canBind(port)).toBe(true);
  });
});
