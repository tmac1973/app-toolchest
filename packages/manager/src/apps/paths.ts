import { join } from "node:path";
import type { MountName } from "@toolchest/shared";

/** One host directory per mount a template may have. An app only has those of its template. */
export interface AppPaths extends Record<MountName, string> {
  root: string;
}

/** Host directories for an app: `<dataDir>/apps/<app>/{src,pb_data,…}`. */
export function appPaths(dataDir: string, name: string): AppPaths {
  const root = join(dataDir, "apps", name);
  return {
    root,
    src: join(root, "src"),
    pb_data: join(root, "pb_data"),
    pb_data_preview: join(root, "pb_data_preview"),
    data: join(root, "data"),
    data_preview: join(root, "data_preview"),
    live: join(root, "live"),
    build: join(root, "build"),
  };
}

/** Where an app's exported bundle is kept. */
export function exportsDir(dataDir: string, name: string): string {
  return join(dataDir, "exports", name);
}

/** Container name for an app. */
export function containerName(name: string): string {
  return `tc-app-${name}`;
}

/** Where an app's container waits while one for another public port takes its place. */
export function movedContainerName(name: string): string {
  return `tc-moved-${name}`;
}

/** Where an app's previous container waits during an upgrade. App containers are always `tc-app-…`, so no app's name can collide. */
export function oldContainerName(name: string): string {
  return `tc-old-${name}`;
}
