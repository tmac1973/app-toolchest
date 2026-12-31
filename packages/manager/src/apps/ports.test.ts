import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { apps, retiredPorts } from "../db/schema.js";
import { allocatePorts, allocatePublicPorts, canBind } from "./ports.js";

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

describe("allocatePublicPorts", () => {
  const range = { start: 9000, end: 9005 };
  const free = () => Promise.resolve(true);
  const retire = (db: ReturnType<typeof openDb>, port: number, at: number) =>
    db.insert(retiredPorts).values({ port, retiredAt: new Date(at) }).run();

  it("passes over ports that something listens on", async () => {
    const ports = await allocatePublicPorts(openDb(":memory:"), range, (p) => Promise.resolve(p !== 9000));
    expect(ports).toEqual({ publicPreviewPort: 9001, publicLivePort: 9002 });
  });

  it("uses ports no app has had first, then those given back longest ago", async () => {
    const db = openDb(":memory:");
    retire(db, 9000, 2000);
    retire(db, 9001, 1000);
    expect(await allocatePublicPorts(db, range, free)).toEqual({ publicPreviewPort: 9002, publicLivePort: 9003 });
    for (const [i, port] of [9002, 9003, 9004].entries()) retire(db, port, 3000 + i);
    expect(await allocatePublicPorts(db, range, free)).toEqual({ publicPreviewPort: 9005, publicLivePort: 9001 });
  });

  it("says which setting to widen when there are none left", async () => {
    await expect(allocatePublicPorts(openDb(":memory:"), { start: 9000, end: 9000 }, free)).rejects.toThrow(/widen appPortRange/);
  });
});
