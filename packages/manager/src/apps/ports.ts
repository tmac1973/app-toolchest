import { createServer } from "node:net";
import type { Db } from "../db/index.js";
import { apps, retiredPorts } from "../db/schema.js";

export interface AppPorts {
  preview: number;
  live: number;
  agent: number;
}

/** True if nothing is listening on 127.0.0.1:`port` right now. */
export function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/**
 * Pick three ports from `range` that no app in the DB holds and that are
 * free on loopback right now. The DB's unique constraints catch a race.
 */
export async function allocatePorts(
  db: Db,
  range: { start: number; end: number },
  isFree: (port: number) => Promise<boolean> = canBind,
): Promise<AppPorts> {
  const taken = new Set<number>();
  for (const row of db.select({ p: apps.previewPort, l: apps.livePort, a: apps.agentPort }).from(apps).all()) {
    taken.add(row.p).add(row.l).add(row.a);
  }
  const picked: number[] = [];
  for (let port = range.start; port <= range.end && picked.length < 3; port++) {
    if (taken.has(port)) continue;
    if (await isFree(port)) picked.push(port);
  }
  if (picked.length < 3) {
    throw new Error(`No free ports left in ${range.start}-${range.end}; widen portRange in the config`);
  }
  const [preview, live, agent] = picked as [number, number, number];
  return { preview, live, agent };
}

/** True if nothing is listening on `port` on any interface, where Caddy serves apps. */
export function canBindEverywhere(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}

/**
 * Pick the two ports browsers will use for an app. A browser ties storage and
 * service workers to the port, so ports no app has had go first, and only when
 * those are used up, the ones given back longest ago.
 */
export async function allocatePublicPorts(
  db: Db,
  range: { start: number; end: number },
  isFree: (port: number) => Promise<boolean> = canBindEverywhere,
): Promise<{ publicPreviewPort: number; publicLivePort: number }> {
  const held = new Set<number | null>();
  for (const row of db.select({ p: apps.publicPreviewPort, l: apps.publicLivePort }).from(apps).all()) {
    held.add(row.p).add(row.l);
  }
  const retired = db.select().from(retiredPorts).orderBy(retiredPorts.retiredAt, retiredPorts.port).all().map((r) => r.port);
  const used = new Set(retired);
  const unused = Array.from({ length: range.end - range.start + 1 }, (_, i) => range.start + i).filter((p) => !used.has(p));
  const picked: number[] = [];
  for (const port of [...unused, ...retired.filter((p) => p >= range.start && p <= range.end)]) {
    if (picked.length === 2) break;
    if (!held.has(port) && (await isFree(port))) picked.push(port);
  }
  if (picked.length < 2) {
    throw new Error(`No free ports left in ${range.start}-${range.end}; widen appPortRange in the config`);
  }
  const [publicPreviewPort, publicLivePort] = picked as [number, number];
  return { publicPreviewPort, publicLivePort };
}
