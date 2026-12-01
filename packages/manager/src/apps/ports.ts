import { createServer } from "node:net";
import type { Db } from "../db/index.js";
import { apps } from "../db/schema.js";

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
