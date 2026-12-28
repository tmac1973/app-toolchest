import { join } from "node:path";

export interface AppPaths {
  root: string;
  src: string;
  pbData: string;
  live: string;
  build: string;
}

/** Host directories for an app: `<dataDir>/apps/<app>/{src,pb_data,live,build}`. */
export function appPaths(dataDir: string, name: string): AppPaths {
  const root = join(dataDir, "apps", name);
  return {
    root,
    src: join(root, "src"),
    pbData: join(root, "pb_data"),
    live: join(root, "live"),
    build: join(root, "build"),
  };
}

/** Container name for an app. */
export function containerName(name: string): string {
  return `tc-app-${name}`;
}

/** Where an app's previous container waits during an upgrade. App containers are always `tc-app-…`, so no app's name can collide. */
export function oldContainerName(name: string): string {
  return `tc-old-${name}`;
}
